import assert from "node:assert/strict";
import test from "node:test";
import { experiment, inspect, reading, sites } from "./probe.mjs";

const jet = sites.find(site => site.key === "jet");
const shell = sites.find(site => site.key === "shell");
const approved = new Set([jet.origin, shell.origin]);
const env = { NEXTSTOP_PROBE_SITES: "jet shell", NEXTSTOP_PROBE_ORIGINS: [...approved].join(" ") };
const turn = { subagent_id: null, usage: { input_tokens: 300, output_tokens: 20 } };

// Include a heartbeat, split UTF-8 bytes and CRLF, and replay an approval.
function stream(events) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(": Günzburg\r\n\r\n" + events.map(event =>
    "data: " + JSON.stringify(event) + "\r\n\r\n").join("") + "data: [DONE]\n\n");
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    },
  });
}

function fixture(events, requests = []) {
  const calls = [];
  const call = async (path, method, data, signal, asStream) => {
    calls.push({ path, method, data });
    signal.throwIfAborted();
    if (path === "") return { id: "session_1" };
    if (asStream) return stream(events);
    if (method === "GET") return { required_actions: requests, usage: turn.usage };
    return {};
  };
  return { calls, call };
}

const requireAction = { type: "agent.session.requires_action" };
const output = { type: "agent.session.turn.output_text.done", text: JSON.stringify({
  addressMatches: true, basis: "counter", free: 6, total: 8, asOf: null,
}) };
const done = { type: "agent.session.turn.completed", turn };
const request = (request_id, value) => ({ type: "computer_use_approval_request", request_id, request: value });
const origin = site => ({ type: "browser_origin_access", origin: site.origin });

test("one session has one website, deduplicates approvals and cancels authentication", async () => {
  const { call, calls } = fixture([requireAction, requireAction,
    { type: "agent.session.turn.item.done", item: { type: "computer_use_call" } }, output, done],
  [request("a", origin(jet)), request("b", origin(shell)), request("c", { type: "browser_authentication" })]);
  const result = await inspect(jet, approved, call, async () => true);
  assert.equal(result.outcome, "undated");
  assert.equal(result.free, 6);
  assert.equal(result.total, 8);
  assert.equal(result.browserItems, 1);
  assert.equal(result.deleted, true);
  assert.deepEqual(result.usage, { input: 300, cached: null, output: 20 });
  assert.deepEqual(calls[0].data.environment.network, { access: "restricted", allowed_domains: ["www.jet.de"] });
  assert.deepEqual(calls.filter(c => c.data?.events).map(c => c.data.events[0].response?.decision ??
    c.data.events[0].response?.action ?? "message"), ["message", "approve", "deny", "cancel"]);
  assert.equal(calls.at(-1).method, "DELETE");
});

test("a plausible number with no approval cannot count as a browser result", async () => {
  const { call } = fixture([output, done]);
  const result = await inspect(jet, approved, call, async () => true);
  assert.equal(result.outcome, "no_browser_approval");
  assert.equal(result.free, undefined);
  assert.equal(result.deleted, true);
});

test("approval alone is insufficient without a completed browser action", async () => {
  const { call } = fixture([requireAction, output, done], [request("a", origin(jet))]);
  const result = await inspect(jet, approved, call, async () => true);
  assert.equal(result.outcome, "missing_browser_action");
  assert.equal(result.free, undefined);
  assert.equal(result.deleted, true);
});

test("classify browser failures without retaining arbitrary page text or counts", () => {
  const value = JSON.parse(output.text);
  assert.deepEqual(reading(jet, { ...value, blocker: "bot_check" }, Date.now()),
    { outcome: "blocked", blocker: "bot_check" });
  assert.deepEqual(reading(jet, { ...value, blocker: "unexpected message" }, Date.now()),
    { outcome: "invalid" });
});

test("no call before consent and a successful reservation", async () => {
  const { call, calls } = fixture([]);
  const denied = await inspect(jet, new Set(), call, assert.fail);
  assert.equal(denied.outcome, "not_approved");
  const records = [];
  await experiment(env, call, async () => false, value => records.push(value));
  assert.deepEqual(records.map(r => r.outcome), ["budget"]);
  assert.equal(calls.length, 0);
  await assert.rejects(experiment({ ...env, NEXTSTOP_PROBE_SITES: "jet jet" }, call, assert.fail, assert.fail));
  assert.equal(calls.length, 0);
});

test("a quota error or incomplete turn stops the entire series and releases the session", async () => {
  for (const [events, outcome] of [
    [[{ type: "agent.session.turn.failed", turn: { error: { code: "insufficient_quota" } } }], "limit"],
    [[output], "incomplete"],
  ]) {
    const { call, calls } = fixture(events);
    const results = [];
    await experiment(env, call, async () => true, result => results.push(result));
    assert.deepEqual(results.map(r => r.outcome), [outcome]);
    assert.equal(calls.filter(c => c.path === "").length, 1);
    assert.equal(calls.at(-1).method, "DELETE");
    assert.equal(results[0].deleted, true);
  }
});
