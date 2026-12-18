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
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: "2026-12-18T09:54:29Z",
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
  }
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
