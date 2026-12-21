import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import type { AvailabilityContext } from "../../src/application/candidate-availability.js";
import type { PreferredTask } from "../../src/application/site-status-task.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { dispatchPreferred } from "../../src/persistence/preferred-availability.js";

const now = new Date("2026-12-20T14:00:00Z");
const context: AvailabilityContext = {nonce:"test",projectionId:"projection",candidateKind:"campus",
  minimumPowerKW:300,expiresAt:+now+60_000};
const site: AvailabilityRow = {
  id:"Schweitenkirchen",operatorName:"Shell Deutschland GmbH",total:8,knownAvailable:6,knownUnavailable:0,
  researchAnchor:"station",researchPoints:Array.from({length:8},(_,i) => String(i)),
  observedAt:new Date(+now-1_000), staleReportAt:null, voltage800:0, reported800:0,
  swissObservedAt:null,swissEVSEKey:null, refreshSiteIds:[], powerGroupSiteIds:[], siteRefreshPending:false,
  siteRetryAt:null,missingStatusSiteIds:[],refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],
  unresolvedSiteIds:[],unresolvedSitePending:false,
};
const url="https://find.shell.com/de/fuel/10025545";
const status = { total:8,free:6,fetchedAt:now.toISOString(),observedAt:now.toISOString(),
  contentHash:"f".repeat(64),powerKW:Array<number>(8).fill(300),url };
const reply = {qualityTier:"web",source:"shell",status,pointIds:site.researchPoints};

function run(rows: AvailabilityRow[], receipt?: object, acceptsReview=false, deviceReview=false, webOnly=false) {
  const calls: PreferredTask[] = [];
  const pool = {query: (_text:string,[keys]: [string[]]) => Promise.resolve({
    rows:receipt ? keys.map(key => ({key,payload:receipt})) : []})} as unknown as Pool;
  return dispatchPreferred(pool,{enqueueSite: task => {
    if (task.providerId !== "preferred_sources") assert.fail();
    calls.push(task);
    return Promise.resolve(true);
  }},{...context,acceptsReview,...(deviceReview && {deviceReview:true as const})},now,rows,webOnly).then(result => ({result,calls}));
}

void test("hosted-only searches isolate the seven brands and never accept a relay-backed receipt",async()=>{
  const shell = {...site,knownAvailable:0,observedAt:null};
  const ignored = ["Tesla Germany GmbH","Fastned Deutschland GmbH & Co. KG","LEW Natur GmbH","Other"].map(
    operatorName=>({...shell,operatorName,researchAnchor:"ignored-"+operatorName}));
  const hosted = (receipt?:object) => run([shell,...ignored],receipt,true,false,true);
  const first = await hosted();
  assert.deepEqual(first.calls.map(task=>task.sites.map(s=>s.anchor)),[["station"]]);
  assert.deepEqual(first.result.slice(1),ignored);
  assert.notEqual(first.calls[0]?.receiptKey,(await run([shell])).calls[0]?.receiptKey);
  assert.notEqual(first.calls[0]?.receiptKey,(await run([shell],undefined,true,true,true)).calls[0]?.receiptKey);
  assert.equal((await hosted(reply)).result[0]?.knownAvailable,6);
  for (const receipt of [{...reply,qualityTier:"direct_api"},{...reply,qualityTier:"reviewed_api"},
    {...reply,status:{...status,base:{}}}]) {
    assert.deepEqual((await hosted(receipt)).result,[shell,...ignored]);
  }
  assert.deepEqual((await run(ignored,undefined,true,false,true)).calls,[]);
});

void test("manual and automated reviews of the same search isolate site receipts and queue deduplication", async () => {
  const task = async (v2:boolean, device:boolean) => (await run([site],undefined,v2,device)).calls[0]!;
  const automatic = await task(true,false);
  const manual = await task(true,true);
  assert.equal(automatic.deviceReview,undefined);
  assert.equal(manual.deviceReview,true);
  assert.notEqual(manual.sites[0]!.key,automatic.sites[0]!.key);
  assert.notEqual(manual.receiptKey,automatic.receiptKey);
  assert.deepEqual(await task(true,true),manual);
  assert.deepEqual(await task(false,true),automatic);
  assert.equal((await run([{...site,knownUnavailable:2}],undefined,true,true)).calls.length,0);
});

void test("one discovery batch contains only unresolved, verifiable operators after the feeds settle", async () => {
  const other = {...site,id:"next",researchAnchor:"other",operatorName:"EWE Go GmbH",knownAvailable:0};
  const known = {...site,researchAnchor:"complete",knownUnavailable:2};
  const unsupported = {...site,researchAnchor:"ambiguous",operatorName:"Other"};
  const pending = await run([site,{...other,unresolvedSitePending:true},known,unsupported]);
  assert.equal(pending.calls.length,0);
  assert.deepEqual(pending.result.map(r => r.unresolvedSitePending),[true,true,false,false]);
  const ready = await run([site,other,known,unsupported]);
  assert.equal(ready.calls.length,1);
  assert.deepEqual(ready.calls[0]?.sites.map(s=>s.anchor).sort(),["other","station"]);
  assert.deepEqual(ready.result.map(r => r.unresolvedSitePending),[true,true,false,false]);
  const negative = await run([site],{});
  assert.equal(negative.calls.length,0);
  assert.equal(negative.result[0],site);
});

