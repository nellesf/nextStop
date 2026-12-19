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
  // Saarbrücken, Martin-Luther-Str. 21. Cabinet and EVSE identifiers and ratings come
  // from the register and Eco-Movement 318477. The availability states are test data.
  const coordinate = { latitude: 49.238016, longitude: 7.005075 };
  const observations: NormalizedLocationObservation[] = [0,1].map(cabinet => {
    const sourceReference = { providerId: register, sourceRecordId: String(1154084-cabinet),
      observedAt: timestamp, fetchedAt: timestamp, qualityTier: "authority" as const, contentHash: hash };
    return { rawPayload: {}, location: { id: randomUUID(), name: operator, operatorName: operator, coordinate, active: true,
      address: { postalCode: "66111", city: "Saarbrücken", street: "Martin-Luther-Str.", houseNumber: "21" }, sourceReference,
      chargingPoints: [0,1].map(point => ({ id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: 400,
        nativeIdentity: cabinet === 0 ? "HYC_400_24BZ4670D" : "HYC_400_24BZ4671D",
        connectors: [{sourceValue:circleKCCS,maximumPowerKW:400},...(cabinet===0 && point===0
          ? [{sourceValue:circleKCHAdeMO,maximumPowerKW:100}] : [])], sourceReference,
        availability:{state:"unknown",isLive:false} })) } };
  });
  const fixtures = [
    ["72622*240569", "DE*CKE*EXD002493*02*1", "IEC_62196_T2_COMBO", 400000],
    ["72622*240571", "DE*CKE*EXD002493*02*3", "IEC_62196_T2_COMBO", 400000],
    ["72622*240570", "DE*CKE*EXD002493*02*2", "CHADEMO", 200000],
    ["69757*232571", "DE*CKE*EXD002493*01*1", "IEC_62196_T2_COMBO", 400000],
    ["69757*232572", "DE*CKE*EXD002493*01*2", "IEC_62196_T2_COMBO", 400000],
  ] as const;
  const catalog = new GermanSiteCatalogue(provider,timestamp);
  catalog.add({ id:"318477",original_id:"Spirii-50082",source:"datex2_ecomovement",publish:true,country:"DEU",
    operator:{name:"Spirii"},owner:{name:"Circle K"},address:"Martin-Luther-Str. 21",postal_code:"66111",city:"Saarbrücken",
    coordinates:{latitude:49.237831,longitude:7.005066},
    charging_pool:[{evses:fixtures.map(([original_uid,evse_id,standard,max_electric_power]) => ({
      original_uid, evse_id, status:"AVAILABLE",presence:"PRESENT",
      connectors:[{standard,max_electric_power,power_type:"DC",format:"CABLE"}],
    }))}] },timestamp);
  assert.equal(catalog.result()[0]?.points.length,4);
  const writer = new ProjectionWriter(pool), locations = observations.map(row=>row.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations,parks);
  const repo = new PostgresCandidateAvailability(pool);
  async function counts() {
    const response = await repo.read({ projectionId,candidateKind:"campus",minimumPowerKW:400,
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
    // This fixture has no chargecloud neighbourhood receipt. Even a bare
    // serial with the right format cannot establish the match on its own.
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
      "UPDATE nextstop.german_site_inventories SET points=$2 WHERE provider_id=$1 AND location_id='318477'",
      [provider,JSON.stringify(points)]);
    const registerPoint = locations[0]!.chargingPoints[0]!;
    const setConnectors = (connectors: typeof registerPoint.connectors) => pool.query(
      "UPDATE nextstop.normalized_charging_points SET connectors=$3 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId,registerPoint.id,JSON.stringify(connectors)]);
    await setSerial(1,"HYC_400_24BZ1124D");
    const withSourceAlternate = (powerKW: number | undefined) => mixed.map(point => {
      const cabinet = point.circleKCabinet;
      if (!cabinet?.alternate) return point;
      return {...point,circleKCabinet:{...cabinet,alternate:{evseKey:cabinet.alternate.evseKey,powerKW}}};
    });
    const withRegisterAlternate = (maximumPowerKW: number) => registerPoint.connectors.map(plug =>
      plug.sourceValue === circleKCHAdeMO ? {...plug,maximumPowerKW} : plug);
    await setInventory(withSourceAlternate(100));
    await setConnectors(withRegisterAlternate(200));
    assert.deepEqual(await counts(),[4,0,0,4]); // Both sources agree that CCS alone reaches 400 kW.
    for (const invalid of [undefined,0,-1,401,400]) {
      await setInventory(withSourceAlternate(invalid));
      assert.deepEqual(await counts(),[0,0,4,4]);
    }
    await setConnectors(withRegisterAlternate(400));
    assert.deepEqual(await counts(),[4,0,0,4]); // Both cables at the same maximum in both inventories.
    await setInventory(mixed);
    for (const invalid of [0,-1,401,400]) {
      await setConnectors(withRegisterAlternate(invalid));
      assert.deepEqual(await counts(),[0,0,4,4]);
    }
    await setConnectors(registerPoint.connectors);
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
    // Both possible assignments of a disabled 200 kW cable leave the two
    // confirmed 400 kW CCS positions usable. An unknown report does not.
    const setAlternate = (state: string) => pool.query(
      "UPDATE nextstop.availability_observations SET availability_state=$3 WHERE provider_id=$1 AND provider_evse_key=$2",
      [provider,alternate.replaceAll("*",""),state]);
    await setAlternate("out_of_service");
    assert.deepEqual(await counts(),[4,0,0,4]);
    await setAlternate("unknown");
    assert.deepEqual(await counts(),[3,0,1,4]);
    await refreshLiveProvider(pool,provider,{ now:()=>updated,inlineLiveRetention:false,downloadGermanFeed:()=>Promise.resolve({
      observations:[{nativeIdentity:alternate,providerEVSEKey:alternate.replaceAll("*",""),state:"occupied",
        observedAt:changeTime,sourceReference:{providerId:provider,sourceRecordId:alternate,qualityTier:"open_data",
          contentHash:hash,observedAt:changeTime,fetchedAt:changeTime,relayEVSEUid:"3"}}],
      observedAt:changeTime,fetchedAt:changeTime,sha256:"3".repeat(64),quarantineCount:0,kind:"delta",relayCursorAt:changeTime,
    }) });
    assert.deepEqual(await counts(),[3,1,0,4]);
    const unresolvedSources = async () => (await repo.read({ projectionId,candidateKind:"campus",minimumPowerKW:400,
      expiresAt:+updated+3600000,germanStatusPolicy:"lastReported" },[{id:campuses[0]!.id,operatorNames:[operator]}],
      new Date(+updated+61_000))).refreshScopes?.get(campuses[0]!.id)?.get(operator)?.providers;
    assert.deepEqual(await unresolvedSources(),[]);
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE provider_id=$1 AND provider_evse_key=$2",
      [provider,fixtures[1][1].replaceAll("*","")]);
    assert.deepEqual(await counts(),[2,1,1,4]);
    // Both individual states are known. A new report can still resolve the
    // ambiguity between the two possible assignments of the alternate cable.
    assert.deepEqual(await unresolvedSources(),[provider]);
    // A competing site claiming only the secondary cable still invalidates the association.
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
      points,observed_at,fetched_at,source_url,content_hash)
      SELECT provider_id,'360005','Spirii-999998',operator_name,'10115','Berlin','Teststr. 22',52.5,13.4,
        jsonb_build_array(mixed.point || '{"evseKey":"DECKEE222222"}'::jsonb),observed_at,fetched_at,source_url,content_hash
      FROM nextstop.german_site_inventories CROSS JOIN LATERAL
        (SELECT point FROM jsonb_array_elements(points) point WHERE point->'circleKCabinet' ? 'alternate' LIMIT 1) mixed
      WHERE provider_id=$1 AND location_id='318477'`, [provider]);
    assert.deepEqual(await counts(),[0,0,4,4]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='360005'",[provider]);
    // Same total and same connector multiset, but the register would imply a three-position cabinet.
    await pool.query("UPDATE nextstop.normalized_charging_points SET location_id=$1 WHERE projection_id=$2 AND charging_point_id=$3",
      [locations[0]!.id,projectionId,locations[1]!.chargingPoints[0]!.id]);
    assert.deepEqual(await counts(),[0,0,4,4]);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id IN ('318477','360005')",[provider]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1 AND source_hash IN ($2,$3)",[provider,hash,"3".repeat(64)]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
