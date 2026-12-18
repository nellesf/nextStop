import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { HTTPRefreshSignal } from "../../src/application/candidate-availability.js";
import { CloudTasksRefreshSignal, cloudLiveRefreshConfiguration, type LiveTaskCreating } from "../../src/application/cloud-tasks-refresh-signal.js";
import { refreshRequest, type SwissRefresh } from "../../src/application/live-refresh-request.js";
import { CloudLiveRefresh, createCloudLiveRefreshApp } from "../../src/jobs/cloud-live-refresh.js";
import { createLiveRefreshApp, DemandLiveRefresh } from "../../src/jobs/demand-live-refresh.js";
import type { LiveRefreshLeasing } from "../../src/persistence/live-refresh-control.js";

const configuration = cloudLiveRefreshConfiguration({
  NEXTSTOP_ENVIRONMENT: "staging",
  LIVE_REFRESH_TASK_QUEUE: "projects/nextstop-testing/locations/europe-west3/queues/availability",
  LIVE_REFRESH_TASK_TARGET: "https://nextstop-live-test-ew.a.run.app/refresh",
  LIVE_REFRESH_TASK_SERVICE_ACCOUNT: "nextstop-task@nextstop-testing.iam.gserviceaccount.com",
  SITE_REFRESH_TASK_QUEUE: "projects/nextstop-testing/locations/europe-west3/queues/sites",
  SITE_REFRESH_TASK_TARGET: "https://nextstop-sites-test-ew.a.run.app/refresh",
});
const secret = "local-worker-test-secret-at-least-32-bytes";
const auth = { isAuthorized: (header?: string) => Promise.resolve(header === `Bearer ${secret}`) };
const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
const job: SwissRefresh = { providerId: "ich_tanke_strom", evseKeys: ["CHTES1", "CHTES2"] };
const maximum = Array.from({ length: 64 }, (_, i) => String(i).padStart(64, "0"));

void test("Swiss Cloud Tasks bind the canonical EVSE set to the primary queue and rolling minute", async () => {
  const calls: Parameters<LiveTaskCreating["createTask"]>[0][] = [];
  let time = Date.parse("2026-12-18T10:00:00Z");
  const demand = time - 600_000;
  const signal = new CloudTasksRefreshSignal(configuration, {
    createTask: request => { calls.push(request); return Promise.resolve(); }, close: () => Promise.resolve(),
  }, () => time);
  const duplicate = { ...job, evseKeys: ["CHTES2", "CHTES1", "CHTES1"], context: "private" };
  assert.ok(await signal.signal(duplicate, demand));
  assert.ok(await signal.signal(job, demand));
  assert.equal(calls.length, 1);
  const hash = createHash("sha256").update(["ich_tanke_strom:CHTES1,CHTES2", configuration.queue, Math.floor(time / 60_000)].join("\0")).digest("hex");
  assert.equal(calls[0]?.parent, configuration.queue);
  assert.equal(calls[0]?.task?.name, `${configuration.queue}/tasks/${hash}`);
  assert.equal(calls[0]?.task?.httpRequest?.url, configuration.target);
  assert.equal(String(calls[0]?.task?.httpRequest?.body), JSON.stringify(job));
  assert.ok(await signal.signal({ ...job, evseKeys: ["CHTES2"] }, demand));
  assert.ok(await signal.signal("ich_tanke_strom", demand));
  time += 60_000;
  assert.ok(await signal.signal(job, demand));
  assert.equal(new Set(calls.map(call => call.task?.name)).size, 4);
  for (const evseKeys of [[], ["cha1"], ["CH*BAD"], [...maximum, "CHTES1"]]) {
    assert.throws(() => refreshRequest({ ...job, evseKeys }));
  }
});

