import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { alternatives } from "../../src/providers/preferred-sources/alternatives.js";
import { augsburgPage, augsburgRows as rows, augsburgSite as site } from "./augsburg-named-site.js";

void test("named register labels preserve a partial source inventory on either anchor",async()=>{
  for (const order of [rows,rows.toReversed()]) {
    const [option]=await alternatives(order,"ionity",augsburgPage());
    assert.deepEqual(option?.namedSite,{street:"Mühlhauser Str.",houseNumber:"51c",serviceArea:"Augsburg Ost"});
    assert.equal(option?.reviewGroup,undefined);
    assert.equal(option?.outlets.length,6);
    assert.equal(option?.outlets[2]?.evseId,"DEIOYE211003");
    assert.equal(option?.outlets[2]?.state,"unknown");
  }
});

void test("the same named inventory proof applies to another authorized issuer",async()=>{
  const enbw={...site,providerId:"enbw" as const,operatorName:"ENBW",nativeSiteId:"12345",
    points:site.points.map(p=>({...p,evseKey:p.evseKey.replace("DEIOYE","DEEBWE")}))};
  const operator="EnBW mobility+ AG und Co.KG";
  const other=rows.map(r=>{
    const key=r.key?.replace("DEIOYE","DEEBWE") ?? null;
    return {...r,operator,name:key ? r.name : operator,key,providerKey:key,native:key};
  });
  const [option]=await alternatives(other,"enbw",augsburgPage(enbw));
  assert.equal(option?.namedSite?.serviceArea,"Augsburg Ost");
  assert.equal(option?.outlets[2]?.evseId,"DEEBWE211003");
  assert.deepEqual(await alternatives(other,"enbw",augsburgPage()),[]);
});

void test("two independently identified numbered anchors and the same complete equipment are mandatory",async()=>{
  const replace=(index:number,change:Partial<PowerRegisterOutlet>)=>rows.map((r,i)=>i===index ? {...r,...change} : r);
  const two=rows[5]!;
  for (const change of [
    {key:null,providerKey:null,native:null,decision:"unresolved"},
    {key:two.key,providerKey:two.key,native:two.native}, {providerKey:null},
    {name:"Augsburg West"}, {street:"Nachbarstraße"}, {number:"51"}, {directional:true},
    {locationReference:{...two.locationReference,sourceRecordId:"different"}},
  ]) assert.deepEqual(await alternatives(replace(4,change),"ionity",augsburgPage()),[]);
  for (const change of [
    {number:"1"}, {city:"Nachbarstadt"}, {postal:"99998"}, {street:"Augsburg"}, {street:"Augsburg-Ost"},
    {name:"Augsburg West"}, {longitude:10.9119}, {directional:true},
    {power:300,connectors:[{sourceValue:registerCCS,maximumPowerKW:300}]},
    {connectors:[...rows[0]!.connectors,{sourceValue:"DC CHAdeMO",maximumPowerKW:50}]},
  ]) assert.deepEqual(await alternatives(replace(0,change),"ionity",augsburgPage()),[]);
});

void test("conflicting area, incomplete source or nearby rival blocks the named inventory",async()=>{
  for (const change of [
    {address:"Augsburg Ostpark"}, {address:"Augsburg Ost West"}, {city:"Nachbarstadt"}, {postalCode:"99998"},
    {repairedPostcode:true as const}, {points:site.points.slice(1)}, {operatorName:"Other"},
    {points:site.points.map(p=>({...p,powerKW:300}))},
  ]) assert.deepEqual(await alternatives(rows,"ionity",augsburgPage({...site,...change})),[]);
  const rival={...site,locationId:"23456",longitude:10.9119,points:[{evseKey:"DEIOYE999999",powerKW:350,connector:registerCCS}]};
  assert.deepEqual(await alternatives(rows,"ionity",{...augsburgPage(),siteInventories:[site,rival]}),[]);
  assert.deepEqual(await alternatives(rows,"ionity",{...augsburgPage(),geographicClaims:[{
    latitude:site.latitude,longitude:site.longitude,providerId:"ionity_ecomovement",locationId:"777",operatorNames:[],
  }]}),[]);
});
