import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createApp } from "../../src/api/app.js";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { SearchRequest, SearchResponse } from "../../src/domain/candidate-search.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

// Synthetic A8 locations without a verified motorway_side pair. The app needs
// both candidates in either direction to check access against the actual route.
export async function verifyUnpairedMotorwayServiceAreas(pool: Pool): Promise<void> {
  const now = new Date("2026-12-18T09:00:00Z"), asOf = now.toISOString();
  const providerId = bundesnetzagenturDescriptor.id, hash = "b".repeat(64);
  const north = { latitude: 48.432, longitude: 10.6 };
  const south = { latitude: 48.428, longitude: 10.6 };
  const ordinary = { latitude: 48.43, longitude: 10.63 };
  function station(record: string, coordinate: typeof north, power: number, marked: boolean): NormalizedLocationObservation {
    const sourceReference = { providerId, sourceRecordId: record, qualityTier: "authority" as const,
      observedAt: asOf, fetchedAt: asOf, contentHash: hash };
    return { rawPayload: {}, location: {
      id: randomUUID(), active: true, coordinate, address: {},
      // Neither a suggestive display name nor the shared operator proves motorway access.
      name: coordinate === ordinary ? "Raststätte A8" : "Ladepark", operatorName: "Example GmbH",
      sourceReference: marked ? { ...sourceReference, motorwayServiceArea: true } : sourceReference,
      chargingPoints: Array.from({ length: 2 }, () => ({
        id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: power,
        connectors: [{ sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW: power }],
        availability: { state: "unknown", isLive: false }, sourceReference,
      })),
    } };
  }
  const records = [
    station("1", north, 300, true),
    station("2", north, 150, false),
    station("3", south, 350, true),
    station("4", ordinary, 300, false),
  ].map(observation => ({ kind: "observation" as const, observation }));
  const projection = await importStaticProjection(pool, [
    { providerId, datasetHash: hash, observedAt: asOf, records },
  ], [], () => now);
  const foodId = randomUUID(), food = new FoodPOIProjectionWriter(pool);
  const key = "test-only-signing-key-for-unpaired-motorway-sites";
  const app = createApp({ searchBearerToken: key, candidateSearch: new PostGISCandidateSearch(
    pool, new SignedPaginationCodec(key), () => now, new AvailabilityContextCodec(key),
  ) });
  try {
    assert.equal(projection.kind, "published");
    assert.equal(projection.counts.parkCount, 3);
    assert.equal(projection.counts.campusCount, 3);
    await food.create({ id: foodId, sourceDatasetHash: hash, sourceObservedAt: asOf,
      fetchedAt: asOf, builtAt: asOf, sourceURLs: ["https://example.test/fixture"] });
    const restaurants = [north, south, ordinary];
    await food.writeRecords(foodId, restaurants.map(({ longitude, latitude }, i) => ({
      osmId: 101 + i, osmType: "node", chain: "mcdonalds", name: "McDonald's",
      geometry: { type: "Point", coordinates: [longitude, latitude] }, address: {}, matchMethod: "brand",
      sourceRecordURL: "https://www.openstreetmap.org/node/" + (101 + i), sourceObservedAt: asOf, fetchedAt: asOf,
    })));
    await food.publish(foodId, restaurants.length, 0, asOf);

    const eastbound = [[10.3, 48.43], [10.9, 48.43]] as const;
    for (const coordinates of [eastbound, eastbound.toReversed()]) {
      for (const foodChain of [null, "mcdonalds"] as const) {
        for (const minimumPowerKW of [150, 300] as const) {
          const payload: SearchRequest = {
            requestId: randomUUID(), route: { type: "LineString", coordinates },
            criteria: { distanceRangeMeters: { minimum: 15_000, maximum: 50_000 },
              minimumChargingPoints: 2, minimumPowerKW, foodChain },
          };
          const response = await app.inject({ method: "POST", url: "/v1/charging-parks/search",
            headers: { authorization: `Bearer ${key}` }, payload });
          assert.equal(response.statusCode, 200);
          const { candidates } = response.json<SearchResponse>();
          assert.equal(candidates.length, 3);
          for (const [i, coordinate] of restaurants.entries()) {
            const candidate = candidates.find(c => c.navigationCoordinate.latitude === coordinate.latitude);
            assert.ok(candidate);
            assert.equal(candidate.foodPOI?.id, foodChain ? "osm:node:" + (101 + i) : undefined);
            assert.equal("oppositeServiceAreaCoordinate" in candidate, false);
            const mixed = coordinate === north && minimumPowerKW === 150;
            assert.equal(candidate.chargingPoints, mixed ? 4 : 2);
            if (mixed || coordinate === ordinary) assert.equal("isMotorwayServiceArea" in candidate, false);
            else assert.equal(candidate.isMotorwayServiceArea, true);
          }
        }
      }
    }
  } finally {
    await app.close();
    await pool.query("DELETE FROM nextstop.food_poi_projection_versions WHERE id=$1", [foodId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projection.projectionId]);
  }
}
