import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { eroundFile, readERoundPublication } from "../../src/providers/viafrei/eround-publication.js";
import fixture from "../fixtures/viafrei/eround-identified-static.json" with { type:"json" };

const now = new Date("2026-12-10T07:00:00Z");
const publish = (payload: unknown) => readERoundPublication(Readable.from([Buffer.from(JSON.stringify(payload))]),now);
const roesrath = "1b498fb974d54f205e878acbc042e8b0";

void test("eRound excludes disputed IDs, changed equipment and incomplete publication envelopes", async () => {
  assert.deepEqual((await publish(fixture)).neighbours[roesrath],[]);
  const altered = structuredClone(fixture);
  const table = altered.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!;
  const source = table.energyInfrastructureSite.find(s => s.idG === roesrath)!;
  source.energyInfrastructureStation[0]!.refillPoint[0]!.aegiElectricChargingPoint.connector[0]!.maxPowerAtSocket = 150_000;
  assert.equal((await publish(altered)).neighbours[roesrath],undefined);
  const contradicting = structuredClone(fixture);
  const sites = contradicting.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
  const competitor = structuredClone(sites.find(s => s.idG === roesrath)!);
  competitor.idG = "f".repeat(32); sites.push(competitor);
  assert.equal((await publish(contradicting)).neighbours[roesrath],undefined);
  const incorrect = structuredClone(fixture);
  incorrect.payload.aegiEnergyInfrastructureTablePublication.publicationCreator.nationalIdentifier="Other";
  await assert.rejects(publish(incorrect),/publication/u);
  table.idG = "another table";
  await assert.rejects(publish(altered),/publication/u);
  await assert.rejects(readERoundPublication(Readable.from([Buffer.from(JSON.stringify(fixture).slice(0,-15))]),now));
});

void test("a second site claiming the official installation number invalidates a current metered-pair receipt nationwide", async () => {
  const rottweil = "1fb754d66c3b1d4d2026b80f6db79871";
  const evidence = "metered-pair:" + rottweil;
  assert.deepEqual((await publish(fixture)).neighbours[evidence],[]);
  const altered = structuredClone(fixture);
  const sites = altered.payload.aegiEnergyInfrastructureTablePublication.energyInfrastructureTable[0]!.energyInfrastructureSite;
  const rival = structuredClone(sites.find(s => s.idG === rottweil)!);
  rival.idG = "9".repeat(32);
  for (const station of rival.energyInfrastructureStation) {
    station.locationReference.locAreaLocation.coordinatesForDisplay.latitude += 1;
    for (const refill of station.refillPoint) {
      refill.aegiElectricChargingPoint.idG += "-other";
      for (const identifier of refill.aegiElectricChargingPoint.externalIdentifier) identifier.identifier += "X";
    }
  }
  sites.push(rival);
  const receipt = await publish(altered);
  assert.deepEqual(receipt.neighbours[rottweil],[]);
  assert.equal(receipt.neighbours[evidence],undefined);
});

void test("static version checks require the fixed offer, filename, media type and bounded content length", async () => {
  const good = {"content-type":"application/octet-stream","content-length":"8400000","content-disposition":'attachment; filename="961625658278940672-2026-12-10T00:00:27.json"'};
  const checked = (headers: Record<string,string>) => eroundFile("HEAD",(_url,init) => {
    assert.equal(init?.method,"HEAD"); assert.equal(init?.redirect,"error");
    return Promise.resolve(new Response(null,{headers}));
  },new AbortController().signal);
  assert.equal((await checked(good)).version,"2026-12-10T00:00:27Z");
  for (const invalid of [{...good,"content-type":"text/html"},{...good,"content-disposition":"attachment"},
    {...good,"content-length":"0"},{...good,"content-length":String(33*1024*1024)}]) await assert.rejects(checked(invalid),/headers/u);
});
