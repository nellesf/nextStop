import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";

export async function verifyEweLegacySiteAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-09T15:00:00Z");
  const time = now.toISOString(), hash = "c".repeat(64), operator = "EWE Go GmbH";
  const registerId = bundesnetzagenturDescriptor.id;
  const provider = "ewe_go", relay = "chargecloud", eco = "ionity_ecomovement";
  const registry: NormalizedLocationObservation[] = [];
  for await (const parsed of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/ewe-lauingen.csv", import.meta.url)),
    observedAt: "2026-11-12T00:00:00Z", fetchedAt: time,
  })) {
    assert.equal(parsed.kind, "observation");
    registry.push(parsed.observation);
  }
  assert.equal(registry.length, 1);
  const location = registry[0]!.location;
  const oldKeys = location.chargingPoints.map(point => point.canonicalEVSEIdentity);
  assert.deepEqual(oldKeys, ["DE2GOEMCD04761A1", "DE2GOEMCD04761A2"]);
  const sourceKeys = ["DEEWEE012451S0101", "DEEWEE012451S0102"];
  const sourceSite = "393814", neighbor = randomUUID();
  const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const points = sourceKeys.map(evseKey => ({ evseKey, powerKW: 150, connector: ccs }));
  const parks = buildChargingParkProjection([location]);
  const campuses = buildChargingCampusProjection([location], parks);
  const repository = new PostgresCandidateAvailability(pool), writer = new ProjectionWriter(pool);
  const sources = [provider, relay, eco] as const;
  const snapshots = new Map<string, string>(sources.map(source => [source, randomUUID()]));
  const setPoints = (inventory: unknown) => pool.query(
    "UPDATE nextstop.german_site_inventories SET points=$3 WHERE provider_id=$1 AND location_id=$2",
    [provider,sourceSite,JSON.stringify(inventory)]);
  async function expectCounts(expected: number[], reason: string, minimumPowerKW: MinimumPowerKW = 150,
    candidateKind: "park" | "campus" = "park", requestedOperator = operator, asOf = now) {
    const id = candidateKind === "park" ? parks[0]!.id : campuses[0]!.id;
    const result = await repository.read({ projectionId, candidateKind, minimumPowerKW,
      expiresAt: +asOf+3_600_000, germanStatusPolicy: "lastReported" }, [{ id, operatorNames: [requestedOperator] }], asOf);
    const availability = result.candidates[0]?.availability;
    assert.ok(availability, reason);
    assert.deepEqual([availability.knownAvailable, availability.knownUnavailable, availability.unknown], expected, reason);
  }
  async function insertReading(source: string, evseKey: string, state: "available" | "occupied") {
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,$2,$3,$3,$4,$5,$6)`, [snapshots.get(source),source,evseKey,state,time,
      JSON.stringify({providerId:source,sourceRecordId:evseKey,observedAt:time,fetchedAt:time,contentHash:hash,
        qualityTier:source === provider ? "operator" : "open_data"})]);
  }
  try {
    await writer.create({ id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      activeSources:[registerId],unavailableSources:[],coverageStatus:"complete" });
    await writer.writeObservations(projectionId,registry);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:1,chargingPointCount:2,parkCount:1,campusCount:1,
      conflictCount:0,quarantineCount:0},time);
    for (const [source, snapshot] of snapshots) {
      await pool.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`, [snapshot,source,hash,time]);
      await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)",[source,time]);
    }
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash,geographic_unique)
      VALUES ($1,$2,$3,'DE*EWE','89415','Lauingen (Donau)','Werner-von-Siemens-Straße 4',48.57513,10.44796,
        $4,$5,$5,$6,$7,true)`, [provider,sourceSite,randomUUID(),JSON.stringify(points),time,
      "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/"+sourceSite,hash]);
    await insertReading(provider,sourceKeys[0]!, "available");
    await insertReading(provider,sourceKeys[1]!, "occupied");

    await expectCounts([1,1,0],"the two complete Lauingen inventories support only an operator aggregate");
    await expectCounts([1,1,0],"campus counts each real EWE outlet once",150,"campus");
    const first = location.chargingPoints[0]!;
    const duplicateLocation = randomUUID();
    const duplicateSource = {...location.sourceReference,sourceRecordId:"1999999",contentHash:"e".repeat(64)};
    await writer.writeObservations(projectionId,[{rawPayload:{},location:{...location,id:duplicateLocation,
      coordinate:{latitude:51,longitude:10},sourceReference:duplicateSource,
      chargingPoints:[{...first,id:randomUUID(),sourceReference:duplicateSource}]}}]);
    await expectCounts([0,0,2],"a distant active register installation also claims an old ID");
    await pool.query("DELETE FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2",[projectionId,duplicateLocation]);
    await writer.writeQuarantines(projectionId,[{providerId:registerId,
      summary:{rowNumber:2,sourceRecordId:"1888888",issueCodes:["invalid_charging_point_1"]},
      rawPayload:{Betreiber:operator,Breitengrad:"48,575127",Längengrad:"10,448041",Status:"In Betrieb"}}]);
    await expectCounts([0,0,2],"a nearby quarantined authority record prevents site uniqueness");
    await pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1 AND provider_id=$2",[projectionId,registerId]);
    for (const source of sources) {
      await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2::timestamptz-interval '49 hours' WHERE provider_id=$1",[source,time]);
      await expectCounts([0,0,2],"the complete-catalogue receipt does not match the active snapshot for "+source);
      await pool.query("UPDATE nextstop.availability_snapshots SET german_site_catalog_at=$2::timestamptz-interval '49 hours' WHERE id=$1",[snapshots.get(source),time]);
      await expectCounts([0,0,2],"matching receipts older than 48 hours cannot rule out competitors for "+source);
      await pool.query("UPDATE nextstop.availability_snapshots SET german_site_catalog_at=$2 WHERE id=$1",[snapshots.get(source),time]);
      await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2 WHERE provider_id=$1",[source,time]);
    }
    await pool.query("UPDATE nextstop.german_site_inventories SET geographic_unique=false WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    await expectCounts([0,0,2],"the publisher does not confirm a unique site");
    await pool.query("UPDATE nextstop.german_site_inventories SET geographic_unique=true WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    await pool.query("INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate) SELECT $1,$2,$3,coordinate FROM nextstop.normalized_charging_locations WHERE projection_id=$4 AND location_id=$5",
      [relay,neighbor,[operator],projectionId,location.id]);
    await expectCounts([0,0,2],"another publisher claims a nearby EWE site even without a complete inventory");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=$2",[relay,neighbor]);

    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash,geographic_unique)
      SELECT $3,$4,$4,$5,postal_code,city,address,latitude,longitude,points,observed_at,fetched_at,source_url,content_hash,true
      FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2`,[provider,sourceSite,relay,neighbor,operator]);
    await expectCounts([1,1,0],"an identical corroborating inventory adds no second set of points");
    await pool.query("UPDATE nextstop.german_site_inventories SET points=$3 WHERE provider_id=$1 AND location_id=$2",
      [relay,neighbor,JSON.stringify([{...points[0],evseKey:oldKeys[0]},points[1]])]);
    await expectCounts([0,0,2],"a current catalogue still contains a register ID");
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2",[relay,neighbor]);

    await insertReading(eco,oldKeys[0]!, "occupied");
    await expectCounts([0,1,1],"a current legacy observation survives only through its own exact identity");
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1 AND provider_evse_key=$2",
      [snapshots.get(eco),oldKeys[0]]);

    await setPoints([points[0],{...points[1],evseKey:sourceKeys[0]}]);
    await expectCounts([0,0,2],"distinct operator outlets are required");
    await setPoints([points[0],{...points[1],evseKey:"DEOTHE112233"}]);
    await expectCounts([0,0,2],"every source outlet must have the dedicated EWE issuer");
    await setPoints([points[0],{...points[1],powerKW:100}]);
    await expectCounts([0,0,2],"one wrong rating invalidates the operator aggregate");
    await setPoints(points);
    await pool.query("UPDATE nextstop.german_site_inventories SET latitude=latitude+0.001 WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    await expectCounts([0,0,2],"identical addresses outside 50 metres cannot activate the legacy rule");
    await pool.query("UPDATE nextstop.german_site_inventories SET latitude=48.57513,address='Werner-von-Siemens-Straße 6' WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    await expectCounts([0,0,2],"a different house number at the same pin is insufficient");
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Werner-von-Siemens-Straße 4',operator_name='EWE Go' WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    await expectCounts([0,0,2],"a similar label cannot substitute for the dedicated EWE publisher label");
    await pool.query("UPDATE nextstop.german_site_inventories SET operator_name='DE*EWE' WHERE provider_id=$1 AND location_id=$2",[provider,sourceSite]);
    const otherOperator = "EWE Go Partner GmbH";
    await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,location.id,otherOperator]);
    await expectCounts([0,0,2],"a similar register operator cannot use the legacy EWE rule",150,"park",otherOperator);
    await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$3 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,location.id,operator]);
    const setRegisterKey = (native: string) => pool.query(`UPDATE nextstop.normalized_charging_points
      SET canonical_evse_identity=replace($3,'*',''),provider_evse_key=replace($3,'*',''),native_identity=$3
      WHERE projection_id=$1 AND charging_point_id=$2`,[projectionId,first.id,native]);
    await setRegisterKey("DE*2GO*EOTHER1234");
    await expectCounts([0,0,2],"old issuing party alone does not establish an EMCD site");
    await setRegisterKey(first.nativeIdentity!);

    // Give one outlet a different but matching rating in both inventories. A whole-site count
    // remains provable. Selecting just the stronger unidentified slot cannot assign its status.
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=100,connectors=$3 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId,first.id,JSON.stringify([{sourceValue:ccs,maximumPowerKW:100}])]);
    await setPoints([{...points[0],powerKW:100},points[1]]);
    await expectCounts([1,1,0],"all mixed-power outlets still count together",100);
    await expectCounts([0,0,1],"a power filter selecting one EWE outlet cannot resolve the old and new IDs");

    const persisted = await pool.query<{key:string}>(`SELECT canonical_evse_identity AS key FROM nextstop.normalized_charging_points
      WHERE projection_id=$1 ORDER BY canonical_evse_identity`,[projectionId]);
    assert.deepEqual(persisted.rows.map(row=>row.key),oldKeys);

    // A real direct-status fallback at chargecloud briefly made independent EWE
    // site aggregates unknown. Exercise both a new snapshot and its repeated hash.
    await pool.query(`UPDATE nextstop.availability_snapshots SET german_projection_id=$2,
      german_relay_full_at=$3,german_relay_cursor_at=$3 WHERE id=$1`,[snapshots.get(relay),projectionId,time]);
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash,geographic_unique)
      SELECT $3,$4,$4,'Example',postal_code,city,address,latitude+1,longitude,$5::jsonb,observed_at,fetched_at,source_url,content_hash,true
      FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2`,
    [provider,sourceSite,relay,neighbor,JSON.stringify([{evseKey:"DECCOE1",powerKW:150,connector:ccs}])]);
    const asOf = new Date(+now + 60_000), packetTime = asOf.toISOString();
    const refresh = (at: Date) => refreshLiveProvider(pool, relay, { now: () => at, inlineLiveRetention: false,
      downloadGermanFeed: (id, options) => downloadGermanLiveFeed(id, { ...options, fetchImplementation: input => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/sources")) return Promise.resolve(new Response(null, {status:503}));
        assert.equal(url.hostname,"mobilithek.info");
        return Promise.resolve(Response.json({messageContainer:{
          exchangeInformation:{exchangeContext:{codedExchangeProtocol:{value:"deltaPush"}},
            dynamicInformation:{exchangeStatus:{value:"online"},messageGenerationTimestamp:packetTime}},
          payload:[{aegiEnergyInfrastructureStatusPublication:{publicationTime:packetTime,
            publicationCreator:{country:"DE",nationalIdentifier:"DE-NAP-chargecloud GmbH"},
            energyInfrastructureSiteStatus:[{energyInfrastructureStationStatus:[{refillPointStatus:[
              {aegiElectricChargingPointStatus:{reference:{idG:"DE*CCO*E1"},lastUpdated:packetTime,status:{value:"occupied"}}}
            ]}]}]}}] }}));
      } }) });
    const direct = await refresh(asOf);
    assert.equal(direct.kind,"published");
    const later = new Date(+asOf + 30_000);
    try {
      await expectCounts([1,1,0],"the complete EWE site survives a direct chargecloud status update",100,"campus",operator,asOf);
      const repeated = await refresh(later);
      assert.equal(repeated.kind,"unchanged");
      assert.equal(repeated.snapshotId,direct.snapshotId);
      await expectCounts([1,1,0],"unchanged DATEX cannot clear or renew geographic evidence",100,"park",operator,later);
      const proof = await pool.query<{catalog:Date; full:Date; cursor:Date; receipt:Date}>(`
        SELECT s.german_site_catalog_at AS catalog,s.german_relay_full_at AS full,s.german_relay_cursor_at AS cursor,
          c.fetched_at AS receipt FROM nextstop.availability_snapshots s JOIN nextstop.german_geographic_catalogues c
          USING(provider_id) WHERE s.id=$1 AND s.status='active'`,[direct.snapshotId]);
      assert.deepEqual(Object.values(proof.rows[0]!).map(date=>date.toISOString()),[time,time,time,time]);
      const reading = await pool.query<{availability_state:string}>(`SELECT availability_state FROM nextstop.availability_observations
        WHERE snapshot_id=$1 AND provider_evse_key='DECCOE1'`,[direct.snapshotId]);
      assert.equal(reading.rows[0]?.availability_state,"occupied");
    } finally { await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[direct.snapshotId]); }
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=$2",[relay,neighbor]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE (provider_id=$1 AND location_id=$2) OR (provider_id=$3 AND location_id=$4)",
      [provider,sourceSite,relay,neighbor]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[sources]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1::uuid[])",[[...snapshots.values()]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
