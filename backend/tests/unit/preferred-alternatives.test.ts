import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanNearbySites } from "../../src/providers/mobilithek/nearby-sites.js";
import { LiveObservations } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import { alternatives, identityEvidence, registerEVSEs } from "../../src/providers/preferred-sources/alternatives.js";

const fetchedAt = "2026-12-20T14:00:00.000Z";
const observedAt = "2026-12-20T07:00:00.000Z";
const reference = { providerId:register.id, sourceRecordId:"12345", qualityTier:"authority" as const,
  observedAt, fetchedAt, contentHash:"f".repeat(64) };
const plug = (maximumPowerKW: number, sourceValue = registerCCS) => ({ maximumPowerKW, sourceValue });
const pin = { latitude:49.987398, longitude:6.908393 };
function row(id: string, key?: string): PowerRegisterOutlet {
  return { id, ...pin, location:"location-" + id, operator:"Allego GmbH", name:"Allego", directional:false,
    street:"Rudolf-Diesel-Str.", number:"15", postal:"54516", city:"Wittlich", power:300, connectors:[plug(300)],
    key:key ?? null, providerKey:key ?? null, native:key ?? null, decision:key ? "exact" : "unresolved",
    locationReference:reference, sourceReference:reference };
}
const point = (evseKey:string, powerKW:number, connector = registerCCS) => ({ evseKey,powerKW,connector });
const allego: GermanSiteInventory = {
  ...pin, address:"Rudolf-Diesel-Straße 13", postalCode:"54516", city:"Wittlich", operatorName:"Allego",
  providerId:"ionity_ecomovement", nativeSiteId:"Allego-DELOC01", locationId:"342082",
  sourceUrl:relayBase + "/ocpi/3.0/locations/342082", contentHash:"1".repeat(64), fetchedAt, observedAt,
  points:[point("DEALLEGO0040961",150), point("DEALLEGO0040962",150), point("DEALLEGO0040971",150)],
};
const keyed = [1,2].map(n => ({...row(String(n),"DEALLEGO004096"+n), native:"DEALLEGO004096_"+n}));

function readings(site: GermanSiteInventory) {
  const live = new LiveObservations(site.providerId,site.sourceUrl,fetchedAt);
  const states = ["available","occupied","unknown","out_of_service","reserved"] as const;
  for (const [i,p] of site.points.entries()) {
    live.add(p.evseKey,states[i%states.length]!,observedAt,p,fetchedAt,false,String(i));
  }
  return live.result("snapshot",fetchedAt).observations;
}

function page(site: GermanSiteInventory, status?: readonly NormalizedAvailabilityObservation[]): GermanNearbySites {
  return { siteInventories:[site], geographicClaims:[], fetchedAt,
    sourceRevisions:{chargecloud:observedAt,tesla_de:observedAt,enbw:observedAt,ewe_go:observedAt,ionity_ecomovement:observedAt},
    observations(provider,id,hash) {
      assert.deepEqual([provider,id,hash],[site.providerId,site.locationId,site.contentHash]);
      return Promise.resolve(status ?? readings(site));
    } };
}

void test("Allego Wittlich: compact relay IDs corroborate exactly the keyed subset, keeping actual kW", async () => {
  const [option] = await alternatives(keyed,"allego",page(allego));
  assert.deepEqual(option?.outlets,[
    {evseId:"DEALLEGO0040961",state:"available",powerKW:150,observedAt},
    {evseId:"DEALLEGO0040962",state:"unavailable",powerKW:150,observedAt},
  ]);
  assert.deepEqual(registerEVSEs(keyed),[
    { evseId:"DEALLEGO0040961",powerKW:300 }, { evseId:"DEALLEGO0040962",powerKW:300 },
  ]);
  assert.equal(option?.meters,0);
  assert.equal(option?.sourceUrl,allego.sourceUrl);
  assert.equal(option?.contentHash,allego.contentHash);
  assert.equal(option?.fetchedAt,fetchedAt);
  assert.ok(!JSON.stringify(option).includes("DEALLEGO004096_"));
  const shifted = {...allego,latitude:pin.latitude+0.0015};
  assert.equal((await alternatives(keyed,"allego",page(shifted))).length,1);
  assert.deepEqual(await alternatives(keyed,"allego",page({...shifted,latitude:pin.latitude+0.0019})),[]);
});

