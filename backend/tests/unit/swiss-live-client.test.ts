import assert from "node:assert/strict";
import test from "node:test";

import { SwissLiveClient } from "../../src/providers/ich-tanke-strom/swiss-live-client.js";
import {
  OcpiStatusRateLimitError, readOcpiStatusRecord, type OcpiStatusKey,
} from "../../src/providers/ich-tanke-strom/ocpi-status.js";

const current = "2026-12-18T10:00:00.000Z";
const now = () => new Date(current);
const ids = Array.from({ length: 10 }, (_, index) => "CHABCE" + String(100 + index));
const site = { country: "CHE", country_code: "DE", party_id: "ABC", id: "station", publish: true,
  evses: ids.map((evse_id, index) => ({ evse_id, uid: String(index), status: "AVAILABLE" })) };
const locations = () => Promise.resolve({ payload: { data: [site] }, sha256: "f".repeat(64), kind: "static" as const,
  observedAt: current, fetchedAt: current, lastModified: current });
const key = (index: number) => ({ country_code: "DE", party_id: "ABC", location_id: "station", evse_uid: String(index) });
const row = (id: OcpiStatusKey, status = "CHARGING") => readOcpiStatusRecord({
  ...id, status, last_updated: "2026-11-07T01:00:00Z",
}, current, current);

void test("targeted Swiss queries reuse only the public directory and never the Locations status", async () => {
  let directories = 0, singles = 0;
  const client = new SwissLiveClient({ now, locations: () => { directories++; return locations(); },
    status: id => { singles++; return Promise.resolve(id.evse_uid === "1" ? undefined : row(id)); } });
  const result = await client.read([ids[0]!, ids[0]!, "CHABCE900"]);
  assert.deepEqual(result.observations.map(o => o.state), ["occupied", "unknown"]);
  assert.equal(result.observations[0]?.sourceReference.providerUpdatedAt, "2026-11-07T01:00:00.000Z");
  assert.equal(result.observations[1]?.sourceReference.lookupFailure, "unmapped");
  assert.equal((await client.read([ids[1]!])).observations[0]?.sourceReference.lookupFailure, "not_found");
  assert.equal(directories, 1);
  assert.equal(singles, 2);
});

void test("only a legacy unscoped job uses a delta and returns exact matches, never a countrywide detail sweep", async () => {
  let changes = 0;
  const detail: string[] = [];
  const client = new SwissLiveClient({ now, locations, changes: from => {
    changes++;
    assert.equal(from, "2026-12-18T09:30:00.000Z");
    return Promise.resolve({ observedAt: current, fetchedAt: current, sha256: "0".repeat(64),
      records: [row(key(9)), row({ ...key(7), location_id: "next-door" }),
        ...ids.slice(0, 7).map((_, i) => row(key(i)))] });
  }, status: id => { detail.push(id.evse_uid); return Promise.resolve(row(id, "AVAILABLE")); } });
  const values = (await client.read(ids.slice(0, 8))).observations;
  assert.equal(changes, 0);
  assert.deepEqual(detail, ids.slice(0, 8).map((_, i) => String(i)));
  assert.deepEqual(values.map(r => r.providerEVSEKey), ids.slice(0, 8));
  assert.ok(values.every(value => value.state === "available"));
  const legacy = await client.read();
  assert.equal(changes, 1);
  assert.equal(detail.length, 8);
  assert.deepEqual(legacy.observations.map(r => r.providerEVSEKey), [...ids.slice(0, 7), ids[9]]);
});

