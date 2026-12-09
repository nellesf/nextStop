import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { ViaFreiObservation, ViaFreiSite } from "../../src/providers/viafrei/client.js";

export async function verifyViaFreiSiteAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), eco = randomUUID(), other = randomUUID(), jet = "JET Tankstellen Deutschland GmbH";
  const registerCCS = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const now = new Date("2026-12-09T10:00:00Z"), time = now.toISOString(), hash = "c".repeat(64);
  const providerId = bundesnetzagenturDescriptor.id;
  function station(operatorName: string, index: number, power: number): NormalizedLocationObservation {
    const sourceReference = { providerId, sourceRecordId: String(index), qualityTier: "authority" as const,
      contentHash: hash, observedAt: time, fetchedAt: time };
    const key = "DEJETE597710" + index;
    return { rawPayload: {}, location: { id: randomUUID(), name: operatorName, operatorName,
      active: true, sourceReference, coordinate: { latitude: 48.24160, longitude: 9.87474 },
      address: { postalCode: "88471", city: "Laupheim", street: "Kässbohrerstraße", houseNumber: "2" },
      chargingPoints: [{ id: randomUUID(), identityDecision: "exact", nativeIdentity: key,
        providerEVSEKey: key, canonicalEVSEIdentity: key, maximumPowerKW: power,
        connectors: [{sourceValue: registerCCS,maximumPowerKW: power}], availability: { state: "unknown", isLive: false },sourceReference }] } };
  }
  const stations = [station(jet,1,400),station(jet,2,300),station("Unrelated GmbH",3,400)];
  const locations = stations.map(s => s.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks);
  const park = parks[0], campus = campuses[0]; assert.ok(park && campus);
  const writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  const read = (minimumPowerKW: MinimumPowerKW, operatorNames = [jet], kind: "park" | "campus" = "park", latest = true) =>
    repo.read({ projectionId,candidateKind: kind,minimumPowerKW,expiresAt: +now+3_600_000,
      ...(latest ? {germanStatusPolicy: "lastReported" as const} : {}) },
    [{ id: kind === "park" ? park.id : campus.id,operatorNames }],now);
  const report: ViaFreiObservation = { providerId: "viafrei", operator: "jet", total: 2, knownAvailable: 1,
    knownUnavailable: 1, unknown: 0, observedAt: "2026-12-08T19:00:00Z", fetchedAt: time, stale: true,
    minimumReportedPowerKW: 200, contentHash: hash, sourceRecordId: "site-1246051", attribution: "Monta via ViaFrei",
    sourceUrl: "https://mcp.viafrei.de/mcp" };
  const clock = () => now;
  try {
    await writer.create({ id: projectionId,sourceDatasetHash: hash,sourceObservedAt: time,builtAt: time,
      activeSources: [providerId],unavailableSources: [],coverageStatus: "complete" });
    await writer.writeObservations(projectionId,stations);
    await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount: 3,chargingPointCount: 3,parkCount: 1,campusCount: 1,
      quarantineCount: 0,conflictCount: 0 },time);
    const pending = await read(150), anchor = pending.refreshSiteIds?.[0]; assert.ok(anchor);
    const target = { projectionId, anchorLocationId: anchor };
    assert.deepEqual(pending.refreshProviders,[]);
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);
    assert.equal((await read(350)).refreshSiteIds,undefined); // No such public equipment rating.
    assert.equal((await read(150,[jet],"campus",false)).refreshSiteIds,undefined);

    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<ViaFreiObservation>();
    let calls = 0;
    const probe = { read: async (site: ViaFreiSite) => {
      calls++; assert.equal(site.operator,"jet"); assert.equal(site.total,2);
      assert.equal(site.address,"Kässbohrerstraße 2");
      assert.deepEqual(site.registerPoints?.map(p => [p.installationId,p.latitude,p.longitude,p.powerKW,p.connectors])
        .sort(), [["1",48.24160,9.87474,400,[{sourceValue:registerCCS,maximumPowerKW:400}]],
        ["2",48.24160,9.87474,300,[{sourceValue:registerCCS,maximumPowerKW:300}]]]);
      started.resolve(); return finish.promise;
    } };
    const first = refreshViaFreiSite(pool,target,probe,clock);
    await Promise.race([started.promise,first.then(() => assert.fail("site was not looked up"))]);
    const during = await read(150);
    assert.equal(during.siteRefreshPending,true); assert.equal(during.refreshSiteIds,undefined);
    await refreshViaFreiSite(pool,target,probe,clock);
    finish.resolve(report); await first;
    await refreshViaFreiSite(pool,target,probe,clock); assert.equal(calls,1);
    const counts = async (minimum: MinimumPowerKW = 150) => {
      const a = (await read(minimum)).candidates[0]!.availability;
      return [a.knownAvailable,a.knownUnavailable,a.unknown];
    };
    assert.deepEqual(await counts(),[1,1,0]); assert.deepEqual(await counts(300),[0,0,2]); // Source minimum is 200.
    const combined = (await read(150,[jet,"Unrelated GmbH"],"campus")).candidates[0]!.availability;
    assert.deepEqual([combined.knownAvailable,combined.knownUnavailable,combined.unknown],[1,1,1]);
    assert.equal(combined.staleReportAt,new Date(report.observedAt).toISOString());

    const refresh = async (observation: ViaFreiObservation | null) => {
      now.setTime(+now+61_000);
      await refreshViaFreiSite(pool,target,{read: () => Promise.resolve(observation)},clock);
    };
    await refresh({...report,knownAvailable: 2,knownUnavailable: 0});
    assert.deepEqual(await counts(),[0,0,2]); // Contrary counts at the same instant are inconclusive.
    await refresh({...report,observedAt: "2026-12-08T18:00:00Z"}); assert.deepEqual(await counts(),[0,0,2]);
    await refresh({...report,observedAt: time,stale: false}); assert.deepEqual(await counts(),[1,1,0]);
    now.setTime(+now+61_000);
    await refreshViaFreiSite(pool,target,{read: () => Promise.reject(new Error("offline"))},clock);
    assert.deepEqual(await counts(),[1,1,0]); assert.equal((await read(150)).candidates[0]!.availability.staleReportAt,time);
    assert.equal((await read(150)).refreshSiteIds,undefined);

    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,status,published_at) VALUES ($1,'ionity_ecomovement',$2,$3,$3,'active',$3)`,[eco,hash,now]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,'ionity_ecomovement','DEJETE5977101','DEJETE5977101','occupied',$2,'{}')`,[eco,now]);
    assert.deepEqual(await counts(),[0,1,1]); // Never mix an individual observation with overlapping site totals.
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='unknown' WHERE snapshot_id=$1",[eco]);
    assert.deepEqual(await counts(),[0,0,2]);
    // Catalog membership normally corroborates this site, but a second source now disagrees
    // with its only point report. Remember the suppressed receipt before trying any fallback.
    await pool.query("UPDATE nextstop.availability_snapshots SET german_site_catalog_at=$2 WHERE id=$1",[eco,now]);
    const sourcePoints = [1,2].map((n) => ({evseKey: "DEJETE597710"+n,powerKW: n===1 ? 400 : 300,connector: registerCCS}));
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
        points,observed_at,fetched_at,source_url,content_hash)
      VALUES ('ionity_ecomovement',$1,$1,$2,'88471','Laupheim','Kässbohrerstraße 2',48.24160,9.87474,$3,$4,$4,'https://example.test/1',$5)`,
    [eco,jet,JSON.stringify(sourcePoints),now,hash]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET identity_decision='unresolved',native_identity=NULL,
      provider_evse_key=NULL,canonical_evse_identity=NULL WHERE projection_id=$1 AND provider_evse_key='DEJETE5977101'`,[projectionId]);
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE snapshot_id=$1",[eco]);
    assert.deepEqual(await counts(),[0,1,1]); // Proves the anonymous slot was identified through the catalog.
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,status,published_at) VALUES ($1,'chargecloud',$2,$3,$3,'active',$3)`,[other,hash,now]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,'chargecloud','DEJETE5977101','DEJETE5977101','available',$2,'{}')`,[other,now]);
    assert.deepEqual(await counts(),[0,0,2]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[eco]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[other]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[eco]);
    now.setTime(+now+300_000);
    await refresh(null); assert.deepEqual(await counts(),[0,0,2]);
    now.setTime(+now+301_000);
    // Once an abandoned lease expires, the old worker cannot overwrite the new worker's result.
    const slowStarted = Promise.withResolvers<void>(), delayed = Promise.withResolvers<ViaFreiObservation>();
    const slow = refreshViaFreiSite(pool,target,{read: async () => {
      slowStarted.resolve(); return delayed.promise;
    }},clock);
    await Promise.race([slowStarted.promise,slow.then(() => assert.fail("first lease was not granted"))]);
    now.setTime(+now+46_000);
    await refreshViaFreiSite(pool,target,{read: () => Promise.resolve(report)},clock);
    delayed.resolve({...report,knownAvailable: 2,knownUnavailable: 0}); await slow;
    assert.deepEqual(await counts(),[1,1,0]);

    // A cached whole-site count cannot be apportioned. Upgrade it on demand using public hardware groups.
    const groupsTarget = { ...target, includePowerGroups: true as const };
    const group = { minimumPowerKW: 400, total: 1, knownAvailable: 1, knownUnavailable: 0, unknown: 0,
      observedAt: report.observedAt, stale: true, contentHash: hash };
    const grouped = { ...report, powerGroups: [group] };
    assert.deepEqual(await counts(400),[0,0,1]);
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);
    await refreshViaFreiSite(pool,groupsTarget,{read: site => {
      assert.equal(site.includePowerGroups,true); return Promise.resolve(grouped);
    }},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    assert.deepEqual(await counts(350),[0,0,1]); // Never interpolate between thresholds.
    await refresh(report); // An equal whole-site snapshot retains verified subgroup provenance.
    assert.deepEqual(await counts(400),[1,0,0]);
    // A changed connector layout changes the full source hash even when time, power and counts agree.
    await refresh({ ...report, contentHash: "a".repeat(64) });
    assert.deepEqual(await counts(400),[0,0,1]); assert.deepEqual(await counts(),[1,1,0]);
    await refresh(report); // A later whole-site response alone cannot restore the hidden group.
    assert.deepEqual(await counts(400),[0,0,1]);
    now.setTime(+now+301_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(grouped)},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    // The full report remains usable when a requested additional transfer fails.
    now.setTime(+now+61_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(report)},clock);
    assert.deepEqual(await counts(400),[0,0,1]); assert.deepEqual(await counts(),[1,1,0]);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    now.setTime(+now+301_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve({ ...report,
      powerGroups: [{ ...group, knownAvailable: 0, knownUnavailable: 1 }] })},clock);
    assert.deepEqual(await counts(400),[0,0,1]);
    assert.deepEqual(await counts(),[1,1,0]);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    await refresh(report); // Equal timestamps cannot resurrect a contradictory subgroup.
    assert.deepEqual(await counts(400),[0,0,1]);
    now.setTime(+now+301_000);
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);
    const newerAt = now.toISOString();
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve({ ...report, observedAt: newerAt,
      powerGroups: [{ ...group, observedAt: newerAt }] })},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    // An earlier source clock may neither roll back the cache nor bypass the failed group check's cooldown.
    const newestAt = new Date(+now+60_000).toISOString();
    await refresh({ ...report, observedAt: newestAt, stale: false, contentHash: "b".repeat(64) });
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(grouped)},clock);
    assert.deepEqual(await counts(400),[0,0,1]); assert.deepEqual(await counts(),[1,1,0]);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    now.setTime(+now+299_000);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    now.setTime(+now+2_000);
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);

    const fresh = { ...report, observedAt: newestAt, stale: false, contentHash: "b".repeat(64) };
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve({ ...fresh,
      powerGroups: [{ ...group, observedAt: newestAt, stale: false }] })},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    await refresh({ ...fresh, stale: true, contentHash: "e".repeat(64) });
    assert.deepEqual(await counts(400),[0,0,1]);
    assert.equal((await read(150)).candidates[0]!.availability.staleReportAt,newestAt);
  } finally {
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[eco]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[[eco,other]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
