import assert from "node:assert/strict";
import test from "node:test";
import { HTTPRefreshSignal } from "../../src/application/candidate-availability.js";
import { CloudTasksRefreshSignal, cloudLiveRefreshConfiguration, type LiveTaskCreating } from "../../src/application/cloud-tasks-refresh-signal.js";
import type { ViaFreiRefresh } from "../../src/application/live-refresh-request.js";
import { CloudLiveRefresh, createCloudLiveRefreshApp } from "../../src/jobs/cloud-live-refresh.js";
import { DemandLiveRefresh, createLiveRefreshApp } from "../../src/jobs/demand-live-refresh.js";

const job: ViaFreiRefresh = { providerId: "viafrei", projectionId: "10000000-0000-4000-8000-000000000001",
  anchorLocationId: "20000000-0000-4000-8000-000000000002" };
const otherId = "30000000-0000-4000-8000-000000000003";
const secret = "local-worker-test-secret-at-least-32-bytes";
const queue = cloudLiveRefreshConfiguration({
  LIVE_REFRESH_TASK_QUEUE: "projects/nextstop-testing/locations/europe-west3/queues/availability",
  LIVE_REFRESH_TASK_TARGET: "https://nextstop-live-test-ew.a.run.app/refresh",
  LIVE_REFRESH_TASK_SERVICE_ACCOUNT: "nextstop-task@nextstop-testing.iam.gserviceaccount.com",
});
const unusedLeases = { acquire: () => assert.fail("A site request must not claim a nationwide provider lease"),
  finish: () => assert.fail("Unexpected provider lease completion") };
void test("temporary site enqueue failures are distinguishable from disabled or denied site work", async () => {
  for (const [status, code, transient] of [[503,14,true], [429,8,true], [204,7,false], [403,16,false]] as const) {
    const http = new HTTPRefreshSignal("http://worker:8091/refresh",secret,() => Promise.resolve(new Response(null,{status})));
    const cloud = new CloudTasksRefreshSignal(queue,{
      createTask:() => Promise.reject(Object.assign(new Error("task not confirmed"), {code})), close:() => Promise.resolve(),
    });
    for (const signal of [http,cloud]) {
      if (transient) await assert.rejects(signal.signal(job));
      else assert.equal(await signal.signal(job),false);
    }
  }
});
const unusedDownload = () => assert.fail("Unexpected nationwide download");

void test("staging site tasks reach their own authenticated worker even while an import is waiting", async (t) => {
  const env = {
    NEXTSTOP_ENVIRONMENT: "staging", LIVE_REFRESH_TASK_QUEUE: queue.queue,
    LIVE_REFRESH_TASK_TARGET: queue.target, LIVE_REFRESH_TASK_SERVICE_ACCOUNT: queue.serviceAccount,
    SITE_REFRESH_TASK_QUEUE: queue.queue.replace("/availability", "/sites"),
    SITE_REFRESH_TASK_TARGET: "https://nextstop-sites-test-ew.a.run.app/refresh",
  };
  for (const invalid of [{ SITE_REFRESH_TASK_QUEUE: "" }, { SITE_REFRESH_TASK_TARGET: "" },
    { NEXTSTOP_ENVIRONMENT: "production" }, { SITE_REFRESH_TASK_TARGET: queue.target },
    { SITE_REFRESH_TASK_QUEUE: queue.queue }, { SITE_REFRESH_TASK_QUEUE: env.SITE_REFRESH_TASK_QUEUE.replace("west3", "west1") }]) {
    assert.throws(() => cloudLiveRefreshConfiguration({ ...env, ...invalid }));
  }
  const config = cloudLiveRefreshConfiguration(env);
  const received: ViaFreiRefresh[] = [];
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const deliveries: Promise<number>[] = [];
  const app = createCloudLiveRefreshApp(undefined, { isAuthorized: () => Promise.resolve(true) }, undefined,
    (site) => { received.push(site); if (received.length === 2) started.resolve(); return release.promise; });
  t.after(() => app.close());
  const signal = new CloudTasksRefreshSignal(config, {
    createTask: ({ parent, task }) => {
      const request = task!.httpRequest!;
      assert.equal(request.oidcToken?.audience, new URL(request.url!).origin);
      if (parent === queue.queue) {
        assert.equal(request.url, queue.target);
        assert.equal(String(request.body), '{"providerId":"enbw"}');
        return Promise.resolve();
      }
      assert.equal(parent, env.SITE_REFRESH_TASK_QUEUE);
      assert.equal(request.url, env.SITE_REFRESH_TASK_TARGET);
      assert.ok(task?.name?.startsWith(parent + "/tasks/"));
      deliveries.push(app.inject({ method: "POST", url: "/refresh", payload: String(request.body),
        headers: { "content-type": "application/json" } }).then(reply => reply.statusCode));
      return Promise.resolve();
    }, close: () => Promise.resolve(),
  });
  assert.ok(await signal.signal("enbw"));
  assert.deepEqual(await Promise.all([signal.signal(job), signal.signal({ ...job, anchorLocationId: otherId })]), [true, true]);
  await started.promise;
  const rejected = await app.inject({ method: "POST", url: "/refresh", payload: { providerId: "enbw" } });
  assert.equal(rejected.statusCode, 400);
  release.resolve();
  assert.deepEqual(await Promise.all(deliveries), [204, 204]);
  assert.deepEqual(received.map(site => site.anchorLocationId).sort(), [job.anchorLocationId,otherId]);
});

