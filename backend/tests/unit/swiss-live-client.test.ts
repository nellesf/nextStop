import assert from "node:assert/strict";
import test from "node:test";

import { SwissLiveClient } from "../../src/providers/ich-tanke-strom/swiss-live-client.js";
import {
  OcpiStatusRateLimitError, OcpiStatusOverflowError, readOcpiStatusRecord, type OcpiStatusKey,
} from "../../src/providers/ich-tanke-strom/ocpi-status.js";

const current = "2026-12-18T10:00:00.000Z";
const now = () => new Date(current);
const ids = Array.from({ length: 10 }, (_, index) => "CHABCE" + String(100 + index));
const site = { country: "CHE", country_code: "DE", party_id: "ABC", id: "station", publish: true,
  evses: ids.map((evse_id, index) => ({ evse_id, uid: String(index), status: "AVAILABLE" })) };
const locations = () => Promise.resolve({ payload: { data: [site] }, sha256: "f".repeat(64), kind: "static" as const,
  observedAt: current, fetchedAt: current, lastModified: current });
const key = (index: number) => ({ country_code: "DE", party_id: "ABC", location_id: "station", evse_uid: String(index) });
const row = (id: OcpiStatusKey, status = "CHARGING") => readOcpiStatusRecord({
  ...id, status, last_updated: "2026-11-07T01:00:00Z",
}, current, current);

void test("targeted Swiss queries reuse only the public directory and never the Locations status", async () => {
  let directories = 0, singles = 0;
  const client = new SwissLiveClient({ now, locations: () => { directories++; return locations(); },
    status: id => { singles++; return Promise.resolve(id.evse_uid === "1" ? undefined : row(id)); } });
  const result = await client.read([ids[0]!, ids[0]!, "CHABCE900"]);
  assert.deepEqual(result.observations.map(o => o.state), ["occupied", "unknown"]);
  assert.equal(result.observations[0]?.sourceReference.providerUpdatedAt, "2026-11-07T01:00:00.000Z");
  assert.equal(result.observations[1]?.sourceReference.lookupFailure, "unmapped");
  assert.equal((await client.read([ids[1]!])).observations[0]?.sourceReference.lookupFailure, "not_found");
  assert.equal(directories, 1);
  assert.equal(singles, 2);
});

void test("a Swiss delta covers only exact requested identifiers and quiet points are individually checked", async () => {
  let changes = 0;
  const detail: string[] = [];
  const client = new SwissLiveClient({ now, locations, changes: from => {
    changes++;
    assert.equal(from, "2026-12-18T09:30:00.000Z");
    return Promise.resolve({ observedAt: current, fetchedAt: current, sha256: "0".repeat(64),
      records: [row(key(9)), row({ ...key(7), location_id: "next-door" }),
        ...ids.slice(0, 7).map((_, i) => row(key(i)))] });
  }, status: id => { detail.push(id.evse_uid); return Promise.resolve(row(id, "AVAILABLE")); } });
  const values = (await client.read(ids.slice(0, 8))).observations;
  assert.equal(changes, 1);
  assert.deepEqual(detail, ["7"]);
  assert.deepEqual(values.map(r => r.providerEVSEKey), ids.slice(0, 8));
  assert.equal(values[7]?.state, "available");
  await client.read();
  assert.deepEqual(detail, ["7"]);
});

void test("incomplete delta falls back in pairs, never accepts a mismatched status or invalid demand", async () => {
  let count = 0, peak = 0;
  const client = new SwissLiveClient({ now, locations, changes: () => Promise.reject(new OcpiStatusOverflowError()),
    status: async id => {
      peak = Math.max(peak, ++count);
      await Promise.resolve();
      count--;
      return row(id);
    } });
  assert.equal((await client.read(ids)).observations.length, ids.length);
  assert.equal(peak, 2);
  await assert.rejects(client.read(["../"]), /Invalid Swiss demand/u);
  await assert.rejects(client.read([]), /Invalid Swiss demand/u);
  const mismatch = new SwissLiveClient({ now, locations, status: () => Promise.resolve(row(key(1))) });
  await assert.rejects(mismatch.read([ids[0]!]), /status request failed/u);
});

void test("rate limits on the BFE directory or status stop subsequent requests to either endpoint", async () => {
  for (const phase of ["directory", "status"]) {
    let calls = 0;
    const client = new SwissLiveClient({ now, locations: () => {
      calls++;
      if (phase === "directory") throw new OcpiStatusRateLimitError();
      return locations();
    }, status: () => { calls++; throw new OcpiStatusRateLimitError(); } });
    await assert.rejects(client.read([ids[0]!]), OcpiStatusRateLimitError);
    await assert.rejects(client.read([ids[1]!]), OcpiStatusRateLimitError);
    assert.equal(calls, phase === "directory" ? 1 : 2);
  }
});
