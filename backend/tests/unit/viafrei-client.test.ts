import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { ViaFreiClient, type ViaFreiSite } from "../../src/providers/viafrei/client.js";
import { eroundInventoryHash } from "../../src/providers/viafrei/eround-directory.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";

const now = new Date("2026-12-09T10:00:00Z");
const lastReport = "2026-12-08T18:01:47.457Z";
const site: ViaFreiSite = { operator: "jet", latitude: 48.24160, longitude: 9.87474,
  postalCode: "88471", city: "Laupheim", address: "Kässbohrerstraße 2", total: 8 };
const jet = { siteId: "site-1246051", siteIds: ["site-1246051"], fromRegister: false, operator: "JET Strom",
  lat: 48.241485, lon: 9.874407, address: { street: "Kässbohrerstraße 2", number: null, city: "Laupheim", postcode: "88471" },
  connectors: [{ type: "CCS2", powerKw: 400, count: 8 }],
  status: { free: 7, occupied: 1, outOfOrder: 0, total: 8, observedAt: lastReport, stale: true } };
const jetAttribution = "Ladepunkt-Verfügbarkeit: Monta ApS via Mobilithek, CC0 1.0 " +
  "(https://mobilithek.info/offers/963870983660167168; Lizenz: CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/) · " +
  "Ladepunkte: Monta ApS via Mobilithek, Open Data (freie Nutzung) " +
  "(https://mobilithek.info/offers/963836072152719360; Lizenz: LICENSE_FREE_USE_OPEN_DATA, https://mobilithek.info/)";
const edriAttribution = "Ladepunkt-Verfügbarkeit: Ampeco Ltd. (EDRI) via Mobilithek, Open Data (freie Nutzung) " +
  "(https://mobilithek.info/offers/972842599324557312; Lizenz: LICENSE_FREE_USE_OPEN_DATA, https://mobilithek.info/) · " +
  "Ladepunkte: Ampeco Ltd. (EDRI) via Mobilithek, CC0 1.0 " +
  "(https://mobilithek.info/offers/972837891969273856; Lizenz: CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/)";
