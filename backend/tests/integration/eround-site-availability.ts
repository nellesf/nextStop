import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ViaFreiClient, type ViaFreiSite } from "../../src/providers/viafrei/client.js";
import { eroundInventoryHash } from "../../src/providers/viafrei/eround-directory.js";
import source from "../fixtures/viafrei/eround-ingolstadt.json" with { type: "json" };

export async function verifyERoundSiteAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-09T17:08:52Z"), time = now.toISOString();
  const inputs: NormalizedLocationObservation[] = [];
  const filePath = fileURLToPath(new URL("../fixtures/viafrei/eround-ingolstadt-register.csv", import.meta.url));
  for await (const row of readBundesnetzagenturCSV({filePath,observedAt:"2026-11-12T00:00:00Z",fetchedAt:time})) {
    assert.equal(row.kind,"observation");
    inputs.push(row.observation);
  }
  assert.deepEqual(inputs.map(i => i.location.sourceReference.sourceRecordId).sort(),["1129447","1129448","1129449","1129450"]);
  const locations = inputs.map(i => i.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks);
  assert.equal(parks.length,1);
  const writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  const read = (minimumPowerKW: MinimumPowerKW) => repo.read({projectionId,minimumPowerKW,candidateKind:"park",
    expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},[{id:parks[0]!.id,operatorNames:["Pfalzwerke AG"]}],now);
  const {metadata,...raw} = source;
  const externalThresholds: (number | null)[] = [];
  const client = new ViaFreiClient((_url, options) => {
    assert.ok(typeof options?.body === "string");
    const {method,id,params} = JSON.parse(options.body) as {
      method:string; id:number; params?: { arguments: { min_power_kw?: number } };
    };
    if (method === "initialize") return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{protocolVersion:"2025-03-26"}},
      {headers:{"mcp-session-id":"eround-test"}}));
    if (method === "notifications/initialized") return Promise.resolve(new Response(null,{status:202}));
    assert.equal(method,"tools/call");
    const threshold = params?.arguments.min_power_kw ?? null;
    externalThresholds.push(threshold);
    assert.ok(threshold === null || threshold === 400, "Only public hardware thresholds may reach the source");
    // The independently filtered 400 kW report at the same instant returned six free CCS2 EVSEs.
    const row = raw.sites[0]!;
    const payload = threshold === null ? raw : { ...raw, sites: [{ ...row,
      connectors: [{type:"CCS2",powerKw:400,count:6}], status: {...row.status,free:6,total:6} }] };
    return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{structuredContent:payload,_meta:metadata}}));
  },() => now);
  try {
    await writer.create({id:projectionId,sourceDatasetHash:"d".repeat(64),sourceObservedAt:time,builtAt:time,
      activeSources:[bundesnetzagenturDescriptor.id],unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,inputs); await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:4,chargingPointCount:8,parkCount:1,campusCount:campuses.length,quarantineCount:0,conflictCount:0},time);
    const first = await read(300), anchors = first.refreshSiteIds;
    assert.equal(anchors?.length,1); assert.ok(anchors?.[0]);
    assert.deepEqual(first.powerGroupSiteIds, anchors);
    assert.equal(first.candidates[0]!.availability.unknown,6);
    const target = {projectionId,anchorLocationId:anchors[0],includePowerGroups:true as const};
    const workerSites: ViaFreiSite[] = [];
    await refreshViaFreiSite(pool,target,{read(site) {
      workerSites.push(site);
      return client.read(site);
    }},() => now);
    assert.deepEqual(externalThresholds,[null,400]);
    const availability = async (minimum: MinimumPowerKW) => (await read(minimum)).candidates[0]!.availability;
    // The historical site and group both carry explicit stale flags.
    // Change only those flags to isolate the two checks from the event age.
    assert.equal((await availability(50)).unknown,8);
    assert.equal((await availability(300)).unknown,6);
    await pool.query("UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{stale}','false') WHERE projection_id=$1",
      [projectionId]);
    const complete = await availability(50);
    assert.deepEqual([complete.knownAvailable,complete.knownUnavailable,complete.unknown],[8,0,0]);
    assert.equal(complete.observedAt,"2026-12-09T13:01:52.577Z");
    assert.equal(complete.staleReportAt,undefined);
    assert.equal((await availability(400)).unknown,6);
    await pool.query("UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{powerGroups,0,stale}','false') WHERE projection_id=$1",
      [projectionId]);
    for (const minimum of [150,300,350,400] as const) {
      const selected = await read(minimum);
      const value = selected.candidates[0]!.availability;
      assert.deepEqual([value.knownAvailable,value.knownUnavailable,value.unknown],[6,0,0]);
      assert.equal(value.observedAt,complete.observedAt);
      assert.equal(value.staleReportAt,undefined);
      assert.equal(selected.refreshSiteIds,undefined);
    }

    const outlets = ["160501","160502","160601","160602","160701","160702"]
      .map(suffix => ["DEPWAEALP22541X0" + suffix,400] as const);
    const {rows:[cached]} = await pool.query<{group:{qualifiedOutlets: (readonly [string,number])[]; observedAt:string}}>(
      "SELECT observation->'powerGroups'->0 AS \"group\" FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    assert.ok(cached);
    assert.deepEqual(cached.group.qualifiedOutlets,outlets);
    const replaceGroup = (group: unknown) => pool.query(
      "UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{powerGroups}',$2::jsonb) WHERE projection_id=$1",
      [projectionId,JSON.stringify([group])]);
    const {qualifiedOutlets,...oldGroup} = cached.group;
    await replaceGroup(oldGroup);
    assert.equal((await availability(300)).unknown,6);
    assert.equal((await availability(400)).knownAvailable,6); // Older evidence still proves its directly reported threshold.
    for (const disputed of [
      qualifiedOutlets.slice(1),
      [qualifiedOutlets[1],...qualifiedOutlets.slice(1)],
      [["DEPWAEALP22537X0160801",400],...qualifiedOutlets.slice(1)],
      [[outlets[0]![0],350],...qualifiedOutlets.slice(1)],
    ]) {
      await replaceGroup({...cached.group,qualifiedOutlets:disputed});
      assert.equal((await availability(300)).unknown,6);
    }
    await replaceGroup({...cached.group,observedAt:"2026-12-09T12:00:00Z"});
    assert.equal((await availability(300)).unknown,6);
    // Two reports claiming the same EVSE set at one instant cannot be selected by array order.
    await pool.query("UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{powerGroups}',$2::jsonb) WHERE projection_id=$1",
      [projectionId,JSON.stringify([cached.group,{...cached.group,knownAvailable:5,knownUnavailable:1}])]);
    assert.equal((await availability(300)).unknown,6);
    await replaceGroup(cached.group);

    // A formerly slow outlet is now also eligible. The old six must not represent seven.
    const updateFormer50 = (power: number) => pool.query(`UPDATE nextstop.normalized_charging_points
      SET maximum_power_kw=$2,connectors=jsonb_set(connectors,'{0,maximumPowerKW}',to_jsonb($2::integer))
      WHERE projection_id=$1 AND canonical_evse_identity='DEPWAEALP22537X0160801'`,[projectionId,power]);
    for (const power of [300,350] as const) {
      assert.equal((await updateFormer50(power)).rowCount,1);
      assert.equal((await availability(power)).unknown,7);
    }
    await updateFormer50(50);
    assert.equal((await availability(300)).knownAvailable,6);

    // The real source directory must independently confirm every register ID and rating,
    // including the two slower EVSEs excluded by this selection.
    const site = workerSites[0]!;
    for (const power of [50,400]) {
      const points = site.registerPoints!.map(point => point.powerKW === power ? {...point,evseKey:null} : point);
      const observation = await client.read({...site,registerPoints:points});
      assert.equal(observation?.powerGroups?.[0]?.qualifiedOutlets,undefined);
    }
    const unexpected = site.registerPoints!.map((point,index) =>
      index === 0 ? {...point,evseKey:"DEPWAENOTINTHISDIRECTORY"} : point);
    assert.equal(await client.read({...site,registerPoints:unexpected}),null);
    const cache = await pool.query<{ hash: string }>("SELECT observation->>'inventoryHash' AS hash FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    assert.equal(cache.rows[0]?.hash,eroundInventoryHash);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{inventoryHash}',to_jsonb($2::text))
      WHERE projection_id=$1`,[projectionId,"1".repeat(64)]);
    assert.equal((await availability(50)).unknown,8);
    assert.equal((await availability(300)).unknown,6);
    await pool.query("UPDATE nextstop.viafrei_site_cache SET observation=observation-'inventoryHash' WHERE projection_id=$1",[projectionId]);
    assert.equal((await availability(50)).unknown,8);
  } finally {
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
