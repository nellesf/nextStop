import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { buildChargingParkProjection, buildChargingCampusProjection } from "../../src/domain/charging-park-projection.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ocpiStatus } from "../../src/providers/mobilithek/observations.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";

export async function verifyRegisterSiteNames(owner: Pool, api: Pool = owner): Promise<void> {
  const projection = randomUUID(), eco = "ionity_ecomovement", chargecloud = "chargecloud";
  const snapshots = [eco,chargecloud].map(provider => ({ id: randomUUID(),provider }));
  const time = "2026-12-08T12:00:00Z", now = new Date(time), hash = "b".repeat(64), register = bundesnetzagenturDescriptor.id;
  const fixture = (name: string) => new URL("../fixtures/bundesnetzagentur/"+name,import.meta.url);
  const records: NormalizedLocationObservation[] = [];
  for await (const row of readBundesnetzagenturCSV({ filePath: fileURLToPath(fixture("named-motorway-pins.csv")), observedAt: time,fetchedAt: time })) {
    assert.equal(row.kind,"observation");
    records.push(row.observation);
  }
  const sites = JSON.parse(await readFile(fixture("named-motorway-live.json"),"utf8")) as (GermanSiteInventory & {statuses:Record<string,string>})[];
  const locations=records.map(r=>r.location), parks=buildChargingParkProjection(locations), campuses=buildChargingCampusProjection(locations,parks);
  const repo=new PostgresCandidateAvailability(api), writer=new ProjectionWriter(owner);
  function ids(site: GermanSiteInventory) {
    const known=Object.keys(sites.find(s=>s.locationId===site.locationId)!.statuses);
    const location=locations.find(l=>l.chargingPoints.some(p=>known.includes(p.providerEVSEKey ?? "")));
    assert.ok(location);const park=parks.find(p=>p.memberLocationIds.includes(location.id));assert.ok(park);
    const campus=campuses.find(c=>c.memberParkIds.includes(park.id));assert.ok(campus);
    return {park:park.id,campus:campus.id};
  }
  async function counts(site: GermanSiteInventory,kind: "park" | "campus") {
    const response=await repo.read({projectionId:projection,candidateKind:kind,minimumPowerKW:300,
      expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},[{id:ids(site)[kind],operatorNames:["IONITY GmbH"]}],now);
    const result=response.candidates[0]?.availability;assert.ok(result);
    return [result.knownAvailable,result.knownUnavailable,result.unknown];
  }
  try {
    await writer.create({id:projection,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,coverageStatus:"complete",activeSources:[register],unavailableSources:[]});
    await writer.writeObservations(projection,records);
    await writer.writeParks(projection,parks);await writer.writeCampuses(projection,campuses);
    await writer.publish(projection,{locationCount:locations.length,chargingPointCount:locations.length,parkCount:parks.length,
      campusCount:campuses.length,quarantineCount:0,conflictCount:0},time);
    for(const {id,provider} of snapshots) {
      await owner.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[id,provider,hash,now]);
      const client=await owner.connect();
      try {await replaceGermanSiteInventories(client,provider,provider===eco?sites:[],[],now);} finally{client.release();}
    }
    for (const site of sites) {
      for (const [key,reported] of Object.entries(site.statuses)) {
        await owner.query(`INSERT INTO nextstop.availability_observations
          (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
          VALUES ($1,$2,$3,$3,$4,$5,'{}')`,[snapshots[0]!.id,eco,key,ocpiStatus(reported),now]);
      }
    }
    await owner.query("UPDATE nextstop.german_site_inventories SET geographic_unique=false WHERE provider_id=$1",[eco]);
    for (const site of sites) {
      const explicit=locations.flatMap(l=>l.chargingPoints.map(p=>p.providerEVSEKey)).filter((k): k is string=>!!k && k in site.statuses);
      const free=explicit.filter(k=>site.statuses[k]==="AVAILABLE").length;
      assert.deepEqual(await counts(site,"campus"),[free,explicit.length-free,site.points.length-explicit.length]);
    }
    await owner.query("UPDATE nextstop.german_site_inventories SET geographic_unique=true WHERE provider_id=$1",[eco]);
    for (const site of sites) {
      const free=Object.values(site.statuses).filter(s=>s==="AVAILABLE").length;
      for (const kind of ["park","campus"] as const) {
        assert.deepEqual(await counts(site,kind),[free,site.points.length-free,0],site.nativeSiteId+" "+kind);
      }
    }
    const north=sites.find(s=>s.locationId==="325790")!,south=sites.find(s=>s.locationId==="325169")!;
    assert.notEqual(ids(north).campus,ids(south).campus);
    // At Spessart Nord the source uses the district Rohrbrunn while the register uses Weibersbrunn.
    await owner.query("UPDATE nextstop.german_site_inventories SET city=$2 WHERE location_id=$1 AND provider_id=$3",
      [north.locationId,"A different district",eco]);
    assert.deepEqual(await counts(north,"campus"),[1,5,0], "a district name does not override the verified register pins, postcode and EVSE IDs");
    await owner.query("UPDATE nextstop.german_site_inventories SET postal_code='99999' WHERE location_id=$1 AND provider_id=$2",[north.locationId,eco]);
    assert.deepEqual(await counts(north,"campus"),[1,1,4], "a conflicting postcode still excludes the four anonymous points");
    await owner.query("UPDATE nextstop.german_site_inventories SET city=$2,postal_code=$3 WHERE location_id=$1 AND provider_id=$4",
      [north.locationId,north.city,north.postalCode,eco]);
    const key="1120909", southLocation="1120920", alias="1039422";
    const relation = async (label: string) => (await api.query<{ok:boolean}>(`SELECT nextstop.register_site_name_matches($1,
      (SELECT location_id FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2),
      (SELECT location_id FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$3)) AS ok`,
      [projection,alias,label])).rows[0]!.ok;
    assert.equal(await relation(key),true);assert.equal(await relation(southLocation),false);
    // A competing location from another source can disqualify one carriageway.
    await owner.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ($1,'other',ARRAY['IONITY'],ST_SetSRID(ST_MakePoint($2,$3),4326)::geography)`,[chargecloud,north.longitude,north.latitude]);
    assert.deepEqual(await counts(north,"campus"),[1,1,4]);
    assert.deepEqual(await counts(south,"campus"),[5,1,0]);
    await owner.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='other'",[chargecloud]);
    // Nearby but unequal pins cannot prove the relation.
    await owner.query(`UPDATE nextstop.normalized_charging_locations SET coordinate=ST_Project(coordinate,1,0)
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`,[projection,key]);
    assert.equal(await relation(key),false);
    assert.deepEqual(await counts(north,"park"),[1,1,4]);
    await owner.query(`UPDATE nextstop.normalized_charging_locations SET coordinate=ST_SetSRID(ST_MakePoint($3,$4),4326)::geography
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`,[projection,key,north.longitude,north.latitude]);
    assert.equal(await relation(key),true);
    // An unchanged display name cannot substitute for a missing original record or a second exact outlet.
    await owner.query(`UPDATE nextstop.normalized_charging_locations SET source_reference=jsonb_set(source_reference,'{contentHash}',to_jsonb($3::text))
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`,[projection,key,"0".repeat(64)]);
    assert.equal(await relation(key),false);
    assert.deepEqual(await counts(north,"campus"),[1,1,4]);
    assert.deepEqual(await counts(south,"campus"),[5,1,0]);
  } finally {
    await owner.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=ANY($2)",[eco,sites.map(s=>s.locationId)]);
    await owner.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[[eco,chargecloud]]);
    await owner.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[snapshots.map(s=>s.id)]);
    await owner.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projection]);
  }
}
