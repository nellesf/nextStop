import assert from "node:assert/strict";
import test from "node:test";

import { researchLimits, researchSites } from "../../src/providers/preferred-sources/openai.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";

const jet: ResearchSite = {
  key: "s0", brand: "jet", street: "Lochfelbenstraße", houseNumber: "39",
  postalCode: "89312", city: "Günzburg", powerKW: Array<number>(8).fill(300), options:[],
};
const page = "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39";
const web = {url:page,operatorLabel:"JET",free:6,total:8,streetAddress:"Lochfelbenstr. 39",city:"Günzburg",postalCode:"89312",
  label:"6/8 frei",publishedAt:null,live:true,groups:[]};
const claim = {key:jet.key,choice:null,web,updates:[]};
const testKey = "test-key-not-for-network";

function envelope(sites: unknown[], sources: string[] = [page], citations: string[] = []) {
  return { status: "completed", output: [
    { type: "web_search_call", status: "completed",
      action: { type: "open_page", url:sources[0] } },
    { type: "message", status: "completed", role: "assistant", content: [
      { type: "output_text", text: JSON.stringify({ sites }),
        annotations: citations.map(url => ({ type: "url_citation", url })) },
    ] },
  ] };
}

function research(response: Response, sites: ResearchSite[] = [jet]) {
  return researchSites(sites, new AbortController().signal, testKey, () => Promise.resolve(response));
}

void test("one bounded web search request for all seven operators, public station fields and preferred domains", async () => {
  const brands: ResearchSite["brand"][] = ["jet", "ewe", "enbw", "ionity", "aral", "shell", "allego"];
  const sites = brands.map((brand, i) => ({ ...jet, key: "s" + i, brand, route: "private-trip", id: "database-id", registerKeys: ["do-not-send"] }));
  const requests: Request[] = [];
  const proposals = await researchSites(sites, new AbortController().signal, testKey, (url, init) => {
    requests.push(new Request(url, init));
    return Promise.resolve(Response.json(envelope([claim])));
  },undefined,()=>Date.parse("2026-12-21T07:30:00Z"));
  assert.equal(proposals[0]?.web?.free,6);
  assert.equal(proposals[0]?.web?.url,page);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.get("authorization"), `Bearer ${testKey}`);
  const text = await request.text();
  assert.doesNotMatch(text, /private-trip|database-id|test-key-not-for-network|do-not-send/u);
  const body = JSON.parse(text) as {
    input: string; store: boolean; model: string; reasoning: { effort: string };
    max_output_tokens: number; max_tool_calls: number;
    tools: unknown[]; include: string[]; text: { format: { strict: boolean; type: string } };
  };
  assert.equal(body.store, false);
  assert.equal(body.model, "gpt-6.3-astra");
  assert.equal(body.reasoning.effort, "low");
  assert.equal(body.max_tool_calls, 12);
  assert.equal(body.max_output_tokens, 8192);
  assert.equal(body.text.format.strict, true);
  assert.equal(body.text.format.type, "json_schema");
  assert.deepEqual(body.include, ["web_search_call.action.sources"]);
  assert.deepEqual(body.tools, [{
    type: "web_search", search_context_size: "medium", external_web_access: true,
  }]);
  assert.match(body.input,/www\.ionity\.eu/u);
  assert.match(text,/open_page/u);
  assert.match(text,/Open every supplied hint URL first/u);
  assert.match(text,/Start with JET/u);
  assert.match(text,/Ladestation \(x\/y\)/u);
  assert.match(text,/Never estimate/u);
  assert.match(text,/Request time \(UTC\): 2026-12-21T07:30:00.000Z/u);
  assert.match(text,/Maximum snapshot age: 60 seconds/u);
  assert.match(text,/"tool_choice":"required"/u);
  assert.doesNotMatch(text,/allowed_domains/u);
  assert.deepEqual((JSON.parse(body.input) as { sites: unknown[] }).sites,
    brands.map((brand, i) => ({ ...jet, brand, key: "s" + i, ...(brand==="jet" && {hint:page}) })));
});

void test("only the public station pin and validated change times supplement the station request",async()=>{
  const pin={latitude:48.411614,longitude:10.914898,device:"private-driver"};
  const station={...jet,stationPin:pin,driverPosition:pin,reviewedStationURL:"https://example.org/private-link",
    evidence:[{evseId:"DEIOYE211003",powerKW:350,statusChangedAt:"private-string"}]};
  let input="";
  await researchSites([station],new AbortController().signal,testKey,(_,init)=>{
    input=typeof init?.body==="string" ? init.body : "";
    return Promise.resolve(Response.json(envelope([])));
  });
  assert.match(input,/stationPin/u);
  assert.doesNotMatch(input,/private-driver|driverPosition|private-link|private-string/u);
});

