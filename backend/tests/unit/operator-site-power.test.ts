import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveOperatorSitePower } from "../../src/domain/operator-site-power.js";
import type { MotorwayClaim, MotorwayOperatorInventory } from "../../src/domain/motorway-operator-neighbours.js";
import { records, register, site } from "../fixtures/merklingen.js";

const locations = records.map(r=>r.location);
function adjust(sites:MotorwayOperatorInventory[], claims:MotorwayClaim[]=[], excluded=new Set<string>(), rows=locations) {
  return resolveOperatorSitePower(rows,sites,claims,excluded,register,new Date("2026-12-20"),new Map());
}
void test("Merklingen: 16 unchanged and 8 corrected CCS points with anonymous group evidence only",()=>{
  const edited = adjust([{...site,points:site.points.toReversed()}]);
  assert.equal(edited.size,8);
  for (const point of edited.values()) {
    assert.equal(point.maximumPowerKW,400);
    assert.equal(point.connectors[0]?.maximumPowerKW,400);
    assert.equal(point.sourceReference.operatorSitePower?.originalPowerKW,200);
    assert.equal(point.sourceReference.operatorSitePower?.siteCount,24);
    assert.equal(point.sourceReference.operatorPower,undefined);
    assert.equal(point.providerEVSEKey,undefined);
    assert.equal(point.nativeIdentity,undefined);
    assert.equal(point.canonicalEVSEIdentity,undefined);
    assert.equal(point.availability.state,"unknown");
  }
  const lower = {...site,points:site.points.map(p=>p.powerKW===400?{...p,powerKW:150}:p)};
  assert.deepEqual([...adjust([lower]).values()].map(p=>p.maximumPowerKW),Array(8).fill(150));
});
void test("unmatched or ambiguous equipment, addresses, identifiers and rival sites veto anonymous corrections",()=>{
  const first=site.points[0]!;
  for (const change of [
    {address:"Nellinger Str. 25a"},{city:"Elsewhere"},{postalCode:"89081"},{operatorName:"Other"},
    {geographicUnique:false},{hasNeighbourhoodReceipt:false},{observedAt:"2026-11-01"},
    {latitude:site.latitude+.001},{points:site.points.slice(1)},{points:[first,...site.points]},
    {points:[site.points[1]!,...site.points.slice(1)]},{points:[{...first,powerKW:175},...site.points.slice(1)]},
    {points:[{evseKey:first.evseKey,powerKW:350,connector:"DC CHAdeMO"},...site.points.slice(1)]},
  ]) assert.equal(adjust([{...site,...change}]).size,0);
  assert.equal(adjust([site],[],new Set([first.evseKey])).size,0);
  assert.equal(adjust([site,{...site,locationId:"400002",longitude:11}]).size,0);
  const rival = {providerId:site.providerId,locationId:"400003",operatorNames:[site.operatorName],
    longitude:site.longitude,latitude:site.latitude+.001};
  assert.equal(adjust([site],[rival]).size,0);
  assert.equal(adjust([site],[{...rival,latitude:null,longitude:null}]).size,0);
  const conflict = locations.map((l,i)=>i?l:{...l,chargingPoints:l.chargingPoints.map(p=>({...p,nativeIdentity:"DE*IOY*E0"}))});
  assert.equal(adjust([site],[],new Set(),conflict).size,0);
});
