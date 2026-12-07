import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { reviewedGermanSites } from "../../src/providers/mobilithek/reviewed-sites.js";

export async function verifyReviewedGermanSite(pool: Pool): Promise<void> {
  const site = reviewedGermanSites.find(s => s.providerId === "ewe_go");
  assert.ok(site);
  const now = new Date("2026-12-07T11:04:00Z");
  const observedAt = now.toISOString();
  const providerId = bundesnetzagenturDescriptor.id;
  const records = site.registerLocations.map(({ sourceRecordId, pointCount, latitude, longitude }): NormalizedLocationObservation => {
    const sourceReference = { providerId, sourceRecordId, qualityTier: "authority" as const,
      observedAt, fetchedAt: observedAt, contentHash: "e".repeat(64) };
    return { rawPayload: {}, location: {
      id: stableId("charging-location", [providerId, sourceRecordId]), name: site.operatorName,
      operatorName: site.operatorName, coordinate: { latitude, longitude },
      active: true, sourceReference, address: { city: site.registryCity, street: site.registryStreet,
        houseNumber: site.registryHouseNumber, postalCode: site.registryPostalCode },
      chargingPoints: Array.from({ length: pointCount }, () => ({
        id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: site.powerKW,
        connectors: [{ sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW: site.powerKW }],
        availability: { state: "unknown", isLive: false }, sourceReference,
      })),
    } };
  });
  const projectionId = randomUUID();
  const writer = new ProjectionWriter(pool);
  const locations = records.map(record => record.location);
  const parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  const park = parks[0], campus = campuses[0], key = site.evseKeys[0];
  assert.ok(park && campus && key);
  await writer.create({ id: projectionId, sourceDatasetHash: "e".repeat(64), sourceObservedAt: observedAt,
    builtAt: observedAt, coverageStatus: "complete", activeSources: [providerId], unavailableSources: [] });
  try {
    await writer.writeObservations(projectionId, records);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, { locationCount: records.length, chargingPointCount: 4, parkCount: 1,
      campusCount: 1, quarantineCount: 0, conflictCount: 0 }, observedAt);
    const repo = new PostgresCandidateAvailability(pool);
    const read = (kind: "park" | "campus" = "park", at = now) => repo.read({
      candidateKind: kind, projectionId, minimumPowerKW: 150, expiresAt: +now + 3_600_000,
    }, [{ id: kind === "park" ? park.id : campus.id, operatorNames: [site.operatorName] }], at);
    assert.deepEqual((await read()).refreshProviders, [site.providerId]);
    // The operator identifies one occupied EVSE. We never need to choose which
    // of the four anonymous register slots it physically occupies.
    await refreshLiveProvider(pool, site.providerId, { now: () => now, inlineLiveRetention: false,
      downloadGermanFeed: () => Promise.resolve({ kind: "snapshot", sha256: "e".repeat(64), observedAt, fetchedAt: observedAt,
        quarantineCount: 0, observations: [{ providerEVSEKey: key, nativeIdentity: key, state: "occupied", observedAt,
          sourceReference: { providerId: site.providerId, sourceRecordId: key, qualityTier: "operator",
            observedAt, fetchedAt: observedAt, contentHash: "e".repeat(64), verifiedSiteInventory: site.id } }] }) });
    for (const kind of ["park", "campus"] as const) {
      const current = await read(kind);
      assert.deepEqual(current.candidates[0]?.availability, { total: 4, knownAvailable: 0, knownUnavailable: 1,
        unknown: 3, complete: false, observedAt });
    }
    assert.equal((await read("park", new Date(+now + 301_000))).candidates[0]?.availability.unknown, 4);
    const first = locations[0]?.chargingPoints[0];
    assert.ok(first);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=50 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId, first.id]);
    const partial = await read();
    assert.equal(partial.candidates[0]?.availability.unknown, 3);
    assert.deepEqual(partial.refreshProviders, []);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=$3 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId, first.id, site.powerKW]);
    await pool.query("UPDATE nextstop.availability_observations SET source_reference=source_reference-'verifiedSiteInventory' WHERE provider_id=$1",
      [site.providerId]);
    assert.equal((await read()).candidates[0]?.availability.unknown, 4);
  } finally {
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1", [site.providerId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