void test("optional change times cannot displace a batch of unknown IDs past the input limit",async()=>{
  const evidence=Array.from({length:400},(_,i)=>({evseId:"DEIOYE"+(210000+i),powerKW:350,state:"unknown" as const,
    statusChangedAt:"2026-12-21T13:00:00.000Z"}));
  let input="";
  await researchSites([{...jet,evidence}],new AbortController().signal,testKey,(_,init)=>{
    const data=JSON.parse(typeof init?.body==="string" ? init.body : "") as {input:string};
    input=data.input;
    return Promise.resolve(Response.json(envelope([])));
  });
  assert.ok(Buffer.byteLength(input)<=researchLimits.inputBytes);
  assert.match(input,/DEIOYE210399/u);
  assert.doesNotMatch(input,/statusChangedAt/u);
});

void test("links alone and search snippets cannot determine live occupancy", async () => {
  const hints=envelope([claim],[],[page]);
  assert.deepEqual(await research(Response.json(hints)),[]);
  assert.deepEqual(await research(Response.json(envelope([{...claim,web:null}]))),[]);
  assert.equal((await research(Response.json(envelope([claim],[page+"/?utm_source=chatgpt.com"]))))[0]?.web?.url,page);
  const old=new Date(Date.now()-120_000).toISOString();
  for (const change of [{publishedAt:old},{publishedAt:"yesterday"},{publishedAt:new Date(Date.now()+60_000).toISOString()},
    {postalCode:"12345"},{streetAddress:"Lochfelbenstraße 19"},{label:"5/8 frei"},{label:"6/8 nicht frei"},{label:"8 plugs"}]) {
    assert.deepEqual(await research(Response.json(envelope([{...claim,web:{...web,...change}}]))),[]);
  }
});

void test("an opened live count must be recent and clearly name the free fraction", async () => {
  const now = Date.parse("2026-12-21T07:30:00Z");
  const attempt = (age: number, label = "6 von 8 verfügbar") => researchSites(
    [jet], new AbortController().signal, testKey, () => Promise.resolve(Response.json(envelope([
      {...claim, web: {...web, label, publishedAt: new Date(now - age).toISOString()}},
    ]))), undefined, () => now);
  assert.equal((await attempt(60_000))[0]?.web?.free, 6);
  assert.deepEqual(await attempt(60_001), []);
  assert.deepEqual(await attempt(1_000, "6 belegt, 8 frei"), []);
});

void test("model can select only an offered complete alternative",async ()=>{
  const option={operator:"JET",address:"Lochfelbenstr. 39",postalCode:"89312",city:"Günzburg",
    meters:0,powerKW:jet.powerKW,free:7,blocked:1,unknown:0};
  const proposed={key:"s0",choice:0,web:null,updates:[]};
  const choose=(choice:unknown,unknown=0)=>research(Response.json(envelope([{...proposed,choice}],[])),
    [{...jet,options:[{...option,unknown}]}]);
  assert.deepEqual(await choose(0),[{key:"s0",choice:0}]);
  for (const bad of [1,-1,1.5,"0",null]) assert.deepEqual(await choose(bad),[]);
  assert.deepEqual(await choose(0,1),[]);
});

void test("a complete inventory needs only an identity decision even with a district suffix",async()=>{
  const site:ResearchSite={...jet,brand:"enbw",city:"Giesen",operator:"EnBW mobility+ AG und Co.KG",
    street:"Vor dem Kampe",houseNumber:"1",postalCode:"31180",powerKW:[100,100,150,150,150,150,400,400],
    options:[{operator:"ENBW",address:"Vor dem Kampe 1",city:"Giesen-Hasede",postalCode:"31180",
      meters:54,powerKW:[100,100,150,150,150,150,400,400],free:6,blocked:2,unknown:0}]};
  let request="";
  const model=await researchSites([site],new AbortController().signal,testKey,(_,init)=>{
    request=typeof init?.body==="string" ? init.body : "";
    return Promise.resolve(Response.json({status:"completed",output:envelope([{key:"s0",choice:0}]).output.slice(1)}));
  });
  assert.deepEqual(model,[{key:"s0",choice:0}]);
  const data=JSON.parse(request) as {
    model:string; reasoning:{effort:string}; text:{format:{name:string}}; tool_choice:string; input:string;
  };
  assert.equal(data.model,"gpt-6.3-astra");
  assert.equal(data.reasoning.effort,"low");
  assert.equal(data.tool_choice,"auto");
  assert.equal(data.text.format.name,"operator_matches");
  assert.match(data.input,/"assignmentOnly":true/u);
  for (const choice of [null,1,false]) {
    assert.deepEqual(await research(Response.json(envelope([{key:"s0",choice}])),[site]),[]);
  }
  assert.deepEqual(await research(Response.json(envelope([{key:"s0",choice:0}])),[site,{...jet,key:"s1"}]),[]);
  assert.deepEqual(await research(Response.json(envelope([claim])),[{...jet,options:site.options}]),[]);
});

