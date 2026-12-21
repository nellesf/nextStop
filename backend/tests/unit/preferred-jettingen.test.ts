import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import { germanLiveProviderIds } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { publishPreferredSites } from "../../src/jobs/preferred-sites.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedReading } from "../../src/persistence/reviewed-reading.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteStatusClient } from "../../src/providers/mobilithek/site-status.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";
import { alternatives } from "../../src/providers/preferred-sources/alternatives.js";
import { researchSites } from "../../src/providers/preferred-sources/openai.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";

const now = new Date("2026-12-21T18:15:00Z");
const pin = { latitude: 48.41214, longitude: 10.440486 };
const operator = "EnBW mobility+ AG und Co.KG";
const keys = ["913408", "913407", "913399", "013400"].flatMap(id => [1, 2].map(n => "DE*EBW*E" + id + "*" + n));
const station = {
  id: "343624", original_id: "810000877", source: providers.enbw.relay, publish: true, country: "DEU",
  city: "Jettingen", postal_code: "89343", address: "Robert-Bosch-Straße 5", coordinates: pin, operator: { name: "ENBW" },
  charging_pool: [{ evses: keys.map((evse_id, i) => ({
    uid: String(i + 1), evse_id, presence: "PRESENT", status: i === 2 || i === 7 ? "AVAILABLE" : "CHARGING",
    status_last_updated: "2026-12-21T09:19:40Z",
    connectors: [{ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: 400_000 }],
  })) }],
};
const rows: PowerRegisterOutlet[] = keys.map((native, i) => {
  const key = native.replaceAll("*", "");
  const location = "station-" + Math.floor(i / 2);
  const reference = { providerId: register.id, sourceRecordId: location, qualityTier: "authority" as const,
    observedAt: now.toISOString(), fetchedAt: now.toISOString(), contentHash: "a".repeat(64) };
  return { ...pin, id: "point-" + i, location, operator, name: "Jettingen", directional: false,
    street: "Robert-Bosch-Str.", number: "5", postal: station.postal_code, city: "Jettingen-Scheppach",
    key, providerKey: key, native, decision: "exact", power: 400, connectors: [{ sourceValue: registerCCS, maximumPowerKW: 400 }],
    locationReference: reference, sourceReference: reference };
});

// The two available and six charging states are from the delayed publication.
// The live web counter is synthetic. No external service participates in this test.
const url = "https://www.enbw.com/fixture/jettingen";
const web = { url, live: true, publishedAt: now.toISOString(), operatorLabel: "EnBW", city: station.city,
  streetAddress: station.address, postalCode: station.postal_code, free: 5, total: 8, label: "5/8 frei", groups: [] };
const counter = { key: "s0", choice: null, updates: [], web };

async function replay(decisions: unknown[], publishedAt = "2026-12-21T09:43:04Z") {
  const catalogue = { items: germanLiveProviderIds.map(id => ({
    uid: providers[id].relay, attribution_license: providers[id].license, attribution_contributor: providers[id].contributor,
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: "2026-12-21T13:18:36Z",
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: id === "enbw" ? publishedAt : now.toISOString(),
  })) };
  const reader = new GermanSiteStatusClient({ now: () => now, fetchImplementation: input =>
    Promise.resolve(Response.json(input === relayBase + "/v1/sources" ? catalogue :
      { items: [station], total_count: 1, next_offset: null })) });
  let payload = "";
  const inputs: string[] = [];
  const pool = { query: (sql: string, args: unknown[]) => {
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({ rowCount: 1, rows: [{ key: "one" }] });
    if (sql.includes("normalized_charging_locations")) return Promise.resolve({ rows });
    if (sql.includes("SET payload")) payload = String(args[0]);
    return Promise.resolve({});
  } } as unknown as Pool;
  await publishPreferredSites(pool, { providerId: "preferred_sources", projectionId: "test", receiptKey: "round",
    deadline: +now + 15_000, sites: [{ anchor: rows[0]!.location, key: "one" }] }, {
    alternatives: async (registerRows, brand, signal) => alternatives(registerRows, brand, await reader.discover(pin, signal)),
    reserve: () => Promise.resolve(true),
    research: (sites, signal) => researchSites(sites, signal, "fake-key", (_, init) => {
      assert.ok(typeof init?.body === "string");
      inputs.push((JSON.parse(init.body) as { input: string }).input);
      return Promise.resolve(Response.json({ status: "completed", output: [
        { type: "web_search_call", status: "completed", action: { type: "open_page", url } },
        { type: "message", status: "completed", role: "assistant", content: [
          { type: "output_text", text: JSON.stringify({ sites: decisions }) }] },
      ] }));
    }, undefined, () => +now),
  }, now, () => now, error => { throw error; });
  const reply = (JSON.parse(payload) as { one: Record<string, unknown> }).one;
  const before: AvailabilityRow = {
    id: "candidate", operatorName: operator, total: 8, knownAvailable: 0, knownUnavailable: 0,
    researchPoints: rows.map(r => r.id), observedAt: null, staleReportAt: null, voltage800: 0, reported800: 0,
    swissObservedAt: null, swissEVSEKey: null, refreshSiteIds: [], powerGroupSiteIds: [], siteRefreshPending: false,
    siteRetryAt: null, missingStatusSiteIds: [], refreshProviders: [], unresolvedProviders: [], unresolvedSwissEVSEKeys: [],
    unresolvedSiteIds: [], unresolvedSitePending: false,
  };
  const row = reviewedReading(before, reply, now, 300, true) ?? before;
  return { inputs, reply, counts: [row.total, row.knownAvailable, row.knownUnavailable] };
}

void test("EnBW Jettingen can replace a delayed 2/8 with a live web counter but never revive it by API choice", async () => {
  const fresh = await replay([], now.toISOString());
  assert.deepEqual(fresh.inputs, []);
  assert.deepEqual(fresh.counts, [8, 2, 6]);
  const corrected = await replay([counter]);
  assert.equal(corrected.inputs.length, 1);
  const { sites } = JSON.parse(corrected.inputs[0]!) as { sites: Pick<ResearchSite, "options">[] };
  const [option] = sites[0]!.options;
  assert.ok(option?.outlets);
  assert.deepEqual([option.free, option.blocked, option.unknown], [0, 0, 8]);
  assert.deepEqual(option.outlets.map(o => o.evseId).sort(), rows.map(r => r.key).sort());
  assert.ok(option.outlets.every(o => o.state === "unknown"));
  assert.equal(corrected.reply.qualityTier, "web");
  assert.deepEqual(corrected.counts, [8, 5, 3]);
  for (const answer of [[], [{ ...counter, choice: 0, web: null }], [{ ...counter, web: { ...web, live: false } }]]) {
    const unresolved = await replay(answer);
    assert.equal(unresolved.inputs.length, 1);
    assert.deepEqual(unresolved.reply, {});
    assert.deepEqual(unresolved.counts, [8, 0, 0]);
  }
});
