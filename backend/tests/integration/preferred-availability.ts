import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { PreferredTask, SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import type { ResearchSources } from "../../src/jobs/preferred-sites.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { researchSites } from "../../src/providers/preferred-sources/openai.js";
import { readVerifiedOperatorPage } from "../../src/providers/preferred-sources/pages.js";

export async function verifyPreferredAvailability(pool: Pool) {
  const projectionId = randomUUID(), now = new Date("2026-12-20T08:30:00Z");
  const time = now.toISOString(), hash = "b".repeat(64), providerId = bundesnetzagenturDescriptor.id;
  const jet = "JET Tankstellen Deutschland GmbH", ewe = "EWE Go GmbH", enbw = "EnBW mobility+ AG und Co.KG";
  const tesla = "Tesla Germany GmbH", operators = [jet,jet,jet,jet,ewe,enbw,tesla];
  const stations = operators.map((name): NormalizedLocationObservation => {
    const sourceReference = { providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
      observedAt: time, fetchedAt: time, contentHash: hash };
    return {rawPayload:{},location:{ name,operatorName:name,id:randomUUID(),sourceReference,active:true,
      coordinate:{latitude:48.45,longitude:10.28},
      address:{postalCode:"89312",city:"Günzburg",street:"Lochfelbenstr.",houseNumber:"39"},
      chargingPoints: Array.from({length:name === jet ? 2 : 1},() => ({
        id:randomUUID(),identityDecision:"unresolved", maximumPowerKW:400, sourceReference,
        connectors:[{sourceValue:registerCCS,maximumPowerKW:400}],availability:{state:"unknown",isLive:false}
      })) }};
  });
  const locations = stations.map(s => s.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks);
  const codec = new AvailabilityContextCodec("test-research-only-not-a-real-signing-key");
  const tasks: SiteStatusTask[] = [], requests: string[][] = [];
  const queue = { enqueueSite(task: SiteStatusTask) { tasks.push(task); return Promise.resolve(true); } };
  const makeService = (enabled:boolean) => new CandidateAvailability(codec,
    new PostgresCandidateAvailability(pool,queue,enabled), {signal:()=>assert.fail("Unexpected bulk request")}, () => now);
  const context = () => codec.encode({nonce:randomUUID(),projectionId,candidateKind:"campus",minimumPowerKW:300,
    expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"});
  const token = context(), service = makeService(true);
  const query = (operatorNames:string[], signed=token) => ({context:signed,candidates:[{id:campuses[0]!.id,operatorNames}]});
  const rounds = () => tasks.filter((t):t is PreferredTask => t.providerId === "preferred_sources");
  const page = "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39";
  const ewePage = "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/l/guenzburg/lochfelbenstrasse-39/123";
  const address = {id:123,name:"EWE Go Ladestation",city:"Günzburg",country:"DE",zip:"89312",streetAndNumber:"Lochfelbenstr. 39"};
  const plug = {standard:"IEC_62196_T2_COMBO",powerType:"DC",maxPower:400000};
  const detail = {...address,evData:[{supplyEquipments:[{uid:"charger1",status:"CHARGING",connectors:[plug]}]}]};
  const queries = [
    {queryKey:["getAllLocations"],state:{status:"success",data:[address],dataUpdatedAt:+now}},
    {queryKey:["getDetailedLocations"],state:{status:"success",data:[detail],dataUpdatedAt:+now}},
  ];
  const widget = "<script>window.__ubSfSsr="+JSON.stringify({renderedAt:time,state:{queries:{queries}}})+"</script>";
  const station = {"@type":"GasStation",brand:{name:jet},url:page,address:{addressCountry:"DE",addressLocality:"Günzburg",
    postalCode:"89312",streetAddress:"Lochfelbenstraße 39"}};
  const field = (label:string,value:string) => '<h6 class="lable">'+label+'</h6> </div> <div class="col-lg col-6"> <div class="value text-end">'+value+"</div>";
  const html = '<script type="application/ld+json">'+JSON.stringify([station])+"</script>"+
    field("Leistung","max. 400 kW")+field("Ladepunkte","6/8 frei")+'<span class="service-label">Ladestation (6/8)</span>';
  const payloads:string[] = [];
  const reports:unknown[] = [];
  const movedPage = page + "-sued";
  let reservations = 0, brokenPage = false, moved = false;
  const preferred: ResearchSources = {
    report: counts => reports.push(counts),
    reserve: () => Promise.resolve(++reservations <= 3),
    research: (sites,signal) => researchSites(sites,signal,"fake-key",(_url,init) => {
      requests.push(sites.map(s => s.brand).sort());
      payloads.push(typeof init?.body === "string" ? init.body : "");
      const hit = sites.find(s => s.brand === "jet");
      const other = sites.find(s => s.brand === "ewe");
      const claims = hit ? [{key:hit.key,url:moved ? movedPage : page,free:4,total:8}]
        : other ? [{key:other.key,url:ewePage,free:null,total:null}] : [];
      return Promise.resolve(Response.json({status:"completed",output:[
        {type:"web_search_call",status:"completed",action:{type:"search",sources:claims.map(({url}) => ({type:"url",url}))}},
        {type:"message",status:"completed",role:"assistant",content:[{type:"output_text",text:JSON.stringify({sites:claims})}]}
      ]}));
    }),
    verify: (site,hint,signal) => readVerifiedOperatorPage(site,hint,signal,url =>
      Promise.resolve(new Response(brokenPage || (moved && url === page) ? "offline" :
        url === ewePage ? widget : moved ? html.replace(page,movedPage) : html,
        {headers:{"content-type":"text/html",date:now.toUTCString()}})),() => now),
  };
  const finishFeeds = () => pool.query(`
    INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
    SELECT k,$2,'{}'::jsonb FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`,
  [tasks.filter(t => t.providerId !== "preferred_sources").map(t => t.receiptKey),new Date(+now+140_000)]);
  const processRound = (task:PreferredTask) => publishSiteStatus(pool,task,{
    preferred,german:{read:()=>assert.fail()},swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
  },error=>{throw error;},()=>now);
  const writer = new ProjectionWriter(pool);
  try {
    await writer.create({id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      activeSources:[providerId],unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,stations);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:stations.length,chargingPointCount:11,parkCount:parks.length,campusCount:campuses.length,
      quarantineCount:0,conflictCount:0},time);
    await service.read(query([enbw,tesla]));
    assert.equal(rounds().length,0);
    const first = query([jet,enbw,tesla]);
    await makeService(false).read(first);
    assert.equal(rounds().length,0);
    const pending = await service.read(first);
    assert.equal(pending.candidates[0]?.refreshPending,true);
    assert.equal(rounds().length,0);
    await finishFeeds();
    const waiting = (await service.read(first)).candidates[0]!;
    assert.equal(waiting.operators?.find(o => o.operatorName === jet)?.refreshPending,true);
    assert.equal(waiting.availability.knownAvailable,0);
    assert.deepEqual(rounds().map(t => t.sites.length),[1]);
    const round = rounds()[0]!;
    await processRound(round);
    await processRound(round);
    assert.equal(reservations,0);
    assert.deepEqual(requests,[]);
    assert.deepEqual(reports,[{reserved:false,requested:1,proposed:0,verified:1,disagreements:0}]);
    const status = (await service.read(first)).candidates[0]!;
    assert.deepEqual([status.availability.knownAvailable,status.availability.knownUnavailable,status.availability.unknown],[6,2,2]);
    assert.equal(status.operators?.find(o => o.operatorName === jet)?.refreshPending,false);
    assert.equal(rounds().length,1);
    await service.read(query([jet,ewe]));
    await finishFeeds();
    await service.read(query([jet,ewe]));
    const refill = rounds().at(-1)!;
    assert.equal(refill.sites.length,1);
    await processRound({...refill,sites:[...round.sites,...refill.sites]});
    assert.deepEqual(requests,[["ewe"]]);
    assert.equal(payloads.length,1);
    assert.ok(payloads[0]?.includes("Günzburg"));
    for (const secret of [projectionId, token, campuses[0]!.id, ...locations.map(l => l.id)]) {
      assert.ok(!payloads[0]!.includes(secret));
    }
    // The operator page identified by the model supplies an occupied EVSE
    // even though the model supplied no counts.
    await finishFeeds();
    const combined = (await service.read(query([jet,ewe]))).candidates[0]!.availability;
    assert.deepEqual([combined.knownAvailable,combined.knownUnavailable,combined.unknown],[6,3,0]);
    assert.equal((await service.read(query([jet]))).candidates[0]?.availability.knownAvailable,6);
    // Mismatched membership must invalidate an otherwise good aggregate.
    const key = round.sites.find(s => locations.some(l => l.name === jet && s.anchor === l.id))!.key;
    await pool.query("UPDATE nextstop.site_status_receipts SET payload=jsonb_set(payload,'{pointIds,0}',to_jsonb($2::text)) WHERE receipt_key=$1",[key,randomUUID()]);
    assert.equal((await service.read(query([jet]))).candidates[0]?.availability.unknown,8);
    brokenPage = true;
    const another = query([jet],context());
    await service.read(another);
    await finishFeeds();
    await service.read(another);
    await processRound(rounds().at(-1)!);
    assert.equal(requests.length,2);
    assert.equal((await service.read(another)).candidates[0]?.availability.unknown,8);
    brokenPage = false;
    const alternate = query([jet],context());
    moved = true;
    await service.read(alternate);
    await finishFeeds();
    await service.read(alternate);
    await processRound(rounds().at(-1)!);
    assert.equal((await service.read(alternate)).candidates[0]?.availability.knownAvailable,6);
    assert.deepEqual(reports.at(-1),{reserved:true,requested:1,proposed:1,verified:1,disagreements:1});
    moved = false;
    const noBudget = query([jet,ewe],context());
    await service.read(noBudget);
    await finishFeeds();
    await service.read(noBudget);
    await processRound(rounds().at(-1)!);
    assert.equal(requests.length,3);
    assert.equal(reservations,4);
    const limited = (await service.read(noBudget)).candidates[0]!.availability;
    assert.deepEqual([limited.knownAvailable,limited.unknown],[6,1]);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[tasks.flatMap(t => t.providerId === "preferred_sources" ? t.sites.map(s => s.key) : [t.receiptKey])]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
