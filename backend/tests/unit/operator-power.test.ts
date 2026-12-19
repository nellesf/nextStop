import assert from "node:assert/strict";
import test from "node:test";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { NormalizedChargingLocation as Location, NormalizedChargingPoint as Point } from "../../src/domain/normalized-charging.js";
import { resolveOperatorPower, type OperatorPowerSite } from "../../src/domain/operator-power.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { blockUnresolvedKeys } from "../../src/providers/bundesnetzagentur/unresolved-keys.js";
import { registerCCS as ccs } from "../../src/providers/viafrei/reviewed-site-addresses.js";

const now = new Date("2026-12-19T08:00:00Z");
const key = "DEEBWE990001";
const source = { providerId: bundesnetzagenturDescriptor.id, sourceRecordId: "1234567", qualityTier: "authority" as const,
  observedAt: "2026-12-10T00:00:00Z", fetchedAt: "2026-12-11T00:00:00Z", contentHash: "a".repeat(64) };
const plug = (maximumPowerKW: number, sourceValue = ccs) => ({ sourceValue, maximumPowerKW });
const point: Point = {
  id: "point", nativeIdentity: "DE*EBW*E990001", providerEVSEKey: key, canonicalEVSEIdentity: key, identityDecision: "exact",
  connectors: [plug(300)], maximumPowerKW: 300, availability: { state: "unknown", isLive: false }, sourceReference: source,
};
const location: Location = {
  id: "location", name: "Test", operatorName: "EnBW mobility+ AG und Co.KG", active: true, sourceReference: source,
  coordinate: { latitude: 52.15, longitude: 9.95 }, address: { postalCode: "31135" }, chargingPoints: [point],
};
const outlet = { evseKey: key, powerKW: 150, connector: ccs };
const site: GermanSiteInventory = {
  providerId: "enbw", locationId: "site", nativeSiteId: "1234", operatorName: "ENBW", postalCode: "31135",
  address: "Teststraße", city: "Hildesheim", ...location.coordinate, points: [outlet],
  sourceUrl: "https://example.org/site", observedAt: "2026-12-19T06:00:00Z", fetchedAt: "2026-12-19T07:00:00Z",
  contentHash: "b".repeat(64),
};
const resolve = (sites: (GermanSiteInventory | OperatorPowerSite)[], locations = [location], blocked: string[] = []) =>
  resolveOperatorPower(locations, sites, new Set(blocked), source.providerId, now);

void test("quarantine, unparsed slots and a second mention within a cable list block an otherwise exact match", () => {
  const blocked = new Set<string>();
  const record = { "EVSE-ID1": point.nativeIdentity };
  blockUnresolvedKeys(record, blocked, [point]);
  assert.equal(blocked.size, 0);
  blockUnresolvedKeys(record, blocked);
  assert.ok(blocked.has(key));
  blocked.clear();
  blockUnresolvedKeys({ ...record, "EVSE-ID6": "DE*EBW*E000001\n" + point.nativeIdentity }, blocked, [point]);
  assert.ok(blocked.has(key));
  assert.ok(blocked.has("DEEBWE000001"));
});

void test("an exact issuer and EVSE can lower or raise power without replacing identity, status or register evidence", () => {
  for (const powerKW of [150, 400]) {
    const result = resolve([{ ...site, points: [{ ...outlet, powerKW }] }]);
    assert.deepEqual(result.get(point.id), {
      ...point, maximumPowerKW: powerKW, connectors: [plug(powerKW)],
      sourceReference: { ...source, operatorPower: {
        providerId: site.providerId, sourceRecordId: site.locationId, sourceUrl: site.sourceUrl, qualityTier: "operator",
        observedAt: site.observedAt, fetchedAt: site.fetchedAt, contentHash: site.contentHash, evseKey: key,
        originalPowerKW: 300, originalConnectors: [plug(300)], maximumPowerKW: powerKW,
      } },
    });
  }
  assert.equal(point.maximumPowerKW, 300);
  assert.equal(resolve([{ ...site, points: [{ ...outlet, powerKW: 300 }] }]).size, 0);
});

void test("duplicate, quarantined, unresolved and inconsistent EVSE claims veto a correction", () => {
  assert.equal(resolve([site], [location], [key]).size, 0);
  assert.equal(resolve([site, { ...site, locationId: "other", longitude: 10 }]).size, 0);
  assert.equal(resolve([site], [location, { ...location, active: false, id: "inactive" }]).size, 0);
  const changes: Partial<Point>[] = [
    { identityDecision: "unresolved" }, { nativeIdentity: "DE/EBW/E990001" }, { nativeIdentity: key + "X" },
    { canonicalEVSEIdentity: key + "X" }, { providerEVSEKey: key + "X" }, { sourceReference: { ...source, sourceRecordId: "other" } },
    { sourceReference: { ...source, confirmedAlternateCableKey: key + "X" } },
  ];
  for (const change of changes) assert.equal(resolve([site], [{ ...location, chargingPoints: [{ ...point, ...change }] }]).size, 0, JSON.stringify(change));
});

void test("operator, pin, postal code, publication order and provenance must independently agree", () => {
  const changes: Partial<GermanSiteInventory>[] = [
    { operatorName: "Other" }, { providerId: "chargecloud" }, { latitude: 52.152 }, { postalCode: "31134" },
    { observedAt: "2026-12-09T23:59:59Z" }, { observedAt: "invalid" }, { fetchedAt: "2026-12-19T05:59:59Z" },
    { fetchedAt: "2026-12-19T08:00:01Z" }, { sourceUrl: "http://example.org" }, { contentHash: "invalid" },
  ];
  for (const change of changes) assert.equal(resolve([{ ...site, ...change }]).size, 0, JSON.stringify(change));
});

void test("match every socket by standard and preserve register order on a multi-connector EVSE", () => {
  const cha = plug(50, "DC CHAdeMO");
  const both = [{ ...location, chargingPoints: [{ ...point, connectors: [plug(300), cha] }] }];
  const multi = (connectors: ReturnType<typeof plug>[]) => ({ ...site, points: [{ evseKey: key, powerKW: 400, connectors }] });
  assert.deepEqual(resolve([multi([cha, plug(400)])], both).get(point.id)?.connectors, [plug(400), cha]);
  assert.equal(resolve([site], both).size, 0);
  for (const plugs of [[cha, plug(300)], [cha, plug(400, "other")], [plug(400), plug(400)], [plug(400), plug(0, "DC CHAdeMO")]]) {
    assert.equal(resolve([multi(plugs)], both).size, 0, JSON.stringify(plugs));
  }
});

void test("eRound additionally requires the exact register installation", () => {
  const eround: OperatorPowerSite = { ...site, providerId: "eround", operatorName: location.operatorName, points: [outlet] };
  assert.equal(resolve([eround]).size, 0);
  assert.equal(resolve([{ ...eround, installationId: "1234568" }]).size, 0);
  const edited = resolve([{ ...eround, installationId: source.sourceRecordId }]).get(point.id);
  assert.equal(edited?.sourceReference.operatorPower?.installationId, source.sourceRecordId);
  assert.equal(edited?.maximumPowerKW, 150);
});
