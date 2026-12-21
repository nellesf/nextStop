import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { readGermanSite } from "../../src/persistence/german-site-discovery.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { LiveObservations } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

const now = new Date("2026-12-21T09:35:40.000Z");
const fetchedAt = now.toISOString(), observedAt = "2026-12-20T04:39:23.000Z";
const outlet = (evseKey:string,powerKW=150,connector=registerCCS) => ({evseKey,powerKW,connector});
const row = (site:GermanSiteInventory,street:string,number:string,i:number,key?:string,power=300):PowerRegisterOutlet=>{
  const location = "cabinet-"+Math.floor(i/2);
  const ref = {providerId:register.id,sourceRecordId:location,qualityTier:"authority" as const,
    observedAt:"2026-11-12T00:00:00.000Z",fetchedAt,contentHash:"a".repeat(64)};
  return {id:"point-"+i,location,operator:key ? "Allego GmbH" : "BP Europa SE",name:key ? "Allego" : "Aral Pulse",
    city:site.city,postal:site.postalCode,street,number,latitude:site.latitude,longitude:site.longitude,
    key:key ?? null,providerKey:key ?? null,native:key ? key.slice(0,-1)+"_"+key.slice(-1) : null,
    decision:key ? "exact" : "unresolved",directional:false,sourceReference:ref,locationReference:ref,
    power,connectors:[{sourceValue:registerCCS,maximumPowerKW:power}]};
};
const inventory = (locationId:string) => ({providerId:"ionity_ecomovement" as const,locationId,
  sourceUrl:relayBase+"/ocpi/3.0/locations/"+locationId,observedAt,fetchedAt,contentHash:"b".repeat(64)});
const wittlich:GermanSiteInventory = {...inventory("342082"),nativeSiteId:"Allego-DELOC002870",operatorName:"Allego",
  latitude:49.987398,longitude:6.908393,address:"Rudolf-Diesel-Straße 13",city:"Wittlich",postalCode:"54516",
  points:[40951,40952,40961,40962].map(id=>outlet("DEALLEGO00"+id))};
const saar:GermanSiteInventory = {...inventory("321145"),nativeSiteId:"Allego-DELOC002909",operatorName:"Allego",
  latitude:49.238195,longitude:6.959815,address:"Dr.-Tietz-Strasse 2-4",city:"Saarbrücken",postalCode:"66115",
  points:[34941,34942,35221,35222,38571,38572,38591,38592].map(id=>outlet("DEALLEGO00"+id,id>38000?50:150))};
const hildesheim:GermanSiteInventory = {...inventory("323274"),nativeSiteId:"Aral pulse-840bf1d9",operatorName:"BP Europa SE",
  latitude:52.170471,longitude:9.93408,address:"Mastbergstraße 3",city:"Hildesheim",postalCode:"31137",
  points:[101,102,203,204,205,306,307,308,409,410].map(id=>
    [204,307].includes(id)?outlet("DEBPEE3EF0290"+id,100,"DC CHAdeMO"):outlet("DEBPEE3EF0290"+id))};
const idstein:GermanSiteInventory = {...inventory("403255"),nativeSiteId:"Aral pulse-4204",operatorName:"BP Europa SE",
  latitude:50.24768,longitude:8.25937,address:"Walsdorfer Straße 3",city:"Idstein",postalCode:"65510",
  points:[101,102,203,204].map(id=>outlet("DEBPEE3EF1520"+id))};

