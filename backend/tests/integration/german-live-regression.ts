import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import type { NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { PostgresLiveRefreshControl } from "../../src/persistence/live-refresh-control.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanLiveProviderId } from "../../src/providers/mobilithek/live-provider.js";

export async function verifyGermanLiveAvailability(pool: Pool, base: NormalizedLocationObservation): Promise<void> {
  const now = new Date("2026-12-07T06:35:50Z"), time = (seconds: number) => new Date(+now + seconds * 1_000).toISOString();
  const ids = ["DE*TSL*E1", "DE*EWE*E2", "DE*ABC*E3", "DE*FAS*E4900301", "DE*IOY*E5", "DE*EBW*E6", "DE*ABC*E3"];
  const providerId = bundesnetzagenturDescriptor.id;
  const point = base.location.chargingPoints[0]; assert.ok(point);
  const records = ids.map((nativeIdentity, index): NormalizedLocationObservation => {
    const sourceReference = { ...point.sourceReference, providerId, sourceRecordId: `station-${index}` };
    return { ...base, location: { ...base.location, id: randomUUID(), operatorName: "Example", sourceReference,
      coordinate: { ...base.location.coordinate, longitude: index === 6 ? 14 : base.location.coordinate.longitude },
      chargingPoints: [{ ...point, id: randomUUID(), nativeIdentity, providerEVSEKey: nativeIdentity.replaceAll("*", ""),
        canonicalEVSEIdentity: nativeIdentity.replaceAll("*", ""), maximumPowerKW: index === 6 ? 22 : 300, sourceReference }] } };
  });
  const locations = records.map(record => record.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  const projectionId = randomUUID(), writer = new ProjectionWriter(pool);
  await writer.create({ id: projectionId, sourceDatasetHash: "2".repeat(64), sourceObservedAt: time(-100), builtAt: time(-100),
    coverageStatus: "complete", activeSources: [providerId], unavailableSources: [] });
  await writer.writeObservations(projectionId, records); await writer.writeParks(projectionId, parks); await writer.writeCampuses(projectionId, campuses);
  await writer.publish(projectionId, { locationCount: records.length, chargingPointCount: ids.length, parkCount: parks.length,
    campusCount: campuses.length, quarantineCount: 0, conflictCount: 0 }, time(-80));
  const campus = campuses.find(entry => entry.chargingPointCount === 6); assert.ok(campus);
  const park = parks.find(entry => entry.chargingPointCount === 6); assert.ok(park);
  const repo = new PostgresCandidateAvailability(pool);
  const read = (kind: "park" | "campus" = "campus", at = now, lastReported = true) => repo.read({ projectionId, candidateKind: kind, minimumPowerKW: 150,
    ...(lastReported ? { germanStatusPolicy: "lastReported" as const } : {}),
    expiresAt: +now + 3_600_000 }, [{ id: kind === "campus" ? campus.id : park.id, operatorNames: ["Example"] }], at);
  const request = { requestId: randomUUID(), route: { type: "LineString" as const, coordinates: [[10, 52], [10.2, 52]] as const },
    criteria: { distanceRangeMeters: { minimum: 15_000, maximum: 50_000 } as const, minimumChargingPoints: 2 as const, minimumPowerKW: 150 as const } };
  const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec("integration-key-for-german-live-status-only"), () => now, undefined, "inline");
  const control = new PostgresLiveRefreshControl(pool);
  const refresh = (id: GermanLiveProviderId, seconds: number,
    entries: readonly (readonly [number, NormalizedAvailabilityObservation["state"], number])[]) => {
    const observations = entries.map(([index, state, observed]): NormalizedAvailabilityObservation => {
      const nativeIdentity = ids[index]; assert.ok(nativeIdentity);
      return { nativeIdentity, providerEVSEKey: nativeIdentity.replaceAll("*", ""), state, observedAt: time(observed),
        sourceReference: { providerId: id, sourceRecordId: nativeIdentity, qualityTier: "operator", observedAt: time(observed),
          fetchedAt: time(0), contentHash: "f".repeat(64) } };
    });
    return refreshLiveProvider(pool, id, { now: () => now, inlineLiveRetention: false, downloadGermanFeed: () => Promise.resolve({
      observedAt: time(seconds), fetchedAt: time(0), sha256: createHash("sha256").update(JSON.stringify([id, seconds, entries])).digest("hex"),
      kind: "delta", quarantineCount: 0, observations }) });
  };
  try {
    const cold = await read();
    assert.deepEqual(cold.refreshProviders, ["chargecloud", "enbw", "ewe_go", "ionity_ecomovement", "tesla_de"]);
    assert.equal(cold.candidates[0]?.availability.unknown, 6);
    const [chargecloud, tesla] = await Promise.all([control.acquire("chargecloud"), control.acquire("tesla_de")]);
    assert.ok(chargecloud.lease); assert.ok(tesla.lease);
    assert.equal((await control.acquire("chargecloud")).lease, undefined);
    await control.finish(chargecloud.lease, false); await control.finish(tesla.lease, true);
    assert.equal((await control.acquire("chargecloud")).retryable, true);
    assert.equal((await control.acquire("tesla_de")).retryable, false);
    // Duplicate E3 also exists in another park, below the requested power threshold.
    const oldChange = -4 * 24 * 60 * 60;
    const first = [[1, "available", -14], [2, "available", -14], [3, "available", oldChange], [5, "occupied", -14]] as const;
    const published = await refresh("chargecloud", -13, first);
    assert.equal(published.kind, "published");
    assert.deepEqual(await refresh("chargecloud", -13, first), { kind: "unchanged", snapshotId: published.snapshotId });
    await refresh("tesla_de", -12, [[0, "available", -15]]);
    for (const kind of ["park", "campus"] as const) {
      const result = await read(kind); assert.deepEqual(result.refreshProviders, ["enbw", "ewe_go", "ionity_ecomovement"]);
      // EWE and EnBW refresh points that already have statuses. Only the
      // Eco-Movement refresh could resolve either remaining unknown point.
      assert.deepEqual(result.refreshScopes?.get(kind === "park" ? park.id : campus.id)?.get("Example")?.providers,
        ["ionity_ecomovement"]);
      assert.deepEqual(result.candidates[0]?.availability, { knownAvailable: 3, knownUnavailable: 1, total: 6, unknown: 2,
        complete: false, observedAt: time(oldChange), validUntil: time(3600) });
    }
    const oldClient = await read("park", now, false);
    assert.deepEqual(oldClient.candidates[0]?.availability, { knownAvailable: 2, knownUnavailable: 1, total: 6, unknown: 3,
      complete: false, observedAt: time(-15) });
    // Previously published reports must never escape through the default search.
    const staticSearch = new PostGISCandidateSearch(pool, new SignedPaginationCodec("integration-key-for-german-live-status-only"), () => now);
    const staticPage = await staticSearch.search(request);
    assert.equal(staticPage.availabilityContext, undefined);
    assert.equal(staticPage.reportedAvailabilityContext, undefined);
    assert.deepEqual(staticPage.candidates[0]?.availability, {
      knownAvailable: 0, knownUnavailable: 0, unknown: 6, total: 6, complete: false, observedAt: null,
    });
    const inline = await search.search(request);
    assert.equal(inline.candidates.length, 1);
    assert.equal(inline.candidates[0]?.availability.knownAvailable, 3);
    assert.equal(inline.candidates[0]?.availability.observedAt, time(oldChange));
    assert.equal(inline.candidates[0]?.availability.validUntil, time(3600));
    const codec = new AvailabilityContextCodec("integration-key-for-german-live-status-only");
    const demand = new PostGISCandidateSearch(pool, new SignedPaginationCodec("integration-key-for-german-live-status-only"), () => now, codec);
    const page = await demand.search(request);
    assert.ok(page.reportedAvailabilityContext && page.availabilityContext);
    assert.equal(codec.decode(page.reportedAvailabilityContext, now).germanStatusPolicy, "lastReported");
    assert.equal(codec.decode(page.availabilityContext, now).germanStatusPolicy, undefined);

    // The operator and chargecloud disagree on the Tesla point. Omitted delta keys keep their state.
    await refresh("chargecloud", -9, [[0, "occupied", -10], [1, "available", -18]]);
    const conflicted = (await read()).candidates[0]?.availability;
    assert.deepEqual(conflicted, { knownAvailable: 2, knownUnavailable: 1, total: 6, unknown: 3,
      complete: false, observedAt: time(oldChange), validUntil: time(3600) });
    assert.equal((await search.search(request)).candidates[0]?.availability.unknown, 3);
    await assert.rejects(refresh("chargecloud", -11, [[1, "available", -12]]), /Out-of-order/u);
    // Last report for E6 was occupied at -14. A delayed free event at -15 cannot restore it.
    await refresh("chargecloud", -7, [[5, "available", -15]]);
    assert.deepEqual((await read()).candidates[0]?.availability, conflicted);
    await refresh("chargecloud", -4, [[5, "available", -5]]);
    assert.equal((await read()).candidates[0]?.availability.knownAvailable, 3);
    await assert.rejects(refreshLiveProvider(pool, "tesla_de", { downloadGermanFeed: () => Promise.reject(new Error("offline")) }), /offline/u);
    assert.equal((await read("park", new Date(+now + 301_000))).candidates[0]?.availability.knownAvailable, 3);
    assert.equal((await read("park", new Date(+now + 301_000), false)).candidates[0]?.availability.unknown, 6);
    await refresh("ewe_go", oldChange, [[1, "occupied", oldChange]]);
    await refresh("enbw", oldChange, [[5, "available", oldChange]]);
    await refresh("ionity_ecomovement", oldChange, [[4, "reserved", oldChange], [3, "available", oldChange]]);
    for (const kind of ["park", "campus"] as const) {
      const covered = await read(kind);
      assert.deepEqual(covered.refreshProviders, []);
      assert.deepEqual(covered.candidates[0]?.availability, { knownAvailable: 2, knownUnavailable: 1,
        total: 6, unknown: 3, complete: false, observedAt: time(oldChange), validUntil: time(3600) });
    }
    // The same Fastned EVSE is already known to chargecloud. Competing reports
    // on that key produce one unknown point in the signed and inline paths.
    await refresh("ionity_ecomovement", -1, [[3, "occupied", -1]]);
    assert.equal((await read()).candidates[0]?.availability.unknown,4);
    assert.equal((await search.search(request)).candidates[0]?.availability.unknown,4);
  } finally {
    await pool.query("DELETE FROM nextstop.german_live_refresh_control");
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id IN ('chargecloud','tesla_de','ewe_go','enbw','ionity_ecomovement')");
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id = $1", [projectionId]);
  }
}