function result(sites: unknown[], attribution = jetAttribution) {
  return { radiusKm: 1, sites, attribution, license: "CC0 1.0, LICENSE_FREE_USE_OPEN_DATA" };
}
type Message = { id: number; method: string; params: { arguments: Record<string, unknown> } };
function mock(results: readonly unknown[], fetchedAt = now) {
  const requests: Message[] = [];
  let reads = 0;
  const fetcher: typeof fetch = (url, options) => {
    assert.equal(url, "https://mcp.viafrei.de/mcp");
    assert.equal(options?.redirect, "error");
    assert.equal(typeof options?.body, "string");
    const message = JSON.parse(options?.body as string) as Message;
    requests.push(message);
    if (message.method === "initialize") return Promise.resolve(Response.json({ jsonrpc: "2.0", id: message.id,
      result: { protocolVersion: "2025-03-26" } }, { headers: { "mcp-session-id": "test-session" } }));
    assert.equal(new Headers(options?.headers).get("mcp-session-id"), "test-session");
    if (message.method === "notifications/initialized") return Promise.resolve(new Response(null, { status: 202 }));
    const raw = results[reads++];
    if (typeof raw === "function") {
      assert.ok(options?.signal);
      return (raw as (attempt: AbortSignal) => Promise<Response>)(options.signal);
    }
    if (raw instanceof Response) return Promise.resolve(raw);
    if (raw instanceof Error) return Promise.reject(raw);
    const { metadataOverride, ...structuredContent } = raw as { attribution?: string; license?: string; metadataOverride?: object };
    const isMonta = structuredContent.attribution?.includes("Monta");
    const source = isMonta ? "afir_monta" : "afir_edri", dynamic = source + "_dyn", inventory = source + "_stat";
    const metadata = { attribution: structuredContent.attribution, license: structuredContent.license, sources: [dynamic, inventory],
      registerSources: [dynamic, inventory], licenses: { [dynamic]: isMonta ? "CC0 1.0" : "LICENSE_FREE_USE_OPEN_DATA",
        [inventory]: isMonta ? "LICENSE_FREE_USE_OPEN_DATA" : "CC0 1.0" }, ...metadataOverride };
    return Promise.resolve(new Response("event: message\r\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: { _meta: metadata, structuredContent } }) + "\r\n\r\n", { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
  };
  return { client: new ViaFreiClient(fetcher, () => fetchedAt), requests };
}

void test("the original eRound report for Ingolstadt includes the source time, both licences and the verified catalogue", async () => {
  const { metadata, ...report } = JSON.parse(readFileSync(new URL("../fixtures/viafrei/eround-ingolstadt.json", import.meta.url), "utf8")) as {
    metadata: Record<string, unknown>; sites: { siteId: string; siteIds: string[] }[];
  };
  const site: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Ingolstadt", postalCode: "85051",
    address: "Am Hochfeldweg 4", latitude: 48.704131, longitude: 11.421758, total: 8,
    registerPoints: ([
      [1129447,48.704131,11.421758,400], [1129448,48.704128,11.421689,400],
      [1129449,48.704125,11.421611,400], [1129450,48.704128,11.421831,50],
    ] as const).flatMap(([id, latitude, longitude, powerKW]) => Array.from({length: 2}, () => ({
      installationId: String(id), latitude, longitude, powerKW,
      connectors: [{sourceValue: registerCCS, maximumPowerKW: powerKW}],
    }))) };
  const observed = { ...report, metadataOverride: metadata };
  const checkedAt = new Date("2026-12-09T17:08:52Z");
  const {client,requests} = mock([observed], checkedAt);
  const reading = await client.read(site);
  assert.ok(reading);
  assert.deepEqual([reading.knownAvailable,reading.knownUnavailable,reading.unknown,reading.stale], [8,0,0,true]);
  assert.equal(reading.observedAt, "2026-12-09T13:01:52.577Z");
  assert.equal(reading.inventoryHash, eroundInventoryHash);
  assert.equal(reading.sourceRecordId, "135a9e9ab5f52644b95535832cab16ee");
  assert.equal(requests.filter(request => request.method === "tools/call").length, 1);
  for (const other of [
    { ...observed, sites: report.sites.map(row => ({...row, siteId: "other", siteIds: ["other"]})) },
    { ...observed, metadataOverride: {...metadata, sources:["afir_eround_stat","hh_emobility_dyn"]} },
  ]) assert.equal(await mock([other], checkedAt).client.read(site), null);
});

void test("JET last report keeps its actual age and power, scopes licensing to the single site, and sends only public coordinates", async () => {
  const { client, requests } = mock([{ ...result([jet, { fromRegister: true }]), shareAlike: true },
    result([jet]), result([jet])]);
  const first = await client.read(site);
  assert.ok(first);
  assert.equal(first.knownAvailable, 7);
  assert.equal(first.knownUnavailable, 1);
  assert.equal(first.unknown, 0);
  assert.equal(first.minimumReportedPowerKW, 400);
  assert.equal(first.sourceRecordId, "site-1246051");
  assert.equal(first.sourceUrl, "https://mobilithek.info/offers/963870983660167168");
  assert.equal(first.attribution, jetAttribution);
  assert.equal(first.observedAt, lastReport);
  assert.equal(first.fetchedAt, now.toISOString());
  assert.equal(first.stale, true);
  assert.deepEqual(await client.read(site), first);
  assert.deepEqual(requests.map((message) => message.method), ["initialize", "notifications/initialized", "tools/call", "tools/call", "tools/call"]);
  assert.deepEqual(requests[2]?.params.arguments, { lat: site.latitude, lon: site.longitude, radius_km: 1, limit: 10, language: "de" });
  assert.deepEqual(requests[3]?.params.arguments, { lat: jet.lat, lon: jet.lon, radius_km: 1, limit: 1, language: "de" });
});

void test("an ordinary numbered JET site with a second cable needs a complete matching CCS aggregate", async () => {
  const ccs = {sourceValue:registerCCS,maximumPowerKW:400};
  const point = {installationId:"1",latitude:site.latitude,longitude:site.longitude,powerKW:400,connectors:[ccs]};
  const request = {...site,registerHouseNumber:"2",registerPoints:Array.from({length:site.total}, (_,i) =>
    i ? point : {...point,connectors:[ccs,{sourceValue:"DC CHAdeMO",maximumPowerKW:50}]}),
    verifyGeographicSite:() => Promise.reject(new Error("ordinary lookup must not trigger geographic proof"))};
  const row = {...jet,maxPowerKw:400};
  const direct = mock([result([row])]);
  const reading = await direct.client.read(request);
  assert.equal(reading?.accessoryPowerKW,50);
  assert.equal(reading?.knownAvailable,7);
  assert.equal(direct.requests.filter(r => r.method === "tools/call").length,1);
  for (const invalid of [
    {...row,connectors:[{type:"CHAdeMO",powerKw:400,count:8}]},
    {...row,maxPowerKw:300,connectors:[{type:"CCS2",powerKw:300,count:8}]},
    {...row,connectors:[...row.connectors,{type:"CHAdeMO",powerKw:50,count:1}]},
  ]) assert.equal(await mock([result([invalid])]).client.read(request),null);
});

void test("an anonymous EDRI operator label needs an isolated pair of EDRI sources and a complete local inventory", async () => {
  const edri = { ...jet, siteId: "2720", siteIds: ["2720"], operator: null,
    address: { ...jet.address, city: "Karlsfeld (München)", street: "Dr.-Ernst-Zimmermann-Allee", number: "5" },
    connectors: [{ type: "CCS2", powerKw: 400, count: 7 }, { type: "MCS", powerKw: 500, count: 1 }],
    status: { ...jet.status, free: 3, occupied: 1, outOfOrder: 2, stale: false } };
  const identity = { ...site, operator: "edri" as const, city: "Karlsfeld", address: "Dr.-Ernst-Zimmermann-Allee 5" };
  const { client } = mock([result([edri], edriAttribution), result([edri]), result([edri], edriAttribution)]);
  const observation = await client.read(identity);
  assert.equal(observation?.knownAvailable, 3);
  assert.equal(observation?.knownUnavailable, 3);
  assert.equal(observation?.unknown, 2);
  assert.equal(observation?.minimumReportedPowerKW, 400);
  assert.equal(observation?.stale, false);
  assert.equal(await client.read(identity), null);
  assert.equal(await client.read({ ...identity, total: 7 }), null);
});

void test("Karlsfeld EDRI uses a full nearest-first list only when it covers the complete identity radius", async () => {
  const request: ViaFreiSite = { operator: "edri", registerOperator: "E.ON Drive Infrastructure GmbH",
    city: "Karlsfeld", postalCode: "85757", address: "Dr.-Ernst-Zimmermann-Allee 5", registerHouseNumber: "5",
    latitude: 48.225324, longitude: 11.480175, total: 8 };
  const edri = { ...jet, siteId: "2720", siteIds: ["2720"], operator: null, lat: request.latitude, lon: request.longitude,
    address: { street: request.address, number: null, city: "Karlsfeld (München)", postcode: request.postalCode },
    connectors: [{ type: "CCS2", powerKw: 500, count: 7 }, { type: "MCS", powerKw: 500, count: 1 }],
    status: { ...jet.status, free: 6, occupied: 1, outOfOrder: 1, stale: false } };
  const neighbours = Array.from({length: 9}, (_, i) => ({ siteId: String(i), siteIds: [String(i)], fromRegister: true,
    lat: edri.lat + 0.0038 + i * 0.00055, lon: edri.lon }));
  const crowded = result([edri,...neighbours]);
  const isolated = result([edri], edriAttribution);
  const success = mock([crowded,isolated]);
  const reading = await success.client.read(request);
  assert.ok(reading);
  assert.deepEqual([reading.sourceRecordId,reading.knownAvailable,reading.knownUnavailable,reading.unknown], ["2720",6,2,0]);
  assert.deepEqual(success.requests.filter(r => r.method === "tools/call").map(r => r.params.arguments), [10,1].map(limit =>
    ({lat:edri.lat,lon:edri.lon,radius_km:1,limit,language:"de"})));
  for (const others of [
    neighbours.map(r => ({ ...r, lat: edri.lat + 0.0016 })), // A folded group could still extend inside 100 m.
    [{...neighbours[0],lat:edri.lat + 0.0012,siteIds:["0","other"]},...neighbours.slice(1)],
    neighbours.map(r => ({ ...r, lat: edri.lat + 0.02 })),
  ]) {
    const unsafe = mock([result([edri,...others])]);
    await assert.rejects(unsafe.client.read(request), /incomplete/u);
    assert.equal(unsafe.requests.length,3);
  }
  const rival = { ...edri, siteId:"new", siteIds:["new"] };
  assert.equal(await mock([result([edri,rival,...neighbours])]).client.read(request), null);
  for (const invalid of [result([edri]), result([rival],edriAttribution),
    result([{...edri,lat:edri.lat+0.0001}],edriAttribution), result([{...edri,siteIds:["2720","other"]}],edriAttribution)]) {
    assert.equal(await mock([crowded,invalid]).client.read(request),null);
  }
});

void test("a saturated JET neighbourhood needs the same unique site in a complete brand directory and isolated source", async () => {
  const crowded = result([jet, ...Array.from({ length: 9 }, () => ({ fromRegister: true }))]);
  const directory = { siteId: "afir_monta_stat:" + jet.siteId, operator: "JET Strom", lat: jet.lat, lon: jet.lon };
  const official = { siteId: "bnetza_lsr:123" };
  const success = mock([crowded, result([official, directory]), result([jet])]);
  assert.equal((await success.client.read(site))?.knownAvailable, 7);
  assert.equal(success.requests[3]?.params.arguments.operator, "JET");
  assert.equal(success.requests[4]?.params.arguments.operator, undefined);
  for (const competitors of [
    [directory, directory], [directory, { ...directory, siteId: "other:record" }], [official],
    [directory, ...Array.from({ length: 9 }, () => official)], [{ ...directory, operator: "Other operator" }],
    [{ ...directory, siteId: "afir_monta_stat:another" }], [{ ...directory, lon: jet.lon + 0.0002 }],
  ]) {
    await assert.rejects(mock([crowded, result(competitors)]).client.read(site), /inconclusive/u);
  }
  const other = { ...jet, siteId: "another", siteIds: ["another"] };
  assert.equal(await mock([crowded, result([directory]), result([other])]).client.read(site), null);
  assert.equal(await mock([crowded, result([directory]), result([jet], edriAttribution)]).client.read(site), null);
  await assert.rejects(mock([crowded]).client.read({ ...site, operator: "edri" }), /incomplete/u);
});

void test("the reviewed Ingolstadt JET address requires both complete inventories and a unique Monta site", async () => {
  const point = { installationId: "1139318", latitude: 48.705339, longitude: 11.421667, powerKW: 300,
    connectors: [{sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW: 300}] };
  const second = { ...point, installationId: "1139319", longitude: 11.421752 };
  const register = { ...site, latitude: point.latitude, longitude: point.longitude, city: "Ingolstadt", postalCode: "85051",
    address: "Am Hochfeldweg 2a", total: 4, registerPoints: [point, second, point, second] };
  const monta = { ...jet, siteId: "site-894279", siteIds: ["site-894279"], lat: 48.705087, lon: 11.422148,
    address: { street: "Am Hochfeldweg 2b", number: null, city: "Ingolstadt", postcode: "85051" },
    connectors: [{ type: "CCS2", powerKw: 300, count: 4 }], status: { ...jet.status, total: 4, free: 3 } };
  const found = await mock([result([{ fromRegister: true }, monta]), result([monta])]).client.read(register);
  assert.ok(found);
  assert.deepEqual([found.sourceRecordId, found.total, found.knownAvailable, found.knownUnavailable, found.unknown,
    found.minimumReportedPowerKW, found.stale], ["site-894279", 4, 3, 1, 0, 300, true]);
  for (const change of [
    { sourceRecord: { ...monta, siteId: "another", siteIds: ["another"] } },
    { sourceRecord: { ...monta, lon: monta.lon + 0.0002 } },
    { sourceRecord: { ...monta, connectors: [{ type: "CCS2", powerKw: 400, count: 4 }] } },
    { sourceRecord: { ...monta, connectors: [{ type: "CHAdeMO", powerKw: 300, count: 4 }] } },
    { sourceRecord: { ...monta, status: { ...monta.status, total: 5 } } },
    { register: { ...register, total: 2 } }, { register: { ...register, registerPoints: [] } },
    { register: { ...register, registerPoints: [point, point, point, second] } },
    { register: { ...register, registerPoints: [point, point, second, { ...second, powerKW: 150 }] } },
    { register: { ...register, registerPoints: [point, point, second, { ...second, latitude: 48.7058 }] } },
    { register: { ...register, address: "Am Hochfeldweg 2c" } },
  ]) {
    assert.equal(await mock([result([change.sourceRecord ?? monta])]).client.read(change.register ?? register), null);
  }
  const competingSite = { ...monta, siteId: "nearby", siteIds: ["nearby"] };
  assert.equal(await mock([result([monta, competingSite])]).client.read(register), null);
  assert.equal(await mock([result([monta, { ...competingSite,
    address: { ...competingSite.address, street: register.address } }])]).client.read(register), null);
  assert.equal(await mock([result([monta], edriAttribution)]).client.read(register), null);
});

void test("ambiguous, differently located, differently owned, folded or incomplete records cannot contribute counts", async () => {
  const cases = [
    result([jet, { ...jet, siteId: "another" }]), result([{ ...jet, lon: 9.88 }]),
    result([{ ...jet, operator: "Another CPO" }]), result([{ ...jet, operator: null }]),
    result([{ ...jet, address: { ...jet.address, street: "Kässbohrerstraße 2a" } }]),
    result([{ ...jet, address: { ...jet.address, postcode: "88472" } }]),
    result([{ ...jet, siteIds: [jet.siteId, "another"] }]),
    result([{ ...jet, status: null }]), result([{ ...jet, status: { ...jet.status, total: 9 } }]),
    result([{ ...jet, connectors: [{ count: 7, powerKw: 400 }] }]),
    { ...result([jet]), shareAlike: true }, result([jet], edriAttribution),
    result([jet], jetAttribution.replace("Monta ApS", "Another operator")),
    { ...result([jet]), metadataOverride: { requiresConsent: true } },
    { ...result([jet]), disclaimer: "Additional terms apply" },
    { ...result([jet]), metadataOverride: { disclaimer: "Additional terms apply" } },
    { ...result([jet]), metadataOverride: { sources: ["afir_monta_dyn", "toll_collect_sid"] } },
    { ...result([jet]), metadataOverride: { licenses: { afir_monta_dyn: "restricted", afir_monta_stat: "LICENSE_FREE_USE_OPEN_DATA" } } },
  ];
  for (const data of cases) assert.equal(await mock([data]).client.read(site), null);
  const other = { ...jet, siteId: "site-another", siteIds: ["site-another"] };
  assert.equal(await mock([result([jet, { fromRegister: true }]), result([other])]).client.read(site), null);
});

void test("malformed status, future observations, oversized responses and outages do not establish withdrawals", async () => {
  for (const response of [
    result([{ ...jet, status: { ...jet.status, occupied: 2 } }]),
    result([{ ...jet, status: { ...jet.status, observedAt: "2099-12-09T09:00:00Z" } }]), { sites: "malformed" },
    Response.json("x".repeat(220_000)), new Response("", { status: 503 }),
  ]) await assert.rejects(mock([response]).client.read(site));
});

void test("an upstream rate limit backs off without another transfer and local per-worker requests are capped", async () => {
  const backoff = mock([new Response(null, { status: 429, headers: { "retry-after": "120" } })]);
  await assert.rejects(backoff.client.read(site));
  await assert.rejects(backoff.client.read(site), /backoff/u);
  assert.equal(backoff.requests.length, 3);
  const budget = mock(Array.from({ length: 12 }, () => result([])));
  for (let i = 0; i < 12; i++) assert.equal(await budget.client.read(site), null);
  await assert.rejects(budget.client.read(site), /request limit/u);
});

void test("a complete JET directory may locate a site omitted from a crowded neutral result", async () => {
  const crowded = Array.from({ length: 10 }, () => ({ fromRegister: true }));
  const directory = { siteId: "afir_monta_stat:" + jet.siteId, operator: "JET Strom", lat: jet.lat, lon: jet.lon };
  const success = mock([result(crowded), result([directory]), result([jet])]);
  assert.equal((await success.client.read(site))?.knownAvailable, 7);
  assert.deepEqual(success.requests[4]?.params.arguments, { lat: jet.lat, lon: jet.lon, limit: 1, radius_km: 1, language: "de" });
  for (const candidate of [
    { ...jet, siteIds: [jet.siteId, "another"] }, { ...jet, siteId: "site-111", siteIds: ["site-111"] },
    { ...jet, operator: "Other" }, { ...jet, lon: jet.lon + 0.0002 },
    { ...jet, address: { ...jet.address, street: "Kässbohrerstraße 2b" } },
    { ...jet, status: { ...jet.status, total: 9 } },
  ]) assert.equal(await mock([result(crowded), result([directory]), result([candidate])]).client.read(site), null);
  await assert.rejects(mock([result(crowded), result([{ ...directory, siteIds: [directory.siteId, "another"] }])])
    .client.read(site), /inconclusive/u);
  await assert.rejects(mock([result(crowded), result([{ ...directory, siteId: "afir_monta_stat:unknown" }])])
    .client.read(site), /inconclusive/u);
  const wrongSource = mock([result(crowded), result([directory]), result([jet], edriAttribution)]);
  assert.equal(await wrongSource.client.read(site), null);
  for (const competing of [
    { ...jet, siteIds: [jet.siteId, "another"] }, { ...jet, address: { ...jet.address, street: "Kässbohrerstraße 2b" } },
    { ...jet, operator: null },
  ]) {
    const ambiguous = mock([result([...crowded.slice(1), competing])]);
    await assert.rejects(ambiguous.client.read(site), /incomplete/u);
    assert.equal(ambiguous.requests.length, 3);
  }
  await assert.rejects(mock([result(crowded), result([{ ...directory, lon: jet.lon + 0.01 }])]).client.read(site), /inconclusive/u);
});

void test("Fürstenwalde's repeated house number requires the exact EDRI site and all eight register points", async () => {
  const installations = [["1049815", 300], ["1049816", 300], ["1049821", 150], ["1049823", 150]] as const;
  const registerPoints = installations.flatMap(([installationId, powerKW]) =>
    Array.from({ length: 2 }, () => ({ installationId, latitude: 52.37848, longitude: 14.06463, powerKW,
      connectors: [{sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)", maximumPowerKW: powerKW}] })));
  const register: ViaFreiSite = { operator: "edri", city: "Fürstenwalde/Spree-Nord", postalCode: "15517",
    address: "Rebstockstraße  2 2", latitude: 52.37848, longitude: 14.06463, total: 8, registerPoints };
  const edri = { ...jet, siteId: "2251", siteIds: ["2251"], operator: null, lat: register.latitude, lon: register.longitude,
    address: { street: "Rebstockstraße 2", number: null, city: register.city, postcode: register.postalCode },
    connectors: [{ type: "CCS2", powerKw: 300, count: 8 }], status: { ...jet.status, free: 8, occupied: 0 } };
  const success = mock([result([edri, { fromRegister: true }], edriAttribution), result([edri], edriAttribution)]);
  assert.equal((await success.client.read(register))?.knownAvailable, 8);
  const full = { ...edri, maxPowerKw: 300 };
  const upper = { ...full, connectors: [{ type: "CCS2", powerKw: 300, count: 4 }],
    status: { ...full.status, total: 4, free: 4 } };
  const grouped = mock([result([full, { fromRegister: true }], edriAttribution),
    result([full], edriAttribution), result([upper], edriAttribution)]);
  const observation = await grouped.client.read({ ...register, includePowerGroups: true });
  assert.deepEqual(observation?.powerGroups?.map(group => [group.minimumPowerKW, group.total, group.knownAvailable]), [[300, 4, 4]]);
  const first = registerPoints[0]!;
  for (const change of [
    { total: 4 }, { address: "Rebstockstraße 3 3" }, { registerPoints: [] }, { city: "Other town" },
    { registerPoints: [...registerPoints.slice(1), { ...first, installationId: "unrelated" }] },
    { registerPoints: [...registerPoints.slice(1), { ...first, powerKW: 150 }] },
    { registerPoints: [...registerPoints.slice(1), { ...first, longitude: register.longitude + 0.001 }] },
  ]) assert.equal(await mock([result([edri], edriAttribution)]).client.read({ ...register, ...change }), null);
  for (const rows of [[{ ...edri, siteId: "4357", siteIds: ["4357"] }], [{ ...edri, lon: edri.lon + 0.0002 }],
    [{ ...edri, connectors: [{ type: "CCS2", powerKw: 150, count: 8 }] }],
    [edri, { ...edri, siteId: "another", address: { ...edri.address, street: "Rebstockstraße 3" } }]]) {
    assert.equal(await mock([result(rows, edriAttribution)]).client.read(register), null);
  }
  assert.equal(await mock([result([edri])]).client.read(register), null);
});

void test("a ViaFrei timeout retries only the interrupted call with a new ten-second clock", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expire = (attempt: AbortSignal) => {
    t.mock.timers.tick(9_999);
    assert.equal(attempt.aborted, false);
    t.mock.timers.tick(1);
    attempt.throwIfAborted();
    return assert.fail("The transport did not receive its attempt signal.");
  };
  const success = mock([result([jet, { fromRegister: true }]), expire, result([jet])]);
  assert.equal((await success.client.read(site))?.knownAvailable, 7);
  const calls = success.requests.filter(r => r.method === "tools/call");
  assert.deepEqual(calls.map(r => r.params.arguments.limit), [10, 1, 1]);
  assert.deepEqual(calls[1]?.params.arguments, calls[2]?.params.arguments);
  assert.notEqual(calls[1]?.id, calls[2]?.id);

  const socket = new TypeError("terminated", { cause: { code: "ECONNRESET" } });
  for (const failures of [[expire, expire], [expire, socket], [socket, expire]]) {
    const exhausted = mock([...failures, result([jet])]);
    await assert.rejects(exhausted.client.read(site), /timed out|terminated/u);
    assert.equal(exhausted.requests.filter(r => r.method === "tools/call").length, 2);
  }

  const hardware = [150, 150, 400, 400, 400, 400, 400, 400].map((powerKW, index) => ({
    installationId: String(100 + index), latitude: site.latitude, longitude: site.longitude, powerKW,
    connectors: [{sourceValue: registerCCS, maximumPowerKW: powerKW}],
  }));
  const groups = mock([result([{ ...jet, maxPowerKw: 400 }]), expire, expire]);
  const full = await groups.client.read({ ...site, registerPoints: hardware, includePowerGroups: true });
  assert.equal(full?.knownAvailable, 7);
  assert.equal(full?.powerGroupsTransportFailed, true);
  assert.deepEqual(groups.requests.filter(r => r.method === "tools/call").map(r => r.params.arguments.min_power_kw),
    [undefined, 400, 400]);
});

void test("a caller cancellation or external timeout cannot start a second ViaFrei call", async () => {
  for (const name of ["AbortError", "TimeoutError"]) {
    const caller = new AbortController();
    const cancel = (attempt: AbortSignal) => {
      caller.abort(new DOMException("Search ended", name));
      attempt.throwIfAborted();
      return assert.fail("Cancellation was not forwarded.");
    };
    const stopped = mock([cancel, result([jet])]);
    await assert.rejects(stopped.client.read(site, caller.signal), { name });
    assert.equal(stopped.requests.filter(r => r.method === "tools/call").length, 1);
  }
});

void test("one interrupted MCP transfer may retry once across all calls for the same site", async () => {
  function interrupted(code: string = "UND_ERR_SOCKET"): Response {
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (chunks++ === 0) controller.enqueue(new TextEncoder().encode('event: message\ndata: {"jsonrpc":"2.0",'));
      else controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), {code}) }));
    }});
    return new Response(body, {headers: {"content-type": "text/event-stream"}});
  }
  const crowded = result([jet, ...Array.from({ length: 9 }, () => ({ fromRegister: true }))]);
  const directory = result([{ siteId: "afir_monta_stat:" + jet.siteId, operator: "JET Strom", lat: jet.lat, lon: jet.lon }]);
  const success = mock([crowded, directory, interrupted(), result([jet])]);
  assert.equal((await success.client.read(site))?.knownAvailable, 7);
  const transfers = success.requests.filter(request => request.method === "tools/call");
  assert.deepEqual(transfers.map(req => [req.params.arguments.limit, req.params.arguments.operator]), [
    [10,undefined],[10,"JET"],[1,undefined],[1,undefined],
  ]);
  assert.notEqual(transfers[2]?.id,transfers[3]?.id);
  const exhausted = mock([interrupted("ECONNRESET"), crowded, directory, interrupted("EPIPE")]);
  await assert.rejects(exhausted.client.read(site), /terminated/u);
  assert.equal(exhausted.requests.filter(r => r.method === "tools/call").length, 4);
  const invalid = mock([interrupted("ERR_ENCODING_INVALID_ENCODED_DATA")]);
  await assert.rejects(invalid.client.read(site));
  assert.equal(invalid.requests.filter(r => r.method === "tools/call").length, 1);
});

