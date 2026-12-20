import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { RelayError } from "../../src/providers/mobilithek/relay-diagnostics.js";
import { GermanSiteStatusClient } from "../../src/providers/mobilithek/site-status.js";
import type { GermanSiteReader } from "../../src/persistence/german-site-discovery.js";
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
  const catalogueAt = new Date(+now-62*86_400_000);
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
    const complete = async (outcome: "first" | "changed" | "offline", anonymous = true, queuedMs = 0) => {
      const job = jobs.at(-1)!;
      let workerTime = new Date(+now + queuedMs);
      assert.ok(job.providerId === "enbw" && job.locationId === "309434" && job.inventoryHash===(anonymous ? hash : undefined));
      const failures:unknown[] = [];
      const run = () => publishSiteStatus(pool,job,{
        german:{read:()=>{
          calls++;
          if (queuedMs) workerTime = new Date(+workerTime + 19_000);
          if (outcome==="offline") throw new Error("offline");
          return Promise.resolve(keys.map((providerEVSEKey,i)=>({providerEVSEKey,nativeIdentity:providerEVSEKey,
            state: i===2 || (i===3 && outcome==="changed") ? "occupied" as const:"available" as const,
            observedAt:publishedAt,sourceReference:{providerId:"enbw",sourceRecordId:providerEVSEKey,
              qualityTier:"operator" as const,contentHash:hash,observedAt:publishedAt,fetchedAt:timestamp}})));
        }},
        swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
      },error=>failures.push(error),()=>workerTime);
      await run();
      await run(); // delivery retry must not call the provider twice
      assert.equal(failures.length,outcome==="offline" ? 1:0);
    };
    const first=request(), next=request(), failure=request(), lowerPower=request(150);
    assert.deepEqual(await read(first),[true,2,0,0,2]);
    // Reproduce a delayed dispatch on the A8. Even after 74 s in the queue
    // there must be time for a 10 s timeout and a 9 s retry.
    assert.equal(jobs.at(-1)!.deadline, +now + 80_000);
    await complete("first", true, 74_000);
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
    // A worker that arrives outside the admission window must finalize
    // this selection without making a provider request or reopening it.
    const late = request();
    assert.deepEqual(await read(late),[true,2,0,0,2]);
    await complete("first", false, 81_000);
    assert.deepEqual(await read(late),[false,2,0,0,2]);
    assert.deepEqual([jobs.length,calls,national],[6,5,0]);

    // A site absent from the directory must be resolvable on the very
    // first search. Its verified address may persist. Its status must not.
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='enbw' AND location_id='309434'");
    let lookups = 0, direct = 0;
    let version = "c".repeat(64), busy = false, conflict = false, outage = false;
    const readings = () => Promise.resolve(keys.map((providerEVSEKey,i)=>({
      providerEVSEKey, nativeIdentity:providerEVSEKey,
      state: i===2 || (i===3 && busy) ? "occupied" as const : "available" as const, observedAt:publishedAt,
      sourceReference:{providerId:"enbw",sourceRecordId:providerEVSEKey,observedAt:publishedAt,
        fetchedAt:timestamp,qualityTier:"operator" as const,contentHash:hash},
    })));
    const client: GermanSiteReader = {
      discover(center) {
        lookups++;
        assert.deepEqual(center,locations[0]!.coordinate);
        const site = {providerId:"enbw" as const,locationId:"309434",nativeSiteId:"800004939",operatorName:"ENBW",
          latitude:48.382057,longitude:10.938308,postalCode:"86165",city:"Augsburg",address:"Südtiroler Straße 1",
          observedAt:timestamp,fetchedAt:timestamp,contentHash:version,sourceUrl:"https://example.test/locations/309434",
          points:keys.map((evseKey,i)=>({evseKey,powerKW:i<2 ? 150:300,connector}))};
        return Promise.resolve({siteInventories:conflict ? [site,{...site,locationId:"309435"}] : [site],
          fetchedAt:timestamp,geographicClaims:[],observations:readings,
          sourceRevisions:{enbw:timestamp,chargecloud:timestamp,tesla_de:timestamp,ionity_ecomovement:timestamp,ewe_go:timestamp}});
      },
      read(provider,id,_signal,digest) {
        direct++;
        assert.deepEqual([provider,id],["enbw","309434"]);
        if (outage) throw new RelayError("rate_limited","Too many requests.",429);
        if (digest!==version) throw new RelayError("catalogue_changed","Recheck site.");
        return readings();
      },
    };
    const check = async (expected:number[], target="german_nearby", reader:GermanSiteReader=client)=>{
      const search=request();
      assert.deepEqual(await read(search),[true,2,0,0,2]);
      const job=jobs.at(-1)!;
      assert.equal(job.providerId,target);
      await publishSiteStatus(pool,job,{german:reader,swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()}},
        error=>{ if (!outage && !(error instanceof RelayError && (error.reason==="catalogue_changed" ||
          (reader!==client && error.reason==="http" && [404,410].includes(error.httpStatus ?? 0))))) assert.fail(String(error)); },()=>now);
      assert.deepEqual(await read(search),[false,2,...expected]);
      assert.deepEqual(await read(search),[false,2,...expected]);
    };
    await check([1,1,0]);
    const stored = await pool.query("SELECT inventory FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",
      [locations.map(location=>location.id)]);
    assert.equal(stored.rowCount,1);
    assert.doesNotMatch(JSON.stringify(stored.rows),/occupied|available|receiptKey|nonce/u);
    busy=true;
    await check([0,2,0]);
    assert.deepEqual([lookups,direct],[1,1]);
    outage=true;
    await check([0,0,2]);
    assert.deepEqual([lookups,direct],[1,2]);
    outage=false;
    busy=false;
    version="d".repeat(64);
    await check([1,1,0]);
    assert.deepEqual([lookups,direct],[2,3]);
    conflict=true;
    version="e".repeat(64);
    await check([0,0,2]);
    assert.deepEqual([lookups,direct],[3,4]);
    conflict=false;
    await check([1,1,0]);
    assert.deepEqual([lookups,direct],[4,4]);
    // Simulate an old complete directory. Its content hash no longer
    // describes the site. Correct it on the first attempt and do not send
    // the superseded request again while the new evidence still matches.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=null,provider_evse_key=null,
      canonical_evse_identity=null,identity_decision='unresolved' WHERE projection_id=$1 AND location_id=$2`,
      [projectionId,locations[1]!.id]);
    const allPoints = keys.map((evseKey,i)=>({evseKey,powerKW:i<2 ? 150:300,connector}));
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
        points,observed_at,fetched_at,source_url,content_hash)
      VALUES ('enbw','309434','800004939','ENBW','86165','Augsburg','Südtiroler Straße 1',
        48.382057,10.938308,$1,$2,$2,'https://example.test/locations/309434',$3)`,
      [JSON.stringify(allPoints),catalogueAt,hash]);
    await check([1,1,0],"enbw");
    assert.deepEqual([lookups,direct],[5,5]);
    busy=true;
    await check([0,2,0],"enbw");
    assert.deepEqual([lookups,direct],[5,6]);

    // Kamen pattern: the relay withdrew the old ID and assigned a new one
    // to the identical installation. Include the points below the filter.
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=$1",[locations[1]!.id]);
    const unique = (value:boolean)=>pool.query(`UPDATE nextstop.german_site_inventories SET geographic_unique=$1
      WHERE provider_id='enbw' AND location_id='309434'`,[value]);
    await unique(true);
    const replacement = {providerId:"enbw" as const,locationId:"309435",nativeSiteId:"800004940",operatorName:"ENBW",
      latitude:48.382057,longitude:10.938308,postalCode:"86165",city:"Augsburg",address:"Südtiroler Straße 1",
      observedAt:timestamp,fetchedAt:timestamp,contentHash:"f".repeat(64),sourceUrl:"https://example.test/locations/309435",
      points:allPoints};
    let proposal=replacement, metadataMissing=true, withdrawals=0, replacements=0;
    const removed = new GermanSiteStatusClient({now:()=>now,fetchImplementation:input=>{
      const url=input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/v1/sources")) return Promise.resolve(metadataMissing ? new Response(null,{status:404}) :
        Response.json({items:[{uid:"datex2_enbw",attribution_license:"cc-by/4.0",attribution_contributor:"EnBW AG",
          static_status:"ACTIVE",static_error_count:0,realtime_status:"ACTIVE",realtime_error_count:0,
          static_data_updated_at:timestamp,realtime_data_updated_at:timestamp}]}));
      assert.match(url,/\/locations\/309434$/u);
      withdrawals++;
      return Promise.resolve(new Response(null,{status:withdrawals===1 ? 410:404}));
    }});
    const rotated:GermanSiteReader={
      read(provider,id,signal,digest) {
        if (id==="309434") return removed.read(provider,id,signal,digest);
        assert.deepEqual([id,digest],[replacement.locationId,replacement.contentHash]);
        replacements++;
        return readings();
      },
      discover:()=>Promise.resolve({siteInventories:[proposal],fetchedAt:timestamp,geographicClaims:[],observations:readings,
        sourceRevisions:{enbw:timestamp,chargecloud:timestamp,tesla_de:timestamp,ionity_ecomovement:timestamp,ewe_go:timestamp}}),
    };
    busy=false;
    await check([0,0,2],"enbw",rotated); // Metadata 404 is not a withdrawal.
    assert.equal(withdrawals,0);
    metadataMissing=false;
    for (const change of [{latitude:48.382058},{address:"Südtiroler Str. 1"},{observedAt:catalogueAt.toISOString()},
      {points:allPoints.map((point,i)=>i===0 ? {...point,evseKey:"DEEBWE9054853"} : point)}]) {
      proposal={...replacement,...change};
      await check([0,0,2],"enbw",rotated);
    }
    proposal=replacement;
    await check([1,1,0],"enbw",rotated);
    busy=true;
    await check([0,2,0],"enbw",rotated);
    // The pinned catalogue can change after the queue admitted this job.
    const queued=request();
    assert.deepEqual(await read(queued),[true,2,0,0,2]);
    const replaceHash=(value:string)=>pool.query(`UPDATE nextstop.german_site_inventories SET content_hash=$1
      WHERE provider_id='enbw' AND location_id='309434'`,[value]);
    await replaceHash("a".repeat(64));
    await publishSiteStatus(pool,jobs.at(-1)!,{german:rotated,swiss:{readTargeted:()=>assert.fail()},
      viaFrei:{read:()=>assert.fail()}},error=>assert.fail(String(error)),()=>now);
    await replaceHash(hash);
    assert.deepEqual(await read(queued),[false,2,0,0,2]);
    await unique(false);
    await check([0,0,2],"enbw",rotated);
    assert.deepEqual([withdrawals,replacements],[5,1]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw' AND location_id='309434'");
    await check([0,2,0]);
    assert.deepEqual([lookups,direct],[6,6]);

    // A competing location discovered by an earlier query also counts,
    // even outside this neighbourhood and before a new national edition.
    await pool.query(`INSERT INTO nextstop.verified_site_bindings(anchor_id,register_hash,inventory,verified_at)
      SELECT $1,register_hash,inventory||'{"locationId":"999999"}'::jsonb,verified_at
        FROM nextstop.verified_site_bindings WHERE anchor_id=$2`,[locations[2]!.id,locations[1]!.id]);
    await check([0,0,2]);
    assert.deepEqual([lookups,direct],[6,6]);
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=$1",[locations[2]!.id]);
    // A duplicate elsewhere in the pinned register defeats a warm match.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=$3,provider_evse_key=$3,
      canonical_evse_identity=$3,identity_decision='exact' WHERE projection_id=$1 AND location_id=$2`,
      [projectionId,locations[2]!.id,keys[0]]);
    await check([0,0,2]);
    assert.deepEqual([lookups,direct],[6,6]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=null,provider_evse_key=null,
      canonical_evse_identity=null,identity_decision='unresolved' WHERE projection_id=$1 AND location_id=$2`,
      [projectionId,locations[2]!.id]);

    // A register change below the filter forces rediscovery. Only the
    // complete higher group survives. Its binding may serve the next
    // lookup, but the result must never serve a lower power selection.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET maximum_power_kw=100,
      connectors=jsonb_set(connectors,'{0,maximumPowerKW}','100') WHERE projection_id=$1 AND location_id=$2`,
      [projectionId,lower.location.id]);
    await check([0,2,0]);
    assert.deepEqual([lookups,direct,national],[7,6,0]);
    busy=false;
    await check([1,1,0]);
    const lowerRequest=request(150);
    assert.deepEqual(await read(lowerRequest),[true,2,0,0,2]);
    await publishSiteStatus(pool,jobs.at(-1)!,{german:client,swiss:{readTargeted:()=>assert.fail()},
      viaFrei:{read:()=>assert.fail()}},()=>assert.fail(),()=>now);
    assert.deepEqual(await read(lowerRequest),[false,2,0,0,2]);
    assert.deepEqual([lookups,direct,national],[7,8,0]);
  } finally {
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",[locations.map(l=>l.id)]);
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[jobs.map(j=>j.receiptKey)]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=$1",[previous]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw' AND location_id='309434'");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='enbw' AND location_id='309434'");
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='enbw'");
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
