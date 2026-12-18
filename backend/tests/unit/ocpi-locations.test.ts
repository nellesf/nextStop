import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  downloadOcpiLocations, ocpiLocationIndex, readOcpiLocations,
} from "../../src/providers/ich-tanke-strom/ocpi-locations.js";
import { downloadOcpiStatus, OcpiStatusRateLimitError } from "../../src/providers/ich-tanke-strom/ocpi-status.js";
import { SwissLiveClient } from "../../src/providers/ich-tanke-strom/swiss-live-client.js";

const endpoint = "https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/locations";
const observed = "2026-12-18T08:16:15.943Z";
const fetched = "2026-12-18T08:30:00.000Z";
const now = () => new Date(fetched);
const ccs = {
  id: "1", standard: "IEC_62196_T2_COMBO", power_type: "DC",
  max_voltage: 900, max_amperage: 500, max_electric_power: 300_000,
};
const point = {
  uid: "uId-041", evse_id: "FR*073*Eabc*1", status: "AVAILABLE",
  last_updated: "2026-10-30T09:08:23Z", connectors: [ccs],
};
const site = {
  country_code: "FR", party_id: "073", id: "LOC_TEST", publish: true, country: "CHE",
  operator: { name: "Example CPO" }, name: " Test\tBern ", address: "Hauptstrasse 5\t",
  postal_code: "3000", city: "Bern ", coordinates: { latitude: "46.94", longitude: "7.45" },
  evses: [point], last_updated: observed,
};
const second = { ...point, uid: "uId-042", evse_id: "FR*073*Eabc*2" };
const other = { ...site, id: "Other", evses: [second] };

function page(data: unknown[], headers: Record<string, string> = {}, overrides: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ data, status_code: 1000, timestamp: observed, ...overrides }), {
    headers: { "content-type": "application/json; charset=utf-8", "x-limit": "1000",
      "x-total-count": String(data.length), ...headers },
  });
}
const next = { "x-total-count": "2", link: `<${endpoint}?offset=1&limit=1000>; rel="next"` };

void test("follows a short BFE page by returned count, preserving the oldest response clock", async () => {
  const calls: string[] = [];
  const signals = new Set<AbortSignal>();
  const feed = await downloadOcpiLocations({
    now, timeoutMilliseconds: 25_000,
    fetchImplementation(input, init) {
      assert.ok(typeof input === "string");
      calls.push(input);
      assert.equal(init?.redirect, "error");
      assert.ok(init.signal);
      signals.add(init.signal);
      assert.equal(new Headers(init.headers).get("authorization"), null);
      return Promise.resolve(calls.length === 1 ? page([site], next, { timestamp: fetched })
        : page([other], { "x-total-count": "2" }));
    },
  });
  assert.deepEqual(calls, [`${endpoint}?offset=0&limit=1000`, `${endpoint}?offset=1&limit=1000`]);
  assert.equal(signals.size, 1);
  assert.equal(feed.kind, "static");
  assert.equal(feed.observedAt, observed);
  assert.equal(feed.fetchedAt, fetched);
  assert.deepEqual(feed.payload, { data: [site, other] });
  assert.equal(ocpiLocationIndex(feed.payload).size, 2);
});

void test("refuses partial, repeated, inconsistent or redirected OCPI pages", async () => {
  for (const responses of [
    [page([site], { "x-total-count": "2" })],
    [page([site], { ...next, link: next.link.replace("offset=1", "offset=2") })],
    [page([site], { ...next, link: next.link.replace(endpoint, "https://other.invalid") })],
    [page([site], next), page([site], { "x-total-count": "2" })],
    [page([site], next), page([other], { "x-total-count": "3" })],
    [page([site], { "x-limit": "0" })],
    [page([], { "x-total-count": "1" })],
    [page([site], { "content-type": "text/html" })],
    [page([site], {}, { status_code: 3000 })],
    [page([site], {}, { timestamp: "2030-01-01T00:00:00Z" })],
    [page([site], {}, { timestamp: null })],
    [new Response(null, { status: 302, headers: { location: "https://other.invalid" } })],
    [new Response("{", { headers: { "content-type": "application/json" } })],
  ]) {
    let calls = 0;
    await assert.rejects(downloadOcpiLocations({
      now, fetchImplementation: () => Promise.resolve(responses[calls++] ?? new Response(null, { status: 500 })),
    }), /BFE/u);
    assert.equal(calls, responses.length);
  }
});

void test("BFE throttling stops pagination and signals a cooldown without retry", async () => {
  for (const status of [403, 429]) {
    let calls = 0;
    await assert.rejects(downloadOcpiLocations({
      now, fetchImplementation: () => Promise.resolve(++calls === 1 ? page([site], next) : new Response(null, { status })),
    }), OcpiStatusRateLimitError);
    assert.equal(calls, 2);
  }
});

