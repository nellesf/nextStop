import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection, type StaticProviderRecordResult } from "../../src/application/static-projection-importer.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { stableId } from "../../src/domain/stable-id.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { digest } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

const register = bundesnetzagenturDescriptor.id;
const registeredAt = "2026-12-10T07:00:00.000Z";
const fetchedAt = "2026-12-19T07:00:00.000Z";
const now = new Date("2026-12-19T08:00:00.000Z");
const operatorName = "EnBW mobility+ AG und Co.KG";
const coordinate = { latitude: 52.15, longitude: 9.95 };
const address = { street: "Teststraße", houseNumber: "1", city: "Hildesheim", postalCode: "31135" };
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

// Synthetic CCS installations. The number at or above 300 kW stays
// the same, but every qualifying identity and its availability changes.
const registerPower = [150, 150, 400, 400];
const operatorPower = [300, 350, 150, 150];
const keys = registerPower.map((_, i) => "DEEBWE" + (9900101 + i));
const records: StaticProviderRecordResult[] = registerPower.map((maximumPowerKW, i) => {
  const sourceRecordId = String(1900101 + i);
  const rawPayload = { sourceRecordId, maximumPowerKW, key: keys[i]!, address, coordinate };
  const sourceReference = { providerId: register, sourceRecordId, qualityTier: "authority" as const,
    observedAt: registeredAt, fetchedAt: registeredAt, contentHash: digest(rawPayload) };
  return { kind: "observation", observation: { rawPayload, location: {
    id: stableId("charging-location", [register, sourceRecordId]), active: true,
    name: operatorName, operatorName, coordinate, address, sourceReference,
    chargingPoints: [{
      id: stableId("charging-point", [register, sourceRecordId, "1"]), sourceReference,
      providerEVSEKey: keys[i]!, nativeIdentity: keys[i]!, canonicalEVSEIdentity: keys[i]!, identityDecision: "exact",
      maximumPowerKW, connectors: [{ sourceValue: ccs, maximumPowerKW }],
      availability: { state: "unknown", isLive: false },
    }],
  } } };
});

function inventory(locationId: string, longitude: number): GermanSiteInventory {
  const identity = {
    providerId: "enbw" as const, locationId, nativeSiteId: "800" + locationId, operatorName,
    postalCode: address.postalCode, city: address.city, address: "Teststraße 1", latitude: coordinate.latitude, longitude,
    points: operatorPower.map((powerKW, i) => ({ evseKey: keys[i]!, powerKW, connector: ccs })),
  };
  return { ...identity, sourceUrl: relayBase + "/ocpi/3.0/locations/" + locationId,
    observedAt: "2026-12-19T06:00:00.000Z", fetchedAt, geographicUnique: true, contentHash: digest(identity) };
}

