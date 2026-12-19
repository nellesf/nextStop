import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { LiveObservations, ocpiStatus } from "../../src/providers/mobilithek/observations.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";

// Source extracts: BNetzA 12 Nov 2026 and Eco-Movement/MobiData BW 8 Dec 2026
// (Bremen, 19 Dec 2026).
// Each raw site retains every original cabinet, cable, status and connector rating.
interface SourceFixture {
  readonly charging_pool: readonly { evses: readonly {
    evse_id: string; original_uid: string; status: string; last_updated: string; status_last_updated?: string;
  }[] }[];
}

export async function verifyCircleKSiteSpellings(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-19T10:46:50Z"), time = now.toISOString();
  const registerId = bundesnetzagenturDescriptor.id, eco = "ionity_ecomovement", peer = "chargecloud";
  const operator = "Circle K Deutschland GmbH", hash = "1".repeat(64), peerSnapshot = randomUUID();
  const register: NormalizedLocationObservation[] = [];
  for await (const row of readBundesnetzagenturCSV({ observedAt:time,fetchedAt:time,
    filePath:fileURLToPath(new URL("../fixtures/bundesnetzagentur/circle-k-cabinets.csv",import.meta.url)) })) {
    assert.equal(row.kind,"observation"); register.push(row.observation);
  }
  const catalogue = new GermanSiteCatalogue(eco,time);
  const live = new LiveObservations(eco,"https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations",time);
  const rawSites = JSON.parse(await readFile(new URL("../fixtures/mobilithek/circle-k-cabinets.json",import.meta.url),"utf8")) as SourceFixture[];
  for (const site of rawSites) {
    catalogue.add(site,time);
    for (const cabinet of site.charging_pool) for (const point of cabinet.evses) {
      const state = ocpiStatus(point.status); assert.ok(state);
      live.add(point.evse_id,state,point.status_last_updated ?? point.last_updated,point,time,false,point.original_uid);
    }
  }
  const feed = {...live.result("snapshot",time),...catalogue.reconciliation(),inventoryScope:"published_DEU_locations" as const};
  assert.equal(feed.siteInventories.length,4); assert.equal(feed.observations.length,25);
  const locations = register.map(row=>row.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks), writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  assert.equal(campuses.length,4);
  const read = async (city: string, expected: readonly number[]) => {
    const location = locations.find(l=>l.address.city===city); assert.ok(location);
    const campus = campuses.find(c=>c.memberLocationIds.includes(location.id)); assert.ok(campus);
    const result = await repo.read({ projectionId,candidateKind:"campus",minimumPowerKW:300,
      expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported" },[{id:campus.id,operatorNames:[operator]}],now);
    const v = result.candidates[0]!.availability;
    assert.deepEqual([v.knownAvailable,v.knownUnavailable,v.unknown],expected,city);
  };
  const setEckentalAddress = (address: string) => pool.query(
    "UPDATE nextstop.german_site_inventories SET address=$1 WHERE provider_id=$2 AND location_id='317245'",[address,eco]);
  const clearCompetitors = () => pool.query(
    "DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=ANY($2)",
    [peer,["circle-k-neighbour-317245","circle-k-neighbour-317227"]]);
  let publishedSnapshot: string | undefined;
  try {
    await writer.create({ id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      activeSources:[registerId],unavailableSources:[],coverageStatus:"complete" });
    await writer.writeObservations(projectionId,register); await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount:11,chargingPointCount:19,parkCount:parks.length,campusCount:campuses.length,
      conflictCount:0,quarantineCount:0 },time);
    const publication = await refreshLiveProvider(pool,eco,{ now:()=>now,inlineLiveRetention:false,downloadGermanFeed:()=>Promise.resolve(feed) });
    publishedSnapshot = publication.snapshotId;
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
      VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[peerSnapshot,peer,hash,time]);
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)",[peer,time]);
    // Europaallee 5A has three unlabelled serials repeated on pairs of slots,
    // six physical CCS positions and two alternate CHAdeMO reports.
    await read("Bremen",[6,0,0]);
    const bremen = locations.find(l=>l.sourceReference.sourceRecordId==="1168286")!;
    const setSerial = (serial:string, slot?:string) => pool.query(`UPDATE nextstop.normalized_charging_points
      SET native_identity=$3,provider_evse_key=$3 WHERE projection_id=$1 AND location_id=$2
        AND ($4::uuid IS NULL OR charging_point_id=$4)`,[projectionId,bremen.id,serial,slot ?? null]);
    await setSerial("23BZ5178B",bremen.chargingPoints[0]!.id);
    await read("Bremen",[0,0,6]); // The two slots disagree.
    await setSerial("23BZ9372B");
    await read("Bremen",[0,0,6]); // The second cabinet already claims this serial.
    await setSerial("23BZ5179");
    await read("Bremen",[0,0,6]); // Missing suffix.
    await setSerial("23BZ5179B");
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Europaallee 5B' WHERE provider_id=$1 AND location_id='317227'",[eco]);
    await read("Bremen",[0,0,6]); // Geographic proximity alone cannot prove a bare serial.
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Europaallee 5A' WHERE provider_id=$1 AND location_id='317227'",[eco]);
    await read("Bremen",[6,0,0]);
    await read("Idstein",[1,1,0]); await read("Suhl",[2,0,0]); await read("Eckental",[6,0,0]);
    // The two lower-power single cabinets must still have distinct serials.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity='HYC 150_23BZ4977A'
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'='1119474'`,[projectionId]);
    await read("Idstein",[0,0,2]);
    // Weak alternate ratings differ in Eckental. Any change to its civic identity
    // leaves only the geographic rule, which requires exact connector ratings.
    for (const address of ["Dr. Otto-Leich Str. 8a","Dr. Otto-Leich Str. 8-9","Dr. Otto-Reich Str. 8"]) {
      await setEckentalAddress(address); await read("Eckental",[0,0,6]);
    }
    await setEckentalAddress("Dr. Otto-Leich Str. 8");
    await pool.query("UPDATE nextstop.german_site_inventories SET city='Eckental Mitte' WHERE provider_id=$1 AND location_id='317245'",[eco]);
    await read("Eckental",[0,0,6]);
    await pool.query("UPDATE nextstop.german_site_inventories SET city='Eckental' WHERE provider_id=$1 AND location_id='317245'",[eco]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      SELECT $1,'circle-k-neighbour-'||location_id,ARRAY[$2::text],ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography
      FROM nextstop.german_site_inventories WHERE provider_id=$3 AND location_id IN ('317245','317227')`,[peer,operator,eco]);
    await read("Eckental",[0,0,6]); await read("Bremen",[0,0,6]);
    await clearCompetitors();
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1",[peer]);
    await read("Eckental",[0,0,6]); await read("Suhl",[0,0,2]);
    await read("Bremen",[0,0,6]); // A missing neighbourhood receipt blocks bare serials too.
  } finally {
    await clearCompetitors();
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=ANY($2)",[eco,feed.geographicClaims.map(s=>s.locationId)]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=ANY($2)",[eco,feed.siteInventories.map(s=>s.locationId)]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[[eco,peer]]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1 OR id=$2",[peerSnapshot,publishedSnapshot]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