void test("the byte budget and cancellation apply to the entire download", async () => {
  const maximumBytes = (await page([site], next).arrayBuffer()).byteLength + 1;
  let calls = 0;
  await assert.rejects(downloadOcpiLocations({
    now, maximumBytes, fetchImplementation: () => Promise.resolve(
      ++calls === 1 ? page([site], next) : page([other], { "x-total-count": "2" })),
  }), /download limit/u);
  assert.equal(calls, 2);
  await assert.rejects(downloadOcpiLocations({
    now, signal: AbortSignal.abort(), fetchImplementation: () => assert.fail("Cancelled before request"),
  }), { name: "AbortError" });
});

void test("the static hash ignores ordinary status and timestamp changes but detects identity and removals", async () => {
  const hash = async (evse: unknown, timestamp = observed) => (await downloadOcpiLocations({
    now, fetchImplementation: () => Promise.resolve(page([{ ...site, evses: [evse] }], {}, { timestamp })),
  })).sha256;
  const initial = await hash(point);
  assert.equal(await hash({ ...point, status: "CHARGING", last_updated: fetched }, fetched), initial);
  assert.notEqual(await hash({ ...point, uid: "new-uid" }), initial);
  assert.notEqual(await hash({ ...point, status: "REMOVED" }), initial);
  assert.notEqual(await hash({ ...point, status: "PLANNED" }), initial);
});

void test("maps EVSEs, preserves OCPI provenance and never uses Locations status as a live observation", () => {
  const mixed = { ...point, connectors: [ccs, { ...ccs, id: "2", standard: "CHADEMO", max_electric_power: 50_000 }] };
  const payload = { data: [{ ...site, evses: [mixed, { uid: second.uid, evse_id: second.evse_id, connectors: [ccs] }] }] };
  const rows = readOcpiLocations(payload, observed, fetched);
  assert.deepEqual(readOcpiLocations(payload, observed, fetched), rows);
  assert.equal(rows.length, 2);
  const first = rows[0], last = rows[1];
  assert.ok(first?.kind === "observation" && last?.kind === "observation");
  const { location, rawPayload } = first.observation;
  assert.notEqual(location.id, last.observation.location.id);
  assert.equal(location.operatorName, "Example CPO");
  assert.equal(location.name, "Test Bern");
  assert.deepEqual(location.address, { street: "Hauptstrasse 5", city: "Bern", postalCode: "3000" });
  assert.deepEqual(location.coordinate, { latitude: 46.94, longitude: 7.45 });
  assert.deepEqual(rawPayload, { ...site, evses: [mixed] });
  assert.equal(location.chargingPoints.length, 1);
  const evse = location.chargingPoints[0];
  assert.equal(evse?.providerEVSEKey, "FR073EABC1");
  assert.equal(evse.canonicalEVSEIdentity, "FR073EABC1");
  assert.equal(evse.nativeIdentity, point.evse_id);
  assert.equal(evse.maximumPowerKW, 300);
  assert.deepEqual(evse.connectors.map(plug => plug.maximumPowerKW), [300, 50]);
  assert.deepEqual(evse.availability, { state: "unknown", isLive: false });
  assert.deepEqual(evse.sourceReference, {
    sourceRecordId: point.evse_id, sourceUrl: `${endpoint}/FR/073/LOC_TEST`, providerId: "ich_tanke_strom",
    swissStatusIdentity: JSON.stringify(ocpiLocationIndex(payload).get("FR073EABC1")),
    observedAt: observed, fetchedAt: fetched, qualityTier: "authority",
    contentHash: createHash("sha256").update(JSON.stringify(rawPayload)).digest("hex"),
  });
  assert.deepEqual(ocpiLocationIndex(payload).get("FR073EABC1"), {
    country_code: "FR", party_id: "073", location_id: "LOC_TEST", evse_uid: point.uid,
    nativeIdentity: point.evse_id,
  });
});

void test("missing power uses OCPI electrical ratings, never an explicit invalid cap", () => {
  const ratings = { id: "1", standard: "IEC_62196_T2_COMBO", power_type: "DC", max_voltage: 600, max_amperage: 500 };
  for (const [plug, power] of [
    [ratings, 300],
    [{ ...ratings, max_electric_power: 149_999 }, 149],
    [{ ...ratings, power_type: "AC_3_PHASE", max_voltage: 230, max_amperage: 32 }, 22],
    [{ ...ratings, max_electric_power: 0 }, undefined],
    [{ ...ratings, max_voltage: -1 }, undefined],
    [{ ...ratings, max_electric_power: "300000" }, undefined],
  ] as const) {
    const row = readOcpiLocations({ data: [{ ...site, evses: [{ ...point, connectors: [plug] }] }] }, observed, fetched)[0];
    if (power === undefined) assert.equal(row?.kind, "quarantine");
    else {
      assert.ok(row?.kind === "observation");
      assert.equal(row.observation.location.chargingPoints[0]?.maximumPowerKW, power);
    }
  }
});

