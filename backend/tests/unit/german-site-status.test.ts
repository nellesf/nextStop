import assert from "node:assert/strict";
import test from "node:test";
import { germanLiveProviderIds } from "../../src/domain/live-provider.js";
import { reviewedGermanSites } from "../../src/providers/mobilithek/reviewed-sites.js";
import { GermanSiteStatusClient } from "../../src/providers/mobilithek/site-status.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";

const now = () => new Date("2026-12-18T18:54:00Z");
const signal = new AbortController().signal;
const metadataURL = relayBase + "/v1/sources";
const siteURL = relayBase + "/ocpi/3.0/locations/309434";
const inventoryHash = "a4a4880c9851261e76d9491590ec7e5d26c633ae6d698ed1c9dd8890782f198f";
function sources() {
  return { items: germanLiveProviderIds.map(id => ({
    uid: providers[id].relay, attribution_license: providers[id].license, attribution_contributor: providers[id].contributor,
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: "2026-12-17T23:00:53Z",
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: "2026-12-18T18:54:00Z",
  })) };
}
function outlet(evse_id: string, uid: string, power: number, status: string) {
  return { evse_id, uid, status, presence: "PRESENT", status_last_updated: "2026-12-18T06:25:26Z",
    connectors: [{ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: power * 1000 }] };
}
function augsburg() {
  return { id: "309434", original_id: "800004939", publish: true, source: "datex2_enbw", country: "DEU",
    operator: { name: "ENBW" }, address: "Südtiroler Straße 1", postal_code: "86165", city: "Augsburg",
    coordinates: { latitude: 48.382057, longitude: 10.938308 },
    charging_pool: [
      { evses: [outlet("DE*EBW*E905484*1", "262350506", 300, "CHARGING"), outlet("DE*EBW*E905484*2", "262350507", 300, "AVAILABLE")] },
      { evses: [outlet("DE*EBW*E905485*1", "262350504", 150, "RESERVED"), outlet("DE*EBW*E905485*2", "262350505", 150, "BLOCKED")] },
    ] };
}

function fixture(location: () => unknown, catalogue: () => unknown = sources) {
  const requests: string[] = [];
  const reader = new GermanSiteStatusClient({ now, fetchImplementation: (input, options) => {
    assert.ok(typeof input === "string");
    requests.push(input);
    assert.equal(options?.redirect, "error");
    assert.ok(options.signal);
    const body = input === metadataURL ? catalogue() : location();
    return Promise.resolve(body instanceof Response ? body : Response.json(body));
  } });
  return { reader, requests };
}

void test("one Augsburg location response covers both 300 kW and both 150 kW outlets afresh on every search", async () => {
  const location = augsburg();
  let response: unknown = location;
  const { reader, requests } = fixture(() => response);
  const read = () => reader.read("enbw", location.id, signal, inventoryHash);
  const rows = await read();
  assert.deepEqual(rows.map(row => [row.providerEVSEKey, row.state]), [
    ["DEEBWE9054841", "occupied"], ["DEEBWE9054842", "available"],
    ["DEEBWE9054851", "reserved"], ["DEEBWE9054852", "out_of_service"],
  ]);
  assert.equal(rows[0]?.observedAt, "2026-12-18T06:25:26.000Z");
  assert.equal(rows[0]?.sourceReference.fetchedAt, now().toISOString());
  assert.equal(rows[0]?.sourceReference.sourceUrl, siteURL);
  assert.equal(rows[0]?.sourceReference.relayEVSEUid, "262350506");
  location.charging_pool[0]!.evses[1]!.status = "CHARGING";
  location.charging_pool.reverse();
  assert.equal((await read())[1]?.state, "occupied");
  response = new Response(null, { status: 503 });
  await assert.rejects(read(), { reason: "http" });
  response = location;
  location.charging_pool[0]!.evses[1]!.connectors[0]!.max_electric_power = 300_000;
  await assert.rejects(read(), { reason: "catalogue_changed" });
  assert.deepEqual(requests, [metadataURL, siteURL, siteURL, siteURL, siteURL]);
});