void test("JET and EDRI use only directly observed cumulative public CCS groups at actual register thresholds", async () => {
  const hardware = [100,100,150,150,150,300,300,300].map((powerKW,i) => ({ installationId: String(i+10),
    latitude: site.latitude,longitude:site.longitude,powerKW,
    connectors: [{sourceValue:"DC Fahrzeugkupplung Typ Combo 2 (CCS)",maximumPowerKW:powerKW}] }));
  const counts = (n: number,free: number,occupied: number,outOfOrder=0) => ({ ...jet.status,total:n,free,occupied,outOfOrder });
  for (const [operator,credit] of [["jet",jetAttribution],["edri",edriAttribution]] as const) {
    const target = { ...site,operator,registerPoints:hardware,includePowerGroups:true };
    const station = { ...jet,operator:operator==="jet"?"JET Strom":null,maxPowerKw:300 };
    const sample = (n: number,free: number,occupied: number,outOfOrder=0) => ({
      ...station,connectors:[{type:"CCS2",powerKw:300,count:n}],status:counts(n,free,occupied,outOfOrder) });
    const full = sample(8,4,2,1), middle = sample(6,3,1,1), upper = sample(3,1,1,0);
    const valid = mock([result([full],credit), result([middle],credit), result([upper],credit)]);
    const read = await valid.client.read(target);
    assert.deepEqual(read?.powerGroups?.map(g=>[g.minimumPowerKW,g.total,g.knownAvailable,g.knownUnavailable,g.unknown,g.observedAt,g.stale]),
      [[150,6,3,2,1,lastReport,true],[300,3,1,1,1,lastReport,true]]);
    assert.ok(read?.powerGroups?.every(g=>/^[a-f0-9]{64}$/u.test(g.contentHash)));
    const calls = valid.requests.filter(r=>r.method==="tools/call").map(r=>r.params.arguments);
    assert.deepEqual(calls.map(r=>[r.limit,r.min_power_kw,r.max_power_kw]), [[10,undefined,undefined],[1,150,undefined],[1,300,undefined]]);
    assert.deepEqual(calls.slice(1).map(r=>[r.lat,r.lon]),[[jet.lat,jet.lon],[jet.lat,jet.lon]]);

    for (const testSite of [{...target,includePowerGroups:false},{...target,registerPoints:hardware.slice(1)},
      {...target,registerPoints:hardware.map(p=>({...p,connectors:[...p.connectors,...p.connectors]}))},
      {...target,registerPoints:hardware.map(p=>({...p,powerKW:300}))}]) {
      const probe = mock([result([full],credit)]);
      assert.equal((await probe.client.read(testSite))?.powerGroups,undefined);
      assert.equal(probe.requests.filter(r=>r.method==="tools/call").length,1);
    }
    for (const failed of [new Response(null,{status:503}),new Response(null,{status:429}),
      new TypeError("fetch failed",{cause:{code:"ETIMEDOUT"}})]) {
      const probe = mock([result([full],credit),failed]);
      const retained = await probe.client.read(target);
      assert.equal(retained?.powerGroupsTransportFailed,true);
      assert.equal(retained?.powerGroups,undefined);
      assert.equal(retained?.knownAvailable,4);
    }
    const deliveredUnknown = await mock([result([full],credit),result([],credit)]).client.read(target);
    assert.equal(deliveredUnknown?.powerGroupsTransportFailed,undefined);
    assert.equal(deliveredUnknown?.powerGroups,undefined);
    const invalidGroup = [
      { ...upper,siteId:"wrong",siteIds:["wrong"] },{ ...upper,fromRegister:true },{ ...upper,siteIds:[jet.siteId,"other"] },
      { ...upper,operator:"Other" },{ ...upper,lat:upper.lat+0.001 },{ ...upper,address:{...upper.address,street:"Hauptstraße 9"} },
      { ...upper,status:{...upper.status,observedAt:"2026-12-08T17:01:47.457Z"} },{...upper,status:{...upper.status,stale:false}},
      { ...upper,status:counts(3,0,2,0) },{...upper,status:counts(3,0,0,2)}, // occupied / out-of-order must each shrink.
      { ...upper,status:counts(3,0,1,0) }, // unknowns cannot grow from one to two.
      { ...upper,status:counts(4,1,1,1) },{ ...upper,connectors:[{type:"CCS2",powerKw:200,count:3}] },
      { ...upper,connectors:[{type:"MCS",powerKw:300,count:3}] },{ ...upper,maxPowerKw:400 },
    ];
    for (const bad of [...invalidGroup.map(x=>result([x],credit)),result([upper],operator==="jet"?edriAttribution:jetAttribution),
      result([upper,upper],credit),new Response(null,{status:429,headers:{"retry-after":"90"}})]) {
      const probe = mock([result([full],credit),result([middle],credit),bad]);
      const retained = await probe.client.read(target);
      assert.equal(retained?.powerGroups,undefined);
      assert.equal(retained?.powerGroupsTransportFailed,undefined);
      assert.deepEqual([retained?.knownAvailable,retained?.knownUnavailable,retained?.unknown],[4,3,1]);
    }
    for (const contradictsHardware of [{...full,maxPowerKw:350},{...full,connectors:[{type:"MCS",powerKw:300,count:8}]}]) {
      const probe=mock([result([contradictsHardware],credit)]);
      assert.equal((await probe.client.read(target))?.powerGroups,undefined);
      assert.equal(probe.requests.filter(r=>r.method==="tools/call").length,1);
    }
  }
});