export async function verifyOperatorPower(pool: Pool): Promise<void> {
  const site = inventory("399001", coordinate.longitude);
  const supplies = ["enbw", "ionity_ecomovement", "chargecloud"] as const;
  const foodId = randomUUID(), projections: string[] = [], jobs: SiteStatusTask[] = [];
  async function publish(sites: GermanSiteInventory[], expected: number[]) {
    const client = await pool.connect();
    try {
      for (const provider of supplies) {
        const selected = sites.filter(s => s.providerId === provider);
        await replaceGermanSiteInventories(client, provider, selected, selected.map(s => ({
          locationId: s.locationId, operatorNames: [s.operatorName], latitude: s.latitude, longitude: s.longitude,
        })), new Date(fetchedAt));
      }
    } finally { client.release(); }
    const result = await importStaticProjection(pool, [
      { providerId: register, datasetHash: digest(records), observedAt: registeredAt, records },
    ], [], () => now);
    projections.push(result.projectionId);
    assert.equal(result.kind, "published");
    const { rows } = await pool.query(`SELECT canonical_evse_identity AS key, maximum_power_kw AS power,
        (connectors#>>'{0,maximumPowerKW}')::int AS ccs, source_reference->>'providerId' AS authority,
        source_reference->'operatorPower' AS proof
      FROM nextstop.normalized_charging_points WHERE projection_id=$1 ORDER BY canonical_evse_identity`,
    [result.projectionId]);
    assert.deepEqual(rows, expected.map((power, i) => ({
      key: keys[i], power, ccs: power, authority: register,
      proof: power === registerPower[i] ? null : {
        providerId: site.providerId, sourceRecordId: site.locationId, sourceUrl: site.sourceUrl,
        observedAt: site.observedAt, fetchedAt, contentHash: site.contentHash, qualityTier: "operator",
        evseKey: keys[i], originalPowerKW: registerPower[i], maximumPowerKW: power,
        originalConnectors: [{ sourceValue: ccs, maximumPowerKW: registerPower[i] }],
      },
    })));
    return result.projectionId;
  }
  try {
    // A competing location claims the same IDs outside the local radius.
    await publish([site, inventory("399002", 10.1)], registerPower);
    // A publication predating the register cannot override it. A later
    // publication of identical hardware must be reassessed.
    await publish([{ ...site, observedAt: "2026-12-09T06:00:00.000Z",
      fetchedAt: "2026-12-09T07:00:00.000Z" }], registerPower);
    const projectionId = await publish([site], operatorPower);
    const food = new FoodPOIProjectionWriter(pool);
    await food.create({ id: foodId, sourceDatasetHash: digest(address), sourceObservedAt: fetchedAt,
      fetchedAt, builtAt: fetchedAt, sourceURLs: ["https://example.test/fixture"] });
    await food.writeRecords(foodId, [{
      osmId: 101, osmType: "node", chain: "mcdonalds", name: "McDonald's",
      geometry: { type: "Point", coordinates: [coordinate.longitude, coordinate.latitude] },
      address: {}, matchMethod: "brand", sourceRecordURL: "https://www.openstreetmap.org/node/101",
      sourceObservedAt: fetchedAt, fetchedAt,
    }]);
    await food.publish(foodId, 1, 0, fetchedAt);
    const signingKey = "integration-test-signing-key-with-at-least-32-bytes";
    const codec = new AvailabilityContextCodec(signingKey);
    const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec(signingKey), () => now, codec);
    const availability = new PostgresCandidateAvailability(pool, {
      enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
    });
    for (const candidateKind of ["park", "campus"] as const) {
      const find = (minimumPowerKW: 300 | 400) => search.search({
        requestId: randomUUID(), route: { type: "LineString", coordinates: [[9.65, 52.15], [10.25, 52.15]] },
        criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 }, minimumChargingPoints: 2, minimumPowerKW,
          foodChain: candidateKind === "park" ? "mcdonalds" : null },
      });
      assert.deepEqual((await find(400)).candidates, []);
      const { candidates, reportedAvailabilityContext } = await find(300);
      assert.equal(candidates.length, 1);
      const candidate = candidates[0]!;
      assert.equal(candidate.maximumPowerKW, 350);
      assert.equal(candidate.chargingPoints, 2);
      assert.deepEqual(candidate.operatorChargingPoints, [{ name: operatorName, chargingPoints: 2 }]);
      assert.deepEqual(candidate.locationLookups.map(location => location.id).sort(),
        records.slice(0, 2).flatMap(r => r.kind === "observation" ? [r.observation.location.id] : []).sort());

      assert.ok(reportedAvailabilityContext);
      const context = codec.decode(reportedAvailabilityContext, now);
      assert.equal(context.projectionId, projectionId);
      assert.equal(context.candidateKind, candidateKind);
      assert.equal(context.minimumPowerKW, 300);
      const poll = () => availability.read(context, [{ id: candidate.id, operatorNames: [operatorName] }], now);
      const before = jobs.length;
      await poll();
      assert.equal(jobs.length, before + 1);
      const task = jobs.at(-1)!;
      assert.ok(task.providerId === "enbw");
      assert.equal(task.locationId, site.locationId);
      const points = site.points.map(({ evseKey, powerKW }) => ({
        providerEVSEKey: evseKey, nativeIdentity: evseKey, state: powerKW >= 300 ? "available" : "occupied",
        observedAt: now.toISOString(), sourceReference: { providerId: site.providerId },
      }));
      await pool.query("INSERT INTO nextstop.site_status_receipts VALUES ($1,$2,$3)",
        [task.receiptKey, new Date(+now + 60_000), { points }]);
      const counts = (await poll()).candidates[0]!.availability;
      assert.deepEqual([counts.total, counts.knownAvailable, counts.knownUnavailable, counts.unknown], [2, 2, 0, 0]);
      assert.equal(jobs.length, before + 1);
    }
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    await pool.query("DELETE FROM nextstop.food_poi_projection_versions WHERE id=$1", [foodId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=ANY($1)", [projections]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=ANY($1)", [supplies]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)", [supplies]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [supplies]);
  }
}
