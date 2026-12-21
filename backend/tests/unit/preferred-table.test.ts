import assert from "node:assert/strict";
import test from "node:test";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";
import { stationReport } from "../../src/providers/preferred-sources/web-evidence.js";

const now=Date.parse("2026-12-21T10:00:00Z");
const site:ResearchSite={key:"s0",brand:"ewe",operator:"EWE Go GmbH",city:"Holzwickede",postalCode:"59439",
  street:"Wilhelmstraße",houseNumber:"2",powerKW:Array<number>(6).fill(300),options:[]};
const url="https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/l/holzwickede/wilhelmstrasse-2/4290146";
const web={url,free:2,total:6,label:"Verfügbarkeit CCS2 (DC 300kW) 2 / 6",live:true,publishedAt:null,
  streetAddress:"Wilhelmstraße 2",city:site.city,postalCode:site.postalCode,operatorLabel:"EWE Go",groups:[]};
const report=(change:Record<string,unknown>={},target:ResearchSite=site,opened=[url])=>
  stationReport({...web,...change},target,new Set(opened),now);

void test("an opened EWE station table needs the header, connector, exact rating, live fraction and full count",()=>{
  assert.equal(report()?.free,2);
  assert.equal(report({free:0,label:"EV-Station Verfügbarkeit\nCCS2 (DC 300 kW) 0/6"})?.free,0);
  assert.equal(report({publishedAt:new Date(now-60_000).toISOString()})?.total,6);
  assert.equal(report({},site,[]),undefined);
  assert.equal(report({},site,[url+"1"]),undefined);
  assert.equal(report({},{...site,powerKW:[150,300,300,300,300,300]}),undefined);
  for (const change of [{free:3},{free:7,label:"Verfügbarkeit CCS2 (DC 300kW) 7 / 6"},
    {total:4,label:"Verfügbarkeit CCS2 (DC 300kW) 2 / 4"},{live:false},{postalCode:"59440"},
    {streetAddress:"Wilhelmstraße 4"},{publishedAt:new Date(now-60_001).toISOString()},
    {groups:[{powerKW:150,total:6,free:2,equipment:"CCS 150 kW",label:"2/6 frei"}]}]) {
    assert.equal(report(change),undefined);
  }
  for (const label of ["2 / 6","Verfügbarkeit 2 / 6","CCS2 (DC 300kW) 2 / 6","Verfügbarkeit CCS2 (DC 150kW) 2 / 6",
    "Verfügbarkeit CHAdeMO (DC 300kW) 2 / 6","Verfügbarkeit CCS2 (AC 300kW) 2 / 6",
    "Gestern "+web.label,web.label+" belegt",web.label+"\nCCS2 (DC 300kW) 0 / 2"]) {
    assert.equal(report({label}),undefined,label);
  }
});

void test("a table cannot cite an index, a neighbouring address, an untrusted host or a different station",()=>{
  for (const link of [url.replace("www.ewe-go.de","ladestopp.de"),url.replace("www.ewe-go.de","www.ewe-go.de.example.com"),
    url.replace("wilhelmstrasse-2","wilhelmstrasse-20"),url.replace("holzwickede","kamen"),
    url.replace("4290146","unknown"),url.replace("/4290146",""),url.replace("/laden-unterwegs","/index")]) {
    assert.equal(report({url:link},site,[link]),undefined);
  }
  const shell={...site,brand:"shell" as const,operator:"Shell Deutschland GmbH",stationNumber:"10025545",
    city:"Schweitenkirchen",postalCode:"85301",street:"Robert-Koch-Straße",houseNumber:"1",
    powerKW:Array<number>(8).fill(300)};
  const link="https://find.shell.com/de/fuel/10025545-schweitenkirchen/de_DE";
  const counter={url:link,operatorLabel:"Shell Recharge",streetAddress:"Robert-Koch-Str. 1",
    city:shell.city,postalCode:shell.postalCode,total:8,label:"Availability CCS (DC 300 kW) 2 / 8"};
  assert.equal(report(counter,shell,[link])?.free,2);
  assert.equal(report(counter,{...shell,stationNumber:"10025546"},[link]),undefined);
});