void test("a crowdsourced operability counter cannot certify vacancies or repair an individual status",async()=>{
  const base="https://www.goingelectric.de/stromtankstellen/Deutschland/Schweitenkirchen/Shell-Tankstelle-Robert-Koch-Strasse-1/97719/";
  const evseId="DETNMEGL49012206011";
  const site:ResearchSite={...jet,brand:"shell",city:"Schweitenkirchen",street:"Robert-Koch-Str.",houseNumber:"1",
    postalCode:"85301",register:[{evseId,powerKW:300}]};
  for (const url of [base,base.replace("www.","")]) {
    const result={...web,url,operatorLabel:"Shell Recharge",free:8,label:"8/8 verfügbar",
      city:site.city,streetAddress:"Robert-Koch-Str. 1",postalCode:site.postalCode};
    const update={evseId,powerKW:300,url,live:true,publishedAt:null,state:"available",label:"verfügbar",equipment:null};
    for (const row of [{...claim,web:result},{...claim,web:null,updates:[update]}]) {
      assert.deepEqual(await research(Response.json(envelope([row],[url])),[site]),[]);
    }
  }
});

void test("discards invented, conflicting, mixed-brand and uncorroborated discoveries", async () => {
  for (const url of [
    "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/l/guenzburg/lochfelbenstrasse-39/12",
    "https://www.jet.de.invalid/tankstellen/guenzburg/lochfelbenstrasse-39", "https://user@www.jet.de/path",
    "https://www.jet.de:8443/path", "http://www.jet.de/path", page + "#hash", page + "?token=bad",
    "https://www.jet.de/", "https://www.jet.de/abc/../path", "https://127.0.0.1/local",
  ]) {
    assert.deepEqual(await research(Response.json(envelope([{ ...claim, web:{ ...web,url } }], [url]))), [], url);
  }
  for (const rows of [
    [{ ...claim, key: "s9" }], [claim, { ...claim, web:{ ...web,free: 4 } }], [{ ...claim, web:{ ...web,free: -1 } }],
    [{ ...claim, web:{ ...web,total: 7 } }], [{ ...claim, web:{ ...web,free: 9 } }], [{ ...claim, web:{ ...web,free: 4.5 } }],
    [{ ...claim, web:{ ...web,free: "6" } }], [{ ...claim, web:{ ...web,total: null } }], [claim, { ...claim, key: "s1" }],
  ]) assert.deepEqual(await research(Response.json(envelope(rows))), []);
  assert.deepEqual(await research(Response.json(envelope([claim], [page + "0"]))), []);
  assert.deepEqual(await research(Response.json(envelope([claim], []))), []);
});

void test("refusals, truncated output, redirects, HTTP and transport failures fail closed without retries", async () => {
  const valid = envelope([claim]);
  for (const response of [
    Response.json({ ...valid, status: "incomplete" }), Response.json({ ...valid, error: { code: "error" } }),
    Response.json({ ...valid, output: valid.output.concat(valid.output) }),
    Response.json({ status: "completed", output: [{ type: "message", role: "assistant", status: "completed",
      content: [{ type: "refusal" }] }] }),
    new Response("{", { headers: { "content-type": "application/json" } }),
    Response.redirect(page), new Response(JSON.stringify(valid)),
    Response.json(valid, { status: 429 }),
    Response.json(valid, { headers: { "content-length": String(researchLimits.responseBytes + 1) } }),
    Response.json({ ...valid, padding: "ü".repeat(researchLimits.responseBytes / 2) }),
  ]) assert.deepEqual(await research(response), []);
  let calls = 0;
  assert.deepEqual(await researchSites([jet], new AbortController().signal, testKey, () => {
    calls++;
    throw new Error(testKey);
  }), []);
  assert.equal(calls, 1);
});

