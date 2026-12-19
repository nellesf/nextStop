import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumChargingPoints, SearchRequest } from "../../src/domain/candidate-search.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { reviewedGermanSites, reviewedMotorwaySites } from "../../src/providers/mobilithek/reviewed-sites.js";

const register = bundesnetzagenturDescriptor.id;
const now = new Date("2026-12-10T07:00:00Z");
const asOf = now.toISOString();
const hash = "b".repeat(64);
const east = "Köschinger Forst Ost", west = "Köschinger Forst West";

// Authority IDs, addresses, pins and power values from the November 2026 register.
// Mer 1051461 is within 200 m of both sides even though the IONITY sites are 221 m apart.
function observations(): NormalizedLocationObservation[] {
  function station(sourceRecordId: string, street: string, latitude: number, longitude: number, mer?: number[]): NormalizedLocationObservation {
    const operatorName = mer ? "Mer Germany GmbH" : "IONITY GmbH";
    const sourceReference = { providerId: register, sourceRecordId, qualityTier: "authority" as const,
      observedAt: asOf, fetchedAt: asOf, contentHash: hash };
    return { rawPayload: {}, location: {
      id: stableId("charging-location", [register, sourceRecordId]), name: operatorName, operatorName,
      coordinate: { latitude, longitude }, active: true, sourceReference,
      address: { city: "Hepberg", postalCode: "85120", street, houseNumber: "0" },
      chargingPoints: (mer ?? [350]).map((maximumPowerKW, index) => ({
        id: stableId("charging-point", [register, sourceRecordId, String(index + 1)]),
        identityDecision: "unresolved", maximumPowerKW, sourceReference,
        connectors: [{ sourceValue: maximumPowerKW < 50 ? "AC Typ 2" : "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW }],
        availability: { state: "unknown", isLive: false },
      })),
    } };
  }
  return [
    ...["1039462", "1039463", "1039464", "1039465", "1039726", "1039727"].map(id => station(id, east, 48.836599, 11.472234)),
    ...["1039728", "1039729"].map(id => station(id, west, 48.837085, 11.469313)),
    ...["1039762", "1039763", "1039764", "1039765"].map(id => station(id, west, 48.837071, 11.469323)),
    station("1051870", west + ",An der A9", 48.837615, 11.469131, [50, 43]),
    station("1051461", east, 48.837281, 11.47115, [50, 42]),
    station("1051462", east + " 2", 48.836329, 11.472141, [50, 43]),
    station("1051463", east + " 3", 48.83632, 11.47229, [43, 50]),
  ];
}

export async function verifyReviewedMotorway(pool: Pool): Promise<void> {
  const records = observations().map(observation => ({ kind: "observation" as const, observation }));
  const locations = records.map(record => record.observation.location);
  const assign = (rows: typeof locations) => assignMotorwayServiceAreas(rows, [], register, [], reviewedMotorwaySites);
  const sides = assign(locations.toReversed());
  assert.ok(sides.every(l => l.motorwaySide?.own.name === (l.address.street?.startsWith(east) ? east : west)));
  assert.ok(sides.every(l => !l.motorwaySide?.own.live));
  assert.ok(assign(locations.slice(1)).every(l => !l.motorwaySide));
  const moved = { ...locations[0]!, coordinate: { latitude: 48.837085, longitude: 11.469313 } };
  assert.ok(assign([moved, ...locations.slice(1)]).every(l => !l.motorwaySide));
  assert.ok(assign([...locations, moved]).every(l => !l.motorwaySide));
  const extra = locations.at(-1)!;
  for (const street of [west + " 3", east + ",An der A8", east + " West"]) {
    const changed = { ...extra, address: { ...extra.address, street } };
    assert.equal(assign([...locations.slice(0, -1), changed]).at(-1)?.motorwaySide, undefined);
  }

  const result = await importStaticProjection(pool, [{ providerId: register, datasetHash: hash, observedAt: asOf, records }], [], () => now);
  assert.equal(result.kind, "published");
  const projectionId = result.projectionId, foodId = randomUUID();
  const receipts: string[] = [];
  try {
    assert.equal(result.counts.parkCount, 2);
    assert.equal(result.counts.campusCount, 2);
    const writer = new FoodPOIProjectionWriter(pool);
    await writer.create({ id: foodId, sourceDatasetHash: hash, sourceObservedAt: asOf, fetchedAt: asOf,
      builtAt: asOf, sourceURLs: ["https://example.test/fixture"] });
    // Both synthetic restaurants are within 500 m of the east installation.
    // The nearer one across the motorway must never satisfy its food filter.
    const restaurants = [{ id: 64, longitude: 11.4768, latitude: 48.836599 }, { id: 65, longitude: 11.469313, latitude: 48.837085 }];
    await writer.writeRecords(foodId, restaurants.map(({ id, longitude, latitude }) => ({
      osmId: id, osmType: "node", chain: "mcdonalds", name: "McDonald's",
      geometry: { type: "Point", coordinates: [longitude, latitude] }, address: {}, matchMethod: "brand",
      sourceRecordURL: "https://www.openstreetmap.org/node/" + String(id), sourceObservedAt: asOf, fetchedAt: asOf,
    })));
    await writer.publish(foodId, restaurants.length, 0, asOf);
    const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec("integration-test-signing-key-with-at-least-32-bytes"), () => now);
    const north: SearchRequest["route"]["coordinates"] = [[11.4707, 48.65], [11.4707, 49.05]];
    for (const food of [false, true]) {
      for (const [coordinates, name, restaurant, mixedTotal, locationId] of [
        [north, east, "osm:node:64", 9, "321567"], [north.toReversed(), west, "osm:node:65", 7, "317042"],
      ] as const) {
        const find = (minimumPowerKW: 50 | 300, minimumChargingPoints: MinimumChargingPoints) => search.search({
          requestId: randomUUID(), route: { type: "LineString", coordinates },
          criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 },
            minimumPowerKW, minimumChargingPoints, ...(food && { foodChain: "mcdonalds" }) },
        });
        const { candidates } = await find(300, 2);
        assert.deepEqual(candidates.map(c => [c.name, c.chargingPoints]), [[name, 6]]);
        assert.ok(candidates[0]!.oppositeServiceAreaCoordinate);
        if (food) assert.equal(candidates[0]!.foodPOI?.id, restaurant);
        assert.equal((await find(300, 8)).candidates.length, 0);
        assert.deepEqual((await find(50, 2)).candidates.map(c => [c.name, c.chargingPoints]), [[name, mixedTotal]]);
        const queued: SiteStatusTask[] = [];
        const availability = new PostgresCandidateAvailability(pool, {
          enqueueSite: task => { queued.push(task); return Promise.resolve(true); },
        });
        const nonce = randomUUID();
        const read = () => availability.read({
          projectionId, candidateKind: food ? "park" : "campus", minimumPowerKW: 300, nonce,
          germanStatusPolicy: "lastReported", expiresAt: +now + 3_600_000,
        }, [{ id: candidates[0]!.id, operatorNames: ["IONITY GmbH"] }], now);
        assert.equal((await read()).candidates[0]?.availability.unknown, 6);
        assert.deepEqual(queued.map(task => [task.providerId, "locationId" in task && task.locationId]), [["ionity_ecomovement", locationId]]);
        const site = reviewedGermanSites.find(s => s.locationId === locationId)!;
        const free = name === east ? 2 : 5;
        const task = queued[0]!;
        receipts.push(task.receiptKey);
        const unexpected = () => assert.fail("Unrequested data source");
        await publishSiteStatus(pool, task, {
          german: { read: () => Promise.resolve(site.evseKeys.map((key, index) => ({
            providerEVSEKey: key, nativeIdentity: key, observedAt: asOf,
            state: index < free ? "available" as const : "occupied" as const,
            sourceReference: { providerId: site.providerId, sourceRecordId: key, qualityTier: "operator" as const,
              contentHash: hash, observedAt: asOf, fetchedAt: asOf, verifiedSiteInventory: site.id },
          }))) },
          swiss: { readTargeted: unexpected }, viaFrei: { read: unexpected },
        }, unexpected, () => now);
        const counts = (await read()).candidates[0]!.availability;
        assert.deepEqual([counts.total, counts.knownAvailable, counts.knownUnavailable, counts.unknown], [6, free, 6 - free, 0]);
        assert.equal(queued.length, 1);
      }
    }
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[])", [receipts]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
    await pool.query("DELETE FROM nextstop.food_poi_projection_versions WHERE id=$1", [foodId]);
  }
}
