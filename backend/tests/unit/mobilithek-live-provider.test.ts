import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { readGermanDatex } from "../../src/providers/mobilithek/datex.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";
import { readRelayPages, withRelayBackoff } from "../../src/providers/mobilithek/relay-pages.js";
import { germanLiveAttributions } from "../../src/providers/mobilithek/sources.js";

const now = new Date("2026-12-07T06:35:50Z");
const time = (seconds: number) => new Date(+now + seconds * 1_000).toISOString();
const json = (body: unknown) => Response.json(body);
const source = { uid: "datex2_chargecloud", realtime_status: "ACTIVE", realtime_error_count: 0,
  attribution_license: "cc-zero", realtime_data_updated_at: time(-3), static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: time(-3600) };
let relayId = 0;
const relayRow = (id: string, status = "AVAILABLE", age = -20) => ({ uid: String(++relayId), evse_id: id, status,
  presence: "PRESENT", status_last_updated: time(age), last_updated: time(-1), connectors: [{}, {}] });

const addedSources = [
  { provider: "ewe_go", uid: "datex2_ewe", license: "cc-zero", contributor: "EWE", operator: "EWE" },
  { provider: "enbw", uid: "datex2_enbw", license: "cc-by/4.0", contributor: "EnBW AG", operator: "EBW" },
  { provider: "ionity_ecomovement", uid: "datex2_ecomovement", license: "cc-by/4.0", contributor: "Eco-Movement", operator: "IOY" },
] as const;

void test("bulk pages are sequential and a limited page resumes at the same offset after a delay", async () => {
  const offsets: number[] = [], waits: number[] = [], seen: string[] = [];
  let busy = false;
  const fetcher = withRelayBackoff(async input => {
    assert.equal(busy, false);
    busy = true;
    await new Promise<void>(resolve => setImmediate(resolve));
    busy = false;
    assert.equal(typeof input, "string");
    const offset = Number(new URL(input).searchParams.get("offset"));
    offsets.push(offset);
    if (offsets.length === 2) return new Response(null, { status: 429, headers: { "retry-after": "42" } });
    if (offsets.length === 3) return new Response(null, { status: 429 });
    return json({ items: [{ id: String(offset) }], next_offset: offset < 3 ? offset + 1 : null, total_count: 4 });
  }, ms => { waits.push(ms); return Promise.resolve(); });
  await readRelayPages(new URL("https://example.test/evses"), 1, fetcher, new AbortController().signal,
    () => {}, value => seen.push((value as { id: string }).id));
  assert.deepEqual(offsets, [0, 1, 1, 1, 2, 3]);
  assert.deepEqual(waits, [42_000, 20_000]);
  assert.deepEqual(seen, ["0", "1", "2", "3"]);
});

void test("an extended relay limit is never retried early and an aborted wait stops the read", async () => {
  const url = "https://example.test/evses";
  const longLimit = withRelayBackoff(() => Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "3600" } })),
    () => Promise.reject(new Error("a delay beyond the worker deadline must be deferred")));
  assert.equal((await longLimit(url)).status, 429);
  const limited = withRelayBackoff(() => Promise.resolve(new Response(null, { status: 429 })));
  await assert.rejects(limited(url, { signal: AbortSignal.abort() }), { name: "AbortError" });
});

void test("new operator relays count individual licensed German EVSEs and preserve conflicting or stale status", async () => {
  for (const { provider, uid, license, contributor, operator } of addedSources) {
    const metadata = { ...source, uid, attribution_contributor: contributor, attribution_license: license };
    const id = (number: number) => ["DE", operator, "E" + number].join("*");
    const eco = provider === "ionity_ecomovement";
    const items = [relayRow(id(1)), ...(!eco ? [relayRow(id(1))] : []), relayRow(id(2), "CHARGING"),
      relayRow(id(3), "AVAILABLE"), relayRow(id(3), "CHARGING"), relayRow(id(4), "AVAILABLE", -301),
      relayRow("DE*ABC*E1")];
    const feed = await downloadGermanLiveFeed(provider, { now: () => now, fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.host, "api.mobidata-bw.de");
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [metadata] }));
      assert.equal(url.searchParams.get("source_uid"), uid);
      if (provider === "ionity_ecomovement") {
        assert.equal(url.searchParams.has("operator_name"), false);
        assert.equal(url.searchParams.get("country"), "DEU");
        return Promise.resolve(json({ items: [{ id: "1", source: uid, operator: { name: "IONITY" }, publish: true,
          country: "DEU", charging_pool: [{ evses: items }] }], total_count: 1 }));
      }
      assert.equal(url.searchParams.has("last_updated_since"), false);
      return Promise.resolve(json({ items, total_count: items.length, next_offset: null }));
    } });
    assert.equal(feed.kind, "snapshot");
    assert.deepEqual(feed.observations.map(row => [row.nativeIdentity, row.state]),
      [...(eco ? [["DE*ABC*E1", "available"]] : []), [id(1), "available"], [id(2), "occupied"], [id(3), "unknown"], [id(4), "available"]]);
    assert.equal(feed.quarantineCount, provider === "ionity_ecomovement" ? 1 : 2);
    for (const row of feed.observations) {
      assert.equal(row.sourceReference.providerId, provider);
      assert.equal(row.sourceReference.qualityTier, provider === "ionity_ecomovement" ? "open_data" : "operator");
      assert.equal(row.observedAt, row.nativeIdentity === id(4) ? time(-301) : time(-20));
      assert.equal(row.sourceReference.verifiedSiteInventory, undefined);
    }
  }
});

