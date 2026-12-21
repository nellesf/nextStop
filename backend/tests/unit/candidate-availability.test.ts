import assert from "node:assert/strict";
import test from "node:test";
import { AvailabilityContextCodec, CandidateAvailability, HTTPRefreshSignal, InvalidAvailabilityContextError,
  type AvailabilityContext, type AvailabilityRequest, type AvailabilityResponse } from "../../src/application/candidate-availability.js";
import { createApp } from "../../src/api/app.js";
import { AccessTokenAuthenticator, AccessTokenCodec } from "../../src/api/access-token.js";
import { BearerTokenAuthenticator, CompositeSearchAuthenticator } from "../../src/api/bearer-authentication.js";
import { DemandLiveRefresh, createLiveRefreshApp } from "../../src/jobs/demand-live-refresh.js";
import type { LiveProviderId } from "../../src/domain/live-provider.js";
import type { LiveRefreshTarget } from "../../src/application/live-refresh-request.js";
import type { LiveRefreshLease } from "../../src/persistence/live-refresh-control.js";

const now = new Date("2026-10-04T10:00:00Z");
const secret = "unit-test-only-signing-key-at-least-32-bytes";
const bearer = "unit-test-only-bearer-key-at-least-32-bytes";
const codec = new AvailabilityContextCodec(secret);
const context: AvailabilityContext = { projectionId: "10000000-0000-4000-8000-000000000001",
  candidateKind: "campus", minimumPowerKW: 150, expiresAt: now.getTime() + 3_600_000 };
const request: AvailabilityRequest = { context: codec.encode(context), candidates: [
  { id: "20000000-0000-4000-8000-000000000002", operatorNames: ["Visible Operator"] },
] };
const response: AvailabilityResponse = { context: request.context, generatedAt: now.toISOString(),
  expiresAt: new Date(context.expiresAt).toISOString(), refreshPending: false,
  candidates: request.candidates.map((candidate) => ({ ...candidate,
    availability: { knownAvailable: 0, knownUnavailable: 0, unknown: 2, total: 2, complete: false } })) };

void test("availability context binds projection, power, kind, purpose and one-hour lifetime", () => {
  assert.deepEqual(codec.decode(codec.encode({ ...context, deviceReview:true }), now), context);
  assert.deepEqual(codec.decode(request.context, now), context);
  assert.throws(() => codec.decode(`${request.context}tampered`, now), InvalidAvailabilityContextError);
  assert.throws(() => codec.decode(request.context, new Date(context.expiresAt)), InvalidAvailabilityContextError);
  assert.throws(() => codec.decode(codec.encode({ ...context, expiresAt: now.getTime() + 3_600_001 }), now), InvalidAvailabilityContextError);
  assert.throws(() => codec.decode(codec.encode({ ...context, candidateKind: "park" }).replace(/.$/u, "!"), now), InvalidAvailabilityContextError);
  assert.throws(() => new AvailabilityContextCodec("short"));
  assert.doesNotMatch(Buffer.from(request.context.split(".")[0] ?? "", "base64url").toString(), /route|latitude|longitude|user|profile/u);
});