void test("all five German sources use the same targeted location endpoint and verify their publication", async () => {
  const issuers = { enbw: "EBW", ewe_go: "EWE", chargecloud: "ABC", tesla_de: "TSL", ionity_ecomovement: "IOY" };
  for (const id of germanLiveProviderIds) {
    const location = { ...augsburg(), source: providers[id].relay,
      charging_pool: [{ evses: [outlet("DE*" + issuers[id] + "*E12345", "23", 300, "AVAILABLE")] }] };
    const { reader, requests } = fixture(() => location);
    const [row] = await reader.read(id, location.id, signal);
    assert.equal(row?.state, "available");
    assert.equal(row?.sourceReference.providerId, id);
    assert.deepEqual(requests, [metadataURL, siteURL]);
    const delayed = sources();
    delayed.items.find(item => item.uid === location.source)!.realtime_data_updated_at = "2026-12-18T18:48:59Z";
    const stale = fixture(() => location, () => delayed);
    const masked = await stale.reader.read(id, location.id, signal);
    assert.deepEqual(masked.map(point => point.state), ["unknown"]);
  }
});

void test("a five-minute publication remains valid but can expire during a targeted lookup with cached metadata", async () => {
  const catalogue = sources();
  catalogue.items.find(row => row.uid === providers.enbw.relay)!.realtime_data_updated_at = "2026-12-18T18:49:00Z";
  let time = +now(), calls = 0, reads = 0;
  const expiredFeeds: [string, number][] = [];
  const reader = new GermanSiteStatusClient({ now: () => new Date(time),
    reportExpired: (provider, age) => expiredFeeds.push([provider, age]), fetchImplementation: input => {
    if (input === metadataURL) {
      calls++;
      return Promise.resolve(Response.json(catalogue));
    }
    if (++reads === 2) time++;
    return Promise.resolve(Response.json(augsburg()));
  } });
  const read = () => reader.read("enbw", "309434", signal, inventoryHash);
  const current = await read();
  assert.deepEqual(current.map(row => row.state), ["occupied", "available", "reserved", "out_of_service"]);
  const expired = await read();
  assert.equal(calls, 1);
  assert.deepEqual(expiredFeeds, [["enbw", 301]]);
  assert.ok(expired.every(row => row.state === "unknown"));
  assert.deepEqual(expired.map(row => [row.providerEVSEKey, row.observedAt, row.sourceReference.contentHash]),
    current.map(row => [row.providerEVSEKey, row.observedAt, row.sourceReference.contentHash]));
});

void test("complete reviewed groups use the same site response for equipment and status evidence", async () => {
  const site = reviewedGermanSites.find(s => s.providerId === "ewe_go")!;
  const location = { id: site.locationId, original_id: site.nativeSiteId, publish: true, source: providers[site.providerId].relay,
    operator: { name: site.relayOperator }, country: "DEU", city: site.registryCity, postal_code: site.registryPostalCode,
    address: site.relayAddress, coordinates: { latitude: site.latitude, longitude: site.longitude },
    charging_pool: [{ evses: site.sourceIds.map((id, i) => outlet(id, String(i + 1), site.powerKW, "AVAILABLE")) }] };
  const { reader, requests } = fixture(() => location);
  const read = () => reader.read(site.providerId, site.locationId, signal);
  assert.deepEqual((await read()).map(row => row.sourceReference.verifiedSiteInventory), site.sourceIds.map(() => site.id));
  const delayed = fixture(() => location, () => ({
    items: sources().items.map(row => ({ ...row, realtime_data_updated_at: "2026-12-18T09:54:29Z" })),
  }));
  const rows = await delayed.reader.read(site.providerId, site.locationId, signal);
  assert.deepEqual(rows.map(row => row.sourceReference.verifiedSiteInventory), site.sourceIds.map(() => site.id));
  assert.ok(rows.every(row => row.state === "unknown"));
  location.charging_pool[0]!.evses.pop();
  assert.ok((await read()).every(row => !row.sourceReference.verifiedSiteInventory));
  const url = relayBase + "/ocpi/3.0/locations/" + site.locationId;
  assert.deepEqual(requests, [metadataURL, url, url]);
});

void test("conflicting, removed and malformed statuses cannot become free through a prior report", async () => {
  const location = augsburg();
  const { reader } = fixture(() => location);
  const read = () => reader.read("enbw", location.id, signal);
  assert.equal((await read())[1]?.state, "available");
  const points = location.charging_pool[0]!.evses;
  points.push(outlet(points[1]!.evse_id, "567", 300, "CHARGING"));
  points[0]!.status = "REMOVED";
  location.charging_pool[1]!.evses[0]!.status_last_updated = "2099-01-01T00:00:00Z";
  location.charging_pool[1]!.evses[1]!.status = "INVALID";
  const rows = await read();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.state === "unknown"));
  assert.equal(rows[0]?.sourceReference.removed, true);
  assert.equal(rows[1]?.sourceReference.conflictingObservations?.length, 2);
});

