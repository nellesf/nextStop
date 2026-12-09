import assert from "node:assert/strict";
import test from "node:test";
import type { NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";
import { reviewedGermanSites, verifyReportedSiteInventories, type ReviewedGermanSite } from "../../src/providers/mobilithek/reviewed-sites.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";

const now = () => new Date("2026-12-07T12:00:00.000Z");
const reported = "2026-12-07T11:59:37.000Z";
const ewe = reviewedGermanSites.find(site => site.providerId === "ewe_go")!;

function pointObservation(site = ewe, id = site.nativeEvseIds[0]!): NormalizedAvailabilityObservation {
  return { providerEVSEKey: id.replaceAll("*", ""), nativeIdentity: id, observedAt: reported, state: "occupied",
    sourceReference: { providerId: site.providerId, sourceRecordId: id, qualityTier: "operator", observedAt: reported,
      fetchedAt: now().toISOString(), contentHash: "ee".repeat(32) } };
}

function location(site: ReviewedGermanSite) {
  return { id: site.locationId, original_id: site.nativeSiteId, publish: true, source: providers[site.providerId].relay,
    operator: { name: site.relayOperator }, owner: { name: site.relayOwner }, country: "DEU", city: site.registryCity, postal_code: site.registryPostalCode,
    address: site.relayAddress, coordinates: { latitude: site.latitude, longitude: site.longitude },
    charging_pool: [{ evses: site.sourceIds.map((evse_id,i) => {
      const shared = site.sharedOutlet;
      const secondary = evse_id === shared?.secondary;
      return { evse_id, status: "CHARGING", presence: "PRESENT", status_last_updated: reported,
        original_uid: [secondary || evse_id === shared?.primary ? shared?.spiriiOutlet : i, i+100].join("*"),
        connectors: [{ standard: secondary ? "CHADEMO" : "IEC_62196_T2_COMBO", power_type: "DC", format: "CABLE",
          max_electric_power: secondary ? shared.secondaryWatts : (site.relayPowerWatts ?? site.powerKW * 1_000) }] };
    }) }] };
}

void test("the Alsfeld review rejects a changed owner, shared outlet wiring or connector power", async () => {
  const site = reviewedGermanSites.find(s => s.sharedOutlet)!;
  for (const mutate of [
    (s: ReturnType<typeof location>) => { s.owner.name = "Another brand"; },
    (s: ReturnType<typeof location>) => { s.charging_pool[0]!.evses[4]!.original_uid = "10002*205423"; },
    (s: ReturnType<typeof location>) => { s.charging_pool[0]!.evses[4]!.connectors[0]!.max_electric_power += 1000; },
  ]) {
    const source = location(site); mutate(source);
    const row = pointObservation(site);
    assert.deepEqual(await verifyReportedSiteInventories(site.providerId, [row], {fetchImplementation:client(site,source),now}), [row]);
  }
});

function catalog(site: ReviewedGermanSite) {
  const source = providers[site.providerId];
  return { items: [{ uid: source.relay, attribution_license: source.license, attribution_contributor: source.contributor,
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: "2026-12-07T01:00:00Z" }] };
}

function client(site: ReviewedGermanSite, inventory: unknown, sources: unknown = catalog(site)): typeof fetch {
  return (input, options) => {
    assert.equal(options?.redirect, "error");
    assert.ok(options.signal);
    if (input === `${relayBase}/v1/sources`) return Promise.resolve(Response.json(sources));
    assert.equal(input, `${relayBase}/ocpi/3.0/locations/${site.locationId}`);
    return Promise.resolve(Response.json(inventory));
  };
}

void test("reviewed groups cover disjoint complete inventories and bind only individually reported fresh states", async () => {
  const registerIds = reviewedGermanSites.flatMap(site => site.registerLocations.map(row => row.sourceRecordId));
  const evseKeys = reviewedGermanSites.flatMap(site => site.evseKeys);
  assert.equal(new Set(registerIds).size, registerIds.length);
  assert.equal(new Set(evseKeys).size, evseKeys.length);
  for (const site of reviewedGermanSites) {
    assert.equal(site.evseKeys.length, site.registerLocations.reduce((sum, row) => sum + row.pointCount, 0));
    const national = pointObservation(site);
    const upstream = location(site);
    upstream.charging_pool[0]!.evses.reverse();
    const [result] = await verifyReportedSiteInventories(site.providerId, [national], { fetchImplementation: client(site, upstream), now });
    assert.equal(result?.sourceReference.verifiedSiteInventory, site.id);
    assert.equal(result?.sourceReference.siteInventoryEvidence?.sourceRecordId, site.nativeSiteId);
    assert.match(result?.sourceReference.siteInventoryEvidence?.contentHash ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(result?.sourceReference.contentHash, national.sourceReference.contentHash);
    assert.equal(result?.state, "occupied");
  }
});

void test("incomplete, changed and ambiguous operator inventories never identify an anonymous register group", async () => {
  const row = pointObservation();
  const changes: ((site: ReturnType<typeof location>) => void)[] = [
    d => { d.charging_pool[0]!.evses.pop(); },
    d => { d.charging_pool[0]!.evses.push({ ...d.charging_pool[0]!.evses[0]!, evse_id: "DE*EWE*EXTRA" }); },
    d => { d.charging_pool[0]!.evses[1]!.evse_id = d.charging_pool[0]!.evses[0]!.evse_id; },
    d => { d.charging_pool[0]!.evses[1]!.connectors[0]!.max_electric_power = 150_000; },
    d => { d.charging_pool[0]!.evses[1]!.connectors[0]!.standard = "CHADEMO"; },
    d => { d.charging_pool[0]!.evses[1]!.presence = "ABSENT"; },
    d => { d.original_id = "other-site"; }, d => { d.id = "309823"; }, d => { d.coordinates.longitude += 0.001; },
    d => { d.address = "opposite side"; }, d => { d.publish = false; }, d => { d.operator.name = "another operator"; },
    d => { d.source = "another_source"; },
  ];
  for (const mutate of changes) {
    const upstream = location(ewe); mutate(upstream);
    assert.deepEqual(await verifyReportedSiteInventories("ewe_go", [row], { fetchImplementation: client(ewe, upstream), now }), [row]);
  }
});

void test("site proofs preserve old event times and still require an agreeing, current, licensed inventory", async () => {
  const row = pointObservation();
  const upstream = location(ewe);
  upstream.charging_pool[0]!.evses[0]!.status = "AVAILABLE";
  assert.deepEqual(await verifyReportedSiteInventories("ewe_go", [row], { fetchImplementation: client(ewe, upstream), now }), [row]);
  const aged = { ...row, observedAt: "2026-12-07T11:54:59.000Z" };
  upstream.charging_pool[0]!.evses[0]!.status = "CHARGING";
  upstream.charging_pool[0]!.evses[0]!.status_last_updated = aged.observedAt;
  const [unchanged] = await verifyReportedSiteInventories("ewe_go", [aged], { fetchImplementation: client(ewe, upstream), now });
  assert.equal(unchanged?.sourceReference.verifiedSiteInventory, ewe.id);
  assert.equal(unchanged?.observedAt, aged.observedAt);
  assert.deepEqual(await verifyReportedSiteInventories("ewe_go", [row], { fetchImplementation: client(ewe, upstream), now }), [row]);
  const [marked] = await verifyReportedSiteInventories("ewe_go", [row], { fetchImplementation: client(ewe, location(ewe)), now });
  assert.ok(marked?.sourceReference.verifiedSiteInventory);
  for (const fields of [{ static_status: "FAILED" }, { static_error_count: 1 }, { attribution_license: "custom" },
    { static_data_updated_at: "2026-12-04T00:00:00Z" }, { static_data_updated_at: "2026-12-08T00:00:00Z" }]) {
    const source = catalog(ewe);
    Object.assign(source.items[0]!, fields);
    assert.deepEqual(await verifyReportedSiteInventories("ewe_go", [marked], { fetchImplementation: client(ewe, location(ewe), source), now }), [row]);
  }
  assert.deepEqual(await verifyReportedSiteInventories("ewe_go", [marked], { fetchImplementation: () => Promise.reject(new Error("timeout")), now }), [row]);
});

void test("ordinary exact-ID observations make no site request", async () => {
  let requests = 0;
  const row = pointObservation(ewe, "DE*EWE*E9999");
  const rows = await verifyReportedSiteInventories("ewe_go", [row], { fetchImplementation: () => {
    requests++; return Promise.reject(new Error("unexpected request"));
  }, now });
  assert.deepEqual(rows, [row]);
  assert.equal(requests, 0);
});

void test("the published hash changes when the same EVSE report loses its verified inventory", async () => {
  const inventory = location(ewe);
  const source = catalog(ewe);
  Object.assign(source.items[0]!, { realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: reported });
  const fetcher: typeof fetch = (input, options) => {
    if (new URL(input instanceof Request ? input.url : input).pathname.endsWith("/evses")) {
      return Promise.resolve(Response.json({ items: [{ ...inventory.charging_pool[0]!.evses[0]!, uid: "operator-evse" }],
        total_count: 1, next_offset: null }));
    }
    return client(ewe, inventory, source)(input, options);
  };
  const download = async (second: number) => {
    const snapshot = await downloadGermanLiveFeed("ewe_go", { fetchImplementation: fetcher, now: () => new Date(now().getTime() + second * 1000) });
    assert.ok(snapshot.kind === "snapshot");
    return snapshot;
  };

  const first = await download(0);
  const repeat = await download(2);
  assert.equal(first.observations[0]?.sourceReference.verifiedSiteInventory, ewe.id);
  assert.equal(repeat.sha256, first.sha256);
  assert.notEqual(repeat.fetchedAt, first.fetchedAt);

  inventory.charging_pool[0]!.evses.pop();
  const incomplete = await download(4);
  assert.equal(incomplete.observations[0]?.sourceReference.verifiedSiteInventory, undefined);
  assert.equal(incomplete.observations[0]?.state, "occupied");
  assert.equal(incomplete.observations[0]?.sourceReference.contentHash, first.observations[0]?.sourceReference.contentHash);
  assert.notEqual(incomplete.sha256, first.sha256);
});

void test("a quiet national delta verifies every reviewed site EVSE or withdraws its group", async () => {
  const inventory = location(ewe);
  const old = "2026-11-29T04:05:06.000Z";
  const points = inventory.charging_pool[0]!.evses.map((point, index) => {
    point.status_last_updated = old;
    return { ...point, uid: String(index) };
  });
  const source = catalog(ewe);
  Object.assign(source.items[0]!, { realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: reported });
  const fetcher: typeof fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.pathname.endsWith("/evses")) return client(ewe, inventory, source)(input, options);
    const site = url.searchParams.get("location_id");
    assert.equal(url.searchParams.has("last_updated_since"), site === null);
    if (site !== null) assert.equal(site, ewe.locationId);
    return Promise.resolve(Response.json({ items: site === null ? [] : points, total_count: site === null ? 0 : points.length }));
  };
  const options = { fetchImplementation: fetcher, now, cursor: { fullFetchedAt: "2026-12-07T04:00:00Z", lastFetchedAt: "2026-12-07T11:50:00Z" } };
  const first = await downloadGermanLiveFeed("ewe_go", options);
  assert.equal(first.kind, "delta");
  assert.deepEqual(first.withdrawnSiteInventoryIds, []);
  assert.equal(first.observations.length, 4);
  assert.ok(first.observations.every(row => row.state === "occupied" && row.observedAt === old && row.sourceReference.verifiedSiteInventory === ewe.id));
  points.pop();
  const next = await downloadGermanLiveFeed("ewe_go", options);
  assert.deepEqual(next.withdrawnSiteInventoryIds, [ewe.id]);
  assert.equal(next.observations.length, 0);
  assert.notEqual(first.sha256, next.sha256);
});