void test("a verified complete Shell count covers the same eight EVSEs exactly once", async () => {
  const {result,calls} = await run([site],reply);
  assert.equal(calls.length,0);
  assert.deepEqual(result,[{...site,knownUnavailable:2,observedAt:now,researchURL:url}]);
  const newer = await run([site],{...reply,status:{...status,free:7}});
  assert.equal(newer.result[0]?.knownAvailable,7);
  assert.equal(newer.result[0]?.knownUnavailable,1);
  assert.equal((await run([site],{pending:true})).result[0]?.unresolvedSitePending,true);
});

void test("current decisions may correct a partial feed, but stale or out-of-scope answers cannot",async ()=>{
  const partial={...site,knownUnavailable:1};
  for (const free of [5,8]) {
    const {result}=await run([partial],{...reply,status:{...status,free}});
    assert.equal(result[0]?.knownAvailable,free);
    assert.equal(result[0]?.knownUnavailable,8-free);
    assert.equal(result[0]?.researchURL,url);
  }
  for(const change of [{source:"jet"},{qualityTier:"model"},{status:{...status,free:-1}},
    {status:{...status,free:9}},{status:{...status,total:7}},{status:{...status,free:6.5}},
    {status:{...status,url:"https://evil.invalid/foo"}},{status:{...status,powerKW:[150,...status.powerKW.slice(1)]}},
    {status:{...status,observedAt:new Date(+now-61_000).toISOString()}},
    {pointIds:["a",...site.researchPoints!.slice(1)]}]) {
    const {result,calls} = await run([partial],{...reply,...change});
    assert.equal(calls.length,0);
    assert.deepEqual(result,[partial]);
  }
});
void test("published stale and partially unknown operators all trigger review before filtering",async ()=>{
  for(const operatorName of ["IONITY GmbH","Allego GmbH","BP Europa SE","EnBW mobility+ AG und Co.KG","JET Tankstellen Deutschland GmbH",
    "EWE Go GmbH","Shell Deutschland GmbH"]) {
    assert.equal((await run([{...site,operatorName,knownAvailable:7}])).calls.length,1);
    const stale={...site,operatorName,knownAvailable:8,staleReportAt:now};
    const pending=await run([stale]);
    assert.equal(pending.calls.length,1);
    assert.equal(pending.result[0]?.knownAvailable,0);
    assert.equal((await run([stale],{})).result[0]?.knownAvailable,0);
  }
});

void test("Friedberg: replace one known missing point, retain the other fifteen and the source",async()=>{
  const keys=Array.from({length:16},(_,i)=>"DEIOYE"+(217900+i));
  const station={...site,operatorName:"IONITY GmbH",total:16,knownAvailable:9,knownUnavailable:6,
    researchPoints:keys.map((_,i)=>String(i)),researchStates:keys.map((evseId,i)=>({evseId,
      state:i<9?"available":i===15?"unknown":"occupied"}))};
  const source="https://www.ladestopp.de/ladestation/friedberg/DE%2AIOY%2AE217915";
  const update={evseId:keys[15],state:"available",powerKW:350,url:source,observedAt:status.observedAt,contentHash:status.contentHash};
  const proof={...reply,source:"ionity",pointIds:station.researchPoints,status:{
    ...status,powerKW:keys.map(()=>350),url:source,urls:[source],updates:[update]}};
  const result=await run([station],proof,true);
  assert.deepEqual(result.result.map(r=>[r.knownAvailable,r.knownUnavailable,r.researchURLs]),[[10,6,[source]]]);
  assert.deepEqual((await run([station],proof,false)).result,[station]);
  const wrong=[{...update,evseId:"DEIOYE1234"}];
  for (const updates of [[update,update],wrong,[{...update,observedAt:new Date(+now-70_000).toISOString()}]]) {
    assert.deepEqual((await run([station],{...proof,status:{...proof.status,updates}},true)).result,[station]);
  }
  const anonymous={...station,researchStates:keys.map(()=>({evseId:null,state:"unknown"}))};
  assert.deepEqual((await run([anonymous],proof,true)).result,[anonymous]);
  const base={fetchedAt:status.fetchedAt,contentHash:status.contentHash,
    outlets:keys.map((evseId,i)=>({evseId,powerKW:350,state:i<9?"available":i===15?"unknown":"unavailable"}))};
  const withBase=await run([anonymous],{...proof,status:{...proof.status,base}},true);
  assert.equal(withBase.result[0]!.knownAvailable,10);
});

void test("verified equipment edits reapply the signed power floor, including zero and additional points",async()=>{
  const grouped=(groups:{powerKW:number;total:number;free:number}[])=>({...reply,status:{...status,
    total:groups.reduce((n,g)=>n+g.total,0),free:groups.reduce((n,g)=>n+g.free,0),groups}});
  for(const [powerKW,total,expected] of [[150,4,0],[300,4,4],[400,10,10]] as const) {
    const data=grouped([{powerKW,total,free:2}]);
    const accepted=(await run([site],data,true)).result[0]!;
    assert.equal(accepted.verifiedTotal,expected);
    assert.equal(accepted.total,expected);
    assert.equal(accepted.knownAvailable,expected ? 2 : 0);
    assert.deepEqual((await run([site],data)).result,[site]);
  }
  const two=grouped([{powerKW:150,total:4,free:4},{powerKW:350,total:4,free:1}]);
  const mixed=(await run([site],two,true)).result[0]!;
  assert.deepEqual([mixed.total,mixed.knownAvailable,mixed.knownUnavailable],[4,1,3]);
  const wrong={...two,status:{...two.status,total:6}};
  assert.deepEqual((await run([site],wrong,true)).result,[site]);
});
