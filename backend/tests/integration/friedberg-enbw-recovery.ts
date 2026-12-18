import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { AvailabilitySnapshotWriter } from "../../src/persistence/availability-snapshot-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanLiveFeed } from "../../src/providers/mobilithek/observations.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";

// Synthetic register and relay records. Reproduce the two anonymous installations
// at Friedberg and a separate, individually identifiable point on the same feed.
const operatorName = "EnBW mobility+ AG und Co.KG";
const ratings = [150, 150, 22, 300, 300];
const nativeIDs = ratings.map((_, i) => "DE*EBW*E999991*" + (i + 1));
const exactID = "DE*EBW*E999992*1";
const coordinate = { latitude: 48.27, longitude: 10.15 };
const address = { city: "Teststadt", postalCode: "81234", street: "Musterstraße", houseNumber: "21" };
const time = (seconds: number) => new Date(Date.parse("2026-12-18T07:00:00Z") + seconds * 1000);
const initial = time(0).toISOString();
const hash = "d".repeat(64);

function station(powers: number[], identified = false): NormalizedLocationObservation {
  const sourceReference = { providerId: bundesnetzagenturDescriptor.id, sourceRecordId: randomUUID(),
    qualityTier: "authority" as const, observedAt: initial, fetchedAt: initial, contentHash: hash };
  const key = exactID.replaceAll("*", "");
  return { rawPayload: {}, location: {
    id: randomUUID(), name: operatorName, operatorName, active: true, sourceReference,
    coordinate: identified ? { ...coordinate, latitude: 49.27 } : coordinate,
    address: identified ? { ...address, houseNumber: "31" } : address,
    chargingPoints: powers.map(maximumPowerKW => ({
      id: randomUUID(), identityDecision: identified ? "exact" : "unresolved",
      ...(identified ? { nativeIdentity: exactID, canonicalEVSEIdentity: key, providerEVSEKey: key } : {}),
      maximumPowerKW, connectors: [{ maximumPowerKW,
        sourceValue: maximumPowerKW === 22 ? "AC Typ 2 Steckdose" : "DC Fahrzeugkupplung Typ Combo 2 (CCS)" }],
      availability: { state: "unknown", isLive: false }, sourceReference,
    })),
  } };
}

function recoveredCatalogue(at: string) {
  const catalogue = new GermanSiteCatalogue("enbw", at);
  catalogue.add({ source: "datex2_enbw", publish: true, country: "DEU", id: "990001",
    original_id: "synthetic-friedberg", coordinates: coordinate, operator: { name: "ENBW" },
    address: "Musterstraße 21", postal_code: address.postalCode, city: address.city,
    charging_pool: [{ evses: ratings.map((kw, index) => ({
      evse_id: nativeIDs[index], presence: "PRESENT", status: "AVAILABLE",
      connectors: [{ power_type: kw === 22 ? "AC_3_PHASE" : "DC", standard: kw === 22 ? "IEC_62196_T2" : "IEC_62196_T2_COMBO",
        format: kw === 22 ? "SOCKET" : "CABLE", max_electric_power: kw * 1000 }],
    })) }],
  }, at);
  const result = catalogue.reconciliation();
  assert.equal(result.siteInventories.length, 1);
  return result;
}

