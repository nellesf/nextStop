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

function run(rows: AvailabilityRow[], receipt?: object) {
  const calls: PreferredTask[] = [];
  const pool = {query: (_text:string,[keys]: [string[]]) => Promise.resolve({
    rows:receipt ? keys.map(key => ({key,payload:receipt})) : []})} as unknown as Pool;
  return dispatchPreferred(pool,{enqueueSite: task => {
    if (task.providerId !== "preferred_sources") assert.fail();
    calls.push(task);
    return Promise.resolve(true);
  }},context,now,rows).then(result => ({result,calls}));
}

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
