import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { buildChargingParkProjection, buildChargingCampusProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { providers } from "../../src/providers/mobilithek/sources.js";

export async function verifyPlenitudeCables(pool: Pool, api: Pool = pool): Promise<void> {
  const projectionId = randomUUID(), snapshotId = randomUUID();
  const time = "2026-12-09T14:00:00.000Z", now = new Date(time), hash = "7".repeat(64);
  const records: NormalizedLocationObservation[] = [];
  for await (const row of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/plenitude.csv",import.meta.url)),
    observedAt: "2026-11-12T00:00:00Z", fetchedAt: time,
  })) {
    assert.equal(row.kind, "observation");
    records.push(row.observation);
  }
  const locations = records.map(r => r.location);
  const site = locations.find(l => l.sourceReference.sourceRecordId === "1137325")!;
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations,parks);
  const register = site.sourceReference.providerId, eco = "ionity_ecomovement";
  const parkId = parks.find(p => p.memberLocationIds.includes(site.id))!.id;
  const writer = new ProjectionWriter(pool), repository = new PostgresCandidateAvailability(api);
  const keys = ["001637","001303","001304"].flatMap(cabinet => [1,2,3].map(plug => ({
    evse_id: "DE*PLN*EH" + cabinet + "*" + plug, status: "AVAILABLE", presence: "PRESENT",
    connectors: [{ standard: plug===2 ? "CHADEMO" : "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC",
      max_electric_power: plug===2 ? 51_000 : 300_000 }],
  })));
  const source = { id:"328699", source:providers[eco].relay, publish:true, country:"DEU",
    original_id:"Plenitude On The Road-9879b853-64c5-4b7c-815a-1e8933ac8133",
    operator:{name:"Plenitude On The Road"}, owner:{name:"Plenitude On The Road"},
    postal_code:"85051", city:"Ingolstadt", address:"Am Hochfeldweg 2", coordinates:{latitude:48.705373,longitude:11.421224},
    charging_pool:[{evses:keys}] };
  // H001637-1 is one CCS point. H001637-2 (CHAdeMO) and -3 (CCS) share the other.
  const shared = site.chargingPoints[1]!;
  assert.deepEqual(shared.sourceReference.plenitudeCableKeys, ["DEPLNEH0016372", "DEPLNEH0016373"]);
  assert.deepEqual(shared.connectors.map(c => c.maximumPowerKW), [51, 300]);
  function ratings(cha: number, ccs = 300) {
    const sample = structuredClone(source);
    const cables = sample.charging_pool[0]!.evses;
    cables[1]!.connectors[0]!.max_electric_power = cha * 1_000;
    cables[2]!.connectors[0]!.max_electric_power = ccs * 1_000;
    return sample;
  }
  async function registerRating(cha: number) {
    await pool.query(`UPDATE nextstop.normalized_charging_points
      SET connectors=jsonb_set(connectors,'{0,maximumPowerKW}',to_jsonb($3::int)),maximum_power_kw=greatest(300,$3)
      WHERE projection_id=$1 AND charging_point_id=$2`, [projectionId, shared.id, cha]);
  }
  async function replace(sample: typeof source) {
    const catalogue = new GermanSiteCatalogue(eco,time);
    catalogue.add(sample,time);
    const client = await pool.connect();
    try { await replaceGermanSiteInventories(client,eco,catalogue.result(),undefined,now); }
    finally { client.release(); }
  }
  async function counts(available: number, unavailable: number, unknown: number, reason: string, minimumPowerKW:50|300=300) {
    const result = await repository.read({projectionId, candidateKind:"park",minimumPowerKW,
      expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},[{id:parkId,operatorNames:[site.operatorName]}],now);
    const value = result.candidates[0]!.availability;
    assert.deepEqual([value.knownAvailable,value.knownUnavailable,value.unknown,value.total],[available,unavailable,unknown,6],reason);
  }
  try {
    await writer.create({id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      coverageStatus:"complete",activeSources:[register],unavailableSources:[]});
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks); await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:locations.length,chargingPointCount:8,parkCount:parks.length,
      campusCount:campuses.length,quarantineCount:0,conflictCount:0},time);
    // These cable groups need their own catalogue lookup, even without any
    // ordinary anonymous installations in this request.
    const cold = await repository.read({projectionId, candidateKind:"park",minimumPowerKW:300,
      expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},[{id:parkId,operatorNames:[site.operatorName]}],now);
    assert.deepEqual(cold.refreshProviders,[eco]);
    await pool.query("INSERT INTO nextstop.availability_snapshots (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at) VALUES ($1,$2,$3,$4,$4,$4,'active',$4)",[snapshotId,eco,hash,now]);
    await pool.query("INSERT INTO nextstop.availability_observations (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference) SELECT $1,$2,replace(k,'*',''),k,'available',$3,'{}' FROM unnest($4::text[]) k",
      [snapshotId,eco,now,keys.map(p=>p.evse_id)]);
    await counts(0,0,6,"without a matching catalogue the legacy strings do not identify a live EVSE");
    await replace(source);
    await counts(4,0,2,"H001304 appears in Freisen as well: both of its physical points remain unknown");
    await registerRating(50);
    await counts(4,0,2,"50 kW in the register and 51 kW in the feed agree on the same 300 kW CCS point");
    await registerRating(300);
    await counts(4,0,2,"the register may list the maximum for both cables");
    await registerRating(301);
    await counts(3,0,3,"the register maximum must still be reached by CCS");
    await registerRating(51);
    await replace(ratings(300));
    await counts(4,0,2,"the feed may list the maximum for both cables");
    await replace(ratings(301));
    await counts(3,0,3,"a higher secondary rating in the feed contradicts the shared maximum");
    await replace(ratings(51, 299));
    await counts(3,0,3,"exact secondary power cannot rescue a conflicting CCS rating");
    await replace(ratings(300, 299));
    await counts(3,0,3,"a matching overall maximum on the wrong cable cannot certify CCS");

    const missingCCS = ratings(50);
    missingCCS.charging_pool[0]!.evses.splice(2, 1);
    await replace(missingCCS);
    await counts(3,0,3,"a secondary cable is insufficient without the CCS ID of its shared point");
    const foreignCable = ratings(50);
    foreignCable.charging_pool[0]!.evses[1]!.evse_id = "DE*PLN*EH999999*2";
    await replace(foreignCable);
    await counts(3,0,3,"a different cabinet's cable ID cannot fill the missing secondary ID");
    const wrongType = ratings(50);
    wrongType.charging_pool[0]!.evses[1]!.connectors[0]!.standard = "IEC_62196_T2_COMBO";
    await replace(wrongType);
    await counts(3,0,3,"a connector standard change is not a power discrepancy");
    const separateCCS = ratings(50);
    separateCCS.charging_pool[0]!.evses.shift();
    await replace(separateCCS);
    await counts(3,0,3,"a missing independent CCS ID leaves the other physical point usable");

    await replace(ratings(50));
    await counts(4,0,2,"51 kW in the register and 50 kW in the feed preserve the shared point");
    const change = (ccs: string, chademo: string) => pool.query(`UPDATE nextstop.availability_observations
      SET availability_state=CASE WHEN provider_evse_key='DEPLNEH0016373' THEN $2 ELSE $3 END
      WHERE snapshot_id=$1 AND provider_evse_key IN ('DEPLNEH0016372','DEPLNEH0016373')`,[snapshotId,ccs,chademo]);
    await change("out_of_service","available");
    await counts(3,1,2,"a working 50 kW cable does not make the broken 300 kW CCS available");
    await counts(3,0,3,"mixed states with both cables at or above the minimum remain unknown",50);
    await change("available","out_of_service");
    await counts(4,0,2,"the broken 50 kW cable cannot occupy the 300 kW outlet");
    await change("available","reserved");
    await counts(3,1,2,"a reservation for the weaker cable still blocks the position");
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='unknown' WHERE snapshot_id=$1 AND provider_evse_key='DEPLNEH0016372'",[snapshotId]);
    await counts(3,0,3,"an unknown secondary state still prevents a confirmed free reading");
    await pool.query("UPDATE nextstop.availability_observations SET availability_state='occupied' WHERE snapshot_id=$1 AND provider_evse_key='DEPLNEH0016372'",[snapshotId]);
    await counts(3,1,2,"occupied secondary cable makes its shared physical EVSE unavailable");
    const otherSnapshot = randomUUID();
    try {
      await pool.query("INSERT INTO nextstop.availability_snapshots (id,provider_id,source_hash,observed_at,fetched_at,published_at,status) VALUES ($1,'chargecloud',$2,$3,$3,$3,'active')",[otherSnapshot,hash,now]);
      await pool.query("INSERT INTO nextstop.availability_observations (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference) VALUES ($1,'chargecloud','DEPLNEH0013031','DEPLNEH0013031','occupied',$2,'{}')",[otherSnapshot,now]);
      await counts(2,1,3,"a conflicting report for the single CCS invalidates only its physical point");
    } finally { await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[otherSnapshot]); }
    await pool.query("DELETE FROM nextstop.availability_observations WHERE snapshot_id=$1 AND provider_evse_key='DEPLNEH0013032'",[snapshotId]);
    await counts(2,1,3,"a missing secondary status cannot leave a confirmed free physical point");
    await replace(ratings(50, 350));
    await counts(2,0,4,"even an occupied report cannot be assigned across mismatched CCS ratings");
    await replace({...source,owner:{name:"Another operator"}});
    await counts(0,0,6,"an unconfirmed owner cannot certify the renumbering");
    await replace({...source,coordinates:{latitude:48.71,longitude:11.421224}});
    await counts(0,0,6,"a matching cable key at a different site cannot certify a point");
    await replace(source);
    await pool.query("UPDATE nextstop.availability_snapshots SET german_site_catalog_at=NULL WHERE id=$1",[snapshotId]);
    await counts(0,0,6,"a withdrawn source catalogue cannot continue identifying the old keys");
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2",[eco,source.id]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[snapshotId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
