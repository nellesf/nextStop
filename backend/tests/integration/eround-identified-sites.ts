import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import roesrath from "../fixtures/viafrei/eround-roesrath.json" with { type:"json" };
import roesrath400 from "../fixtures/viafrei/eround-roesrath-400.json" with { type:"json" };
import rottweil from "../fixtures/viafrei/eround-rottweil.json" with { type:"json" };
import publication from "../fixtures/viafrei/eround-identified-static.json" with { type:"json" };

export async function verifyIdentifiedERoundSites(pool: Pool): Promise<void> {
  const projectionId = randomUUID();
  const now = new Date("2026-12-10T07:00:00Z"), time = now.toISOString();
  const inputs: NormalizedLocationObservation[] = [];
  const filePath = fileURLToPath(new URL("../fixtures/viafrei/eround-identified-register.csv",import.meta.url));
  for await (const row of readBundesnetzagenturCSV({filePath,observedAt:"2026-11-12T00:00:00Z",fetchedAt:time})) {
    assert.equal(row.kind,"observation"); inputs.push(row.observation);
  }
  assert.equal(inputs.length,5);
  const locations = inputs.map(i => i.location), parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations,parks);
  const repo = new PostgresCandidateAvailability(pool), writer = new ProjectionWriter(pool);
  const read = async (operator: string, minimumPowerKW: 150|300) => {
    const park = parks.find(p => p.memberLocationIds.some(id => locations.find(l => l.id===id)?.operatorName === operator));
    assert.ok(park);
    return repo.read({projectionId,minimumPowerKW,candidateKind:"park",expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},
      [{id:park.id,operatorNames:[operator]}],now);
  };
  let requests: string[] = [];
  const statusClient = new ViaFreiClient((_url, options) => {
    assert.ok(typeof options?.body === "string");
    const {id,method,params} = JSON.parse(options.body) as {id:number;method:string;params?:{arguments:{lat:number;min_power_kw?:number}}};
    if (method === "initialize") return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{protocolVersion:"2025-03-26"}},{headers:{"mcp-session-id":"sample"}}));
    if (method === "notifications/initialized") return Promise.resolve(new Response(null,{status:202}));
    const args = params?.arguments; assert.ok(args && method === "tools/call");
    const from = args.lat < 50 ? rottweil : args.min_power_kw === 400 ? roesrath400 : roesrath;
    requests.push(from.sites[0]!.siteId + "/" + String(args.min_power_kw ?? "whole"));
    const {metadata,...raw} = from;
    return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{structuredContent:raw,_meta:metadata}}));
  },() => now);
  let revision = "2026-12-10T00:00:27", body = JSON.stringify(publication);
  const transfers: string[] = [];
  const catalogue: typeof fetch = (_url,opts) => {
    const method = opts!.method!; transfers.push(method);
    return Promise.resolve(new Response(method === "HEAD" ? null : body,{headers:{"content-type":"application/octet-stream",
      "content-length":String(Buffer.byteLength(body)),"content-disposition":`attachment; filename="961625658278940672-${revision}.json"`}}));
  };
  const reset = () => pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
  const refresh = async (operator:string, minimum:150|300) => {
    const before = await read(operator,minimum);
    assert.equal(before.refreshSiteIds?.length,1); const anchorLocationId = before.refreshSiteIds[0]!;
    await refreshViaFreiSite(pool,{projectionId,anchorLocationId,...(before.powerGroupSiteIds?.length ? {includePowerGroups:true} : {})},statusClient,()=>now,catalogue);
    return (await read(operator,minimum)).candidates[0]!.availability;
  };
  try {
    await writer.create({id:projectionId,sourceDatasetHash:"a".repeat(64),sourceObservedAt:time,builtAt:time,
      activeSources:[bundesnetzagenturDescriptor.id],unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,inputs); await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:5,chargingPointCount:10,parkCount:2,campusCount:2,quarantineCount:0,conflictCount:0},time);
    const owner = "Pfalzwerke AG", other = "Comfortcharge GmbH";
    assert.equal((await refresh(owner,300)).knownAvailable,4);
    const full = (await read(owner,150)).candidates[0]!.availability; assert.equal(full.knownAvailable,8); assert.equal(full.unknown,0);
    assert.equal(full.staleReportAt,"2026-12-10T03:23:33.921Z");
    assert.deepEqual(transfers,[]); assert.deepEqual(requests,[roesrath.sites[0]!.siteId+"/whole",roesrath.sites[0]!.siteId+"/400"]);
    // The number 2778 actually claimed in the pinned register must veto reassignment, even outside the area.
    await reset(); requests=[];
    await pool.query(`INSERT INTO nextstop.provider_quarantine(projection_id,provider_id,row_number,source_record_id,issue_codes,raw_payload)
      VALUES ($1,$2,999,'2778',ARRAY['fixture'],'{"Ladeeinrichtungs-ID":"2778","Betreiber":"Dritter Betreiber","Breitengrad":"54","Längengrad":"10"}')`,[projectionId,bundesnetzagenturDescriptor.id]);
    assert.equal((await refresh(owner,300)).unknown,4); assert.deepEqual(requests,[]);
    await pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1",[projectionId]);
    // Rottweil uses a genuinely different street. A fresh complete static offer is required before calling ViaFrei.
    assert.equal((await refresh(other,150)).knownAvailable,2); assert.deepEqual(transfers,["HEAD","GET"]);
    await reset(); assert.equal((await refresh(other,150)).knownAvailable,2); assert.deepEqual(transfers,["HEAD","GET"]);
    await pool.query("UPDATE nextstop.eround_catalogue SET next_attempt_at=$1,checked_at=$1",[new Date(+now-25*3_600_000)]);
    await reset(); assert.equal((await refresh(other,150)).knownAvailable,2); assert.deepEqual(transfers,["HEAD","GET","HEAD"]);
    // A changed official file may introduce a different site directly next door. Count its points only for its own site.
    const replaced = structuredClone(publication), sites = replaced.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
    const neighbour = structuredClone(sites.find(s => s.idG === rottweil.sites[0]!.siteId)!);
    neighbour.idG = "a".repeat(32);
    for (const st of neighbour.energyInfrastructureStation) for (const r of st.refillPoint) {
      r.aegiElectricChargingPoint.idG += "a";
      for (const ext of r.aegiElectricChargingPoint.externalIdentifier) ext.identifier += "A";
    }
    sites.push(neighbour); body=JSON.stringify(replaced); revision="2026-12-10T00:01:00";
    await pool.query("UPDATE nextstop.eround_catalogue SET next_attempt_at=$1,checked_at=$1",[new Date(+now-25*3_600_000)]);
    await reset(); requests=[];
    assert.equal((await refresh(other,150)).unknown,2); assert.deepEqual(transfers,["HEAD","GET","HEAD","HEAD","GET"]); assert.deepEqual(requests,[]);
  } finally {
    await reset(); await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.eround_catalogue WHERE singleton");
  }
}