void test("vaylens resolves a public LEW directory ID before using the isolated CC0 status", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/viafrei/vaylens-friedberg.json", import.meta.url), "utf8")) as {
    directory: {siteId: string; operator: string; lat: number; lon: number}[];
    row: typeof jet & { maxPowerKw: number }; attribution: string; license: string; metadata: Record<string, unknown>;
  };
  const registerPoint = { installationId: "1063212", latitude: 48.407396, longitude: 10.952592,
    powerKW: 150, connectors: [{sourceValue:"DC Fahrzeugkupplung Typ Combo 2 (CCS)",maximumPowerKW:150}] };
  const request: ViaFreiSite = { ...registerPoint, operator:"vaylens", registerOperator:"LEW Natur GmbH", city:"Friedberg",
    postalCode:"86316", address:"Winterbruckenweg 55", total:2,registerPoints:[registerPoint,registerPoint] };
  const row = {...fixture.row, status:{...fixture.row.status,observedAt:lastReport}};
  const directory = result(fixture.directory);
  const isolated = {radiusKm:1, sites:[row], attribution:fixture.attribution, license:fixture.license, metadataOverride: fixture.metadata};
  const {client,requests} = mock([directory,isolated]);
  const got = await client.read(request); assert.ok(got);
  assert.deepEqual([got.knownAvailable,got.knownUnavailable,got.unknown,got.minimumReportedPowerKW], [1,1,0,150]);
  assert.equal(got.observedAt,lastReport);assert.equal(got.stale,true);
  assert.equal(got.sourceUrl,"https://mobilithek.info/offers/979364650281549824");
  assert.deepEqual(requests.filter(x=>x.method==="tools/call").map(x=>[x.params.arguments.operator,x.params.arguments.limit]), [["LEW",10],[undefined,1]]);
  for (const invalid of [
    {...isolated,sites:[{...row,operator:"Another CPO"}]}, {...isolated,sites:[{...row,maxPowerKw:200}]},
    {...isolated,metadataOverride:{...fixture.metadata,sources:["afir_eround_stat","afir_vaylens_dyn"]}},
    {...isolated,sites:[{...row,siteId:"different",siteIds:["different"]}]},
    {...isolated,sites:[{...row,connectors:[{type:"CHADEMO",powerKw:150,count:2}]}]},
  ]) assert.equal(await mock([directory,invalid]).client.read(request),null);
  const atCapacity = [...fixture.directory, ...Array.from({length:6}, (_, i) => ({
    siteId:"bnetza_lsr:far"+i, operator:"LEW Natur GmbH", lat:48.411, lon:10.952484,
  }))];
  assert.ok(await mock([result(atCapacity),isolated]).client.read(request),"a complete nearby area in a nearest-first directory");
  const crowded = atCapacity.map(entry=>({...entry,lat:request.latitude,lon:request.longitude}));
  assert.equal(await mock([result(crowded)]).client.read(request),null,"the truncated list might hide a competitor");
  const competing = {...fixture.directory[1]!,siteId:"afir_vaylens_stat:aaafc25a-e662-4c22-baba-bed7160d78c1"};
  const ambiguous = mock([result([...fixture.directory,competing])]);
  assert.equal(await ambiguous.client.read(request),null);
  assert.equal(ambiguous.requests.filter(x=>x.method==="tools/call").length,1);

  // Winterbruckenweg 66 has its own LEW ID and an identical pin. Its two
  // 200 kW reports cannot establish availability for the 300 kW register pair.
  const otherPoint = { installationId:"1118522", latitude:48.406466, longitude:10.952034, powerKW:300,
    connectors:[{sourceValue:registerCCS,maximumPowerKW:300}] };
  const other = { ...request, ...otherPoint, address:"Winterbruckenweg 66", registerPoints:[otherPoint,otherPoint] };
  const siteId = "891f8fc4-34a4-4f31-a8d6-52a4f6c58879";
  const otherRow = { ...row, siteId, siteIds:[siteId], lat:other.latitude, lon:other.longitude,
    address:{...row.address,street:other.address},maxPowerKw:200,connectors:[{type:"CCS2",powerKw:200,count:2}] };
  assert.equal(await mock([directory,{...isolated,sites:[otherRow]}]).client.read(other),null);
  const matching = {...otherRow,maxPowerKw:300,connectors:[{type:"CCS2",powerKw:300,count:2}]};
  assert.ok(await mock([directory,{...isolated,sites:[matching]}]).client.read(other));
});