void test("Swiss tasks carry the identical scope into lease and refresh, including the maximum batch and legacy bodies", async t => {
  const claims: (readonly string[] | undefined)[] = [], refreshes: typeof claims = [];
  const outcomes: boolean[] = [];
  const leases: LiveRefreshLeasing = {
    acquire: (providerId, keys) => {
      claims.push(keys);
      return Promise.resolve({ lease: { providerId, owner: "worker" }, pending: true });
    },
    finish: (_lease, ok) => { outcomes.push(ok); return Promise.resolve(); },
  };
  const cloud = createCloudLiveRefreshApp(new CloudLiveRefresh(leases, (lease, keys) => {
    assert.equal(lease.providerId, job.providerId);
    refreshes.push(keys);
    return keys?.length === 2 ? Promise.reject(new Error("private")) : Promise.resolve();
  }), auth);
  const siteOnly = createCloudLiveRefreshApp(undefined, auth);
  t.after(async () => { await Promise.all([cloud.close(), siteOnly.close()]); });
  const send = (payload: object) => cloud.inject({ method: "POST", url: "/refresh", headers, payload });
  assert.equal((await send({ ...job, evseKeys: maximum })).statusCode, 204);
  assert.equal((await send({ providerId: job.providerId })).statusCode, 204);
  const failed = await send(job);
  assert.equal(failed.statusCode, 503);
  assert.doesNotMatch(failed.body, /private|CHTES/u);
  assert.equal((await siteOnly.inject({ method: "POST", url: "/refresh", headers, payload: job })).statusCode, 400);
  assert.deepEqual(claims, [maximum, undefined, job.evseKeys]);
  assert.deepEqual(refreshes, claims);
  assert.deepEqual(outcomes, [true, true, false]);
});

void test("the Docker signal coalesces the same Swiss scope and checks leases for a different scope", async t => {
  const release = Promise.withResolvers<void>();
  const claims: (readonly string[] | undefined)[] = [], refreshes: typeof claims = [];
  const controller = new DemandLiveRefresh({
    acquire: (providerId, keys) => {
      claims.push(keys);
      return Promise.resolve(claims.length === 1 ? { lease: { providerId, owner: "worker" }, pending: true } : { pending: true });
    },
    finish: () => Promise.resolve(),
  }, (_lease, keys) => { refreshes.push(keys); return release.promise; });
  const app = createLiveRefreshApp(controller, secret);
  t.after(async () => { release.resolve(); await controller.stop(); await app.close(); });
  const signal = new HTTPRefreshSignal("http://worker:8091/refresh", secret, async (_url, options) => {
    assert.ok(typeof options?.body === "string");
    const reply = await app.inject({ method: "POST", url: "/refresh", payload: options.body, headers });
    return new Response(null, { status: reply.statusCode });
  });
  assert.ok(await signal.signal({ ...job, evseKeys: maximum.toReversed() }));
  assert.ok(await signal.signal({ ...job, evseKeys: maximum }));
  assert.ok(await signal.signal(job));
  assert.deepEqual(claims, [maximum, job.evseKeys]);
  assert.deepEqual(refreshes, [maximum]);
});

void test("both workers reject malformed Swiss scopes and keep the original limit on unscoped bodies", async t => {
  const unused = () => assert.fail("Invalid refresh reached a lease or provider");
  const leases = { acquire: unused, finish: unused };
  const cloud = createCloudLiveRefreshApp(new CloudLiveRefresh(leases, unused), auth);
  const docker = createLiveRefreshApp(new DemandLiveRefresh(leases, unused), secret);
  t.after(async () => { await Promise.all([cloud.close(), docker.close()]); });
  for (const app of [cloud, docker]) {
    const send = (payload: object | string) => app.inject({ method: "POST", url: "/refresh", headers, payload });
    assert.equal((await app.inject({ method: "POST", url: "/refresh", payload: job })).statusCode, 401);
    for (const evseKeys of [[], "CHTES1", ["CH1"], ["A".repeat(65)], ["CH*TES*1"], ["chtes1"], [1234],
      ["CHTES1", "CHTES1"], job.evseKeys.toReversed(), Array.from({ length: 65 }, (_, i) => String(i).padStart(4, "0"))]) {
      assert.equal((await send({ ...job, evseKeys })).statusCode, 400);
    }
    for (const invalid of [{ ...job, context: "private" }, { ...job, providerId: "tesla_de" }, { ...job, providerId: "viafrei" },
      JSON.stringify(job).padEnd(4_353), JSON.stringify({ providerId: job.providerId }).padEnd(257),
      JSON.stringify({ providerId: "enbw" }).padEnd(257)]) {
      assert.equal((await send(invalid)).statusCode, 400);
    }
  }
});