void test("retain every distinct official key, even within anonymous inventory", async () => {
  const rows = [...keyed,row("3")];
  assert.equal((await alternatives(rows,"allego",page(allego)))[0]?.outlets[2]?.state,"unknown");
  for (const patch of [{native:"DEALLEGO004096_2"},{native:"DEALLEGO004096-1"},{providerKey:null},
    {decision:"unresolved"},{key:null},{...keyed[1],id:"1"},row("1","DEALLEGO0040981")]) {
    assert.deepEqual(await alternatives([{...keyed[0]!,...patch},...rows.slice(1)],"allego",page(allego)),[]);
  }
  assert.deepEqual(await alternatives(rows.slice(1),"allego",page(allego)),[]);
  assert.deepEqual(await alternatives(rows,"allego",page({...allego,latitude:pin.latitude+0.0001})),[]);
});

void test("Aral Schuby: eight CCS outlets despite four separate slower CHAdeMO cables", async () => {
  const site: GermanSiteInventory = {...allego, nativeSiteId:"Aral pulse-1",operatorName:"BP Europa SE",
    address:"Westring 19",city:"Schuby",postalCode:"24850",latitude:54.518967,longitude:9.464545,
    points:Array.from({length:12},(_,i)=>point("DEBPEE0FN94"+i,i<8 ? 300 : 100,i<8 ? registerCCS : "DC CHAdeMO"))};
  const rows = Array.from({length:8},(_,i)=>({...row(String(i)),operator:"BP Europa SE",city:site.city,postal:site.postalCode,
    street:"Westring",number:"19",latitude:site.latitude,longitude:site.longitude,
    connectors:i<2 ? [plug(300),plug(300,"DC CHAdeMO")] : [plug(300)]}));
  const cables=new Set(site.points.filter(p=>p.connector==="DC CHAdeMO").map(p=>p.evseKey));
  const clear=readings(site).map(o=>cables.has(o.providerEVSEKey) && o.state!=="out_of_service"
    ? {...o,state:"available" as const} : o);
  const [option] = await alternatives(rows,"aral",page(site,clear));
  assert.deepEqual(option?.outlets.map(o=>o.state),
    ["available","unavailable","unknown","unavailable","unavailable","available","unavailable","unknown"]);
  const replaced = (p:GermanSiteInventory["points"][number]) => ({...site,points:[...site.points.slice(0,-1),p]});
  for (const bad of [replaced(point("DEBPEE12345",300,"DC CHAdeMO")),replaced(point("DEBPEE200",100)),
    replaced(site.points[0]!),{...site,nativeSiteId:"Different-1"},{...site,operatorName:"Aral pulse"}]) {
    assert.deepEqual(await alternatives(rows,"aral",page(bad)),[]);
  }
});

void test("Aral Hildesheim: review cannot restore anonymous CCS vacancies withheld for an uncertain cable", async () => {
  const site: GermanSiteInventory = {...allego,nativeSiteId:"Aral pulse-840bf1d9",operatorName:"BP Europa SE",
    city:"Hildesheim",postalCode:"31137",address:"Mastbergstraße 3",latitude:52.170471,longitude:9.93408,
    points:Array.from({length:10},(_,i)=>point("DEBPEE3EF0290"+i,i<8 ? 150 : 100,i<8 ? registerCCS : "DC CHAdeMO"))};
  const rows=Array.from({length:8},(_,i)=>({...row(String(i)),operator:"BP Europa SE",name:"Aral Pulse",
    street:"Mastbergstr.",number:"3",city:site.city,postal:site.postalCode,latitude:site.latitude,longitude:site.longitude}));
  const clear=readings(site).map((o,i)=>({...o,state:i===1 ? "occupied" as const : "available" as const}));
  const [clean]=await alternatives(rows,"aral",page(site,clear));
  assert.equal(clean?.outlets.filter(o=>o.state==="available").length,7);
  const last=clear.at(-1)!;
  const rest=clear.slice(0,-1);
  for (const reports of [rest,[...rest,{...last,sourceReference:{...last.sourceReference,removed:true as const}}],
    ...(["occupied","reserved","unknown"] as const).map(state=>[...rest,{...last,state}])]) {
    const nearby=page(site,reports);
    const [option]=await alternatives(rows,"aral",nearby);
    const [evidence]=await identityEvidence(rows,"aral",nearby);
    for (const result of [option,evidence]) {
      assert.deepEqual(result?.outlets.map(o=>o.state),rows.map((_,i)=>i===1 ? "unavailable" : "unknown"));
      assert.deepEqual(result?.outlets[0],{evseId:site.points[0]!.evseKey,powerKW:150,state:"unknown"});
    }
  }
});

