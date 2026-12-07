import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { Pool } from "pg";
import { CloudLiveRefresh } from "../../src/jobs/cloud-live-refresh.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { readGermanDatex } from "../../src/providers/mobilithek/datex.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";
import { germanLiveAttributions } from "../../src/providers/mobilithek/sources.js";

const now = new Date("2026-12-07T06:35:50Z");
const time = (seconds: number) => new Date(+now + seconds * 1_000).toISOString();
const json = (body: unknown) => Response.json(body);
const source = { uid: "datex2_chargecloud", realtime_status: "ACTIVE", realtime_error_count: 0,
  attribution_license: "cc-zero", realtime_data_updated_at: time(-3) };
const relayRow = (id: string, status = "AVAILABLE", age = -20) => ({ uid: id, evse_id: id, status,
  presence: "PRESENT", status_last_updated: time(age), last_updated: time(-1), connectors: [{}, {}] });

const addedSources = [
  { provider: "ewe_go", uid: "datex2_ewe", license: "cc-zero", contributor: "EWE", operator: "EWE" },
  { provider: "enbw", uid: "datex2_enbw", license: "cc-by/4.0", contributor: "EnBW AG", operator: "EBW" },
  { provider: "ionity_ecomovement", uid: "datex2_ecomovement", license: "cc-by/4.0", contributor: "Eco-Movement", operator: "IOY" },
] as const;

void test("new operator relays count individual licensed German EVSEs and preserve conflicting or stale status", async () => {
  for (const { provider, uid, license, contributor, operator } of addedSources) {
    const metadata = { ...source, uid, attribution_contributor: contributor, attribution_license: license };
    const id = (number: number) => ["DE", operator, "E" + number].join("*");
    const items = [relayRow(id(1)), relayRow(id(1)), relayRow(id(2), "CHARGING"),
      relayRow(id(3), "AVAILABLE"), relayRow(id(3), "CHARGING"), relayRow(id(4), "AVAILABLE", -301),
      relayRow("DE*ABC*E1")];
    const feed = await downloadGermanLiveFeed(provider, { now: () => now, fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.host, "api.mobidata-bw.de");
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [metadata] }));
      assert.equal(url.searchParams.get("source_uid"), uid);
      return Promise.resolve(json({ items, total_count: items.length, next_offset: null }));
    } });
    assert.equal(feed.kind, "snapshot");
    assert.deepEqual(feed.observations.map(row => [row.nativeIdentity, row.state]),
      [[id(1), "available"], [id(2), "occupied"], [id(3), "unknown"]]);
    assert.equal(feed.quarantineCount, provider === "ionity_ecomovement" ? 1 : 2);
    for (const row of feed.observations) {
      assert.equal(row.sourceReference.providerId, provider);
      assert.equal(row.sourceReference.qualityTier, provider === "ionity_ecomovement" ? "open_data" : "operator");
      assert.equal(row.observedAt, time(-20));
      assert.equal(row.sourceReference.verifiedSiteInventory, undefined);
    }
  }
});

void test("new relays reject changed licensing, contributor, duplicates, unhealthy transmission or invalid clocks before reading status", async () => {
  for (const { provider, uid, license, contributor } of addedSources) {
    const meta = { ...source, uid, attribution_license: license, attribution_contributor: contributor };
    for (const items of [[{ ...meta, attribution_license: null }], [{ ...meta, attribution_contributor: null }],
      [meta, meta], [{ ...meta, realtime_error_count: 1 }], [{ ...meta, realtime_data_updated_at: time(1) }],
      [{ ...meta, realtime_data_updated_at: "invalid" }]]) {
      const calls: string[] = [];
      await assert.rejects(downloadGermanLiveFeed(provider, { now: () => now, fetchImplementation: input => {
        calls.push(new URL(input instanceof Request ? input.url : input).href);
        return Promise.resolve(json({ items }));
      } }));
      assert.deepEqual(calls, ["https://api.mobidata-bw.de/ocpdb/api/public/v1/sources"]);
    }
  }
});

