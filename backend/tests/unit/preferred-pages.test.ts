import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { directPageURL, jetURL, readVerifiedOperatorPage } from "../../src/providers/preferred-sources/pages.js";
import type { ResearchSite } from "../../src/providers/preferred-sources/types.js";

const now = () => new Date("2026-12-20T15:35:39.000Z");
const signal = new AbortController().signal;
const headers = { "content-type": "text/html; charset=UTF-8", date: now().toUTCString() };
const jet: ResearchSite = { key: "a", brand: "jet", street: "Lochfelbenstr.", houseNumber: "39",
  postalCode: "89312", city: "Günzburg", powerKW: Array<number>(8).fill(400) };
const url = "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39";
const proposal = { key: jet.key, url, free: 8, total: 8 };
const station = { "@type": "GasStation", brand: { name: "JET Tankstellen Deutschland GmbH" }, url,
  address: { addressLocality: "Günzburg", postalCode: "89312", streetAddress: "Lochfelbenstraße 39", addressCountry: "DE" } };
const label = '<h6 class="lable">';
const start = '</h6> </div> <div class="col-lg col-6"> <div class="value text-end">';
const widget = label + "Leistung" + start + "max. 400 kW</div>\n" +
  label + "Ladepunkte" + start + "6/8 frei</div>\n" +
  '<span class="service-label">Ladestation (6/8)</span>';
const metadata = '<script type="application/ld+json">' + JSON.stringify([station]) + "</script>";
const html = metadata + widget;

function jetPage(body: string, site = jet, init: ResponseInit = { headers }) {
  return readVerifiedOperatorPage(site, proposal, signal, () => Promise.resolve(new Response(body, init)), now);
}

void test("Günzburg derives the JET location URL and uses only the freshly read total and availability", async () => {
  assert.equal(jetURL(jet), url);
  assert.equal(jetURL({ ...jet, street: "Lochfelbenstraße" }), url);
  let request: Request | undefined;
  const status = await readVerifiedOperatorPage(jet, proposal, signal, (input, init) => {
    request = new Request(input, init);
    return Promise.resolve(new Response(html, { headers }));
  }, now);
  assert.equal(request?.url, url);
  assert.equal(request?.redirect, "error");
  assert.equal(request?.credentials, "omit");
  assert.equal(request?.cache, "no-store");
  assert.equal(request?.headers.get("authorization"), null);
  assert.deepEqual(status, { url, total: 8, free: 6, fetchedAt: now().toISOString(),
    contentHash: createHash("sha256").update(html).digest("hex") });
  assert.equal((await jetPage(html.replaceAll("6/8", "0/8")))?.free, 0);
});

void test("no transfer for cross-brand or non-location URLs, redirects, credentials or missing evidence", async () => {
  let calls = 0;
  const denied: typeof fetch = () => { calls++; return Promise.resolve(new Response(html, { headers })); };
  for (const candidate of [
    url.replace("https:", "http:"), url.replace("www.", ""), url.replace("jet.de", "jet.de.example.org"),
    url.replace("www.", "token@www."), url.replace("jet.de", "jet.de:443"), url + "/..", url + "?foo=bar",
    url + "#value", url + "/%2e%2e", url + "\n", url + "\\a", url.replace("guenzburg/", ""),
    "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen",
  ]) {
    assert.equal(await readVerifiedOperatorPage(jet, { ...proposal, url: candidate }, signal, denied, now), undefined);
  }
  for (const change of [{ key: "other" }, { street: "" }, { houseNumber: "" }, { postalCode: "999" },
    { powerKW: [] }, { powerKW: [150, 400] }, { powerKW: [NaN] }, { brand: "enbw" as const }]) {
    assert.equal(await readVerifiedOperatorPage({ ...jet, ...change }, proposal, signal, denied, now), undefined);
  }
  assert.equal(jetURL({ ...jet, city: "../guenzburg" }), undefined);
  assert.equal(jetURL({ ...jet, brand: "ewe" }), undefined);
  assert.equal(jetURL({ ...jet, powerKW: [150, 400] }), undefined);
  assert.equal(await readVerifiedOperatorPage(ewe,
    { ...proposal, key: ewe.key, url: "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen" }, signal, denied, now), undefined);
  assert.equal(await readVerifiedOperatorPage(shell, { ...shellProposal, url: shellProposal.url + "?token=bad" },
    signal, denied, now), undefined);
  assert.equal(calls, 0);
});

void test("JET refuses a mismatched site, incomplete inventory, mixed evidence or a changed page format", async () => {
  for (const change of [{ houseNumber: "38" }, { city: "Neu-Günzburg" }, { postalCode: "89311" },
    { street: "Neue Lochfelbenstr." }, { powerKW: [400, 400] }, { powerKW: Array<number>(8).fill(300) }]) {
    assert.equal(await jetPage(html, { ...jet, ...change }), undefined);
  }
  for (const body of [html.replace("JET Tankstellen", "Other"), html.replace("DE", "AT"),
    html.replace("guenzburg", "neu-guenzburg"), widget, metadata, html + metadata, html + widget,
    html.replace("6/8", "4/8"), html.replaceAll("6/8", "9/8"), html.replace("max. 400 kW", "400 kW"),
    html.replaceAll("6/8", "7/9"), html.replace("6/8 frei", "unbekannt"), html.replace("[{", "[invalid"),
    metadata + "<!--" + widget + "-->", metadata + "<script>" + widget + "</script>"]) {
    assert.equal(await jetPage(body), undefined);
  }
});