void test("Giesen: a named district beyond 50 m requires the entire matching CCS inventory for review",async()=>{
  const powers=[200,200,100,100,400,400,200,200];
  const site:GermanSiteInventory={...allego,providerId:"enbw",operatorName:"ENBW",postalCode:"31180",
    city:"Giesen-Hasede",address:"Vor dem Kampe 1",latitude:52.20289,longitude:9.9159,
    points:powers.map((kw,i)=>point("DEEBWE91506"+i,kw))};
  const rows=powers.map((power,i)=>({...row(String(i)),operator:"EnBW mobility+ AG und Co.KG",
    city:"Giesen",postal:site.postalCode,street:"Vor dem Kampe",number:"1",latitude:52.2031,longitude:9.9152,
    power,connectors:[plug(power)]})).reverse();
  const live=readings(site).map((o,i)=>({...o,state:i===4 ? "out_of_service" as const : "available" as const}));
  const [option]=await alternatives(rows,"enbw",page(site,live));
  assert.ok(option && option.meters>50 && option.meters<55);
  assert.equal(option.city,site.city);
  const selected=option.outlets.filter(o=>o.powerKW>=150);
  assert.deepEqual([option.outlets.length,selected.length,selected.filter(o=>o.state==="available").length],[8,6,5]);
  const reverse=rows.map(r=>({...r,city:site.city}));
  assert.equal((await alternatives(reverse,"enbw",page({...site,city:"Giesen"}))).length,1);
  for (const bad of [{postalCode:"31181"},{address:"Vor dem Kampe 2"},{address:"Andere Straße 1"},
    {city:"Giesen-West"},{city:"Giesener-Hasede"},{city:"Hasede"},{latitude:52.2061},
    {points:site.points.filter(p=>p.powerKW>=150)},
    {points:site.points.map(p=>p.powerKW===100 ? {...p,powerKW:110} : p)}]) {
    assert.deepEqual(await alternatives(rows,"enbw",page({...site,...bad})),[]);
  }
  const rival={...site,locationId:"2",points:[point("DEEBWE9150991",200)]};
  assert.deepEqual(await alternatives(rows,"enbw",{...page(site),siteInventories:[site,rival]}),[]);
  assert.deepEqual(await alternatives(rows.map(r=>({...r,directional:true})),"enbw",page(site)),[]);
});

void test("EnBW Alsfeld: nearby spelling variants preserve the source ratings, without assigning anonymous keys", async () => {
  const site: GermanSiteInventory = {...allego,providerId:"enbw",operatorName:"ENBW",postalCode:"36304",city:"Alsfeld",
    address:"Dirsröder Feld 2",latitude:50.737984,longitude:9.246393,points:[1,2,3,4].map(n=>point("DEEBWE908898"+n,300))};
  const rows = [150,150,300,300].map((power,i)=>({...row(String(i)),operator:"EnBW mobility+ AG und Co.KG",
    street:"Disröder Feld",number:"2",city:site.city,postal:site.postalCode,latitude:50.738251,longitude:9.246279,
    power,connectors:[plug(power)]}));
  const [option] = await alternatives(rows,"enbw",page(site));
  assert.deepEqual(option?.outlets.map(o=>o.powerKW),[300,300,300,300]);
  assert.equal(option?.meters,31);
  for (const bad of [{...site,address:"Dirsröder Feld 3"},{...site,providerId:"ionity_ecomovement" as const},
    {...site,postalCode:"36305"},{...site,repairedPostcode:true as const}]) {
    assert.deepEqual(await alternatives(rows,"enbw",page(bad)),[]);
  }
});