void test("licensed quiet relays complete the Cloud Task lease without reading or writing snapshots", async (t) => {
  const pool = new Pool();
  t.after(() => pool.end());
  const query = t.mock.method(pool, "query", () => assert.fail("unexpected snapshot database query"));
  const connect = t.mock.method(pool, "connect", () => assert.fail("unexpected snapshot database connection"));
  for (const { provider, uid, license, contributor, operator } of addedSources) {
    for (const reason of ["old_source", "empty_changes", "old_observation"] as const) {
      const meta = { ...source, uid, attribution_contributor: contributor, attribution_license: license,
        realtime_data_updated_at: time(reason === "old_source" ? -301 : -3) };
      let requests = 0;
      const fetchImplementation: typeof fetch = input => {
        requests++;
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [meta] }));
        const items = reason === "old_observation" ? [relayRow(["DE", operator, "E1"].join("*"), "AVAILABLE", -301)] : [];
        return Promise.resolve(json({ items, total_count: items.length, next_offset: null }));
      };
      const lease = { providerId: provider, owner: "test" };
      const result = await new CloudLiveRefresh({ acquire: () => Promise.resolve({ lease, pending: true }),
        finish: (actual, success) => { assert.deepEqual(actual, lease); assert.equal(success, true); return Promise.resolve(); },
      }, async () => {
        const outcome = await refreshLiveProvider(pool, provider, {
          downloadGermanFeed: id => downloadGermanLiveFeed(id, { now: () => now, fetchImplementation }),
        });
        assert.deepEqual(outcome, { kind: "no_fresh_data" });
      }).run(provider);
      assert.equal(result, "completed");
      assert.equal(requests, reason === "old_source" ? 1 : 2);
    }
  }
  assert.equal(query.mock.callCount(), 0); assert.equal(connect.mock.callCount(), 0);
});

void test("malformed, incomplete or quarantine-only reads remain failures for a relay-only provider", async () => {
  const meta = { ...source, uid: "datex2_enbw", attribution_contributor: "EnBW AG", attribution_license: "cc-by/4.0" };
  for (const page of [{ items: [], total_count: 1 }, { items: [relayRow("bad")], total_count: 1 },
    { items: [relayRow("DE*EBW*E1", "UNDOCUMENTED")], total_count: 1 }, { items: [] }]) {
    await assert.rejects(downloadGermanLiveFeed("enbw", { now: () => now, fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      return Promise.resolve(json(url.pathname.endsWith("/sources") ? { items: [meta] } : page));
    } }));
  }
});

void test("app attribution names the relay, each new contributor, licenses and modifications", () => {
  assert.ok(germanLiveAttributions.some(row => row.notice.includes("EWE") && row.transportName === "MobiData BW"));
  const cc = germanLiveAttributions.find(row => row.licenseURL === "https://creativecommons.org/licenses/by/4.0/");
  assert.match(cc?.notice ?? "", /EnBW AG.*Eco-Movement.*nextStop/u);
});
function datexPoint(id: string, status: string, fields: Record<string, unknown> = {}) {
  return { aegiElectricChargingPointStatus: { reference: { idG: id }, status: { value: status }, ...fields } };
}
function packet(points: readonly unknown[], creator = "DE-NAP-chargecloud GmbH", generation = -4) {
  return { messageContainer: {
    payload: [{ aegiEnergyInfrastructureStatusPublication: { publicationTime: time(generation),
      publicationCreator: { country: "DE", nationalIdentifier: creator }, headerInformation: { informationStatus: { value: "real" } },
      energyInfrastructureSiteStatus: [{ energyInfrastructureStationStatus: [{ lastUpdated: time(-7), refillPointStatus: points }] }],
    } }], exchangeInformation: { exchangeContext: { codedExchangeProtocol: { value: "deltaPush" } },
      dynamicInformation: { exchangeStatus: { value: "online" }, messageGenerationTimestamp: time(generation) } },
  } };
}

