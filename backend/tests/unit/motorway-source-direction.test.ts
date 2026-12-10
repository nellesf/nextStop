import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { MotorwayClaim, MotorwayOperatorInventory } from "../../src/domain/motorway-operator-neighbours.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import type { NormalizedChargingLocation } from "../../src/domain/normalized-charging.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const asOf = "2026-12-10T07:00:00Z";

// Eco-Movement 321028/321535 and the 12 November register list the same six
// 350 kW EVSEs on each side. The original source addresses omit Ost/West.
function eifelInventory(
  locationId: string,
  nativeSiteId: string,
  address: string,
  latitude: number,
  longitude: number,
  outletPrefix: string,
  contentHash: string,
): MotorwayOperatorInventory {
  return {
    providerId: "ionity_ecomovement",
    hasNeighbourhoodReceipt: true,
    locationId,
    nativeSiteId,
    operatorName: "IONITY",
    city: "Niederöfflingen",
    postalCode: "54533",
    address,
    latitude,
    longitude,
    observedAt: "2026-12-09T04:38:04Z",
    fetchedAt: asOf,
    sourceUrl: "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/" + locationId,
    contentHash,
    points: Array.from({ length: 6 }, (_, index) => ({
      evseKey: outletPrefix + (index + 1),
      powerKW: 350,
      connector: ccs,
    })),
  };
}

void test("unnamed motorway directions require exact paired pins, distinct anchors and complete inventories", async () => {
  const east = eifelInventory(
    "321028",
    "IONITY-118",
    "A1 BAB A48 Eifel",
    50.070186,
    6.880905,
    "DEIOYE21160",
    "a1816765f149ad1613bdc44999e929158bf29912f7b73544a784bbf148a68d96",
  );
  const west = eifelInventory(
    "321535",
    "IONITY-119",
    "An der BAB A1",
    50.068492,
    6.880212,
    "DEIOYE21170",
    "c2b8a5579f9e463122b3ba255517bdb4e4d2924078683791b34a8da3ba23dc2a",
  );
  const locations: NormalizedChargingLocation[] = [];
  for await (const item of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/eifel.csv", import.meta.url)),
    observedAt: asOf,
    fetchedAt: asOf,
  })) {
    if (item.kind === "observation" && item.observation.location.operatorName === "IONITY GmbH") {
      locations.push(item.observation.location);
    }
  }
  assert.equal(locations.length, 12);
  const proof = (
    sites: readonly MotorwayOperatorInventory[],
    rows: readonly NormalizedChargingLocation[] = locations,
    claims: readonly MotorwayClaim[] = [],
  ) =>
    assignMotorwayServiceAreas(rows, sites, register, claims).flatMap(({ motorwaySide }) =>
      motorwaySide?.own.live ? [[motorwaySide.own.name, motorwaySide.own.live.locationId]] : [],
    );
  assert.deepEqual(proof([east, west]).sort(), [
    ...Array.from({ length: 6 }, () => ["Eifel Ost", east.locationId]),
    ...Array.from({ length: 6 }, () => ["Eifel West", west.locationId]),
  ]);
  assert.equal(proof([{ ...east, address: "Raststätte Eifel West" }, west]).length, 0, "opposite name");
  assert.equal(
    proof([{ ...east, address: "Eifel Ost und Eifel West" }, west]).length,
    0,
    "contradictory directions",
  );
  assert.equal(
    proof([{ ...east, address: "Raststätte Anderer Ort" }, west]).length,
    0,
    "different named site",
  );
  assert.equal(proof([{ ...east, address: "BAB A3" }, west]).length, 0, "different motorway");
  assert.equal(proof([east, { ...west, longitude: west.longitude + 0.000001 }]).length, 0, "offset pin");
  assert.equal(
    proof([east, { ...west, address: "Raststätte Eifel West", latitude: west.latitude + 0.000001 }]).length,
    0,
    "even a named counterpart must have the exact pin in this fallback",
  );
  assert.equal(proof([east, { ...west, points: west.points.slice(1) }]).length, 0, "missing outlet");
  const firstPoint = east.points[0]!;
  assert.equal(
    proof([{ ...east, points: [{ ...firstPoint, powerKW: 300 }, ...east.points.slice(1)] }, west]).length,
    0,
    "inconsistent power",
  );
  assert.equal(proof([east, { ...west, points: east.points }]).length, 0, "wrong or shared source IDs");
  assert.equal(
    proof([east, west, { ...east, locationId: "other", nativeSiteId: "other" }]).length,
    0,
    "third nearby source site",
  );

  const { hasNeighbourhoodReceipt, ...legacy } = east;
  assert.equal(hasNeighbourhoodReceipt, true);
  assert.equal(proof([legacy, west]).length, 0, "an older catalogue without a neighbourhood receipt is inconclusive");
  assert.equal(proof([east, { ...west, hasNeighbourhoodReceipt: false }]).length,
    0, "both site receipts are required even when no geographic claims were reported");

  const third = {
    providerId: east.providerId,
    locationId: "third",
    operatorNames: ["IONITY"],
    latitude: east.latitude,
    longitude: east.longitude,
  };
  assert.equal(proof([east, west], locations, [third]).length, 0, "potentially competing raw site");
  assert.equal(
    proof([east, west], locations, [{ ...third, operatorNames: [], latitude: null, longitude: null }]).length,
    0,
    "unresolved unlocated claim",
  );
  assert.equal(
    proof([east, west, { ...east, locationId: "duplicate", nativeSiteId: "duplicate", latitude: 52 }]).length,
    0,
    "a distant source record also claims these EVSE IDs",
  );
  assert.equal(
    proof([east, west], locations, [{ ...third, locationId: east.locationId }]).length,
    12,
    "own source receipt",
  );
  assert.equal(
    proof([east, west], locations, [{ ...third, operatorNames: ["Independent GmbH"] }]).length,
    12,
    "unrelated legal operator",
  );
  assert.ok(
    assignMotorwayServiceAreas(locations, [east, west], register).every(
      (location) => !location.motorwaySide?.own.live,
    ),
    "missing neighbourhood evidence is distinct from a verified empty set",
  );

  const anchored = locations.find((location) =>
    location.chargingPoints.some((point) => point.canonicalEVSEIdentity),
  );
  assert.ok(anchored);
  const duplicate = { ...anchored, id: "another-register-site", coordinate: { latitude: 51, longitude: 7 } };
  assert.equal(proof([east, west], [...locations, duplicate]).length, 0, "duplicate national register ID");
  assert.equal(
    proof(
      [east, west],
      locations.filter((row) => row.id !== anchored.id),
    ).length,
    0,
    "one EVSE anchor is insufficient",
  );
});
