import { eroundDirectoryParameter } from "../../src/persistence/viafrei-targets.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { availabilityQuery, PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { reviewedSiteParameter } from "../../src/persistence/reviewed-site-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

// The six BNetzA installation records at Augsburg Ost (November 12 register)
// and the six EVSE IDs at Eco-Movement location 328996. In the December 9
// snapshot only E211002 was available; timestamps below use the test clock.
export async function verifyAugsburgNamedSite(pool: Pool): Promise<void> {
  const projection = randomUUID(), snapshot = randomUUID();
  const register = bundesnetzagenturDescriptor.id, provider = "ionity_ecomovement", operator = "IONITY GmbH";
  const now = new Date("2026-12-09T12:00:00Z"), observedAt = now.toISOString(), hash = "a".repeat(64);
  const connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const sourceRecords = ["1039490","1039491","1039492","1039493","1125516","1125517"];
  const keys = ["DEIOYE211001","DEIOYE211002","DEIOYE211003","DEIOYE211004","DEIOYE211005","DEIOYE211006"];
  const points = keys.map(evseKey => ({ evseKey, powerKW: 350, connector }));
  const records = sourceRecords.map((record, i): NormalizedLocationObservation => {
    const key = i >= 4 ? keys[i] : undefined;
    const sourceReference = { providerId: register, sourceRecordId: record, qualityTier: "authority" as const,
      observedAt, fetchedAt: observedAt, contentHash: hash };
    return { rawPayload: {}, location: {
      id: stableId("charging-location", [register,record]), name: key ? "Augsburg Ost" : operator, operatorName: operator,
      address: { city: "Augsburg", postalCode: "86169", street: key ? "Mühlhauser Str." : "Augsburg Ost", houseNumber: key ? "51c" : "0" },
      coordinate: key ? { latitude: 48.411614, longitude: 10.914898 } : { latitude: 48.412051, longitude: 10.912778 },
      active: true, sourceReference, chargingPoints: [{
        id: stableId("charging-point",[register,record,"1"]), identityDecision: key ? "exact" : "unresolved",
        ...(key && { nativeIdentity: key.replace("DEIOYE","DE*IOY*E"), providerEVSEKey: key, canonicalEVSEIdentity: key }),
        maximumPowerKW: 350, connectors: [{ sourceValue: connector, maximumPowerKW: 350 }],
        availability: { state: "unknown", isLive: false }, sourceReference,
      }],
    } };
  });
  const locations = records.map(r => r.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations, parks);
  const park = parks[0], campus = campuses[0]; assert.ok(park && campus);
  const writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  const counts = async (kind: "park" | "campus") => {
    const reading = await repo.read({ projectionId: projection, candidateKind: kind, minimumPowerKW: 300,
      germanStatusPolicy: "lastReported", expiresAt: +now+3_600_000 }, [{ id: kind === "park" ? park.id : campus.id, operatorNames: [operator] }], now);
    const status = reading.candidates[0]?.availability; assert.ok(status);
    return [status.total,status.knownAvailable,status.knownUnavailable,status.unknown];
  };
  try {
    await writer.create({ id: projection, sourceDatasetHash: hash, sourceObservedAt: observedAt, builtAt: observedAt,
      coverageStatus: "complete", activeSources: [register], unavailableSources: [] });
    await writer.writeObservations(projection,records);
    await writer.writeParks(projection,parks);
    await writer.writeCampuses(projection,campuses);
    await writer.publish(projection,{ locationCount: 6, chargingPointCount: 6, parkCount: parks.length, campusCount: campuses.length,
      quarantineCount: 0, conflictCount: 0 },observedAt);
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
      VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`, [snapshot,provider,hash,now]);
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
        points,observed_at,fetched_at,source_url,content_hash)
      VALUES ($1,'328996','IONITY-28','IONITY','86169','Augsburg','Rastanlage Augsburg Ost, A8',
        48.411614,10.914898,$2,$3,$3,'https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/328996',$4)`,
      [provider,JSON.stringify(points),now,hash]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,$2,key,key,CASE WHEN n=2 THEN 'available' ELSE 'occupied' END,$4,'{}'::jsonb
      FROM unnest($3::text[]) WITH ORDINALITY AS evse(key,n)`, [snapshot,provider,keys,now]);
    for (const kind of ["park","campus"] as const) assert.deepEqual(await counts(kind),[6,1,5,0]);
    await verifyIndexedOwnerLookup(pool,projection,campus.id,operator,now);
    // Both anchors remain exactly readable even if the group proof fails.
    const exactOnly = [6,0,2,4];
    await pool.query("UPDATE nextstop.german_site_inventories SET postal_code='86168' WHERE provider_id=$1 AND location_id='328996'",[provider]);
    assert.deepEqual(await counts("campus"),exactOnly);
    await pool.query("UPDATE nextstop.german_site_inventories SET postal_code='86169' WHERE provider_id=$1 AND location_id='328996'",[provider]);
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET coordinate=ST_SetSRID(ST_MakePoint(10.9119,48.412051),4326)
      WHERE projection_id=$1 AND address->>'houseNumber'='0'`,[projection]);
    assert.deepEqual(await counts("park"),exactOnly);
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET coordinate=ST_SetSRID(ST_MakePoint(10.912778,48.412051),4326)
      WHERE projection_id=$1 AND address->>'houseNumber'='0'`,[projection]);
    // An adjacent location of the same operator with disjoint keys rules out an inference for the unnamed slots.
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      SELECT provider_id,'neighbor','neighbor',operator_name,postal_code,city,'A8 Nachbarstandort',latitude,longitude,
        jsonb_build_array(jsonb_set(points->0,'{evseKey}','"DEIOYE999999"')), observed_at,fetched_at,source_url,content_hash
      FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='328996'`,[provider]);
    assert.deepEqual(await counts("park"),exactOnly);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='neighbor'",[provider]);
    // One surviving anchor is insufficient, even when total, power and coordinates match.
    await pool.query("UPDATE nextstop.normalized_charging_locations SET name='Augsburg West' WHERE projection_id=$1 AND location_id=$2",
      [projection,locations[4]!.id]);
    assert.deepEqual(await counts("park"),exactOnly);
    await pool.query("UPDATE nextstop.normalized_charging_locations SET name='Augsburg Ost' WHERE projection_id=$1 AND location_id=$2",
      [projection,locations[4]!.id]);
    assert.deepEqual(await counts("park"),[6,1,5,0]);
    await pool.query("UPDATE nextstop.german_site_inventories SET points=points-0 WHERE provider_id=$1 AND location_id='328996'",[provider]);
    assert.deepEqual(await counts("park"),exactOnly);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id IN ('328996','neighbor')",[provider]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[snapshot]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projection]);
  }
}

