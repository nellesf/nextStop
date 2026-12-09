import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { circleKCCS, circleKCHAdeMO } from "../../src/providers/mobilithek/circle-k-cabinets.js";

export async function verifyCircleKCabinetAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), at = new Date("2026-12-09T14:00:00Z");
  const provider = "ionity_ecomovement", operator = "Circle K Deutschland GmbH";
  const hash = "2".repeat(64), timestamp = at.toISOString(), register = bundesnetzagenturDescriptor.id;
  const updated = new Date(+at + 60_000), changeTime = updated.toISOString();
  const coordinate = { latitude: 53.552, longitude: 9.91 };
  const observations: NormalizedLocationObservation[] = [0,1].map(cabinet => {
    const sourceReference = { providerId: register, sourceRecordId: String(1212345+cabinet),
      observedAt: timestamp, fetchedAt: timestamp, qualityTier: "authority" as const, contentHash: hash };
    return { rawPayload: {}, location: { id: randomUUID(), name: operator, operatorName: operator, coordinate, active: true,
      address: { postalCode: "22765", city: "Hamburg", street: "Teststraße", houseNumber: "15" }, sourceReference,
      chargingPoints: [0,1].map(point => ({ id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: 300,
        connectors: [{sourceValue:circleKCCS,maximumPowerKW:300},...(cabinet===0 && point===0
          ? [{sourceValue:circleKCHAdeMO,maximumPowerKW:100}] : [])], sourceReference,
        availability:{state:"unknown",isLive:false} })) } };
  });
  const fixtures = [
    ["101*1", "DE*CKE*E111111", "IEC_62196_T2_COMBO", 300000],
    ["101*2", "DE*CKE*E111112", "IEC_62196_T2_COMBO", 300000],
    ["101*3", "DE*CKE*E111113", "CHADEMO", 100000],
    ["102*1", "DE*CKE*E111121", "IEC_62196_T2_COMBO", 300000],
    ["102*2", "DE*CKE*E111122", "IEC_62196_T2_COMBO", 300000],
  ] as const;
  const catalog = new GermanSiteCatalogue(provider,timestamp);
  catalog.add({ id:"360004",original_id:"Spirii-999999",source:"datex2_ecomovement",publish:true,country:"DEU",
    operator:{name:"Spirii"},owner:{name:"Circle K"},address:"Teststr. 15",postal_code:"22765",city:"Hamburg",coordinates:coordinate,
    charging_pool:[{evses:fixtures.map(([original_uid,evse_id,standard,max_electric_power]) => ({
      original_uid, evse_id, status:"AVAILABLE",presence:"PRESENT",
      connectors:[{standard,max_electric_power,power_type:"DC",format:"CABLE"}],
    }))}] },timestamp);
  assert.equal(catalog.result()[0]?.points.length,4);
  const writer = new ProjectionWriter(pool), locations = observations.map(row=>row.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations,parks);
  const repo = new PostgresCandidateAvailability(pool);
  async function counts() {
    const response = await repo.read({ projectionId,candidateKind:"campus",minimumPowerKW:300,
      expiresAt:+updated+3600000,germanStatusPolicy:"lastReported" },[{id:campuses[0]!.id,operatorNames:[operator]}],updated);
    const v=response.candidates[0]!.availability;
    return [v.knownAvailable,v.knownUnavailable,v.unknown,v.total];
  }
  await writer.create({ id:projectionId,sourceDatasetHash:hash,builtAt:timestamp,sourceObservedAt:timestamp,
    coverageStatus:"complete",activeSources:[register],unavailableSources:[] });
  try {
    await writer.writeObservations(projectionId,observations);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount:2,chargingPointCount:4,parkCount:1,campusCount:1,
      quarantineCount:0,conflictCount:0 },timestamp);
    await refreshLiveProvider(pool,provider,{ now:()=>at,inlineLiveRetention:false,downloadGermanFeed:()=>Promise.resolve({
      observations:fixtures.map(([,nativeIdentity],index)=>({nativeIdentity,providerEVSEKey:nativeIdentity.replaceAll("*",""),
        state:"available" as const,observedAt:timestamp,sourceReference:{providerId:provider,sourceRecordId:nativeIdentity,
          qualityTier:"open_data" as const,contentHash:hash,observedAt:timestamp,fetchedAt:timestamp,relayEVSEUid:String(index+1)}})),
      observedAt:timestamp,fetchedAt:timestamp,sha256:hash,quarantineCount:0,kind:"snapshot",
      relayCursorAt:timestamp,inventoryScope:"published_DEU_locations",siteInventories:catalog.result(),
    }) });
    assert.deepEqual(await counts(),[4,0,0,4]);
    // BNetzA can repeat a cabinet serial in both EVSE fields. The serial is
    // corroborating cabinet evidence only, and the complete hardware still has to match.
    async function setSerial(cabinet: number, value: string | null, point?: number) {
      const location = locations[cabinet]!;
      await pool.query(`UPDATE nextstop.normalized_charging_points
        SET native_identity=$3,provider_evse_key=$4 WHERE projection_id=$1 AND location_id=$2
          AND ($5::uuid IS NULL OR charging_point_id=$5)`,
        [projectionId,location.id,value,value?.replace(/[^A-Z0-9]/gi,"").toUpperCase() ?? null,
          point === undefined ? null : location.chargingPoints[point]!.id]);
    }
    await setSerial(0,"HYC_300_23BZ5178B");
    for (const serial of ["Seriennummer: 23BZ4885B","Seriennummer 23BZ2964B",
      "Serial number HYC300 - 23BZ3798B","Serialnumber HYC400-24BZ1247D","HYC_400_24BZ1124D"]) {
      await setSerial(1,serial);
      assert.deepEqual(await counts(),[4,0,0,4],serial);
    }
    for (const serial of ["Seriennummer: unbekannt","23BZ4885B","HYC_400_23BZ4885B_1",
      "DE*CKE*E111111","HYC_400_23BZ5178B"]) {
      await setSerial(1,serial);
      assert.deepEqual(await counts(),[0,0,4,4],serial);
    }
    await setSerial(1,"HYC_400_24BZ1124D");
    await setSerial(1,"HYC_400_24BZ1125D",0);
    assert.deepEqual(await counts(),[0,0,4,4]);
    const mixed = catalog.result()[0]!.points;
    const pureCCS = mixed.map(p => ({evseKey:p.evseKey,powerKW:p.powerKW,connector:circleKCCS,
      circleKCabinet:{id:p.circleKCabinet!.id,connector:circleKCCS}}));
    const setInventory = (points: unknown) => pool.query(
      "UPDATE nextstop.german_site_inventories SET points=$2 WHERE provider_id=$1 AND location_id='360004'",
      [provider,JSON.stringify(points)]);
    const registerPoint = locations[0]!.chargingPoints[0]!;
    const setConnectors = (connectors: typeof registerPoint.connectors) => pool.query(
      "UPDATE nextstop.normalized_charging_points SET connectors=$3 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId,registerPoint.id,JSON.stringify(connectors)]);
    await setSerial(1,"HYC_400_24BZ1124D");
    await setInventory(pureCCS);
    assert.deepEqual(await counts(),[0,0,4,4]); // The register still has an alternate cable.
    await setConnectors(registerPoint.connectors.filter(c => c.sourceValue === circleKCCS));
    assert.deepEqual(await counts(),[4,0,0,4]);
    await setInventory(pureCCS.map((p,i) => i === 0 ? {...p,circleKCabinet:{...p.circleKCabinet,id:"999"}} : p));
    assert.deepEqual(await counts(),[0,0,4,4]); // Equal power and point count, different cabinet grouping.
    await setConnectors(registerPoint.connectors);
    await setInventory(mixed);
    await setSerial(0,null);
    await setSerial(1,null);
    const alternate = fixtures[2][1];
    await refreshLiveProvider(pool,provider,{ now:()=>updated,inlineLiveRetention:false,downloadGermanFeed:()=>Promise.resolve({
      observations:[{nativeIdentity:alternate,providerEVSEKey:alternate.replaceAll("*",""),state:"occupied",
        observedAt:changeTime,sourceReference:{providerId:provider,sourceRecordId:alternate,qualityTier:"open_data",
          contentHash:hash,observedAt:changeTime,fetchedAt:changeTime,relayEVSEUid:"3"}}],
      observedAt:changeTime,fetchedAt:changeTime,sha256:"3".repeat(64),quarantineCount:0,kind:"delta",relayCursorAt:changeTime,
    }) });
    assert.deepEqual(await counts(),[3,1,0,4]);
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE provider_id=$1 AND provider_evse_key=$2",
      [provider,"DECKEE111112"]);
    assert.deepEqual(await counts(),[2,1,1,4]);
    // A competing site claiming only the secondary cable still invalidates the association.
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
      points,observed_at,fetched_at,source_url,content_hash)
      SELECT provider_id,'360005','Spirii-999998',operator_name,'10115','Berlin','Teststr. 22',52.5,13.4,
        jsonb_build_array(points->0 || '{"evseKey":"DECKEE222222"}'::jsonb),observed_at,fetched_at,source_url,content_hash
      FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='360004'`, [provider]);
    assert.deepEqual(await counts(),[0,0,4,4]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='360005'",[provider]);
    // Same total and same connector multiset, but the register would imply a three-position cabinet.
    await pool.query("UPDATE nextstop.normalized_charging_points SET location_id=$1 WHERE projection_id=$2 AND charging_point_id=$3",
      [locations[0]!.id,projectionId,locations[1]!.chargingPoints[0]!.id]);
    assert.deepEqual(await counts(),[0,0,4,4]);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id IN ('360004','360005')",[provider]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1 AND source_hash IN ($2,$3)",[provider,hash,"3".repeat(64)]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