void test("no spend for cancelled, disabled, oversize or ambiguous input, caller cancellation also stops reading", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetcher: typeof fetch = () => {
    calls++;
    return Promise.resolve(Response.json(envelope([claim])));
  };
  for (const sites of [
    [], [jet, jet], Array.from({ length: 21 }, (_, i) => ({ ...jet, key: "s" + i })),
    [{ ...jet, street: "ü".repeat(researchLimits.inputBytes) }], [{ ...jet, key: "user-identity" }],
    [{ ...jet, powerKW: [NaN] }], [{ ...jet, postalCode: "unknown" }],
  ]) assert.deepEqual(await researchSites(sites, controller.signal, testKey, fetcher), []);
  assert.deepEqual(await researchSites([jet], controller.signal, "", fetcher), []);
  assert.deepEqual(await researchSites([jet], AbortSignal.abort(), testKey, fetcher), []);
  assert.equal(calls, 0);
  let aborted = false;
  assert.deepEqual(await researchSites([jet], controller.signal, testKey, (url, init) => {
    controller.abort();
    aborted = init?.signal?.aborted === true;
    return fetcher(url, init);
  }), []);
  assert.equal(aborted, true);
  assert.equal(calls, 1);
});

void test("hosted review can use a spare 55 seconds but cannot outlive the worker or publication reserve", async t => {
  const deadlines:number[]=[];
  let model = new AbortController();
  t.mock.method(AbortSignal,"timeout",(milliseconds:number)=>{
    deadlines.push(milliseconds);
    return model.signal;
  });
  for (const limit of ["none","worker","model"]) {
    model = new AbortController();
    const worker = new AbortController();
    const outcomes:string[]=[];
    let now = Date.parse("2026-12-21T07:30:00Z");
    const result = await researchSites([jet],worker.signal,testKey,()=>{
      now += limit==="model" ? 59_000 : 55_000;
      if (limit==="worker") worker.abort();
      if (limit==="model") model.abort();
      return Promise.resolve(Response.json(envelope([claim])));
    }, event=>outcomes.push(event.outcome),()=>now);
    assert.deepEqual(outcomes,limit==="none" ? ["completed"] : ["timeout"]);
    assert.deepEqual(result.map(r=>r.web?.free),limit==="none" ? [6] : []);
  }
  assert.deepEqual(deadlines,[59_000,59_000,59_000]);
});

void test("pilot diagnostics disclose only fixed outcomes and numeric usage even on provider failures", async () => {
  const events:unknown[] = [];
  const attempt = (fetcher:typeof fetch) => researchSites([jet],new AbortController().signal,testKey,fetcher, event=>events.push(event));
  await attempt(() => Promise.resolve(Response.json({...envelope([claim]),usage:{input_tokens:1250,output_tokens:42,detail:testKey}})));
  await attempt(() => Promise.resolve(Response.json({error:testKey},{status:401})));
  await attempt(() => Promise.reject(new Error(testKey)));
  assert.deepEqual(events, [
    {outcome:"completed",httpStatus:200,webCalls:1,inputTokens:1250,outputTokens:42,
      searchCalls:0,openCalls:1,findCalls:0,commentaryMessages:0,answerMessages:1,
      hintedSites:1,openedHints:1,missingActionURL:0,
      rejectedCitationMissing:0,rejectedCitationWrongStation:0,rejectedCitationMismatch:0,
      rejectedOperator:0,rejectedCount:0,rejectedLabel:0,rejectedGroups:0,rejectedIncompleteOption:0,
      rawRows:1,invalidOutput:0,rejectedChoice:0,rejectedCitation:0,rejectedFreshness:0,
      rejectedAddress:0,rejectedStation:0,rejectedUpdates:0,rejectedConflict:0},
    {outcome:"rejected",httpStatus:401},
    {outcome:"failed"},
  ]);
});

async function diagnose(payload: unknown) {
  const events: unknown[] = [];
  const result = await researchSites([jet],new AbortController().signal,testKey,
    () => Promise.resolve(Response.json(payload)), event => events.push(event));
  assert.equal(events.length,1);
  assert.doesNotMatch(JSON.stringify(events),/guenzburg|Lochfelben|test-key|https:|private-text/u);
  return {result, event:events[0] as Record<string,unknown>};
}