void test("device review requires a signed development device, an enabled API and a manual v2 request", async t => {
  const tokens = new AccessTokenCodec(secret, { now: () => now });
  const device = tokens.issue({ client:"staging-device" }).accessToken;
  const simulator = tokens.issue({ client:"simulator" }).accessToken;
  const seen: AvailabilityContext[] = [];
  const reader = new CandidateAvailability(codec, { read: ctx => {
    seen.push(ctx);
    return Promise.resolve({ candidates:response.candidates, refreshProviders:[] });
  } }, { signal: () => Promise.resolve(false) }, () => now);
  const makeApp = (stagingDeviceReviews:boolean) => createApp({ stagingDeviceReviews, candidateAvailability:reader,
    searchAuthenticator:new CompositeSearchAuthenticator([new AccessTokenAuthenticator(tokens),new BearerTokenAuthenticator(bearer)]) });
  const enabled = makeApp(true), disabled = makeApp(false);
  t.after(async () => { await enabled.close(); await disabled.close(); });
  const send = (token:string, mode:string, app=enabled, payload:object=request) => app.inject({
    method:"POST", url:"/v1/charging-parks/availability", payload, headers:{authorization:"Bearer "+token,
      "x-nextstop-availability-review":mode, "x-nextstop-device-review":"true"} });
  for (const token of [simulator,tokens.issue().accessToken,bearer]) {
    assert.equal((await send(token,"2")).statusCode,200);
    assert.deepEqual(seen.pop(),{...context,acceptsReview:true});
  }
  assert.equal((await send(device,"2-automated")).statusCode,200);
  assert.deepEqual(seen.pop(),{...context,acceptsReview:true});
  assert.equal((await send(device,"2",disabled)).statusCode,200);
  assert.deepEqual(seen.pop(),{...context,acceptsReview:true});
  assert.equal((await send(device,"1")).statusCode,200);
  assert.deepEqual(seen.pop(),context);
  assert.equal((await send(device,"2")).statusCode,200);
  assert.deepEqual(seen.pop(),{...context,acceptsReview:true,deviceReview:true});
  assert.equal((await send(simulator,"2",enabled,{...request,deviceReview:true})).statusCode,400);
  assert.equal((await send(device+"x","2")).statusCode,401);
  assert.equal(seen.length,0);
});

void test("only requested providers signal independently; availability survives a source outage", async () => { await Promise.resolve();
  const signals: LiveRefreshTarget[] = [];
  let refreshProviders: LiveProviderId[] = [];
  const reader = new CandidateAvailability(codec, { read: () => Promise.resolve({ candidates: response.candidates, refreshProviders }) },
    { signal: async (id) => { await Promise.resolve(); signals.push(id); if (id === "chargecloud") throw new Error("offline"); return true; } }, () => now);
  assert.equal((await reader.read(request)).refreshPending, false);
  assert.deepEqual(signals, []);
  refreshProviders = ["chargecloud", "tesla_de"];
  const pending = await reader.read(request);
  assert.equal(pending.refreshPending, true);
  assert.equal(pending.retryAfterSeconds, 2);
  assert.deepEqual(pending.candidates, response.candidates);
  assert.deepEqual(signals, ["chargecloud", "tesla_de"]);
  const offline = new CandidateAvailability(codec, { read: () => Promise.resolve({ candidates: response.candidates, refreshProviders: ["ich_tanke_strom"] }) },
    { signal: async () => { await Promise.resolve(); throw new Error("private URL and credential must never escape"); } }, () => now);
  assert.deepEqual(await offline.read(request), response);
  await assert.rejects(reader.read({ ...request, candidates: [...request.candidates, ...request.candidates] }), InvalidAvailabilityContextError);
});

void test("each availability read signals at most five distinct public sites", async () => {
  const signals: LiveRefreshTarget[] = [];
  const ids = Array.from({ length: 8 }, (_, i) => `50000000-0000-4000-8000-00000000000${i}`);
  const service = new CandidateAvailability(codec, { read: () => Promise.resolve({ candidates: response.candidates,
    refreshProviders: [], refreshSiteIds: [ids[0]!, ...ids], powerGroupSiteIds: [ids[1]!, ids[7]!] }) },
  { signal: (target) => { signals.push(target); return Promise.resolve(true); } }, () => now);
  assert.equal((await service.read(request)).refreshPending, true);
  assert.deepEqual(signals, ids.slice(0, 5).map((anchorLocationId) => ({
    providerId: "viafrei", projectionId: context.projectionId, anchorLocationId,
    ...(anchorLocationId === ids[1] ? { includePowerGroups: true } : {}),
  })));
});

