import assert from "node:assert/strict";
import test from "node:test";

import { researchLimits, researchSites } from "../../src/providers/preferred-sources/openai.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";

const jet: ResearchSite = {
  key: "s0", brand: "jet", street: "Lochfelbenstraße", houseNumber: "39",
  postalCode: "89312", city: "Günzburg", powerKW: Array<number>(8).fill(300), options:[],
};
const page = "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39";
const web = {url:page,free:6,total:8,streetAddress:"Lochfelbenstr. 39",city:"Günzburg",postalCode:"89312",
  label:"6/8 frei",publishedAt:null};
const claim = {key:jet.key,choice:null,web};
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

void test("one bounded web search request for all seven operators, only public station fields and scoped domains", async () => {
  const brands: ResearchSite["brand"][] = ["jet", "ewe", "enbw", "ionity", "aral", "shell", "allego"];
  const sites = brands.map((brand, i) => ({ ...jet, key: "s" + i, brand, route: "private-trip", id: "database-id", registerKeys: ["do-not-send"] }));
  const requests: Request[] = [];
  const proposals = await researchSites(sites, new AbortController().signal, testKey, (url, init) => {
    requests.push(new Request(url, init));
    return Promise.resolve(Response.json(envelope([claim])));
  });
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
    input: string; store: boolean; model: string; max_output_tokens: number; max_tool_calls: number;
    tools: unknown[]; include: string[]; text: { format: { strict: boolean; type: string } };
  };
  assert.equal(body.store, false);
  assert.equal(body.model, "gpt-6-luna");
  assert.equal(body.max_tool_calls, 6);
  assert.equal(body.max_output_tokens, 4096);
  assert.equal(body.text.format.strict, true);
  assert.equal(body.text.format.type, "json_schema");
  assert.deepEqual(body.include, ["web_search_call.action.sources"]);
  assert.deepEqual(body.tools, [{
    type: "web_search", search_context_size: "low", external_web_access: true,
    filters: { allowed_domains: [
      "www.jet.de", "www.ewe-go.de", "www.enbw.com", "www.ionity.eu", "maps.ionity.eu",
      "www.aral.de", "tankstelle.aral.de", "find.shell.com", "www.allego.eu",
    ] },
  }]);
  assert.deepEqual((JSON.parse(body.input) as { sites: unknown[] }).sites,
    brands.map((brand, i) => ({ ...jet, brand, key: "s" + i, ...(brand==="jet" && {hint:page}) })));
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
  const proposed={key:"s0",choice:0,web:null};
  const choose=(choice:unknown,unknown=0)=>research(Response.json(envelope([{...proposed,choice}],[])),
    [{...jet,options:[{...option,unknown}]}]);
  assert.deepEqual(await choose(0),[{key:"s0",choice:0}]);
  for (const bad of [1,-1,1.5,"0",null]) assert.deepEqual(await choose(bad),[]);
  assert.deepEqual(await choose(0,1),[]);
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
    [{ ...jet, street: "ü".repeat(researchLimits.inputBytes / 2) }], [{ ...jet, key: "user-identity" }],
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

void test("pilot diagnostics disclose only fixed outcomes and numeric usage even on provider failures", async () => {
  const events:unknown[] = [];
  const attempt = (fetcher:typeof fetch) => researchSites([jet],new AbortController().signal,testKey,fetcher, event=>events.push(event));
  await attempt(() => Promise.resolve(Response.json({...envelope([claim]),usage:{input_tokens:1250,output_tokens:42,detail:testKey}})));
  await attempt(() => Promise.resolve(Response.json({error:testKey},{status:401})));
  await attempt(() => Promise.reject(new Error(testKey)));
  assert.deepEqual(events, [
    {outcome:"completed",httpStatus:200,webCalls:1,inputTokens:1250,outputTokens:42},
    {outcome:"rejected",httpStatus:401},
    {outcome:"failed"},
  ]);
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