export async function verifyFriedbergEnbwRecovery(pool: Pool): Promise<void> {
  const projectionId = randomUUID();
  const records = [station(ratings.slice(0, 3)), station(ratings.slice(3)), station([300], true)];
  const locations = records.map(record => record.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations, parks);
  const site = campuses.find(campus => campus.chargingPointCount === 5);
  const exact = campuses.find(campus => campus.chargingPointCount === 1);
  assert.ok(site && exact);
  const writer = new ProjectionWriter(pool);
  const repo = new PostgresCandidateAvailability(pool);
  const scope = () => new AvailabilitySnapshotWriter(pool).germanRefreshScope("enbw");
  const check = async (second: number, id: string, minimumPowerKW: 150 | 300, expected: number[], retry?: boolean) => {
    const now = time(second);
    const result = await repo.read({ projectionId, candidateKind: "campus", minimumPowerKW,
      expiresAt: +now + 3_600_000, germanStatusPolicy: "lastReported" }, [{ id, operatorNames: [operatorName] }], now);
    const counts = result.candidates[0]?.availability;
    assert.ok(counts);
    assert.deepEqual([counts.knownAvailable, counts.knownUnavailable, counts.unknown], expected);
    if (retry !== undefined) assert.equal(result.refreshProviders.includes("enbw"), retry, "EnBW demand at " + second);
    if (retry !== undefined) assert.equal(result.refreshScopes?.get(id)?.get(operatorName)?.providers.includes("enbw"),
      retry && counts.unknown > 0, "EnBW unresolved catalogue demand at " + second);
  };
  const refresh = async (second: number, change: Pick<GermanLiveFeed, "kind" | "siteInventories" | "geographicClaims">,
    expectedAttempt?: string) => {
    const now = time(second), at = now.toISOString();
    const keys = change.kind === "delta" ? [exactID] : [...nativeIDs, exactID];
    const sha256 = createHash("sha256").update(at).digest("hex");
    await refreshLiveProvider(pool, "enbw", { now: () => now, inlineLiveRetention: false,
      downloadGermanFeed: (providerId, options) => {
        assert.equal(options?.unconfirmedCatalogAt, expectedAttempt);
        return Promise.resolve<GermanLiveFeed>({ ...change, sha256, observedAt: at, fetchedAt: at, relayCursorAt: at,
          quarantineCount: 0, observations: keys.map(nativeIdentity => ({
            providerEVSEKey: nativeIdentity.replaceAll("*", ""), nativeIdentity, observedAt: at,
            state: nativeIdentity === nativeIDs[1] || change.kind === "delta" ? "occupied" : "available",
            sourceReference: { providerId, sourceRecordId: nativeIdentity, qualityTier: "operator",
              contentHash: sha256, observedAt: at, fetchedAt: at },
          })) });
      },
    });
  };
  await writer.create({ id: projectionId, sourceDatasetHash: hash, builtAt: initial, sourceObservedAt: initial,
    coverageStatus: "complete", activeSources: [bundesnetzagenturDescriptor.id], unavailableSources: [] });
  try {
    await writer.writeObservations(projectionId, records);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, { locationCount: 3, chargingPointCount: 6, parkCount: 2, campusCount: 2,
      quarantineCount: 0, conflictCount: 0 }, initial);

    // An empty replacement without a receipt used to suppress all retries for a day.
    await refresh(0, { kind: "snapshot", siteInventories: [] });
    assert.equal((await scope()).unconfirmedCatalogAt, initial);
    await check(1, exact.id, 300, [1, 0, 0]);
    await refresh(90, { kind: "delta" }, initial);
    await check(91, exact.id, 300, [0, 1, 0]);
    const pending = await scope();
    assert.equal(pending.cursor?.fullFetchedAt, initial);
    assert.equal(pending.cursor?.lastFetchedAt, time(90).toISOString());
    assert.equal(pending.unconfirmedCatalogAt, initial);
    await check(299, site.id, 150, [0, 0, 4], false);
    await check(300, site.id, 300, [0, 0, 2], true);

    await refresh(301, { kind: "snapshot", ...recoveredCatalogue(time(301).toISOString()) }, initial);
    assert.equal((await scope()).unconfirmedCatalogAt, undefined);
    await check(302, site.id, 150, [3, 1, 0], false);
    await check(302, site.id, 300, [2, 0, 0], false);

    // An explicitly verified empty result is authoritative until the ordinary daily refresh.
    await refresh(400, { kind: "snapshot", siteInventories: [], geographicClaims: [] });
    assert.equal((await scope()).unconfirmedCatalogAt, undefined);
    await check(400 + 301, site.id, 300, [0, 0, 2], false);
    await check(400 + 86_399, site.id, 300, [0, 0, 2], false);
    await check(400 + 86_401, site.id, 300, [0, 0, 2], true);

    // A legacy snapshot without a catalogue timestamp must not inherit a receipt.
    await pool.query(`UPDATE nextstop.availability_snapshots SET german_site_catalog_at=NULL
      WHERE status='active' AND provider_id='enbw' AND german_projection_id=$1`, [projectionId]);
    assert.equal((await scope()).cursor, undefined);
    await check(401, site.id, 300, [0, 0, 2], true);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='enbw' AND location_id='990001'");
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='enbw'");
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw' AND location_id='990001'");
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id='enbw' AND german_projection_id=$1", [projectionId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
