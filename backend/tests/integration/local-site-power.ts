import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { powerProofKey, type SiteStatusDispatch } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { digest } from "../../src/providers/mobilithek/observations.js";
import { GermanSiteStatusClient } from "../../src/providers/mobilithek/site-status.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";
import { register, registerTime } from "../fixtures/merklingen.js";
import { coordinate, location, operatorName, registerLocations } from "../fixtures/seligweiler.js";

export async function verifyLocalSitePower(pool: Pool) {
  const now = new Date("2026-12-20T20:41:10Z");
  const time = now.toISOString();
  const receipts: string[] = [], requests: string[] = [];
  let free = 32;
  const german = new GermanSiteStatusClient({now:()=>now,fetchImplementation:input=>{
    const url = typeof input==="string" ? input : input instanceof URL ? input.href : input.url;
    if (url === relayBase+"/v1/sources") return Promise.resolve(Response.json({items:Object.values(providers).map(s=>({
      uid:s.relay,attribution_license:s.license,attribution_contributor:s.contributor,
      static_status:"ACTIVE",static_error_count:0,static_data_updated_at:time,
      realtime_status:"ACTIVE",realtime_error_count:0,realtime_data_updated_at:time,
    }))}));
    const raw = location();
    raw.charging_pool[0]!.evses.forEach((point,i)=>Object.assign(point,{
      status_last_updated:time,status:i<free ? "AVAILABLE":"CHARGING",
    }));
    const endpoint = relayBase+"/ocpi/3.0/locations";
    if (url.startsWith(endpoint+"?")) {
      const params = new URL(url).searchParams;
      assert.deepEqual(["lat","lon","radius"].map(k=>Number(params.get(k))),[coordinate.latitude,coordinate.longitude,400]);
      requests.push("nearby");
      return Promise.resolve(Response.json({items:[raw],total_count:1,next_offset:null}));
    }
    assert.equal(url,endpoint+"/315362");
    requests.push("direct");
    return Promise.resolve(Response.json(raw));
  }});
  const dispatch: SiteStatusDispatch = {async enqueueSite(task) {
    receipts.push(task.receiptKey);
    await publishSiteStatus(pool,task,{
      german,swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
    },error=>{throw error;},()=>now);
    return true;
  }};
  const {projectionId} = await importStaticProjection(pool,[{
    providerId:register,datasetHash:digest(registerLocations),observedAt:registerTime,
    records:registerLocations.map((location,i)=>({kind:"observation",observation:{location,rawPayload:{i}}})),
  }],[],()=>now);
  try {
    // A prior rejected inventory for this exact site supplied no issuer
    // evidence. No complete Tesla publication was imported.
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues(provider_id,fetched_at) VALUES ('tesla_de',$1)",[time]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ('tesla_de','315362',ARRAY['Tesla, Inc.'],ST_SetSRID(ST_MakePoint(10.030968,48.457062),4326)::geography)`);
    const secret = "local-power-seligweiler-integration-test-key";
    const codec = new AvailabilityContextCodec(secret);
    const search = new PostGISCandidateSearch(pool,new SignedPaginationCodec(secret),()=>now,codec,true,randomUUID,false,dispatch);
    const availability = new PostgresCandidateAvailability(pool,dispatch);
    const find = (minimumPowerKW:250|300)=>search.search({requestId:randomUUID(),
      route:{type:"LineString",coordinates:[[10.35,48.471],[10.025,48.455],[9.985,48.481]]},
      criteria:{distanceRangeMeters:{minimum:15000,maximum:50000},minimumChargingPoints:4,minimumPowerKW,foodChain:null}});
    for (free of [32,0]) {
      const result = await find(250);
      assert.equal(result.candidates.length,1);
      const candidate = result.candidates[0]!;
      assert.equal(candidate.chargingPoints,36);
      assert.ok(result.reportedAvailabilityContext);
      const context = codec.decode(result.reportedAvailabilityContext,now);
      const snapshot = new SignedPaginationCodec(secret).decodeSnapshot(result.snapshotToken);
      assert.deepEqual(snapshot.powerAnchors,context.powerAnchors);
      const poll = ()=>availability.read(context,[{id:candidate.id,operatorNames:[operatorName]}],now);
      await poll();
      const counts = (await poll()).candidates[0]!.availability;
      assert.deepEqual([counts.total,counts.knownAvailable,counts.knownUnavailable,counts.unknown],[36,free,36-free,0]);
    }
    assert.equal((await find(300)).candidates.length,0);
    assert.deepEqual(requests,["nearby","direct"]);
    const binding = await pool.query<{inventory:object}>(`SELECT inventory FROM nextstop.verified_site_bindings
      WHERE anchor_id=ANY($1::uuid[])`,[registerLocations.map(l=>l.id)]);
    assert.equal(binding.rows.length,1);
    assert.doesNotMatch(JSON.stringify(binding.rows[0]!.inventory),/"(?:state|status|outlets|availability)"\s*:/u);
    // Both the promoted and the unchanged bank must appear in every
    // search proof. No guessed EVSE identity belongs on a register slot.
    const evidence = await pool.query(`SELECT e->>'originalPower' AS original,e->>'power' AS effective,
        count(*)::int AS n,count(DISTINCT e->>'id')::int AS points,count(e->'providerEVSEKey')::int AS mapped
      FROM nextstop.site_status_receipts CROSS JOIN LATERAL jsonb_array_elements(payload#>'{localSite,register}') e
      WHERE receipt_key=ANY($1) AND payload#>'{localSite,powerCorrected}'='true'::jsonb GROUP BY 1,2 ORDER BY 1`,[receipts]);
    assert.deepEqual(evidence.rows,[
      {original:"150",effective:"250",n:32,points:16,mapped:0},
      {original:"250",effective:"250",n:40,points:20,mapped:0},
    ]);
    const structure = await pool.query(`SELECT payload FROM nextstop.site_status_receipts
      WHERE receipt_key=ANY($1) AND expires_at>$2`,[receipts.map(powerProofKey),new Date(+now+150000)]);
    assert.equal(structure.rows.length,2);
    assert.doesNotMatch(JSON.stringify(structure.rows),/"(?:state|status|outlets|availability)"\s*:/u);
    const {rows} = await pool.query(`SELECT maximum_power_kw AS kw,count(*)::int AS n,
      count(source_reference->'operatorSitePower')::int AS corrected,count(provider_evse_key)::int AS mapped
      FROM nextstop.normalized_charging_points WHERE projection_id=$1 GROUP BY 1 ORDER BY 1`,[projectionId]);
    assert.deepEqual(rows,[{kw:150,n:16,corrected:0,mapped:0},{kw:250,n:20,corrected:0,mapped:0}]);
  } finally {
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",[registerLocations.map(l=>l.id)]);
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[[...receipts,...receipts.map(powerProofKey)]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='tesla_de' AND location_id='315362'");
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='tesla_de'");
  }
}
