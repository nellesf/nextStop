import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CloudTasksRefreshSignal, cloudLiveRefreshConfiguration } from "../../src/application/cloud-tasks-refresh-signal.js";
import { maximumResearchSites, siteStatusLimits, type SiteStatusTask } from "../../src/application/site-status-task.js";
import { createCloudLiveRefreshApp } from "../../src/jobs/cloud-live-refresh.js";
import { siteAvailabilityQuery } from "../../src/persistence/postgres-candidate-availability.js";

const env = {
  NEXTSTOP_ENVIRONMENT:"staging",
  LIVE_REFRESH_TASK_QUEUE:"projects/nextstop-testing/locations/europe-west1/queues/live",
  LIVE_REFRESH_TASK_TARGET:"https://nextstop-live-test-ew.a.run.app/refresh",
  LIVE_REFRESH_TASK_SERVICE_ACCOUNT:"nextstop-task@nextstop-testing.iam.gserviceaccount.com",
  SITE_REFRESH_TASK_QUEUE:"projects/nextstop-testing/locations/europe-west1/queues/sites",
  SITE_REFRESH_TASK_TARGET:"https://nextstop-sites-test-ew.a.run.app/refresh",
};

void test("targeted reads have no path to a previous snapshot or cached site observation", () => {
  assert.doesNotMatch(siteAvailabilityQuery,/nextstop\.(availability_(snapshots|observations)|viafrei_site_cache)\b/u);
  assert.match(siteAvailabilityQuery,/nextstop\.site_status_receipts/u);
});

void test("early receipts survive admission, a full minute of work and the last app poll", () => {
  const { queueSeconds, taskSeconds, pollAllowanceMilliseconds, receiptLifetimeMilliseconds } = siteStatusLimits;
  assert.equal((queueSeconds + taskSeconds) * 1_000 + pollAllowanceMilliseconds, 150_000);
  assert.equal(receiptLifetimeMilliseconds, 160_000);
});

void test("each search and site reaches only the private site worker, once across repeated polls", async t => {
  const received: SiteStatusTask[] = [];
  const app = createCloudLiveRefreshApp(undefined, {isAuthorized: auth => Promise.resolve(auth==="Bearer test")},
    undefined,undefined,task=>{received.push(task);return Promise.resolve();});
  t.after(()=>app.close());
  const names: string[] = [];
  const queue = new CloudTasksRefreshSignal(cloudLiveRefreshConfiguration(env),{
    createTask:async ({parent,task})=>{
      assert.equal(parent,env.SITE_REFRESH_TASK_QUEUE);
      assert.equal(task?.httpRequest?.url,env.SITE_REFRESH_TASK_TARGET);
      assert.equal(task?.dispatchDeadline?.seconds,60);
      const response = await app.inject({method:"POST",url:"/refresh",payload:String(task?.httpRequest?.body),
        headers:{authorization:"Bearer test","content-type":"application/json"}});
      assert.equal(response.statusCode,204);
      names.push(task.name!);
    },
    close:async ()=>{},
  });
  const deadline=Date.now()+siteStatusLimits.queueSeconds*1_000;
  const enbw={providerId:"enbw",locationId:"309434",inventoryHash:"e".repeat(64),deadline,receiptKey:"a".repeat(64)} as const;
  const batch = {providerId:"preferred_sources",projectionId:randomUUID(),deadline,receiptKey:"1".repeat(64),
    sites:Array.from({length:maximumResearchSites},(_,i) => ({anchor:randomUUID(),key:i.toString(16).padStart(64,"0")}))} as const;
  const tasks: SiteStatusTask[] = [enbw, {...enbw,receiptKey:"b".repeat(64)},
    {providerId:"ich_tanke_strom",projectionId:randomUUID(),locationIds:Array.from({length:64},()=>randomUUID()),
      deadline,receiptKey:"c".repeat(64)},
    {providerId:"viafrei",projectionId:randomUUID(),anchorLocationId:randomUUID(),includePowerGroups:true,
      deadline,receiptKey:"d".repeat(64)},
    {providerId:"german_nearby",projectionId:randomUUID(),anchorLocationId:randomUUID(),
      deadline,receiptKey:"e".repeat(64)},
    {...enbw,projectionId:randomUUID(),anchorLocationId:randomUUID(),receiptKey:"f".repeat(64)},batch,
    {...batch,deviceReview:true,receiptKey:"2".repeat(64)}];
  for (const task of tasks) {
    assert.deepEqual(await Promise.all([queue.enqueueSite(task),queue.enqueueSite(task)]),[true,true]);
  }
  assert.deepEqual(received,tasks);
  assert.equal(new Set(names).size,tasks.length);
  assert.equal((await app.inject({method:"POST",url:"/refresh",payload:enbw})).statusCode,401);
  for (const invalid of [{...batch,sites:[]},{...batch,sites:[{...batch.sites[0],url:"https://example.test/"}]},
    {...batch,deviceReview:"true"},{...batch,deviceReview:false},{...enbw,deviceReview:true},
    {...batch,sites:[batch.sites[0],batch.sites[0]]},{...batch,sites:[{...batch.sites[0],key:"fake"}]},
    {...enbw,locationId:"../../"},{...enbw,route:"private"},{...enbw,receiptKey:"bad"},
    {...enbw,providerId:"ich_tanke_strom"},{...tasks[2],locationIds:[]},{...enbw,deadline:0},
    {...tasks[4],latitude:48},{...tasks[4],anchorLocationId:"not-a-uuid"},{...enbw,projectionId:randomUUID()}]) {
    const response=await app.inject({method:"POST",url:"/refresh",payload:invalid,headers:{authorization:"Bearer test"}});
    assert.equal(response.statusCode,400);
  }
  assert.deepEqual(received,tasks);
});
