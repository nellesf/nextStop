import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

export async function verifyAllegoOutletIdentity(pool: Pool): Promise<void> {
  const projection = randomUUID(), snapshot = randomUUID(), locationId = randomUUID(), pointId = randomUUID();
  const now = new Date("2026-12-09T14:00:00Z"), time = now.toISOString(), hash = "b".repeat(64);
  const operator = "Allego GmbH", providerId = bundesnetzagenturDescriptor.id, eco = "ionity_ecomovement";
  const native = "DEALLEGO002996_1", key = "DEALLEGO0029961";
  const reference = { providerId, sourceRecordId: "1061475", qualityTier: "authority" as const, observedAt: time,
    fetchedAt: time, contentHash: hash };
  const location: NormalizedLocationObservation = { rawPayload: {}, location: { id: locationId, active: true,
    operatorName: operator, name: operator, coordinate: {latitude: 47.89, longitude: 10.61},
    address: {postalCode: "87600", city: "Kaufbeuren", street: "Innovapark", houseNumber: "23"}, sourceReference: reference,
    chargingPoints: [{ id: pointId, identityDecision: "exact", nativeIdentity: native, providerEVSEKey: key,
      canonicalEVSEIdentity: key, maximumPowerKW: 150, connectors: [{sourceValue: "CCS",maximumPowerKW: 150}],
      availability: {state: "unknown",isLive: false}, sourceReference: reference }] } };
  const writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(pool);
  const parks = buildChargingParkProjection([location.location]);
  const known = async () => (await repo.read({ projectionId: projection, candidateKind: "park", minimumPowerKW: 150,
    expiresAt: +now+3_600_000, germanStatusPolicy: "lastReported" }, [{ id: parks[0]!.id, operatorNames: [operator] }],now))
    .candidates[0]?.availability.knownAvailable;
  const insertSite = (id: string) => pool.query(`INSERT INTO nextstop.german_site_inventories
    (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
     points,observed_at,fetched_at,source_url,content_hash)
    VALUES ($1,$2,$2,'Allego','87600','Kaufbeuren','Innovapark 23',47.89,10.61,$3,$4,$4,'https://example.test/locations/1',$5)`,
  [eco,id,JSON.stringify([{evseKey: key,powerKW: 150,connector: "CCS"}]),now,hash]);
  try {
    await writer.create({ id: projection,sourceDatasetHash: hash,sourceObservedAt: time,builtAt: time,
      coverageStatus: "complete",activeSources: [providerId],unavailableSources: [] });
    await writer.writeObservations(projection,[location]); await writer.writeParks(projection,parks);
    await writer.writeCampuses(projection,buildChargingCampusProjection([location.location],parks));
    await writer.publish(projection,{locationCount: 1,chargingPointCount: 1,parkCount: 1,campusCount: 1,quarantineCount: 0,conflictCount: 0},time);
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
      VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[snapshot,eco,hash,now]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      VALUES ($1,$2,$3,$3,'available',$4,'{}')`,[snapshot,eco,key,now]);
    assert.equal(await known(),0);
    await insertSite("allego-test-1"); assert.equal(await known(),1);
    await insertSite("allego-test-2"); assert.equal(await known(),0);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id='allego-test-2'");
    for (const [field, invalid, valid] of [
      ["operator_name","Other operator","Allego"], ["postal_code","87601","87600"], ["longitude",10.62,10.61],
    ] as const) {
      await pool.query(`UPDATE nextstop.german_site_inventories SET ${field}=$1 WHERE location_id='allego-test-1'`,[invalid]);
      assert.equal(await known(),0);
      await pool.query(`UPDATE nextstop.german_site_inventories SET ${field}=$1 WHERE location_id='allego-test-1'`,[valid]);
    }
    await pool.query("UPDATE nextstop.availability_observations SET native_identity=$2 WHERE snapshot_id=$1",[snapshot,native]);
    assert.equal(await known(),0);
    await pool.query("UPDATE nextstop.availability_observations SET native_identity=$2 WHERE snapshot_id=$1",[snapshot,key]);
    await pool.query("UPDATE nextstop.normalized_charging_points SET native_identity='DEALLEGO002996-1' WHERE charging_point_id=$1",[pointId]);
    assert.equal(await known(),0);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id IN ('allego-test-1','allego-test-2')");
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[snapshot]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projection]);
  }
}
