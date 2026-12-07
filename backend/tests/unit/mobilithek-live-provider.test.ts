import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { readGermanDatex } from "../../src/providers/mobilithek/datex.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";

const now = new Date("2026-12-07T06:35:50Z");
const time = (seconds: number) => new Date(+now + seconds * 1_000).toISOString();
const json = (body: unknown) => Response.json(body);
const source = { uid: "datex2_chargecloud", realtime_status: "ACTIVE", realtime_error_count: 0,
  attribution_license: "cc-zero", realtime_data_updated_at: time(-3) };
const relayRow = (id: string, status = "AVAILABLE", age = -20) => ({ uid: id, evse_id: id, status,
  presence: "PRESENT", status_last_updated: time(age), last_updated: time(-1), connectors: [{}, {}] });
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
    assert.equal(requests.length, 3); return feed;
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
    assert.deepEqual(feed.observations.map(row => row.providerEVSEKey), ["DEABCE9"]);
  }
  await assert.rejects(downloadGermanLiveFeed("tesla_de", { now: () => now,
    fetchImplementation: () => Promise.resolve(new Response("", { status: 503 })) }), /rejected/u);
});
