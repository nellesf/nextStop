import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

// Reduced mixed-voltage site. Test the same selection first via local discovery,
// then via exact EVSE IDs without lending the site's voltage to another outlet.
export async function verifyTeslaVoltage(pool: Pool) {
  const projectionId = randomUUID(), now = new Date("2026-12-20T08:30:00Z");
  const time = now.toISOString(), hash = "a".repeat(64), operator = "Tesla Germany GmbH";
  const providerId = bundesnetzagenturDescriptor.id, connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const coordinate = { latitude: 54.474, longitude: 9.541 };
  const site: GermanSiteInventory = {
    providerId: "tesla_de", locationId: "315353", nativeSiteId: "busdorf", operatorName: "Tesla, Inc.",
    city: "Busdorf", postalCode: "24866", address: "Wittgenstein 9", ...coordinate,
    observedAt: time, fetchedAt: time, contentHash: hash, sourceUrl: "https://example.test/locations/315353",
    points: [250, 415, 415].map((powerKW, i) => ({ powerKW, connector, evseKey: "DETSLEBUS" + i })),
  };
  const sourceReference = {
    providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
    observedAt: time, fetchedAt: time, contentHash: hash
  };
  const record: NormalizedLocationObservation = {
    rawPayload: {}, location: {
      id: randomUUID(), name: operator, operatorName: operator, active: true, coordinate, sourceReference,
      address: { postalCode: site.postalCode, city: site.city, street: "Wittgenstein", houseNumber: "9" },
      chargingPoints: site.points.map(point => ({
        id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: point.powerKW,
        connectors: [{ sourceValue: connector, maximumPowerKW: point.powerKW }], availability: { state: "unknown", isLive: false }, sourceReference
      })),
    }
  };
  const readings: NormalizedAvailabilityObservation[] = site.points.map(({ evseKey }, i) => ({
    providerEVSEKey: evseKey, nativeIdentity: evseKey, observedAt: time, state: i === 0 ? "available" : i === 1 ? "occupied" : "unknown",
    sourceReference: {
      ...sourceReference, providerId: site.providerId, sourceRecordId: evseKey, qualityTier: "operator",
      ...(i > 0 && { tesla800V: true })
    },
  }));
  const parks = buildChargingParkProjection([record.location]);
  const campuses = buildChargingCampusProjection([record.location], parks);
  const jobs: SiteStatusTask[] = [], codec = new AvailabilityContextCodec("test-voltage-only-not-a-real-signing-key");
  const service = new CandidateAvailability(codec, new PostgresCandidateAvailability(pool, {
    enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
  }), { signal: () => assert.fail("unexpected bulk request") }, () => now);
  const check = async (minimumPowerKW: 250 | 300, provider: "german_nearby" | "tesla_de", duplicate = false) => {
    const request = {
      context: codec.encode({
        nonce: randomUUID(), projectionId, candidateKind: "campus", minimumPowerKW,
        expiresAt: +now + 3_600_000, germanStatusPolicy: "lastReported"
      }),
      candidates: [{ id: campuses[0]!.id, operatorNames: [operator] }]
    };
    const prior = jobs.length;
    assert.equal((await service.read(request)).candidates[0]!.availability.voltage800, undefined);
    const task = jobs[prior]!;
    assert.equal(task.providerId, provider);
    await publishSiteStatus(pool, task, {
      german: {
        discover: () => Promise.resolve({
          siteInventories: [site], geographicClaims: [], fetchedAt: time,
          sourceRevisions: { enbw: time, tesla_de: time, ewe_go: time, chargecloud: time, ionity_ecomovement: time },
          observations: () => Promise.resolve(readings)
        }),
        read: () => Promise.resolve(duplicate ? [...readings, readings[1]!] : readings),
      },
      swiss: { readTargeted: () => assert.fail() }, viaFrei: { read: () => assert.fail() },
    }, error => { throw error; }, () => now);
    const answer = await service.read(request);
    assert.equal(answer.refreshPending, false);
    assert.equal(jobs.length, prior + 1);
    const value = answer.candidates[0]!.availability;
    assert.deepEqual(value.voltage800, duplicate ? { total: 1, reported: 0 } : { total: 2, reported: 1 });
    assert.deepEqual([value.knownAvailable, value.knownUnavailable, value.unknown],
      [minimumPowerKW === 250 ? 1 : 0, duplicate ? 0 : 1, duplicate ? 2 : 1]);
  };
  const writer = new ProjectionWriter(pool);
  try {
    await writer.create({
      id: projectionId, sourceDatasetHash: hash, sourceObservedAt: time, builtAt: time,
      activeSources: [providerId], unavailableSources: [], coverageStatus: "complete"
    });
    await writer.writeObservations(projectionId, [record]);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, {
      locationCount: 1, chargingPointCount: 3, parkCount: 1, campusCount: 1,
      quarantineCount: 0, conflictCount: 0
    }, time);
    await check(250, "german_nearby");
    await check(300, "german_nearby");
    for (const [i, point] of record.location.chargingPoints.entries()) {
      await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=$3,provider_evse_key=$3,
        canonical_evse_identity=$3,identity_decision='exact' WHERE projection_id=$1 AND charging_point_id=$2`,
        [projectionId, point.id, site.points[i]!.evseKey]);
    }
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues(provider_id,fetched_at) VALUES ('tesla_de',$1)", [now]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,issuer_evidence)
      VALUES ('tesla_de',$1,ARRAY['Tesla'],jsonb_build_object('catalogueUnixSeconds',extract(epoch FROM $2::timestamptz),
        'exactEVSEKeys',$3::text[]))`, [site.locationId, now, site.points.map(p => p.evseKey)]);
    await check(250, "tesla_de");
    await check(300, "tesla_de");
    await check(300, "tesla_de", true);
  } finally {
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=$1", [record.location.id]);
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(j => j.receiptKey)]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='tesla_de' AND location_id=$1", [site.locationId]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='tesla_de'");
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