void test("direct packets retain EVSE event times, country, operating state and publisher identity", () => {
  const payload = packet([datexPoint("DE*MUC*E*CO110674", "charging"),
    datexPoint("DE*ABC*E2", "available", { lastUpdated: time(-10), openingStatus: { value: "closed" } }),
    datexPoint("DE*ABC*E3", "reserved", { lastUpdated: time(-301) }), datexPoint("CH*ABC*E4", "available"),
    datexPoint("DE*ABC*E5", "available", { lastUpdated: time(1) })]);
  const feed = readGermanDatex("chargecloud", payload, time(0));
  assert.equal(feed.kind, "delta"); assert.equal(feed.quarantineCount, 2);
  assert.deepEqual(feed.observations.map(row => [row.providerEVSEKey, row.state, row.observedAt]),
    [["DEABCE2", "out_of_service", time(-10)], ["DEMUCECO110674", "occupied", time(-7)]]);
  assert.equal(feed.observations[0]?.sourceReference.qualityTier, "operator");
  assert.match(feed.observations[0]?.sourceReference.sourceUrl ?? "", /980862594474274816/u);
  assert.throws(() => readGermanDatex("tesla_de", payload, time(0)), /publisher/u);
  const tesla = packet([datexPoint("DE*TSL*E0NSC3C", "available", { operationStatus: { value: "inOperation" }, lastUpdated: time(-8) })], "DE-NAP-TSL");
  assert.equal(readGermanDatex("tesla_de", tesla, time(0)).observations[0]?.state, "available");
  assert.throws(() => readGermanDatex("tesla_de", packet([datexPoint("DE*ABC*E1", "available")], "DE-NAP-TSL"), time(0)), /no fresh/u);
  assert.throws(() => readGermanDatex("chargecloud", packet([], undefined, -301), time(0)), /live window/u);
});

void test("DATEX facility closures override point status and uncertain conditions never imply free", () => {
  const cases: ["site" | "station" | "point", string, string, unknown, string][] = [
    ["site", "available", "openingStatus", { value: "closedOnHoliday" }, "out_of_service"],
    ["station", "unknown", "operationStatus", { value: "technicalDefect" }, "out_of_service"],
    ["point", "occupied", "openingStatus", { value: "temporarilyClosed" }, "out_of_service"],
    ["station", "unrecognised", "isAvailable", false, "out_of_service"],
    ["station", "blocked", "isAvailable", true, "out_of_service"],
    ["point", "outOfStock", "openingStatus", { value: "open" }, "out_of_service"],
    ["site", "charging", "operationStatus", { value: "unknown" }, "occupied"],
    ["station", "reserved", "operationStatus", { value: "limitedOperation" }, "reserved"],
    ["point", "available", "operationStatus", { value: "limitedOperation" }, "unknown"],
    ["site", "available", "openingStatus", { value: "newEnum" }, "unknown"],
    ["site", "available", "operationStatus", {}, "unknown"],
    ["station", "unknown", "isAvailable", true, "unknown"],
    ["station", "available", "isAvailable", true, "available"],
  ];
  for (const [level, status, field, value, expected] of cases) {
    const point = datexPoint("DE*ABC*E1", status);
    const payload = packet([point]);
    const site = payload.messageContainer.payload[0]!.aegiEnergyInfrastructureStatusPublication.energyInfrastructureSiteStatus[0]!;
    const facilities = { site, station: site.energyInfrastructureStationStatus[0]!, point: point.aegiElectricChargingPointStatus };
    Object.assign(facilities[level], { [field]: value });
    assert.equal(readGermanDatex("chargecloud", payload, time(0)).observations[0]?.state, expected, JSON.stringify([level, status, field, value]));
  }
  const invalid = readGermanDatex("chargecloud", packet([datexPoint("DE*ABC*E1", "unknown"),
    datexPoint("DE*ABC*E2", "available", { lastUpdated: time(-30) }), datexPoint("DE*ABC*E2", "newEnum")]), time(0));
  assert.equal(invalid.quarantineCount, 1);
  assert.deepEqual(invalid.observations.map(row => row.state), ["unknown", "unknown"]);
});

void test("unrecognised relay state replaces an older free report for the same EVSE", async () => {
  const items = [relayRow("DE*ABC*E1", "AVAILABLE", -15), relayRow("DE*ABC*E1", "NEW_STATUS", -10)];
  const feed = await downloadGermanLiveFeed("chargecloud", { now: () => now, fetchImplementation: input => {
    const url = new URL(input instanceof Request ? input.url : input);
    return Promise.resolve(json(url.pathname.endsWith("/sources") ? { items: [source] } : { items, total_count: 2, next_offset: null }));
  } });
  assert.equal(feed.kind, "snapshot");
  assert.equal(feed.quarantineCount, 1);
  assert.deepEqual(feed.observations.map(row => [row.state, row.observedAt]), [["unknown", time(-10)]]);
});