void test("the LEW directory distinguishes adjacent 150 and 22 kW installations only with two independent matching register pins", async () => {
  const { directory, row } = JSON.parse(readFileSync(new URL("../fixtures/viafrei/vaylens-augsburg.json", import.meta.url), "utf8")) as {
    directory: { metadata: Record<string,unknown>; sites: {siteId:string;lat:number;lon:number;maxPowerKw:number}[] };
    row: typeof jet;
  };
  const { metadata,...publicDirectory } = directory;
  const staticReport = { ...publicDirectory, metadataOverride:metadata };
  const source = JSON.parse(readFileSync(new URL("../fixtures/viafrei/vaylens-friedberg.json", import.meta.url), "utf8")) as {
    metadata: Record<string,unknown>; license:string; attribution:string
  };
  const live = {radiusKm:1, sites:[row],metadataOverride:source.metadata,license:source.license,attribution:source.attribution};
  const checkedAt = new Date("2026-12-09T17:08:52Z");
  const point = {installationId:"1063313",latitude:48.32759,longitude:10.90159,powerKW:150,
    connectors:[{sourceValue:registerCCS,maximumPowerKW:150}]};
  const site: ViaFreiSite = {...point,operator:"vaylens",registerOperator:"LEW Natur GmbH",city:"Augsburg",postalCode:"86179",
    address:"Bgm.-Ulrich-Straße 160",total:2,registerPoints:[point,point]};
  const positive = mock([staticReport,live],checkedAt);
  const got = await positive.client.read(site);
  assert.equal(positive.requests.filter(r => r.method === "tools/call").length,2);
  assert.ok(got);
  assert.deepEqual([got.knownAvailable,got.knownUnavailable,got.unknown],[2,0,0]);
  for (const changed of [
    { ...staticReport,sites:directory.sites.filter(r => !(r.maxPowerKw===22 && r.siteId.startsWith("bnetza_lsr:"))) },
    { ...staticReport,sites:directory.sites.map(r => ({...r,maxPowerKw:r.maxPowerKw===22 ? 150 : r.maxPowerKw})) },
    { ...staticReport,sites:directory.sites.map(r => r.maxPowerKw===22 ? {...r,lat:site.latitude,lon:site.longitude}:r) },
    { ...staticReport,sites:directory.sites.map((r,i) => i===0 ? {...r,siteIds:[r.siteId,directory.sites[2]!.siteId]} : r) },
    { ...staticReport,sites:directory.sites.map((r,i) => i===0 ? {...r,siteId:"bnetza_lsr:48.350000,10.900000:19eb4aaa4869"} : r) },
    { ...staticReport,attribution:undefined,metadataOverride:{...metadata,attribution:undefined} },
    { ...staticReport,attribution:"CC0",metadataOverride:{...metadata,attribution:"CC0"} },
    { ...staticReport,metadataOverride:{...metadata,sources:["afir_vaylens_stat","other_register"]} },
  ]) {
    const {client,requests} = mock([changed],checkedAt);
    assert.equal(await client.read(site),null);
    assert.equal(requests.filter(r=>r.method==="tools/call").length,1);
  }
});

