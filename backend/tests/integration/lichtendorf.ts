import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumChargingPoints, SearchRequest } from "../../src/domain/candidate-search.js";
import type { MotorwayOperatorInventory } from "../../src/domain/motorway-operator-neighbours.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
const provider = "ionity_ecomovement";
const asOf = "2026-12-18T12:08:00.810Z";
const now = new Date("2026-12-21T07:00:00Z");
const hash = "d".repeat(64);

// Public register of 12 November 2026 and Eco-Movement inventories of 17 December.
// Four older southern points sit nearer the northern pin. The northern authority
// address omits the motorway number, while the two E.ON rows identify BAB1.
const site = (locationId: string, nativeSiteId: string, address: string, postalCode: string, city: string,
  latitude: number, longitude: number, contentHash: string, base: number): MotorwayOperatorInventory => ({
  providerId: provider, locationId, nativeSiteId, operatorName: "IONITY", address, postalCode, city, latitude, longitude,
  points: Array.from({ length: 6 }, (_, index) => ({
    evseKey: "DEIOYE" + String(base + index), powerKW: 350, connector: "DC Fahrzeugkupplung Typ Combo 2 (CCS)",
  })),
  contentHash, sourceUrl: "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/" + locationId,
  observedAt: "2026-12-17T06:14:37Z", fetchedAt: asOf, geographicUnique: true, hasNeighbourhoodReceipt: true,
});
const north = site("325949", "IONITY-235", "Römerstraße 28", "44289", "Dortmund", 51.468319, 7.594014,
  "048dc52bc3d24b00248a7e3a322124cd9e9c634fe05f6d1041357394b7fbd44d", 206901);
const south = site("327331", "IONITY-236", "Rastanlage Lichtendorf Süd, A1", "58239", "Schwerte", 51.467751, 7.596959,
  "d0cf0c0e5fcf98ca5e08a23666dfceb443354d74d1abb875d4f13fbfb8eb3982", 207001);
const sites = [north, south];
const claims = sites.map(({ locationId, operatorName, latitude, longitude }) => ({
  providerId: provider, locationId, operatorNames: [operatorName], latitude, longitude,
}));

