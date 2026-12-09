import assert from "node:assert/strict";
import test from "node:test";
import type { GermanLiveProviderId } from "../../src/domain/live-provider.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";

const staticTime = "2026-12-08T01:00:00.000Z";
const fetchedAt = "2026-12-08T08:00:00.000Z";
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

function location(provider: GermanLiveProviderId, cpo = "EBW") {
  const plug = (power: number) => ({ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: power * 1000 });
  const point = (name: string, power: number, status: string) => ({
    uid: name, evse_id: ["DE", cpo, name].join("*"), status, presence: "PRESENT",
    status_last_updated: staticTime, last_updated: staticTime, connectors: [plug(power)],
  });
  return { id: "309618", original_id: "800006972", source: providers[provider].relay, publish: true, country: "DEU",
    operator: { name: provider === "ionity_ecomovement" ? "IONITY" : cpo },
    address: "Eriagstraße 13", postal_code: "85053", city: "Ingolstadt", coordinates: { latitude: 48.74866, longitude: 11.47034 },
    charging_pool: [{ evses: [point("E906627*1", 150, "AVAILABLE"), point("E906627*2", 150, "CHARGING")] },
      { evses: [point("E906628*1", 300, "AVAILABLE"), point("E906628*2", 300, "CHARGING")] }] };
}

void test("mixed complete inventories from every licensed German operator source retain connector/power per EVSE", () => {
  for (const [provider, cpo] of [["chargecloud", "XYZ"], ["tesla_de", "TSL"], ["ewe_go", "EWE"],
    ["enbw", "EBW"], ["ionity_ecomovement", "IOY"]] as const) {
    const sample = location(provider, cpo);
    const catalogue = new GermanSiteCatalogue(provider, staticTime);
    catalogue.add(sample, fetchedAt);
    const [site] = catalogue.result();
    assert.equal(site?.providerId, provider);
    assert.equal(site?.sourceUrl, relayBase + "/ocpi/3.0/locations/309618");
    assert.equal(site?.observedAt, staticTime);
    assert.equal(site?.fetchedAt, fetchedAt);
    assert.deepEqual(site?.points.map(p => [p.evseKey, p.powerKW, p.connector]),
      [["E9066271", 150], ["E9066272", 150], ["E9066281", 300], ["E9066282", 300]].map(([key, kW]) => ["DE" + cpo + key, kW, ccs]));
    sample.charging_pool.reverse();
    sample.charging_pool[0]!.evses.reverse();
    const reordered = new GermanSiteCatalogue(provider, staticTime);
    reordered.add(sample, fetchedAt);
    assert.deepEqual(reordered.result(), catalogue.result());
  }
});

void test("incomplete or conflicting source evidence cannot certify a partial inventory", () => {
  const mutations: ((s: ReturnType<typeof location>) => void)[] = [
    s => { s.charging_pool[0]!.evses[0]!.connectors = []; },
    s => { s.charging_pool[0]!.evses[0]!.connectors.push(s.charging_pool[1]!.evses[0]!.connectors[0]!); },
    s => { s.charging_pool[0]!.evses[0]!.connectors[0]!.max_electric_power = 150_009; },
    s => { s.charging_pool[0]!.evses[0]!.connectors[0]!.standard = "unknown"; },
    s => { s.charging_pool[0]!.evses[0]!.presence = "REMOVED"; },
    s => { s.charging_pool[0]!.evses[0]!.evse_id = s.charging_pool[1]!.evses[0]!.evse_id; },
    s => { s.charging_pool[0]!.evses[0]!.evse_id = "DE*FOO*E9"; },
    s => { s.coordinates.longitude = NaN; },
    s => { s.postal_code = ""; },
    s => { s.charging_pool[0]!.evses = []; },
  ];
  for (const mutate of mutations) {
    const sample = location("enbw");
    mutate(sample);
    const catalogue = new GermanSiteCatalogue("enbw", staticTime);
    catalogue.add(sample, fetchedAt);
    assert.deepEqual(catalogue.result(), []);
  }
  for (const reverse of [false, true]) {
    const first = location("enbw"), second = location("enbw");
    second.id = "309619";
    second.original_id = "800006973";
    second.address = "Elsewhere 5";
    second.charging_pool[1]!.evses[0]!.connectors = [];
    const catalogue = new GermanSiteCatalogue("enbw", staticTime);
    for (const site of reverse ? [second, first] : [first, second]) catalogue.add(site, fetchedAt);
    assert.deepEqual(catalogue.result(), []);
  }
});

void test("mixed outlets preserve connector ratings and count and hash each physical EVSE once", () => {
  const sample = location("ionity_ecomovement", "FAS");
  const mixed = sample.charging_pool[1]!.evses[0]!;
  const secondary = { ...mixed.connectors[0]!, standard: "CHADEMO", max_electric_power: 50_000 };
  mixed.connectors.push(secondary);
  const read = () => {
    const catalogue = new GermanSiteCatalogue("ionity_ecomovement", staticTime);
    catalogue.add(sample,fetchedAt);
    return catalogue.result()[0];
  };
  const complete = read();
  assert.equal(complete?.points.length,4);
  assert.deepEqual(complete.points[2],{evseKey:"DEFASE9066281", powerKW:300, connectors:[
    { sourceValue:"DC CHAdeMO", maximumPowerKW:50 },{ sourceValue:ccs, maximumPowerKW:300 },
  ]});
  assert.ok(complete.points.every(p => p.connector === undefined));
  mixed.connectors.reverse();
  assert.deepEqual(read(),complete);
  secondary.standard = "unrecognized";
  assert.equal(read(),undefined);
});

