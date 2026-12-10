import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { StaticProviderRecordResult } from "../../src/application/static-projection-importer.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { distinguishMeteredPairs, meteredPairInventoryFingerprint, meteredPairSites } from "../../src/providers/viafrei/eround-metered-pairs.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";
import { buildPassengerCarChargingProjection } from "../../src/domain/passenger-car-charging-projection.js";

const now = new Date("2026-12-10T09:00:00Z");
const sites = meteredPairSites(now);
const original = [];
for await (const record of readBundesnetzagenturCSV({
  filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/eround-metered-pairs.csv", import.meta.url)),
  observedAt: "2026-11-12T00:00:00Z", fetchedAt: now.toISOString(),
})) {
  assert.equal(record.kind, "observation");
  original.push(record);
}
const records = original;
const offenburg = records.find(r => r.observation.location.address.city === "Offenburg")!;
const { rawPayload: raw, location } = offenburg.observation;
const source = sites.get("1011472")!;
const changed = (overrides: Partial<NormalizedLocationObservation>): typeof offenburg =>
  ({ kind: "observation", observation: { ...offenburg.observation, ...overrides } });
const quarantine = (rawPayload: Record<string, unknown>, sourceRecordId = "999"): StaticProviderRecordResult =>
  ({ kind: "quarantine", rawPayload, quarantine: { sourceRecordId, issueCodes: ["bad_row"], rowNumber: 1 } });
const pair = (row: StaticProviderRecordResult) => row.kind === "observation" && row.observation.location.chargingPoints[0]?.sourceReference.eroundMeteredPair;

await test("three original two-meter installations supply only their complete outlet group", () => {
  const result = distinguishMeteredPairs(records, sites, [], []);
  assert.equal(result.length, 3);
  assert.deepEqual(buildPassengerCarChargingProjection(records.map(r => r.observation.location)).parks.map(r => r.chargingPointCount), [1, 1, 1]);
  const locations = result.map((r, i) => {
    assert.equal(r.kind, "observation");
    assert.equal(r.observation.rawPayload, records[i]!.observation.rawPayload);
    const [a, b] = r.observation.location.chargingPoints;
    assert.ok(a && b && a.id !== b.id);
    assert.ok(a.nativeIdentity && a.nativeIdentity === b.nativeIdentity);
    assert.ok(!a.canonicalEVSEIdentity && !b.canonicalEVSEIdentity && !a.providerEVSEKey && !b.providerEVSEKey);
    assert.equal(a.identityDecision, "unresolved");
    assert.deepEqual(a.sourceReference.eroundMeteredPair, b.sourceReference.eroundMeteredPair);
    const proof = a.sourceReference.eroundMeteredPair!;
    assert.equal(new Set(proof.meterKeyHashes).size, 2);
    assert.equal(new Set(proof.sourceEVSEKeys).size, 2);
    assert.ok(proof.sourceEVSEKeys.includes(proof.registerEVSEKey));
    return r.observation.location;
  });
  assert.deepEqual(buildPassengerCarChargingProjection(locations).parks.map(p => p.chargingPointCount), [2, 2, 2]);
});

await test("incomplete or conflicting register equipment and cryptographic keys cannot separate slots", () => {
  const base64 = String(raw["Public Key1"]);
  const mutations: Partial<NormalizedLocationObservation>[] = [
    { rawPayload: { ...raw, "Public Key2": Buffer.from(base64, "base64").toString("hex") } },
    { rawPayload: { ...raw, "Public Key1": "not-a-meter-key" } },
    { rawPayload: { ...raw, "Public Key2": Buffer.concat([Buffer.from(base64, "base64"), Buffer.alloc(1)]).toString("base64") } },
    { rawPayload: { ...raw, "EVSE-ID3": "DE*CC2*EXTRA3" } },
    { rawPayload: { ...raw, "Nennleistung Stecker1": "200,99" } },
    { location: { ...location, active: false } },
    { location: { ...location, address: { ...location.address, postalCode: "00000" } } },
    { location: { ...location, coordinate: { ...location.coordinate, latitude: location.coordinate.latitude + 0.000001 } } },
    { location: { ...location, operatorName: location.operatorName + " II" } },
    { location: { ...location, chargingPoints: location.chargingPoints.map(p => ({ ...p, connectors: [...p.connectors, ...p.connectors] })) } },
  ];
  for (const mutation of mutations) {
    const row = changed(mutation);
    assert.equal(distinguishMeteredPairs([row], sites, [], [])[0], row);
  }
  assert.equal(distinguishMeteredPairs([offenburg], new Map(), [], [])[0], offenburg);
});

