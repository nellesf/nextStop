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
import type { ResearchSite, SiteProposal } from "../../src/providers/preferred-sources/types.js";

// Public equipment and reported states from the 21 December 2026 bounded
// MobiData pages, using synthetic private identifiers and a fixed clock.
const fetchedAt="2026-12-21T10:03:39.410Z", observedAt="2026-12-20T23:00:29.000Z";
const now=new Date(fetchedAt);
const plug=(maximumPowerKW:number, sourceValue=registerCCS)=>({sourceValue,maximumPowerKW});
const point=(evseKey:string,powerKW:number)=>({evseKey,powerKW,connector:powerKW===22 ? "AC Typ 2 Steckdose" : registerCCS});
const link=(id:string)=>relayBase+"/ocpi/3.0/locations/"+id;
const ref=(sourceRecordId:string)=>({providerId:register.id,sourceRecordId,observedAt,fetchedAt,
  contentHash:"f".repeat(64),qualityTier:"authority" as const});
const ewe="EWE Go GmbH",enbw="EnBW mobility+ AG und Co.KG";
function registerRow(n:number,operator:string,number:string,power:number,location:string):PowerRegisterOutlet {
  const isEwe=operator===ewe;
  const place=isEwe ? {street:"Bavenstedter Str.",city:"Hildesheim",postal:"31135",
    latitude:number==="48" ? 52.164765 : 52.164416,longitude:number==="48" ? 9.966134 : 9.968371} :
    {street:"Justus-von-Liebig-Str.",city:"Wittlich",postal:"54516",latitude:49.9808,longitude:6.9096};
  return {operator,name:operator,...place,number,id:"id"+n,location,power,decision:"unresolved",
    connectors:isEwe ? [plug(power)] : [plug(power),plug(power),...(n===1 ? [plug(22,"AC Typ 2 Steckdose")] : [])],
    key:null,native:null,providerKey:null,sourceReference:ref(location),locationReference:ref(location),directional:false};
}
const hil=["48","63","63","63","48","63"].map((n,i)=>registerRow(i,ewe,n,n==="48" ? 300 : 200,
  n==="48" ? "1021937" : i%2 ? "1148658" : "1134734"));
const witt=[150,150,150,300].map((kw,i)=>registerRow(i,enbw,"0",kw,String(1126153+i)));
const left:GermanSiteInventory={providerId:"ewe_go",operatorName:"DE*EWE",address:"Bavenstedter Straße 48",
  postalCode:"31135",city:"Hildesheim",latitude:52.16479,longitude:9.96608,
  nativeSiteId:"left",locationId:"393568",sourceUrl:link("393568"),observedAt,fetchedAt,contentHash:"a".repeat(64),
  points:[point("DEEWEE012395S0101",300),point("DEEWEE012395S0102",300)]};
const right:GermanSiteInventory={...left,address:"Bavenstedter Straße 63",latitude:52.16442,longitude:9.96837,
  nativeSiteId:"right",locationId:"393777",sourceUrl:link("393777"),contentHash:"b".repeat(64),
  points:[point("DEEWEE007163S0101",200),point("DEEWEE007163S0102",200)]};
const station:GermanSiteInventory={...left,providerId:"enbw",operatorName:"ENBW",postalCode:"54516",
  address:"Justus-von-Liebig-Straße 4",city:"Wittlich",latitude:49.98189,longitude:6.9087186,
  nativeSiteId:"800017714",locationId:"311059",sourceUrl:link("311059"),
  points:[9098221,9098222,9098223,9098251,9098252,9098261,9098262,9099981,9099982]
    .map((key,i)=>point("DEEBWE"+key,i===2 ? 22 : i>6 ? 300 : 150))};

function page(siteInventories:GermanSiteInventory[]):GermanNearbySites {
  return {siteInventories,fetchedAt,geographicClaims:[],sourceRevisions:{
    ewe_go:observedAt,enbw:observedAt,tesla_de:observedAt,ionity_ecomovement:observedAt,chargecloud:observedAt},
    observations(providerId,id,hash) {
      const site=siteInventories.find(s=>s.locationId===id)!;
      assert.equal(hash,site.contentHash);
      return Promise.resolve(site.points.map(({evseKey}):NormalizedAvailabilityObservation=>({
        providerEVSEKey:evseKey,nativeIdentity:evseKey,observedAt,
        state:["DEEWEE012395S0102","DEEBWE9098251"].includes(evseKey) ? "occupied" : "available",
        sourceReference:{...ref(evseKey),providerId,qualityTier:"operator",sourceUrl:site.sourceUrl},
      })));
    }};
}