void test("unavailable, stale, oversized and invalid responses never fall back to model counts", async () => {
  for (const overrides of [{ date: "" }, { date: "not a date" }, { date: "Sun, 20 Dec 2026 15:10:01 GMT" },
    { date: "Sun, 20 Dec 2026 17:00:00 GMT" }, { age: "121" }, { age: "-1" }, { warning: "110 Response is stale" },
    { "content-length": "5000000" }, { "content-type": "application/json" }]) {
    assert.equal(await jetPage(html, jet, { headers: { ...headers, ...overrides } }), undefined);
  }
  assert.equal(await jetPage(html + "X".repeat(1_048_576)), undefined);
  assert.equal(await jetPage(html + "<!--".repeat(90_000)), undefined);
  assert.equal(await jetPage(html + "<script>".repeat(90_000)), undefined);
  const mismatched = new Response(html, { headers });
  Object.defineProperty(mismatched, "url", { value: url + "-other" });
  assert.equal(await readVerifiedOperatorPage(jet, proposal, signal, () => Promise.resolve(mismatched), now), undefined);
  assert.equal(mismatched.bodyUsed, true);
  for (const status of [206, 302, 404, 429, 500]) assert.equal(await jetPage(html, jet, { status, headers }), undefined);
  assert.equal(await readVerifiedOperatorPage(jet, proposal, signal, () => Promise.reject(new Error("network")), now), undefined);
  await assert.rejects(readVerifiedOperatorPage(jet, proposal, AbortSignal.abort(), fetch, now), { name: "AbortError" });
});

const ewe: ResearchSite = { key: "b", brand: "ewe", street: "Viehweg", houseNumber: "10",
  postalCode: "35781", city: "Weilburg", powerKW: [300, 300] };
const eweURL = "https://www.ewe-go.de/laden-unterwegs/ewe-go-ladestationen/l/weilburg/viehweg-10/4289197";
const address = { id: 4289197, name: "EWE Go Ladestation", city: "Weilburg", zip: "35781", country: "DE",
  streetAndNumber: "Viehweg 10" };
const connectors = [{ standard: "IEC_62196_T2_COMBO", powerType: "DC", maxPower: 300000 }];
const equipment = [{ uid: "first", status: "CHARGING", connectors }, { uid: "second", status: "AVAILABLE", connectors }];
const detail = { id: address.id, streetAndNumber: address.streetAndNumber, evData: [{ supplyEquipments: equipment }] };

function eweHTML(addresses = [address], details = [detail]) {
  const queries = [
    { queryKey: ["getAllLocations"], state: { data: addresses, status: "success", dataUpdatedAt: now().getTime() } },
    { queryKey: ["getDetailedLocations"], state: { data: details, status: "success", dataUpdatedAt: now().getTime() } },
  ];
  return "<script>window.__ubSfSsr=" + JSON.stringify({ renderedAt: now().toISOString(), state: { queries: { queries } } }) +
    "</script>";
}

function ewePage(body: string, site = ewe) {
  return readVerifiedOperatorPage(site, { ...proposal, key: ewe.key, url: eweURL }, signal,
    () => Promise.resolve(new Response(body, { headers })), now);
}

void test("EWE Go requires a fresh matching location and one status and CCS power per physical EVSE", async () => {
  const body = eweHTML();
  assert.equal((await ewePage(body))?.free, 1);
  assert.equal((await ewePage(body))?.total, 2);
  assert.equal((await ewePage(body))?.observedAt, now().toISOString());
  assert.equal(await ewePage(body, { ...ewe, powerKW: [150, 300] }), undefined);
  for (const invalid of [eweHTML([address, address]), eweHTML([address, { ...address, id: 123 }]), eweHTML([], [detail]),
    eweHTML([address], []), eweHTML([address], [detail, detail]), body.replace("EWE Go Ladestation", "Other"),
    body.replace("Weilburg", "Weilheim"), body.replaceAll("4289197", "123"), body.replace("second", "first"),
    body.replace("CHARGING", "UNKNOWN"), body.replace("IEC_62196_T2_COMBO", "CHADEMO"),
    body.replaceAll("300000", "150000"), body.replace("success", "error"),
    body.replace(now().toISOString(), "2025-01-01T00:00:00.000Z"), body.replaceAll(String(now().getTime()), "0")]) {
    assert.equal(await ewePage(invalid), undefined);
  }
});