void test("the Harburger Berge west register group is outside the eastward site only when every official pin is verified", async () => {
  const { observations } = JSON.parse(readFileSync(new URL("../fixtures/viafrei/edri-geographic-sites.json", import.meta.url), "utf8")) as {
    observations: { Hamburg: {siteId:string;siteIds:string[];lat:number;lon:number}[] };
  };
  const rows = observations.Hamburg;
  const west = rows.find(row => row.siteIds.length === 2)!;
  const east = rows.find(row => row.siteId === "1853")!;
  const point = {latitude:east.lat, longitude:east.lon, installationId:"1132577", powerKW:300,
    evseKey:null, connectors:[{sourceValue:registerCCS,maximumPowerKW:300}]};
  const observed = new Date("2026-12-10T07:15:00Z");
  const site: ViaFreiSite = {...point, operator:"edri",registerOperator:"E.ON Drive Infrastructure GmbH",registerHouseNumber:"0",
    city:"Hamburg",postalCode:"21077",address:"Raststätte Harburger Berge Ost 0",total:4,registerPoints:[point,point,{...point,installationId:"1132580"},{...point,installationId:"1132580"}],
    verifyGeographicSite: (_source,_signal,ids) => Promise.resolve(JSON.stringify(ids)===JSON.stringify(west.siteIds))};
  const status = result([east],edriAttribution);
  assert.equal((await mock([result(rows),status],observed).client.read(site))?.knownAvailable,4);
  const second = west.siteIds[1]!;
  for (const ambiguous of [
    {...west,siteIds:[west.siteId,"53.424101,9.963550:cf9c2355284c"]}, // one member inside 200 m
    {...west,siteIds:[west.siteId,second.replace("cf9c2355284c","000000000000")]},
    {...west,siteIds:[west.siteId,"unknown"]}, {...west,siteIds:[west.siteId,west.siteId]},
    {...west,siteId:"missing"}, {...west,siteIds:undefined}, {...west,lon:west.lon+0.000002},
    {...west,operator:"Another CPO"}, {...west,fromRegister:false}, {...west,status:{total:1}},
  ]) {
    let checked = false;
    const testSite = {...site,verifyGeographicSite:() => { checked=true; return Promise.resolve(true); }};
    assert.equal(await mock([result(rows.map(row => row===west ? ambiguous : row))],observed).client.read(testSite),null);
    assert.equal(checked,false);
  }
  assert.equal(await mock([result(rows)],observed).client.read({...site,verifyGeographicSite:()=>Promise.resolve(false)}),null);
});