void test("EnBW Ingolstadt: two house numbers require one pin and all six official IDs in the twelve-outlet group", async () => {
  const keys = [910909,910850,910848,916458,916444,916669].flatMap(id=>[1,2].map(n=>"DEEBWE"+id+n));
  const site: GermanSiteInventory = {...allego,providerId:"enbw",operatorName:"ENBW",postalCode:"85055",city:"Ingolstadt",
    address:"Isaak-Newton-Straße 3",latitude:48.782635,longitude:11.478626,points:keys.map(k=>point(k,400))};
  const rows = keys.map((k,i)=>({...row(String(i),i<6 ? k : undefined),operator:"EnBW mobility+ AG und Co.KG",
    street:i<2 ? "Isaak-Newton-Straße" : "Isaak-Newton-Str.",number:i<6 ? "3" : "6",
    city:site.city,postal:site.postalCode,latitude:site.latitude,longitude:site.longitude,power:400,connectors:[plug(400)]}));
  assert.equal((await alternatives(rows,"enbw",page(site)))[0]?.outlets.length,12);
  assert.deepEqual(await alternatives(rows,"enbw",page({...site,longitude:site.longitude+0.001})),[]);
  assert.deepEqual(await alternatives(rows,"enbw",page({...site,points:[point("DEEBWE123",400),...site.points.slice(1)]})),[]);
});

void test("a second connector provides no additional outlet and a missing source state stays unknown", async () => {
  const site = {...allego,points:allego.points.map(({evseKey,powerKW})=>({
    evseKey,powerKW,connectors:[plug(powerKW),plug(50,"DC CHAdeMO")],
  }))};
  const rows = [...keyed,row("3")];
  assert.deepEqual((await alternatives(rows,"allego",page(site)))[0]?.outlets.map(o=>o.state),
    ["available","unavailable","unknown"]);
  const [a,b,c] = readings(site);
  const id = "DE*ALL*EGO0040961";
  const altered = {...a!,nativeIdentity:id,sourceReference:{...a!.sourceReference,sourceRecordId:id}};
  assert.deepEqual(await alternatives(rows,"allego",page(site,[altered,b!,c!])),[]);
});

void test("exclude ambiguous operators, unlocated claims, opposite carriageways and duplicate inventory before lookup", async () => {
  const transit = {...page(allego),observations:()=>assert.fail("no lookup when proof fails")};
  const rival = {...allego,locationId:"344",points:[point("DEALLEGO1234561",150)]};
  const claim = { providerId:allego.providerId, locationId:"33", operatorNames:["Allego"], latitude:null,longitude:null };
  for (const bad of [{...transit,siteInventories:[allego,rival]}, {...transit,geographicClaims:[claim]},
    {...transit,siteInventories:[allego,{...rival,latitude:pin.latitude+0.003,points:allego.points}]},
    {...transit,geographicClaims:[{...claim,operatorNames:["Other"],exactIdentity:{exactObservedAt:observedAt,
      exactSourceHash:allego.contentHash,exactEVSEKeys:[allego.points[0]!.evseKey]}}]}]) {
    assert.deepEqual(await alternatives(keyed,"allego",bad),[]);
  }
  assert.deepEqual(await alternatives(keyed,"aral",transit),[]);
  assert.deepEqual(await alternatives(keyed.map(r=>({...r,directional:true})),"allego",transit),[]);
  assert.deepEqual(await alternatives(keyed.map(r=>({...r,street:"Raststätte West"})),"allego",
    page({...allego,address:"Raststätte Ost"})),[]);
});

void test("never combine independent responses, duplicate keys or missing status values", async () => {
  const [a,b] = readings(allego);
  const earlier = "2026-12-20T13:59:00.000Z";
  for (const status of [[a!],[a!,b!,a!],[a!,{...b!,sourceReference:{...b!.sourceReference,fetchedAt:earlier}}],
    [a!,{...b!,sourceReference:{...b!.sourceReference,removed:true as const}}]]) {
    assert.deepEqual(await alternatives(keyed,"allego",page(allego,status)),[]);
  }
  assert.deepEqual(await alternatives(keyed,"allego",page({...allego,observedAt:earlier})),[]);
  assert.deepEqual(await alternatives(keyed,"allego",page({...allego,sourceUrl:"https://example.org"})),[]);
});