void test("site requests reject wrong scope, incomplete identity, invalid health, expired proof and unsafe destination", async () => {
  for (const change of [{ id: "123" }, { source: "datex2_ewe" }, { publish: false }, { country: "AUT" }]) {
    const { reader } = fixture(() => ({ ...augsburg(), ...change }));
    await assert.rejects(reader.read("enbw", "309434", signal), { reason: "invalid_row" });
  }
  for (const change of [{ attribution_license: "different" }, { attribution_contributor: "other" },
    { static_status: "INACTIVE" }, { realtime_error_count: 1 }, { realtime_data_updated_at: "2099-01-01T00:00:00Z" }]) {
    const { reader, requests } = fixture(augsburg, () => ({ items: sources().items.map(row => ({ ...row, ...change })) }));
    await assert.rejects(reader.read("enbw", "309434", signal));
    assert.deepEqual(requests, [metadataURL]);
  }
  const expired = fixture(augsburg, () => ({
    items: sources().items.map(row => ({ ...row, static_data_updated_at: "2026-10-01T00:00:00Z" })),
  }));
  await assert.rejects(expired.reader.read("enbw", "309434", signal, inventoryHash), { reason: "catalogue_expired" });
  const { reader, requests } = fixture(augsburg);
  await assert.rejects(reader.read("enbw", "../evses", signal));
  await assert.rejects(reader.read("ich_tanke_strom", "309434", signal));
  await assert.rejects(reader.read("enbw", "309434", AbortSignal.abort()));
  assert.deepEqual(requests, []);
});

void test("one rate-limited location blocks the entire shared relay until Retry-After without holding the worker", async () => {
  let time = +now(), calls = 0;
  const reader = new GermanSiteStatusClient({ now: () => new Date(time), fetchImplementation: input => {
    calls++;
    if (input === metadataURL) return Promise.resolve(Response.json(sources()));
    return Promise.resolve(calls === 2 ? new Response(null, { status: 429, headers: { "Retry-After": "30" } })
      : Response.json(augsburg()));
  } });
  await assert.rejects(reader.read("enbw", "309434", signal), { reason: "rate_limited" });
  time += 29_999;
  await assert.rejects(reader.read("ewe_go", "392843", signal), { reason: "rate_limited" });
  assert.equal(calls, 2);
  time++;
  assert.equal((await reader.read("enbw", "309434", signal)).length, 4);
  assert.equal(calls, 3);
  time += 30_000;
  await Promise.all([reader.read("enbw", "309434", signal), reader.read("enbw", "309434", signal)]);
  assert.equal(calls, 6, "only the expired source metadata check is shared between concurrent searches");
});

const registerPin = { latitude: 48.38284, longitude: 10.93847 };
const page = (...items: unknown[]) => ({ items, total_count: items.length, next_offset: null });

function teslaOutlet(id: number, powerKW: number, volts: number, status: string) {
  const point = outlet("DE*TSL*E" + String(id), String(id), powerKW, status);
  return { ...point, connectors: [{ ...point.connectors[0]!, max_voltage: volts }] };
}

void test("a stale publication masks only its own occupancy while preserving equipment in both site paths", async () => {
  const catalogue = sources();
  catalogue.items.find(row => row.uid === providers.tesla_de.relay)!.realtime_data_updated_at = "2026-12-18T18:48:59.999Z";
  const station = { ...augsburg(), id: "888", original_id: "888", source: providers.tesla_de.relay,
    operator: { name: "Tesla, Inc." }, charging_pool: [{ evses: [teslaOutlet(1, 415, 1000, "AVAILABLE"),
      teslaOutlet(2, 250, 470, "CHARGING")] }] };
  let response: unknown = page(station, augsburg());
  const { reader } = fixture(() => response, () => catalogue);
  const nearby = await reader.discover(registerPin, signal);
  const inventory = nearby.siteInventories.find(item => item.providerId === "tesla_de")!;
  assert.deepEqual(inventory.points.map(p => [p.evseKey, p.powerKW]), [["DETSLE1", 415], ["DETSLE2", 250]]);
  const rows = await nearby.observations("tesla_de", station.id, inventory.contentHash);
  assert.deepEqual(rows.map(row => [row.providerEVSEKey, row.state, row.sourceReference.tesla800V]),
    [["DETSLE1", "unknown", true], ["DETSLE2", "unknown", undefined]]);
  assert.deepEqual((await nearby.observations("enbw", "309434", inventoryHash)).map(row => row.state),
    ["occupied", "available", "reserved", "out_of_service"]);
  response = station;
  assert.deepEqual(await reader.read("tesla_de", station.id, signal, inventory.contentHash), rows);
});

