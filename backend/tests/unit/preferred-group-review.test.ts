import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { publishPreferredSites } from "../../src/jobs/preferred-sites.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedReading } from "../../src/persistence/reviewed-reading.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanNearbySites } from "../../src/providers/mobilithek/nearby-sites.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import { alternatives } from "../../src/providers/preferred-sources/alternatives.js";
import { reviewMotorwayGroup } from "../../src/providers/preferred-sources/review-groups.js";
import type { ResearchSite, SiteProposal } from "../../src/providers/preferred-sources/types.js";

// Public equipment and coordinates from the 2026-11-12 BNetzA register and
// the 2026-12-21 MobiData BW neighbourhoods (EWE Go and EnBW). Synthetic
// local IDs, timestamps and checksums ensure these tests never need a database.
const fetchedAt="2026-12-21T09:35:39.587Z", observedAt="2026-12-20T23:00:29.000Z";
const now=new Date(fetchedAt);
const ccs=(maximumPowerKW:number)=>({sourceValue:registerCCS,maximumPowerKW});
const ref=(sourceRecordId:string)=>({providerId:register.id,sourceRecordId,observedAt,fetchedAt,
  contentHash:"a".repeat(64),qualityTier:"authority" as const});
const old=["1A*1","1A*2","1B*3","1B*4","1C*5","1C*6"];
const kamen:PowerRegisterOutlet[]=old.map((suffix,i)=>{
  const native="DE*2GO*EMCD1347*"+suffix,key=native.replaceAll("*","");
  const location=["1164351","1164353","1164356"][Math.floor(i/2)]!;
  return {operator:"EWE Go GmbH",name:"EWE Go GmbH",postal:"59174",city:"Kamen",street:"Kamen Karree",number:"7",
    latitude:51.569104,longitude:7.672544,location,id:"k"+i,key,native,providerKey:key,power:400,
    decision:"exact",connectors:[ccs(400)],sourceReference:ref(location),locationReference:ref(location),directional:false};
});
const ewe:GermanSiteInventory={
  providerId:"ewe_go",locationId:"393200",nativeSiteId:"db13ac37-9d2a-498a-9c6d-952b674ce5fc",operatorName:"DE*EWE",
  postalCode:"59174",city:"Kamen",address:"Kamen Karree 7",latitude:51.56911,longitude:7.67254,
  sourceUrl:relayBase+"/ocpi/3.0/locations/393200",observedAt,fetchedAt,contentHash:"b".repeat(64),
  points:["0101","0102","0201","0202","0301","0302"].map((suffix,i)=>({
    evseKey:"DEEWEE012960S"+suffix,powerKW:i<2 ? 350 : 400,connector:registerCCS})),
};
const area="Autobahnraststätte Goldene Bremm ";
function installation(location:string,street:string,latitude:number,longitude:number,ratings:number[]) {
  return ratings.map((power,i):PowerRegisterOutlet=>({
    operator:"EnBW mobility+ AG und Co.KG",name:"EnBW mobility+ AG und Co.KG",street,number:"0",
    city:"Saarbrücken",postal:"66117",latitude,longitude,id:location+"-"+i,location,power,
    connectors:power===43 ? [{sourceValue:"AC Typ 2 Fahrzeugkupplung",maximumPowerKW:43}] :
      power===50 || i===1 ? [ccs(power),{sourceValue:"DC CHAdeMO",maximumPowerKW:power}] : [ccs(power)],
    decision:"unresolved",native:null,key:null,providerKey:null,directional:false,sourceReference:ref(location),
    locationReference:{...ref(location),...(street!== "Autobahn" && {motorwayServiceArea:true as const})},
  }));
}
const saar=[
  ...installation("1025812","Autobahn",49.209445,6.966223,[300,300]),
  ...installation("1025136",area+"Nord",49.209508,6.966453,[50,43]),
  ...installation("1025137",area+"Süd",49.207538,6.967183,[50,43]),
];
function motorway(north:boolean):GermanSiteInventory {
  const locationId=north ? "310949" : "310959";
  const prefix="DEEBWE"+(north ? "905052" : "905053");
  return {providerId:"enbw",locationId,nativeSiteId:north ? "800000518" : "800000081",operatorName:"ENBW",
    postalCode:"66117",city:"Saarbrücken",address:north ? area+"Nord" : "BAB6, "+area+"Süd",
    latitude:north ? 49.209446 : 49.20764,longitude:north ? 6.966223 : 6.967181,
    sourceUrl:relayBase+"/ocpi/3.0/locations/"+locationId,observedAt,fetchedAt,contentHash:"c".repeat(64),
    points:[{evseKey:prefix+"1",connector:"AC Typ 2 Steckdose",powerKW:43},
      {evseKey:prefix+"2",connector:"DC CHAdeMO",powerKW:50},{evseKey:prefix+"3",connector:registerCCS,powerKW:50},
      ...north ? [{evseKey:"DEEBWE9053441",connector:registerCCS,powerKW:300},
        {evseKey:"DEEBWE9053442",connector:registerCCS,powerKW:300},
        {evseKey:"DEEBWE9053443",connector:"DC CHAdeMO",powerKW:50}] : []]};
}
const north=motorway(true),south=motorway(false);