void test("IONITY Friedberg: expose the individual unknown key and retain only time-bound source states", async () => {
  const points = [1,2,3].map(n=>point("DEIOYE22560"+n,350));
  const rows = points.map((p,i)=>({...row(String(i),p.evseKey),operator:"IONITY GmbH",
    native:"DE*IOY*E22560"+(i+1),street:"Winterbruckenweg",number:"66",city:"Friedberg",postal:"86316",
    power:350,connectors:[plug(350)]}));
  const site = {...allego,points,operatorName:"IONITY",address:"Winterbruckenweg 66",city:"Friedberg",postalCode:"86316"};
  const [whole] = await alternatives(rows,"ionity",page(site));
  assert.deepEqual(whole?.outlets[2],{evseId:"DEIOYE225603",powerKW:350,state:"unknown",observedAt});
  const partial = page(site,readings(site).slice(1));
  assert.deepEqual(await alternatives(rows,"ionity",partial),[]);
  const [proof] = await identityEvidence(rows,"ionity",partial);
  assert.equal(proof?.selectable,false);
  assert.deepEqual(proof?.outlets,[
    {evseId:"DEIOYE225601",powerKW:350,state:"unknown"},
    {evseId:"DEIOYE225602",powerKW:350,state:"unavailable",observedAt},
    {evseId:"DEIOYE225603",powerKW:350,state:"unknown",observedAt},
  ]);
  assert.deepEqual(registerEVSEs(rows).map(r=>r.evseId),points.map(p=>p.evseKey));
  const incomplete = {...site,points:[points[0]!,point("DEIOYE999999",300)]};
  assert.deepEqual(await alternatives(rows,"ionity",page(incomplete)),[]);
  const [known] = await identityEvidence(rows,"ionity",page(incomplete));
  assert.deepEqual(known?.outlets.map(o=>o.evseId),["DEIOYE225601"]);
});

void test("partial Aral, EnBW and Shell locations may identify reported CCS IDs without taking over site counts", async () => {
  const cases = [
    ["aral","BP Europa SE","BP Europa SE","Aral pulse-1","DEBPEE1234","ionity_ecomovement"],
    ["shell","Shell Deutschland GmbH","Shell Deutschland GmbH","Shell Recharge-129","DETNMEGL4901","ionity_ecomovement"],
    ["enbw","EnBW mobility+ AG und Co.KG","ENBW","23","DEEBWE9088981","enbw"],
  ] as const;
  for (const [brand,operator,operatorName,nativeSiteId,evseId,providerId] of cases) {
    const rows = [row("1"),row("2")].map(r=>({...r,operator}));
    const site = {...allego,operatorName,nativeSiteId,providerId,points:[point(evseId,150)]};
    assert.deepEqual(await alternatives(rows,brand,page(site)),[]);
    const [option] = await identityEvidence(rows,brand,page(site));
    assert.deepEqual(option?.outlets,[{evseId,powerKW:150,state:"available",observedAt}]);
    assert.deepEqual(registerEVSEs(rows),[]);
    assert.deepEqual(await identityEvidence(rows,brand,page({...site,postalCode:"54517"})),[]);
    assert.deepEqual(await identityEvidence(rows,brand,page({...site,points:[point("DEIOYE123",300)]})),[]);
    assert.deepEqual(await identityEvidence(rows,brand,page({...site,longitude:site.longitude+0.01})),[]);
  }
});

