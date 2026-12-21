import assert from "node:assert/strict";
import test from "node:test";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import type { ConfirmedOperatorInventory } from "../../src/domain/normalized-charging.js";
import { openedCitation, reviewedStationHint, stationHint } from "../../src/providers/preferred-sources/pages.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";
import { augsburgRows } from "./augsburg-named-site.js";

const shell="https://find.shell.com/de/fuel/10024964-jettingen-scheppach-robert";
const short="https://find.shell.com/de/fuel/10024964";
const reviewedAt="2026-12-19T07:30:00Z";
const proof:ConfirmedOperatorInventory={
  providerId:"ionity_ecomovement",sourceRecordId:"322538",nativeSiteId:"Shell Recharge-5004",
  sourceUrl:"https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/322538",
  authorityUrl:shell,authorityReviewedAt:reviewedAt,observedAt:reviewedAt,fetchedAt:reviewedAt,
  contentHash:"a".repeat(64),registerLocationIds:["location-0","location-1"],supersededPointIds:[],
};
const site:ResearchSite={key:"s0",brand:"shell",operator:"Shell Deutschland GmbH",street:"Robert-Bosch-Straße",
  houseNumber:"10",city:"Jettingen-Scheppach",postalCode:"89343",powerKW:[300,300],options:[]};
function rows(overrides:Partial<ConfirmedOperatorInventory>={}):PowerRegisterOutlet[] {
  return augsburgRows.slice(0,2).map(row=>({...row,operator:"Shell Deutschland GmbH",
    city:site.city,street:site.street,number:site.houseNumber,postal:site.postalCode,
    locationReference:{...row.locationReference,confirmedOperatorInventory:{...proof,...overrides}}}));
}

void test("a reviewed Shell link supplies the numeric station even without a number in the register label",()=>{
  const reviewedStationURL=reviewedStationHint(rows(),"shell");
  assert.equal(reviewedStationURL,short);
  const target={...site,reviewedStationURL};
  assert.equal(stationHint(target),short);
  assert.equal(openedCitation(target,short,new Set([shell+"/de_DE"])),shell+"/de_DE");
  assert.equal(openedCitation(target,shell,new Set()),undefined);
  assert.equal(openedCitation(target,short+"1",new Set([short+"1"])),undefined);
  assert.equal(reviewedStationHint(rows(),"shell","10024965"),undefined);
});

void test("incomplete, unrelated and non-station references never become hosted search hints",()=>{
  for (const patch of [
    {authorityReviewedAt:""}, {registerLocationIds:["location-0"]}, {authorityUrl:proof.sourceUrl},
    {authorityUrl:"https://wf-assets.com/ionity/mapdata.json"}, {authorityUrl:"https://mobilithek.info/offers/1"},
    {authorityUrl:shell+"?token=bad"}, {authorityUrl:shell.replace(".com",".com.invalid")},
  ]) assert.equal(reviewedStationHint(rows(patch),"shell"),undefined);
  assert.equal(reviewedStationHint([rows()[0]!,rows({sourceRecordId:"other"})[1]!],"shell"),undefined);
  assert.equal(reviewedStationHint(augsburgRows,"ionity"),undefined);
  assert.equal(stationHint({...site,brand:"ionity",reviewedStationURL:"https://www.ionity.eu/de/netzwerk"}),undefined);
  assert.equal(stationHint({...site,brand:"aral",reviewedStationURL:"https://www.aral.de/content/charger.pdf"}),undefined);
});

void test("JET and EWE Go detail references remain bound to the civic number and the opened URL",()=>{
  const jet="https://www.jet.de/tankstellen/ingolstadt/am-hochfeldweg-2a";
  const j:ResearchSite={...site,brand:"jet",city:"Ingolstadt",street:"Am Hochfeldweg",houseNumber:"2a",
    reviewedStationURL:jet.slice(0,-1)+"-a"};
  assert.equal(stationHint(j),jet);
  assert.equal(openedCitation(j,jet,new Set([j.reviewedStationURL!])),j.reviewedStationURL);
  assert.equal(openedCitation(j,jet+"b",new Set([jet+"b"])),undefined);
  const ewe="https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/l/holzwickede/wilhelmstrasse-2/4290146";
  const e:ResearchSite={...site,brand:"ewe",city:"Holzwickede",street:"Wilhelmstraße",houseNumber:"2",
    reviewedStationURL:ewe};
  assert.equal(stationHint(e),ewe);
  assert.equal(stationHint({...e,houseNumber:"20"}),undefined);
  assert.equal(stationHint({...e,city:"Kamen"}),undefined);
  assert.equal(openedCitation(e,ewe+"1",new Set([ewe+"1"])),undefined);
});
