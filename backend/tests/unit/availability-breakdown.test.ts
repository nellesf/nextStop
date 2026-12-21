import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/api/app.js";
import { availabilityLimits, AvailabilityContextCodec, CandidateAvailability,
  type AvailabilityReading, type AvailabilityResponse, type OperatorRefreshScope } from "../../src/application/candidate-availability.js";
import type { LiveRefreshTarget } from "../../src/application/live-refresh-request.js";

const now = new Date("2026-12-10T12:00:00Z");
const codec = new AvailabilityContextCodec("test-only-key-for-signed-availability-breakdown");
const publicId = (index: number) => "10101010-0000-4000-8000-" + String(index).padStart(12, "0");
const context = codec.encode({ projectionId: publicId(0), candidateKind: "campus", minimumPowerKW: 300,
  expiresAt: +now + 3_600_000, germanStatusPolicy: "lastReported" });
const empty: OperatorRefreshScope = { providers: [], swissEVSEKeys: [], siteIds: [], siteRefreshPending: false, siteRetryAt: null };
const unknown = { total: 1, knownAvailable: 0, knownUnavailable: 0, unknown: 1, complete: false };
const known = { ...unknown, knownUnavailable: 1, unknown: 0, complete: true, observedAt: now.toISOString() };

void test("one read isolates unknown points by park, operator, acknowledged source, site lease and recovery time", async () => {
  const mixed = { id: publicId(1), operatorNames: ["Known", "Waiting", "Unsupported", "Failed"] };
  const single = ["Other", "Leased", "Backoff", "Expired", "Unacknowledged"].map((name, i) =>
    ({ id: publicId(i + 2), operatorNames: [name] }));
  const scopes: OperatorRefreshScope[] = [
    { ...empty, providers: ["chargecloud"] },
    { ...empty, siteRefreshPending: true },
    { ...empty, siteRetryAt: new Date(+now + 11_001) },
    { ...empty, siteRetryAt: new Date(+now + 3_600_000) },
    { ...empty, siteIds: ["absent"] },
  ];
  const refreshScopes = new Map<string, Map<string, OperatorRefreshScope>>([
    [mixed.id, new Map<string, OperatorRefreshScope>([
      ["Known", { ...empty, providers: ["enbw"] }], ["Waiting", { ...empty, providers: ["tesla_de"] }],
      ["Unsupported", empty], ["Failed", { ...empty, siteIds: ["missing"] }],
    ])],
  ]);
  single.forEach((selection,i) => refreshScopes.set(selection.id, new Map([[selection.operatorNames[0]!, scopes[i]!]])));
  let reads = 0;
  const signals: LiveRefreshTarget[] = [];
  const reader = new CandidateAvailability(codec, { read: () => {
    reads++;
    return Promise.resolve({ refreshScopes, refreshProviders: ["enbw","tesla_de","chargecloud"],
      refreshSiteIds: ["missing","absent"], missingStatusSiteIds: ["missing"], siteRefreshPending: true, candidates: [
        { ...mixed, availability: { ...unknown, total: 4, unknown: 3, knownUnavailable: 1 },
          operators: mixed.operatorNames.map(operatorName => ({ operatorName, availability: operatorName === "Known" ? known : unknown })) },
        ...single.map(selection => ({ ...selection, availability: unknown })),
      ] });
  } }, { signal: target => {
    signals.push(target);
    if (typeof target !== "string") return Promise.reject(new Error("lost acknowledgement"));
    return Promise.resolve(target !== "chargecloud");
  } }, () => now);
  const result = await reader.read({ context, candidates: [mixed, ...single] });
  assert.equal(reads, 1);
  assert.equal(signals.length, 5);
  assert.deepEqual(result.candidates.map(c => [c.refreshPending, c.retryAfterSeconds]), [
    [true,2], [false,undefined], [true,2], [true,12], [false,undefined], [false,undefined],
  ]);
  assert.deepEqual(result.candidates[0]?.operators?.map(o => [o.operatorName, o.refreshPending, o.retryAfterSeconds]), [
    ["Known",false,undefined], ["Waiting",true,2], ["Unsupported",false,undefined], ["Failed",true,60],
  ]);
  assert.equal(result.refreshPending, true);
  assert.equal(result.retryAfterSeconds, 2);
  assert.doesNotMatch(JSON.stringify(result), /refreshScopes|unresolvedProviders|missing|anchorLocationId/u);
});

