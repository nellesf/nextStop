import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { ViaFreiRefresh } from "../../src/application/live-refresh-request.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import publication from "../fixtures/viafrei/eround-autostrom-static.json" with { type: "json" };
import viafrei from "../fixtures/viafrei/eround-autostrom-viafrei.json" with { type: "json" };

export async function verifyAutostromERoundSites(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-18T11:44:50.601Z"), time = now.toISOString();
  const inputs: NormalizedLocationObservation[] = [];
  const filePath = fileURLToPath(new URL("../fixtures/viafrei/eround-autostrom-register.csv", import.meta.url));
  for await (const row of readBundesnetzagenturCSV({ filePath, observedAt: time, fetchedAt: time })) {
    assert.equal(row.kind, "observation");
    inputs.push(row.observation);
  }
  const locations = inputs.map(i => i.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  assert.equal(parks.length, 2);
  assert.equal(locations.length, 6);
  assert.ok(locations.every(l => l.address.houseNumber === "0" && l.chargingPoints.length === 2));
  const parkFor = (installation: string) => {
    const location = locations.find(l => l.sourceReference.sourceRecordId === installation)!;
    return parks.find(p => p.memberLocationIds.includes(location.id))!;
  };
  const south = parkFor("1165296"), north = parkFor("1165301");
  assert.notEqual(south.id, north.id);
  const writer = new ProjectionWriter(pool), jobs: ViaFreiRefresh[] = [], snapshot = randomUUID();
  const otherProviders: string[] = [];
  const codec = new AvailabilityContextCodec("test-only-autostrom-plus-signing-key");
  const context = codec.encode({ projectionId, candidateKind: "park", germanStatusPolicy: "lastReported",
    minimumPowerKW: 300, expiresAt: +now + 3_600_000 });
  const service = new CandidateAvailability(codec, new PostgresCandidateAvailability(pool), {
    signal(target) {
      if (typeof target === "string" || target.providerId !== "viafrei") {
        otherProviders.push(typeof target === "string" ? target : target.providerId);
        return Promise.resolve(false);
      }
      jobs.push(target);
      return Promise.resolve(true);
    },
  }, () => now);
  const read = async (id: string) => (await service.read({
    context, candidates: [{ id, operatorNames: ["Autostrom plus GmbH"] }],
  })).candidates[0]!;

  const transfers: string[] = [], requests: unknown[] = [];
  const current = structuredClone(publication);
  const catalogue: typeof fetch = (_url, options) => {
    const method = options!.method!, body = JSON.stringify(current);
    transfers.push(method);
    return Promise.resolve(new Response(method === "HEAD" ? null : body, { headers: {
      "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(body)),
      "content-disposition": 'attachment; filename="961625658278940672-2026-12-18T00:00:06.json"',
    } }));
  };
  const { metadata, ...data } = viafrei;
  const client = new ViaFreiClient((_url, options) => {
    assert.ok(typeof options?.body === "string");
    const { method, id, params } = JSON.parse(options.body) as {
      method: string; id: number; params: { arguments: { lat: number; lon: number } };
    };
    if (method === "initialize") return Promise.resolve(Response.json({ jsonrpc: "2.0", id,
      result: { protocolVersion: "2025-03-26" } }, { headers: { "mcp-session-id": "autostrom-test" } }));
    if (method === "notifications/initialized") return Promise.resolve(new Response(null, { status: 202 }));
    assert.equal(method, "tools/call");
    const args = params.arguments;
    requests.push(args);
    // The sample included both sides. A one-site lookup must hit the exact published pin.
    const sites = data.sites.filter(s => Math.abs(s.lat - args.lat) < 0.000001 && Math.abs(s.lon - args.lon) < 0.000001)
      .map(site => ({ ...site, status: { ...site.status, stale: false } }));
    return Promise.resolve(Response.json({ jsonrpc: "2.0", id, result: { structuredContent: { ...data, sites }, _meta: metadata } }));
  }, () => now);
  const run = (job: ViaFreiRefresh) => refreshViaFreiSite(pool, job, client, () => now, catalogue);
  const reset = async () => {
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1", [projectionId]);
    await pool.query("DELETE FROM nextstop.eround_catalogue WHERE singleton");
  };
  try {
    await writer.create({ id: projectionId, sourceDatasetHash: "a".repeat(64), sourceObservedAt: time, builtAt: time,
      activeSources: [bundesnetzagenturDescriptor.id], unavailableSources: [], coverageStatus: "complete" });
    await writer.writeObservations(projectionId, inputs);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, { locationCount: 6, chargingPointCount: 12, parkCount: 2,
      campusCount: campuses.length, quarantineCount: 0, conflictCount: 0 }, time);

    for (const park of [south, north]) {
      const initial = await read(park.id);
      assert.equal(initial.availability.unknown, 6);
      assert.equal(initial.refreshPending, true);
      const job = jobs.at(-1)!;
      assert.ok(park.memberLocationIds.includes(job.anchorLocationId));
      assert.equal(job.includePowerGroups, undefined);
    }
    // Both workers start before either has a local catalogue.
    assert.equal(jobs.length,2);
    await Promise.all(jobs.splice(0).map(run));
    for (const [park, free, occupied, reported] of [
      [south, 4, 2, "2026-12-18T09:36:46.228Z"], [north, 6, 0, "2026-12-16T12:00:15.667Z"],
    ] as const) {
      const result = await read(park.id), a = result.availability;
      assert.deepEqual([a.total, a.knownAvailable, a.knownUnavailable, a.unknown], [6, free, occupied, 0]);
      assert.equal(a.observedAt, reported);
      assert.equal(a.staleReportAt, undefined);
      assert.equal(result.refreshPending, false);
      assert.equal(jobs.length, 0);
    }
    assert.deepEqual(transfers, ["HEAD", "GET"]);
    assert.deepEqual(otherProviders, []);
    assert.deepEqual(new Set(requests), new Set([
      { lat: 48.4096244, lon: 10.641193, radius_km: 1, limit: 1, language: "de" },
      { lat: 48.4125453, lon: 10.6477108, radius_km: 1, limit: 1, language: "de" },
    ]));

    // A direct reading of one northern outlet invalidates the overlapping total, even if a
    // complete report already exists in the cache. It must not affect the opposite side.
    const previous = new Date(+now - 61_000);
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status)
      VALUES ($1,'ionity_ecomovement',$2,$3,$3,$3,'active')`, [snapshot, "b".repeat(64), previous]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,'ionity_ecomovement','DEAUPE1300101','DE*AUP*E13001*01','occupied',$2,'{}')`, [snapshot, previous]);
    const individual = (await read(north.id)).availability;
    assert.deepEqual([individual.knownAvailable, individual.knownUnavailable, individual.unknown], [0, 1, 5]);
    assert.equal(individual.staleReportAt, undefined);
    assert.deepEqual(otherProviders.splice(0), ["ionity_ecomovement"]);
    await pool.query("UPDATE nextstop.availability_snapshots SET fetched_at=$2,published_at=$2 WHERE id=$1", [snapshot, now]);
    assert.equal((await read(north.id)).availability.knownUnavailable, 1);
    assert.equal((await read(south.id)).availability.knownAvailable, 4);
    assert.deepEqual(otherProviders, []);
    assert.equal(jobs.length, 0);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1", [snapshot]);

    // Each cached observation must prove its own side, not just the same number of outlets.
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=observation-'catalogueHash'
      WHERE projection_id=$1 AND observation->>'sourceRecordId'='61124e6d2221a60bc674853393305554'`, [projectionId]);
    assert.equal((await read(south.id)).availability.unknown, 6);
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1 AND NOT observation ? 'catalogueHash'", [projectionId]);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{sourceRecordId}',to_jsonb($2::text))
      WHERE projection_id=$1`, [projectionId, "61124e6d2221a60bc674853393305554"]);
    assert.equal((await read(north.id)).availability.unknown, 6);
    assert.equal(jobs.length, 0);

    // A current catalogue with just one missing EVSE ID cannot authorize a live lookup.
    await reset();
    const sites = current.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
    const station = sites.find(s => s.idG === "61124e6d2221a60bc674853393305554")!.energyInfrastructureStation[0]!;
    station.refillPoint[0]!.aegiElectricChargingPoint.externalIdentifier.length = 0;
    assert.equal((await read(south.id)).refreshPending, true);
    const pending = jobs.shift()!;
    await run(pending);
    assert.equal((await read(south.id)).availability.unknown, 6);
    assert.equal(requests.length, 2);
    assert.equal(jobs.length, 0);
    assert.deepEqual(transfers, ["HEAD", "GET", "HEAD", "GET"]);
    assert.deepEqual(otherProviders, []);

    // Even a previously queued job must revalidate the register before any catalogue or status request.
    await reset();
    transfers.length = 0;
    for (const key of ["DEAUPE9999901", null]) {
      const updated = await pool.query(`UPDATE nextstop.normalized_charging_points
        SET native_identity=$2,provider_evse_key=$2,canonical_evse_identity=$2,
          identity_decision=CASE WHEN $2::text IS NULL THEN 'unresolved' ELSE 'exact' END
        WHERE projection_id=$1 AND canonical_evse_identity=$3`, [projectionId, key, key ? "DEAUPE1270101" : "DEAUPE9999901"]);
      assert.equal(updated.rowCount, 1);
      assert.equal((await read(south.id)).availability.unknown, 6);
      assert.equal(jobs.length, 0);
      await run(pending);
      assert.deepEqual(transfers, []);
      assert.equal(requests.length, 2);
    }
    assert.deepEqual(otherProviders, []);
  } finally {
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1", [snapshot]);
    await reset();
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
