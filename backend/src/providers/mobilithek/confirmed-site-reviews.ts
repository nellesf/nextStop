import type { GermanSiteInventory } from "../../domain/live-provider.js";

const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

// An aggregator's publication proves only which EVSEs it reports. A reviewed
// exception requires a separate first-party count for this physical site.
// The review covers the register observations available on its date. A later
// register issue asserting the same extra installations requires a new review.
const friedbergPoints: GermanSiteInventory["points"] = [
  "DEIOYE217907", "DEIOYE217908", "DEIOYE217909", "DEIOYE217910", "DEIOYE217911", "DEIOYE217912",
].map(evseKey => ({ evseKey, powerKW: 350, connector: ccs }));

const reviews = [{
  provider: "ionity_ecomovement", location: "328831", native: "IONITY-133",
  legalOperator: "IONITY GmbH", relayOperator: "IONITY", address: "Winterbruckenweg 66",
  postal: "86316", city: "Friedberg", latitude: 48.406431, longitude: 10.952255,
  // The operator's map displayed six 350 kW connectors and no other
  // connector group. Each belongs to a distinct single-connector OCPI EVSE.
  authorityURL: "https://wf-assets.com/ionity/mapdata.json",
  authorityRecord: "IONITY Friedberg", reviewedAt: "2026-12-09T05:28:49Z",
  points: friedbergPoints,
  identifiedRecords: ["1053365", "1053366", "1053369", "1053370", "1053372", "1053373"],
  // The register's six 2021 records use a placeholder street and number. Pin
  // every one explicitly; no other nameless or nearby installation inherits it.
  legacyRecords: ["1039738", "1039739", "1039740", "1039741", "1039758", "1039759"],
  legacyAddress: { street: "Friedberg", houseNumber: "0" },
  legacyPower: 350, legacyConnector: ccs,
}];

export function confirmedSiteReviewParameter(asOf: Date, registerObservedAt?: string): string {
  const registerTime = registerObservedAt === undefined ? -Infinity : Date.parse(registerObservedAt);
  return JSON.stringify(reviews.filter(review => {
    const reviewed = Date.parse(review.reviewedAt);
    return registerTime <= reviewed && reviewed <= asOf.getTime();
  }));
}
