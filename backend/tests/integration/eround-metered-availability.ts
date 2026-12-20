import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import { distinguishMeteredPairs, meteredPairSites } from "../../src/providers/viafrei/eround-metered-pairs.js";
import envelope from "../fixtures/viafrei/eround-rottweil.json" with { type:"json" };

export async function verifyMeteredSiteAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), snapshot = randomUUID(), secondSnapshot = randomUUID(), now = new Date("2026-12-10T09:00:00Z");
  const filePath = fileURLToPath(new URL("../fixtures/bundesnetzagentur/eround-metered-pairs.csv",import.meta.url));
  const records = [];
  for await (const row of readBundesnetzagenturCSV({filePath,observedAt:"2026-11-12T00:00:00Z",fetchedAt:now.toISOString()})) records.push(row);
  const proven = distinguishMeteredPairs(records,meteredPairSites(now),[],[]).find(r=>r.kind === "observation" && r.observation.location.address.city==="Offenburg");
  assert.ok(proven?.kind==="observation");
  const { location } = proven.observation, marker = location.chargingPoints[0]!.sourceReference.eroundMeteredPair!;
  const parks = buildChargingParkProjection([location]), campuses=buildChargingCampusProjection([location],parks);
  const store = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  const read = () => repo.read({projectionId,minimumPowerKW:150,candidateKind:"campus",expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},
    [{id:campuses[0]!.id,operatorNames:[location.operatorName]}],now);
  const counts = async () => {
    const a = (await read()).candidates[0]!.availability;
    return [a.knownAvailable,a.knownUnavailable,a.unknown];
  };
  const expected = marker.sourceEVSEKeys, {metadata,...raw} = envelope;
  let free = 2, total = 2, requests = 0;
  const client = new ViaFreiClient((_url,options) => {
    assert.ok(typeof options?.body==="string");
    const {id,method,params} = JSON.parse(options.body) as {id:number;method:string;params?:{arguments:{lat:number;lon:number}}};
    if (method === "initialize") return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{protocolVersion:"2025-03-26"}},{headers:{"mcp-session-id":"pair"}}));
    if (method === "notifications/initialized") return Promise.resolve(new Response(null,{status:202}));
    requests++;
    assert.equal(params?.arguments.lat,location.coordinate.latitude);
    assert.equal(params.arguments.lon,location.coordinate.longitude);
    const original = raw.sites[0]!;
    const site = {...original,lat:location.coordinate.latitude,lon:location.coordinate.longitude,
      siteId:marker.siteId,siteIds:[marker.siteId],address:{street:"Schutterwälder Str.",number:"4A",city:"Offenburg",postcode:"77656"},
      status:{...original.status,stale:false,free,total}};
    return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{structuredContent:{...raw,sites:[site]},_meta:metadata}}));
  },()=>now);
  const empty = () => pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
  const refresh = () => refreshViaFreiSite(pool,{projectionId,anchorLocationId:location.id},client,()=>now,() => {
    throw Error("The confirmed current catalogue should be reused.");
  });
  const pointStatus = (key:string,state:string, secondary = false) => pool.query(`INSERT INTO nextstop.availability_observations
    (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
    VALUES ($1,$5,$2,$2,$3,$4,'{}'::jsonb)`,[secondary ? secondSnapshot : snapshot,key,state,now,secondary ? 'enbw' : 'chargecloud']);
  try {
    await store.create({id:projectionId,sourceDatasetHash:"d".repeat(64),sourceObservedAt:now.toISOString(),builtAt:now.toISOString(),
      activeSources:[bundesnetzagenturDescriptor.id],unavailableSources:[],coverageStatus:"complete"});
    await store.writeObservations(projectionId,[proven.observation]); await store.writeParks(projectionId,parks); await store.writeCampuses(projectionId,campuses);
    await store.publish(projectionId,{locationCount:1,chargingPointCount:2,parkCount:1,campusCount:1,quarantineCount:0,conflictCount:0},now.toISOString());
    await pool.query(`INSERT INTO nextstop.eround_catalogue(singleton,seed_hash,known_version,verified_version,published_at,checked_at,next_attempt_at,body_hash,neighbours)
      VALUES (TRUE,$1,$2,$2,$2,$2,$2::timestamptz+interval '24 hours',$1,$3::jsonb)`,[marker.inventoryHash,now,JSON.stringify({[marker.siteId]:[]})]);
    await pool.query(`INSERT INTO nextstop.availability_snapshots(id,provider_id,source_hash,observed_at,fetched_at,published_at,status)
      VALUES ($1,'chargecloud',$2,$3,$3,$3,'active'), ($4,'enbw',$2,$3,$3,$3,'active')`,[snapshot,"e".repeat(64),now,secondSnapshot]);
    await pointStatus(expected[0]!,"occupied");
    assert.deepEqual(await counts(),[0,0,2],"a single EVSE reading cannot be assigned to either slot");
    assert.deepEqual((await read()).refreshSiteIds,[location.id]);
    await refresh(); assert.equal(requests,1);
    assert.deepEqual(await counts(),[0,0,2],"two free contradict an individually unavailable EVSE");
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1",[snapshot]);
    assert.deepEqual(await counts(),[2,0,0]);

    // A wholly unrelated new publisher catalogue must neither hide the cached counts nor enqueue the site.
    const foreign = randomUUID(); now.setUTCSeconds(now.getUTCSeconds()+1);
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues(provider_id,fetched_at) VALUES ($1,$2)",[foreign,now]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ($1,'other',ARRAY['Unrelated CPO'],ST_SetSRID(ST_MakePoint(13,52),4326)::geography)`,[foreign]);
    assert.deepEqual(await counts(),[2,0,0]); assert.ok(!(await read()).refreshSiteIds?.length);
    await pool.query(`UPDATE nextstop.german_site_claims SET operator_names=ARRAY[$2::text],coordinate=
      ST_SetSRID(ST_MakePoint($3,$4),4326)::geography WHERE provider_id=$1`,[foreign,location.operatorName,location.coordinate.longitude,location.coordinate.latitude]);
    assert.deepEqual(await counts(),[0,0,2],"a newly claimed neighbouring station disqualifies the former cache");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1",[foreign]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1",[foreign]);

    await empty(); total=1; free=1; await refresh();
    assert.deepEqual(await counts(),[0,0,2],"a partial site is not the physical pair");
    await empty(); total=2; await refresh(); await pointStatus(expected[0]!,"occupied");
    assert.deepEqual(await counts(),[1,0,1],"the unknown member can be unavailable; individual results are not added");
    await pointStatus(expected[0]!,"reserved",true);
    assert.deepEqual(await counts(),[1,0,1],"reserved and occupied agree that the same outlet is unavailable");
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='available' WHERE snapshot_id=$1",[snapshot]);
    assert.deepEqual(await counts(),[0,0,2],"available and reserved on the same outlet contradict");
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='unknown' WHERE snapshot_id=$1",[secondSnapshot]);
    assert.deepEqual(await counts(),[1,0,1],"an unknown observation makes no opposing assertion");
    await pool.query(`UPDATE nextstop.availability_observations SET source_reference='{"conflictingObservations":[{}]}'::jsonb WHERE snapshot_id=$1`,[secondSnapshot]);
    assert.deepEqual(await counts(),[0,0,2],"an explicit source conflict cannot be replaced with a total");
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1",[secondSnapshot]);
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE snapshot_id=$1",[snapshot]);
    await pointStatus(expected[1]!,"reserved"); assert.deepEqual(await counts(),[0,0,2]);
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1",[snapshot]);
    await pool.query("UPDATE nextstop.eround_catalogue SET neighbours=$1::jsonb",[JSON.stringify({[marker.siteId]:[location.coordinate]})]);
    assert.deepEqual(await counts(),[0,0,2],"a catalogue can disprove the previous neighbour proof");
    await pool.query("UPDATE nextstop.eround_catalogue SET neighbours=$1::jsonb,checked_at=$2::timestamptz-interval '25 hours'",
      [JSON.stringify({[marker.siteId]:[]}),now]);
    assert.deepEqual(await counts(),[0,0,2]);
    await pool.query("UPDATE nextstop.eround_catalogue SET checked_at=$1,known_version=$1::timestamptz+interval '1 second'",[now]);
    assert.deepEqual(await counts(),[0,0,2]);
  } finally {
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1::uuid[])",[[snapshot,secondSnapshot]]); await empty();
    await pool.query("DELETE FROM nextstop.eround_catalogue WHERE singleton");
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