void test("Tesla DC output evidence follows the selected EVSE through discovery and direct reads", async () => {
  const station = { ...augsburg(), source: "datex2_tesla", operator: { name: "Tesla, Inc." },
    charging_pool: [{ evses: [teslaOutlet(1, 250, 470, "AVAILABLE"), teslaOutlet(2, 415, 1000, "CHARGING"),
      teslaOutlet(3, 500, 1000, "UNKNOWN"), teslaOutlet(4, 500, 800, "AVAILABLE")] }] };
  let response: unknown = page(station);
  const { reader, requests } = fixture(() => response);
  const nearby = await reader.discover(registerPin, signal);
  const hash = nearby.siteInventories[0]!.contentHash;
  const rows = await nearby.observations("tesla_de", station.id, hash);
  assert.deepEqual(rows.map(row => [row.state, row.sourceReference.tesla800V]), [
    ["available", undefined], ["occupied", true], ["unknown", true], ["available", true],
  ]);
  response = station;
  assert.deepEqual(await reader.read("tesla_de", station.id, signal, hash), rows);
  // Only the capability changes. The structural binding and the status remain valid.
  station.charging_pool[0]!.evses[1]!.connectors[0]!.max_voltage = 470;
  const changed = (await reader.read("tesla_de", station.id, signal, hash))[1]!;
  assert.equal(changed.sourceReference.tesla800V, undefined);
  assert.equal(changed.state, "occupied");
  assert.notEqual(changed.sourceReference.contentHash, rows[1]!.sourceReference.contentHash);
  assert.equal(requests.length, 4, "one metadata request, one neighbourhood, two targeted calls");
});

void test("incomplete or conflicting Tesla capability evidence cannot suppress valid occupancy", async () => {
  const point = teslaOutlet(1, 500, 1000, "AVAILABLE");
  const cable = point.connectors[0]!;
  const variants = [null, [], [null], [cable, cable], [cable, { ...cable, max_voltage: 470 }],
    ...[{ max_voltage: undefined }, { max_voltage: "1000" }, { max_voltage: 799 }, { max_voltage: 800.5 },
      { max_voltage: 1001 }, { max_electric_power: "500000" }, { max_electric_power: 250_000 },
      { max_electric_power: 500_001 }, { max_electric_power: 415_000.1 }, { power_type: "AC_3_PHASE" },
      { format: "SOCKET" }, { standard: "CHADEMO" }].map(change => [{ ...cable, ...change }])];
  const invalid = variants.map((connectors, index) => ({ ...teslaOutlet(index + 10, 500, 1000, "AVAILABLE"), connectors }));
  const evses = [...invalid, point, { ...point, uid: "other", evse_id: "DETSLE1" },
    teslaOutlet(2, 500, 1000, "PLANNED"), teslaOutlet(3, 500, 1000, "REMOVED"),
    { ...teslaOutlet(4, 500, 1000, "AVAILABLE"), presence: "ABSENT" }, teslaOutlet(5, 500, 1000, "invalid")];
  const location = { ...augsburg(), source: "datex2_tesla", charging_pool: [{ evses }] };
  const rows = await fixture(() => location).reader.read("tesla_de", location.id, signal);
  assert.equal(rows.length, invalid.length + 5);
  assert.equal(rows.filter(row => row.state === "available").length, invalid.length);
  assert.ok(rows.every(row => row.sourceReference.tesla800V === undefined));

  const current = { ...location, charging_pool: [{ evses: [point] }] };
  const expired = fixture(() => current, () => ({
    items: sources().items.map(row => ({ ...row, static_data_updated_at: "2026-10-01T00:00:00Z" })),
  }));
  const other = fixture(() => ({ ...current, source: "datex2_ecomovement" }));
  for (const [row] of [await expired.reader.read("tesla_de", location.id, signal),
    await other.reader.read("ionity_ecomovement", location.id, signal)]) {
    assert.equal(row?.state, "available");
    assert.equal(row.sourceReference.tesla800V, undefined);
  }
});

