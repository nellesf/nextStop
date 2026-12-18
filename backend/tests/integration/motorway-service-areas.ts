import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumChargingPoints, SearchRequest } from "../../src/domain/candidate-search.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import type { NormalizedChargingLocation } from "../../src/domain/normalized-charging.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";

// Register of 12 November 2026 and OCPI locations 317680/319349 retrieved on 10 December.
// A nearby synthetic restaurant exercises the normal fine-park query as well as the campus query.
export async function verifyMotorwayServiceAreas(pool: Pool): Promise<void> {
  const now = new Date("2026-12-10T05:00:00Z"),
    asOf = now.toISOString();
  const hash = "3".repeat(64),
    provider = "ionity_ecomovement",
    register = bundesnetzagenturDescriptor.id;
  const records = [];
  for await (const record of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/lechwiesen.csv", import.meta.url)),
    observedAt: asOf,
    fetchedAt: asOf,
  }))
    records.push(record);
  const locations = records.flatMap((r) => (r.kind === "observation" ? [r.observation.location] : []));
  assert.equal(locations.length, 14);
  const catalogue = new GermanSiteCatalogue(provider, asOf);
  const rows = JSON.parse(
    await readFile(new URL("../fixtures/mobilithek/lechwiesen.json", import.meta.url), "utf8"),
  ) as {
    charging_pool: { evses: { evse_id: string; status: string }[] }[];
  }[];
  for (const row of rows) catalogue.add(row, asOf);
  const { siteInventories, geographicClaims } = catalogue.reconciliation();
  assert.equal(siteInventories.length, 2);
  const staticSides = assignMotorwayServiceAreas(locations, siteInventories, register);
  assert.ok(staticSides.every((l) => l.motorwaySide?.own.live && l.motorwaySide.opposite.live));
  assert.ok(
    assignMotorwayServiceAreas(locations, [], register).every(
      (l) => l.motorwaySide && !l.motorwaySide.own.live,
    ),
  );
  // Named authority records at A5 and A7 have a wider pin spread. The exact
  // name and two anchor identities still have to select the nearer carriageway.
  const offset = (latitude: number) =>
    locations.map((location) =>
      location.address.street === "Lechwiesen Nord"
        ? { ...location, coordinate: { latitude, longitude: 10.846791 } }
        : location,
    );
  assert.ok(
    assignMotorwayServiceAreas(offset(48.05996), siteInventories, register).some(
      (location) => location.motorwaySide?.own.live,
    ),
  );
  assert.ok(
    assignMotorwayServiceAreas(offset(48.05835), siteInventories, register).every(
      (location) => !location.motorwaySide,
    ),
  );
  // The competing authority site blocks the group evidence while preserving both carriageways.
  const { motorwayAnchor: anchor, ...competitorLocation } = locations.find(
    (location) => location.motorwayAnchor?.road,
  )!;
  assert.ok(anchor);
  const competitor: NormalizedChargingLocation = {
    ...competitorLocation,
    name: "Andere Anlage",
    id: randomUUID(),
    address: { ...locations[0]!.address, street: "Andere Anlage" },
    chargingPoints: [],
  };
  const guarded = assignMotorwayServiceAreas([...locations, competitor], siteInventories, register);
  assert.ok(guarded.slice(0, locations.length).every((l) => l.motorwaySide && !l.motorwaySide.own.live));
  assert.equal(guarded.at(-1)?.motorwaySide, undefined);

  const snapshots = [randomUUID(), randomUUID()],
    foodId = randomUUID();
  const client = await pool.connect();
  let projection: string | undefined;
  try {
    for (const [i, supply] of [provider, "chargecloud"].entries()) {
      await pool.query(
        `INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,
        [snapshots[i], supply, hash, now],
      );
    }
    await replaceGermanSiteInventories(client, provider, siteInventories, geographicClaims, now);
    await replaceGermanSiteInventories(client, "chargecloud", [], [], now);
    for (const row of rows)
      for (const station of row.charging_pool)
        for (const p of station.evses) {
          const key = p.evse_id.replaceAll("*", "");
          await pool.query(
            `INSERT INTO nextstop.availability_observations
        (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
        VALUES ($1,$2,$3,$3,$4,$5,'{}'::jsonb)`,
            [snapshots[0], provider, key, p.status === "AVAILABLE" ? "available" : "occupied", now],
          );
        }
    const result = await importStaticProjection(
      pool,
      [{ providerId: register, datasetHash: hash, observedAt: asOf, records }],
      [],
      () => now,
    );
    projection = result.projectionId;
    assert.equal(result.kind, "published");
    assert.equal(result.counts.parkCount, 2);
    assert.equal(result.counts.campusCount, 2);
    const writer = new FoodPOIProjectionWriter(pool);
    await writer.create({
      id: foodId,
      sourceDatasetHash: hash,
      sourceObservedAt: asOf,
      fetchedAt: asOf,
      builtAt: asOf,
      sourceURLs: ["https://example.test/fixture"],
    });
    const restaurants = [
      { id: 42, longitude: 10.843, latitude: 48.0592 },
      { id: 43, longitude: 10.8469, latitude: 48.0586 },
    ];
    await writer.writeRecords(
      foodId,
      restaurants.map(({ id, longitude, latitude }) => ({
        osmId: id,
        osmType: "node",
        chain: "mcdonalds",
        name: "McDonald's",
        geometry: { type: "Point", coordinates: [longitude, latitude] },
        address: {},
        matchMethod: "brand",
        sourceRecordURL: `https://www.openstreetmap.org/node/${id}`,
        sourceObservedAt: asOf,
        fetchedAt: asOf,
      })),
    );
    await writer.publish(foodId, restaurants.length, 0, asOf);
    const search = new PostGISCandidateSearch(
      pool,
      new SignedPaginationCodec("integration-test-signing-key-with-at-least-32-bytes"),
      () => now,
    );
    const westbound: SearchRequest["route"]["coordinates"] = [
      [11.1, 48.0588],
      [10.5, 48.0588],
    ];
    const eastbound = westbound.toReversed();
    const availability = new PostgresCandidateAvailability(pool);
    for (const food of [false, true]) {
      for (const [route, name, free] of [
        [westbound, "Lechwiesen Nord", 6],
        [eastbound, "Lechwiesen Süd", 5],
      ] as const) {
        const response = await search.search({
          requestId: randomUUID(),
          route: { type: "LineString", coordinates: route },
          criteria: {
            distanceRangeMeters: { minimum: 15000, maximum: 50000 },
            minimumChargingPoints: 2,
            minimumPowerKW: 300,
            ...(food && { foodChain: "mcdonalds" }),
          },
        });
        assert.deepEqual(
          response.candidates.map((c) => [c.name, c.chargingPoints]),
          [[name, 6]],
        );
        if (food)
          assert.equal(
            response.candidates[0]!.foodPOI?.id,
            name === "Lechwiesen Nord" ? "osm:node:42" : "osm:node:43",
          );
        assert.ok(response.candidates[0]!.oppositeServiceAreaCoordinate);
        assert.equal("isMotorwayServiceArea" in response.candidates[0]!, false);
        const mixed = await search.search({
          requestId: randomUUID(),
          route: { type: "LineString", coordinates: route },
          criteria: {
            distanceRangeMeters: { minimum: 15000, maximum: 50000 },
            minimumChargingPoints: 8,
            minimumPowerKW: 50,
            ...(food && { foodChain: "mcdonalds" }),
          },
        });
        assert.deepEqual(
          mixed.candidates.map((c) => [c.name, c.chargingPoints, c.operatorChargingPoints]),
          [
            [
              name,
              8,
              [
                { name: "E.ON Drive Infrastructure GmbH", chargingPoints: 2 },
                { name: "IONITY GmbH", chargingPoints: 6 },
              ],
            ],
          ],
        );
        assert.equal("isMotorwayServiceArea" in mixed.candidates[0]!, false);
        const read = await availability.read(
          {
            projectionId: projection,
            candidateKind: food ? "park" : "campus",
            minimumPowerKW: 300,
            germanStatusPolicy: "lastReported",
            expiresAt: +now + 3_600_000,
          },
          [{ id: response.candidates[0]!.id, operatorNames: ["IONITY GmbH"] }],
          now,
        );
        const counts = read.candidates[0]?.availability;
        assert.deepEqual(
          [counts?.total, counts?.knownAvailable, counts?.knownUnavailable, counts?.unknown],
          [6, free, 6 - free, 0],
        );
      }
    }
    const searchRoute = async (
      coordinates: SearchRequest["route"]["coordinates"],
      minimumChargingPoints: MinimumChargingPoints,
    ) =>
      search.search({
        requestId: randomUUID(),
        route: { type: "LineString", coordinates },
        criteria: {
          distanceRangeMeters: { minimum: 15000, maximum: 50000 },
          minimumChargingPoints,
          minimumPowerKW: 300,
        },
      });
    assert.equal((await searchRoute(westbound, 8)).candidates.length, 0);
    assert.equal(
      (
        await searchRoute(
          [
            [10.9, 48.07],
            [10.8, 48.07],
          ],
          2,
        )
      ).candidates.length,
      0,
    );
    assert.equal((await searchRoute([...westbound, ...eastbound], 2)).candidates.length, 0);
    const north = (await searchRoute(westbound, 2)).candidates[0]!;
    const unknown = async () =>
      (
        await availability.read(
          {
            projectionId: result.projectionId,
            candidateKind: "campus",
            minimumPowerKW: 300,
            germanStatusPolicy: "lastReported",
            expiresAt: +now + 3_600_000,
          },
          [{ id: north.id, operatorNames: ["IONITY GmbH"] }],
          now,
        )
      ).candidates[0]?.availability.unknown;
    await pool.query(
      `INSERT INTO nextstop.german_site_claims VALUES ($1,'third',ARRAY['IONITY'],ST_SetSRID(ST_MakePoint(10.8469,48.0592),4326)::geography)`,
      [provider],
    );
    assert.equal(await unknown(), 4);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='third'", [
      provider,
    ]);
    await pool.query(
      "UPDATE nextstop.german_site_inventories SET content_hash=$1 WHERE provider_id=$2 AND location_id='319349'",
      ["8".repeat(64), provider],
    );
    assert.equal(await unknown(), 4);
  } finally {
    if (projection) await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projection]);
    await pool.query("DELETE FROM nextstop.food_poi_projection_versions WHERE id=$1", [foodId]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)", [
      [provider, "chargecloud"],
    ]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [
      [provider, "chargecloud"],
    ]);
    await pool.query(
      "DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id IN ('317680','319349')",
      [provider],
    );
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)", [snapshots]);
    client.release();
  }
}
