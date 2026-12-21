import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { publishPreferredSites } from "../../src/jobs/preferred-sites.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedReading } from "../../src/persistence/reviewed-reading.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import type { Alternative } from "../../src/providers/preferred-sources/alternatives.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";
import { createCallBudget } from "../../src/providers/preferred-sources/budget.js";

const now = new Date("2026-12-21T08:38:18.393Z");
const fetchedAt = now.toISOString();
// The provider retains the time of the last status *change*.
const observedAt = "2026-12-20T07:00:00.000Z";
const keys = [910909,910850,910848,916458,916444,916669].flatMap(id=>[1,2].map(n=>"DEEBWE"+id+n));
const ingolstadt: PowerRegisterOutlet[] = keys.map((id,i) => {
  const key = i<6 ? id : null;
  const location = "station-" + Math.floor(i/2);
  const reference = { providerId:register.id, sourceRecordId:location,
    qualityTier:"authority" as const, observedAt, fetchedAt, contentHash:"f".repeat(64) };
  return { id:"point-"+i, location, operator:"EnBW mobility+ AG und Co.KG", name:"Ingolstadt", directional:false,
    latitude:48.782635, longitude:11.478626, postal:"85055", city:"Ingolstadt",
    street:i>=2 && i<6 ? "Isaak-Newton-Straße" : "Isaak-Newton-Str.", number:i<6 ? "3" : "6",
    power:400, connectors:[{sourceValue:registerCCS,maximumPowerKW:400}],
    key, providerKey:key, native:key, decision:key ? "exact" : "unresolved",
    locationReference:reference, sourceReference:reference };
});
const site: Alternative = {
  operator:"ENBW", providerId:"enbw", locationId:"310195", sourceUrl:relayBase+"/ocpi/3.0/locations/310195",
  contentHash:"a".repeat(64), fetchedAt, city:"Ingolstadt", postalCode:"85055", address:"Isaak-Newton-Straße 3",
  meters:0, outlets:keys.map((evseId,i)=>({evseId,powerKW:400,state:i<9 ? "available" : "unavailable",observedAt})),
};

