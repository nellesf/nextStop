import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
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
    knownUnavailable: 1, unknown: 0, observedAt: "2026-12-08T19:00:00Z", fetchedAt: time, stale: false,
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

    // Exercise the same signed service used by an individual app read, including its
    // first miss, worker failure, cache-only polls and eventual re-enqueue.
    const codec = new AvailabilityContextCodec("test-only-cold-site-availability-secret");
    const signedRequest = { context: codec.encode({ projectionId, candidateKind:"park", minimumPowerKW:150,
      germanStatusPolicy:"lastReported", expiresAt:+now+3_600_000 }), candidates:[{id:park.id, operatorNames:[jet]}] };
    const mixedRequest = { ...signedRequest, candidates: [{ id: park.id, operatorNames: ["Unrelated GmbH", jet] }] };
    const siteOnly = new CandidateAvailability(codec, repo, {
      signal: target => Promise.resolve(typeof target !== "string" && target.providerId === "viafrei"),
    }, clock);
    const cold = (await siteOnly.read(mixedRequest)).candidates[0];
    assert.equal(cold?.refreshPending, true);
    assert.deepEqual(cold.operators?.map(o => [o.operatorName, o.availability.unknown, o.refreshPending, o.retryAfterSeconds]),
      [["Unrelated GmbH",1,false,undefined],[jet,2,true,2]]);
    let enqueues = 0, downloads = 0;
    const service = new CandidateAvailability(codec, repo, { signal: () => { enqueues++; return Promise.resolve(true); } }, clock);
    const offline = { read: () => { downloads++; return Promise.reject(new TypeError("fetch failed", {cause:{code:"ECONNRESET"}})); } };
    assert.ok((await service.read(signedRequest)).refreshPending);
    await refreshViaFreiSite(pool,target,offline,clock);
    const failed = await service.read(signedRequest);
    assert.equal(failed.candidates[0]?.availability.unknown,2);
    assert.equal(failed.candidates[0]?.refreshPending,true);
    assert.equal(failed.candidates[0]?.retryAfterSeconds,60);
    assert.equal(failed.refreshPending,true); assert.equal(failed.retryAfterSeconds,60);
    now.setTime(+now+298_500);
    assert.equal((await service.read(signedRequest)).retryAfterSeconds,2);
    await refreshViaFreiSite(pool,target,offline,clock);
    assert.deepEqual([enqueues,downloads],[1,1]);
    now.setTime(+now+1_500);
    assert.equal((await service.read(signedRequest)).retryAfterSeconds,2);
    assert.equal(enqueues,2);
    await refreshViaFreiSite(pool,target,{read:() => Promise.resolve(null)},clock);
    assert.equal((await service.read(signedRequest)).refreshPending,false);
    assert.equal(enqueues,2); // No publication for this site.
    now.setTime(+now+300_000);
    await refreshViaFreiSite(pool,target,{read:() => Promise.reject(new Error("inconclusive directory"))},clock);
    assert.equal((await service.read(signedRequest)).refreshPending,false);
    assert.equal(enqueues,2);
    // Reset this fixture before the existing independent lease and chronology cases.
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1 AND anchor_id=$2",[projectionId,anchor]);
    now.setTime(Date.parse(time));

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
    assert.equal((await siteOnly.read(mixedRequest)).candidates[0]?.operators?.[1]?.refreshPending,true);
    await refreshViaFreiSite(pool,target,probe,clock);
    finish.resolve(report); await first;
    await refreshViaFreiSite(pool,target,probe,clock); assert.equal(calls,1);
    const counts = async (minimum: MinimumPowerKW = 150) => {
      const a = (await read(minimum)).candidates[0]!.availability;
      return [a.knownAvailable,a.knownUnavailable,a.unknown];
    };
    // A worker can finish after the request clock is sampled and before PostgreSQL reads
    // its snapshot. The client should reread the cache without starting another worker.
    const stored = await pool.query<{ observation: ViaFreiObservation; next_attempt_at: Date }>(
      "SELECT observation,next_attempt_at FROM nextstop.viafrei_site_cache WHERE projection_id=$1 AND anchor_id=$2", [projectionId,anchor]);
    const original = stored.rows[0]; assert.ok(original);
    const dbClock = await pool.query<{ fetched: Date }>("SELECT statement_timestamp() - interval '100 milliseconds' AS fetched");
    const fetched = dbClock.rows[0]!.fetched, requestClock = now.getTime();
    const cacheState = async (observation: ViaFreiObservation, nextAttempt: Date, conflict: Date | null = null) => {
      await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=$3, next_attempt_at=$4, conflict_at=$5
        WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,anchor,observation,nextAttempt,conflict]);
    };
    const recent = { ...report, fetchedAt: fetched.toISOString(), observedAt: new Date(+fetched - 1_000).toISOString() };
    const cooldown = new Date(+fetched + 60_000);
    await cacheState(recent,cooldown);
    now.setTime(+fetched - 1);
    const justReceived = await read(150);
    assert.equal(justReceived.candidates[0]?.availability.unknown,2);
    assert.equal(justReceived.siteRefreshPending,true);
    assert.equal(justReceived.refreshSiteIds,undefined);
    assert.deepEqual(justReceived.refreshProviders,[]);
    assert.equal((await read(300)).siteRefreshPending,undefined); // Insufficient reported power.
    now.setTime(+fetched);
    assert.deepEqual(await counts(),[1,1,0]);
    assert.equal((await read(150)).siteRefreshPending,undefined);

    now.setTime(+fetched - 1);
    await cacheState(recent,cooldown,fetched);
    assert.equal((await read(150)).siteRefreshPending,undefined);
    await cacheState({ ...recent, knownAvailable: 0, knownUnavailable: 0, unknown: 2 },cooldown);
    assert.equal((await read(150)).siteRefreshPending,undefined);
    await cacheState(recent,new Date(+fetched - 2));
    assert.equal((await read(150)).siteRefreshPending,undefined);
    await cacheState({ ...recent, fetchedAt: new Date(+fetched + 45_000).toISOString() },cooldown);
    assert.equal((await read(150)).siteRefreshPending,undefined); // Ahead of the database snapshot.
    await cacheState(recent,cooldown);
    now.setTime(+fetched - 61_000);
    assert.equal((await read(150)).siteRefreshPending,undefined); // Outside one request's lifetime.
    now.setTime(requestClock);
    await cacheState(original.observation,original.next_attempt_at);
    assert.deepEqual(await counts(),[1,1,0]); assert.deepEqual(await counts(300),[0,0,2]); // Source minimum is 200.
    // Both searches start at the same instant, inside the old site's cooldown.
    // A redelivery and polls may reuse only the first search's own response.
    const queued: SiteStatusTask[] = [], upstream: ViaFreiSite[] = [], failures: unknown[] = [];
    let legacySignals = 0;
    const targeted = new CandidateAvailability(codec, new PostgresCandidateAvailability(pool, {
      enqueueSite: task => { queued.push(task); return Promise.resolve(true); },
    }), { signal: () => { legacySignals++; return Promise.resolve(false); } }, clock);
    const search = () => ({ ...signedRequest, context: codec.encode({
      ...codec.decode(signedRequest.context, now), nonce: randomUUID(),
    }) });
    const currentCounts = async (request: ReturnType<typeof search>) => {
      const response = await targeted.read(request), candidate = response.candidates[0]!;
      assert.equal(candidate.refreshPending, response.refreshPending);
      const { knownAvailable, knownUnavailable, unknown } = candidate.availability;
      return [knownAvailable, knownUnavailable, unknown, candidate.refreshPending];
    };
    const unavailable = new TypeError("site offline");
    const deliver = (task: SiteStatusTask, mode: "current" | "stale" | "offline") => publishSiteStatus(pool, task, {
      german: { read: () => assert.fail("unexpected MobiData request") },
      swiss: { readTargeted: () => assert.fail("unexpected Swiss request") },
      viaFrei: { read: site => {
        upstream.push(site);
        if (mode === "stale") return Promise.resolve({ ...report, observedAt: time, stale: true });
        return mode === "current" ? Promise.resolve({ ...report, observedAt: time, knownAvailable: 0, knownUnavailable: 2 })
          : Promise.reject(unavailable);
      } },
    }, error => failures.push(error), clock);
    try {
      const firstSearch = search();
      assert.deepEqual(await currentCounts(firstSearch), [0,0,2,true]);
      assert.equal(queued.length, 1);
      const job = queued[0]!;
      assert.equal(job.providerId, "viafrei");
      assert.equal(job.anchorLocationId, anchor);
      await deliver(job, "current");
      await deliver(job, "current");
      assert.deepEqual(await currentCounts(firstSearch), [0,2,0,false]);
      assert.equal(queued.length, 1);
      assert.deepEqual(upstream.map(site => [site.operator,site.address,site.total]), [["jet","Kässbohrerstraße 2",2]]);
      const secondSearch = search();
      assert.deepEqual(await currentCounts(secondSearch), [0,0,2,true]);
      assert.equal(queued.length, 2);
      assert.notEqual(queued[1]!.receiptKey, job.receiptKey);
      await deliver(queued[1]!, "offline");
      assert.deepEqual(await currentCounts(secondSearch), [0,0,2,false]);
      assert.deepEqual(await currentCounts(firstSearch), [0,2,0,false]);
      assert.deepEqual([upstream.length,queued.length,legacySignals], [2,2,0]);
      assert.deepEqual(failures, [unavailable]);
      // An explicit stale flag wins even with a current timestamp. Polls must
      // finish as unknown, without a second request or a stale fallback.
      const staleSearch = search();
      assert.deepEqual(await currentCounts(staleSearch), [0,0,2,true]);
      await deliver(queued[2]!, "stale");
      assert.deepEqual(await currentCounts(staleSearch), [0,0,2,false]);
      const response = (await targeted.read(staleSearch)).candidates[0]!;
      assert.deepEqual(response.availability, {
        knownAvailable:0, knownUnavailable:0, unknown:2, total:2, complete:false,
      });
      assert.deepEqual([upstream.length,queued.length,legacySignals], [3,3,0]);
      const nextSearch = search();
      assert.deepEqual(await currentCounts(nextSearch), [0,0,2,true]);
      await deliver(queued[3]!, "current");
      assert.deepEqual(await currentCounts(nextSearch), [0,2,0,false]);
    } finally {
      await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[])", [queued.map(t => t.receiptKey)]);
    }
    assert.deepEqual(await counts(),[1,1,0], "the site worker must leave legacy readings unchanged");
    const combined = (await read(150,[jet,"Unrelated GmbH"],"campus")).candidates[0]!.availability;
    assert.deepEqual([combined.knownAvailable,combined.knownUnavailable,combined.unknown],[1,1,1]);
    assert.equal(combined.staleReportAt,undefined);
    assert.equal(combined.observedAt,new Date(report.observedAt).toISOString());
    const ready = (await siteOnly.read(mixedRequest)).candidates[0];
    assert.equal(ready?.refreshPending,false);
    assert.deepEqual(ready.operators?.map(o => [o.availability.knownAvailable, o.availability.knownUnavailable,
      o.availability.unknown, o.availability.staleReportAt, o.refreshPending]),
    [[0,0,1,undefined,false], [1,1,0,combined.staleReportAt,false]]);
    now.setTime(+now+61_000);
    const backgroundOnly = await siteOnly.read(mixedRequest);
    assert.equal(backgroundOnly.refreshPending,true); // The local refresh interval elapsed since a complete reading.
    assert.equal(backgroundOnly.candidates[0]?.refreshPending,false);
    now.setTime(requestClock);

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
    assert.equal((await read(150)).siteRetryAt,undefined); // All selected statuses survived the failure.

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
      observedAt: report.observedAt, stale: false, contentHash: hash };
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
    now.setTime(+now+61_000);
    const noGroupResponse = { ...report, powerGroupsTransportFailed: true as const };
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(noGroupResponse)},clock);
    assert.deepEqual(await counts(400),[0,0,1]); assert.equal((await read(400)).powerGroupSiteIds,undefined);
    assert.equal((await read(400)).siteRetryAt?.getTime(),+now+300_000);
    const storedGroup = await pool.query<{group: typeof group}>(`SELECT observation->'powerGroups'->0 AS "group"
      FROM nextstop.viafrei_site_cache WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,anchor]);
    assert.deepEqual(storedGroup.rows[0]?.group,{...group,stale:true});
    await refresh(report);
    assert.equal((await read(400)).powerGroupSiteIds,undefined); // A whole-site refresh does not clear the group backoff.
    now.setTime(+now+240_000);
    assert.deepEqual((await read(400)).powerGroupSiteIds,[anchor]);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(grouped)},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    // A changed connector layout changes the full source hash even when time, power and counts agree.
    await refresh({ ...report, contentHash: "a".repeat(64) });
    assert.deepEqual(await counts(400),[0,0,1]); assert.deepEqual(await counts(),[1,1,0]);
    await refresh(report); // A later whole-site response alone cannot restore the hidden group.
    assert.deepEqual(await counts(400),[0,0,1]);
    now.setTime(+now+301_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(grouped)},clock);
    assert.deepEqual(await counts(400),[1,0,0]);
    // A delivered result without a verifiable group withdraws the group, unlike a missing response.
    now.setTime(+now+61_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(report)},clock);
    assert.deepEqual(await counts(400),[0,0,1]); assert.deepEqual(await counts(),[1,1,0]);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    assert.equal((await read(400)).siteRetryAt,undefined);
    now.setTime(+now+301_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve(noGroupResponse)},clock);
    assert.deepEqual(await counts(400),[0,0,1]); // Only an already visible group can survive a transport error.
    assert.equal((await read(400)).siteRetryAt?.getTime(),+now+300_000);
    assert.equal((await read(400)).refreshSiteIds,undefined);
    assert.equal((await read(150)).siteRetryAt,undefined);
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
    now.setTime(+now+61_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve({ ...fresh, powerGroupsTransportFailed:true })},clock);
    assert.deepEqual(await counts(400),[0,0,1]);
    assert.equal((await read(400)).candidates[0]!.availability.staleReportAt,undefined);
    assert.equal((await read(150)).candidates[0]!.availability.staleReportAt,undefined);
    now.setTime(+now+301_000);
    await refreshViaFreiSite(pool,groupsTarget,{read: () => Promise.resolve({ ...fresh, contentHash:"4".repeat(64),
      powerGroupsTransportFailed:true })},clock);
    assert.deepEqual(await counts(400),[0,0,1]); // Same time and counts, different full source payload.
    assert.deepEqual(await counts(),[1,1,0]);
    await refresh({ ...fresh, stale: true, contentHash: "e".repeat(64) });
    assert.deepEqual(await counts(400),[0,0,1]);
    assert.deepEqual(await counts(),[0,0,2]);
    assert.equal((await read(150)).candidates[0]!.availability.observedAt,undefined);

    // Two separately identified sites operated by the same CPO can share one signed campus.
    // Their equipment must be disjoint, and the 400 kW selection cannot use the 300 kW site.
    const lew = "LEW Natur GmbH";
    const source55 = "60efc25a-e662-4c22-baba-bed7160d78c1", source66 = "891f8fc4-34a4-4f31-a8d6-52a4f6c58879";
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    const firstId = stations[0]!.location.id, secondId = stations[1]!.location.id;
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET operator_name=$2,
      address=jsonb_set(address,'{houseNumber}',to_jsonb(CASE WHEN location_id=$3 THEN '55'::text ELSE '66' END)),
      coordinate=ST_SetSRID(ST_MakePoint(9.87474,CASE WHEN location_id=$3 THEN 48.24160 ELSE 48.24265 END),4326)::geography
      WHERE projection_id=$1 AND location_id=ANY($4)`,[projectionId,lew,firstId,[firstId,secondId]]);
    const campusResult = async (minimum: MinimumPowerKW) => (await read(minimum,[lew],"campus")).candidates[0]!.availability;
    assert.deepEqual([...(await read(150,[lew],"campus")).refreshSiteIds ?? []].sort(),[firstId,secondId].sort());
    await refreshViaFreiSite(pool,{projectionId,anchorLocationId:firstId},{read(site) {
      assert.equal(site.operator,"vaylens");assert.equal(site.registerOperator,lew);assert.equal(site.total,1);
      assert.ok(site.address.endsWith("55"));
      return Promise.resolve({...report,operator:"vaylens",sourceRecordId:source55,total:1,knownAvailable:1,knownUnavailable:0,minimumReportedPowerKW:400});
    }},clock);
    assert.equal((await campusResult(150)).knownAvailable,1);assert.equal((await campusResult(150)).unknown,1);
    assert.equal((await campusResult(400)).unknown,0);
    await refreshViaFreiSite(pool,{projectionId,anchorLocationId:secondId},{read(site) {
      assert.equal(site.total,1);assert.ok(site.address.endsWith("66"));
      return Promise.resolve({...report,operator:"vaylens",sourceRecordId:source66,total:1,knownAvailable:0,knownUnavailable:1,minimumReportedPowerKW:300});
    }},clock);
    assert.equal((await campusResult(150)).knownUnavailable,1);assert.equal((await campusResult(150)).unknown,0);
    assert.equal((await campusResult(400)).knownUnavailable,0);

    // Exclude the stale site alone. Its fresh neighbour has the same operator.
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{stale}','true')
      WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,secondId]);
    const mixedReports = await campusResult(150);
    assert.deepEqual([mixedReports.knownAvailable,mixedReports.knownUnavailable,mixedReports.unknown],[1,0,1]);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{stale}','false')
      WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,secondId]);

    // A duplicated native site at two anchors cannot authorize either group, even when a
    // narrower power filter hides the competing anchor from today's selected rows.
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{sourceRecordId}',to_jsonb($3::text))
      WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,secondId,source55]);
    assert.equal((await campusResult(150)).unknown,2);
    assert.equal((await campusResult(400)).unknown,1);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{sourceRecordId}',to_jsonb($3::text))
      WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,secondId,source66]);
    assert.equal((await campusResult(150)).unknown,0);

    // One independently supported neighbor cannot suppress individual-source work for
    // the same operator's mixed-power site. The worker must also decline a queued old ID.
    await pool.query('DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1',[projectionId]);
    const thirdId = stations[2]!.location.id;
    await pool.query(`UPDATE nextstop.normalized_charging_locations target SET operator_name=peer.operator_name,
      address=peer.address,coordinate=peer.coordinate FROM nextstop.normalized_charging_locations peer
      WHERE target.projection_id=$1 AND peer.projection_id=target.projection_id
        AND target.location_id=$2 AND peer.location_id=$3`,[projectionId,thirdId,secondId]);
    const mixedAnchor = [secondId,thirdId].sort()[0]!;
    const assertOnlyFirstEligible = async () => {
      const both = await read(400,[lew],"campus");
      assert.deepEqual(both.refreshSiteIds,[firstId]); assert.equal(both.powerGroupSiteIds,undefined);
      assert.deepEqual(both.refreshProviders,["chargecloud","ionity_ecomovement"]);
      let sourceCalls = 0;
      await refreshViaFreiSite(pool,{projectionId,anchorLocationId:mixedAnchor},
        {read: () => { sourceCalls++; return Promise.resolve(null); }},clock);
      assert.equal(sourceCalls,0);
    };
    await assertOnlyFirstEligible();
    // Two complete CCS pairs at one pin can be checked separately. A direct
    // reading of the faster pair must not stand in for the whole site.
    const duplicates = [randomUUID(),randomUUID()];
    for (const [index,id] of [secondId,thirdId].entries()) {
      await pool.query(`INSERT INTO nextstop.normalized_charging_points
        SELECT (jsonb_populate_record(p,jsonb_build_object('charging_point_id',$3::uuid,'canonical_evse_identity',$4::text,
          'provider_evse_key',$4::text,'native_identity',$4::text))).*
        FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1 AND p.location_id=$2`,
        [projectionId,id,duplicates[index],"DELEWEX"+index]);
    }
    const mixed = await read(400,[lew],"campus");
    assert.deepEqual(mixed.powerGroupSiteIds,[mixedAnchor]);
    assert.deepEqual((await read(350,[lew],"campus")).powerGroupSiteIds,[mixedAnchor]);
    // A lower-powered installation 117 m away shares the normalized street
    // and number. It is in this campus, outside the worker's 100 m site.
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET address=jsonb_set(address,'{houseNumber}','"66"')
      WHERE projection_id=$1 AND location_id=$2`,[projectionId,firstId]);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=22 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,firstId]);
    assert.deepEqual((await read(400,[lew],"campus")).powerGroupSiteIds,[mixedAnchor]);
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET address=jsonb_set(address,'{houseNumber}','"55"')
      WHERE projection_id=$1 AND location_id=$2`,[projectionId,firstId]);
    await pool.query("UPDATE nextstop.normalized_charging_points SET maximum_power_kw=400 WHERE projection_id=$1 AND location_id=$2",
      [projectionId,firstId]);
    const mixedTarget = {projectionId,anchorLocationId:mixedAnchor,includePowerGroups:true as const};
    await refreshViaFreiSite(pool,mixedTarget,{read(site) {
      assert.equal(site.total,4);
      assert.equal(site.includePowerGroups,true);
      const outlets = site.registerPoints!.filter(p=>p.powerKW===400)
        .map(p=>[p.evseKey!,p.powerKW] as const).sort(([a],[b])=>a<b ? -1 : 1);
      return Promise.resolve({...report,operator:"vaylens",minimumReportedPowerKW:400,sourceRecordId:source66,
        selectedHardware:{excludedMaximumPowerKW:300,outlets}});
    }},clock);
    assert.equal((await campusResult(400)).knownAvailable,1);
    assert.equal((await campusResult(400)).knownUnavailable,1);
    assert.equal((await campusResult(350)).knownAvailable,1);
    assert.equal((await campusResult(300)).knownAvailable,0);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,
      '{selectedHardware,outlets,0,0}','"different"'::jsonb) WHERE projection_id=$1 AND anchor_id=$2`,[projectionId,mixedAnchor]);
    assert.equal((await campusResult(400)).knownAvailable,0);
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.normalized_charging_points WHERE projection_id=$1 AND charging_point_id=ANY($2)",
      [projectionId,duplicates]);
    // Equal nominal power alone is insufficient if one register EVSE carries two outlets.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET maximum_power_kw=400,
      connectors=jsonb_build_array(jsonb_build_object('sourceValue',$3::text,'maximumPowerKW',400),
        jsonb_build_object('sourceValue','CHAdeMO','maximumPowerKW',50))
      WHERE projection_id=$1 AND location_id=$2`,[projectionId,secondId,registerCCS]);
    await assertOnlyFirstEligible();
  } finally {
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[eco]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[[eco,other]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