void test("even large selections read only requested EVSEs in pairs and reject invalid demand", async () => {
  let count = 0, peak = 0;
  const client = new SwissLiveClient({ now, locations, changes: () => assert.fail("Unexpected bulk request"),
    status: async id => {
      peak = Math.max(peak, ++count);
      await Promise.resolve();
      count--;
      return row(id);
    } });
  const signal = new AbortController().signal;
  assert.equal((await client.readTargeted(ids, signal)).length, ids.length);
  assert.equal(peak, 2);
  await assert.rejects(client.readTargeted(Array<string>(65).fill(ids[0]!), signal), /Invalid Swiss demand/u);
  await assert.rejects(client.readTargeted(ids, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(client.read(["../"]), /Invalid Swiss demand/u);
  await assert.rejects(client.read([]), /Invalid Swiss demand/u);
  const mismatch = new SwissLiveClient({ now, locations, status: () => Promise.resolve(row(key(1))) });
  await assert.rejects(mismatch.read([ids[0]!]), /status request failed/u);
});

void test("a new search repeats all Swiss requests after known values, misses and individual failures", async () => {
  const seen: string[] = [];
  const signal = new AbortController().signal;
  const client = new SwissLiveClient({ now, locations, status: id => {
    seen.push(id.evse_uid);
    if (seen.length <= 3) return Promise.resolve(id.evse_uid === "0" ? undefined : row(id));
    if (id.evse_uid === "1") throw new Error("offline");
    return Promise.resolve(row(id, "AVAILABLE"));
  } });
  const keys = ids.slice(0, 3);
  assert.deepEqual((await client.readTargeted(keys, signal)).map(o => o.state), ["unknown", "occupied", "occupied"]);
  const second = await client.readTargeted(keys, signal);
  assert.deepEqual(second.map(o => [o.providerEVSEKey, o.state]), [[ids[0], "available"], [ids[2], "available"]]);
  assert.deepEqual(seen, ["0", "1", "2", "0", "1", "2"]);
});

void test("only a timed-out Swiss outlet retries, without losing verified peers or refetching the directory", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let directories = 0;
  const seen: string[] = [];
  const client = new SwissLiveClient({ now, locations: () => { directories++; return locations(); },
    status: async (id, options) => {
      const attempt = options?.signal;
      assert.ok(attempt && !attempt.aborted);
      seen.push(id.evse_uid);
      if (id.evse_uid === "1" || (id.evse_uid === "2" && seen.filter(uid => uid === "2").length === 1)) {
        // Let the parallel request complete before advancing the local clock.
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(9_999);
        assert.equal(attempt.aborted, false);
        t.mock.timers.tick(1);
        attempt.throwIfAborted();
        return assert.fail("Missing timeout signal.");
      }
      return row(id, id.evse_uid === "0" ? "CHARGING" : "AVAILABLE");
    } });
  const values = await client.readTargeted(ids.slice(0, 3), new AbortController().signal);
  assert.deepEqual(values.map(o => [o.providerEVSEKey, o.state]), [[ids[0], "occupied"], [ids[2], "available"]]);
  assert.deepEqual(seen, ["0", "1", "1", "2", "2"]);
  assert.equal(directories, 1);
});

void test("an outer Swiss cancellation stops further chunks and never retries", async () => {
  const caller = new AbortController();
  let calls = 0;
  let cancelled = false;
  const client = new SwissLiveClient({ now, locations, status: async (id, options) => {
    if (++calls === 1) return row(id);
    await new Promise(resolve => setImmediate(resolve));
    caller.abort(new DOMException("Search ended", "TimeoutError"));
    cancelled = options?.signal?.aborted === true;
    options?.signal?.throwIfAborted();
    return assert.fail("Cancellation was not forwarded.");
  } });
  const partial = await client.readTargeted(ids, caller.signal);
  assert.deepEqual(partial.map(o => o.state), ["occupied"]);
  assert.equal(cancelled, true);
  assert.equal(calls, 2);
});

void test("a Swiss rate limit stops the concurrent outlet's timeout retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const client = new SwissLiveClient({ now, locations, status: async (id, options) => {
    calls++;
    if (id.evse_uid === "0") throw new OcpiStatusRateLimitError();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(10_000);
    options?.signal?.throwIfAborted();
    return row(id);
  } });
  const signal = new AbortController().signal;
  await assert.rejects(client.readTargeted(ids, signal), OcpiStatusRateLimitError);
  await assert.rejects(client.readTargeted(ids, signal), OcpiStatusRateLimitError);
  assert.equal(calls, 2);
});

void test("parallel searches on legacy projections share a cold directory but fetch separate statuses", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof locations>>>();
  const signal = new AbortController().signal;
  const cancelled = new AbortController();
  let directories = 0, singles = 0;
  const client = new SwissLiveClient({ now, locations: () => { directories++; return pending.promise; },
    status: id => { singles++; return Promise.resolve(row(id)); } });
  const keys = [ids[0]!];
  const first = client.readTargeted(keys, signal, [null]);
  const second = client.readTargeted(keys, signal, [null]);
  const third = client.readTargeted(keys, cancelled.signal, [null]);
  cancelled.abort();
  await assert.rejects(third, { name: "AbortError" });
  pending.resolve(await locations());
  await Promise.all([first, second]);
  assert.equal(directories, 1);
  assert.equal(singles, 2);
});

void test("throttling preserves received statuses, stops other requests and blocks a new search until cooldown", async () => {
  let t = +now(), calls = 0;
  const signal = new AbortController().signal;
  const client = new SwissLiveClient({ now: () => new Date(t), locations, status: id => {
    if (++calls === 2) throw new OcpiStatusRateLimitError();
    return Promise.resolve(row(id));
  } });
  assert.deepEqual((await client.readTargeted(ids, signal)).map(o => o.state), ["occupied"]);
  await assert.rejects(client.readTargeted(ids, signal), OcpiStatusRateLimitError);
  assert.equal(calls, 2);
  t += 300_000;
  await client.readTargeted(ids.slice(0, 1), signal);
  assert.equal(calls, 3);
});

void test("rate limits on the BFE directory or status stop subsequent requests to either endpoint", async () => {
  for (const phase of ["directory", "status"]) {
    let calls = 0;
    const client = new SwissLiveClient({ now, locations: () => {
      calls++;
      if (phase === "directory") throw new OcpiStatusRateLimitError();
      return locations();
    }, status: () => { calls++; throw new OcpiStatusRateLimitError(); } });
    await assert.rejects(client.read([ids[0]!]), OcpiStatusRateLimitError);
    await assert.rejects(client.read([ids[1]!]), OcpiStatusRateLimitError);
    assert.equal(calls, phase === "directory" ? 1 : 2);
  }
});