void test("known-only refreshes and unrelated Swiss keys keep the legacy signal without delaying other parks", async () => {
  const selections = ["Known", "Selected", "No key"].map((name,i) => ({ id: publicId(i), operatorNames: [name] }));
  const reader = new CandidateAvailability(codec, { read: () => Promise.resolve({
    refreshProviders: ["enbw","ich_tanke_strom"], swissEVSEKeys: ["CH1234"],
    candidates: selections.map((selection,i) => ({ ...selection, availability: i === 0 ? known : unknown })),
    refreshScopes: new Map(selections.map((selection,i) => [selection.id, new Map([[selection.operatorNames[0]!,
      { ...empty, providers: ["ich_tanke_strom" as const], swissEVSEKeys: i === 1 ? ["CH1234"] : [] }]])])),
  }) }, { signal: () => Promise.resolve(true) }, () => now);
  const result = await reader.read({ context, candidates: selections });
  assert.equal(result.refreshPending, true);
  assert.deepEqual(result.candidates.map(c => c.refreshPending), [false,true,false]);
  assert.ok(result.candidates.every(c => c.operators === undefined));
});

void test("large HTTP responses retain complete reviewed operator breakdowns and their citations", async t => {
  const bearer = "unit-test-only-availability-breakdown-access-key";
  const url="https://example.org/station/42";
  const repository: AvailabilityReading = { read: (ctx, selections) => Promise.resolve({
    candidates: selections.map((selection,i) => ({ ...selection, availability: { ...unknown, total: 20,
      ...(ctx.acceptsReview && !i ? {unknown:19,knownUnavailable:1} : {unknown:20}) },
      operators: selection.operatorNames.map((operatorName,j) => ({ operatorName, availability:
        ctx.acceptsReview && !i && !j ? {...known,researchURL:url,researchURLs:[url]} : unknown })) })),
    refreshProviders: ["enbw"], refreshScopes: new Map(selections.map(selection => [selection.id,
      new Map(selection.operatorNames.map(name => [name, { ...empty, providers: ["enbw" as const] }]))])),
  }) };
  const candidateAvailability = new CandidateAvailability(codec, repository, { signal: () => Promise.resolve(true) }, () => now);
  const app = createApp({ searchBearerToken: bearer, candidateAvailability });
  t.after(() => app.close());
  const send = async (letter: string,review=false) => {
    const candidates = Array.from({ length: 43 }, (_,i) => ({ id: publicId(i),
      operatorNames: Array.from({ length: 20 }, (_,k) => letter.repeat(42) + String(k)) }));
    const payload = { context, candidates };
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) < availabilityLimits.maximumBodyBytes);
    const response = await app.inject({ method: "POST", url: "/v1/charging-parks/availability",
      headers: { authorization: `Bearer ${bearer}`,...(review && {"x-nextstop-availability-review":"2"}) }, payload });
    assert.equal(response.statusCode, 200);
    assert.ok(response.rawPayload.length <= 256 * 1_024);
    const result = response.json<AvailabilityResponse>();
    assert.deepEqual(result.candidates.map(({ id, operatorNames }) => ({ id,operatorNames })), candidates);
    assert.ok(result.candidates.every(c => c.refreshPending && c.retryAfterSeconds === 2 && c.availability.total === 20));
    return result;
  };
  const ordinary = await send("a");
  assert.ok(ordinary.candidates.every(c => c.operators?.length === 20 && c.operators.every((o,i) =>
    o.operatorName === c.operatorNames[i] && o.refreshPending && o.retryAfterSeconds === 2)));
  const oversized = await send("東");
  assert.ok(oversized.candidates.every(c => !("operators" in c)));
  const reviewed = await send("東",true);
  assert.equal(reviewed.candidates[0]?.operators?.length,20);
  assert.deepEqual(reviewed.candidates[0]?.operators?.[0]?.availability.researchURLs,[url]);
  assert.ok(reviewed.candidates.slice(1).every(c=>!("operators" in c)));
});
