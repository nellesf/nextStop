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
const status = { total:8,free:6,fetchedAt:now.toISOString() };
const reply = {qualityTier:"operator",source:"shell",status,pointIds:site.researchPoints};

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
  assert.deepEqual(result,[{...site,knownUnavailable:2,observedAt:now}]);
  const newer = await run([site],{...reply,status:{...status,free:7}});
  assert.equal(newer.result[0]?.knownAvailable,7);
  assert.equal(newer.result[0]?.knownUnavailable,1);
  assert.equal((await run([site],{pending:true})).result[0]?.unresolvedSitePending,true);
});

void test("contradictions, older readings, unsupported sources and mismatches keep the original individual counts", async () => {
  const partial = {...site,knownUnavailable:1};
  for (const change of [{source:"jet"},{qualityTier:"model"},{status:{...status,free:5}},
    {status:{...status,free:8}},{status:{...status,total:7}},{status:{...status,free:6.5}},
    {status:{...status,observedAt:new Date(+now-2000).toISOString()}},
    {pointIds:["a",...site.researchPoints!.slice(1)]}]) {
    const {result,calls} = await run([partial],{...reply,...change});
    assert.equal(calls.length,0);
    assert.deepEqual(result,[partial]);
  }
});