void test("an anonymous ViaFrei register site needs an isolated source, complete rating and two neighbourhood proofs", async () => {
  const pin = {latitude:52.501791, longitude:13.277195};
  const point = {...pin, installationId:"1134814", evseKey:null, powerKW:300,
    connectors:[{sourceValue:registerCCS,maximumPowerKW:300}]};
  const register: ViaFreiSite = {...pin,operator:"edri",registerOperator:"E.ON Drive Infrastructure GmbH",registerHouseNumber:"0",
    city:"Berlin",postalCode:"14055",address:"Alte Allee 0",total:2,registerPoints:[point,point],
    verifyGeographicSite: (source,signal) => {assert.deepEqual(source,pin); signal.throwIfAborted(); return Promise.resolve(true);} };
  const row = {...jet,operator:null,siteId:"1929",siteIds:["1929"],lat:pin.latitude,lon:pin.longitude,
    maxPowerKw:300,connectors:[{type:"CCS2",powerKw:300,count:2}],address:{street:"A100",number:null,postcode:"14055",city:"Berlin"},
    status:{...jet.status,total:2,free:2,occupied:0}};
  const registerId="52.501791,13.277195:cf9c2355284c";
  const own = {...row,siteId:registerId,siteIds:[registerId],fromRegister:true,operator:"E.ON Drive Infrastructure",status:null};
  const far=Array.from({length:8},(_,i) => ({...row,siteId:String(4000+i),siteIds:[String(4000+i)], lat:pin.latitude+0.006+i/10_000}));
  const neutral=result([own,row,...far]);
  const isolated=result([row],edriAttribution);
  const success=mock([neutral,isolated]);
  const reading=await success.client.read(register);
  assert.equal(reading?.knownAvailable,2);
  assert.deepEqual(reading?.geographicSite,pin);
  assert.equal(reading.sourceRecordId,"1929");
  assert.deepEqual(success.requests.filter(r => r.method==='tools/call').map(r => [r.params.arguments.limit,r.params.arguments.min_power_kw]), [[10,undefined],[1,300]]);

  const blocked: ViaFreiSite[] = [
    {...register,verifyGeographicSite:() => Promise.resolve(false)},
    {...register,registerPoints:[point,{...point,evseKey:"DEUFCE004261"}]},
    {...register,registerPoints:[point,{...point,powerKW:150}]},
    {...register,registerPoints:[point,{...point,longitude:pin.longitude+.002}]},
    {...register,postalCode:"1405"},
  ];
  for(const other of blocked) assert.equal(await mock([neutral]).client.read(other),null);
  const cross = {...register,postalCode:"14050"};
  const crossReading = await mock([neutral,isolated]).client.read(cross);
  assert.equal(crossReading?.geographicPostcode,"14055");
  assert.equal(crossReading?.knownAvailable,2);
  const numbered = {...cross,registerHouseNumber:"2",address:"Alte Allee 2"};
  const multi = {...point,connectors:[...point.connectors,{sourceValue:"DC CHAdeMO",maximumPowerKW:50}]};
  const samePower = {...point,connectors:[...point.connectors,{sourceValue:"DC CHAdeMO",maximumPowerKW:300}]};
  const near = {...point,latitude:pin.latitude+.000089};
  const farPoint = {...point,latitude:pin.latitude+.000091};
  const qualified = await mock([neutral,isolated]).client.read({...numbered,registerPoints:[multi,near]});
  assert.equal(qualified?.knownAvailable,2);
  assert.equal(qualified?.accessoryPowerKW,50);
  for (const other of [
    {...numbered,registerPoints:[multi,farPoint]}, {...numbered,registerPoints:[point,samePower]},
    {...numbered,verifyGeographicSite:()=>Promise.resolve(false)},
    {...numbered,registerPoints:[point,{...point,evseKey:"DEUFCE004261"}]},
    {...numbered,postalCode:register.postalCode},
  ]) assert.equal(await mock([neutral]).client.read(other),null);
  assert.equal(await mock([result([row,{...row,siteId:"1708",siteIds:["1708"],lat:pin.latitude+.001}])]).client.read(numbered),null);
  assert.equal(await mock([neutral,result([{...row,address:{...row.address,postcode:"14053"}}],edriAttribution)]).client.read(cross),null);
  for(const nearby of [
    [row,{...row,siteId:"alternate",siteIds:["alternate"],lat:pin.latitude+.001}],
    [{...row,lat:pin.latitude+.00036},{...row,siteId:"1701",siteIds:["1701"],lat:pin.latitude+.00191}],
    [row,{...own,siteIds:[registerId,"other:register-pin"]}],
    [row,{...own,fromRegister:false,operator:"Third party",siteIds:["a","b"]}],
    [row,{...own,lat:pin.latitude+.00185,fromRegister:false,operator:"Third party",siteIds:["a","b"]}],
    [row,...Array.from({length:9},() => ({...own,lat:pin.latitude+.0024}))],
    [{...row,siteIds:["1929","1930"]}],
  ]) assert.equal(await mock([result(nearby)]).client.read(register),null);
  for(const final of [result([row]),result([row,row],edriAttribution),result([{...row,siteIds:["1929","1930"]}],edriAttribution),
    result([{...row,connectors:[{type:"CCS2",count:1,powerKw:300}]}],edriAttribution),
    result([{...row,siteId:"1930",siteIds:["1930"]}],edriAttribution)]) {
    assert.equal(await mock([neutral,final]).client.read(register),null);
  }

  const montaRow={...row,siteId:"site-123456",siteIds:["site-123456"],operator:"JET Strom"};
  const jetSite={...register,operator:"jet" as const,registerOperator:"JET Tankstellen Deutschland GmbH",registerHouseNumber:null};
  const monta=await mock([result([montaRow]),result([montaRow])]).client.read(jetSite);
  assert.equal(monta?.knownAvailable,2);
  const nearbyJet = await mock([result([montaRow]),result([montaRow])]).client.read({...jetSite,postalCode:"14050"});
  assert.equal(nearbyJet?.geographicPostcode,"14055");
  assert.equal(nearbyJet?.knownAvailable,2);
  assert.deepEqual(monta?.geographicSite,pin);
  assert.equal(await mock([result([{...montaRow,operator:null}])]).client.read(jetSite),null);
  assert.equal(await mock([result([montaRow]),result([montaRow],edriAttribution)]).client.read(jetSite),null);
});

