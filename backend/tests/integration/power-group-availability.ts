import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { AvailabilitySnapshotWriter } from "../../src/persistence/availability-snapshot-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

export async function verifyPowerGroupAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-08T08:41:00Z");
  const timestamp = now.toISOString(), hash = "b".repeat(64), providerId = bundesnetzagenturDescriptor.id;
  const connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const enbw = "EnBW mobility+ AG und Co.KG", second = "Example Charging GmbH";
  function station(operatorName: string, power: number, count: number): NormalizedLocationObservation {
    const sourceReference = { providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
      observedAt: timestamp, fetchedAt: timestamp, contentHash: hash };
    return { rawPayload: {}, location: { id: randomUUID(), name: operatorName, operatorName,
      coordinate: { latitude: 48.74866, longitude: 11.47034 }, active: true, sourceReference,
      address: { postalCode: "85053", city: "Ingolstadt", street: "Eriagstraße", houseNumber: "13" },
      chargingPoints: Array.from({ length: count }, () => ({ id: randomUUID(), identityDecision: "unresolved",
        maximumPowerKW: power, connectors: [{ sourceValue: connector, maximumPowerKW: power }],
        availability: { state: "unknown", isLive: false }, sourceReference })) } };
  }
  const lower = station(enbw, 150, 2);
  const records = [lower, station(enbw, 300, 2), station(second, 300, 1)];
  const locations = records.map(r => r.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  const park = parks[0], campus = campuses[0]; assert.ok(park && campus);
  const writer = new ProjectionWriter(pool);
  await writer.create({ id: projectionId, sourceDatasetHash: hash, sourceObservedAt: timestamp, builtAt: timestamp,
    coverageStatus: "complete", activeSources: [providerId], unavailableSources: [] });
  const repo = new PostgresCandidateAvailability(pool);
  const read = async (operator: string, kind: "park" | "campus" = "park", minimumPowerKW: 150 | 300 = 300) =>
    (await repo.read({ projectionId, candidateKind: kind, minimumPowerKW, expiresAt: +now+3_600_000,
      germanStatusPolicy: "lastReported" }, [{ id: kind === "park" ? park.id : campus.id, operatorNames: [operator] }], now));
  const scope = async (operator: string, kind: "park" | "campus" = "park", power: 150 | 300 = 300) => {
    const reading = (await read(operator,kind,power)).candidates[0]?.availability; assert.ok(reading);
    return [reading.knownAvailable, reading.knownUnavailable, reading.unknown];
  };
  const primary = randomUUID(), relay = randomUUID(), eco = randomUUID();
  const keys = ["DEEBWE9066271","DEEBWE9066272","DEEBWE9066281","DEEBWE9066282"];
  try {
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount: 3, chargingPointCount: 5, parkCount: 1, campusCount: 1,
      quarantineCount: 0, conflictCount: 0 },timestamp);
    // Both operators share the same coordinates. Only the selected operator
    // may trigger a dedicated national feed when neither has individual IDs.
    assert.deepEqual((await read(enbw)).refreshProviders,["chargecloud","enbw","ionity_ecomovement"]);
    assert.deepEqual((await read(second,"campus")).refreshProviders,["chargecloud","ionity_ecomovement"]);
    async function publish(id: string, provider: string, operator: string, pointKeys: readonly string[], powers: readonly number[]) {
      await pool.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[id,provider,hash,now]);
      await pool.query(`INSERT INTO nextstop.german_site_inventories
        (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
         points,observed_at,fetched_at,source_url,content_hash)
        VALUES ($1,$2,$2,$3,'85053','Ingolstadt','Eriagstraße 13',48.74866,11.47034,$4,$5,$5,$6,$7)`,
      [provider,id,operator,JSON.stringify(pointKeys.map((evseKey,i) => ({ evseKey,powerKW: powers[i],connector }))),
        now,"https://example.test/locations/"+id,hash]);
      for (const [i,key] of pointKeys.entries()) {
        await pool.query(`INSERT INTO nextstop.availability_observations
          (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
          VALUES ($1,$2,$3,$3,$4,$5,'{}'::jsonb)`,[id,provider,key,i === 3 ? "occupied" : "available",now]);
      }
    }
    await publish(primary,"enbw","ENBW",keys,[150,150,300,300]);
    await publish(relay,"chargecloud","Example, Inc.",["DEZZZE801"],[300]);
    for (const kind of ["park","campus"] as const) {
      assert.deepEqual(await scope(enbw,kind),[1,1,0]);
      assert.deepEqual(await scope(enbw,kind,150),[3,1,0]);
      assert.deepEqual(await scope(second,kind),[1,0,0]);
    }
    // Two publishers describe the same complete operator site. Both qualify
    // only because all EVSE keys, power and connector groups agree.
    await publish(eco,"ionity_ecomovement","ENBW",keys,[150,150,300,300]);
    for (const kind of ["park","campus"] as const) assert.deepEqual(await scope(enbw,kind),[1,1,0]);
    // A previous IONITY-only worker also wrote full/cursor and catalogue dates.
    // It never recorded OCPI row IDs validated against published German locations.
    await pool.query(`UPDATE nextstop.availability_snapshots SET german_projection_id=$2,
      german_relay_full_at=$3,german_relay_cursor_at=$3 WHERE id=$1`,[eco,projectionId,now]);
    const snapshotWriter = new AvailabilitySnapshotWriter(pool);
    assert.equal((await snapshotWriter.germanRefreshScope("ionity_ecomovement")).cursor,undefined);
    assert.ok((await read(enbw)).refreshProviders.includes("ionity_ecomovement"));
    // Ambiguous and withdrawn relay UIDs cannot become trusted delta identities.
    await pool.query(`UPDATE nextstop.availability_observations SET source_reference=jsonb_build_object(
      'relayEVSEUid', CASE WHEN provider_evse_key = ANY($2) THEN 'ambiguous' ELSE provider_evse_key END,
      'removed',provider_evse_key=$3) WHERE snapshot_id=$1`,[eco,keys.slice(0,2),keys[3]]);
    const cursor = (await snapshotWriter.germanRefreshScope("ionity_ecomovement")).cursor;
    assert.deepEqual(cursor?.ecoMovementEVSEKeys,new Map([[keys[2]!,keys[2]!]]));
    assert.ok(!(await read(enbw)).refreshProviders.includes("ionity_ecomovement"));
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE snapshot_id=$1 AND provider_evse_key=$2",
      [eco,keys[2]]);
    assert.deepEqual(await scope(enbw),[0,1,1]);
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1 AND provider_evse_key=$2",[eco,keys[2]]);
    assert.deepEqual(await scope(enbw),[1,1,0]);
    // The competing catalogue still matches the power distribution but claims a
    // different EVSE in the 150 kW group. It invalidates the entire site proof.
    await pool.query(`UPDATE nextstop.german_site_inventories SET points=jsonb_set(points,'{0,evseKey}','"DEEBWE9999999"')
      WHERE location_id=$1`,[eco]);
    assert.deepEqual(await scope(enbw),[0,0,2]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[eco]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[eco]);
    // A discrepancy strictly below the requested power cannot veto a
    // complete higher group. Crossing the boundary still fails closed.
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=149,connectors=jsonb_set(connectors,'{0,maximumPowerKW}','149') WHERE projection_id=$1 AND location_id=$2",
      [projectionId,lower.location.id]);
    assert.deepEqual(await scope(enbw),[1,1,0]); assert.deepEqual(await scope(second),[1,0,0]);
    assert.deepEqual(await scope(enbw,"park",150),[0,0,2]);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=150,connectors=jsonb_set(connectors,'{0,maximumPowerKW}','150') WHERE projection_id=$1 AND location_id=$2",
      [projectionId,lower.location.id]);
    // Both word orders occur in German OCPI publications. Keep the whole
    // house number in the proof even if the remaining inventory is identical.
    for (const address of ["Eriagstr. 13", "13 Eriagstr."]) {
      await pool.query("UPDATE nextstop.german_site_inventories SET address=$2 WHERE location_id=$1",[primary,address]);
      assert.deepEqual(await scope(enbw),[1,1,0]);
    }
    for (const address of ["13a Eriagstr.", "1-3 Eriagstr.", "Eriagweg 13"]) {
      await pool.query("UPDATE nextstop.german_site_inventories SET address=$2 WHERE location_id=$1",[primary,address]);
      assert.deepEqual(await scope(enbw),[0,0,2]);
    }
    await pool.query("UPDATE nextstop.normalized_charging_locations SET address=jsonb_set(address,'{houseNumber}','\"13a\"') WHERE projection_id=$1 AND operator_name=$2",[projectionId,enbw]);
    for (const address of ["Eriagstr. 13 A", "13 A Eriagstraße"]) {
      await pool.query("UPDATE nextstop.german_site_inventories SET address=$2 WHERE location_id=$1",[primary,address]);
      assert.deepEqual(await scope(enbw),[1,1,0]);
    }
    await pool.query("UPDATE nextstop.normalized_charging_locations SET address=jsonb_set(address,'{houseNumber}','\"13\"') WHERE projection_id=$1 AND operator_name=$2",[projectionId,enbw]);
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Eriagstraße 11a' WHERE location_id=$1",[primary]);
    assert.deepEqual(await scope(enbw),[0,0,2]);
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Eriagstraße 13' WHERE location_id=$1",[primary]);
    // An EVSE claimed at another public location invalidates the operator set, even if the other
    // location is outside this candidate and the shared key is below the request's minimum.
    await pool.query(`UPDATE nextstop.german_site_inventories SET points = points || jsonb_build_array(
      jsonb_build_object('evseKey',$2::text,'powerKW',150,'connector',$3::text)) WHERE location_id=$1`,
      [relay,keys[0],connector]);
    assert.deepEqual(await scope(enbw),[0,0,2]);
    await pool.query("UPDATE nextstop.german_site_inventories SET points=points-1 WHERE location_id=$1",[relay]);
    // A contradictory report for one EVSE leaves its independent sibling report usable.
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,'chargecloud',$2,$2,'occupied',$3,'{}')`,[relay,keys[2],now]);
    assert.deepEqual(await scope(enbw),[0,1,1]);
    await pool.query("UPDATE nextstop.german_site_inventories SET operator_name='ENBW' WHERE location_id=$1",[relay]);
    assert.deepEqual(await scope(enbw),[0,0,2]); assert.deepEqual(await scope(second),[0,0,1]);
    await pool.query("UPDATE nextstop.german_site_inventories SET operator_name='Example, Inc.',observed_at=$2 WHERE location_id=$1",
      [relay,new Date(+now-3*86_400_000)]);
    assert.deepEqual(await scope(second),[0,0,1]);
    // The verified retail namespace permits exactly the registered German legal party.
    // BP must also identify its Aral brand on every member of the complete public site.
    const retailRegisterIds = records.slice(0,2).map(row => row.location.id);
    for (const [brand,legal,issuer] of [["Aral pulse","BP Europa SE","BPE"],["Shell Recharge","Shell Deutschland GmbH","TNM"],
      ["mblty charging","mblty GmbH","MBL"],["mblty charging","Tank & Rast Entwicklungsgesellschaft mbH","MBT"]] as const) {
      const retailKeys = [1,2,3,4].map(n => "DE" + issuer + "E" + n);
      await publish(eco,"ionity_ecomovement",legal,retailKeys,[150,150,300,300]);
      await pool.query("UPDATE nextstop.german_site_inventories SET native_site_id=$2 WHERE location_id=$1",[eco,brand+"-verified"]);
      await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3,name=$4 WHERE projection_id=$1 AND location_id=ANY($2)",
        [projectionId,retailRegisterIds,legal,issuer==="BPE"?"Aral Pulse":issuer==="MBL"?legal:"10024248_Test site"]);
      assert.deepEqual(await scope(legal),[1,1,0]);
      if (issuer==="BPE") {
        await pool.query("UPDATE nextstop.normalized_charging_locations SET name='Other brand' WHERE projection_id=$1 AND location_id=$2",
          [projectionId,lower.location.id]);
        assert.deepEqual(await scope(legal),[0,0,2]);
      }
      await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3 WHERE projection_id=$1 AND location_id=ANY($2)",
        [projectionId,retailRegisterIds,legal+" Partner"]);
      assert.deepEqual(await scope(legal+" Partner"),[0,0,2]);
      if (brand === "mblty charging") {
        const otherLegal = issuer === "MBL" ? "Tank & Rast Entwicklungsgesellschaft mbH" : "mblty GmbH";
        await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3,name=$3 WHERE projection_id=$1 AND location_id=ANY($2)",
          [projectionId,retailRegisterIds,otherLegal]);
        assert.deepEqual(await scope(otherLegal),[0,0,2]);
        await pool.query("UPDATE nextstop.german_site_inventories SET operator_name=$1 WHERE location_id=$2",[brand,eco]);
        assert.deepEqual(await scope(otherLegal),[0,0,2]);
      }
      await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[eco]);
      await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[eco]);
    }
    const tankRast = "Tank & Rast Entwicklungsgesellschaft mbH";
    await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3 WHERE projection_id=$1 AND location_id=ANY($2)",
      [projectionId,retailRegisterIds,tankRast]);
    const suffixes = ["AH5052DC0011","AH5052DC0012","AH5052DC0021","AH5052DC0022"];
    const currentKeys = suffixes.map(suffix => "DEMBTE" + suffix);
    const registerPoints = records.slice(0,2).flatMap(record => record.location.chargingPoints);
    async function setRegisterIdentity(id: string, key: string, native = key) {
      await pool.query(`UPDATE nextstop.normalized_charging_points SET identity_decision='exact',native_identity=$4,
        provider_evse_key=$3,canonical_evse_identity=$3 WHERE projection_id=$1 AND charging_point_id=$2`,[projectionId,id,key,native]);
    }
    for (const [i,point] of registerPoints.entries()) {
      const suffix = suffixes[i]!;
      await setRegisterIdentity(point.id,"DEMBYE"+suffix,"DE*MBY*E"+suffix.slice(0,-1)+"*"+suffix.slice(-1));
    }
    await publish(eco,"ionity_ecomovement",tankRast,currentKeys,[150,150,300,300]);
    await pool.query("UPDATE nextstop.german_site_inventories SET native_site_id=$2 WHERE location_id=$1",[eco,"mblty charging-test"]);
    assert.deepEqual(await scope(tankRast),[1,1,0]);
    await setRegisterIdentity(registerPoints[0]!.id,"DEMBYEAH5052DC9991");
    assert.deepEqual(await scope(tankRast),[0,0,2]);
    const formerKey="DEMBYE"+suffixes[0]!;
    await setRegisterIdentity(registerPoints[0]!.id,formerKey);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,'ionity_ecomovement',$2,$2,'unknown',$3,'{}')`,[eco,formerKey,now]);
    assert.deepEqual(await scope(tankRast),[0,0,2]);
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1 AND provider_evse_key=$2",[eco,formerKey]);
    assert.deepEqual(await scope(tankRast),[1,1,0]);
    await setRegisterIdentity(records[2]!.location.chargingPoints[0]!.id,formerKey);
    assert.deepEqual(await scope(tankRast),[0,0,2]);

  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=ANY($1)",[[primary,relay,eco]]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[[primary,relay,eco]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