const shell: ResearchSite = { key: "s1", brand: "shell", street: "Robert-Bosch-Straße", houseNumber: "10",
  postalCode: "89343", city: "Jettingen-Scheppach", powerKW: Array<number>(6).fill(300),
  registerKeys: ["DETNMEGL49011233021", "DE*TNM*EGL49*01*1233*03*1"] };
const path = "/de/fuel/10024964-jettingen-scheppach-robert";
const shellProposal = { key: shell.key, url: "https://find.shell.com" + path, free: 6, total: 9 };
const group = { type: "type_2_combo", max_power: "300.0", total: 6, available: 4, status: "available" };
const charging = {
  operator_name: ["Shell Recharge"], max_power: "300.0", connector_types: ["type_2_combo"], connector_data: [group],
  available_charging_points: 4, charging_points: 6, charging_point_availability: "unknown",
  availability_updated: "2026-12-20T15:35:10Z", evse_ids: ["111", "112", "113", "114", "115", "116"],
  ocpi_evse_ids: ["02*1", "03*1", "01*2", "03*2", "01*1", "02*2"].map(suffix => "DE*TNM*EGL49*01*1233*" + suffix),
};

function shellPage(overrides: Partial<typeof charging>, site = shell) {
  const location = { location_id: "10024964", site_status: "Active", country_code: "DE",
    formatted_address: "ROBERT-BOSCH-STR. 10, 89343, JETTINGEN-SCHEPPACH, DE", ev_charging: { ...charging, ...overrides } };
  const body = '<script data-page="app" type="application/json">' +
    JSON.stringify({ component: "pages/LocationPage", url: path, props: { location } }) + "</script>";
  return readVerifiedOperatorPage(site, shellProposal, signal, () => Promise.resolve(new Response(body, { headers })), now);
}

void test("Shell Jettingen checks station and CCS totals, timestamp and all known identifiers", async () => {
  const result = await shellPage({});
  assert.equal(result?.free, 4);
  assert.equal(result?.total, 6);
  assert.equal(result?.observedAt, "2026-12-20T15:35:10.000Z");
  assert.equal((await shellPage({ available_charging_points: 0,
    connector_data: [{ ...group, available: 0, status: "occupied" }] }))?.free, 0);
  for (const change of [{ registerKeys: ["DE*TNM*EGL49*01*1233*04*1"] }, { street: "Andere Straße" },
    { powerKW: Array<number>(9).fill(300) }, { powerKW: Array<number>(6).fill(150) }]) {
    assert.equal(await shellPage({}, { ...shell, ...change }), undefined);
  }
  for (const change of [{ connector_data: [group, group] }, { connector_data: [{ ...group, status: "unknown" }] },
    { max_power: "200.0" }, { charging_point_availability: "occupied" }, { available_charging_points: 3 },
    { availability_updated: "2026-12-19T15:35:10Z" }, { operator_name: ["Other"] }, { charging_points: 7 },
    { ocpi_evse_ids: [...charging.ocpi_evse_ids.slice(0, 5), "DETNMEGL49011233021"] },
    { evse_ids: [...charging.evse_ids.slice(0, 5), "111"] }]) {
    assert.equal(await shellPage(change), undefined);
  }
});

void test("Schweitenkirchen matches the Shell spelling STR without losing house number or street", async () => {
  const local: ResearchSite = { key: "s0", brand: "shell", street: "Robert-Koch-Str.", houseNumber: "1",
    postalCode: "85301", city: "Schweitenkirchen", powerKW: Array<number>(8).fill(300) };
  const path = "/de/fuel/10025545";
  assert.equal(directPageURL({...local,stationNumber:"10025545"}),"https://find.shell.com"+path);
  assert.equal(directPageURL({...local,stationNumber:"10025545/../12345678"}),undefined);
  assert.equal(directPageURL(local),undefined);
  const location = { location_id: "10025545", site_status: "Active", country_code: "DE",
    formatted_address: "ROBERT-KOCH-STR 1, 85301, SCHWEITENKIRCHEN, DE",
    ev_charging: { ...charging, available_charging_points: 6, charging_points: 8,
      connector_data: [{ ...group, available: 6, total: 8 }],
      evse_ids: Array.from({length:8},(_,i) => String(i+100)),
      ocpi_evse_ids: Array.from({length:8},(_,i) => "DE*TNM*EGL49*01*2206*0"+(1+Math.floor(i/2))+"*"+(1+i%2)) } };
  const body = '<script data-page="app" type="application/json">' +
    JSON.stringify({ component: "pages/LocationPage", url: path, props: { location } }) + "</script>";
  const check = (site: ResearchSite) => readVerifiedOperatorPage(site,
    { key: local.key, url: "https://find.shell.com" + path, free: null, total: null },
    signal, () => Promise.resolve(new Response(body, {headers})), now);
  assert.equal((await check({...local,stationNumber:"10025545"}))?.free,6);
  assert.equal(await check({...local,stationNumber:"10025544"}),undefined);
  assert.equal(await check({...local,houseNumber:"1a"}),undefined);
  assert.equal(await check({...local,street:"Robert-Koch-Weg"}),undefined);
});