void test("a smaller JET aggregate needs a unique site and the same CCS count at the actual equipment rating", async () => {
  const point = {latitude:site.latitude, longitude:site.longitude, installationId:"1234567", powerKW:400,
    evseKey:null, connectors:[{sourceValue:registerCCS,maximumPowerKW:400}]};
  const points = Array.from({length:site.total}, () => point);
  const request: ViaFreiSite = {...site, registerOperator:"JET Tankstellen Deutschland GmbH", registerHouseNumber:"2",
    registerPoints:points, verifyGeographicSite:() => Promise.resolve(true)};
  const smaller = {...jet, maxPowerKw:400, connectors:[{type:"CCS2",powerKw:400,count:6}],
    status:{...jet.status,total:6,free:3,occupied:1,outOfOrder:1}};
  const other = {...smaller, siteId:"site-99", siteIds:["site-99"], operator:"Other owner"};
  const listing = result([smaller,other]);
  const success = mock([listing,result([smaller])]);
  const reading = await success.client.read(request);
  assert.ok(reading);
  assert.deepEqual(reading.partialRegister,{total:8,address:site.address,postalCode:site.postalCode});
  assert.deepEqual([reading.total,reading.knownAvailable,reading.knownUnavailable,reading.unknown],[6,3,2,1]);
  assert.deepEqual(success.requests.filter(r=>r.method==="tools/call").map(r=>[r.params.arguments.limit,r.params.arguments.min_power_kw]),
    [[10,undefined],[1,400]]);
  const changed = {...smaller,connectors:[{type:"CCS2",powerKw:400,count:5}],status:{...smaller.status,total:5}};
  for (const isolated of [changed, {...smaller,siteId:"site-21",siteIds:["site-21"]},
    {...smaller,connectors:[{type:"CHAdeMO",powerKw:400,count:6}]},
    {...smaller,connectors:[{type:"CCS2",powerKw:300,count:6}]},
    {...smaller,connectors:[{type:"CCS2",powerKw:400,count:7}]},
    {...smaller,siteIds:[smaller.siteId,"site-22"]}, {...smaller,operator:"Third party"},
    {...smaller,address:{...smaller.address,number:"4"}}]) {
    assert.equal(await mock([listing,result([isolated])]).client.read(request),null);
  }
  for (const refused of [
    {...request,verifyGeographicSite:()=>Promise.resolve(false)},
    {...request,registerPoints:[...points.slice(1),{...point,evseKey:"DEJETEX"}]},
    {...request,registerPoints:[...points.slice(1),{...point,powerKW:150}]},
    {...request,registerPoints:[...points.slice(1),{...point,connectors:[{sourceValue:"DC CHAdeMO",maximumPowerKW:400}]}]},
  ]) assert.equal(await mock([listing]).client.read(refused),null);
  for (const rival of [{...other,operator:smaller.operator,address:{...other.address,street:"Different 6"}},
    {...other,siteId:smaller.siteId,siteIds:smaller.siteIds,lat:site.latitude+0.006}]) {
    assert.equal(await mock([result([smaller,rival])]).client.read(request),null);
  }
  // A single unfiltered result only promises a maximum. It cannot establish every EVSE's rating.
  assert.equal(await mock([result([smaller])]).client.read(request),null);
});

void test("Gersthofen LEW separates verified 300 kW EVSEs and counts a folded 150 kW group only once", async () => {
  const { directory } = JSON.parse(readFileSync(new URL("../fixtures/viafrei/vaylens-augsburg.json",import.meta.url),"utf8")) as {
    directory:{metadata:Record<string,unknown>;attribution:string;license:string}
  };
  const credits = JSON.parse(readFileSync(new URL("../fixtures/viafrei/vaylens-friedberg.json",import.meta.url),"utf8")) as {
    metadata:Record<string,unknown>;attribution:string;license:string
  };
  const operator="LEW Natur GmbH", latitude=48.411827, longitude=10.876928;
  const pins = [
    {lat:48.41181,lon:10.876964,id:"f853c1e0-9a96-4aa4-8b08-f48a0d83ba81",kw:150},
    {lat:48.411808,lon:10.876878,id:"6b8b6f2d-e2e3-4d15-a06d-101375283179",kw:300},
    {lat:48.411814,lon:10.877035,id:"c24a46bd-7d33-4bbc-a63a-6dd4b96f5c57",kw:150},
  ] as const;
  const stations = pins.map(p => ({lat:p.lat,lon:p.lon,operator,siteId:"afir_vaylens_stat:"+p.id,maxPowerKw:p.kw}));
  const register = {lat:latitude,lon:longitude,operator,maxPowerKw:300,siteId:"bnetza_lsr:48.411827,10.876928:19eb4aaa4869"};
  const listing = {radiusKm:1,sites:[register,...stations],attribution:directory.attribution,license:directory.license,metadataOverride:directory.metadata};
  const points = pins.flatMap((p,i) => [1,2].map(n => ({latitude,longitude,installationId:String(1088589+i),evseKey:"DEISEEA"+i+n,
    powerKW:p.kw,connectors:[{sourceValue:registerCCS,maximumPowerKW:p.kw}]})));
  const request: ViaFreiSite = {operator:"vaylens",registerOperator:operator,city:"Gersthofen",postalCode:"86368",
    address:"Ziegeleistr. 2",registerPoints:points,latitude,longitude,total:6};
  const row = (index:0|1,ids:string[],free:number) => {
    const pin=pins[index], total=ids.length*2;
    return {operator,fromRegister:false,siteId:pin.id,siteIds:ids,lat:pin.lat,lon:pin.lon,
      address:{street:"Ziegeleistraße 2",number:null,postcode:request.postalCode,city:request.city},
      maxPowerKw:pin.kw,connectors:[{type:"CCS2",powerKw:pin.kw,count:total}],
      status:{...jet.status,total,free,occupied:total-free,observedAt:index===0 ? "2026-12-08T19:00:00Z" : lastReport}};
  };
  const live = (r:unknown) => ({radiusKm:1,sites:[r],attribution:credits.attribution,license:credits.license,metadataOverride:credits.metadata});
  const low=row(0,[pins[0].id,pins[2].id],2), high=row(1,[pins[1].id],1);
  const proper = {...request,includePowerGroups:true};
  const partial=mock([listing,live(high)]);
  const selected=await partial.client.read(proper);
  assert.ok(selected);
  assert.deepEqual([selected.total,selected.knownAvailable,selected.knownUnavailable,selected.stale],[2,1,1,true]);
  assert.deepEqual(selected.selectedHardware,{excludedMaximumPowerKW:150,outlets:[["DEISEEA11",300],["DEISEEA12",300]]});
  assert.deepEqual(partial.requests.filter(r=>r.method==="tools/call").map(r=>r.params.arguments.lat),[latitude,high.lat]);
  const full=await mock([listing,live(low),live(high)]).client.read(request);
  assert.ok(full);
  assert.deepEqual([full.total,full.knownAvailable,full.knownUnavailable,full.sourceGroups?.length],[6,3,3,2]);
  assert.equal(full.observedAt,selected.observedAt);
  for (const other of [
    {...low,siteIds:[pins[0].id]}, {...low,siteIds:[pins[0].id,pins[1].id]},
    {...low,siteIds:[pins[0].id,pins[0].id]}, {...low,address:{...low.address,street:"Ziegeleistraße 3"}},
    {...low,connectors:[{type:"CCS2",count:4,powerKw:200}]},
  ]) assert.equal(await mock([listing,live(other)]).client.read(request),null);
  for (const changed of [
    {...listing,sites:[...listing.sites,stations[0]]}, {...listing,sites:listing.sites.slice(1)},
    {...listing,sites:[register,stations[0],stations[1],stations[1]]}, {...listing,metadataOverride:{}},
  ]) assert.equal(await mock([changed]).client.read(proper),null);
  assert.equal(await mock([listing]).client.read({...proper,registerPoints:points.map(p=>({...p,evseKey:"DEISEEA01"}))}),null);
  assert.equal(await mock([listing,live({...high,siteIds:[pins[0].id]})]).client.read(proper),null);
});
