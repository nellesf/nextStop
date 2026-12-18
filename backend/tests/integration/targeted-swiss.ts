import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { readOcpiLocations } from "../../src/providers/ich-tanke-strom/ocpi-locations.js";
import { readOcpiStatusRecord } from "../../src/providers/ich-tanke-strom/ocpi-status.js";
import { SwissLiveClient } from "../../src/providers/ich-tanke-strom/swiss-live-client.js";

/** Request the same park three times without advancing the clock. Only the
 * per-search nonce distinguishes replies for these identical selections. */
export async function verifyTargetedSwiss(pool: Pool): Promise<void> {
  const at = "2026-12-18T10:00:00.000Z", now = () => new Date(at);
  const site = { country_code: "CH", party_id: "ABC", id: "s", publish: true, country: "CHE",
    operator: { name: "Example CPO" }, name: "Example", address: "Example", postal_code: "3000", city: "Bern",
    coordinates: { latitude: "46.94", longitude: "7.45" },
    evses: [150, 300, 300, 150].map((kw, index) => ({ uid: "uid" + index, evse_id: "CH*ABC*E" + index,
      status: "AVAILABLE", connectors: [{ id: "plug", standard: "IEC_62196_T2_COMBO", max_electric_power: kw * 1000 }] })) };
  const records = readOcpiLocations({ data: [site] }, at, at).map(record => {
    assert.equal(record.kind, "observation");
    return record.observation;
  });
  const locations = records.map(record => record.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations, parks);
  const campus = campuses[0];
  assert.ok(campus);
  const writer = new ProjectionWriter(pool), projectionId = randomUUID();
  await writer.create({ id: projectionId, sourceDatasetHash: createHash("sha256").update(JSON.stringify(site)).digest("hex"),
    builtAt: at, sourceObservedAt: at, coverageStatus: "complete", activeSources: ["ich_tanke_strom"], unavailableSources: [] });
  await writer.writeObservations(projectionId, records);
  await writer.writeParks(projectionId, parks);
  await writer.writeCampuses(projectionId, campuses);
  await writer.publish(projectionId, { locationCount: 4, chargingPointCount: 4, parkCount: parks.length,
    campusCount: campuses.length, quarantineCount: 0, conflictCount: 0 }, at);

  const tasks: SiteStatusTask[] = [], calls: string[] = [], receipts: string[] = [];
  let round = 0;
  const unexpected = () => assert.fail("Unrequested provider or directory lookup");
  const swiss = new SwissLiveClient({ now, locations: unexpected, changes: unexpected, status: id => {
    calls.push(id.evse_uid);
    if (round === 2) throw new Error("Synthetic outage");
    const status = round === 1 || id.evse_uid === "uid1" ? "CHARGING" : "AVAILABLE";
    return Promise.resolve(readOcpiStatusRecord({ ...id, status, last_updated: "2020-12-01T00:00:00Z" }, at, at));
  } });
  const sources = { swiss, german: { read: unexpected }, viaFrei: { read: unexpected } };
  const repository = new PostgresCandidateAvailability(pool, { enqueueSite: task => {
    tasks.push(task);
    return Promise.resolve(true);
  } });
  const selection = [{ id: campus.id, operatorNames: [site.operator.name] }];
  try {
    for (const expected of [[1, 1, 0], [0, 2, 0], [0, 0, 2]]) {
      const context = { nonce: randomUUID(), projectionId, candidateKind: "campus" as const, minimumPowerKW: 300 as const,
        germanStatusPolicy: "lastReported" as const, expiresAt: +now() + 3_600_000 };
      const pending = await repository.read(context, selection, now());
      assert.equal(pending.siteRefreshPending, true);
      assert.equal(pending.candidates[0]?.availability.unknown, 2);
      assert.equal(tasks.length, 1);
      const failures: unknown[] = [];
      for (const task of tasks.splice(0)) {
        assert.equal(task.providerId, "ich_tanke_strom");
        receipts.push(task.receiptKey);
        for (let delivery = 0; delivery < 2; delivery++) {
          await publishSiteStatus(pool, task, sources, error => failures.push(error), now);
        }
      }
      // The poll started 150 ms before the worker published. A response
      // newer than the poll must not finalize the search as unknown.
      if (round === 0) {
        const racing = await repository.read(context, selection, new Date(+now() - 150));
        assert.equal(racing.candidates[0]?.availability.unknown, 2);
        assert.equal(racing.siteRefreshPending, true);
        assert.equal(racing.refreshScopes?.get(campus.id)?.get(site.operator.name)?.siteRefreshPending, true);
        assert.equal(tasks.length, 0);
      }
      const result = await repository.read(context, selection, now());
      assert.equal(failures.length, round === 2 ? 1 : 0);
      assert.equal(tasks.length, 0);
      assert.deepEqual(calls.splice(0).sort(), ["uid1", "uid2"]);
      assert.ok(!result.siteRefreshPending);
      const status = result.candidates[0]?.availability;
      assert.ok(status);
      assert.deepEqual([status.knownAvailable, status.knownUnavailable, status.unknown], expected);
      round++;
    }
  } finally {
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[])", [receipts]);
  }
}
