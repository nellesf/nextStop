import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { InvalidPaginationTokenError, SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { SearchRequest } from "../../src/domain/candidate-search.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

export async function verifyPreferredOperators(pool: Pool): Promise<void> {
  const now = new Date("2026-12-20T08:00:00Z"), asOf = now.toISOString();
  const providerId = bundesnetzagenturDescriptor.id, hash = "c".repeat(64);
  const enbw = "EnBW mobility+ AG und Co.KG", jet = "JET Tankstellen Deutschland GmbH", ewe = "EWE Go GmbH";
  function station(operatorName: string, latitude: number, longitude = 10, maximumPowerKW = 300,
    count = 1): NormalizedLocationObservation {
    const sourceReference = { providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
      observedAt: asOf, fetchedAt: asOf, contentHash: hash };
    return { rawPayload: {}, location: {
      id: randomUUID(), active: true, coordinate: { latitude, longitude }, address: {},
      name: operatorName, operatorName, sourceReference,
      chargingPoints: Array.from({ length: count }, () => ({
        id: randomUUID(), identityDecision: "unresolved", maximumPowerKW,
        connectors: [{ sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW }],
        availability: { state: "unknown", isLive: false }, sourceReference,
      })),
    } };
  }
  // Bracket the geodesic boundary at centimetre precision on opposite bearings.
  const boundary = (await pool.query<{ latitude: number; east: number; north: number }>(
    `WITH pin AS (SELECT 'SRID=4326;POINT(10 52)'::geography AS centre)
     SELECT ST_Y(ST_Project(centre, 499.99, pi())::geometry) AS latitude,
            ST_X(ST_Project(centre, 500.01, pi()/2)::geometry) AS east,
            ST_Y(ST_Project(centre, 500.01, pi()/2)::geometry) AS north FROM pin`,
  )).rows[0]!;
  const records = [
    station("Boundary", boundary.latitude), station(enbw, 52),
    station("Outside boundary", boundary.north, boundary.east),
    // Same fine park, but only the first EnBW location meets the power filter.
    station(enbw, 52.00135, 10, 150), station("Beyond the fast pin", 52.0054),
    station(ewe, 52.02, 10, 150), station("Fast neighbour", 52.0201),
    // A preferred park outside the 5 km corridor may not qualify its neighbour.
    station("JET", 52.02, 10.075), station("Inside corridor", 52.02, 10.070),
    station(jet, 52.04), station("Shared neighbour", 52.0435), station(ewe, 52.047),
    station("EnBW Partner GmbH", 52.06, 10, 300, 4), station("JETzt", 52.064),
    station("EWE Go Partner GmbH", 52.068),
    // The last neighbour on the first page belongs to an anchor on the next page.
    ...Array.from({ length: 44 }, (_, i) => station("JET", 52.08 + i * 0.0027)),
    station("Page one neighbour", 52.204), station("EWE Go", 52.208),
    // Both register names establish a stop, one on each side of the 100 km mark.
    station("Aral Pulse", 52.9), station("Aral neighbour", 52.903),
    station("Aral Pulse Partner GmbH", 53), station("BP Europa SE", 53.4),
    // Each Vattenfall spelling qualifies independently, including its nearby alternatives.
    station("Vattenfall", 53.05), station("Vattenfall InCharge", 53.1),
    station("Vattenfall Smarter Living GmbH", 53.15), station("Vattenfall neighbour", 53.153),
    station("Vattenfall Partner GmbH", 53.2), station("InCharge", 53.25),
    station("Vattenfall", 53.3, 10, 150), station("Unanchored neighbour", 53.303),
    station("Aral Pulse", 53.7), // Beyond the 150 km origin bound.
  ].map(observation => ({ kind: "observation" as const, observation }));
  const projection = await importStaticProjection(pool, [
    { providerId, datasetHash: hash, observedAt: asOf, records },
  ], [], () => now);
  try {
    const key = "test-only-signing-key-for-preferred-operator-mode";
    const codec = new AvailabilityContextCodec(key);
    const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec(key), () => now, codec);
    const request: SearchRequest = {
      requestId: randomUUID(), route: { type: "LineString", coordinates: [[10, 51.8], [10, 52.23]] },
      criteria: { distanceRangeMeters: { minimum: 15_000, maximum: 50_000 },
        minimumChargingPoints: 4, minimumPowerKW: 300, nearPreferredOperators: true },
    };
    const first = await search.search(request);
    assert.deepEqual(first.candidates.slice(0, 5).map(c => c.name), ["Boundary", enbw, jet, "Shared neighbour", ewe]);
    assert.equal(first.candidates.length, 50);
    assert.equal(first.candidates.at(-1)?.name, "Page one neighbour");
    assert.ok(first.nextCursor);
    const page = { snapshotToken: first.snapshotToken, cursor: first.nextCursor };
    const last = await search.search({ ...request, page });
    assert.equal(last.nextCursor, null);
    assert.deepEqual(last.candidates.map(c => c.name), ["EWE Go"]);
    assert.equal(first.availabilityContext, last.availabilityContext);
    for (const token of [first.availabilityContext, first.reportedAvailabilityContext]) {
      assert.ok(token);
      assert.equal(codec.decode(token, now).candidateKind, "park");
    }
    const parks = [...first.candidates, ...last.candidates];
    assert.equal(new Set(parks.map(c => c.id)).size, 51);
    for (const park of parks) {
      assert.equal(park.chargingPoints, 1);
      assert.deepEqual(park.locationLookups.map(location => location.operatorName), [park.name]);
      assert.equal(park.foodPOI?.id, undefined);
    }

    const criteria = { ...request.criteria, nearPreferredOperators: false };
    await assert.rejects(search.search({ ...request, criteria, page }), InvalidPaginationTokenError);
    const ordinary = await search.search({ ...request, criteria });
    assert.deepEqual(ordinary.candidates.map(c => c.name), ["EnBW Partner GmbH"]);
    assert.ok(ordinary.availabilityContext);
    assert.equal(codec.decode(ordinary.availabilityContext, now).candidateKind, "campus");

    const staticSearch = new PostGISCandidateSearch(pool, new SignedPaginationCodec(key), () => now);
    await assert.rejects(staticSearch.search({ ...request, page }), InvalidPaginationTokenError);
    const staticFirst = await staticSearch.search(request);
    assert.ok(staticFirst.nextCursor);
    const staticLast = await staticSearch.search({ ...request,
      page: { snapshotToken: staticFirst.snapshotToken, cursor: staticFirst.nextCursor } });
    assert.deepEqual(staticLast.candidates.map(c => c.name), ["EWE Go"]);
    const extended = await staticSearch.search({
      ...request,
      route: { type: "LineString", coordinates: [[10, 52.3], [10, 53.75]] },
      criteria: { ...request.criteria, distanceRangeMeters: { minimum: 50_000, maximum: 150_000 } },
    });
    for (const result of [staticFirst, staticLast, extended]) {
      assert.equal(result.availabilityContext, undefined);
      assert.equal(result.reportedAvailabilityContext, undefined);
      assert.deepEqual(result.coverage.unavailableSources, []);
      for (const candidate of result.candidates) {
        assert.deepEqual(candidate.availability, { knownAvailable: 0, knownUnavailable: 0,
          unknown: candidate.chargingPoints, total: candidate.chargingPoints, complete: false, observedAt: null });
      }
    }
    assert.deepEqual(extended.candidates.map(c => c.name), [
      "Aral Pulse", "Aral neighbour", "Vattenfall", "Vattenfall InCharge",
      "Vattenfall Smarter Living GmbH", "Vattenfall neighbour", "BP Europa SE",
    ]);
  } finally {
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projection.projectionId]);
  }
}
