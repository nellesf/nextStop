import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type {
  NormalizedLocationObservation,
  QuarantinedProviderRecord,
} from "../../src/domain/normalized-charging.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";

const fixturePath = fileURLToPath(
  new URL("../fixtures/bundesnetzagentur/sample.csv", import.meta.url),
);
const options = {
  filePath: fixturePath,
  observedAt: "2026-07-07T00:00:00.000Z",
  fetchedAt: "2026-08-14T07:00:00.000Z",
} as const;

void test("maps numbered charging-point blocks as EVSEs, not their connectors", async () => {
  const result = await collectFixture();

  assert.equal(result.observations.length, 3);
  assert.equal(result.quarantines.length, 1);

  const location = result.observations[0]?.location;
  assert.ok(location);
  assert.equal(location.name, "Autohof Nord");
  assert.equal(location.chargingPoints.length, 2);
  assert.equal(location.chargingPoints[0]?.connectors.length, 2);
  assert.equal(location.chargingPoints[0]?.maximumPowerKW, 149);
  assert.equal(location.chargingPoints[0]?.canonicalEVSEIdentity, "DEABCE1001");
  assert.equal(location.chargingPoints[0]?.identityDecision, "exact");
  assert.equal(location.chargingPoints[1]?.canonicalEVSEIdentity, undefined);
  assert.equal(location.chargingPoints[1]?.identityDecision, "unresolved");
  assert.equal(location.chargingPoints[1]?.availability.state, "unknown");
  assert.equal(location.chargingPoints[1]?.availability.isLive, false);
});

void test("keeps maintenance records normalized but inactive", async () => {
  const result = await collectFixture();
  const maintenance = result.observations.find(
    (observation) => observation.location.sourceReference.sourceRecordId === "1000003",
  );

  assert.ok(maintenance);
  assert.equal(maintenance.location.active, false);
});

void test("quarantines implausible provider coordinates without retaining raw values", async () => {
  const result = await collectFixture();

  assert.deepEqual(result.quarantines, [
    {
      rowNumber: 7,
      sourceRecordId: "1000004",
      issueCodes: ["implausible_german_coordinate"],
    },
  ]);
  assert.doesNotMatch(JSON.stringify(result.quarantines), /Fehler GmbH/u);
});

void test("creates stable source, location, point, and content identities", async () => {
  const first = await collectFixture();
  const second = await collectFixture();

  assert.deepEqual(first, second);
  const location = first.observations[0]?.location;
  assert.ok(location);
  assert.match(location.id, /^[0-9a-f-]{36}$/u);
  assert.match(location.chargingPoints[0]?.id ?? "", /^[0-9a-f-]{36}$/u);
  assert.match(location.sourceReference.contentHash, /^[0-9a-f]{64}$/u);
  assert.equal(location.sourceReference.providerId, "bundesnetzagentur_ladesaeulenregister");
  assert.equal(location.sourceReference.qualityTier, "authority");
});

void test("reads the Windows-1252 register and split UTF-8 bytes with the same identities", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bnetza-encoding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await readFile(fixturePath, "utf8");
  const header = fixture.slice(fixture.indexOf("Ladeeinrichtungs-ID;")).split("\n")[0]!;
  // Original CC BY 4.0 register row 1039462, published 2026-11-12 by bundesnetzagentur.de.
  const original = "1039462;IONITY GmbH;;In Betrieb;Schnellladeeinrichtung;1;350;15.02.2019;Köschinger Forst Ost;0;;85120;Hepberg;Landkreis Eichstätt;Bayern;48,836599;11,472234;;;;Keine Angabe;;;DC Fahrzeugkupplung Typ Combo 2 (CCS);350;;;;;;;;;;;;;;;;;;;;;;";
  const second = original.replace("1039462;IONITY GmbH", "1000001;Prüfbetrieb – Nord");
  const csv = [header, original, second, ""].join("\n");

  for (const boundary of ["ße;", "öschinger"]) {
    const offset = Buffer.from(csv).indexOf(Buffer.from(boundary));
    const prefix = "x".repeat(64 * 1024 - offset - 2) + "\n";
    const bytes = Buffer.from(prefix + csv);
    assert.equal(bytes[65535], 0xc3);
    const utf8Path = join(directory, "utf8.csv");
    const legacyPath = join(directory, "windows1252.csv");
    await writeFile(utf8Path, bytes);
    await writeFile(legacyPath, Buffer.from((prefix + csv).replace("–", "\u0096"), "latin1"));
    const utf8 = await collectFixture(utf8Path);
    const legacy = await collectFixture(legacyPath);
    assert.deepEqual(legacy, utf8);
    assert.equal(legacy.quarantines.length, 0);
    assert.equal(legacy.observations.length, 2);
    const location = legacy.observations[0]!.location;
    assert.equal(location.operatorName, "IONITY GmbH");
    assert.equal(location.sourceReference.sourceRecordId, "1039462");
    assert.equal(location.address.street, "Köschinger Forst Ost");
    assert.deepEqual(location.coordinate, { latitude: 48.836599, longitude: 11.472234 });
    assert.equal(legacy.observations[1]!.location.operatorName, "Prüfbetrieb – Nord");
  }
});

async function collectFixture(filePath = fixturePath): Promise<Readonly<{
  observations: NormalizedLocationObservation[];
  quarantines: QuarantinedProviderRecord[];
}>> {
  const observations: NormalizedLocationObservation[] = [];
  const quarantines: QuarantinedProviderRecord[] = [];
  for await (const result of readBundesnetzagenturCSV({ ...options, filePath })) {
    if (result.kind === "observation") {
      observations.push(result.observation);
    } else {
      quarantines.push(result.quarantine);
    }
  }
  return { observations, quarantines };
}