function page(siteInventories:GermanSiteInventory[]):GermanNearbySites {
  return {fetchedAt,siteInventories,geographicClaims:[],sourceRevisions:{
    ewe_go:observedAt,enbw:observedAt,tesla_de:observedAt,ionity_ecomovement:observedAt,chargecloud:observedAt},
  observations:(providerId,id)=>{
    const site=siteInventories.find(s=>s.locationId===id)!;
    return Promise.resolve(site.points.map(({evseKey},i):NormalizedAvailabilityObservation=>({
      providerEVSEKey:evseKey,nativeIdentity:evseKey,observedAt,
      state:providerId==="ewe_go" && (i===0 || i===5) ? "occupied" : "available",
      sourceReference:{...ref(evseKey),providerId,qualityTier:"operator",sourceUrl:site.sourceUrl},
    })));
  }};
}
interface Receipt {qualityTier?:string;status?:{reviewGroup?:string;reviewFloor?:number};pointIds?:string[]}
async function run(rows:PowerRegisterOutlet[],sites:GermanSiteInventory[],accept=true,clean=true,proposal?:SiteProposal,unique=true) {
  const model:ResearchSite[]=[];
  let payload="";
  const pool={query:(sql:string,args:unknown[])=>{
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({rowCount:1,rows:[{key:"one"}]});
    if (sql.includes("verified_site_bindings")) return Promise.resolve({rowCount:clean ? 1 : 0});
    if (sql.includes("register_quarantine_key_conflict")) return Promise.resolve({rowCount:unique ? 1 : 0});
    if (sql.includes("normalized_charging_locations")) return Promise.resolve({rows});
    if (sql.includes("SET payload")) payload=String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  await publishPreferredSites(pool,{providerId:"preferred_sources",projectionId:"test",receiptKey:"round",
    deadline:+now+15000,sites:[{anchor:rows[0]!.location,key:"one"}]},{
      reserve:()=>Promise.resolve(true),alternatives:(outlets,brand)=>alternatives(outlets,brand,page(sites)),
      research:items=>{model.push(...items);return Promise.resolve(accept ? items.map(s=>proposal ?? {key:s.key,choice:0}) : []);},
    },now,()=>now,e=>{throw e;});
  const reply=(JSON.parse(payload) as {one:Receipt}).one;
  const ids=reply.pointIds ?? [];
  const row:AvailabilityRow={
    researchStates:rows.map(r=>({evseId:r.key,state:"unknown"})),
    id:"candidate",operatorName:rows[0]!.operator,total:ids.length,researchPoints:ids,knownAvailable:0,knownUnavailable:0,
    observedAt:null,staleReportAt:null,voltage800:0,reported800:0,swissObservedAt:null,swissEVSEKey:null,
    refreshSiteIds:[],powerGroupSiteIds:[],siteRefreshPending:false,siteRetryAt:null,missingStatusSiteIds:[],
    refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],unresolvedSiteIds:[],unresolvedSitePending:false,
  };
  return {model,reply,read:(minimum:number,changed:Receipt=reply,date=now)=>
    reviewedReading(row,{...changed},date,minimum,true)};
}

void test("Kamen requires explicit review and a complete selection despite changed issuer and ratings",async()=>{
  const {model,reply,read}=await run(kamen,[ewe]);
  assert.equal(model[0]?.options[0]?.reviewGroup,"renumbered");
  assert.equal(reply.qualityTier,"reviewed_api");
  assert.equal(read(300)?.knownAvailable,4);
  assert.equal(read(350)?.knownUnavailable,2);
  assert.equal(read(400),undefined);
  assert.equal(read(300,{...reply,qualityTier:"direct_api"}),undefined);
  assert.equal(read(300,reply,new Date(+now+61_000)),undefined);
  assert.deepEqual((await run(kamen,[ewe],false)).reply,{});
  assert.deepEqual((await run(kamen,[ewe],true,false)).reply,{});
});
void test("Goldene Bremm selects only the two northern site CCS points after review",async()=>{
  const {model,reply,read}=await run(saar,[north,south]);
  assert.equal(model[0]?.options[0]?.reviewGroup,"motorway");
  assert.equal(model[0]?.options[0]?.address,area+"Nord");
  assert.equal(reply.qualityTier,"reviewed_api");
  assert.deepEqual(reply.pointIds,saar.slice(0,2).map(p=>p.id));
  assert.equal(read(300)?.knownAvailable,2);
  assert.equal(read(50),undefined);
  assert.equal(read(300,{...reply,qualityTier:"direct_api"}),undefined);
  assert.deepEqual((await run(saar,[north,south],false)).reply,{});
});
void test("direction, neighbours and complete high-power equipment are mandatory",async()=>{
  const upper=reviewMotorwayGroup(saar,saar[0]!)!;
  assert.ok(upper);
  for(const other of [[north],[south],[north,{...south,address:area+"Nord"}],
    [north,south,{...north,locationId:"11"}],[{...north,points:north.points.slice(1,4)},south],
    [{...north,latitude:south.latitude},south]]) {
    assert.deepEqual(await alternatives(upper,"enbw",page(other)),[]);
  }
  assert.equal(reviewMotorwayGroup(saar.slice(0,4),saar[0]!),undefined);
  assert.equal(reviewMotorwayGroup(saar,saar[2]!),undefined);
});
void test("complete CCS replacement is general, any surviving old key vetoes it",async()=>{
  const rows=kamen.map((r,i)=>{
    const key="DEIOYE77880"+i;
    return {...r,operator:"IONITY GmbH",key,native:key,providerKey:key};
  });
  const site:GermanSiteInventory={...ewe,providerId:"ionity_ecomovement",operatorName:"IONITY",
    points:ewe.points.map((p,i)=>({...p,powerKW:400,evseKey:"DEIOYE99110"+i}))};
  const {reply,model,read}=await run(rows,[site]);
  assert.equal(model[0]?.options[0]?.reviewGroup,"reissued");
  assert.equal(reply.qualityTier,"reviewed_api");
  assert.equal(read(400)?.knownAvailable,6);
  const mixed=await run(rows,[{...site,points:site.points.map((p,i)=>({...p,powerKW:i===0 ? 350 : 400}))}]);
  assert.equal(mixed.read(350)?.knownAvailable,6);
  assert.equal(mixed.read(400),undefined);
  const split=await run(rows.map((r,i)=>i===0 ? {...r,power:350,connectors:[ccs(350)]} : r),[site]);
  assert.equal(split.read(350)?.knownAvailable,6);
  assert.equal(split.read(400),undefined);
  assert.deepEqual((await run(rows,[site],false)).reply,{});
  const reused={...site,points:site.points.map((p,i)=>i===0 ? {...p,evseKey:rows[0]!.key} : p)};
  assert.deepEqual(await alternatives(rows,"ionity",page([reused])),[]);
  assert.deepEqual(await alternatives(rows,"ionity",page([{...site,address:"Kamen Karree 8"}])),[]);
  const nearby=page([site]);
  assert.deepEqual(await alternatives(rows,"ionity",{...nearby,geographicClaims:[{providerId:"enbw",
    operatorNames:["Other"],locationId:"12",latitude:51.6,longitude:7.72,
    exactIdentity:{exactEVSEKeys:[rows[2]!.key],exactObservedAt:observedAt,exactSourceHash:"f".repeat(64)}}]}),[]);
});
void test("renumbering never accepts duplicate, absent, malformed or conflicting evidence",async()=>{
  const nearby=page([ewe]);
  assert.deepEqual(await alternatives(kamen,"ewe",{...nearby,observations:()=>Promise.resolve([])}),[]);
  const changed=kamen.map((r,i)=>i===0 ? {...r,key:"DE2GOE999999",native:"DE2GOE999999",providerKey:"DE2GOE999999"} : r);
  assert.deepEqual(await alternatives(changed,"ewe",nearby),[]);
  assert.deepEqual(await alternatives(kamen,"ewe",page([{...ewe,points:ewe.points.slice(1)}])),[]);
  assert.deepEqual(await alternatives(kamen,"ewe",page([ewe,{...ewe,locationId:"99"}])),[]);
  const observations=await nearby.observations("ewe_go","393200");
  assert.deepEqual(await alternatives(kamen,"ewe",{...nearby,observations:()=>Promise.resolve(observations.map((o,i)=>
    i===0 ? {...o,state:"unknown" as const} : o))}),[]);
});

void test("a retained old key permits only verified updates for unambiguous original public IDs",async()=>{
  const url="https://www.ewe-go.de/standorte/kamen",contentHash="d".repeat(64);
  const update={evseId:kamen[0]!.key!,state:"available" as const,powerKW:400,url,observedAt:fetchedAt,contentHash};
  const proposal={key:"s0",choice:null,updates:[update]};
  const {model,read,reply}=await run(kamen,[ewe],true,false,proposal);
  assert.deepEqual(model[0]?.options,[]);
  assert.deepEqual(model[0]?.evidence,[]);
  assert.equal(model[0]?.register?.length,6);
  assert.equal(reply.qualityTier,"web");
  assert.equal(read(300)?.knownAvailable,1);
  assert.equal(read(300)?.researchURL,url);
  assert.deepEqual((await run(kamen,[ewe],true,false,proposal,false)).model,[]);
  assert.deepEqual((await run(kamen,[ewe],true,false,{...proposal,
    updates:[{...update,evseId:ewe.points[0]!.evseKey}]})).reply,{});
  assert.deepEqual((await run(kamen,[ewe],true,false,{key:"s0",choice:null,
    web:{total:6,free:6,url,observedAt:fetchedAt,contentHash}})).reply,{});
});

void test("a failed SQL lookup leaves other station reviews intact and reports no raw error",async()=>{
  const errors:string[]=[];
  let payload="";
  const sites=[{anchor:"broken",key:"failed"},{anchor:kamen[0]!.location,key:"healthy"}];
  const pool={query:(sql:string,args:unknown[])=>{
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({rowCount:2,rows:sites});
    if (sql.includes("normalized_charging_locations")) return args[1]==="broken"
      ? Promise.reject(new Error("private database detail")) : Promise.resolve({rows:kamen});
    if (sql.includes("register_quarantine_key_conflict")) return Promise.resolve({rowCount:1});
    if (sql.includes("SET payload")) payload=String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  await publishPreferredSites(pool,{providerId:"preferred_sources",projectionId:"test",receiptKey:"round",
    deadline:+now+15000,sites},{
      reserve:()=>Promise.resolve(true),alternatives:(outlets,brand)=>alternatives(outlets,brand,page([ewe])),
      research:()=>Promise.resolve([{key:"s0",choice:0}]),
    },now,()=>now,e=>errors.push(String(e)));
  const replies=JSON.parse(payload) as {failed:Receipt;healthy:Receipt};
  assert.deepEqual(replies.failed,{});
  assert.equal(replies.healthy.qualityTier,"reviewed_api");
  assert.deepEqual(errors,["Error: Station candidate lookup failed."]);
});
