import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { friedbergAssessment, friedbergNeighborObservations } from "./friedberg-capacity-fixture.js";

export async function verifyMultiConnectorAvailability(pool: Pool): Promise<void> {
  const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)", chademo = "DC CHAdeMO";
  const operator = "Fastned Deutschland GmbH & Co. KG", provider = "ionity_ecomovement";
  const records = friedbergNeighborObservations.filter(r => r.location.operatorName === operator);
  const projectionId = randomUUID(), at = friedbergAssessment.toISOString(), hash = "e".repeat(64);
  const registerId = records[0]!.location.sourceReference.providerId;
  const locations = records.map(r => r.location);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations,parks);
  assert.equal(parks.length,1);
  const repo = new PostgresCandidateAvailability(pool);
  const read = async (minimumPowerKW: 50 | 300) => {
    const data = await repo.read({ projectionId, candidateKind: "park", minimumPowerKW,
      expiresAt: +friedbergAssessment+3_600_000, germanStatusPolicy: "lastReported" },
    [{ id: parks[0]!.id, operatorNames: [operator] }], friedbergAssessment);
    const v = data.candidates[0]!.availability;
    return [v.knownAvailable,v.knownUnavailable,v.unknown];
  };
  // Four physical Fastned EVSE IDs at Winterbruckenweg 53. Two each have
  // a 300 kW CCS and a 50 kW CHAdeMO cable. Statuses here are fixtures.
  const ids = ["DEFASE4900301","DEFASE4900302","DEFASE4900303","DEFASE4900304"];
  const catalogue = new GermanSiteCatalogue(provider,at);
  const primary = { standard:"IEC_62196_T2_COMBO", format:"CABLE", power_type:"DC", max_electric_power:300_000 };
  const secondary = { ...primary, standard:"CHADEMO", max_electric_power:50_000 };
  catalogue.add({ id:"326863", original_id:"Fastned-50544", source:"datex2_ecomovement", publish:true, country:"DEU",
    operator:{name:"Fastned"}, address:"Winterbruckenweg 53", postal_code:"86316", city:"Friedberg",
    coordinates:{latitude:48.407421,longitude:10.951929}, charging_pool:[{evses:ids.map((evse_id,i) => ({
      evse_id, status:"AVAILABLE", presence:"PRESENT", connectors:i%2 ? [secondary,primary] : [primary],
    }))}] },at);
  const sites = catalogue.result();
  assert.equal(sites.length,1);
  assert.equal(sites[0]!.points.length,4);
  const writer = new ProjectionWriter(pool);
  await writer.create({ id:projectionId, sourceDatasetHash:hash, builtAt:at, sourceObservedAt:at,
    coverageStatus:"complete", activeSources:[registerId], unavailableSources:[] });
  try {
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount:2, chargingPointCount:4, parkCount:1,
      campusCount:campuses.length, quarantineCount:0, conflictCount:0 },at);
    await refreshLiveProvider(pool,provider,{ now:() => friedbergAssessment, inlineLiveRetention:false,
      downloadGermanFeed: () => Promise.resolve({ observations:ids.map((key,i) => ({
        providerEVSEKey:key, nativeIdentity:key, state:i===3 ? "occupied" : "available", observedAt:at,
        sourceReference:{ providerId:provider, sourceRecordId:key, qualityTier:"open_data", contentHash:hash,
          observedAt:at, fetchedAt:at, relayEVSEUid:String(i+1) },
      })), observedAt:at, fetchedAt:at, sha256:hash, quarantineCount:0, kind:"snapshot", relayCursorAt:at,
      inventoryScope:"published_DEU_locations", siteInventories:sites }),
    });
    assert.deepEqual(await read(300),[3,1,0]);
    assert.deepEqual(await read(50),[3,1,0]);
    const id = records[0]!.location.chargingPoints[1]!.id;
    const replaceConnectors = (ratings: [string,number][]) => pool.query(
      "UPDATE nextstop.normalized_charging_points SET connectors=$1 WHERE projection_id=$2 AND charging_point_id=$3",
      [JSON.stringify(ratings.map(([sourceValue,maximumPowerKW]) => ({sourceValue,maximumPowerKW}))),projectionId,id]);
    // Both sides still have a 300 kW EVSE, but on opposite standards.
    await replaceConnectors([[ccs,50],[chademo,300]]);
    assert.deepEqual(await read(300),[0,0,4]);
    await replaceConnectors([[ccs,300]]);
    assert.deepEqual(await read(300),[0,0,4]);
    // A compatible second plug may be reordered and given its dedicated rating.
    await replaceConnectors([[chademo,50],[ccs,300]]);
    assert.deepEqual(await read(300),[3,1,0]);
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id='326863'",[provider]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE provider_id=$1 AND source_hash=$2",[provider,hash]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