void test("duplicate normalized public IDs or status tuples invalidate both claims, including malformed ones", () => {
  for (const duplicate of [
    { ...second, evse_id: "FR073EABC1", connectors: [] },
    { ...second, evse_id: point.evse_id, uid: ".." },
    { ...second, uid: point.uid },
    { uid: point.uid },
  ]) {
    for (const evses of [[duplicate, point], [point, duplicate]]) {
      const payload = { data: [{ ...site, evses }] };
      assert.equal(ocpiLocationIndex(payload).size, 0);
      assert.deepEqual(readOcpiLocations(payload, observed, fetched).map(row => row.kind), ["quarantine", "quarantine"]);
    }
  }
  assert.equal(ocpiLocationIndex({ data: [site, { ...other, evses: [{ ...second, uid: point.uid }] }] }).size, 2);
});

void test("private, removed, planned and foreign sites do not enter the Swiss inventory", () => {
  const payload = { data: [
    { ...site, evses: [] }, site,
    { ...other, publish: false }, { ...other, country: "LIE" },
    { ...other, evses: [{ ...point, status: "REMOVED" }, { ...point, status: "PLANNED" }] },
  ] };
  assert.deepEqual([...ocpiLocationIndex(payload).keys()], ["FR073EABC1"]);
  assert.deepEqual(readOcpiLocations(payload, observed, fetched).map(row => row.kind), ["observation"]);
  assert.throws(() => readOcpiLocations({ data: [] }, observed, fetched));
  assert.throws(() => readOcpiLocations({ data: [{ ...site, evses: [] }] }, observed, fetched));
});

void test("quarantines missing OCPI evidence and implausible locations", () => {
  for (const invalid of [
    { ...site, id: "../invalid" }, { ...site, operator: {} }, { ...site, publish: null },
    { ...site, evses: [{ ...point, uid: null }] }, { ...site, evses: [{ ...point, evse_id: null }] },
    { ...site, coordinates: { latitude: "53.55", longitude: "9.96" } },
  ]) {
    const result = readOcpiLocations({ data: [invalid] }, observed, fetched)[0];
    assert.equal(result?.kind, "quarantine");
  }
});

void test("a Swiss candidate's normalized public ID reads only its exact OCPI address", async () => {
  const feed = await downloadOcpiLocations({
    now, fetchImplementation: () => Promise.resolve(page([site, other])),
  });
  const [first] = readOcpiLocations(feed.payload, feed.observedAt, feed.fetchedAt);
  assert.ok(first?.kind === "observation");
  const evse = first.observation.location.chargingPoints[0];
  const key = evse?.providerEVSEKey;
  const stored = evse?.sourceReference.swissStatusIdentity;
  assert.ok(stored);
  assert.ok(key);
  const calls: string[] = [];
  const client = new SwissLiveClient({
    now, locations: () => assert.fail("Unexpected static download"), changes: () => assert.fail("Unexpected bulk request"),
    status: (address, options) => downloadOcpiStatus(address, {
      ...options,
      fetchImplementation: url => {
        assert.ok(typeof url === "string");
        calls.push(url);
        const reply = Response.json({
          status_code: 1000, timestamp: fetched, data: { status: "CHARGING", last_updated: observed },
        });
        return Promise.resolve(Object.defineProperty(reply, "url", { value: url }));
      },
    }),
  });
  const signal = new AbortController().signal;
  const result = await client.readTargeted([key], signal, [stored]);
  assert.deepEqual(calls, ["https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/status/FR/073/LOC_TEST/evses/uId-041"]);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.providerEVSEKey, key);
  assert.equal(result[0]?.state, "occupied");
  assert.equal(result[0]?.nativeIdentity, point.evse_id);
  assert.equal((await client.readTargeted(["FR073EABC2"], signal, [stored]))[0]?.state, "unknown");
  await assert.rejects(client.readTargeted([key], signal, [stored.replace(point.uid, "..")]), /identity/u);
  await assert.rejects(client.readTargeted([key], signal, [stored, stored.replace(point.uid, second.uid)]), /Conflicting/u);
  await assert.rejects(client.readTargeted([key], signal, [stored, stored.replace(point.evse_id, second.evse_id)]), /Conflicting/u);
  assert.equal(calls.length, 1);
});
