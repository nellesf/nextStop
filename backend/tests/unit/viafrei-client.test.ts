import assert from "node:assert/strict";
import test from "node:test";
import { ViaFreiClient, type ViaFreiSite } from "../../src/providers/viafrei/client.js";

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
function mock(results: readonly unknown[]) {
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
    if (raw instanceof Response) return Promise.resolve(raw);
    const { metadataOverride, ...structuredContent } = raw as { attribution?: string; license?: string; metadataOverride?: object };
    const isMonta = structuredContent.attribution?.includes("Monta");
    const source = isMonta ? "afir_monta" : "afir_edri", dynamic = source + "_dyn", inventory = source + "_stat";
    const metadata = { attribution: structuredContent.attribution, license: structuredContent.license, sources: [dynamic, inventory],
      registerSources: [dynamic, inventory], licenses: { [dynamic]: isMonta ? "CC0 1.0" : "LICENSE_FREE_USE_OPEN_DATA",
        [inventory]: isMonta ? "LICENSE_FREE_USE_OPEN_DATA" : "CC0 1.0" }, ...metadataOverride };
    return Promise.resolve(new Response("event: message\r\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: { _meta: metadata, structuredContent } }) + "\r\n\r\n", { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
  };
  return { client: new ViaFreiClient(fetcher, () => now), requests };
}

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
    result([jet, ...Array.from({ length: 9 }, () => ({ fromRegister: true }))]),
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
