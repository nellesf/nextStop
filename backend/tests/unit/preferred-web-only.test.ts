import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { publishPreferredSites } from "../../src/jobs/preferred-sites.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedReading } from "../../src/persistence/reviewed-reading.js";
import { researchSites } from "../../src/providers/preferred-sources/openai.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";
import { augsburgRows } from "./augsburg-named-site.js";

const now = new Date("2026-12-21T18:15:00Z");
const operator = "IONITY GmbH";
const url = "https://www.ionity.eu/fixture/augsburg";
const report = { url, live:true, publishedAt:now.toISOString() };
const web = { ...report, operatorLabel:"IONITY", streetAddress:"Mühlhauser Straße 51c",
  postalCode:"86169", city:"Augsburg", label:"1/2 frei", free:1, total:2, groups:[] };
const counter = { key:"s0", choice:null, updates:[], web };
const points = augsburgRows.slice(-2).map(row=>({...row,locationReference:row.sourceReference}));

async function replay(groups: PowerRegisterOutlet[][], decisions: unknown[], opened=true) {
  const sites=groups.map(([row],i)=>({anchor:row!.location,key:"private-"+i}));
  const pool = { query:(sql:string,args:unknown[])=>{
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({rowCount:sites.length,rows:sites});
    if (sql.includes("normalized_charging_locations")) {
      return Promise.resolve({rows:groups[sites.findIndex(s=>s.anchor===args[1])]});
    }
    if (sql.includes("SET payload")) payload=String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  let payload="", lookups=0, reservations=0;
  const bodies:{input:string;tool_choice:string}[]=[];
  await publishPreferredSites(pool, {providerId:"preferred_sources",projectionId:"private-projection",
    receiptKey:"private-round",deadline:+now+15_000,sites}, {
    webOnly:true,
    alternatives:()=>{ lookups++; return Promise.resolve([]); },
    reserve:()=>{ reservations++; return Promise.resolve(true); },
    research:(requests,signal)=>researchSites(requests,signal,"fake-key",(_,init)=>{
      assert.ok(typeof init?.body==="string");
      bodies.push(JSON.parse(init.body) as typeof bodies[number]);
      return Promise.resolve(Response.json({status:"completed",output:[
        ...(opened ? [{type:"web_search_call",status:"completed",action:{type:"open_page",url}}] : []),
        {type:"message",status:"completed",role:"assistant",content:[
          {type:"output_text",text:JSON.stringify({sites:decisions})}]},
      ]}));
    },undefined,()=>+now),
  },now,()=>now,error=>{throw error;});
  assert.equal(lookups,0);
  assert.equal(reservations,bodies.length);
  const replies=JSON.parse(payload) as Record<string,Record<string,unknown>>;
  return {replies,reply:replies["private-0"]!,bodies};
}

void test("hosted-only worker checks all register rows and only sends the seven authorized brands",async()=>{
  const groups=["JET Tankstellen Deutschland GmbH","EWE Go GmbH","EnBW mobility+ AG und Co.KG",
    operator,"BP Europa SE","Shell Deutschland GmbH","Allego GmbH","LEW Natur GmbH","Tesla Germany GmbH"]
    .map((operator,i)=>[{...augsburgRows[0]!,operator,location:"anchor-"+i,street:"Teststraße",number:"1"}]);
  const mixed=[points[0]!,{...points[1]!,operator:"LEW Natur GmbH"}];
  const {bodies,replies}=await replay([...groups,mixed],[]);
  assert.equal(bodies.length,1);
  assert.equal(bodies[0]!.tool_choice,"required");
  assert.doesNotMatch(bodies[0]!.input,/private-|anchor-|LEW|Tesla|assignmentOnly/u);
  const {sites}=JSON.parse(bodies[0]!.input) as {sites:ResearchSite[]};
  assert.deepEqual(sites.map(s=>s.brand),["jet","ewe","enbw","ionity","aral","shell","allego"]);
  assert.ok(sites.every(s=>!s.options.length && !s.evidence?.length));
  assert.ok(Object.values(replies).every(r=>!Object.keys(r).length));
  assert.deepEqual((await replay([...groups.slice(7),mixed],[])).bodies,[]);
});

void test("hosted-only counters need fresh opened evidence for the signed CCS selection",async()=>{
  const {bodies,reply}=await replay([points],[counter]);
  const {sites}=JSON.parse(bodies[0]!.input) as {sites:ResearchSite[]};
  assert.deepEqual(sites[0]!.register?.map(p=>[p.evseId,p.powerKW,p.state]),
    points.map(r=>[r.key,r.power,"unknown"]));
  assert.equal(reply.qualityTier,"web");
  const before: AvailabilityRow = {
    id:"candidate",operatorName:operator,total:2,knownAvailable:0,knownUnavailable:0,
    researchPoints:points.map(r=>r.id),observedAt:null,staleReportAt:null,voltage800:0,reported800:0,
    swissObservedAt:null,swissEVSEKey:null,refreshSiteIds:[],powerGroupSiteIds:[],siteRefreshPending:false,
    siteRetryAt:null,missingStatusSiteIds:[],refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],
    unresolvedSiteIds:[],unresolvedSitePending:false,
  };
  const row=reviewedReading(before,reply,now,300,true);
  assert.deepEqual([row?.knownAvailable,row?.knownUnavailable,row?.researchURL],[1,1,url]);
  assert.equal(reviewedReading({...before,researchPoints:["x","y"]},reply,now,300,true),undefined);
  const low={...points[0]!,power:150,connectors:[{sourceValue:registerCCS,maximumPowerKW:150}]};
  const mixed=await replay([[low,points[1]!]],[counter]);
  assert.equal(reviewedReading({...before,total:1,researchPoints:[points[1]!.id]},mixed.reply,now,300,true),undefined);
  assert.deepEqual((await replay([points],[counter],false)).reply,{});
  for (const decision of [{...counter,choice:0,web:null},
    {...counter,web:{...web,publishedAt:"2026-12-21T18:00:00Z"}}]) {
    assert.deepEqual((await replay([points],[decision])).reply,{});
  }
});

void test("split addresses accept only live reports on exact register IDs, never a site total",async()=>{
  const groups=[[points[0]!,{...points[1]!,number:"53"}]];
  assert.deepEqual((await replay(groups,[counter])).reply,{});
  const update={...report,evseId:points[0]!.key,powerKW:350,equipment:"CCS 350 kW",state:"available",label:"frei"};
  const proposal={...counter,web:null,updates:[update]};
  const {reply}=await replay(groups,[proposal]);
  assert.equal(reply.qualityTier,"web");
  assert.ok(reply.status && typeof reply.status==="object" && !("base" in reply.status));
  assert.deepEqual((await replay(groups,[{...proposal,updates:[{...update,evseId:"DEIOYE999999"}]}])).reply,{});
});