void test("new relays reject changed licensing, contributor, duplicates, unhealthy transmission or invalid clocks before reading status", async () => {
  for (const { provider, uid, license, contributor } of addedSources) {
    const meta = { ...source, uid, attribution_license: license, attribution_contributor: contributor };
    for (const items of [[{ ...meta, attribution_license: null }], [{ ...meta, attribution_contributor: null }],
      [meta, meta], [{ ...meta, realtime_error_count: 1 }], [{ ...meta, realtime_data_updated_at: time(1) }],
      [{ ...meta, realtime_data_updated_at: "invalid" }], [{ ...meta, realtime_data_updated_at: "2026-02-31T12:00:00Z" }]]) {
      const calls: string[] = [];
      await assert.rejects(downloadGermanLiveFeed(provider, { now: () => now, fetchImplementation: input => {
        calls.push(new URL(input instanceof Request ? input.url : input).href);
        return Promise.resolve(json({ items }));
      } }));
      assert.deepEqual(calls, ["https://api.mobidata-bw.de/ocpdb/api/public/v1/sources"]);
    }
  }
});

void test("a healthy quiet source returns its full reported state or authoritative empty inventory", async () => {
  const metadata = { ...source, uid: "datex2_enbw", attribution_contributor: "EnBW AG", attribution_license: "cc-by/4.0",
    realtime_data_updated_at: time(-86_550) };
  for (const items of [[], [relayRow("DE*EBW*E1", "AVAILABLE", -10 * 86_400)]]) {
    const feed = await downloadGermanLiveFeed("enbw", { now: () => now, fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [metadata] }));
      return Promise.resolve(json({ items, total_count: items.length }));
    } });
    assert.equal(feed.kind, "snapshot"); assert.equal(feed.observedAt, time(-86_550));
    assert.deepEqual(feed.observations.map(row => [row.state, row.observedAt]), items.length ? [["available", time(-10 * 86_400)]] : []);
  }
});

void test("a proven baseline requests deltas with overlap, preserves removal time, and reconciles the complete source daily", async () => {
  for (const [full, kind] of [[-60, "delta"], [-87_000, "snapshot"]] as const) {
    const sourceRow = { ...source, uid: "datex2_tesla" };
    const row = { ...relayRow("DE*TSL*E1", "AVAILABLE", -86_000), presence: "REMOVED", last_updated: time(-26) };
    const feed = await downloadGermanLiveFeed("tesla_de", { now: () => now, cursor: { fullFetchedAt: time(full), lastFetchedAt: time(-30) },
      fetchImplementation: input => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [sourceRow] }));
        assert.equal(url.searchParams.get("last_updated_since"), kind === "delta" ? time(-150) : null);
        return Promise.resolve(json({ items: [row], total_count: 1 }));
      } });
    assert.equal(feed.kind, kind); assert.equal(feed.relayCursorAt, time(0));
    assert.deepEqual(feed.siteInventories, kind === "delta" ? undefined : []);
    assert.deepEqual(feed.observations.map(r => [r.state, r.observedAt, r.sourceReference.removed]), [["unknown", time(-26), true]]);
  }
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
    [["DEABCE2", "out_of_service", time(-10)], ["DEABCE3", "reserved", time(-301)], ["DEMUCECO110674", "occupied", time(-7)]]);
  assert.equal(feed.observations[0]?.sourceReference.qualityTier, "operator");
  assert.match(feed.observations[0]?.sourceReference.sourceUrl ?? "", /980862594474274816/u);
  assert.throws(() => readGermanDatex("tesla_de", payload, time(0)), /publisher/u);
  const tesla = packet([datexPoint("DE*TSL*E0NSC3C", "available", { operationStatus: { value: "inOperation" }, lastUpdated: time(-8) })], "DE-NAP-TSL");
  assert.equal(readGermanDatex("tesla_de", tesla, time(0)).observations[0]?.state, "available");
  assert.throws(() => readGermanDatex("tesla_de", packet([datexPoint("DE*ABC*E1", "available")], "DE-NAP-TSL"), time(0)), /Invalid DATEX/u);
  assert.equal(readGermanDatex("chargecloud", packet([], undefined, -86500), time(0)).observedAt, time(-86500));
  assert.throws(() => readGermanDatex("chargecloud", packet([], undefined, 10), time(0)), /future/u);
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