type Receipt=Record<string,unknown> & {status?:{inventories:Array<Record<string,unknown>>}};
async function run(rows:PowerRegisterOutlet[],sites:GermanSiteInventory[],
  decide:(sites:readonly ResearchSite[])=>SiteProposal[]=items=>items.map(s=>({key:s.key,choice:0}))) {
  const model:ResearchSite[]=[];
  let payload="",lookups=0,calls=0;
  const pool={query:(sql:string,args:unknown[])=>{
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({rowCount:1,rows:[{key:"one"}]});
    if (sql.includes("normalized_charging_locations")) return Promise.resolve({rows});
    if (sql.includes("SET payload")) payload=String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  await publishPreferredSites(pool,{providerId:"preferred_sources",projectionId:"test",receiptKey:"round",
    deadline:+now+15000,sites:[{anchor:rows[1]!.location,key:"one"}]},{
      reserve:()=>Promise.resolve(true),
      alternatives:(outlets,brand)=>{lookups++;return alternatives(outlets,brand,page(sites));},
      research:items=>{calls++;model.push(...items);return Promise.resolve(decide(items));},
    },now,()=>now,e=>{throw e;});
  const reply=(JSON.parse(payload) as {one:Receipt}).one;
  function read(minimum:number,override:Partial<AvailabilityRow>={},proof=reply,v2=true) {
    const ids=rows.filter(r=>r.power>=minimum).map(r=>r.id);
    const row:AvailabilityRow={
      id:"candidate",operatorName:rows[0]!.operator,total:ids.length,researchPoints:ids,
      knownAvailable:0,knownUnavailable:0,observedAt:null,staleReportAt:null,voltage800:0,reported800:0,
      swissObservedAt:null,swissEVSEKey:null,refreshSiteIds:[],powerGroupSiteIds:[],siteRefreshPending:false,
      siteRetryAt:null,missingStatusSiteIds:[],refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],
      unresolvedSiteIds:[],unresolvedSitePending:false,...override,
    };
    return reviewedReading(row,proof,now,minimum,v2);
  }
  return {reply,read,model,lookups,calls};
}

void test("Hildesheim separates numbered sites in one page and one review before reconciling the signed set",async()=>{
  const {reply,read,model,lookups,calls}=await run(hil,[right,left]);
  assert.deepEqual([lookups,calls],[1,1]);
  assert.deepEqual(model.map(s=>[s.houseNumber,s.powerKW.length,s.options[0]?.outlets?.length,
    s.options[0]?.reviewGroup]),[["48",2,2,"capacity"],["63",4,2,"capacity"]]);
  assert.equal(new Set(model.map(s=>s.key)).size,2);
  assert.doesNotMatch(JSON.stringify(model),/registerIndices|id0|latitude|longitude/u);
  assert.equal(reply.qualityTier,"reviewed_api");
  const count=read(200,{knownAvailable:1,knownUnavailable:1})!;
  assert.deepEqual([count.total,count.verifiedTotal,count.knownAvailable,count.knownUnavailable],[4,4,3,1]);
  assert.deepEqual(count.researchURLs,[left.sourceUrl,right.sourceUrl]);
  assert.equal(count.researchURL,left.sourceUrl);
  const upper=read(250)!;
  assert.deepEqual([upper.total,upper.knownAvailable,upper.knownUnavailable,upper.verifiedTotal],[2,1,1,undefined]);
  assert.deepEqual(upper.researchURLs,[left.sourceUrl]);
  assert.equal(read(200,{researchPoints:hil.map(r=>r.id).reverse()}),undefined);
  assert.equal(read(200,{knownUnavailable:2}),undefined);
  assert.equal(read(200,{},reply,false),undefined);
  assert.equal(read(200,{},{...reply,qualityTier:"direct_api"}),undefined);
  assert.deepEqual((await run(hil,[left,right],s=>[{key:s[0]!.key,choice:0}])).reply,{});
  assert.deepEqual((await run(hil,[left,right],s=>s.map(t=>({key:t.key,choice:1})))).reply,{});
  for (const patch of [{registerIndices:[0,1]},{sourceUrl:"https://other.de/x"},{outlets:[]},
    {providerId:"enbw"},{locationId:"393777",sourceUrl:right.sourceUrl}]) {
    const changed=structuredClone(reply);
    Object.assign(changed.status!.inventories[0]!,patch);
    assert.equal(read(200,{},changed),undefined);
  }
});

void test("Wittlich needs separate observed CCS IDs for every matching cable and never counts AC",async()=>{
  const {model,read,reply}=await run(witt,[station]);
  assert.equal(model[0]?.options[0]?.outlets?.length,8);
  assert.equal(model[0]?.options[0]?.reviewGroup,"capacity");
  const all=read(150)!;
  assert.deepEqual([all.total,all.knownAvailable,all.knownUnavailable,all.verifiedTotal],[8,7,1,8]);
  const upper=read(300)!;
  assert.deepEqual([upper.total,upper.knownAvailable,upper.knownUnavailable,upper.verifiedTotal],[2,2,0,2]);
  assert.equal(upper.researchURL,station.sourceUrl);
  assert.equal(read(300,{},reply,false),undefined);
  assert.deepEqual((await run(witt,[station],()=>[])).reply,{});
  for(const change of [{address:"Nebenstraße 4"},{postalCode:"54515"},{latitude:49.99},
    {points:station.points.filter(p=>p.powerKW!==22)},{points:station.points.slice(1)},
    {points:[station.points[1]!,...station.points.slice(1)]}]) {
    assert.deepEqual(await alternatives(witt,"enbw",page([{...station,...change}])),[]);
  }
});

void test("corrections fail closed on competitor, power, direction, freshness or identity conflicts",async()=>{
  for (const sites of [[left],[right],[left,right,{...left,locationId:"999"}],[left,{...right,address:left.address}],
    [left,{...right,latitude:left.latitude,longitude:left.longitude}],
    [left,{...right,points:[point("DEEWEE007163S0101",250)]}],
    [left,{...right,points:[point("DEEWEE012395S0101",200)]}]]) {
    assert.deepEqual(await alternatives(hil,"ewe",page(sites)),[]);
  }
  const both=page([left,right]);
  assert.deepEqual(await alternatives(hil.map(r=>({...r,directional:true})),"ewe",both),[]);
  assert.deepEqual(await alternatives(hil.map((r,i)=>i===0 ? {...r,key:"DEEWEE999999",decision:"exact",
    native:"DEEWEE999999",providerKey:"DEEWEE999999"} : r),"ewe",both),[]);
  for (const update of [{state:"unknown" as const},{observedAt:"2026-12-22T00:00:00.000Z"}]) {
    assert.deepEqual(await alternatives(hil,"ewe",{...both,observations:async(...args)=>
      (await both.observations(...args)).map((r,i)=>i===0 ? {...r,...update} : r)}),[]);
  }
});
