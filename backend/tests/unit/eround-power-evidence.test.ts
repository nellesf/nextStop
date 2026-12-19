import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import directory from "../../src/providers/viafrei/eround-directory.generated.json" with { type: "json" };
import type { ERoundStaticReceipt } from "../../src/providers/viafrei/eround-metered-pairs.js";
import { eroundPowerEvidence } from "../../src/providers/viafrei/eround-power-evidence.js";
import { readERoundPublication } from "../../src/providers/viafrei/eround-publication.js";
import { eroundCatalogueSeedHash } from "../../src/providers/viafrei/eround-seeds.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";
import multiple from "../fixtures/viafrei/eround-autostrom-static.json" with { type: "json" };
import fixture from "../fixtures/viafrei/eround-identified-static.json" with { type: "json" };

const now = new Date("2026-12-10T07:00:00Z");
const rottweil = "1fb754d66c3b1d4d2026b80f6db79871";
async function read(payload: unknown, checkedAt = now) {
  const body = Buffer.from(JSON.stringify(payload));
  const publication = await readERoundPublication(Readable.from([body]), checkedAt);
  const publishedAt = new Date(publication.publishedAt);
  const version = new Date(+publishedAt + 10_000);
  return {
    knownVersion: version, verifiedVersion: version, checkedAt, publishedAt, seedHash: eroundCatalogueSeedHash,
    bodyHash: publication.hash, neighbours: publication.neighbours,
  };
}

void test("eRound supports a confirmed installation, excluding the repeated Rösrath installation numbers", async () => {
  const receipt = await read(fixture);
  const result = eroundPowerEvidence(receipt, now);
  assert.deepEqual(result, [{
    providerId: "eround", locationId: rottweil, installationId: "1011473",
    operatorName: "Comfortcharge GmbH", postalCode: "78628", latitude: 48.15678, longitude: 8.63446,
    sourceUrl: directory.source, observedAt: "2026-12-10T00:00:13.150Z", fetchedAt: now.toISOString(),
    contentHash: createHash("sha256").update(JSON.stringify(fixture)).digest("hex"),
    points: ["DECC2ECC22400044CMP01", "DECC2ECC22400044CMP02"].map(evseKey => ({ evseKey, powerKW: 200, connector: registerCCS })),
  }]);
  // An exact copy of the original publication already has a full installation index.
  const original = { ...receipt, bodyHash: directory.sourceSHA256, seedHash: directory.sourceSHA256, neighbours: { [rottweil]: [] } };
  assert.equal(eroundPowerEvidence(original, now).length, 1);
  assert.deepEqual(eroundPowerEvidence({ ...original, publishedAt: new Date(+receipt.publishedAt + 1) }, now), []);
  assert.deepEqual(eroundPowerEvidence({ ...original, bodyHash: receipt.bodyHash }, now), []);
});

void test("no power without an admitted, unchanged and unambiguous directory receipt", async () => {
  const receipt = await read(fixture);
  assert.deepEqual(eroundPowerEvidence(undefined, now), []);
  const invalid: Partial<ERoundStaticReceipt>[] = [
    { knownVersion: new Date(+receipt.verifiedVersion + 1) }, { verifiedVersion: null },
    { publishedAt: null }, { checkedAt: null }, { checkedAt: new Date(NaN) },
    { checkedAt: new Date(+now + 1) }, { checkedAt: receipt.publishedAt },
    { publishedAt: new Date(+receipt.verifiedVersion - 3_600_001) },
    { bodyHash: null }, { bodyHash: "invalid" }, { seedHash: "a".repeat(64) },
    { neighbours: null }, { neighbours: {} }, { neighbours: { ...receipt.neighbours, [rottweil]: [{latitude: 48.15678, longitude: 8.63446}] } },
  ];
  for (const change of invalid) assert.deepEqual(eroundPowerEvidence({ ...receipt, ...change }, now), []);
  const delayed = new Date(+receipt.publishedAt + 48 * 3_600_000 + 1);
  assert.deepEqual(eroundPowerEvidence({ ...receipt, checkedAt: delayed }, delayed), []);
});

void test("changing a single socket, rating, pin or EVSE withdraws the installation evidence", async () => {
  for (const field of ["socket", "rating", "pin", "duplicate"]) {
    const altered = structuredClone(fixture);
    const sites = altered.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
    const station = sites.find(s => s.idG === rottweil)!.energyInfrastructureStation[0]!;
    const point = station.refillPoint[0]!.aegiElectricChargingPoint;
    if (field === "socket") point.connector[0]!.connectorType.value = "chademo";
    if (field === "rating") point.connector[0]!.maxPowerAtSocket = 300_000;
    if (field === "pin") station.locationReference.locAreaLocation.coordinatesForDisplay.longitude += 0.0001;
    if (field === "duplicate") station.refillPoint[1]!.aegiElectricChargingPoint.externalIdentifier = point.externalIdentifier;
    assert.deepEqual(eroundPowerEvidence(await read(altered), now), []);
  }
});

void test("each confirmed installation keeps its supplier site ID and requires unique numbers in the replacement", async () => {
  const checkedAt = new Date("2026-12-18T07:00:00Z");
  const receipt = await read(multiple, checkedAt);
  const result = eroundPowerEvidence(receipt, checkedAt);
  assert.equal(result.length, 6);
  assert.equal(new Set(result.map(site => site.locationId)).size, 2);
  assert.equal(new Set(result.map(site => site.installationId)).size, 6);
  assert.equal(new Set(result.flatMap(site => site.points.map(p => p.evseKey))).size, 12);
  assert.ok(result.every(site => site.operatorName === "Westfalen Weser Ladeservice GmbH"));
  assert.deepEqual(eroundPowerEvidence({ ...receipt, seedHash: directory.sourceSHA256 }, checkedAt), []);
  const changed = structuredClone(multiple);
  const sites = changed.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
  const first = sites[0]!.energyInfrastructureStation[0]!;
  sites[1]!.energyInfrastructureStation[0]!.externalIdentifier = first.externalIdentifier;
  const conflict = await read(changed, checkedAt);
  assert.deepEqual(conflict.neighbours[sites[0]!.idG], []);
  assert.deepEqual(eroundPowerEvidence(conflict, checkedAt), []);
});