void test("one bounded search covers the five publications and reuses only this response for its selected EVSEs", async () => {
  const site = augsburg();
  const { reader, requests } = fixture(() => page(site));
  const found = await reader.discover(registerPin, signal);
  assert.equal(found.fetchedAt, now().toISOString());
  assert.equal(found.sourceRevisions.enbw, "2026-12-17T23:00:53.000Z");
  assert.equal(found.siteInventories[0]?.geographicUnique, false);
  assert.equal(found.siteInventories[0]?.contentHash, inventoryHash);
  const rows = await found.observations("enbw", site.id, inventoryHash);
  assert.deepEqual(rows.map(row => row.state), ["occupied", "available", "reserved", "out_of_service"]);
  assert.ok(rows.every(row => row.sourceReference.sourceUrl === siteURL));
  await assert.rejects(found.observations("enbw", site.id, "e".repeat(64)), { reason: "catalogue_changed" });
  await assert.rejects(found.observations("chargecloud", site.id), { reason: "invalid_row" });
  await assert.rejects(found.observations("enbw", "309435"), { reason: "invalid_row" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0], metadataURL);
  const url = new URL(requests[1]!);
  assert.equal(url.origin + url.pathname, relayBase + "/ocpi/3.0/locations");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    source_uids: germanLiveProviderIds.map(id => providers[id].relay).join(","), country: "DEU",
    lat: String(registerPin.latitude), lon: String(registerPin.longitude), radius: "400", limit: "100",
  });
  site.charging_pool[0]!.evses[1]!.status = "CHARGING";
  const updated = await reader.discover(registerPin, signal);
  assert.equal((await updated.observations("enbw", site.id, inventoryHash))[1]?.state, "occupied");
  assert.equal(requests.length, 3, "new search reads current statuses, retaining only source metadata");
});

void test("outer competitors remain visible without granting a match outside 200 m", async () => {
  const competitor = { ...augsburg(), id: "999999", original_id: "999999", address: "Other road 1",
    coordinates: { ...registerPin, latitude: 48.3805 },
    charging_pool: [{ evses: [outlet("DE*EBW*E123456", "111", 300, "AVAILABLE")] }] };
  const malformed = { ...competitor, id: "999998", original_id: "999998", address: "Third road 1",
    charging_pool: [{ evses: [outlet("DE*EBW*E123457", "222", 300.5, "AVAILABLE")] }] };
  const { reader } = fixture(() => page(augsburg(), competitor, malformed));
  const found = await reader.discover(registerPin, signal);
  assert.deepEqual(found.siteInventories.map(s => s.locationId), ["309434", "999999"]);
  assert.deepEqual(found.geographicClaims.map(c => [c.providerId, c.locationId]), [["enbw", "999998"]]);
  for (const id of ["999999", "999998"]) {
    await assert.rejects(found.observations("enbw", id), { reason: "invalid_row" });
  }
});

void test("a conflicting EVSE in incomplete equipment disqualifies the key and both inventory proofs", async () => {
  const site = augsburg();
  const malformed = { ...site, id: "222", original_id: "222", address: "Other road 2",
    charging_pool: [{ evses: [outlet("DE*EBW*E905484*2", "111", 300.5, "AVAILABLE")] }] };
  const { reader } = fixture(() => page(site, malformed));
  const result = await reader.discover(registerPin, signal);
  assert.equal(result.siteInventories.length, 0);
  assert.equal(result.geographicClaims.length, 2);
  await assert.rejects(result.observations("enbw", site.id, inventoryHash), { reason: "catalogue_changed" });
  const exact = await result.observations("enbw", site.id);
  assert.deepEqual(exact.map(row => row.providerEVSEKey), ["DEEBWE9054841", "DEEBWE9054851", "DEEBWE9054852"]);
  assert.deepEqual(await result.observations("enbw", malformed.id), []);
});