export async function verifyLichtendorf(pool: Pool): Promise<void> {
  const records = [];
  for await (const record of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/lichtendorf.csv", import.meta.url)),
    observedAt: asOf, fetchedAt: asOf,
  })) records.push(record);
  const locations = records.flatMap(r => r.kind === "observation" ? [r.observation.location] : []);
  assert.equal(locations.length, 14);
  const assign = (rows = locations, sources = sites, evidence = claims) =>
    assignMotorwayServiceAreas(rows, sources, register, evidence);
  for (const l of assign(locations.toReversed())) {
    const isNorth = l.address.postalCode === north.postalCode;
    assert.equal(l.motorwaySide?.own.name, "Lichtendorf " + (isNorth ? "Nord" : "Süd"));
    assert.equal(l.motorwaySide.road, "A1");
    assert.equal(l.motorwaySide.own.live?.locationId, isNorth ? north.locationId : south.locationId);
    assert.equal(l.motorwaySide.opposite.live?.locationId, isNorth ? south.locationId : north.locationId);
    assert.equal(l.motorwaySide.own.locationIds.length, 6);
  }
  // With the ordinary distance gates unmet, both signed witnesses and both
  // complete, distinct source inventories are required for this pair.
  const unpaired = (rows: ReturnType<typeof assign>) => rows.every(l => !l.motorwaySide);
  for (const row of locations) assert.ok(unpaired(assign(locations.filter(l => l !== row))));
  assert.ok(unpaired(assign(locations, [])));
  const altered = locations.map(l => l.sourceReference.sourceRecordId === "1039574"
    ? { ...l, address: { ...l.address, street: "Lichtendorf Nord" } } : l);
  assert.ok(unpaired(assign(altered)));
  assert.ok(unpaired(assign(locations.map(l => l.sourceReference.sourceRecordId === "1039574"
    ? { ...l, name: "Lichtendorf Nord" } : l))));
  assert.ok(unpaired(assign(locations.map(l => l.sourceReference.sourceRecordId === "1049664"
    ? { ...l, motorwaySignRoad: "A2" } : l))));
  const remote = locations.find(l => l.sourceReference.sourceRecordId === "1120941")!;
  assert.ok(unpaired(assign([...locations, { ...remote, id: randomUUID(), coordinate: { latitude: 48, longitude: 11 },
    sourceReference: { ...remote.sourceReference, sourceRecordId: "9999999" } }])));
  const claimed = north.points[0]!.evseKey;
  assert.ok(unpaired(assign([...locations, { ...remote, id: randomUUID(), coordinate: { latitude: 48, longitude: 11 },
    operatorName: "Different GmbH", sourceReference: { ...remote.sourceReference, sourceRecordId: "9999998" },
    chargingPoints: [{ ...remote.chargingPoints[0]!, canonicalEVSEIdentity: claimed, providerEVSEKey: claimed }],
  }])));
  for (const source of [
    { ...north, address: "Lichtendorf Süd" }, { ...north, latitude: north.latitude + 0.000001 },
    { ...north, address: "Römerstraße 29" }, { ...north, hasNeighbourhoodReceipt: false },
    { ...north, address: "Lichtendorf Nord A2" }, { ...north, points: north.points.slice(1) },
    { ...north, points: south.points }, { ...north, nativeSiteId: south.nativeSiteId },
  ]) assert.ok(unpaired(assign(locations, [source, south])));
  const extra = { ...claims[0]!, locationId: "third" };
  assert.ok(unpaired(assign(locations, sites, [...claims, extra])));
  assert.ok(unpaired(assign(locations, [...sites, { ...north, locationId: "third" }])));
  // A distinct operator with both directions and roads in its own records
  // needs no other operator and no hand-reviewed site identifiers.
  const renamed = locations.filter(l => l.operatorName === "IONITY GmbH").map(l => ({
    ...l, operatorName: "Example GmbH", sourceReference: { ...l.sourceReference, sourceRecordId: randomUUID() },
    ...(l.motorwayAnchor && { motorwayAnchor: { ...l.motorwayAnchor, road: "A1" } }),
  }));
  const named = sites.map(s => ({ ...s, operatorName: "Example", address: s === north ? "Lichtendorf Nord" : s.address }));
  assert.ok(assign(renamed, named).every(l => l.motorwaySide?.own.live));
  const remoteSouth = renamed.map(l => l.address.postalCode === south.postalCode
    ? { ...l, coordinate: { ...l.coordinate, longitude: l.coordinate.longitude + 0.1 } } : l);
  assert.ok(unpaired(assign(remoteSouth, named.map(s => s.locationId === south.locationId
    ? { ...s, longitude: s.longitude + 0.1 } : s))));

  const client = await pool.connect();
  const jobs: SiteStatusTask[] = [];
  let projectionId: string | undefined;
  try {
    await replaceGermanSiteInventories(client, provider, sites, claims, new Date(asOf));
    await replaceGermanSiteInventories(client, "chargecloud", [], [], new Date(asOf));
    const result = await importStaticProjection(pool, [
      { providerId: register, datasetHash: hash, observedAt: asOf, records },
    ], [], () => now);
    projectionId = result.projectionId;
    assert.equal(result.kind, "published");
    assert.equal(result.counts.parkCount, 2);
    assert.equal(result.counts.campusCount, 2);
    const search = new PostGISCandidateSearch(pool,
      new SignedPaginationCodec("integration-test-signing-key-with-at-least-32-bytes"), () => now);
    const availability = new PostgresCandidateAvailability(pool, {
      enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
    });
    const east: SearchRequest["route"]["coordinates"] = [[7.29545, 51.468], [7.89545, 51.468]];
    for (const [coordinates, name, expected, free] of [
      [east, "Lichtendorf Süd", south, 2], [east.toReversed(), "Lichtendorf Nord", north, 5],
    ] as const) {
      const find = (minimumPowerKW: 50 | 300, minimumChargingPoints: MinimumChargingPoints) => search.search({
        requestId: randomUUID(), route: { type: "LineString", coordinates },
        criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 }, minimumChargingPoints, minimumPowerKW },
      });
      const { candidates } = await find(300, 6);
      assert.deepEqual(candidates.map(c => [c.name, c.chargingPoints]), [[name, 6]]);
      assert.ok(candidates[0]!.oppositeServiceAreaCoordinate);
      assert.deepEqual((await find(50, 8)).candidates.map(c => [c.name, c.chargingPoints]), [[name, 8]]);
      assert.equal((await find(300, 8)).candidates.length, 0);
      const nonce = randomUUID();
      const poll = (): ReturnType<typeof availability.read> => availability.read({
        projectionId: result.projectionId, candidateKind: "campus", minimumPowerKW: 300, nonce,
        germanStatusPolicy: "lastReported", expiresAt: +now + 3_600_000,
      }, [{ id: candidates[0]!.id, operatorNames: ["IONITY GmbH"] }], now);
      const before = jobs.length;
      assert.equal((await poll()).siteRefreshPending, true);
      assert.equal(jobs.length, before + 1);
      const task = jobs.at(-1)!;
      assert.ok(task.providerId === provider && task.locationId === expected.locationId);
      assert.equal(task.inventoryHash, expected.contentHash);
      const points = expected.points.map(({ evseKey }, i) => ({
        providerEVSEKey: evseKey, nativeIdentity: evseKey, state: i < free ? "available" : "occupied",
        observedAt: now.toISOString(), sourceReference: { providerId: provider },
      }));
      await pool.query("INSERT INTO nextstop.site_status_receipts VALUES ($1,$2,$3)",
        [task.receiptKey, new Date(+now + 60_000), { points }]);
      const counts = (await poll()).candidates[0]!.availability;
      assert.deepEqual([counts.total, counts.knownAvailable, counts.knownUnavailable, counts.unknown], [6, free, 6 - free, 0]);
      assert.equal(jobs.length, before + 1);
    }
  } finally {
    client.release();
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    if (projectionId) await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1", [provider]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1", [provider]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [[provider, "chargecloud"]]);
  }
}