void test("only a missing status at an attempted site retries after ambiguous enqueue", async () => {
  const ids = Array.from({ length: 7 }, (_, index) => `50000000-0000-4000-8000-00000000000${index}`);
  const attempts: string[] = [];
  const due = { candidates: response.candidates, refreshProviders: [], refreshSiteIds: ids };
  const service = (missingStatusSiteIds: readonly string[], fail: boolean) => new CandidateAvailability(codec, {
    read: () => Promise.resolve({ ...due, missingStatusSiteIds }),
  }, { signal: (target) => {
    assert.ok(typeof target !== "string" && target.providerId === "viafrei");
    attempts.push(target.anchorLocationId);
    return fail ? Promise.reject(new Error("unacknowledged")) : Promise.resolve(false);
  } }, () => now);
  const pending = await service(ids.slice(6), true).read(request);
  assert.equal(pending.refreshPending,true); assert.equal(pending.retryAfterSeconds,60);
  assert.deepEqual(attempts,[ids[6],...ids.slice(0,4)]);
  assert.equal((await service([],true).read(request)).refreshPending,false);
  assert.equal((await service(ids,false).read(request)).refreshPending,false);
});

void test("private refresh client has a fixed Docker destination, only provider body and bounded request", async () => { await Promise.resolve();
  let calls = 0;
  const signal = new HTTPRefreshSignal("http://worker:8091/refresh", secret, async (url, options) => { await Promise.resolve();
    calls += 1;
    assert.equal(url, "http://worker:8091/refresh");
    assert.equal(options?.body, '{"providerId":"ich_tanke_strom"}');
    assert.equal(options?.redirect, "error");
    assert.ok(options?.signal);
    return new Response(null, { status: 202 });
  });
  assert.equal(await signal.signal("ich_tanke_strom"), true);
  assert.equal(calls, 1);
  for (const url of ["https://example.com/refresh", "http://worker:8091/refresh?token=x", "http://worker:8091/private", "http://user:secret@worker:8091/refresh"]) {
    assert.throws(() => new HTTPRefreshSignal(url, secret));
  }
});

void test("availability endpoint authenticates, rejects private fields and bounds body/selection", async (t) => {
  let calls = 0;
  const app = createApp({ searchBearerToken: bearer, candidateAvailability: { read: async () => { await Promise.resolve(); calls += 1; return response; } } });
  t.after(() => app.close());
  const send = (payload: object, authorized = true) => app.inject({ method: "POST", url: "/v1/charging-parks/availability",
    headers: authorized ? { authorization: `Bearer ${bearer}` } : {}, payload });
  assert.equal((await send(request, false)).statusCode, 401);
  assert.equal((await send({ ...request, route: { private: true } })).statusCode, 400);
  assert.equal((await send({ ...request, candidates: Array.from({ length: 51 }, () => request.candidates[0]) })).statusCode, 400);
  assert.equal((await send({ ...request, context: "x".repeat(270_000) })).statusCode, 413);
  assert.equal(calls, 0);
  const valid = await send(request);
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.headers["cache-control"], "no-store");
  assert.deepEqual(valid.json(), response);
  assert.equal(calls, 1);
});

void test("availability has bounded admission independent of search and redacts failed context/database details", async (t) => {
  let resolve: (() => void) | undefined;
  const waiting = new Promise<void>((done) => { resolve = done; });
  let active = 0;
  const app = createApp({ searchBearerToken: bearer, candidateAvailability: { read: async () => { await Promise.resolve(); active += 1; await waiting; return response; } } });
  t.after(() => app.close());
  const send = () => app.inject({ method: "POST", url: "/v1/charging-parks/availability", headers: { authorization: `Bearer ${bearer}` }, payload: request });
  const first = send(), second = send();
  while (active !== 2) await new Promise((done) => setImmediate(done));
  assert.equal((await send()).statusCode, 429);
  resolve?.();
  assert.deepEqual((await Promise.all([first, second])).map(({ statusCode }) => statusCode), [200, 200]);
  for (const [error, status] of [[new InvalidAvailabilityContextError(), 409], [new Error("secret SQL route credential"), 503]] as const) {
    const failed = createApp({ searchBearerToken: bearer, candidateAvailability: { read: async () => { await Promise.resolve(); throw error; } } });
    const result = await failed.inject({ method: "POST", url: "/v1/charging-parks/availability", headers: { authorization: `Bearer ${bearer}` }, payload: request });
    assert.equal(result.statusCode, status);
    assert.doesNotMatch(result.body, /secret SQL route credential/u);
    await failed.close();
  }
});

