import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { assignMotorwayServiceAreas } from "../../src/domain/motorway-service-areas.js";
import type { NormalizedChargingLocation } from "../../src/domain/normalized-charging.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import sourceLocations from "../fixtures/mobilithek/lechwiesen.json" with { type: "json" };

void test("motorway side inventories validate maximum standards for exact and anonymous outlets", async () => {
  const asOf = "2026-12-10T05:30:00Z";
  const registerId = bundesnetzagenturDescriptor.id;
  const locations: NormalizedChargingLocation[] = [];
  for await (const item of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/lechwiesen.csv", import.meta.url)),
    observedAt: asOf,
    fetchedAt: asOf,
  })) {
    if (item.kind === "observation") locations.push(item.observation.location);
  }
  const catalogue = new GermanSiteCatalogue("ionity_ecomovement", asOf);
  for (const location of sourceLocations) catalogue.add(location, asOf);
  const { siteInventories } = catalogue.reconciliation();
  const identified = locations
    .flatMap((location) => location.chargingPoints)
    .find((point) => point.maximumPowerKW === 350 && point.canonicalEVSEIdentity)?.canonicalEVSEIdentity;
  assert.ok(identified);
  const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const cables = (ccsPower: number, chaPower: number) => [
    { sourceValue: ccs, maximumPowerKW: ccsPower },
    { sourceValue: "DC CHAdeMO", maximumPowerKW: chaPower },
  ];
  // Fit every EVSE with the same two standards. One exact ID now proves a different
  // maximum standard; none of the anonymous EVSEs can be its source counterpart.
  const registered = locations.map((location) => ({
    ...location,
    chargingPoints: location.chargingPoints.map((point) =>
      point.maximumPowerKW === 350
        ? {
            ...point,
            connectors: point.canonicalEVSEIdentity === identified ? cables(80, 350) : cables(350, 80),
          }
        : point,
    ),
  }));
  const sites = siteInventories.map((site) => ({
    ...site,
    points: site.points.map((point) => ({
      evseKey: point.evseKey,
      powerKW: 350,
      connectors: point.evseKey === identified ? cables(50, 350) : cables(350, 50),
    })),
  }));
  const evidence = (source: readonly GermanSiteInventory[]) =>
    assignMotorwayServiceAreas(registered, source, registerId).filter(
      (location) => location.motorwaySide?.own.live,
    );
  assert.equal(evidence(sites).length, registered.length);
  const known = new Set(
    registered.flatMap((location) => location.chargingPoints.map((point) => point.canonicalEVSEIdentity)),
  );
  const anonymous = sites.flatMap((site) => site.points).find((point) => !known.has(point.evseKey));
  assert.ok(anonymous);
  function changeMaximum(key: string, ccsPower: number, chaPower: number) {
    return sites.map((site) => ({
      ...site,
      points: site.points.map((point) =>
        point.evseKey === key ? { ...point, connectors: cables(ccsPower, chaPower) } : point,
      ),
    }));
  }
  assert.equal(
    evidence(changeMaximum(identified, 350, 50)).length,
    0,
    "an exact EVSE has a conflicting maximum standard",
  );
  assert.equal(
    evidence(changeMaximum(anonymous.evseKey, 50, 350)).length,
    0,
    "a remaining anonymous pairing is incompatible",
  );
});
