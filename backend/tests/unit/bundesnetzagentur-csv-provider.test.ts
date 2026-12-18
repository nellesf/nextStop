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
import { isMotorwayServiceArea } from "../../src/providers/bundesnetzagentur/motorway-service-area.js";

const fixturePath = fileURLToPath(
  new URL("../fixtures/bundesnetzagentur/sample.csv", import.meta.url),
);
const options = {
  filePath: fixturePath,
  observedAt: "2026-07-07T00:00:00.000Z",
  fetchedAt: "2026-08-14T07:00:00.000Z",
} as const;

void test("preserves single-site authority evidence without a second carriageway or an operator allowlist", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nextstop-rest-area-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "standalone.csv");
  const original = await readFile(fixturePath, "utf8");
  const source = original
    .replace("Nordstraße;1;;", "Herpfenried;0;Rastanlage Streitheimer Forst Nord - Autobahn A8 Fahrtrichtung Dreieck Karlsruhe;")
    .replace(";Autohof Nord;;", ";Rastanlage Streitheimer Forst Nord (130);;");
  await writeFile(file, source);
  const { observations } = await collectFixture(file);
  const location = observations.find(({ location }) => location.sourceReference.sourceRecordId === "1000001")?.location;
  assert.equal(location?.sourceReference.motorwayServiceArea, true);
  assert.equal(location?.motorwayAnchor, undefined);
  assert.equal(location?.motorwaySide, undefined);
  assert.equal(location?.chargingPoints[0]?.sourceReference.motorwayServiceArea, undefined);
  assert.equal((await collectFixture()).observations[0]?.location.sourceReference.motorwayServiceArea, undefined);
});

void test("recognizes independently named motorway locations and rejects ordinary exits and conflicting evidence", () => {
  for (const [name, supplement, street] of [
    ["Rastanlage Streitheimer Forst Süd (127)", "Rastanlage Streitheimer Forst Süd - Autobahn A8 Fahrtrichtung Salzburg", "Herpfenried"],
    ["Martinsberg Nord - A96 - Fahrtrichtung Lindau (133)", "", ""],
    ["Parkplatz mit WC", "", "BAB 9"],
    ["Raststätte", "A 1", ""],
    ["Autobahnraststätte Schönberg", "", ""],
    ["Rastanlage Heckengäu", "Rastanlage Heckengäu - Fahrtrichtung Salzburg", ""],
  ] as const) assert.equal(isMotorwayServiceArea(name, supplement, street), true, name);

  for (const [name, supplement, street] of [
    ["Gewerbegebiet", "A8 Fahrtrichtung Ulm", "Augsburger Straße"],
    ["Autohof Nord", "A 8 Fahrtrichtung München", ""],
    ["Raststätte", "A8 Ausfahrt 23", ""],
    ["Ladepark", "A8", "Bahnhofstraße"],
    ["Bahnhof Nord (130)", "", "Herpfenried"],
    ["Waldparkplatz", "B2 Fahrtrichtung Augsburg", ""],
    ["Rastanlage", "A8 beide Richtungen", ""],
    ["Duwelsiepen - A45 - Fahrtrichtung Aschaffenburg", "Duwelsiepen - A8 - Fahrtrichtung Aschaffenburg", ""],
  ] as const) assert.equal(isMotorwayServiceArea(name, supplement, street), false, name);
});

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

void test("published register cable uniqueness spans all operators and quarantined raw rows", async t => {
  const directory = await mkdtemp(join(tmpdir(), "plenitude-register-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = await readFile(new URL("../fixtures/bundesnetzagentur/plenitude.csv", import.meta.url), "utf8");
  // The actual H001304 duplicate in the fixture is retained even after the second site becomes unlocatable.
  const source = original.replace("1158920;Plenitude On The Road  S.r.l.", "1158920;Foreign operator")
    .replace(/(1158920;[^\n]*?);[0-9]{2},[0-9]+;/u, "$1;99;")
    .replaceAll("DE*BEC*H001637-", "DE*PLN*H001637*")
    .replace("DE*BEC*H001303-3", "DE*BEC*H001305-3");
  const path = join(directory, "register.csv"); await writeFile(path,source);
  const { observations, quarantines } = await collectFixture(path);
  const keys = (id: string) => observations.find(r => r.location.sourceReference.sourceRecordId === id)
    ?.location.chargingPoints.map(p => p.sourceReference.plenitudeCableKeys);
  assert.deepEqual(keys("1137325"), [["DEPLNEH0016371"], ["DEPLNEH0016372", "DEPLNEH0016373"]]);
  assert.deepEqual(keys("1137483"), [["DEPLNEH0013031"], undefined]);
  assert.deepEqual(keys("1137484"), [undefined, undefined]);
  assert.ok(quarantines.some(q => q.sourceRecordId === "1158920"));
});
