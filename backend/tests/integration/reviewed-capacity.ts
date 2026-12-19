import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumChargingPoints, MinimumPowerKW } from "../../src/domain/candidate-search.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { AvailabilityState } from "../../src/domain/normalized-charging.js";
import { publishGermanSiteCatalogue } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { inventories, reviewedRegister } from "./reviewed-capacity-fixture.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const provider = "ionity_ecomovement";
const [shell, aral, ionity] = inventories;

export async function verifyReviewedCapacities(pool: Pool): Promise<void> {
  assert.ok(shell && aral && ionity);
  // A new monthly register reasserts the unchanged installations after
  // both the reviewed source publication and its initial freshness window.
  const now = new Date("2027-01-01T03:00:00Z");
  const observedAt = "2026-12-28T00:00:00Z";
  const records = reviewedRegister(observedAt);
  const dataset = (version: string, observations = records) => ({
    providerId: bundesnetzagenturDescriptor.id, datasetHash: hash(version), observedAt,
    records: observations.map(observation => ({ kind: "observation" as const, observation })),
  });
  const codec = new AvailabilityContextCodec("test-reviewed-physical-capacity-key");
  const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec("test-reviewed-physical-capacity-key"), () => now, codec);
  const request = (site: GermanSiteInventory, minimumPowerKW: MinimumPowerKW, minimumChargingPoints: MinimumChargingPoints = 2) =>
    search.search({
      requestId: randomUUID(), route: { type: "LineString", coordinates: [
        [site.longitude - 0.01, site.latitude], [site.longitude + 0.01, site.latitude],
      ] }, criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 }, minimumChargingPoints, minimumPowerKW },
    });
  const jobs: SiteStatusTask[] = [];
  const reader = new PostgresCandidateAvailability(pool, { enqueueSite: task => {
    jobs.push(task); return Promise.resolve(true);
  } });
  const read = async (site: GermanSiteInventory, power: MinimumPowerKW, firstState?: AvailabilityState) => {
    const page = await request(site, power), station = page.candidates[0];
    assert.ok(station && page.reportedAvailabilityContext);
    const context = codec.decode(page.reportedAvailabilityContext, now);
    const poll = () => reader.read(context, [{ id: station.id, operatorNames: station.operators }], now);
    const before = jobs.length;
    assert.equal((await poll()).siteRefreshPending, true);
    assert.equal(jobs.length, before + 1);
    const job = jobs.at(-1)!;
    assert.ok(job.providerId === provider && job.locationId === site.locationId);
    assert.equal(job.inventoryHash, site.contentHash);
    const points = site.points.flatMap(({ evseKey }, i) => i === 0 && !firstState ? [] : [{
      providerEVSEKey: evseKey, nativeIdentity: evseKey, state: i ? "available" : firstState,
      observedAt: now.toISOString(), sourceReference: { providerId: provider },
    }]);
    await pool.query("INSERT INTO nextstop.site_status_receipts VALUES ($1,$2,$3)",
      [job.receiptKey, new Date(+now + 60_000), { points }]);
    const value = (await poll()).candidates[0]!.availability;
    return [value.total, value.knownAvailable, value.knownUnavailable, value.unknown];
  };
  try {
    await publishGermanSiteCatalogue(pool, provider, { siteInventories: [...inventories], geographicClaims: inventories.map(site => ({
      locationId: site.locationId, operatorNames: [site.operatorName], latitude: site.latitude, longitude: site.longitude,
    })) }, new Date("2026-12-18T07:00:00Z"));
    const build = () => importStaticProjection(pool, [dataset("new register")], [], () => now);
    const projected = await build();
    assert.equal(projected.kind, "published");
    assert.deepEqual(await build(), { kind: "unchanged", projectionId: projected.projectionId });
    assert.equal((await request(shell, 300, 6)).candidates[0]?.chargingPoints, 6);
    assert.equal((await request(shell, 300, 8)).candidates.length, 0);
    assert.equal((await request(ionity, 350, 16)).candidates[0]?.chargingPoints, 16);
    assert.equal((await request(ionity, 400, 10)).candidates[0]?.chargingPoints, 10);
    assert.equal((await request(ionity, 400, 12)).candidates.length, 0);
    assert.equal((await request(aral, 300)).candidates.length, 0);
    assert.equal((await request(aral, 50)).candidates.length, 0);
    const low = (await request(aral, 22)).candidates[0];
    assert.equal(low?.chargingPoints, 3);
    assert.equal(low.maximumPowerKW, 50);
    assert.deepEqual(await read(shell, 300, "occupied"), [6, 5, 1, 0]);
    assert.deepEqual(await read(ionity, 350, "occupied"), [16, 15, 1, 0]);
    assert.deepEqual(await read(aral, 22, "available"), [3, 3, 0, 0]);
    assert.deepEqual(await read(aral, 22, "occupied"), [3, 2, 1, 0]);
    assert.deepEqual(await read(aral, 22, "out_of_service"), [3, 2, 0, 1]);
    assert.deepEqual(await read(aral, 22), [3, 2, 0, 1]);

    // Alter one register name even without changing its digest, one source
    // digest, and one geographic receipt. No partial correction may survive.
    const changed = records.map(record => record.location.sourceReference.sourceRecordId === "1121312"
      ? { ...record, location: { ...record.location, name: "Another site" } } : record);
    await pool.query("UPDATE nextstop.german_site_inventories SET content_hash=$1 WHERE provider_id=$2 AND location_id=$3",
      [hash("changed relay"), provider, ionity.locationId]);
    await pool.query("UPDATE nextstop.german_site_inventories SET geographic_unique=false WHERE provider_id=$1 AND location_id=$2",
      [provider, aral.locationId]);
    await importStaticProjection(pool, [dataset("disputed register", changed)], [], () => now);
    assert.equal((await request(shell, 300)).candidates[0]?.chargingPoints, 9);
    assert.equal((await request(ionity, 350)).candidates[0]?.chargingPoints, 12);
    assert.equal((await request(aral, 300)).candidates[0]?.chargingPoints, 4);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1", [provider]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1", [provider]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1", [provider]);
  }
}
