import assert from "node:assert/strict";
import { test } from "node:test";
import { geodesicDistanceMeters } from "../../src/domain/geodesy.js";
import type { MotorwayClaim, MotorwayOperatorInventory } from "../../src/domain/motorway-operator-neighbours.js";
import { resolveOperatorSitePower } from "../../src/domain/operator-site-power.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { register, reportedAt, fetchedAt } from "../fixtures/merklingen.js";
import { coordinate, location, operatorName, registerLocations } from "../fixtures/seligweiler.js";

function catalogue(raw: ReturnType<typeof location>) {
  const c = new GermanSiteCatalogue("tesla_de",reportedAt);
  c.add(raw,fetchedAt);
  return c.result()[0];
}
function changes(site: MotorwayOperatorInventory, rows = registerLocations, rival:MotorwayClaim[]=[]) {
  return resolveOperatorSitePower(rows,[site],rival,new Set(),register,new Date("2026-12-20"),new Map());
}

void test("Ulm: one EVSE with two equivalent CCS cables counts once at a complete isolated direct-publisher site",()=>{
  const raw = location();
  const published = catalogue(raw)!;
  assert.equal(published.points.length,36);
  assert.equal(published.geographicUnique,true);
  assert.equal(Math.round(geodesicDistanceMeters(coordinate,published)),76);
  raw.charging_pool[0]!.evses[0]!.connectors.reverse();
  raw.charging_pool[0]!.evses[0]!.status="CHARGING";
  assert.equal(catalogue(raw)?.contentHash,published.contentHash);
  raw.charging_pool[0]!.evses[0]!.connectors.pop();
  assert.notEqual(catalogue(raw)?.contentHash,published.contentHash);
  assert.equal(changes(published).size,0);
  const updated = changes({...published,hasNeighbourhoodReceipt:true});
  assert.equal(updated.size,16);
  for (const point of updated.values()) {
    assert.equal(point.maximumPowerKW,250);
    assert.equal(point.canonicalEVSEIdentity,undefined);
    assert.equal(point.sourceReference.operatorSitePower?.originalPowerKW,150);
    assert.equal(point.sourceReference.operatorSitePower?.siteCount,36);
    assert.equal(point.availability.state,"unknown");
  }
});

void test("two cables require unique native and relay IDs, equal electrical data and identical published owner",()=>{
  for (const edit of [{id:"1000"},{original_id:"0"},{original_id:""},{max_voltage:1000},{max_amperage:600},
    {max_electric_power:150000},{power_type:"AC"},{format:"SOCKET"}]) {
    const raw = location();
    Object.assign(raw.charging_pool[0]!.evses[0]!.connectors[1]!,edit);
    assert.equal(catalogue(raw),undefined);
  }
  const raw = location();
  raw.owner.name="Other";
  assert.equal(catalogue(raw),undefined);
  raw.owner.name=raw.operator.name;
  raw.charging_pool[0]!.evses[0]!.original_uid="DE*TSL*E9999";
  assert.equal(catalogue(raw),undefined);
});

void test("beyond 50 m demand identical addresses and one register pin, a homogeneous issuer and complete evidence",()=>{
  const published = {...catalogue(location())!, hasNeighbourhoodReceipt:true};
  const first = published.points[0]!;
  for (const correction of [
    {city:"Other"},{postalCode:"89082"},{address:"Seligweiler 2"},{latitude:48.4591},{operatorName:"Other"},
    {geographicUnique:false},{observedAt:"2026-11-11"},{providerId:"chargecloud" as const},
    {points:published.points.slice(1)},{points:[{...first,powerKW:150},...published.points.slice(1)]},
    {points:[{...first,evseKey:"DEEBWE12345"},...published.points.slice(1)]},
  ]) assert.equal(changes({...published,...correction}).size,0);
  const competitor = {providerId:"tesla_de",locationId:"555",operatorNames:[operatorName],...coordinate};
  assert.equal(changes(published,registerLocations,[competitor]).size,0);
  assert.equal(changes(published,registerLocations.map((l,i) => i?l:{
    ...l,coordinate:{...l.coordinate,latitude:l.coordinate.latitude+.00001}})).size,0);
});

void test("the direct publisher distance exception stops at 200 m and requires an existing matching group",()=>{
  const site = {...catalogue(location())!, hasNeighbourhoodReceipt:true};
  const offset = (meters:number) => ({...site, ...coordinate, latitude:coordinate.latitude+meters/111200});
  const inside = offset(199), outside = offset(201);
  assert.equal(Math.round(geodesicDistanceMeters(coordinate,inside)),199);
  assert.equal(Math.round(geodesicDistanceMeters(coordinate,outside)),201);
  assert.equal(changes(inside).size,16);
  assert.equal(changes(outside).size,0);
  assert.equal(changes({...inside,points:inside.points.map(p=>({...p,powerKW:350}))}).size,0);
  assert.equal(changes(inside,registerLocations.map(l=>({...l,sourceReference:{
    ...l.sourceReference,motorwayServiceArea:true as const}}))).size,0);
});