void test("Plenitude: only the verified CCS cable is public evidence for each physical position", async () => {
  const operator = "Plenitude On The Road  S.r.l.";
  const row1 = {...row("1"),operator,native:"DE*BEC*H001637-1",
    sourceReference:{...reference,plenitudeCableKeys:["DEPLNEH0016371"]}};
  const row2 = {...row("2"),operator,native:"DE*BEC*H001637-2\nDE*BEC*H001637-3",
    connectors:[plug(300),plug(300,"DC CHAdeMO")],
    sourceReference:{...reference,plenitudeCableKeys:["DEPLNEH0016372","DEPLNEH0016373"]}};
  const rows = [row1,row2];
  assert.deepEqual(registerEVSEs(rows),[
    {evseId:"DEPLNEH0016371",powerKW:300},{evseId:"DEPLNEH0016372",powerKW:300},
  ]);
  assert.deepEqual(registerEVSEs([{...row1,sourceReference:reference}]),[]);
  const site = {...allego,operatorName:"Plenitude On The Road",points:[
    point("DEPLNEH0016371",300),point("DEPLNEH0016372",300),point("DEPLNEH0016373",100,"DC CHAdeMO"),
  ].map(p=>({...p,plenitudeCable:true as const}))};
  assert.deepEqual(await alternatives(rows,"plenitude",page(site)),[]);
  const [proof] = await identityEvidence(rows,"plenitude",page(site));
  assert.deepEqual(proof?.outlets.map(o=>o.evseId),["DEPLNEH0016371","DEPLNEH0016372"]);
  assert.deepEqual(await identityEvidence(rows,"plenitude",page({...site,points:[point("DEPLNEH0016371",300)]})),[]);
});

void test("LEW and other operators: never output internal IDs, duplicate keys or an anonymous publisher's states", async () => {
  const operator = "LEW Natur GmbH", evseId = "DELEWE123456";
  const valid = {...row("private-uuid",evseId),operator,native:"DE*LEW*E123456"};
  const rows = [valid,{...row("private-second"),operator,native:"private metadata"}];
  assert.deepEqual(registerEVSEs(rows),[{evseId,powerKW:300}]);
  assert.deepEqual(registerEVSEs([valid,{...valid,id:"duplicate"}]),[]);
  assert.deepEqual(registerEVSEs([{...valid,native:"https://example.org/"+evseId}]),[]);
  assert.deepEqual(await identityEvidence(rows,"lew",page(allego)),[]);
  const other = [{...row("9"),operator:"Pfalzwerke AG"}];
  assert.deepEqual(await identityEvidence(other,"other",page(allego)),[]);
  const fastned = {...allego,operatorName:"Fastned",nativeSiteId:"Fastned-49041",points:[point("DEFASE4904101",300)]};
  const fast = [{...row("4"),operator:"Fastned Deutschland GmbH & Co. KG"}];
  assert.equal((await identityEvidence(fast,"other",page(fastned)))[0]?.outlets[0]?.evseId,"DEFASE4904101");
  assert.deepEqual(await alternatives(fast,"other",page(fastned)),[]);
});

void test("research cannot relax source identity, geographic exclusion, directional safety or timestamp checks", async () => {
  const second = {...allego,locationId:"99",points:[point("DEALLEGO0099991",150)]};
  const reply = page(allego);
  const [a,b] = readings(allego);
  for (const bad of [{...reply,siteInventories:[allego,second]},page({...allego,points:[...allego.points,allego.points[0]!]}),
    page({...allego,points:second.points}),page(allego,[a!,a!,b!]),page({...allego,fetchedAt:observedAt}),
    page(allego,[a!,{...b!,sourceReference:{...b!.sourceReference,removed:true as const}}])]) {
    assert.deepEqual(await identityEvidence(keyed,"allego",bad),[]);
  }
  assert.deepEqual(await identityEvidence(keyed.map(r=>({...r,directional:true})),"allego",reply),[]);
});

void test("Holzwickede retains all six public IDs for individual review without inventing timestamps",async()=>{
  const points=["0101","0102","0201","0202","0301","0302"].map(n=>point("DEEWEE012904S"+n,300));
  const rows=points.map((_,i)=>({...row(String(i)),operator:"EWE Go GmbH",street:"Wilhelmstraße",number:"2",
    city:"Holzwickede",postal:"59439"}));
  const site={...allego,points,providerId:"ewe_go" as const,operatorName:"DE*EWE",address:"Wilhelmstraße 2",
    city:"Holzwickede",postalCode:"59439"};
  const [option]=await alternatives(rows,"ewe",page(site,readings(site).slice(0,4)));
  assert.equal(option?.outlets.length,6);
  assert.deepEqual(option?.outlets.slice(-2),points.slice(-2).map(p=>({evseId:p.evseKey,powerKW:300,state:"unknown"})));
  assert.deepEqual(await alternatives(rows,"ewe",page(site,[])),[]);
});
