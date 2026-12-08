import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { AvailabilitySnapshotWriter } from "../../src/persistence/availability-snapshot-writer.js";
import type { GermanPublication } from "../../src/persistence/german-availability-state.js";
import { reviewedGermanSites } from "../../src/providers/mobilithek/reviewed-sites.js";
import { verifyGermanRegistryKeys } from "./german-registry-keys.js";

export async function verifyGermanStateWriter(pool: Pool): Promise<void> {
  await verifyGermanRegistryKeys(pool);
  const writer = new AvailabilitySnapshotWriter(pool);
  const providerId = "ewe_go", site = reviewedGermanSites.find(s => s.providerId === providerId)!;
  const [a, b] = site.nativeEvseIds;
  assert.ok(a && b);
  const time = (day: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, day * 86_400)).toISOString();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const point = (id: string, state: NormalizedAvailabilityObservation["state"], day: number): NormalizedAvailabilityObservation => ({
    providerEVSEKey: id.replaceAll("*", ""), nativeIdentity: id, observedAt: time(day), state,
    sourceReference: { providerId, sourceRecordId: id, qualityTier: "operator", observedAt: time(day), fetchedAt: time(day),
      verifiedSiteInventory: site.id, contentHash: hash(id + state + day) },
  });
  const scope = await writer.germanRefreshScope(providerId);
  assert.equal(scope.cursor, undefined);
  const projectionId = scope.projectionId;
  const publish = async (rows: readonly NormalizedAvailabilityObservation[], day: number,
    publication: Omit<GermanPublication, "projectionId">) => {
    const id = randomUUID(), sourceHash = hash(id);
    await writer.create({ id, providerId, sourceHash, observedAt: time(day), fetchedAt: time(day) });
    const filtered = await writer.write(id, rows, { projectionId });
    const published = await writer.publish(id, filtered, 0, time(day), undefined,
      { ...(publication.kind === "snapshot" ? { siteInventories: [] } : {}), ...publication, projectionId });
    return { id: published, hash: sourceHash, filtered };
  };
  const observations = async (snapshot: string) => {
    const result = await pool.query<{ key: string; state: string; time: Date; source: NormalizedAvailabilityObservation["sourceReference"] }>(
      `SELECT native_identity AS key, availability_state AS state, observed_at AS time, source_reference AS source
       FROM nextstop.availability_observations WHERE snapshot_id=$1`, [snapshot]);
    return new Map(result.rows.map(row => [row.key, row]));
  };
  const legacy = randomUUID();
  try {
    // Pre-0023 production snapshots contain a sparse five-minute window, with no reliable cursor.
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,record_count)
      VALUES ($1,$2,$3,$4,$4,$4,'active',1)`, [legacy, providerId, hash("legacy"), time(0)]);
    await writer.write(legacy, [point(a, "available", 0)]);
    const partial = await publish([point(b, "occupied", 1), point("DE*EWE*E999999999", "available", 1)], 1, { kind: "delta" });
    assert.equal(partial.filtered, 1);
    assert.deepEqual([...((await observations(partial.id)).keys())].sort(), [a, b].sort());
    assert.equal((await observations(partial.id)).get(a)?.time.toISOString(), time(0));
    assert.equal((await writer.germanRefreshScope(providerId)).cursor, undefined);

    const full = await publish([point(a, "occupied", -1), point(b, "occupied", 1)], 2, { kind: "snapshot", relayCursorAt: time(2) });
    assert.equal((await observations(full.id)).get(a)?.state, "available");
    assert.deepEqual((await writer.germanRefreshScope(providerId)).cursor, { fullFetchedAt: time(2), lastFetchedAt: time(2) });
    const same = await writer.confirmGermanSourceHash(providerId, full.hash, time(2), time(3),
      { kind: "snapshot", projectionId, relayCursorAt: time(3) });
    assert.equal(same, full.id);
    assert.equal((await observations(full.id)).get(b)?.time.toISOString(), time(1));
    const delta = await publish([point(b, "occupied", 1)], 4, { kind: "delta", relayCursorAt: time(4) });
    assert.equal(delta.id, full.id);
    assert.deepEqual((await writer.germanRefreshScope(providerId)).cursor, { fullFetchedAt: time(3), lastFetchedAt: time(4) });

    const revoked = await publish([], 5, { kind: "delta", relayCursorAt: time(5), withdrawnSiteInventoryIds: [site.id] });
    assert.notEqual(revoked.id, full.id);
    assert.equal((await observations(revoked.id)).get(a)?.source.verifiedSiteInventory, undefined);
    assert.equal((await observations(full.id)).get(a)?.source.verifiedSiteInventory, site.id);
    const removed = await publish([point(b, "available", 6)], 6, { kind: "snapshot", relayCursorAt: time(6) });
    const absent = (await observations(removed.id)).get(a);
    assert.equal(absent?.state, "unknown");
    assert.equal(absent?.source.removed, true);
    assert.equal(absent?.time.toISOString(), time(6));
    const delayed = await publish([point(a, "available", 5)], 7, { kind: "delta" });
    assert.equal((await observations(delayed.id)).get(a)?.source.removed, true);
    assert.equal((await writer.germanRefreshScope(providerId)).cursor, undefined);
    await assert.rejects(publish([point(a, "available", 4)], 4, { kind: "snapshot" }), /Out-of-order/u);
    const restored = await publish([point(a, "reserved", 8)], 8, { kind: "delta" });
    assert.equal((await observations(restored.id)).get(a)?.state, "reserved");
    const equalTime = await publish([point(a, "available", 8)], 9, { kind: "delta" });
    assert.equal((await observations(equalTime.id)).get(a)?.state, "unknown");
    const conflictingReplay = await publish([point(a, "available", 8)], 9.5, { kind: "delta" });
    assert.equal(conflictingReplay.id, equalTime.id);
    const empty = await publish([], 10, { kind: "snapshot", relayCursorAt: time(10) });
    assert.ok([...(await observations(empty.id)).values()].every(row => row.source.removed === true));
    assert.equal((await writer.activeFresh([providerId], time(11), time(12))).length, 0);
    assert.equal((await writer.activeFresh([providerId], time(11), time(12), true))[0]?.id, empty.id);
    assert.equal((await writer.activeFresh([providerId], time(8), time(9), true)).length, 0);
    await assert.rejects(writer.confirmGermanSourceHash(providerId, empty.hash, time(10), time(11),
      { kind: "snapshot", projectionId: randomUUID(), relayCursorAt: time(11) }), /projection changed/u);
    // A snapshot scoped to yesterday's active registry cannot supply today's incremental cursor or hash hit.
    await pool.query("UPDATE nextstop.availability_snapshots SET german_projection_id=$2 WHERE id=$1", [empty.id, randomUUID()]);
    await writer.write(empty.id, [point("DE*EWE*E999999999", "available", 10)]);
    assert.equal((await writer.germanRefreshScope(providerId)).cursor, undefined);
    assert.equal(await writer.confirmGermanSourceHash(providerId, empty.hash, time(10), time(11),
      { kind: "snapshot", projectionId, relayCursorAt: time(11) }), undefined);
    const rebased = await publish([point(b, "available", 12)], 12, { kind: "snapshot", relayCursorAt: time(12) });
    const newKeys = await observations(rebased.id);
    assert.deepEqual([...newKeys.keys()].sort(), [a, b].sort());
    assert.equal(newKeys.get(a)?.source.removed, true);
    assert.equal((await writer.germanRefreshScope(providerId)).cursor?.fullFetchedAt, time(12));
  } finally {
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1", [providerId]);
  }
  await verifyCatalogPublication(pool);
  await verifyEcoRelayScopeReplacement(pool);
}

async function verifyEcoRelayScopeReplacement(pool: Pool): Promise<void> {
  const providerId = "ionity_ecomovement", writer = new AvailabilitySnapshotWriter(pool);
  const { projectionId } = await writer.germanRefreshScope(providerId);
  const site = reviewedGermanSites.find(site => site.providerId === providerId)!;
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 8, minute)).toISOString();
  const full = async (version: number, event: number, uids: readonly string[]) => {
    const snapshot = randomUUID();
    await writer.create({ id: snapshot, providerId, observedAt: at(version), fetchedAt: at(version+10), sourceHash: String(version).repeat(64) });
    const observations = uids.map((relayEVSEUid, index): NormalizedAvailabilityObservation => ({
      providerEVSEKey: site.evseKeys[index]!, nativeIdentity: site.nativeEvseIds[index]!, state: "available", observedAt: at(event),
      sourceReference: { providerId, sourceRecordId: site.nativeEvseIds[index]!, qualityTier: "open_data", observedAt: at(event),
        fetchedAt: at(version+10), contentHash: String(version).repeat(64), relayEVSEUid },
    }));
    const count = await writer.write(snapshot, observations, { projectionId });
    await writer.publish(snapshot,count,0,at(version+10),undefined,
      { kind: "snapshot",projectionId,relayCursorAt: at(version+10),siteInventories: [] });
  };
  try {
    await full(1,5,["first","before","gone"]);
    assert.equal((await writer.germanRefreshScope(providerId)).cursor?.ecoMovementEVSEKeys?.size,3);
    // The later complete inventory carries older EVSE status timestamps. Retaining
    // those states must not restore a moved or missing location's relay row ID.
    await full(2,1,["first","after"]);
    assert.deepEqual((await writer.germanRefreshScope(providerId)).cursor?.ecoMovementEVSEKeys,new Map([["first",site.evseKeys[0]!]]));
  } finally { await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1",[providerId]); }
}

async function verifyCatalogPublication(pool: Pool): Promise<void> {
  const providerId = "enbw", nativeIdentity = "DE*EBW*E906628*1", key = "DEEBWE9066281";
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 8, minute)).toISOString();
  const inventory: GermanSiteInventory = {
    providerId, locationId: "309618", nativeSiteId: "800006972", operatorName: "ENBW", postalCode: "85053",
    city: "Ingolstadt", address: "Eriagstraße 13", latitude: 48.74866, longitude: 11.47034,
    points: [{ evseKey: key, powerKW: 300, connector: "DC Fahrzeugkupplung Typ Combo 2 (CCS)" }],
    observedAt: at(0), fetchedAt: at(1), contentHash: "a".repeat(64), sourceUrl: "https://example.test/309618",
  };
  const snapshot = (minute: number, sites?: readonly GermanSiteInventory[]) =>
    refreshLiveProvider(pool, providerId, {
      now: () => new Date(at(minute)), inlineLiveRetention: false,
      downloadGermanFeed: () => Promise.resolve({
        kind: sites === undefined ? "delta" : "snapshot", sha256: createHash("sha256").update(String(minute)).digest("hex"),
        observedAt: at(minute), fetchedAt: at(minute), relayCursorAt: at(minute), quarantineCount: 0,
        ...(sites === undefined ? {} : { siteInventories: sites }),
        observations: [{ providerEVSEKey: key, nativeIdentity, state: minute === 1 ? "available" : "occupied",
          observedAt: at(minute), sourceReference: { providerId, sourceRecordId: nativeIdentity, qualityTier: "operator",
            observedAt: at(minute), fetchedAt: at(minute), contentHash: "b".repeat(64) } }],
      }),
    });
  const sites = () => pool.query("SELECT location_id FROM nextstop.german_site_inventories WHERE provider_id=$1", [providerId]);
  try {
    await snapshot(1, [inventory]);
    assert.equal((await sites()).rowCount, 1);
    const updated = await snapshot(2);
    assert.equal((await pool.query<{availability_state: string}>("SELECT availability_state FROM nextstop.availability_observations WHERE snapshot_id=$1 AND provider_evse_key=$2",
      [updated.snapshotId, key])).rows[0]?.availability_state, "occupied");
    const scope = await new AvailabilitySnapshotWriter(pool).germanRefreshScope(providerId);
    assert.equal(scope.cursor?.siteInventoryObservedAt, at(0));
    await assert.rejects(snapshot(3, [{ ...inventory, providerId: "chargecloud" }]), /Foreign operator inventory/u);
    assert.equal((await sites()).rowCount, 1);
    await snapshot(4, []);
    assert.equal((await sites()).rowCount, 0);
  } finally {
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1", [providerId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1", [providerId]);
  }
}
