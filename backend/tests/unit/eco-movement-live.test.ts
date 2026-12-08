import assert from "node:assert/strict";
import test from "node:test";
import type { GermanLiveCursor } from "../../src/domain/live-provider.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";

const clock = new Date("2026-12-08T10:21:30Z");
const before = (seconds: number) => new Date(+clock - seconds * 1000).toISOString();
const source = { uid: "datex2_ecomovement", attribution_license: "cc-by/4.0", attribution_contributor: "Eco-Movement",
  realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: before(20),
  static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: before(200) };

function point(uid: string, id: string, status = "AVAILABLE") {
  return { uid, evse_id: id, presence: "PRESENT", status, status_last_updated: before(50), last_updated: before(40),
    connectors: [{ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: 300000 }] };
}

function site(id: string, name: string, points: readonly ReturnType<typeof point>[], country = "DEU", publish = true) {
  return { id, original_id: "native-" + id, source: source.uid, country, publish, operator: { name },
    address: "Hauptstraße " + id, city: "Ingolstadt", postal_code: "85049", coordinates: { latitude: 48.76, longitude: 11.42 },
    charging_pool: [{ evses: points }] };
}

function read(items: readonly unknown[], cursor?: GermanLiveCursor, changedInventory = false) {
  let metadataCalls = 0;
  const calls: URL[] = [];
  const feed = downloadGermanLiveFeed("ionity_ecomovement", { now: () => clock, ...(cursor ? { cursor } : {}), fetchImplementation: input => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.pathname.endsWith("/sources")) return Promise.resolve(Response.json({ items: [{ ...source,
      static_data_updated_at: changedInventory && metadataCalls++ > 0 ? before(5) : source.static_data_updated_at }] }));
    if (/\/locations\/\d+$/u.test(url.pathname)) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(Response.json({ total_count: items.length, next_offset: null, items }));
  } });
  return { calls, feed };
}

void test("Eco-Movement snapshots enumerate published German locations across all operators and issuer countries", async () => {
  const { calls, feed } = read([site("1", "IONITY", [point("11", "DE*IOY*E1")]),
    site("2", "Fastned", [point("21", "DE*FAS*E2", "CHARGING")]),
    site("3", "An additional operator", [point("31", "AT*HTB*E3"), point("32", "CH*ECU*E4", "RESERVED")]),
    site("4", "Hidden", [point("41", "DE*ABC*E5")], "DEU", false),
    site("5", "Foreign", [point("51", "DE*ABC*E6")], "AUT")],
  { fullFetchedAt: before(120), lastFetchedAt: before(60) }); // Old IONITY-only scope
  const snapshot = await feed;
  assert.equal(snapshot.kind, "snapshot");
  const queries = calls.filter(url => !url.pathname.endsWith("/sources"));
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.pathname, /\/locations$/u);
  assert.equal(queries[0]!.searchParams.get("country"), "DEU");
  assert.equal(queries[0]!.searchParams.get("source_uid"), source.uid);
  assert.equal(queries[0]!.searchParams.has("operator_name"), false);
  assert.deepEqual(snapshot.observations.map(row => [row.providerEVSEKey, row.state, row.sourceReference.relayEVSEUid]), [
    ["ATHTBE3", "available", "31"], ["CHECUE4", "reserved", "32"], ["DEFASE2", "occupied", "21"], ["DEIOYE1", "available", "11"],
  ]);
  assert.deepEqual(snapshot.siteInventories?.map(s => s.operatorName), ["IONITY", "Fastned", "An additional operator"]);
  assert.equal(snapshot.quarantineCount, 0);
});

void test("unusable keys and competing relay rows cannot bind status to the wrong German EVSE", async () => {
  const { feed } = read([site("1", "A", [point("11", "DE*KDL*E1")]),
    site("2", "B", [point("21", "DE*KDL*E1")]), site("3", "C", [point("31", "local-uuid")]),
    site("4", "D", [point("41", "DE*FAS*E9")])]);
  const snapshot = await feed;
  assert.deepEqual(snapshot.observations.map(row => [row.providerEVSEKey, row.state, row.sourceReference.relayEVSEUid]), [
    ["DEFASE9", "available", "41"], ["DEKDLE1", "unknown", undefined],
  ]);
  assert.equal(snapshot.observations[1]?.sourceReference.conflictingObservations?.length, 2);
  assert.equal(snapshot.quarantineCount, 2);
  assert.deepEqual(snapshot.siteInventories?.map(s => s.operatorName), ["D"]);
});

void test("Eco-Movement status deltas accept only identifier pairs proven by the active German location snapshot", async () => {
  const cursor = { fullFetchedAt: before(120), lastFetchedAt: before(60), siteInventoryObservedAt: source.static_data_updated_at,
    ecoMovementEVSEKeys: new Map([["11", "ATHTBE3"], ["12", "DEABCE1"]]) };
  const { calls, feed } = read([point("11", "AT*HTB*E3", "CHARGING"), point("88", "AT*HTB*E3", "AVAILABLE"),
    point("99", "DE*ABC*E99")], cursor);
  const delta = await feed;
  assert.equal(delta.kind, "delta");
  assert.equal(delta.siteInventories, undefined);
  const changes = calls.find(url => url.pathname.endsWith("/evses"));
  assert.ok(changes);
  assert.equal(changes.searchParams.get("last_updated_since"), before(180));
  assert.equal(changes.searchParams.get("source_uid"), source.uid);
  assert.deepEqual(delta.observations.map(row => [row.providerEVSEKey, row.state, row.sourceReference.relayEVSEUid]), [["ATHTBE3", "occupied", "11"]]);
  const withdrawn = await read([{ ...point("12", "DE*ABC*E1"), presence: "REMOVED", last_updated: before(25) }], cursor).feed;
  assert.deepEqual(withdrawn.observations.map(row => [row.providerEVSEKey, row.state, row.observedAt, row.sourceReference.removed]),
    [["DEABCE1", "unknown", before(25), true]]);
  await assert.rejects(read([point("11", "AT*HTB*E4")], cursor).feed, /identity changed/u);
  await assert.rejects(read([point("11", "AT*HTB*E3")], cursor, true).feed, /inventory changed/u);
  const fresh = await read([site("1", "New operator", [point("22", "DE*ABC*E2")])],
    { ...cursor, siteInventoryObservedAt: before(300) }).feed;
  assert.equal(fresh.kind, "snapshot");
  assert.equal(fresh.observations[0]?.providerEVSEKey, "DEABCE2");
});

void test("an unsteady Eco-Movement inventory or duplicate nested relay UID never replaces the full baseline", async () => {
  const first = site("1", "A", [point("11", "DE*ABC*E1")]);
  await assert.rejects(read([first], undefined, true).feed, /inventory changed/u);
  await assert.rejects(read([first, site("2", "B", [point("11", "DE*DEF*E2")])]).feed, /Ambiguous nested/u);
  await assert.rejects(read([first, site("2", "B", [])]).feed, /Incomplete nested/u);
});
