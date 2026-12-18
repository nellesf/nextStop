import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CloudLiveRefresh } from "../../src/jobs/cloud-live-refresh.js";
import { sharedGermanDownloader } from "../../src/providers/mobilithek/live-provider.js";
import { readJSON } from "../../src/providers/mobilithek/read-json.js";
import { observeRelayRetries, withRelayBackoff } from "../../src/providers/mobilithek/relay-pages.js";
import { TransferSlot } from "../../src/providers/mobilithek/transfer-slot.js";

const signal = new AbortController().signal;
const testURL = "https://example.test/locations";

void test("a short delta finishes between national pages, with one body in flight and two leased tasks", async () => {
  const first = Promise.withResolvers<void>(), finishFirst = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>(), finishLast = Promise.withResolvers<void>();
  const events: string[] = [];
  const now = new Date("2026-12-18T10:00:00Z");
  const before = (seconds: number) => new Date(+now - seconds * 1000).toISOString();
  const source = { realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: before(10),
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: before(200) };
  const fetchImplementation: typeof fetch = input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/sources")) {
      events.push("metadata");
      return Promise.resolve(Response.json({ items: [
        { ...source, uid: "datex2_ecomovement", attribution_license: "cc-by/4.0", attribution_contributor: "Eco-Movement" },
        { ...source, uid: "datex2_tesla", attribution_license: "cc-zero" },
      ] }));
    }
    if (url.pathname.endsWith("/evses")) {
      events.push("delta");
      assert.equal(url.searchParams.get("source_uid"), "datex2_tesla");
      assert.ok(url.searchParams.has("last_updated_since"));
      return Promise.resolve(Response.json({ total_count: 1, items: [{ uid: "1", evse_id: "DE*TSL*E1",
        presence: "PRESENT", status: "AVAILABLE", status_last_updated: before(20) }] }));
    }
    const offset = Number(url.searchParams.get("offset"));
    events.push("page " + offset);
    const items = Array.from({ length: offset < 2000 ? 1000 : 1 }, (_, index) => ({
      id: String(offset + index), country: "DEU", publish: false, source: "datex2_ecomovement",
    }));
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        if (offset === 0) { first.resolve(); await finishFirst.promise; }
        if (offset === 2000) { last.resolve(); await finishLast.promise; }
        controller.enqueue(Buffer.from(JSON.stringify({ items, total_count: 2001, next_offset: offset < 2000 ? offset + 1000 : null })));
        controller.close();
      },
    }), { headers: { "content-type": "application/json" } }));
  };
  const leased = new Set<string>();
  const download = sharedGermanDownloader();
  const worker = new CloudLiveRefresh({
    acquire: providerId => {
      if (leased.has(providerId)) return Promise.resolve({ pending: true });
      leased.add(providerId);
      return Promise.resolve({ pending: true, lease: { providerId, owner: "worker" } });
    },
    finish: lease => { leased.delete(lease.providerId); return Promise.resolve(); },
  }, async ({ providerId }) => {
    assert.ok(providerId === "ionity_ecomovement" || providerId === "tesla_de");
    const feed = await download(providerId, { now: () => now, fetchImplementation, ...(providerId === "tesla_de"
      ? { cursor: { fullFetchedAt: before(100), lastFetchedAt: before(60) } } : {}) });
    if (providerId === "tesla_de") assert.equal(feed.observations[0]?.state, "available");
    else assert.equal(feed.kind, "snapshot");
  }, 2);
  const bulk = worker.run("ionity_ecomovement");
  await first.promise;
  assert.equal(await worker.run("ionity_ecomovement"), "retry");
  const short = worker.run("tesla_de");
  await setImmediate();
  assert.equal(await worker.run("enbw"), "retry");
  assert.equal(leased.size, 2);
  assert.deepEqual(events, ["metadata", "page 0"]);
  finishFirst.resolve();
  await last.promise;
  assert.equal(await short, "completed");
  assert.deepEqual([...leased], ["ionity_ecomovement"]);
  assert.deepEqual(events, ["metadata", "page 0", "metadata", "page 1000", "delta", "page 2000"]);
  finishLast.resolve();
  assert.equal(await bulk, "completed");
  assert.equal(leased.size, 0);
});

void test("abort removes a queued reader and error body cancellation finishes before the next request", async () => {
  const slot = new TransferSlot();
  const release = Promise.withResolvers<void>(), cancelling = Promise.withResolvers<void>();
  let requests = 0;
  const send = withRelayBackoff(() => {
    requests++;
    return Promise.resolve(requests > 1 ? Response.json({}) : new Response(new ReadableStream({
      cancel() { cancelling.resolve(); return release.promise; },
    }), { status: 500 }));
  }, undefined, 0, slot);
  const failure = assert.rejects(readJSON(testURL, send, signal, 200), { httpStatus: 500 });
  await cancelling.promise;
  const abort = new AbortController();
  const queued = readJSON(testURL, send, abort.signal, 200);
  const next = readJSON(testURL, send, signal, 200);
  abort.abort();
  await assert.rejects(queued, { name: "AbortError" });
  assert.equal(requests, 1);
  release.resolve();
  await failure;
  assert.deepEqual(await next, {});
  assert.equal(requests, 2);
});

void test("terminal 429, interrupted retry and 503 Retry-After block other providers on the same host", async () => {
  for (const [status, seconds, interrupted] of [[429, 42, false], [429, 0, true], [503, 25, false]] as const) {
    let time = 0;
    const slot = new TransferSlot(() => time, ms => { time += ms; return Promise.resolve(); });
    const wait = () => Promise.reject(new DOMException("Deadline reached", "TimeoutError"));
    const limited = withRelayBackoff(() => Promise.resolve(new Response(null,
      { status, headers: { "retry-after": String(seconds) } })), wait, interrupted ? 2 : 0, slot);
    const calls: number[] = [];
    const other = withRelayBackoff(() => { calls.push(time); return Promise.resolve(Response.json({})); }, undefined, 2, slot);
    const first = readJSON(testURL, observeRelayRetries(limited, () => {}), signal, 200);
    const second = readJSON(testURL, other, signal, 200);
    await assert.rejects(first, interrupted ? { name: "TimeoutError" } : { httpStatus: status });
    await second;
    assert.deepEqual(calls, [(seconds || 10) * 1000]);
  }
});

void test("an extended relay cooldown suppresses requests, while a different host remains available", async () => {
  const slot = new TransferSlot();
  let calls = 0;
  const limited = withRelayBackoff(() => {
    calls++;
    return Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "3600" } }));
  }, undefined, 2, slot);
  await assert.rejects(readJSON(testURL, limited, signal, 200), { httpStatus: 429 });
  await assert.rejects(readJSON(testURL, limited, signal, 200), { httpStatus: 429 });
  assert.equal(calls, 1);
  const independent = withRelayBackoff(() => Promise.resolve(Response.json({})), undefined, 0, new TransferSlot());
  assert.deepEqual(await readJSON(testURL, independent, signal, 200), {});
});
