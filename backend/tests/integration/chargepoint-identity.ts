import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { insertRejectedRegisterRows } from "./register-quarantine-claims.js";

export async function verifyChargePointOutletIdentity(pool: Pool, api: Pool = pool): Promise<void> {
  const projection = randomUUID(), snapshot = randomUUID(), locationId = randomUUID(), pointId = randomUUID();
  const now = new Date("2026-12-09T14:00:00Z"), time = now.toISOString(), hash = "b".repeat(64);
  const operator = "Autohaus Ebersberg GmbH & Co. KG", providerId = bundesnetzagenturDescriptor.id, eco = "ionity_ecomovement";
  const native = "DE*CPI*6920615*1", key = "DECPIE69206151";
  const reference = { providerId, sourceRecordId: "1052157", qualityTier: "authority" as const, observedAt: time,
    fetchedAt: time, contentHash: hash };
  const location: NormalizedLocationObservation = { rawPayload: {}, location: { id: locationId, active: true,
    operatorName: operator, name: operator, coordinate: {latitude: 48.096381, longitude: 11.965262},
    address: {postalCode: "85560", city: "Ebersberg", street: "Gewerbepark Nord-Ost", houseNumber: "3"}, sourceReference: reference,
    chargingPoints: [{ id: pointId, identityDecision: "unresolved", nativeIdentity: native, providerEVSEKey: "DECPI69206151", maximumPowerKW: 300, connectors: [{sourceValue: "CCS",maximumPowerKW: 300}],
      availability: {state: "unknown",isLive: false}, sourceReference: reference }] } };
  const writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(api);
  const parks = buildChargingParkProjection([location.location]);
  const known = async () => (await repo.read({ projectionId: projection, candidateKind: "park", minimumPowerKW: 300,
    expiresAt: +now+3_600_000, germanStatusPolicy: "lastReported" }, [{ id: parks[0]!.id, operatorNames: [operator] }],now))
    .candidates[0]?.availability.knownAvailable;
  const insertSite = (id: string) => pool.query(`INSERT INTO nextstop.german_site_inventories
    (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
     points,observed_at,fetched_at,source_url,content_hash)
    VALUES ($1,$2,'ChargePoint-DECPIL6920615','ChargePoint','85560','Ebersberg','Gewerbepark Nord-Ost',48.096381,11.965262,$3,$4,$4,'https://example.test/locations/1',$5)`,
  [eco,id,JSON.stringify([{evseKey: key,powerKW: 300,connector: "CCS"}]),now,hash]);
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
    await insertSite("chargepoint-proof-1"); assert.equal(await known(),1);
    await insertSite("chargepoint-proof-2"); assert.equal(await known(),0);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id='chargepoint-proof-2'");
    const site = " WHERE location_id='chargepoint-proof-1'";
    for (const [field, invalid, valid] of [
      ["operator_name", "Other operator", "ChargePoint"], ["native_site_id", "ChargePoint-DECPIL6920614", "ChargePoint-DECPIL6920615"],
      ["city", "Munich", "Ebersberg"], ["address", "Gewerbepark Nord-Ost 15", "Gewerbepark Nord-Ost"],
      ["latitude", 48.097, 48.096381], ["points", JSON.stringify([{evseKey: key,powerKW: 300,connector: "Other"}]),
        JSON.stringify([{evseKey: key,powerKW: 300,connector: "CCS"}])],
    ] as const) {
      await pool.query(`UPDATE nextstop.german_site_inventories SET ${field}=$1${site}`, [invalid]); assert.equal(await known(),0);
      await pool.query(`UPDATE nextstop.german_site_inventories SET ${field}=$1${site}`, [valid]); assert.equal(await known(),1);
    }
    await pool.query("UPDATE nextstop.availability_observations SET native_identity='DE*OTHER*E1' WHERE snapshot_id=$1",[snapshot]);
    assert.equal(await known(),0);
    await pool.query("UPDATE nextstop.availability_observations SET native_identity=$2 WHERE snapshot_id=$1",[snapshot,"DECPIE6920615*1"]);
    assert.equal(await known(),1);
    await insertRejectedRegisterRows(writer,projection,time);
    assert.equal(await known(),0,"another quarantined authority row lists the explicit modern CPI key");
    const changeClaim = async (value: string) => {
      await pool.query(`UPDATE nextstop.provider_quarantine SET raw_payload=jsonb_set(raw_payload,'{EVSE-ID1}',to_jsonb($2::text))
        WHERE projection_id=$1 AND source_record_id='7900010'`,[projection,value]);
    };
    await changeClaim("DE*CPI*6920615*1");
    assert.equal(await known(),0,"a quarantined authority claim in the register spelling also disqualifies the outlet");
    await changeClaim("DE*CPI*E6920615*2");
    assert.equal(await known(),1,"a different outlet in the same cabinet is harmless");
    const duplicate = randomUUID();
    // Any other register slot claiming either spelling disqualifies the candidate,
    // even when that slot is below the request's power threshold.
    await pool.query(`INSERT INTO nextstop.normalized_charging_points
      (projection_id,charging_point_id,location_id,provider_id,provider_evse_key,native_identity,identity_decision,
       connectors,maximum_power_kw,availability_state,availability_is_live,source_reference)
      SELECT projection_id,$2,location_id,provider_id,provider_evse_key,native_identity,identity_decision,
        connectors,22,'unknown',false,source_reference FROM nextstop.normalized_charging_points WHERE charging_point_id=$1`,
    [pointId,duplicate]);
    assert.equal(await known(),0);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=$2,provider_evse_key=$2,
      canonical_evse_identity=$2,identity_decision='exact' WHERE charging_point_id=$1`,[duplicate,key]);
    assert.equal(await known(),0);
    await pool.query("DELETE FROM nextstop.normalized_charging_points WHERE charging_point_id=$1",[duplicate]);
    assert.equal(await known(),1);
    await pool.query("UPDATE nextstop.normalized_charging_points SET native_identity='DE*CPI*6920615-1' WHERE charging_point_id=$1",[pointId]);
    assert.equal(await known(),0);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity='DE*CPI*E6920615-1',
      identity_decision='exact',provider_evse_key=$2,canonical_evse_identity=$2 WHERE charging_point_id=$1`,[pointId,key]);
    assert.equal(await known(),1,"a delimited outlet with its E token and the same verified cabinet, address and plug");
    await changeClaim("DE*CPI*6920615*1");
    assert.equal(await known(),0,"a competing authority row in the old spelling still disqualifies this outlet");
    await changeClaim("DE*CPI*E6920615*2");
    await pool.query("UPDATE nextstop.german_site_inventories SET native_site_id='ChargePoint-DECPIL6920614'"+site);
    assert.equal(await known(),0,"the hyphenated register spelling alone cannot establish the outlet");
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id IN ('chargepoint-proof-1','chargepoint-proof-2')");
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[snapshot]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projection]);
  }
}