void test("a truncated, repeated or out-of-scope location page never becomes a neighbourhood", async () => {
  const site = augsburg();
  for (const invalid of [{ ...page(site), total_count: 2 }, { ...page(site), next_offset: 1 },
    page(site, site), page({ ...site, coordinates: { latitude: 52, longitude: 13 } }),
    page({ ...site, publish: false }), page({ ...site, source: "other" }), page({ ...site, country: "AUT" }),
    page(...Array.from({ length: 101 }, (_, i) => ({ ...site, id: String(i + 1) }))),
    new Response(null, { headers: { "content-length": "3000000", "content-type": "application/json" } })]) {
    const { reader, requests } = fixture(() => invalid);
    await assert.rejects(reader.discover(registerPin, signal));
    assert.equal(requests.length, 2, "there is no unbounded fallback or follow-up page");
  }
  const { reader, requests } = fixture(() => page());
  await assert.rejects(reader.discover({ latitude: NaN, longitude: 10 }, signal));
  await assert.rejects(reader.discover({ latitude: 0, longitude: 0 }, signal));
  await assert.rejects(reader.discover(registerPin, AbortSignal.abort()));
  assert.deepEqual(requests, []);
});

void test("nearby searches share cooldown, require healthy static sources and isolate status failures", async () => {
  const limited = fixture(() => new Response(null, { status: 429 }));
  await assert.rejects(limited.reader.discover(registerPin, signal), { reason: "rate_limited" });
  await assert.rejects(limited.reader.read("enbw", "309434", signal), { reason: "rate_limited" });
  assert.equal(limited.requests.length, 2);
  for (const change of [{ static_status: "INACTIVE" }, { attribution_license: "other" },
    { static_data_updated_at: "2026-12-01T10:00:00Z" }]) {
    const invalid = sources();
    Object.assign(invalid.items[0]!, change);
    const { reader, requests } = fixture(() => page(augsburg()), () => invalid);
    await assert.rejects(reader.discover(registerPin, signal));
    assert.deepEqual(requests, [metadataURL]);
  }
  const meta = sources();
  meta.items.find(row => row.uid === providers.enbw.relay)!.realtime_error_count = 1;
  const { reader } = fixture(() => page(augsburg()), () => meta);
  const result = await reader.discover(registerPin, signal);
  assert.equal(result.siteInventories.length, 1);
  await assert.rejects(result.observations("enbw", "309434"), { reason: "source_unhealthy" });
});

void test("a stalled body releases the slot before retry and a queued operator gets its own full timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const order: string[] = [];
  const reader = new GermanSiteStatusClient({ now, fetchImplementation: async (url, options) => {
    if (url === metadataURL) return Response.json(sources());
    const attempt = options?.signal;
    assert.ok(attempt);
    assert.ok(typeof url === "string");
    const id = url.split("/").at(-1)!;
    order.push(id);
    if (order.length === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          attempt.addEventListener("abort", () => controller.error(attempt.reason), { once: true });
        },
      }), { headers: { "content-type": "application/json" } });
    }
    await new Promise<void>(resolve => setTimeout(resolve, 9_000));
    attempt.throwIfAborted();
    return Response.json(id === "309434" ? augsburg() : {
      ...augsburg(), id, source: providers.ionity_ecomovement.relay,
      charging_pool: [{ evses: [outlet("DE*FAS*E123456", "1", 300, "AVAILABLE")] }],
    });
  } });
  const both = Promise.all([reader.read("enbw", "309434", signal), reader.read("ionity_ecomovement", "326863", signal)]);
  await flush();
  t.mock.timers.tick(9_999);
  await flush();
  assert.deepEqual(order, ["309434"]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(order, ["309434", "326863"]);
  t.mock.timers.tick(9_000);
  await flush();
  assert.deepEqual(order, ["309434", "326863", "309434"]);
  t.mock.timers.tick(9_000);
  const [enbw, fastned] = await both;
  assert.equal(enbw.length, 4);
  assert.equal(fastned[0]?.state, "available");
});

void test("a second timeout finishes the lookup and caller cancellation never causes a retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  let attempts = 0;
  const reader = new GermanSiteStatusClient({ now, fetchImplementation: (url, options) => {
    if (url === metadataURL) return Promise.resolve(Response.json(sources()));
    attempts++;
    const active = options?.signal;
    assert.ok(active);
    return new Promise<Response>((_, reject) => {
      active.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  } });
  const failed = assert.rejects(reader.discover(registerPin, signal), { name: "TimeoutError" });
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(attempts, 2);
  t.mock.timers.tick(10_000);
  await failed;
  assert.equal(attempts, 2);
  const caller = new AbortController();
  const stopped = assert.rejects(reader.read("enbw", "309434", caller.signal), { name: "AbortError" });
  await flush();
  caller.abort();
  await stopped;
  assert.equal(attempts, 3);
});