await test("reject national duplicate identifiers, inactive neighbours, quarantines and unknown claims", () => {
  const otherCity = records.find(r => r !== offenburg)!;
  const other = (field: string, value: unknown) => ({
    ...otherCity, observation: {
      ...otherCity.observation,
      rawPayload: { ...otherCity.observation.rawPayload, [field]: value }
    }
  });
  const neighbour = changed({ rawPayload: {}, location: { ...location, active: false, sourceReference: { ...location.sourceReference, sourceRecordId: "999" } } });
  const existing = String(raw["Public Key1"]);
  const key2 = source.stations[0]!.points[1]!.evse;
  for (const conflict of [offenburg, other("EVSE-ID3", key2), other("EVSE-ID4", "other | " + key2),
    other("Public Key3", Buffer.from(existing, "base64").toString("hex")), neighbour,
    quarantine({ "EVSE-ID1": key2 }), quarantine({ "Public Key2": existing }),
    quarantine({ "Public Key4": "invalid; " + existing }), quarantine({}, source.stations[0]!.id),
    quarantine({ Betreiber: "Comfortcharge GmbH" }), quarantine({ Betreiber: "unknown", Breitengrad: raw.Breitengrad, Längengrad: raw.Längengrad })]) {
    assert.equal(distinguishMeteredPairs([offenburg, conflict], sites, [], [])[0], offenburg);
  }
  assert.equal(distinguishMeteredPairs([offenburg], sites, [], [{
    providerId: "ionity_ecomovement", locationId: "unknown",
    operatorNames: [], latitude: null, longitude: null
  }])[0], offenburg);
  assert.ok(pair(distinguishMeteredPairs([offenburg, quarantine({ Betreiber: "Other legal party" })], sites, [], [])[0]!));
});

await test("foreign publisher keys or incomplete nearby inventories prevent accepting the eRound pair", () => {
  const station = source.stations[0]!;
  const publisher: GermanSiteInventory = {
    providerId: "ionity_ecomovement", locationId: "9", nativeSiteId: "other", postalCode: source.postalCode,
    city: source.city, address: source.street, operatorName: source.operator, ...location.coordinate,
    observedAt: now.toISOString(), fetchedAt: now.toISOString(), contentHash: "1".repeat(64), sourceUrl: "https://example.test/9",
    points: station.points.map(p => ({ evseKey: p.evse, powerKW: p.kw, connector: registerCCS }))
  };
  for (const conflict of [{ ...publisher, operatorName: "Other owner" }, { ...publisher, latitude: 51, longitude: 10 },
  { ...publisher, points: publisher.points.slice(1) }, { ...publisher, points: publisher.points.map(p => ({ ...p, powerKW: 400 })) }]) {
    assert.equal(distinguishMeteredPairs([offenburg], sites, [conflict], [])[0], offenburg);
  }
  assert.ok(pair(distinguishMeteredPairs([offenburg], sites, [publisher], [{
    providerId: publisher.providerId, locationId: publisher.locationId, operatorNames: [source.operator], ...location.coordinate
  }])[0]!));
});

await test("a replacement catalogue retires absent, competing and unverified sites for a normal rebuild", async () => {
  const snapshot = JSON.parse(await readFile(new URL("../../src/providers/viafrei/eround-directory.generated.json", import.meta.url), "utf8")) as { sourceSHA256: string };
  const version = new Date("2026-12-10T04:00:00Z");
  const valid = { verifiedVersion: version, knownVersion: version, seedHash: snapshot.sourceSHA256, bodyHash: snapshot.sourceSHA256, neighbours: { [source.id]: [] } };
  assert.ok(meteredPairSites(now, valid).has("1011472"));
  assert.ok(meteredPairSites(now, { ...valid, bodyHash: "a".repeat(64), neighbours: { [source.id]: [], ["metered-pair:" + source.id]: [] } }).has("1011472"));
  for (const bad of [{ ...valid, bodyHash: "a".repeat(64) }, { ...valid, seedHash: "0".repeat(64) }, { ...valid, verifiedVersion: null }, { ...valid, neighbours: {} },
  { ...valid, neighbours: { [source.id]: [location.coordinate] } }]) {
    const updated = meteredPairSites(now, bad);
    assert.ok(!updated.has("1011472"));
    assert.notEqual(meteredPairInventoryFingerprint(updated), meteredPairInventoryFingerprint(sites));
  }
  assert.equal(meteredPairSites(new Date("2026-01-01")).size, 0);
});