void test("only explicit interim commentary is ignored and exactly one final answer is required", async () => {
  const [opened,answer] = envelope([claim]).output;
  const interim = {type:"message",role:"assistant",status:"completed",phase:"commentary",
    content:[{type:"output_text",text:"private-text"}]};
  const final = {...answer,phase:"final_answer"};
  const attempt = (...output:unknown[]) => diagnose({status:"completed",output});
  const valid = await attempt(interim,opened,interim,final);
  assert.equal(valid.result[0]?.web?.free,6);
  assert.equal(valid.event.commentaryMessages,2);
  assert.equal(valid.event.answerMessages,1);
  assert.equal(valid.event.openCalls,1);
  assert.equal(valid.event.rawRows,1);
  for (const items of [
    [opened,interim], [opened,final,final], [opened,answer,final],
    [{...interim,phase:undefined},opened,final], [opened,{...final,phase:"commentary"}],
    [opened,{...final,content:[{type:"refusal"}]}], [opened,{...final,content:interim.content}],
  ]) {
    const bad=await attempt(...items);
    assert.deepEqual(bad.result,[]);
    assert.equal(bad.event.invalidOutput,1);
  }
});

void test("diagnostics distinguish search hits, page opens, find actions and empty decisions",async()=>{
  const [,answer]=envelope([claim],[page],[page]).output;
  const query={type:"web_search_call",status:"completed",action:{type:"search",sources:[{url:page}]}};
  const find={type:"web_search_call",status:"completed",action:{type:"find_in_page",url:page}};
  const hit=await diagnose({status:"completed",output:[query,answer]});
  assert.deepEqual(hit.result,[]);
  assert.equal(hit.event.searchCalls,1);
  assert.equal(hit.event.openCalls,0);
  assert.equal(hit.event.findCalls,0);
  assert.equal(hit.event.rawRows,1);
  assert.equal(hit.event.rejectedCitation,1);
  const valid=await diagnose({status:"completed",output:[query,find,answer]});
  assert.equal(valid.result[0]?.web?.url,page);
  assert.equal(valid.event.findCalls,1);
  assert.equal(valid.event.rejectedCitation,0);
  const empty=await diagnose(envelope([]));
  assert.equal(empty.event.rawRows,0);
  assert.equal(empty.event.invalidOutput,0);
  assert.equal(empty.event.outcome,"unresolved");
});

void test("rejection counters distinguish failed checks without exposing response content",async()=>{
  const cases:[string,unknown[]][]=[
    ["rejectedChoice",[{...claim,choice:23}]],
    ["rejectedConflict",[claim,claim]],
    ["rejectedStation",[{...claim,web:{...web,label:"5/8 frei"}}]],
    ["rejectedUpdates",[{...claim,web:null,updates:[{...web,evseId:"unknown"}]}]],
    ["rejectedCitation",[{...claim,web:{...web,url:page+"0"}}]],
    ["rejectedFreshness",[{...claim,web:{...web,live:false}}]],
    ["rejectedAddress",[{...claim,web:{...web,streetAddress:"private-text"}}]],
  ];
  for (const [field,rows] of cases) {
    const {result,event}=await diagnose(envelope(rows));
    assert.deepEqual(result,[]);
    assert.equal(event[field],1,field);
    assert.equal(event.rawRows,rows.length);
    assert.equal(event.invalidOutput,0);
    for(const [key,value] of Object.entries(event)) {
      if(key!=="outcome") assert.equal(typeof value,"number",key);
    }
  }
});

void test("HTTP 429 distinguishes billing from throttling without logging provider messages or retrying", async () => {
  const events:unknown[] = [];
  let calls = 0;
  for (const body of [
    {error:{code:"insufficient_quota",message:testKey}},
    {error:{code:"rate_limit_exceeded",message:testKey}},
    {error:{code:testKey,type:testKey,message:testKey}},
    envelope([claim]),
  ]) {
    const result = await researchSites([jet],new AbortController().signal,testKey,() => {
      calls++;
      return Promise.resolve(Response.json(body,{status:429}));
    }, event => events.push(event));
    assert.deepEqual(result,[]);
  }
  assert.equal(calls,4);
  assert.deepEqual(events,["quota","rate_limit","unclassified","unclassified"].map(rejection =>
    ({outcome:"rejected",httpStatus:429,rejection})));
});