void test("relay follows fixed-source numeric offsets and rejects gaps, duplicate relay IDs and changing totals", async () => {
  const base = new URL("https://example.test/evses?source_uid=datex2_enbw");
  const run = async (second: unknown) => {
    const ids: string[] = [];
    await readRelayPages(base, 2, input => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, base.origin); assert.equal(url.searchParams.get("source_uid"), "datex2_enbw");
      const first = { items: [{ uid: "1" }, { uid: "2" }], total_count: 3, next_offset: 2, next_path: "https://example.invalid" };
      return Promise.resolve(json(url.searchParams.get("offset") === "0" ? first : second));
    }, AbortSignal.timeout(1000), () => {}, row => ids.push((row as { uid: string }).uid));
    return ids;
  };
  assert.deepEqual(await run({ items: [{ uid: "3" }], total_count: 3 }), ["1", "2", "3"]);
  for (const page of [{ items: [], total_count: 3 }, { items: [{ uid: "2" }], total_count: 3 },
    { items: [{ uid: "3" }, { uid: "4" }], total_count: 4 }]) await assert.rejects(run(page));
});

void test("unhealthy relay or incomplete pages fall back to the same operator without publishing partial pages", async () => {
  for (const reason of ["offline", "unlicensed", "clock", "partial"] as const) {
    const requests: string[] = [];
    const feed = await downloadGermanLiveFeed("chargecloud", { now: () => now, fetchImplementation: (input) => {
      const url = new URL(input instanceof Request ? input.url : input); requests.push(url.href);
      if (url.hostname === "mobilithek.info") {
        assert.match(url.pathname, /980862594474274816\/file\/noauth$/u);
        return Promise.resolve(new Response(gzipSync(JSON.stringify(packet([datexPoint("DE*ABC*E9", "reserved")]))),
          { headers: { "content-type": "application/octet-stream" } }));
      }
      if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [{ ...source,
        attribution_license: reason === "unlicensed" ? null : "cc-zero", realtime_error_count: reason === "offline" ? 1 : 0, realtime_data_updated_at: time(reason === "clock" ? 60 : -3) }] }));
      // A server-supplied path must never become an arbitrary follow-up request.
      return Promise.resolve(json({ items: [relayRow("DE*ABC*E1")], total_count: 2, next_offset: 8, next_path: "https://example.test/" }));
    } });
    // Both the combined inventory probe and the ordinary flat relay reject malformed pagination.
    assert.equal(requests.length, reason === "partial" ? 5 : 2);
    assert.equal(feed.kind, "delta");
    assert.deepEqual(feed.siteInventories, []);
    assert.deepEqual(feed.observations.map(row => row.providerEVSEKey), ["DEABCE9"]);
  }
  await assert.rejects(downloadGermanLiveFeed("tesla_de", { now: () => now,
    fetchImplementation: () => Promise.resolve(new Response("", { status: 503 })) }), /rejected/u);
});

void test("status-only DATEX keeps the last verified relay baseline through an outage without extending it", async () => {
  const baseline = { fullFetchedAt: time(-300), lastFetchedAt: time(-120), siteInventoryObservedAt: source.static_data_updated_at };
  for (const [problem, retain] of [
    ["transport", true], ["dynamic", true], ["license", false], ["static", false], ["revision", false], ["age", false],
  ] as const) {
    const revision = problem === "age" ? time(-49 * 3600) : baseline.siteInventoryObservedAt;
    const feed = await downloadGermanLiveFeed("chargecloud", { cursor: { ...baseline, siteInventoryObservedAt: revision },
      now: () => now, fetchImplementation: input => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname === "mobilithek.info") return Promise.resolve(json(packet([datexPoint("DE*ABC*E9", "reserved")])));
        assert.ok(url.pathname.endsWith("/sources"), "no extra catalogue or EVSE page");
        if (problem === "transport") return Promise.resolve(new Response(null, { status: 503 }));
        return Promise.resolve(json({ items: [{ ...source, realtime_error_count: 1, static_error_count: Number(problem === "static"),
          attribution_license: problem === "license" ? null : "cc-zero",
          static_data_updated_at: problem === "revision" ? time(-1800) : revision }] }));
      } });
    assert.equal(feed.observations[0]?.state, "reserved");
    assert.deepEqual(feed.siteInventories, retain ? undefined : [], problem);
    assert.equal(feed.retainedRelayFullAt, retain ? baseline.fullFetchedAt : undefined, problem);
    assert.equal(feed.relayCursorAt, undefined);
  }
});

