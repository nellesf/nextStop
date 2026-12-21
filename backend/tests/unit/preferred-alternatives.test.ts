import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanNearbySites } from "../../src/providers/mobilithek/nearby-sites.js";
import { LiveObservations } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import { alternatives } from "../../src/providers/preferred-sources/alternatives.js";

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
    {state:"available",powerKW:150,observedAt}, {state:"unavailable",powerKW:150,observedAt},
  ]);
  assert.equal(option?.meters,0);
  assert.equal(option?.sourceUrl,allego.sourceUrl);
  assert.equal(option?.contentHash,allego.contentHash);
  assert.equal(option?.fetchedAt,fetchedAt);
  assert.ok(!JSON.stringify(option).includes("DEALLEGO"));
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
  const [option] = await alternatives(rows,"aral",page(site));
  assert.deepEqual(option?.outlets.map(o=>o.state),
    ["available","unavailable","unknown","unavailable","unavailable","available","unavailable","unknown"]);
  const replaced = (p:GermanSiteInventory["points"][number]) => ({...site,points:[...site.points.slice(0,-1),p]});
  for (const bad of [replaced(point("DEBPEE12345",300,"DC CHAdeMO")),replaced(point("DEBPEE200",100)),
    replaced(site.points[0]!),{...site,nativeSiteId:"Different-1"},{...site,operatorName:"Aral pulse"}]) {
    assert.deepEqual(await alternatives(rows,"aral",page(bad)),[]);
  }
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