void test("Cloud Tasks coalesces duplicate site requests per minute and distinguishes both projection and anchor", async () => {
  const taskNames: string[] = [];
  const payloads: ViaFreiRefresh[] = [];
  const client: LiveTaskCreating = { createTask: (request) => {
    const task = request.task;
    assert.ok(task?.name);
    assert.equal(task.httpRequest?.url, queue.target);
    assert.deepEqual(task.httpRequest?.oidcToken, { serviceAccountEmail: queue.serviceAccount, audience: queue.audience });
    const raw = task.httpRequest?.body;
    assert.ok(Buffer.isBuffer(raw));
    payloads.push(JSON.parse(raw.toString()) as ViaFreiRefresh);
    const duplicate = taskNames.includes(task.name);
    taskNames.push(task.name);
    return duplicate ? Promise.reject(Object.assign(new Error("already exists"), { code: 6 })) : Promise.resolve({});
  }, close: () => Promise.resolve() };
  const time = Date.parse("2026-12-09T10:00:00Z");
  const first = new CloudTasksRefreshSignal(queue, client, () => time);
  const laterReplica = new CloudTasksRefreshSignal(queue, client, () => time + 59_999);
  const newWindow = new CloudTasksRefreshSignal(queue, client, () => time + 60_000);
  assert.ok(await first.signal(job));
  assert.ok(await laterReplica.signal(job));
  const otherProjection = { ...job, projectionId: otherId }, otherAnchor = { ...job, anchorLocationId: otherId };
  assert.ok(await first.signal(otherProjection));
  assert.ok(await first.signal(otherAnchor));
  assert.ok(await newWindow.signal(job));
  const grouped = { ...job, includePowerGroups: true as const };
  assert.ok(await first.signal(grouped));
  assert.ok(await laterReplica.signal(grouped));
  assert.deepEqual(payloads, [job, job, otherProjection, otherAnchor, job, grouped, grouped]);
  assert.equal(taskNames[0], taskNames[1]);
  assert.equal(new Set(taskNames).size, 5);
});

void test("the Docker signal reaches the authenticated site handler once for simultaneous requests to the same projection and anchor", async (t) => {
  const hold = Promise.withResolvers<void>();
  const sites: ViaFreiRefresh[] = [];
  const controller = new DemandLiveRefresh(unusedLeases, unusedDownload, undefined, (site) => {
    sites.push(site); return hold.promise;
  });
  const app = createLiveRefreshApp(controller, secret);
  t.after(() => app.close());
  const signal = new HTTPRefreshSignal("http://worker:8091/refresh", secret, async (url, options) => {
    assert.equal(url, "http://worker:8091/refresh");
    assert.equal(options?.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(typeof options.body, "string");
    const headers = new Headers(options.headers);
    const reply = await app.inject({ method: "POST", url: "/refresh", payload: options.body as string,
      headers: { authorization: headers.get("authorization")!, "content-type": headers.get("content-type")! } });
    return new Response(null, { status: reply.statusCode });
  });
  const otherAnchor = { ...job, anchorLocationId: otherId }, otherProjection = { ...job, projectionId: otherId };
  assert.deepEqual(await Promise.all([signal.signal(job), signal.signal(job)]), [true, true]);
  assert.ok(await signal.signal(otherAnchor));
  assert.ok(await signal.signal(otherProjection));
  assert.deepEqual(sites, [job, otherAnchor, otherProjection]);
  hold.resolve();
  await controller.stop();
  assert.equal(await signal.signal(job), false);
});

void test("Cloud Run and Docker ingress reject malformed, extra, or unauthenticated site work before dispatch", async (t) => {
  const calls: ViaFreiRefresh[] = [];
  const onSite = (site: ViaFreiRefresh) => { calls.push(site); return Promise.resolve(); };
  const auth = { isAuthorized: (header?: string) => Promise.resolve(header === `Bearer ${secret}`) };
  const controller = new DemandLiveRefresh(unusedLeases, unusedDownload, undefined, onSite);
  const docker = createLiveRefreshApp(controller, secret);
  const cloud = createCloudLiveRefreshApp(new CloudLiveRefresh(unusedLeases, unusedDownload), auth, undefined, onSite);
  t.after(async () => { await controller.stop(); await Promise.all([docker.close(), cloud.close()]); });
  for (const app of [cloud, docker]) {
    const send = (payload: object, authorized = true) => app.inject({ method: "POST", url: "/refresh", payload,
      headers: authorized ? { authorization: `Bearer ${secret}` } : {} });
    assert.equal((await send(job, false)).statusCode, 401);
    for (const invalid of [{ providerId: "viafrei" }, { ...job, anchorLocationId: "not-an-id" },
      { ...job, projectionId: [] }, { ...job, providerId: "enbw" }, { ...job, latitude: 48.12 },
      { ...job, minimumPowerKW: 300 }, { ...job, includePowerGroups: false },
      { ...job, target: "https://another.example" }]) assert.equal((await send(invalid)).statusCode, 400);
    assert.equal((await send(job)).statusCode, app === cloud ? 204 : 202);
  }
  assert.deepEqual(calls, [job, job]);
});

void test("Cloud Run waits for the site write and requests retries on failure without exposing the cause", async (t) => {
  const hold = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let failures = 0;
  const app = createCloudLiveRefreshApp(new CloudLiveRefresh(unusedLeases, unusedDownload),
    { isAuthorized: () => Promise.resolve(true) }, () => { failures++; },
    async () => { started.resolve(); await hold.promise; });
  t.after(() => app.close());
  let done = false;
  const response = app.inject({ method: "POST", url: "/refresh", payload: job }).then((reply) => { done = true; return reply; });
  await started.promise;
  assert.equal(done, false);
  hold.reject(new Error("private provider response"));
  const reply = await response;
  assert.equal(failures, 1);
  assert.equal(reply.statusCode, 503);
  assert.equal(reply.headers["retry-after"], "60");
  assert.doesNotMatch(reply.body, /private provider response/u);
});