interface PlanNode {
  "Index Name"?: string;
  "Subplan Name"?: string;
  "Actual Loops": number;
  Plans?: PlanNode[];
}

function nodes(plan: PlanNode): PlanNode[] {
  return [plan,...(plan.Plans ?? []).flatMap(nodes)];
}

async function verifyIndexedOwnerLookup(pool: Pool, projection: string, campus: string, operator: string, now: Date) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // At national scale a search for the first *other* owner scanned every site once per EVSE.
    await client.query(`INSERT INTO nextstop.german_site_inventories
      SELECT provider_id,'plan-'||n,'plan-'||n,'Another operator','99999','Other city','Teststraße '||n,50,10,
        jsonb_build_array(jsonb_set(points->0,'{evseKey}',to_jsonb('DEPLANEVSE'||n))),observed_at,fetched_at,source_url,content_hash
      FROM nextstop.german_site_inventories CROSS JOIN generate_series(1,4096) n
      WHERE provider_id='ionity_ecomovement' AND location_id='328996'`);
    await client.query("ANALYZE nextstop.german_site_inventories");
    const result = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${availabilityQuery}`,
      [projection,"campus",300,JSON.stringify([{ id: campus,operatorNames:[operator] }]),
        new Date(+now-300_000),new Date(+now-60_000),now,reviewedSiteParameter,true,eroundDirectoryParameter]);
    const ownerLookup = nodes(result.rows[0]!["QUERY PLAN"][0]!.Plan).find(n => n["Subplan Name"]==="CTE owners");
    assert.ok(ownerLookup);
    assert.ok(nodes(ownerLookup).some(n => n["Index Name"]==="german_site_inventories_points" && n["Actual Loops"]>0));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