function worker(site:GermanSiteInventory, rows:PowerRegisterOutlet[], options:{
  rival?:boolean;missing?:string;busyAlternate?:boolean;conflict?:boolean;
}={}) {
  let binding:object|undefined;
  const pool = {query:(sql:string,args:unknown[])=>{
    if (sql.includes("SELECT inventory, register_hash")) return Promise.resolve({rows:binding?[binding]:[]});
    if (sql.includes("AS directional")) return Promise.resolve({rows});
    if (sql.includes("register_quarantine_key_conflict")) {
      assert.deepEqual(new Set(args[2] as string[]),new Set(site.points.map(p=>p.evseKey)));
      return Promise.resolve({rowCount:options.conflict?0:1});
    }
    assert.match(sql,/INSERT INTO nextstop.verified_site_bindings/u);
    binding={register_hash:args[1],inventory:JSON.parse(String(args[2])) as unknown};
    return Promise.resolve({});
  }} as unknown as Pool;
  const observations = (_:string,id:string,hash?:string)=>{
    assert.equal(id,site.locationId);
    assert.equal(hash,site.contentHash);
    const readings=new LiveObservations(site.providerId,site.sourceUrl,fetchedAt);
    for (const point of site.points) {
      if (options.missing===point.evseKey) continue;
      const state=options.busyAlternate && point.connector==="DC CHAdeMO" ? "occupied" : "available";
      readings.add(point.evseKey,state,observedAt,point);
    }
    return Promise.resolve(readings.result("snapshot",fetchedAt).observations);
  };
  return () => readGermanSite(pool,{providerId:"german_nearby",projectionId:"test",anchorLocationId:rows[0]!.location,
    receiptKey:"receipt",deadline:+now+15000},{read:(provider,id,_signal,hash)=>observations(provider,id,hash),discover:()=>{
      assert.equal(binding,undefined);
      return Promise.resolve({siteInventories:options.rival?[site,{...site,locationId:"2"}]:[site],geographicClaims:[],
        sourceRevisions:{chargecloud:observedAt,tesla_de:observedAt,enbw:observedAt,ewe_go:observedAt,
          ionity_ecomovement:observedAt},fetchedAt,observations});
    }},new AbortController().signal,()=>now,e=>{throw e;});
}

const keyed = wittlich.points.slice(2).map((p,i)=>row(wittlich,"Rudolf-Diesel-Str.","15",i,p.evseKey));
const second = saar.points.map((p,i)=>row(saar,"Dr.-Tietz-Str.","2-4",i,p.evseKey,p.powerKW===50?50:300));
second.push({...row(saar,"Gasweg","1",8,"DEALLEGO0029111",150),latitude:49.240842,longitude:6.962856});
const anonymous = Array.from({length:8},(_,i)=>({...row(hildesheim,"Mastbergstr.","3",i),latitude:52.170523,longitude:9.933996}));
const district = Array.from({length:4},(_,i)=>({...row(idstein,"Walsdorfer Str.","3",i),city:"Idstein-Wörsdorf",
  latitude:50.24777,longitude:8.25918}));

for (const [site,rows,count] of [[wittlich,keyed,2],[saar,second,4],[hildesheim,anonymous,8],[idstein,district,4]] as const) {
  void test(site.city+": correct the 300 kW selection before ranking, reuse the full binding at 150 kW",async()=>{
    const read=worker(site,rows);
    for (const result of [await read(),await read()]) {
      assert.ok("localSite" in result && result.localSite);
      const proof=result.localSite;
      assert.equal(proof.powerCorrected,true);
      assert.equal(proof.register.filter(r=>r.originalPower===300).length,count);
      assert.equal(proof.register.filter(r=>r.power>=300).length,0);
      assert.equal(proof.register.filter(r=>r.power>=150).length,count);
      assert.equal(proof.outlets.filter(o=>o.power>=150 && o.state==="available").length,count);
      assert.equal(proof.outlets.length,proof.register.length);
    }
  });
}

void test("a compact ID requires a native source reading, an isolated site and distinct authority claims",async()=>{
  for (const options of [{missing:keyed[0]!.key!},{rival:true},{conflict:true}]) {
    assert.deepEqual(await worker(wittlich,keyed,options)(),{});
  }
  for (const patch of [{native:null},{key:null},{key:keyed[1]!.key},{latitude:49.9875},{directional:true}]) {
    assert.deepEqual(await worker(wittlich,[{...keyed[0]!,...patch},keyed[1]!])(),{});
  }
});

void test("an anonymous rating group cannot absorb a missing CCS position, competing address or fast auxiliary",async()=>{
  assert.deepEqual(await worker(hildesheim,anonymous.slice(1))(),{});
  assert.deepEqual(await worker({...idstein,city:"Other"},district)(),{});
  assert.deepEqual(await worker({...idstein,address:"Walsdorfer Straße 4"},district)(),{});
  const fast={...hildesheim,points:hildesheim.points.map(p=>({...p,powerKW:150}))};
  assert.deepEqual(await worker(fast,anonymous)(),{});
  const result=await worker(hildesheim,anonymous,{busyAlternate:true})();
  assert.ok("localSite" in result && result.localSite);
  assert.ok(result.localSite.outlets.every(o=>o.state==="unknown"));
});