void test("Friedberg can use an opened third party page for a single unknown public ID", async () => {
  const url="https://www.ladestopp.de/ladestation/friedberg/DE%2AIOY%2AE217907";
  const point={evseId:"DEIOYE217907",powerKW:350,state:"unknown" as const};
  const site:ResearchSite={...jet,brand:"ionity",street:"Winterbruckenweg",houseNumber:"66",city:"Friedberg",
    postalCode:"86316",powerKW:[350,400],register:[point]};
  const update={...point,url,evseId:"DE*IOY*E217907",state:"available",label:"Verfügbar",
    live:true,publishedAt:null,equipment:null};
  const attempt=(updates:unknown[],opened=[url])=>research(Response.json(envelope([
    {key:"s0",web:null,choice:null,updates}],opened)),[site]);
  const result=await attempt([update]);
  assert.equal(result[0]?.updates?.[0]?.evseId,point.evseId);
  assert.equal(result[0]?.updates?.[0]?.url,url);
  assert.deepEqual(await attempt([update],[]),[]);
  assert.deepEqual(await attempt([update,update]),[]);
  for (const diff of [{evseId:"DE*IOY*E217999"},{state:"unavailable"},{label:"Nicht verfügbar"},
    {powerKW:200},{publishedAt:"2026-01-01T00:00:00Z"},{live:false}]) {
    assert.deepEqual(await attempt([{...update,...diff}]),[]);
  }
  assert.equal((await attempt([{...update,powerKW:200,equipment:"CCS 200 kW"}]))[0]?.updates?.[0]?.powerKW,200);
});

void test("a third-party aggregate distinguishes charging operators at the same address",async()=>{
  const url="https://app.pumpapp.co/de/park/123";
  const attempt=(operatorLabel:unknown)=>research(Response.json(envelope([
    {...claim,web:{...web,url,operatorLabel}}],[url])));
  assert.equal((await attempt("JET Tankstellen Deutschland GmbH"))[0]?.web?.free,6);
  for (const label of [undefined, "", "Shell", "JET / IONITY", "easyjet"]) {
    assert.deepEqual(await attempt(label),[]);
  }
});

void test("a changed capacity needs a complete current breakdown by CCS rating",async()=>{
  const url="https://app.pumpapp.co/de/ladestation-jet-guenzburg/123";
  const group={powerKW:300,total:4,free:2,equipment:"CCS 300 kW",label:"2/4 frei"};
  const changed={...web,url,total:4,free:2,label:"2 von 4 frei",groups:[group]};
  const attempt=(groups:unknown[])=>research(Response.json(envelope([{...claim,web:{...changed,groups}}],[url])));
  assert.deepEqual((await attempt([group]))[0]?.web?.groups,[{powerKW:300,total:4,free:2}]);
  for(const rows of [[],[group,group],[{...group,equipment:"AC 300 kW"}],[{...group,free:3}],
    [{...group,total:3}],[{...group,equipment:"CCS 350 kW"}]]) assert.deepEqual(await attempt(rows),[]);
});

void test("station facts include only validated public IDs, never internal DB IDs or raw observations",async()=>{
  const evseId="DEIOYE123456";
  const site={...jet,register:[{evseId,powerKW:300,uuid:"private-row",native:"opaque"}]};
  let body="";
  const send=(evseId:string)=>researchSites([{...site,register:[{...site.register[0]!,evseId}]}],
    new AbortController().signal,testKey,(_,init)=>{body=typeof init?.body==="string" ? init.body : "";return Promise.resolve(Response.json(envelope([])));});
  await send(evseId);
  assert.match(body,/DEIOYE123456/u);
  assert.doesNotMatch(body,/private-row|opaque/u);
  body="";
  await send("unverified local ID");
  assert.equal(body,"");
});