void test("partial DATEX snapshots cannot delete omitted EVSEs and withdrawals override closures", () => {
  const payload = packet([datexPoint("DE*ABC*E1", "removed", { lastUpdated: time(-90), isAvailable: false })]);
  payload.messageContainer.exchangeInformation.exchangeContext.codedExchangeProtocol.value = "snapshotPush";
  const feed = readGermanDatex("chargecloud", payload, time(0));
  assert.equal(feed.kind, "snapshot");
  assert.deepEqual(feed.observations.map(row => [row.state, row.observedAt, row.sourceReference.removed]), [["unknown", time(-90), true]]);
  const station = payload.messageContainer.payload[0]!.aegiEnergyInfrastructureStatusPublication.energyInfrastructureSiteStatus[0]!.energyInfrastructureStationStatus[0]!;
  Object.assign(station, { refillPointStatus: [datexPoint("DE*ABC*E1", "available", { lastUpdated: time(30) })] });
  assert.throws(() => readGermanDatex("chargecloud", payload, time(0)), /future/u);
  Object.assign(station, { refillPointStatus: undefined });
  assert.throws(() => readGermanDatex("chargecloud", payload, time(0)), /list/u);
});

void test("EnBW recovers a missing directory on demand with one verified location pass and no full EVSE pass", async () => {
  const metadata = { ...source, uid: "datex2_enbw", attribution_contributor: "EnBW AG", attribution_license: "cc-by/4.0" };
  const points = [1, 2].map(n => ({ ...relayRow("DE*EBW*E90909*" + n), uid: "e" + n,
    connectors: [{ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: 300000 }] }));
  const site = { id: "909090", original_id: "example-plant", source: metadata.uid, country: "DEU", publish: true,
    operator: { name: "ENBW" }, address: "Beispielweg 5", city: "Friedberg", postal_code: "86316",
    coordinates: { latitude: 48.4, longitude: 10.95 }, charging_pool: [{ evses: points }] };
  for (const age of [299, 300]) {
    const calls: string[] = [], events: unknown[] = [];
    const result = await downloadGermanLiveFeed("enbw", { now: () => now,
      cursor: { fullFetchedAt: time(-400), lastFetchedAt: time(-80) }, unconfirmedCatalogAt: time(-age),
      reportInventory: event => events.push(event),
      fetchImplementation: input => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/sources")) return Promise.resolve(json({ items: [metadata] }));
        // The independently reviewed EnBW installation is rechecked on status deltas.
        if (url.searchParams.has("location_id")) return Promise.resolve(json({ total_count: 0, items: [] }));
        if (url.pathname.endsWith("/locations")) {
          calls.push("locations");
          return Promise.resolve(json({ total_count: 1, items: [site] }));
        }
        if (url.searchParams.get("limit") === "1") {
          calls.push("anchor");
          return Promise.resolve(json({ total_count: 2, next_offset: 1, items: [points[0]] }));
        }
        calls.push(url.searchParams.has("last_updated_since") ? "delta" : "full");
        return Promise.resolve(json({ total_count: 0, items: [] }));
      },
    });
    if (age === 299) {
      assert.deepEqual(calls, ["delta"]);
      assert.equal(result.kind, "delta");
      assert.deepEqual(events, []);
    } else {
      assert.deepEqual(calls, ["anchor", "locations", "anchor"]);
      assert.equal(result.kind, "snapshot");
      assert.equal(result.siteInventories?.[0]?.points.length, 2);
      assert.equal(result.observations.length, 2);
      assert.equal(events.length, 1);
      assert.match(JSON.stringify(events), /"inventoryCount":1/u);
      assert.doesNotMatch(JSON.stringify(events), /Beispielweg|Friedberg|90909|https|EBW/u);
    }
  }
});
