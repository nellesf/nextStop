import assert from "node:assert/strict";
import test from "node:test";
import raw from "../fixtures/mobilithek/unlocated-eon-drive.json" with { type: "json" };
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import {
  bdewIssuerDirectoryHash,
  unlocatedIssuerEvidence,
} from "../../src/providers/mobilithek/geographic-issuer.js";

const now = "2026-12-10T07:15:00Z";
const site = structuredClone(raw);
const claim = { locationId: site.id, latitude: null, longitude: null, operatorNames: [site.operator.name] };

void test("an unlocated Eco-Movement claim needs consistent publisher names, namespace and every EVSE issuer", () => {
  const catalogue = new GermanSiteCatalogue("ionity_ecomovement", now);
  catalogue.add(site, now);
  const { geographicClaims, siteInventories } = catalogue.reconciliation();
  assert.equal(geographicClaims.length, 1);
  assert.equal(siteInventories.length, 0);
  const actual = geographicClaims[0]!;
  assert.deepEqual(actual.operatorNames, ["E.ON Drive"]);
  assert.equal(actual.issuerEvidence?.legalName, "E.ON Drive GmbH");
  assert.equal(actual.issuerEvidence.directoryHash, bdewIssuerDirectoryHash);
  assert.deepEqual(actual.issuerEvidence.evseKeys, ["DEEDRE5164"]);
  const station = site.charging_pool[0]!;
  const outlet = station.evses[0]!;
  for (const invalid of [
    { ...site, original_id: "Other-" + site.id },
    { ...site, source: "other" },
    { ...site, owner: { name: "E.ON Drive Infrastructure" } },
    { ...site, charging_pool: [] },
    { ...site, charging_pool: [station, { evses: [] }] },
    { ...site, charging_pool: [station, station] },
    { ...site, charging_pool: [station, { evses: [{ ...outlet, evse_id: null }] }] },
    { ...site, charging_pool: [station, { evses: [{ ...outlet, evse_id: "DE*UFC*E100" }] }] },
  ])
    assert.equal(unlocatedIssuerEvidence(invalid, claim), undefined);
  assert.equal(unlocatedIssuerEvidence(site, { ...claim, latitude: 52.5, longitude: 13.2 }), undefined);
});