void test("hosted counter accepts an isolated spelling and a same-number Shell redirect, never a neighbour",async()=>{
  const url="https://find.shell.com/de/fuel/10025062-laatzen-gleidingen-oessel/de_DE";
  const short="https://find.shell.com/de/fuel/10025062";
  const powerKW=[360,360,360,360];
  const option={operator:"Shell Deutschland GmbH",address:"Oesseler Str. 15a",postalCode:"30880",city:"Laatzen",
    meters:2,powerKW,free:2,blocked:0,unknown:2,
    outlets:["11","12","21","22"].map(n=>({evseId:"DETNMEGL490113470"+n,powerKW:360}))};
  const site:ResearchSite={...jet,brand:"shell",street:"Oesselser Str.",houseNumber:"15A",city:"Laatzen/Gleidingen",
    postalCode:"30880",powerKW,options:[option]};
  const counter={...web,operatorLabel:"Shell Recharge",url,free:4,total:4,label:"360 kW 4/4 verfügbar",streetAddress:"OESSELER STR. 15A",
    city:"LAATZEN / GLEIDINGEN",postalCode:"30880"};
  const attempt=(data:Partial<ResearchSite>={},change:Partial<typeof counter>={},open=short)=>
    research(Response.json(envelope([{...claim,web:{...counter,...change}}],[open])),[{...site,...data}]);
  assert.equal((await attempt())[0]?.web?.url,short);
  assert.equal((await attempt({}, {url:short},url))[0]?.web?.url,url);
  assert.deepEqual(await attempt({}, {},short+"1"),[]);
  assert.deepEqual(await attempt({stationNumber:"10025545"}),[]);
  assert.deepEqual(await attempt({}, {streetAddress:"Oesseler Str. 15b"}),[]);
  assert.deepEqual(await attempt({houseNumber:"15b"}),[]);
  assert.deepEqual(await attempt({}, {label:"150 kW 4/4 verfügbar"}),[]);
  assert.deepEqual(await attempt({options:[option,option]}),[]);
  assert.deepEqual(await attempt({options:[{...option,meters:51}]}),[]);
  assert.deepEqual(await attempt({options:[]}),[]);
  const conflict=[{...claim,web:counter},{...claim,key:"s1",web:{...counter,url:short}}];
  assert.deepEqual(await research(Response.json(envelope(conflict,[url])),[site,{...site,key:"s1"}]),[]);
});

void test("hosted search receives usable public ID spellings for missing states and the matching evidence scope",async()=>{
  let body="";
  const outlets=["DEEWEE012904S0301","DETNMEGL49012206011"].map(evseId=>
    ({evseId,powerKW:300,state:"unknown" as const}));
  await researchSites([{...jet,evidence:outlets,options:[{operator:"JET",address:jet.street,city:jet.city,postalCode:jet.postalCode,
    meters:0,powerKW:jet.powerKW,reviewGroup:"reissued",free:7,blocked:1,unknown:0}]}],new AbortController().signal,testKey,
  (_,init)=>{body=typeof init?.body==="string" ? init.body : "";return Promise.resolve(Response.json(envelope([])));});
  assert.ok(body.includes("DE*EWE*E012904S03*01"));
  assert.ok(body.includes("DE*TNM*EGL49*01*2206*01*1"));
  assert.ok(body.includes("reissued"));
  assert.match(body,/"tool_choice":"auto"/u);
});

void test("JET binds a live report to the exact opened station, including the house number suffix",async()=>{
  const ingolstadt:ResearchSite={...jet,city:"Ingolstadt",street:"Am Hochfeldweg",houseNumber:"2a",
    postalCode:"85051",powerKW:[300,300,300,300]};
  const exact="https://www.jet.de/tankstellen/ingolstadt/am-hochfeldweg-2a",spaced=exact.slice(0,-1)+"-a";
  const counter={...web,url:exact,city:ingolstadt.city,postalCode:ingolstadt.postalCode,
    streetAddress:"Am Hochfeldweg 2a",label:"3 von 4 frei",free:3,total:4};
  async function attempt(url:string, opened:string, address=counter.streetAddress,houseNumber="2a") {
    const events:unknown[]=[];
    const result=await researchSites([{...ingolstadt,houseNumber}],new AbortController().signal,testKey,
      ()=>Promise.resolve(Response.json(envelope([{...claim,web:{...counter,url,streetAddress:address}}],[opened]))),
      e=>events.push(e));
    assert.doesNotMatch(JSON.stringify(events),/ingolstadt|hochfeldweg|https:/iu);
    return {result,stats:events[0] as Record<string,unknown>};
  }
  for(const [url,opened] of [[exact,exact],[exact,spaced],[spaced,exact]] as const) {
    const {result,stats}=await attempt(url,opened,"Am Hochfeldweg 2 A");
    assert.equal(result[0]?.web?.url,opened);
    assert.equal(stats.openedHints,1);
    assert.equal(stats.rejectedCitation,0);
  }
  assert.equal((await attempt(exact,exact,undefined,"2 A")).result[0]?.web?.url,exact);
  for(const other of [exact.slice(0,-1),exact.slice(0,-1)+"b",exact.replace("ingolstadt","laupheim"),
    exact.replace("hochfeldweg","andererweg")]) {
    const {result,stats}=await attempt(other,other);
    assert.deepEqual(result,[]);
    assert.equal(stats.openedHints,0);
    assert.equal(stats.rejectedCitationWrongStation,1);
    assert.deepEqual((await attempt(exact,other)).result,[]);
    assert.deepEqual((await attempt(other,exact)).result,[]);
  }
  assert.deepEqual((await attempt(exact,exact,"Am Hochfeldweg 2b")).result,[]);
  for(const url of [exact.replace("www.",""),exact.replace("www.","news.")]) {
    assert.deepEqual((await attempt(url,url)).result,[]);
  }
  const missing=await attempt("",exact);
  assert.deepEqual(missing.result,[]);
  assert.equal(missing.stats.rejectedCitationMissing,1);
  const noActionURL=await attempt(exact,"");
  assert.deepEqual(noActionURL.result,[]);
  assert.equal(noActionURL.stats.missingActionURL,1);
  assert.equal(noActionURL.stats.rejectedCitationMismatch,1);
  assert.equal(noActionURL.stats.openedHints,0);
  for (const url of ["https://www.jet.de/tankstellen/ingolstadt",exact+"?token=unsafe",exact+"#section"]) {
    assert.deepEqual((await attempt(url,exact)).result,[]);
  }
});