void test("Circle K needs Eco-Movement owner, platform and homogeneous CCS EVSE identities", () => {
  const source = { ...location("ionity_ecomovement", "CKE"), operator: { name: "Spirii" }, owner: { name: "Circle K" } };
  const read = (sample: typeof source) => {
    const catalogue = new GermanSiteCatalogue("ionity_ecomovement", staticTime);
    catalogue.add(sample, fetchedAt);
    return catalogue.result()[0]?.operatorName;
  };
  assert.equal(read(source), "Circle K");
  assert.equal(read({ ...source, owner: { name: "Another owner" } }), "Spirii");
  assert.equal(read({ ...source, operator: { name: "Another operator" } }), "Another operator");
  const mixed = structuredClone(source);
  mixed.charging_pool[0]!.evses[0]!.evse_id = "DE*XYZ*E1";
  assert.equal(read(mixed), undefined);
  source.charging_pool[0]!.evses[0]!.connectors[0]!.standard = "CHADEMO";
  assert.equal(read(source), undefined);
});

void test("complete national read can certify a group; an incomplete or shifted catalogue keeps ordinary statuses and clears proofs", async () => {
  const sample = location("enbw");
  const metadata = { uid: sample.source, attribution_license: "cc-by/4.0", attribution_contributor: "EnBW AG",
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: staticTime };
  for (const mode of ["complete", "incomplete", "shifted"] as const) {
    const requests: URL[] = [];
    const feed = await downloadGermanLiveFeed("enbw", { now: () => new Date(fetchedAt), fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      if (url.pathname.endsWith("/sources")) return Promise.resolve(Response.json({items: [{ ...metadata,
        static_data_updated_at: mode === "shifted" && requests.length > 1 ? fetchedAt : staticTime }] }));
      if (url.pathname.endsWith("/evses")) return Promise.resolve(Response.json({ total_count: 4, items: sample.charging_pool.flatMap(s => s.evses) }));
      assert.equal(url.pathname, "/ocpdb/api/public/ocpi/3.0/locations");
      assert.equal(url.searchParams.get("country"), "DEU");
      assert.equal(url.searchParams.get("source_uid"), "datex2_enbw");
      assert.ok(!url.searchParams.has("lat") && !url.searchParams.has("lon"));
      return Promise.resolve(Response.json({ total_count: mode === "incomplete" ? 2 : 1, items: [sample] }));
    } });
    assert.equal(feed.observations.length, 4);
    assert.equal(feed.siteInventories?.length, mode === "complete" ? 1 : 0);
  }
});

void test("one public station with absent connectors does not suppress other complete locations", () => {
  const valid = location("enbw");
  const incomplete = { ...valid, id: "393280", original_id: "another", address: "Hauptstraße 15",
    charging_pool: [{ evses: [{ evse_id: "DE*EBW*E123", presence: "PRESENT" }] }] };
  const catalogue = new GermanSiteCatalogue("enbw", staticTime);
  catalogue.add(incomplete, fetchedAt);
  catalogue.add(valid, fetchedAt);
  assert.deepEqual(catalogue.result().map(site => site.locationId), ["309618"]);
});

void test("chargecloud baseline counts distinct nested relay UIDs before status deduplication and publishes only a complete view", async () => {
  const sample = location("chargecloud", "XYZ");
  const points = sample.charging_pool.flatMap(s => s.evses);
  const metadata = { uid: sample.source, attribution_license: "cc-zero",
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: staticTime };
  for (const mode of ["complete", "same-key", "missing", "duplicate", "changed", "wrong-anchor"] as const) {
    let countReads = 0, flatFallbacks = 0;
    const feed = await downloadGermanLiveFeed("chargecloud", { now: () => new Date(fetchedAt), fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/sources")) return Promise.resolve(Response.json({items: [metadata]}));
      assert.equal(url.searchParams.get("source_uid"), "datex2_chargecloud");
      assert.equal(url.searchParams.has("country"), false);
      if (url.pathname.endsWith("/locations")) {
        const reported = structuredClone(sample);
        if (mode === "same-key") reported.charging_pool[0]!.evses[1]!.evse_id = reported.charging_pool[0]!.evses[0]!.evse_id;
        if (mode === "missing") reported.charging_pool[1]!.evses.pop();
        if (mode === "duplicate") reported.charging_pool[0]!.evses[1]!.uid = reported.charging_pool[0]!.evses[0]!.uid;
        return Promise.resolve(Response.json({ total_count: 1, items: [reported] }));
      }
      assert.ok(url.pathname.endsWith("/evses"));
      if (url.searchParams.get("limit") === "1") {
        const count = mode === "changed" && ++countReads > 1 ? 5 : 4;
        const id = mode === "wrong-anchor" ? "unseen" : points[0]!.uid;
        return Promise.resolve(Response.json({ total_count: count, items: [{uid: id}], next_offset: 1 }));
      }
      flatFallbacks++;
      // Distinct fallback status also detects an incomplete location payload leaking into the final result.
      return Promise.resolve(Response.json({ total_count: 4, items: points.map(p => ({ ...p, status: "RESERVED" })) }));
    } });
    assert.equal(feed.kind, "snapshot");
    assert.equal(feed.observations.length, mode === "same-key" ? 3 : 4);
    assert.deepEqual(feed.siteInventories?.map(s => s.locationId), mode === "complete" ? ["309618"] : []);
    assert.equal(flatFallbacks, mode === "complete" || mode === "same-key" ? 0 : 1);
    if (flatFallbacks) assert.ok(feed.observations.every(r => r.state === "reserved"));
  }
});
