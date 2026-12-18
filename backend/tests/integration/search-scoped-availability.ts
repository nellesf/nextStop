import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

export async function verifySearchScopedAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-18T18:41:00Z");
  const timestamp = now.toISOString(), hash = "b".repeat(64), providerId = bundesnetzagenturDescriptor.id;
  const connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const enbw = "EnBW mobility+ AG und Co.KG", second = "Example Charging GmbH";
  function station(operatorName: string, power: number, count: number): NormalizedLocationObservation {
    const sourceReference = { providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
      observedAt: timestamp, fetchedAt: timestamp, contentHash: hash };
    return { rawPayload: {}, location: { id: randomUUID(), name: operatorName, operatorName,
      coordinate: { latitude: 48.38284, longitude: 10.93847 }, active: true, sourceReference,
      address: { postalCode: "86165", city: "Augsburg", street: "Südtiroler Straße", houseNumber: "1" },
      chargingPoints: Array.from({ length: count }, () => ({ id: randomUUID(), identityDecision: "unresolved",
        maximumPowerKW: power, connectors: [{ sourceValue: connector, maximumPowerKW: power }],
        availability: { state: "unknown", isLive: false }, sourceReference })) } };
  }
  const lower = station(enbw, 150, 2);
  const records = [lower, station(enbw, 300, 2), station(second, 300, 1)];
  const locations = records.map(r => r.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  const park = parks[0], campus = campuses[0]; assert.ok(park && campus);
  const writer = new ProjectionWriter(pool);
  await writer.create({ id: projectionId, sourceDatasetHash: hash, sourceObservedAt: timestamp, builtAt: timestamp,
    coverageStatus: "complete", activeSources: [providerId], unavailableSources: [] });
  const jobs: SiteStatusTask[] = [];
  const codec = new AvailabilityContextCodec("search-site-test-key-no-real-secret");
  const repository = new PostgresCandidateAvailability(pool, { enqueueSite: task => { jobs.push(task); return Promise.resolve(true); } });
  let national = 0;
  const service = new CandidateAvailability(codec,repository,{signal: () => { national++; return Promise.resolve(false); }},()=>now);
  const request = (minimumPowerKW: 150 | 300 = 300) => ({
    context: codec.encode({nonce:randomUUID(),projectionId,candidateKind:"campus",minimumPowerKW,
      expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"}),
    candidates:[{id:campus.id,operatorNames:[enbw]}],
  });
  const read = async (input:ReturnType<typeof request>) => {
    const response = await service.read(input);
    const value = response.candidates[0]!.availability;
    return [response.refreshPending,value.total,value.knownAvailable,value.knownUnavailable,value.unknown];
  };
  const keys = ["DEEBWE9054851","DEEBWE9054852","DEEBWE9054841","DEEBWE9054842"];
  const catalogueAt = new Date(+now-12*86_400_000);
  const previous = randomUUID();
  const publishedAt = new Date(+now-8*3_600_000).toISOString();
  try {
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:3, chargingPointCount:5, parkCount:1,
      campusCount:1, quarantineCount:0, conflictCount:0},timestamp);
    await pool.query(`INSERT INTO nextstop.german_geographic_catalogues(provider_id,fetched_at) VALUES ('enbw',$1)`,[catalogueAt]);
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
        points,observed_at,fetched_at,source_url,content_hash)
      VALUES ('enbw','309434','800004939','ENBW','86165','Augsburg','Südtiroler Straße 1',
        48.382057,10.938308,$1,$2,$2,'https://example.test/locations/309434',$3)`,
      [JSON.stringify(keys.map((evseKey,i)=>({evseKey,powerKW:i<2 ? 150:300,connector}))),catalogueAt,hash]);
    // A previous publication, even one made this second, cannot answer new demand.
    await pool.query(`INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
      VALUES ($1,'enbw',$2,$3,$3,$3,'active',$3)`,[previous,hash,now]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,'enbw',k,k,'available',$2,'{}' FROM unnest($3::text[]) k`,[previous,now,keys]);
    let calls = 0;
    const complete = async (outcome: "first" | "changed" | "offline", anonymous = true) => {
      const job = jobs.at(-1)!;
      assert.ok(job.providerId === "enbw" && job.locationId === "309434" && job.inventoryHash===(anonymous ? hash : undefined));
      const failures:unknown[] = [];
      const run = () => publishSiteStatus(pool,job,{
        german:{read:()=>{
          calls++;
          if (outcome==="offline") throw new Error("offline");
          return Promise.resolve(keys.map((providerEVSEKey,i)=>({providerEVSEKey,nativeIdentity:providerEVSEKey,
            state: i===2 || (i===3 && outcome==="changed") ? "occupied" as const:"available" as const,
            observedAt:publishedAt,sourceReference:{providerId:"enbw",sourceRecordId:providerEVSEKey,
              qualityTier:"operator" as const,contentHash:hash,observedAt:publishedAt,fetchedAt:timestamp}})));
        }},
        swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
      },error=>failures.push(error),()=>now);
      await run();
      await run(); // delivery retry must not call the provider twice
      assert.equal(failures.length,outcome==="offline" ? 1:0);
    };
    const first=request(), next=request(), failure=request(), lowerPower=request(150);
    assert.deepEqual(await read(first),[true,2,0,0,2]);
    await complete("first");
    assert.deepEqual(await read(first),[false,2,1,1,0]);
    assert.deepEqual(await read(next),[true,2,0,0,2]);
    await complete("changed");
    assert.deepEqual(await read(next),[false,2,0,2,0]);
    assert.deepEqual(await read(first),[false,2,1,1,0]);
    assert.deepEqual(await read(failure),[true,2,0,0,2]);
    await complete("offline");
    assert.deepEqual(await read(failure),[false,2,0,0,2]);
    assert.deepEqual(await read(lowerPower),[true,4,0,0,4]);
    await complete("first");
    assert.deepEqual(await read(lowerPower),[false,4,3,1,0]);
    assert.deepEqual([jobs.length,new Set(jobs.map(j=>j.receiptKey)).size,calls,national],[4,4,4,0]);
    // If the equipment catalogue rejects the site, only unique individual
    // IDs from the current static receipt may resolve. Even a full reply
    // must not lend its other readings to unproven points.
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw' AND location_id='309434'");
    for (const [i,point] of records[1]!.location.chargingPoints.entries()) {
      await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=$3,provider_evse_key=$3,
        canonical_evse_identity=$3,identity_decision='exact' WHERE projection_id=$1 AND charging_point_id=$2`,
      [projectionId,point.id,keys[i+2]]);
    }
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,issuer_evidence)
      VALUES ('enbw','309434',ARRAY['ENBW'],jsonb_build_object('catalogueUnixSeconds',extract(epoch FROM $1::timestamptz),
        'exactEVSEKeys',jsonb_build_array($2::text)))`,[catalogueAt,keys[2]]);
    const partial = request();
    assert.deepEqual(await read(partial),[true,2,0,0,2]);
    await complete("first",false);
    assert.deepEqual(await read(partial),[false,2,0,1,1]);
    assert.deepEqual([jobs.length,calls,national],[5,5,0]);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[jobs.map(j=>j.receiptKey)]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[previous]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw' AND location_id='309434'");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='enbw' AND location_id='309434'");
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='enbw'");
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
