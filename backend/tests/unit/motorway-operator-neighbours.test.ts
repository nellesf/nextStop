import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import type {
  MotorwayClaim,
  MotorwayOperatorInventory,
} from "../../src/domain/motorway-operator-neighbours.js";
import type { NormalizedChargingLocation } from "../../src/domain/normalized-charging.js";

void test("a named authority neighbour and two operator sites independently split the Eifel installations", async () => {
  const at = "2026-12-10T08:42:16Z";
  const locations: NormalizedChargingLocation[] = [];
  for await (const r of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/eifel.csv", import.meta.url)),
    observedAt: at,
    fetchedAt: at,
  }))
    if (r.kind === "observation") locations.push(r.observation.location);
  function site(
    id: string,
    address: string,
    latitude: number,
    longitude: number,
    issuerKey: string,
  ): MotorwayOperatorInventory {
    return {
      providerId: "enbw",
      locationId: id,
      nativeSiteId: id,
      operatorName: "ENBW",
      city: "Niederöfflingen",
      postalCode: "54533",
      address,
      latitude,
      longitude,
      points: [{ evseKey: issuerKey, powerKW: 300, connector: "DC Fahrzeugkupplung Typ Combo 2 (CCS)" }],
      hasNeighbourhoodReceipt: true,
      sourceUrl: "https://example.test/" + id,
      observedAt: at,
      fetchedAt: at,
      contentHash: "a".repeat(64),
    };
  }
  const east = site("310890", "A1, Raststätte Eifel Ost 1", 50.07014, 6.880988, "DEEBWE9050591");
  const west = site("310900", "BAB1, Autobahnraststätte Eifel West", 50.068478, 6.880325, "DEEBWE9050611");
  const register = bundesnetzagenturDescriptor.id;
  const sides = (sites: MotorwayOperatorInventory[], claims: MotorwayClaim[] = [], input = locations) =>
    Object.fromEntries(
      assignMotorwayServiceAreas(input, sites, register, claims)
        .filter((l) => l.operatorName.startsWith("EnBW"))
        .map((l) => [l.sourceReference.sourceRecordId, l.motorwaySide?.own.name]),
    );
  const expected = {
    "1025141": "Eifel West",
    "1025159": "Eifel Ost",
    "1025745": "Eifel Ost",
    "1025778": "Eifel West",
  };
  const initial = { ...expected, "1025745": undefined, "1025778": undefined };
  const documented = assignMotorwayServiceAreas(locations, [west, east], register, []).find(
    (l) => l.sourceReference.sourceRecordId === "1025778",
  )?.motorwaySide;
  assert.equal(documented?.operatorMemberships?.[0]?.site.locationId, west.locationId);
  assert.equal(documented?.operatorMemberships?.[0]?.oppositeSite.contentHash, east.contentHash);
  assert.equal(documented?.operatorMemberships?.[0]?.site.fetchedAt, at);
  assert.deepEqual(sides([west, east]), expected);
  assert.deepEqual(sides([east, west], [], locations.toReversed()), expected);
  assert.deepEqual(sides([east]), initial);
  assert.deepEqual(sides([east, { ...west, hasNeighbourhoodReceipt: false }]), initial);
  assert.deepEqual(sides([east, { ...west, address: "Eifel Ost" }]), initial);
  assert.deepEqual(
    sides([{ ...east, address: "A1, Raststätte Eifel Ost, Fahrtrichtung West" }, west]),
    initial,
  );
  assert.deepEqual(sides([{ ...east, address: "Eifel Ost und Nord" }, west]), initial);
  assert.deepEqual(sides([east, { ...west, postalCode: "54534" }]), initial);
  assert.deepEqual(
    sides([east, { ...west, points: [{ evseKey: "DEOTH00001", powerKW: 300, connector: "CCS" }] }]),
    initial,
  );
  assert.deepEqual(sides([east, west, { ...west, locationId: "third", operatorName: "Unknown" }]), initial);
  const blocker: MotorwayClaim = {
    providerId: "chargecloud",
    locationId: "rejected",
    operatorNames: [],
    latitude: west.latitude,
    longitude: west.longitude,
  };
  assert.deepEqual(sides([east, west], [blocker]), initial);
  assert.deepEqual(
    sides([east, west], [{ ...blocker, latitude: null, longitude: null, operatorNames: ["ENBW"] }]),
    initial,
  );
  assert.deepEqual(sides([east, west], [{ ...blocker, operatorNames: ["Different operator"] }]), expected);
  const displaced = locations.map((l) =>
    l.sourceReference.sourceRecordId === "1025778"
      ? { ...l, coordinate: { latitude: 50.068478, longitude: 6.8794 } }
      : l,
  );
  assert.deepEqual(sides([east, west], [], displaced), initial);
});