void test("JET Laupheim maximum may repeat the counter but cannot establish a changed inventory",async()=>{
  const site:ResearchSite={...jet,city:"Laupheim",street:"Kässbohrerstr.",houseNumber:"2",postalCode:"88471",
    powerKW:Array<number>(8).fill(400)};
  const exact="https://www.jet.de/tankstellen/laupheim/kaessbohrerstrasse-2";
  const report={...web,url:exact,streetAddress:"Kässbohrerstraße 2",city:site.city,postalCode:site.postalCode,
    free:7,total:8,label:"7/8 frei"};
  const group={powerKW:400,equipment:"max. 400 kW",free:7,total:8,label:"7/8 frei"};
  async function attempt(change:Partial<typeof group>,url=exact,testSite=site) {
    const row={...claim,web:{...report,url,groups:[{...group,...change}]}};
    const events:unknown[]=[];
    const result=await researchSites([testSite],new AbortController().signal,testKey,
      ()=>Promise.resolve(Response.json(envelope([row],[url]))),event=>events.push(event));
    return {result,stats:events[0] as Record<string,unknown>};
  }
  const good=await attempt({});
  assert.equal(good.result[0]?.web?.free,7);
  assert.equal(good.result[0]?.web?.groups,undefined);
  for (const test of [{powerKW:300},{equipment:"max. 300 kW"},{free:6},{total:9},{label:"Ladestation (7/8)"},
    {label:"6/8 frei"},{equipment:"400 kW"}]) {
    const bad=await attempt(test);
    assert.deepEqual(bad.result,[]);
    assert.equal(bad.stats.rejectedGroups,1);
    assert.equal(bad.stats.rejectedStation,1);
  }
  assert.deepEqual((await attempt({},"https://example.org/station")).result,[]);
  assert.deepEqual((await attempt({},exact,{...site,powerKW:site.powerKW.slice(1)})).result,[]);
  assert.deepEqual((await attempt({},exact,{...site,powerKW:[300,...site.powerKW.slice(1)]})).result,[]);
});

void test("JET Laupheim allows only equivalent street slugs with a completed page action",async()=>{
  const site:ResearchSite={...jet,city:"Laupheim",street:"Kässbohrerstr.",houseNumber:"2",postalCode:"88471"};
  const exact="https://www.jet.de/tankstellen/laupheim/kaessbohrerstrasse-2";
  const short=exact.replace("strasse","str");
  const item={...claim,web:{...web,url:exact,streetAddress:"Kässbohrerstraße 2",city:site.city,postalCode:site.postalCode}};
  const attempt=(url:string,opened:string)=>research(Response.json(envelope([{...item,web:{...item.web,url}}],[opened])),[site]);
  assert.equal((await attempt(exact,exact))[0]?.web?.url,exact);
  assert.equal((await attempt(short,exact))[0]?.web?.url,exact);
  assert.equal((await attempt(exact,short))[0]?.web?.url,short);
  assert.deepEqual(await attempt(exact,exact+"a"),[]);
  assert.deepEqual(await research(Response.json(envelope([item],[],[exact])),[site]),[]);
  const otherSite={...site,key:"s1"};
  assert.deepEqual(await research(Response.json(envelope([item,
    {...item,key:"s1",web:{...item.web,url:short}}],[exact])),[site,otherSite]),[]);
});
