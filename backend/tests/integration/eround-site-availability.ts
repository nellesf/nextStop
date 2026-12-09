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
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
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
  let externalReads = 0;
  const client = new ViaFreiClient((_url, options) => {
    assert.ok(typeof options?.body === "string");
    const {method,id} = JSON.parse(options.body) as {method:string;id:number};
    if (method === "initialize") return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{protocolVersion:"2025-03-26"}},
      {headers:{"mcp-session-id":"eround-test"}}));
    if (method === "notifications/initialized") return Promise.resolve(new Response(null,{status:202}));
    assert.equal(method,"tools/call"); externalReads++;
    return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{structuredContent:raw,_meta:metadata}}));
  },() => now);
  try {
    await writer.create({id:projectionId,sourceDatasetHash:"d".repeat(64),sourceObservedAt:time,builtAt:time,
      activeSources:[bundesnetzagenturDescriptor.id],unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,inputs); await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:4,chargingPointCount:8,parkCount:1,campusCount:campuses.length,quarantineCount:0,conflictCount:0},time);
    const first = await read(50), anchors = first.refreshSiteIds;
    assert.equal(anchors?.length,1); assert.ok(anchors?.[0]);
    await refreshViaFreiSite(pool,{projectionId,anchorLocationId:anchors[0]},client,() => now);
    assert.equal(externalReads,1);
    const availability = async (minimum: MinimumPowerKW) => (await read(minimum)).candidates[0]!.availability;
    const complete = await availability(50);
    assert.deepEqual([complete.knownAvailable,complete.knownUnavailable,complete.unknown],[8,0,0]);
    assert.equal(complete.staleReportAt,"2026-12-09T13:01:52.577Z");
    assert.equal((await availability(400)).unknown,6); // No filtered source response has been fetched.
    const cache = await pool.query<{ hash: string }>("SELECT observation->>'inventoryHash' AS hash FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    assert.equal(cache.rows[0]?.hash,eroundInventoryHash);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{inventoryHash}',to_jsonb($2::text))
      WHERE projection_id=$1`,[projectionId,"1".repeat(64)]);
    assert.equal((await availability(50)).unknown,8);
    await pool.query("UPDATE nextstop.viafrei_site_cache SET observation=observation-'inventoryHash' WHERE projection_id=$1",[projectionId]);
    assert.equal((await availability(50)).unknown,8);
  } finally {
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