void test("worker demand acknowledges before download finishes and coalesces concurrent requests", async (t) => {
  let finish: (() => void) | undefined;
  const blocked = new Promise<void>((done) => { finish = done; });
  let acquisitions = 0, downloads = 0, releases = 0;
  const lease: LiveRefreshLease = { providerId: "ich_tanke_strom", owner: "10000000-0000-4000-8000-000000000003" };
  const controller = new DemandLiveRefresh({ acquire: async () => { await Promise.resolve(); acquisitions += 1; return { lease, pending: true }; },
    finish: async (_lease, success) => { await Promise.resolve(); assert.equal(success, true); releases += 1; } }, async () => { await Promise.resolve(); downloads += 1; await blocked; });
  const app = createLiveRefreshApp(controller, secret);
  t.after(() => app.close());
  const send = (payload: object, authorized = true) => app.inject({ method: "POST", url: "/refresh", payload,
    headers: authorized ? { authorization: `Bearer ${secret}` } : {} });
  assert.equal((await send({ providerId: "ich_tanke_strom" }, false)).statusCode, 401);
  assert.equal((await send({ providerId: "ich_tanke_strom", route: "private" })).statusCode, 400);
  assert.equal(downloads, 0);
  assert.equal((await send({ providerId: "ich_tanke_strom" })).statusCode, 202);
  assert.equal((await send({ providerId: "ich_tanke_strom" })).statusCode, 202);
  assert.equal(acquisitions, 1); assert.equal(downloads, 1); assert.equal(releases, 0);
  finish?.(); await controller.stop();
  assert.equal(releases, 1);
  assert.equal((await send({ providerId: "ich_tanke_strom" })).statusCode, 204);
});

void test("failed worker refresh records cooldown and cannot turn failure into unhandled rejection", async () => { await Promise.resolve();
  let failed = false, finished = false;
  const lease: LiveRefreshLease = { providerId: "ich_tanke_strom", owner: "10000000-0000-4000-8000-000000000003" };
  const controller = new DemandLiveRefresh({ acquire: () => Promise.resolve({ lease, pending: true }),
    finish: async (_lease, success) => { await Promise.resolve(); assert.equal(success, false); finished = true; } },
  async () => { await Promise.resolve(); throw new Error("upstream secret data"); }, () => { failed = true; });
  assert.equal(await controller.request("ich_tanke_strom"), true);
  await controller.stop();
  assert.equal(failed, true); assert.equal(finished, true);
});

void test("availability completion diagnostics expose only route classification, status and timing", async (t) => {
  const logs: unknown[] = [];
  const app = createApp({ searchBearerToken: bearer, diagnostics: { sink: (value) => { logs.push(value); } },
    candidateAvailability: { read: () => Promise.resolve(response) } });
  t.after(() => app.close());
  const result = await app.inject({ method: "POST", url: "/v1/charging-parks/availability",
    headers: { authorization: `Bearer ${bearer}` }, payload: request });
  assert.equal(result.statusCode, 200);
  const output = JSON.stringify(logs);
  assert.match(output, /charging_park_availability/u);
  for (const privateValue of [bearer, request.context, request.candidates[0]?.id, "Visible Operator"]) {
    if (privateValue !== undefined) assert.equal(output.includes(privateValue), false);
  }
});

void test("one VM worker can refresh different allowed providers while coalescing held leases", async () => {
  const started: LiveProviderId[] = [], finished: LiveProviderId[] = [];
  const hold = Promise.withResolvers<void>();
  const controller = new DemandLiveRefresh({
    acquire: (providerId) => Promise.resolve({ lease: { providerId, owner: "fixture" }, pending: true }),
    finish: (lease) => { finished.push(lease.providerId); return Promise.resolve(); },
  }, async (lease) => { started.push(lease.providerId); await hold.promise; });
  assert.equal(await controller.request("tesla_de"), true);
  assert.equal(await controller.request("tesla_de"), true);
  assert.equal(await controller.request("chargecloud"), true);
  assert.deepEqual(started, ["tesla_de", "chargecloud"]); assert.deepEqual(finished, []);
  hold.resolve(); await controller.stop();
  assert.deepEqual(finished.sort(), ["chargecloud", "tesla_de"]);
});
