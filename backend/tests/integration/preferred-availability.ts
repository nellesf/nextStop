import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import { siteStatusLimits, type PreferredTask, type SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import type { ResearchSources } from "../../src/jobs/preferred-sites.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";

export async function verifyPreferredAvailability(pool: Pool) {
  const projectionId = randomUUID(), now = new Date("2026-12-20T08:30:00Z");
  const time = now.toISOString(), hash = "b".repeat(64), providerId = bundesnetzagenturDescriptor.id;
  const jet = "JET Tankstellen Deutschland GmbH", ewe = "EWE Go GmbH", enbw = "EnBW mobility+ AG und Co.KG";
  const unsupported = "Independent Test Operator", shell = "Shell Deutschland GmbH", ionity = "IONITY GmbH";
  const aral = "BP Europa SE", allego = "Allego GmbH";
  const operators = [jet,jet,jet,jet,ewe,enbw,unsupported,shell,ionity,aral,allego];
  const stations = operators.map((name): NormalizedLocationObservation => {
    const sourceReference = { providerId, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
      observedAt: time, fetchedAt: time, contentHash: hash };
    return {rawPayload:{},location:{ name:name===aral ? "Aral Pulse" : name,operatorName:name,id:randomUUID(),sourceReference,active:true,
      coordinate:{latitude:48.45,longitude:10.28},
      address:{postalCode:"89312",city:"Günzburg",street:"Lochfelbenstr.",houseNumber:"39"},
      chargingPoints: Array.from({length:name === jet || name === shell ? 2 : 1},() => ({
        id:randomUUID(),identityDecision:"unresolved", maximumPowerKW:400, sourceReference,
        connectors:[{sourceValue:registerCCS,maximumPowerKW:400}],availability:{state:"unknown",isLive:false}
      })) }};
  });
  const locations = stations.map(s => s.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks);
  const codec = new AvailabilityContextCodec("test-research-only-not-a-real-signing-key");
  const tasks: SiteStatusTask[] = [], requests: (readonly ResearchSite[])[] = [];
  const queue = { enqueueSite(task: SiteStatusTask) { tasks.push(task); return Promise.resolve(true); } };
  let signals = 0;
  const makeService = (enabled:boolean | "webOnly") => new CandidateAvailability(codec,
    new PostgresCandidateAvailability(pool,queue,enabled), {signal:()=>{ signals++; return Promise.resolve(false); }}, () => now);
  const context = () => codec.encode({nonce:randomUUID(),projectionId,candidateKind:"campus",minimumPowerKW:300,
    expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"});
  const token = context(), service = makeService(true);
  const query = (operatorNames:string[], signed=token) => ({context:signed,candidates:[{id:campuses[0]!.id,operatorNames}]});
  const rounds = () => tasks.filter((t):t is PreferredTask => t.providerId === "preferred_sources");
  const changed = new Date(+now-7_200_000).toISOString();
  const jetURL = "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39";
  const brands: ResearchSite["brand"][] = ["jet","ewe","enbw","shell","ionity","aral","allego"];
  const reports: unknown[] = [];
  let reservations = 0, budget = true;
  const reservationCount = () => reservations;
  let mode: "approve" | "reject" | "bad-index" | "duplicate" | "stale" | "stale-web" | "partial" | "direct" = "approve";
  let duringResearch: (() => Promise<void>) | undefined;
  const preferred: ResearchSources = {
    report: counts => reports.push(counts),
    reserve: () => { reservations++; return Promise.resolve(budget); },
    alternatives: (rows,brand) => {
      if (brand==="jet") return Promise.resolve([]);
      const locationId = String(321000 + brands.indexOf(brand));
      const first = rows[0]!;
      return Promise.resolve([{
        operator:first.operator, address:first.street+" "+first.number, postalCode:first.postal, city:first.city, meters:12,
        providerId:brand==="enbw" ? "enbw" : brand==="ewe" ? "ewe_go" : "ionity_ecomovement",
        locationId, contentHash:hash, sourceUrl:"https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/"+locationId,
        fetchedAt:mode==="stale" ? new Date(+now-61_000).toISOString() : time,
        outlets:rows.map((row,index) => ({
          ...(mode==="direct" && {evseId:"DEEBWE910909"+(index+1)}),
          powerKW:row.power, observedAt:changed,
          state:mode==="partial" ? "unknown" as const : brand==="enbw" ? "unavailable" as const : "available" as const,
        })),
      }]);
    },
    research: async sites => {
      requests.push(sites);
      await duringResearch?.();
      if (mode==="duplicate") return sites.flatMap(({key})=>[{key,choice:0},{key,choice:0}]);
      return sites.map(site => site.brand==="jet"
        ? {key:site.key,choice:null,web:{
          url:jetURL,
          free:6,total:8,observedAt:mode==="stale-web" ? changed : time,contentHash:hash,
        }}
        : {key:site.key,choice:mode==="reject" ? null : mode==="bad-index" ? 9 : 0});
    },
  };
  const finishFeeds = () => pool.query(`
    INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
    SELECT k,$2,'{}'::jsonb FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`,
  [tasks.filter(t => t.providerId !== "preferred_sources").map(t => t.receiptKey),new Date(+now+siteStatusLimits.receiptLifetimeMilliseconds)]);
  const processRound = (task:PreferredTask) => publishSiteStatus(pool,task,{
    preferred,german:{read:()=>assert.fail()},swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
  },error=>{throw error;},()=>now);
  const prepareRound = async (names:string[]) => {
    const request = query(names,context()), prior = rounds().length;
    await service.read(request);
    await finishFeeds();
    await service.read(request);
    assert.equal(rounds().length,prior+1);
    return {request,task:rounds().at(-1)!};
  };
  const writer = new ProjectionWriter(pool);
  try {
    await writer.create({id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      activeSources:[providerId],unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,stations);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    const chargingPointCount = locations.reduce((n,l)=>n+l.chargingPoints.length,0);
    await writer.publish(projectionId,{locationCount:stations.length,chargingPointCount,parkCount:parks.length,campusCount:campuses.length,
      quarantineCount:0,conflictCount:0},time);
    const first = query([jet,enbw,unsupported]);
    await makeService(false).read(first);
    await finishFeeds();
    await makeService(false).read(first);
    assert.equal(rounds().length,0);
    const fresh = query([jet,enbw,unsupported],context());
    assert.equal((await service.read(fresh)).candidates[0]?.refreshPending,true);
    assert.equal(rounds().length,0,"the primary feeds have not settled");
    await finishFeeds();
    const waiting = (await service.read(fresh)).candidates[0]!;
    assert.equal(waiting.operators?.find(o => o.operatorName === jet)?.refreshPending,true);
    assert.equal(waiting.availability.knownAvailable,0);
    assert.deepEqual(rounds().map(t => t.sites.length),[2],"An unsupported operator does not leave the API");
    const round = rounds()[0]!;
    // Reject duplicate anchors or keys before claiming any work.
    const [a,b] = round.sites;
    assert.ok(a && b);
    await processRound({...round,sites:[a,{...b,key:a.key}]});
    await processRound({...round,sites:[a,{...b,anchor:a.anchor}]});
    assert.equal(reservationCount(),0);
    let observedPending: boolean | undefined;
    duringResearch = async () => {
      observedPending = (await service.read(fresh)).candidates[0]?.refreshPending;
    };
    await processRound(round);
    duringResearch = undefined;
    await processRound(round);
    assert.equal(observedPending,true,"a claimed round is pending until publication");
    assert.equal(reservationCount(),1);
    assert.equal(requests.length,1);
    assert.deepEqual(requests[0]!.map(site=>site.brand).sort(),["enbw","jet"]);
    // JET only has web evidence. EnBW can be answered by choosing a complete local API inventory.
    assert.deepEqual(requests[0]!.find(site=>site.brand==="jet")!.options,[]);
    const offered = requests[0]!.find(site=>site.brand==="enbw")!.options[0]!;
    assert.deepEqual([offered.free,offered.blocked,offered.unknown,offered.powerKW.length],[0,1,0,1]);
    const input = JSON.stringify(requests[0]);
    for (const id of [projectionId,fresh.context,campuses[0]!.id,...locations.map(l=>l.id),...round.sites.map(s=>s.key)]) {
      assert.ok(!input.includes(id));
    }
    const status = (await service.read(fresh)).candidates[0]!;
    assert.deepEqual([status.availability.knownAvailable,status.availability.knownUnavailable,status.availability.unknown],[6,3,1]);
    const jetRow = status.operators?.find(o => o.operatorName === jet);
    assert.equal(jetRow?.refreshPending,false);
    assert.equal(jetRow?.availability.researchURL,jetURL);
    assert.equal(status.operators?.find(o => o.operatorName === enbw)?.availability.researchURL,undefined);
    assert.equal(status.availability.researchURL,undefined,"a single citation cannot represent a mixed park");
    assert.equal(status.operators?.find(o => o.operatorName === enbw)?.availability.knownUnavailable,1);
    assert.equal(rounds().length,1);
    assert.equal(reports.length,1);
    assert.deepEqual(reports[0],{reserved:true,requested:2,proposed:2,verified:2,disagreements:0,directApi:0,
      completeOptions:1,partialOptions:0});

    // Refill in the same search. Partial redelivery must not reserve or research the first two sites again.
    const extended = query([jet,enbw,ewe,shell,ionity,aral,allego],fresh.context);
    await service.read(extended);
    await finishFeeds();
    // A settled feed can still be partial. Preserve its confirmed free point while waiting for the whole site.
    const shellLocation = locations.find(l => l.operatorName===shell)!;
    const shellTask = tasks.find(t => t.providerId==="german_nearby" && t.anchorLocationId===shellLocation.id);
    assert.ok(shellTask && shellTask.providerId==="german_nearby");
    const localSite = {
      providerId:"ionity_ecomovement",locationId:"321003",contentHash:hash,fetchedAt:time,
      register:shellLocation.chargingPoints.map(p=>({id:p.id,power:p.maximumPowerKW})),
      outlets:["available","unknown"].map(state=>({power:400,state,observedAt:changed})),
    };
    await pool.query("UPDATE nextstop.site_status_receipts SET payload=$2 WHERE receipt_key=$1",
      [shellTask.receiptKey,JSON.stringify({localSite})]);
    const partial = (await service.read(extended)).candidates[0]!.operators!.find(o=>o.operatorName===shell)!;
    assert.deepEqual([partial.availability.knownAvailable,partial.availability.unknown,partial.refreshPending],[1,1,true]);
    const refill = rounds().at(-1)!;
    assert.equal(refill.sites.length,5);
    await processRound({...refill,sites:[...round.sites,...refill.sites]});
    await processRound(refill);
    assert.equal(requests.length,2);
    assert.equal(reservationCount(),2);
    assert.deepEqual(requests[1]!.map(site=>site.brand).sort(),["allego","aral","ewe","ionity","shell"]);
    const combined = (await service.read(extended)).candidates[0]!.availability;
    assert.deepEqual([combined.knownAvailable,combined.knownUnavailable,combined.unknown],[12,3,0]);
    const single = (await service.read(query([jet],fresh.context))).candidates[0]!.availability;
    assert.equal(single.knownAvailable,6);
    assert.equal(single.researchURL,jetURL);

    // A complete CCS breakdown can change the qualifying total for opted-in clients.
    const publishedKey=round.sites.find(s=>locations.some(l=>l.name===jet && s.anchor===l.id))!.key;
    await pool.query(`UPDATE nextstop.site_status_receipts SET payload=jsonb_set(payload,'{status,groups}',$2::jsonb)
      WHERE receipt_key=$1`,[publishedKey,JSON.stringify([{powerKW:50,total:4,free:4},{powerKW:400,total:4,free:2}])]);
    const corrected=(await service.read(query([jet,enbw],fresh.context),true)).candidates[0]!;
    assert.deepEqual([corrected.availability.total,corrected.availability.knownAvailable,corrected.availability.knownUnavailable],[5,2,3]);
    const correctedJet=corrected.operators?.find(o=>o.operatorName===jet)?.availability;
    assert.equal(correctedJet?.verifiedTotal,4);
    assert.deepEqual(correctedJet?.researchURLs,[jetURL]);
    assert.equal((await service.read(query([jet],fresh.context))).candidates[0]?.availability.total,8);
    await pool.query("UPDATE nextstop.site_status_receipts SET payload=payload #- '{status,groups}' WHERE receipt_key=$1",[publishedKey]);

    // A changed registered membership invalidates even a valid previous selection.
    const key = round.sites.find(s => locations.some(l => l.name === jet && s.anchor === l.id))!.key;
    await pool.query("UPDATE nextstop.site_status_receipts SET payload=jsonb_set(payload,'{pointIds,0}',to_jsonb($2::text)) WHERE receipt_key=$1",[key,randomUUID()]);
    assert.equal((await service.read(query([jet],fresh.context))).candidates[0]?.availability.unknown,8);

    // A missing choice, an invented index and a stale API snapshot must never become a free count.
    // The successful example above used an old status-change time with a newly fetched snapshot.
    for (const reject of ["reject","bad-index","duplicate","partial","stale"] as const) {
      mode = reject;
      const {request,task} = await prepareRound([ionity]);
      const before: number = requests.length;
      await processRound(task);
      if (reject!=="stale") assert.equal(requests.length,before+1);
      const rejected = (await service.read(request)).candidates[0]!;
      assert.equal(rejected.refreshPending,false);
      assert.equal(rejected.availability.unknown,1);
      assert.equal(rounds().at(-1),task);
    }

    // An outdated website count must not look fresh simply because the model returned it now.
    mode = "stale-web";
    const web = await prepareRound([jet]);
    await processRound(web.task);
    assert.deepEqual(requests.at(-1)?.[0]?.options,[]);
    const fromWeb = (await service.read(web.request)).candidates[0]!.availability;
    assert.deepEqual([fromWeb.knownAvailable,fromWeb.knownUnavailable,fromWeb.unknown],[0,0,8]);
    assert.equal(fromWeb.researchURL,undefined);

    // The local inventory is conclusive before the reservation step. Also
    // verify the direct receipt is readable by the database-backed API.
    mode="direct";
    const direct=await prepareRound([enbw]);
    const beforeDirect=reservationCount(), beforeDirectCalls=requests.length;
    await processRound(direct.task);
    const reading=(await service.read(direct.request,true)).candidates[0]!;
    assert.equal(reservationCount(),beforeDirect);
    assert.equal(requests.length,beforeDirectCalls);
    assert.deepEqual([reading.availability.knownUnavailable,reading.availability.unknown,reading.refreshPending],[1,0,false]);
    assert.equal(reading.availability.researchURL,undefined);
    assert.deepEqual(reports.at(-1),{reserved:false,requested:0,directApi:1,proposed:0,verified:1,disagreements:0,
      completeOptions:1,partialOptions:0});

    const hosted = makeService("webOnly");
    const start = tasks.length;
    const mixed = query([jet,enbw,unsupported],context());
    const initial = (await hosted.read(mixed,true)).candidates[0]!;
    assert.equal(initial.availability.unknown,10);
    assert.equal(initial.operators?.find(o=>o.operatorName===unsupported)?.refreshPending,false);
    assert.deepEqual(tasks.slice(start).map(t=>t.providerId),["preferred_sources"]);
    const webTask = rounds().at(-1)!;
    assert.equal(webTask.sites.length,2);
    await publishSiteStatus(pool,webTask,{
      preferred:{webOnly:true,reserve:(...args)=>preferred.reserve(...args),research:(...args)=>preferred.research(...args)},
      german:{read:()=>assert.fail()},swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
    },error=>{throw error;},()=>now);
    const after = (await hosted.read(mixed,true)).candidates[0]!;
    assert.deepEqual([after.availability.knownAvailable,after.availability.knownUnavailable,after.availability.unknown],[6,2,2]);
    assert.equal(after.refreshPending,false);
    await hosted.read(query([unsupported],context()),true);
    assert.equal(tasks.length,start+1);
    assert.equal(signals,0,"The availability endpoint must not request a bulk refresh");

    budget = false;
    mode = "approve";
    const limited = await prepareRound([jet,ewe]);
    const priorReservations = reservationCount(), priorRequests = requests.length;
    await processRound(limited.task);
    await processRound(limited.task);
    assert.equal(reservationCount(),priorReservations+1);
    assert.equal(requests.length,priorRequests);
    const final = (await service.read(limited.request)).candidates[0]!;
    assert.equal(final.refreshPending,false);
    assert.deepEqual([final.availability.knownAvailable,final.availability.unknown],[0,9]);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[tasks.flatMap(t => t.providerId === "preferred_sources" ? t.sites.map(s => s.key) : [t.receiptKey])]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
