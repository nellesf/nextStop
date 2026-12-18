import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  downloadOcpiStatus,
  downloadOcpiStatusChanges,
  normalizeOcpiStatus,
  ocpiStatusKey,
  OcpiStatusOverflowError,
  OcpiStatusRateLimitError,
  readOcpiStatusKey,
  readOcpiStatusRecord,
  type OcpiStatusOptions,
} from "../../src/providers/ich-tanke-strom/ocpi-status.js";

const endpoint = "https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/status";
const key = { country_code: "FR", party_id: "A1B", location_id: "Loc_1*B", evse_uid: "abc-123" };
const change = { status: "AVAILABLE", last_updated: "2026-12-18T07:57:11.034Z" };
const row = { ...key, ...change };
const from = "2026-12-18T08:18:00Z";
const timestamp = "2026-12-18T08:19:00.125Z";
const fetchedAt = "2026-12-18T08:19:01.000Z";
const now = () => new Date(fetchedAt);
const wrapper = (data: unknown) => ({ status_code: 1000, timestamp, data });

function requestURL(input: Parameters<typeof fetch>[0]): string {
  assert.equal(typeof input, "string");
  return input as string;
}

function reply(url: string, value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const response = new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
  return Object.defineProperty(response, "url", { value: url });
}

function options(value: unknown, status = 200, headers: Record<string, string> = {}): OcpiStatusOptions {
  return { now, fetchImplementation: url => Promise.resolve(reply(requestURL(url), value, status, headers)) };
}

void test("single BFE status is bound to the exact CPO/location/UID path and public EVSE identity", async () => {
  const url = endpoint + "/FR/A1B/Loc_1*B/evses/abc-123";
  const record = await downloadOcpiStatus(key, {
    now,
    fetchImplementation(input, init) {
      assert.equal(input, url);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      assert.ok(init?.signal);
      assert.deepEqual([...new Headers(init.headers).entries()], [["accept", "application/json"]]);
      return Promise.resolve(reply(url, wrapper(change)));
    },
  });
  assert.ok(record);
  assert.deepEqual(readOcpiStatusKey(record), key);
  assert.equal(record.lastUpdated, change.last_updated);
  assert.equal(record.observedAt, timestamp);
  assert.equal(record.fetchedAt, fetchedAt);
  const normalized = normalizeOcpiStatus(record, "CH*ABC*E*Station*1");
  assert.equal(normalized.providerEVSEKey, "CHABCESTATION1");
  assert.equal(normalized.nativeIdentity, "CH*ABC*E*Station*1");
  assert.equal(normalized.state, "available");
  assert.equal(normalized.observedAt, timestamp);
  assert.deepEqual(normalized.sourceReference, {
    providerId: "ich_tanke_strom", qualityTier: "authority", sourceUrl: url,
    sourceRecordId: normalized.nativeIdentity, providerUpdatedAt: change.last_updated, observedAt: timestamp, fetchedAt, contentHash: record.contentHash,
  });
  assert.match(record.contentHash, /^[a-f0-9]{64}$/u);
  assert.throws(() => normalizeOcpiStatus(record, "***"), /identity/u);
  for (const field of Object.keys(key)) {
    await assert.rejects(downloadOcpiStatus(key, options(wrapper({ ...change, [field]: "different" }))), /Mismatched/u);
  }
});

void test("only a documented missing single status is absent; an error never becomes an empty delta", async () => {
  const absent = { status_code: 2003, timestamp, data: null };
  assert.equal(await downloadOcpiStatus(key, options(absent, 404)), undefined);
  await assert.rejects(downloadOcpiStatusChanges(from, options(absent, 404)));
  await assert.rejects(downloadOcpiStatus(key, options(absent, 200)));
  await assert.rejects(downloadOcpiStatus(key, options(wrapper(change), 404)));
  await assert.rejects(downloadOcpiStatus(key, options({ ...absent, data: change }, 404)));
});

void test("invalid identity, cursor and cancellation stop before I/O, including path traversal", async () => {
  let calls = 0;
  const noFetch = { now, fetchImplementation: () => { calls++; return Promise.reject(new Error("network")); } };
  for (const invalid of [".", "..", "a/b", "a%2fb", "a?b", "a b", "a#b", "", "a".repeat(65)]) {
    await assert.rejects(downloadOcpiStatus({ ...key, location_id: invalid }, noFetch), /identity/u);
    assert.throws(() => ocpiStatusKey({ ...key, evse_uid: invalid }), /identity/u);
  }
  for (const invalid of [null, [], {}, { ...key, country_code: "fr" }, { ...key, party_id: "1" },
    { ...key, evse_uid: 123 }, { ...key, location_id: ["1"] }]) {
    assert.throws(() => ocpiStatusKey(invalid), /identity/u);
  }
  for (const invalid of ["2026-02-29T00:00:00Z", "2026-12-18T08:19:02Z", "2026-01-01", "bad"]) {
    await assert.rejects(downloadOcpiStatusChanges(invalid, noFetch));
  }
  await assert.rejects(downloadOcpiStatusChanges(from, { ...noFetch, signal: AbortSignal.abort() }));
  assert.equal(calls, 0);
});