void test("relay follows bounded fixed-source pages, rejects stale EVSEs and merges duplicates independent of order", async () => {
  const pages = [[relayRow("DE*ABC*E1"), relayRow("DE*ABC*E1", "CHARGING"), relayRow("DE*ABC*E2", "RESERVED", -300)],
    [relayRow("DE*ABC*E1", "OUTOFORDER"), relayRow("DE*ABC*E4", "CHARGING", -301), relayRow("other", "AVAILABLE")]];
  async function fetchFeed(rows: typeof pages) {
    const requests: string[] = [];
    const feed = await downloadGermanLiveFeed("chargecloud", { now: () => now, fetchImplementation: (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input); requests.push(url.href);
      assert.equal(options?.redirect, "error"); assert.ok(options?.signal);
      assert.equal(url.hostname, "api.mobidata-bw.de");
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [source] }));
      assert.equal(url.searchParams.get("source_uid"), source.uid);
      assert.equal(url.searchParams.get("last_updated_since"), time(-300));
      const offset = Number(url.searchParams.get("offset"));
      assert.ok(offset === 0 || offset === 3);
      return Promise.resolve(json({ items: rows[offset === 0 ? 0 : 1], total_count: 6, next_offset: offset === 0 ? 3 : null }));
    } });
    assert.equal(requests.length, 3); assert.equal(feed.kind, "snapshot"); return feed;
  }
  const feed = await fetchFeed(pages);
  assert.equal(feed.kind, "snapshot"); assert.equal(feed.observedAt, time(-3));
  assert.deepEqual(feed.observations.map(row => [row.providerEVSEKey, row.state, row.observedAt]),
    [["DEABCE1", "unknown", time(-20)], ["DEABCE2", "reserved", time(-300)]]);
  assert.equal(feed.observations[0]?.sourceReference.conflictingObservations?.length, 3);
  assert.equal(feed.quarantineCount, 3);
  assert.match(feed.observations[0]?.sourceReference.sourceUrl ?? "", /mobidata-bw/u);
  const reordered = await fetchFeed(pages.toReversed().map(rows => rows.toReversed()));
  assert.equal(reordered.sha256, feed.sha256);
});

void test("unhealthy relay or incomplete pages fall back to the same operator without publishing partial pages", async () => {
  for (const reason of ["stale", "unlicensed", "clock", "partial"] as const) {
    const requests: string[] = [];
    const feed = await downloadGermanLiveFeed("chargecloud", { now: () => now, fetchImplementation: (input) => {
      const url = new URL(input instanceof Request ? input.url : input); requests.push(url.href);
      if (url.hostname === "mobilithek.info") {
        assert.match(url.pathname, /980862594474274816\/file\/noauth$/u);
        return Promise.resolve(new Response(gzipSync(JSON.stringify(packet([datexPoint("DE*ABC*E9", "reserved")]))),
          { headers: { "content-type": "application/octet-stream" } }));
      }
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [{ ...source,
        attribution_license: reason === "unlicensed" ? null : "cc-zero", realtime_data_updated_at: time(reason === "stale" ? -301 : reason === "clock" ? 60 : -3) }] }));
      // A server-supplied path must never become an arbitrary follow-up request.
      return Promise.resolve(json({ items: [relayRow("DE*ABC*E1")], total_count: 2, next_offset: 8, next_path: "https://example.test/" }));
    } });
    assert.equal(requests.length, reason === "partial" ? 3 : 2);
    assert.equal(feed.kind, "delta");
    assert.deepEqual(feed.observations.map(row => row.providerEVSEKey), ["DEABCE9"]);
  }
  await assert.rejects(downloadGermanLiveFeed("tesla_de", { now: () => now,
    fetchImplementation: () => Promise.resolve(new Response("", { status: 503 })) }), /rejected/u);
});
