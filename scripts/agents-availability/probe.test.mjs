import assert from "node:assert/strict";
import test from "node:test";
import { client, decision, reading, sites, usageOf } from "./probe.mjs";

const jet = sites.find(site => site.key === "jet");
const shell = sites.find(site => site.key === "shell");
const approved = new Set([jet.origin, shell.origin]);
const action = origin => ({
  type: "computer_use_approval_request", request_id: "approval_1-a",
  request: { type: "browser_origin_access", origin },
});

test("the seven manual comparisons use fixed public HTTPS pages and CCS thresholds", () => {
  assert.deepEqual(sites.map(s => [s.key, s.kw, s.total]).sort(), [
    ["allego", 250, 6], ["aral", 250, 4], ["enbw", 300, 8], ["ewe", 250, 2],
    ["ionity", 250, 24], ["jet", 250, 8], ["shell", 300, 4],
  ]);
  for (const site of sites) {
    const url = new URL(site.url);
    assert.equal(url.origin, site.origin);
    assert.equal(url.protocol, "https:");
    assert.equal(url.username + url.password + url.port + url.search + url.hash, "");
    assert.match(site.address, /\b\d{5}\b/);
  }
});

test("origin approval requires both explicit consent and this station's exact origin", () => {
  for (const origin of [jet.origin, jet.origin + "/"]) {
    assert.deepEqual(decision(jet, approved, action(origin)), {
      type: "agent.session.input.computer_use_approval_request_result", request_id: "approval_1-a",
      response: { type: "browser_origin_access", decision: "approve" },
    });
    assert.equal(decision(jet, new Set(), action(origin)).response.decision, "deny");
  }
  for (const origin of [shell.origin, jet.url, jet.origin + ".example.org", jet.origin + "@example.org",
    jet.origin + ":8443", jet.origin + "?x=1", jet.origin + "#fragment", "http://www.jet.de",
    "https://jet.de", "https://sub.www.jet.de", null, undefined]) {
    assert.equal(decision(jet, approved, action(origin)).response.decision, "deny");
  }
});

test("login is cancelled and malformed or unrelated requests get no approval", () => {
  const request = action(jet.origin);
  const answer = override => decision(jet, approved, { ...request, ...override });
  assert.deepEqual(answer({ request: { type: "browser_authentication" } }).response,
    { type: "browser_authentication", action: "cancel" });
  for (const request_id of [undefined, 1, "", "a/b", "foo?x=1", "a\nb", "a".repeat(201)]) {
    assert.equal(answer({ request_id }), undefined);
  }
  assert.equal(answer({ type: "unknown" }), undefined);
  assert.equal(answer({ request: { type: "download" } }), undefined);
  assert.equal(answer({ request: null }), undefined);
});

const now = Date.parse("2026-12-22T06:21:00Z");
const counter = { basis: "counter", addressMatches: true, free: 6, total: 8, asOf: "2026-12-22T07:21+01:00" };
const read = change => reading(jet, { ...counter, ...change }, now);

test("valid counts include zero and full availability while missing states remain distinct", () => {
  for (const free of [0, jet.total]) {
    for (const basis of ["counter", "individual"]) {
      assert.deepEqual(read({ basis, free, comment: "untrusted page content" }),
        { outcome: "recent", basis, free, total: jet.total, asOf: counter.asOf });
    }
  }
  for (const basis of ["missing", "ambiguous", "blocked"]) assert.deepEqual(read({ basis }), { outcome: basis });
  assert.deepEqual(read({ basis: "estimate" }), { outcome: "invalid" });
  assert.deepEqual(reading(jet, null, now), { outcome: "invalid" });
});

test("invalid addresses, impossible counts and mismatched inventories never qualify", () => {
  for (const values of [{ addressMatches: false }, { addressMatches: "true" }, { total: 0, free: 0 },
    { free: 9 }, { free: -1 }, { free: null }, { free: 0.1 }, { free: "2" }, { total: null },
    { total: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.deepEqual(read(values), { outcome: "ambiguous" });
  }
  for (const total of [7, 9]) assert.equal(read({ total }).outcome, "inventory_mismatch");
});

test("displayed snapshot age accepts exactly 60 seconds and 10 seconds of forward skew", () => {
  for (const [age, outcome] of [[60_001, "old"], [60_000, "recent"], [-10_000, "recent"], [-10_001, "future"]]) {
    assert.equal(reading(jet, counter, now + age).outcome, outcome);
  }
  assert.equal(read({ asOf: null }).outcome, "undated");
  for (const asOf of [undefined, now, "2026-12-22T07:21", "07:21", "2026-13-22T06:21:00Z"]) {
    assert.equal(read({ asOf }).outcome, "invalid_time");
  }
});

test("token counts distinguish absent cache usage from zero and reject invalid totals", () => {
  const usage = { input_tokens: 10, output_tokens: 0 };
  assert.deepEqual(usageOf(usage), { input: 10, output: 0, cached: null });
  for (const cached_tokens of [0, 10]) {
    assert.deepEqual(usageOf({ ...usage, input_tokens_details: { cached_tokens } }),
      { input: 10, output: 0, cached: cached_tokens });
  }
  for (const cached_tokens of [-1, 11, 1.5, "1"]) {
    assert.equal(usageOf({ ...usage, input_tokens_details: { cached_tokens } }), null);
  }
  for (const invalid of [undefined, {}, { ...usage, input_tokens: -1 }, { ...usage, output_tokens: 1.5 },
    { ...usage, input_tokens: Number.MAX_SAFE_INTEGER + 1 }]) assert.equal(usageOf(invalid), null);
});

test("session requests reject redirects, forward cancellation and support JSON or event streams", async () => {
  const signal = new AbortController().signal;
  const stream = new Response("data: [DONE]\n\n");
  const call = client("dummy", async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/agents/sessions/test");
    assert.equal(options.signal, signal);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer dummy");
    if (options.method === "GET") {
      assert.equal(options.body, undefined);
      assert.equal(options.headers.Accept, "text/event-stream");
      return stream;
    }
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { input: "test" });
    return Response.json({ id: "session_1" });
  });
  assert.deepEqual(await call("/test", "POST", { input: "test" }, signal), { id: "session_1" });
  assert.equal(await call("/test", "GET", null, signal, true), stream.body);
});

test("quota signals stop immediately even if the body is not JSON", async () => {
  for (const [status, body] of [[429, "<html>retry</html>"], [402, ""],
    [403, JSON.stringify({ error: { code: "insufficient_quota" } })]]) {
    let attempts = 0;
    const call = client("dummy", async () => {
      attempts++;
      return new Response(body, { status });
    });
    await assert.rejects(call("", "POST"), error =>
      error.problem?.outcome === "limit" && error.problem.status === status);
    assert.equal(attempts, 1);
  }
});

test("an HTTP failure exposes diagnostic categories without copying the response or credentials", async () => {
  const marker = "sensitive-marker";
  const call = client(marker, async () => Response.json({
    error: { type: "invalid_request_error", code: "a".repeat(81), param: "Bearer " + marker,
      message: "Permission denied; verification required. Bearer " + marker },
    extra: marker,
  }, { status: 403 }));
  await assert.rejects(call("", "POST"), error => {
    assert.equal(error.message, "Agent experiment stopped");
    assert.equal(error.problem.outcome, "http");
    assert.equal(error.problem.status, 403);
    assert.equal(error.problem.permission, true);
    assert.equal(error.problem.verification, true);
    assert.equal(error.problem.param, null);
    assert.equal(error.problem.errorCode, null);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  });
});