async function run(option:Alternative, includeGap=false, registerRows=ingolstadt, budget?: {
  device: boolean; reserve: ReturnType<typeof createCallBudget>;
}) {
  const gap = ingolstadt.slice(0,2).map((row,i)=>({...row,id:"gap-"+i,location:"other",street:"Andere Straße",
    latitude:48.76, longitude:11.43, number:"7",key:null,native:null,providerKey:null,decision:"unresolved"}));
  const sites = [{anchor:registerRows[0]!.location,key:"known"}];
  if (includeGap) sites.push({anchor:"other",key:"missing"});
  const calls: (readonly ResearchSite[])[] = [];
  let reservations = 0;
  let receipt = "";
  const pool = { query:(sql:string,args:unknown[]) => {
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({
      rowCount:sites.length, rows:sites.map(({key})=>({key})),
    });
    if (sql.includes("normalized_charging_locations")) return Promise.resolve({
      rows:args[1]==="other" ? gap : registerRows,
    });
    if (sql.includes("SET payload")) receipt = String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  await publishPreferredSites(pool,{providerId:"preferred_sources",projectionId:"test",receiptKey:"round",
    deadline:+now+15_000,sites,...(budget?.device && {deviceReview:true})},{
    alternatives:rows=>Promise.resolve({options:rows[0]?.location==="other" ? [] : [option],evidence:[]}),
    reserve:budget?.reserve ?? (()=>{reservations++;return Promise.resolve(true);}),
    research:(requested,_signal,deviceReview)=>{
      assert.equal(deviceReview,budget?.device || undefined);
      calls.push(requested);return Promise.resolve([]);
    },
  },now,()=>now,error=>{throw error;});
  const replies = JSON.parse(receipt) as Record<string,{qualityTier?:string;pointIds?:string[];
    status?:{total:number;free:number;outlets:Alternative["outlets"];locationId:string}}>;
  return {calls,reservations,replies};
}

void test("at 151/151 manual device reviews still resolve gaps and automation still stops",async()=>{
  const reserve=createCallBudget({NEXTSTOP_RUNTIME:"cloud-run",NEXTSTOP_ENVIRONMENT:"staging",LIVE_REFRESH_SCOPE:"sites",
    NEXTSTOP_OPENAI_RESEARCH:"true",NEXTSTOP_OPENAI_BUDGET_BUCKET:"nextstop-tech-testing-download-cache",
    NEXTSTOP_OPENAI_BUDGET_ID:"existing",NEXTSTOP_OPENAI_CALL_LIMIT:"151",NEXTSTOP_OPENAI_RESERVED_THROUGH:"151",
    NEXTSTOP_STAGING_DEVICE_REVIEWS:"true"},()=>assert.fail("no storage access"));
  for (const device of [false,true,false]) {
    const {calls,replies}=await run(site,true,ingolstadt,{device,reserve});
    assert.equal(replies.known?.qualityTier,"direct_api");
    assert.deepEqual(calls.map(s=>s.map(p=>p.street)),device ? [["Andere Straße"]] : []);
    assert.doesNotMatch(JSON.stringify(calls),/deviceReview|staging-device|automation/u);
  }
});

void test("EnBW Ingolstadt 3/6: one complete fresh API inventory needs no model reservation",async()=>{
  const {calls,reservations,replies} = await run(site);
  assert.equal(reservations,0);
  assert.deepEqual(calls,[]);
  const reply = replies.known!;
  assert.equal(reply.qualityTier,"direct_api");
  assert.deepEqual(reply.pointIds,ingolstadt.map(r=>r.id));
  assert.equal(reply.status?.locationId,"310195");
  assert.equal(reply.status?.total,12);
  assert.equal(reply.status?.free,9);
  assert.deepEqual(reply.status?.outlets,site.outlets);
  const row:AvailabilityRow = {
    id:"ingolstadt",operatorName:ingolstadt[0]!.operator,total:12,knownAvailable:6,knownUnavailable:0,
    researchAnchor:ingolstadt[0]!.location,researchPoints:ingolstadt.map(r=>r.id),
    observedAt:now,staleReportAt:null,voltage800:0,reported800:0,swissObservedAt:null,swissEVSEKey:null,
    refreshSiteIds:[],powerGroupSiteIds:[],siteRefreshPending:false,siteRetryAt:null,missingStatusSiteIds:[],
    refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],unresolvedSiteIds:[],unresolvedSitePending:false,
  };
  const accepted = reviewedReading(row,reply,now,350,true);
  assert.deepEqual([accepted?.total,accepted?.knownAvailable,accepted?.knownUnavailable],[12,9,3]);
  assert.equal(reviewedReading({...row,researchPoints:ingolstadt.slice(1).map(r=>r.id)},reply,now,350,true),undefined);
});

void test("Goethestr. and Goethestraße 145 are one address for the four verified CCS outlets",async()=>{
  const rows:PowerRegisterOutlet[]=ingolstadt.slice(0,4).map((r,i)=>({...r,
    street:i<2?"Goethestr.":"Goethestraße",number:"145",power:300,
    latitude:i<2?48.772318:48.772269,longitude:i<2?11.451888:11.451975,
    key:null,native:null,decision:"unresolved",providerKey:null,
    connectors:[{sourceValue:registerCCS,maximumPowerKW:300}]}));
  const option:Alternative={...site,address:"Goethestraße 145",meters:9,locationId:"309829",
    sourceUrl:relayBase+"/ocpi/3.0/locations/309829",
    outlets:["DEEBWE9054091","DEEBWE9054092","DEEBWE9086001","DEEBWE9086002"].map((evseId,i)=>
      ({evseId,powerKW:300,state:i===1?"unavailable":"available",observedAt}))};
  for (const order of [rows,rows.toReversed()]) {
    const {replies,reservations}=await run(option,false,order);
    assert.equal(reservations,0);
    assert.equal(replies.known?.qualityTier,"direct_api");
    assert.equal(replies.known.status?.total,4);
    assert.equal(replies.known.status?.free,3);
  }
  for (const different of [{number:"145a"},{number:"147"},{street:"Schillerstraße"},{latitude:48.773}]) {
    const changed=rows.map((r,i)=>i<2?r:{...r,...different});
    const {replies,reservations}=await run(option,false,changed);
    assert.deepEqual(replies.known,{});
    assert.equal(reservations,0);
  }
  const partial=await run({...option,outlets:option.outlets.map((o,i)=>i?o:{...o,state:"unknown"})},false,rows);
  assert.equal(partial.reservations,1);
  assert.deepEqual(partial.replies.known,{});
});

void test("a mixed round sends only the unresolved address to hosted research",async()=>{
  const {calls,reservations,replies} = await run(site,true);
  assert.equal(reservations,1);
  assert.deepEqual(calls.map(batch=>batch.map(row=>row.street)),[["Andere Straße"]]);
  assert.equal(replies.known?.qualityTier,"direct_api");
  assert.deepEqual(replies.missing,{});
});

const changed = (i:number,patch:Partial<Alternative["outlets"][number]>):Alternative =>
  ({...site,outlets:site.outlets.map((p,n)=>n===i ? {...p,...patch} : p)});
for (const [reason,option] of Object.entries({
  stale:{...site,fetchedAt:new Date(+now-61_000).toISOString()},
  incomplete:{...site,outlets:site.outlets.slice(1)},
  unknown:changed(11,{state:"unknown"}),
  unkeyedPowerConflict:changed(11,{powerKW:350}),
  registerIdentityConflict:changed(0,{evseId:"DEEBWE9109991"}),
  duplicateLiveIdentity:changed(11,{evseId:keys[10]!}),
  differentPin:{...site,meters:2},
})) {
  void test("Ingolstadt still needs research for "+reason,async()=>{
    const {calls,reservations,replies} = await run(option);
    assert.equal(reservations,1);
    assert.deepEqual(calls.map(batch=>batch.map(row=>row.city)),[["Ingolstadt"]]);
    assert.deepEqual(replies.known,{});
  });
}
