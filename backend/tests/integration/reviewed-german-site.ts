import { eroundDirectoryParameter } from "../../src/persistence/viafrei-targets.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { availabilityQuery, PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedSiteParameter } from "../../src/persistence/reviewed-site-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { reviewedGermanSites, type ReviewedGermanSite } from "../../src/providers/mobilithek/reviewed-sites.js";

export async function verifyReviewedGermanSite(pool: Pool): Promise<void> {
  for (const site of reviewedGermanSites.filter(s => s.providerId === "ewe_go" || s.sharedOutlet)) {
    await verifySite(pool, site);
  }
}

async function verifySite(pool: Pool, site: ReviewedGermanSite): Promise<void> {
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
        connectors: ["DC Fahrzeugkupplung Typ Combo 2 (CCS)", ...(site.sharedOutlet?.registerRecord === sourceRecordId ? ["DC CHAdeMO"] : [])]
          .map(sourceValue => ({ sourceValue, maximumPowerKW: site.powerKW })),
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
    const read = (kind: "park" | "campus" = "park", at = now, minimumPowerKW: 100 | 150 = 150) => repo.read({
      candidateKind: kind, projectionId, minimumPowerKW, expiresAt: +at + 3_600_000, germanStatusPolicy: "lastReported",
    }, [{ id: kind === "park" ? park.id : campus.id, operatorNames: [site.operatorName] }], at);
    assert.deepEqual((await read()).refreshProviders, [site.providerId]);
    // The operator identifies one occupied EVSE. We never need to choose which
    // of the four anonymous register slots it physically occupies.
    await refreshLiveProvider(pool, site.providerId, { now: () => now, inlineLiveRetention: false,
      downloadGermanFeed: () => Promise.resolve({ kind: "snapshot", sha256: "e".repeat(64), observedAt, fetchedAt: observedAt,
        quarantineCount: 0, observations: [{ providerEVSEKey: key, nativeIdentity: key, state: "occupied", observedAt,
          sourceReference: { providerId: site.providerId, sourceRecordId: key, qualityTier: "operator",
            observedAt, fetchedAt: observedAt, contentHash: "e".repeat(64), verifiedSiteInventory: site.id } }] }) });
    if (!site.sharedOutlet) await verifyAvailabilityPlan(pool, projectionId, park.id, site.operatorName, now);
    for (const kind of ["park", "campus"] as const) {
      const current = await read(kind);
      assert.deepEqual(current.candidates[0]?.availability, { total: 4, knownAvailable: 0, knownUnavailable: 1,
        unknown: 3, complete: false, observedAt, validUntil: new Date(+now + 3_600_000).toISOString() });
    }
    const daysLater = await read("park", new Date(+now + 4 * 24 * 3600_000));
    assert.equal(daysLater.candidates[0]?.availability.knownUnavailable, 1);
    assert.deepEqual(daysLater.refreshProviders, [site.providerId]);
    if (site.sharedOutlet) {
      const { primary, secondary } = site.sharedOutlet;
      const sharedKeys = [primary, secondary].map(id => id.replaceAll("*", ""));
      const insert = async (keys: string[]) => pool.query(`INSERT INTO nextstop.availability_observations
        (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
        SELECT s.id,s.provider_id,k,k,'available',$1,jsonb_build_object('verifiedSiteInventory',$2::text)
        FROM nextstop.availability_snapshots s CROSS JOIN unnest($3::text[]) k WHERE s.provider_id=$4 AND s.status='active'`,
        [now,site.id,keys,site.providerId]);
      const counts = async (minimum: 100 | 150 = 150) => {
        const value = (await read("park",now,minimum)).candidates[0]!.availability;
        return [value.knownAvailable,value.knownUnavailable,value.unknown,value.total];
      };
      await insert(sharedKeys.slice(0,1));
      assert.deepEqual(await counts(),[0,1,3,4]); // The unreported alternate cable might be in use.
      await insert(sharedKeys.slice(1));
      assert.deepEqual(await counts(),[1,1,2,4]); // Two available cables, one available EVSE.
      // Alsfeld 19 Dec: the 174.8 kW CCS cable is available, the 100.28 kW
      // CHAdeMO cable on that same outlet has been taken out of service.
      await pool.query("UPDATE nextstop.availability_observations SET availability_state='out_of_service' WHERE provider_id=$1 AND provider_evse_key=$2",
        [site.providerId, sharedKeys[1]]);
      assert.deepEqual(await counts(),[1,1,2,4]);
      assert.deepEqual(await counts(100),[0,1,3,4]); // Both qualify, but disagree.
      await pool.query("UPDATE nextstop.availability_observations SET availability_state='reserved' WHERE provider_id=$1 AND provider_evse_key=$2",
        [site.providerId, sharedKeys[1]]);
      assert.deepEqual(await counts(),[0,2,2,4]);
      await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE provider_id=$1 AND provider_evse_key=$2",
        [site.providerId, sharedKeys[1]]);
      assert.deepEqual(await counts(),[0,2,2,4]); // An active CHAdeMO session also occupies the CCS outlet.
      await pool.query("DELETE FROM nextstop.availability_observations WHERE provider_id=$1 AND provider_evse_key=ANY($2)",
        [site.providerId, sharedKeys]);
    }
    const first = locations[0]?.chargingPoints[0];
    assert.ok(first);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=50 WHERE projection_id=$1 AND charging_point_id=$2",
      [projectionId, first.id]);
    const partial = await read();
    assert.equal(partial.candidates[0]?.availability.unknown, 3);
    // The pinned site no longer matches. Discover only the operator's possible
    // inventories, while all three selected slots stay unknown.
    assert.deepEqual(partial.refreshProviders, site.sharedOutlet ? [site.providerId]
      : ["chargecloud","ewe_go","ionity_ecomovement"]);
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

interface PlanNode {
  "Node Type": string;
  "Plan Rows": number;
  "Actual Loops": number;
  "Subplan Name"?: string;
  "Relation Name"?: string;
  "Index Cond"?: string;
  Plans?: PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

async function verifyAvailabilityPlan(pool: Pool, projection: string, park: string, operator: string, now: Date): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Enough unrelated observations to distinguish a selective index probe from a whole-snapshot scan.
    await client.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id, provider_id, provider_evse_key, native_identity, availability_state, observed_at, source_reference)
      SELECT snapshot.id, snapshot.provider_id, 'PLAN' || i, 'PLAN' || i, 'available', $1, '{}'::jsonb
      FROM nextstop.availability_snapshots snapshot CROSS JOIN generate_series(1,4096) i
      WHERE snapshot.provider_id = 'ewe_go' AND snapshot.status = 'active'`, [now]);
    await client.query("ANALYZE nextstop.availability_observations");
    const plan = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${availabilityQuery}`,
      [projection, "park", 11, JSON.stringify([{ id: park, operatorNames: [operator] }]),
        new Date(+now - 300_000), new Date(+now - 60_000), now, reviewedSiteParameter, true, eroundDirectoryParameter]);
    const nodes = planNodes(plan.rows[0]!["QUERY PLAN"][0]!.Plan);
    assert.equal(nodes.find(node => node["Subplan Name"] === "CTE requested")?.["Plan Rows"], 1);
    const readings = nodes.filter(node => node["Relation Name"] === "availability_observations" && node["Actual Loops"] > 0);
    assert.ok(readings.length > 0);
    for (const reading of readings) {
      assert.match(reading["Index Cond"] ?? "", /snapshot_id.*provider_evse_key/u,
        "Each selected EVSE must probe the snapshot and point key together.");
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
