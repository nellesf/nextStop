import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { publishPreferredSites } from "../../src/jobs/preferred-sites.js";
import type { AvailabilityRow } from "../../src/persistence/postgres-candidate-availability.js";
import { reviewedReading } from "../../src/persistence/reviewed-reading.js";
import { alternatives } from "../../src/providers/preferred-sources/alternatives.js";
import { researchSites } from "../../src/providers/preferred-sources/openai.js";
import { augsburgPage, augsburgRows, augsburgSite } from "./augsburg-named-site.js";

const now=new Date(augsburgSite.fetchedAt);
const url="https://maps.ionity.eu/fixture/augsburg-ost";
const update={evseId:"DE*IOY*E211003",powerKW:350,state:"available",label:"Frei",url,live:true,publishedAt:null};
const result={key:"s0",choice:0,web:null,updates:[update]};

// From the signed six-point selection through the real request serializer,
// hosted response validator and receipt reader. Only SQL and HTTP are simulated.
async function replay(number:string, decisions:unknown[], conflict=false) {
  const anchor=augsburgRows.find(r=>r.number===number)!.location;
  const inputs:string[]=[];
  let payload="", checked:unknown;
  const pool={query:(sql:string,args:unknown[])=>{
    if (sql.includes("RETURNING receipt_key")) return Promise.resolve({rowCount:1,rows:[{key:"one"}]});
    if (sql.includes("register_quarantine_key_conflict")) {
      checked=args[1];
      return Promise.resolve({rowCount:conflict ? 0 : 1});
    }
    if (sql.includes("normalized_charging_locations")) return Promise.resolve({rows:augsburgRows});
    if (sql.includes("SET payload")) payload=String(args[0]);
    return Promise.resolve({});
  }} as unknown as Pool;
  await publishPreferredSites(pool,{providerId:"preferred_sources",projectionId:"test",receiptKey:"round",
    deadline:+now+15000,sites:[{anchor,key:"one"}]},{
    alternatives:(rows,brand)=>alternatives(rows,brand,augsburgPage()),
    reserve:()=>Promise.resolve(true),
    research:(sites,signal)=>researchSites(sites,signal,"fake-key",(_,init)=>{
      const request=JSON.parse(typeof init?.body==="string" ? init.body : "") as {input:string};
      inputs.push(request.input);
      return Promise.resolve(Response.json({status:"completed",output:[
        {type:"web_search_call",status:"completed",action:{type:"open_page",url}},
        {type:"message",status:"completed",role:"assistant",content:[
          {type:"output_text",text:JSON.stringify({sites:decisions})}]},
      ]}));
    },undefined,()=>+now),
  },now,()=>now,e=>{throw e;});
  assert.deepEqual(checked,augsburgSite.points.map(p=>p.evseKey));
  const reply=(JSON.parse(payload) as {one:Record<string,unknown>}).one;
  const before:AvailabilityRow={
    id:"candidate",operatorName:"IONITY GmbH",total:6,knownAvailable:3,knownUnavailable:2,
    researchPoints:augsburgRows.map(r=>r.id),observedAt:now,staleReportAt:null,voltage800:0,reported800:0,
    swissObservedAt:null,swissEVSEKey:null,refreshSiteIds:[],powerGroupSiteIds:[],siteRefreshPending:false,
    siteRetryAt:null,missingStatusSiteIds:[],refreshProviders:[],unresolvedProviders:[],unresolvedSwissEVSEKeys:[],
    unresolvedSiteIds:[],unresolvedSitePending:false,
  };
  return {inputs,reply,read:(row=before)=>reviewedReading(row,reply,now,300,true) ?? row,before};
}

void test("IONITY Augsburg Ost sends the missing EVSE with either register anchor and accepts only its live status",async()=>{
  for (const number of ["0","51c"]) {
    for (const available of [true,false]) {
      const updates=available ? [update] : [{...update,state:"unavailable",label:"Belegt"}];
      const {inputs,read,before}=await replay(number,[{...result,updates}]);
      assert.equal(inputs.length,1);
      const input=inputs[0]!;
      assert.match(input,/"pointUpdatesOnly":true/u);
      assert.match(input,/"serviceArea":"Augsburg Ost"/u);
      assert.match(input,/"houseNumber":"51c"/u);
      assert.match(input,/"free":3,"blocked":2,"unknown":1/u);
      assert.match(input,/"searchId":"DE\*IOY\*E211003"/u);
      assert.doesNotMatch(input,/coLocatedAddresses|latitude|longitude|sourceRecordId|anchor|projectionId/u);
      const row=read();
      assert.deepEqual([row.total,row.knownAvailable,row.knownUnavailable,row.researchURL],
        available ? [6,4,2,url] : [6,3,3,url]);
      const other={...before,researchPoints:augsburgRows.map(r=>"other-"+r.id)};
      assert.equal(read(other),other);
    }
  }
});

void test("Augsburg Ost retains the five reports if the missing ID cannot be verified",async()=>{
  const mismatches=[
    [],[{...result,updates:[{...update,evseId:"DE*IOY*E211002"}]}],
    [{...result,updates:[{...update,evseId:"DE*IOY*E211007"}]}],
    [{...result,updates:[{...update,powerKW:400,equipment:"CCS 400 kW"}]}],
    [{...result,updates:[{...update,publishedAt:new Date(+now-61_000).toISOString()}]}],
    [{key:"s0",choice:null,updates:[],web:{url,free:4,total:6,label:"4/6 frei",live:true,publishedAt:null,
      streetAddress:"Mühlhauser Str. 51c",city:"Augsburg",postalCode:"86169",groups:[]}}],
  ];
  for (const decisions of mismatches) {
    const {inputs,read,before,reply}=await replay("0",decisions);
    assert.equal(inputs.length,1);
    assert.deepEqual(reply,{});
    assert.equal(read(),before);
  }
  assert.deepEqual((await replay("51c",[result],true)).inputs,[]);
});
