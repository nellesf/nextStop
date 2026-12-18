import assert from "node:assert/strict";
import test from "node:test";
import { relayFailure, type GermanSiteInventoryDiagnostic } from "../../src/providers/mobilithek/relay-diagnostics.js";
import { observeRelayRetries, withRelayBackoff } from "../../src/providers/mobilithek/relay-pages.js";
import { GermanSiteCatalogue, readGermanSiteInventories } from "../../src/providers/mobilithek/site-inventories.js";
import { readJSON } from "../../src/providers/mobilithek/read-json.js";

const staticTime = "2026-12-17T01:00:00.000Z";
const now = () => new Date("2026-12-17T02:00:00.000Z");
const source = { uid: "datex2_enbw", attribution_license: "cc-by/4.0", attribution_contributor: "EnBW AG",
  static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime };
const location = {
  id: "909090", original_id: "private-original", source: source.uid, country: "DEU", publish: true,
  operator: { name: "ENBW" }, postal_code: "10000", city: "Private City", address: "Private Address 1",
  coordinates: { latitude: 48.11111, longitude: 10.12345 },
  charging_pool: [{ evses: [{ evse_id: "DE*EBW*E99999", status: "AVAILABLE", presence: "PRESENT",
    connectors: [{ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: 300000 }] }] }],
};
const page = { total_count: 1, items: [location] };
const signal = new AbortController().signal;
const limited = () => new Response("private response", { status: 429, headers: { "retry-after": "12" } });

async function observe(fetcher: typeof fetch) {
  const events: GermanSiteInventoryDiagnostic[] = [];
  const result = await readGermanSiteInventories("enbw", staticTime, fetcher, now, signal, undefined, e => events.push(e));
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /private|http[s]?:|token|909090|enbw|datex|48\.11111|DE\*EBW/iu);
  return { event: events[0]!, result };
}

void test("one success report includes only counts and scheduled backoff, even after a resolved 429", async () => {
  const waits: number[] = [];
  const replies = [limited(), Response.json(page), Response.json({ items: [source] })];
  const { event, result } = await observe(withRelayBackoff(() => Promise.resolve(replies.shift()!),
    ms => { waits.push(ms); return Promise.resolve(); }));
  assert.deepEqual(waits, [12_000]);
  assert.equal(result?.siteInventories.length, 1);
  assert.deepEqual(event, { stage: "reconciliation", outcome: "success", reason: "ok", inventoryCount: 1,
    page: 1, offset: 0, total: 1, rows: 1, bytes: Buffer.byteLength(JSON.stringify(page)), retries: 1, retryWaitMs: 12_000 });
});

void test("an exhausted 429 retains the actual page and aggregate delay without double wrapping", async () => {
  const progress = { page: 3, offset: 2_000, rows: 2_001, total: 2_001, bytes: 42, retries: 1, retryWaitMs: 10_000,
    secret: "private token" };
  const waits: number[] = [], events: GermanSiteInventoryDiagnostic[] = [];
  let calls = 0;
  const fetcher = observeRelayRetries(withRelayBackoff(() => {
    calls++;
    return Promise.resolve(limited());
  }, ms => { waits.push(ms); return Promise.resolve(); }), ms => { progress.retries++; progress.retryWaitMs += ms; });
  const existing = new GermanSiteCatalogue("enbw", staticTime);
  const result = await readGermanSiteInventories("enbw", staticTime, fetcher, now, signal, existing, e => events.push(e), progress);
  assert.equal(result, undefined);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [12_000, 20_000]);
  assert.deepEqual(events, [{ stage: "source", outcome: "failure", reason: "rate_limited", httpStatus: 429,
    inventoryCount: 0, page: 3, offset: 2_000, rows: 2_001, total: 2_001, bytes: 42, retries: 3, retryWaitMs: 42_000 }]);
});

void test("a supplied catalogue emits a success or expiry without fetching locations or letting a reporter break publication", async () => {
  const existing = new GermanSiteCatalogue("enbw", staticTime);
  existing.add(location, now().toISOString());
  let calls = 0;
  const events: GermanSiteInventoryDiagnostic[] = [];
  const run = (time: string) => readGermanSiteInventories("enbw", time, () => {
    calls++;
    return Promise.resolve(Response.json({ items: [source] }));
  }, now, signal, existing, event => { events.push(event); throw new Error("private diagnostic error"); });
  assert.equal((await run(staticTime))?.siteInventories.length, 1);
  assert.equal(await run("2026-12-15T01:00:00.000Z"), undefined);
  assert.equal(calls, 1);
  assert.deepEqual(events.map(e => [e.stage, e.reason, e.inventoryCount]), [["reconciliation", "ok", 1], ["freshness", "catalogue_expired", 0]]);
});

void test("pagination diagnostics identify the failed offset and discard all partial inventory", async () => {
  const items = Array.from({ length: 250 }, (_, i) => ({ ...location, id: String(i + 1), publish: false }));
  const responses = [
    Response.json({ total_count: 251, next_offset: 250, items }),
    Response.json({ total_count: 252, items: [{ ...location, id: "251" }, { ...location, id: "252" }] }),
  ];
  const { result, event } = await observe(() => Promise.resolve(responses.shift()!));
  assert.equal(result, undefined);
  assert.deepEqual([event.stage, event.reason, event.page, event.offset, event.total, event.rows],
    ["locations", "inventory_drift", 2, 250, 252, 250]);
});

void test("source changes, malformed rows, budget limits, network and timeout have bounded non-sensitive reasons", async () => {
  for (const [reason, value] of [
    ["pagination", { ...page, total_count: 2 }], ["page_limit", { ...page, total_count: 10_001 }],
    ["duplicate_row", { total_count: 2, items: [location, location] }], ["invalid_row", { ...page, items: [{ ...location, source: "private" }] }],
  ] as const) {
    assert.equal((await observe(() => Promise.resolve(Response.json(value)))).event.reason, reason);
  }
  for (const [reason, metadata] of [["invalid_source", {}], ["source_unhealthy", { ...source, static_error_count: 1 }],
    ["catalogue_changed", { ...source, static_data_updated_at: now().toISOString() }]] as const) {
    const replies = [Response.json(page), Response.json({ items: [metadata] })];
    assert.equal((await observe(() => Promise.resolve(replies.shift()!))).event.reason, reason);
  }
  assert.equal((await observe(() => Promise.reject(new Error("private token")))).event.reason, "network");
  assert.equal((await observe(() => Promise.reject(new DOMException("private", "TimeoutError")))).event.reason, "timeout");
  assert.equal((await observe(() => Promise.resolve(new Response("private", { status: 503 })))).event.reason, "http");
  assert.equal((await observe(() => Promise.resolve(new Response("private", { headers: { "content-type": "application/json" } })))).event.reason, "invalid_json");
  for (const [reason, limit, remainingBytes] of [["page_bytes", 1, 200], ["total_bytes", 200, 1]] as const) {
    await assert.rejects(readJSON("https://private.test", () => Promise.resolve(Response.json(page)), signal, limit,
      undefined, { remainingBytes }), error => relayFailure(error).reason === reason);
  }
  assert.deepEqual(relayFailure({ message: "private", httpStatus: 429, reason: "rate_limited" }), { reason: "unexpected" });
});