void test("all four exact keys participate in the join and opaque UID case is preserved", async () => {
  const rows = [row, { ...row, country_code: "CH" }, { ...row, party_id: "B1A" },
    { ...row, location_id: "loc_1*B" }, { ...row, evse_uid: "ABC-123" }];
  const payload = JSON.stringify(wrapper(rows));
  let calls = 0;
  const delta = await downloadOcpiStatusChanges(from, {
    now,
    fetchImplementation(input) {
      calls++;
      const url = new URL(requestURL(input));
      assert.equal(url.origin + url.pathname, endpoint);
      assert.deepEqual([...url.searchParams], [["date_from", "2026-12-18T08:18:00.000Z"], ["limit", "5000"]]);
      return Promise.resolve(reply(url.href, payload));
    },
  });
  assert.equal(calls, 1);
  assert.equal(delta.sha256, createHash("sha256").update(payload).digest("hex"));
  assert.equal(delta.observedAt, timestamp);
  assert.equal(delta.fetchedAt, fetchedAt);
  assert.equal(new Set(delta.records.map(ocpiStatusKey)).size, rows.length);
  assert.equal(new Set(delta.records.map(r => r.contentHash)).size, rows.length);
  assert.equal(delta.records[0]?.lastUpdated, change.last_updated, "receipt filter can include older CPO changes");
  assert.deepEqual((await downloadOcpiStatusChanges(from, options(wrapper([])))).records, []);
});

void test("the Locations baseline and status API share OCPI mapping; REMOVED never means available", () => {
  const statuses = {
    AVAILABLE: "available", CHARGING: "occupied", RESERVED: "reserved",
    BLOCKED: "out_of_service", INOPERATIVE: "out_of_service", OUTOFORDER: "out_of_service",
    PLANNED: "out_of_service", REMOVED: "unknown", UNKNOWN: "unknown",
  };
  for (const [status, expected] of Object.entries(statuses)) {
    const record = readOcpiStatusRecord({ ...row, status }, timestamp, fetchedAt);
    const value = normalizeOcpiStatus(record, "CH*ABC*E001");
    assert.equal(value.state, expected);
    assert.equal(value.sourceReference.removed === true, status === "REMOVED");
  }
  for (const status of [null, undefined, "Available", "NEW_STATUS", ["AVAILABLE"]]) {
    assert.throws(() => readOcpiStatusRecord({ ...row, status }, timestamp, fetchedAt));
  }
});

void test("a truncated or conflicting feed never yields a usable delta or a follow-up request", async () => {
  const full = Array.from({ length: 5_000 }, (_, i) => ({ ...row, evse_uid: String(i) }));
  await assert.rejects(downloadOcpiStatusChanges(from, options(wrapper(full))), OcpiStatusOverflowError);
  const headers: Record<string, string>[] = [
    { link: '<https://untrusted.invalid/>; rel="next"' }, { "x-total-count": "5" }, { "x-limit": "1" },
  ];
  for (const fields of headers) {
    await assert.rejects(downloadOcpiStatusChanges(from, options(wrapper([row]), 200, fields)), OcpiStatusOverflowError);
  }
  for (const duplicate of [row, { ...row, status: "CHARGING" }]) {
    await assert.rejects(downloadOcpiStatusChanges(from, options(wrapper([row, duplicate]))), /Duplicate/u);
  }
  for (const data of [[row, null], [row, change], [row, { ...row, evse_uid: "other", status: false }], row]) {
    await assert.rejects(downloadOcpiStatusChanges(from, options(wrapper(data))));
  }
});

void test("BFE response freshness is capped at five minutes independently of CPO change time", async () => {
  const single = (time: unknown) => downloadOcpiStatus(key, options({ ...wrapper(change), timestamp: time }));
  assert.ok(await single("2026-12-18T08:14:01Z"));
  assert.equal((await single("2026-12-18T08:19:03.000Z"))?.observedAt, fetchedAt);
  const ahead = await downloadOcpiStatusChanges(from, options({ ...wrapper([row]), timestamp: "2026-12-18T08:19:01.100Z" }));
  assert.equal(ahead.observedAt, fetchedAt);
  assert.equal(ahead.records[0]?.observedAt, fetchedAt);
  for (const time of ["2026-12-18T08:14:00.999Z", "2026-12-18T08:19:03.001Z", "2026-02-30T00:00:00Z", undefined]) {
    await assert.rejects(single(time));
  }
  await assert.rejects(downloadOcpiStatusChanges(from, options({ ...wrapper([]), timestamp: "2026-12-18T08:17:59Z" })));
  for (const last_updated of ["2026-12-18T08:19:00.126Z", "2026-12-18T08:18:00", "2026-11-31T12:11:12Z", null]) {
    await assert.rejects(downloadOcpiStatus(key, options(wrapper({ ...change, last_updated }))));
  }
});

void test("HTTP failures, redirects, oversized and invalid bodies do not trigger immediate retries", async () => {
  for (const status of [403, 429]) {
    let calls = 0;
    await assert.rejects(downloadOcpiStatusChanges(from, {
      now,
      fetchImplementation(url) {
        calls++;
        return Promise.resolve(reply(requestURL(url), "blocked", status, { "content-type": "text/html" }));
      },
    }), OcpiStatusRateLimitError);
    assert.equal(calls, 1);
  }
  for (const bad of [options(wrapper([row]), 500), options(wrapper([row]), 200, { "content-type": "text/plain" }),
    options("bad JSON"), options({ ...wrapper([row]), status_code: "1000" }),
    { ...options(wrapper([row])), maximumBytes: 16 },
    { now, fetchImplementation: () => Promise.resolve(reply("https://other.invalid/", wrapper([row]))) }]) {
    await assert.rejects(downloadOcpiStatusChanges(from, bad));
  }
});
