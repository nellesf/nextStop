import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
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
  const primary = randomUUID(), relay = randomUUID();
  const keys = ["DEEBWE9066271","DEEBWE9066272","DEEBWE9066281","DEEBWE9066282"];
  try {
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount: 3, chargingPointCount: 5, parkCount: 1, campusCount: 1,
      quarantineCount: 0, conflictCount: 0 },timestamp);
    assert.ok((await read(enbw)).refreshProviders.includes("enbw"));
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
    // A lower-powered installation remains part of the proof even if the request excludes it.
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=149 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,lower.location.id]);
    assert.deepEqual(await scope(enbw),[0,0,2]); assert.deepEqual(await scope(second),[1,0,0]);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=150 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,lower.location.id]);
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
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=ANY($1)",[[primary,relay]]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[[primary,relay]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
