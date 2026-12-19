import type { GermanSiteInventory } from "../../domain/live-provider.js";

const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

// An aggregator's publication proves only which EVSEs it reports. A reviewed
// exception requires a separate first-party count for this physical site.
// The review covers the register observations available on its date. A later
// register issue asserting the same extra installations requires a new review.
const friedbergPoints: GermanSiteInventory["points"] = [
  "DEIOYE217907", "DEIOYE217908", "DEIOYE217909", "DEIOYE217910", "DEIOYE217911", "DEIOYE217912",
].map(evseKey => ({ evseKey, powerKW: 350, connector: ccs }));

const initialFriedberg = {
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
};

// Unlike the first dated review, the complete register inputs are pinned here.
// Retain the review across register editions only for exactly these same rows,
// including multiplicity, equipment and every (possibly absent) EVSE identity.
const reviewedAt = "2026-12-19T07:30:00Z";
const outlet = (sourceValue: string, maximumPowerKW: number) => ({ sourceValue, maximumPowerKW });
const friedbergRegister = [
  ["1039738", "5ec375ec0ebc6e22930fa54104d5d41cb9b97e3dda7115f548820400bbddf99e", null],
  ["1039739", "cadafec54f0f4e8121a485bc675d555710445efb731bf16bbb20b8730c9bdf0c", null],
  ["1039740", "3367ca917634434230ae50d7dd1e4306b780e174b5dc46236d3624b7416c2db6", null],
  ["1039741", "5904e6c7791e36706bfd0f47abb47a7a6196fecff612d1b52bb9b6cdc4a6404b", null],
  ["1039758", "56021187087b2c928444344a642dce64f02ccdec0ce7c1a61c34ed26a55132dd", null],
  ["1039759", "68b82d2e7c5975b82c0187a7183d2072b6db6d8816d6a84114865d543c599c9f", null],
  ["1053365", "5623434cd0ea22bec33342e3a58298fbfd69518598ebdb5e46c3e34cf9c0cfce", "DEIOYE217907"],
  ["1053366", "ebd446b5257a98f43862f473fc25151880fea6cf7a8692d49a27c90e7407b7f9", "DEIOYE217908"],
  ["1053369", "224a5c149b435ab9364ea8484e7104b729fb024b1b507803efc21db3b4c12444", "DEIOYE217909"],
  ["1053370", "61df95a910d8094e48bb74634fcf24be034726f1bb4dbd958d06043e285e1848", "DEIOYE217910"],
  ["1053372", "6a8f6ec18556dc5ffedec249e7ef75ac8bc6f22e47f96b550823a476c5daee42", "DEIOYE217911"],
  ["1053373", "f2c95935a1c7f8c7387f266d07fb2b7238ae162212f72e452929688f50b15a16", "DEIOYE217912"],
] as const;
const shellRegister = [
  ["1121312", "995f8329abc6060a1e17485118fab30664a2647cca7758f14a9882f5cbf6ca1b", 48.41184, 10.441098],
  ["1121313", "90bac04487c45f8904f9ca900a3a216661cbb925e150fa2aa2430acea10d96a2", 48.411193, 10.441013],
  ["1121314", "1c7338542def9cc01bb10d0aa68f72be73fe19b319ce825f523ce96e55b672cd", 48.412047, 10.440793],
] as const;
const aralRegister = [
  ["1054641", "ad2ea65323feb403ed6a7f0289abb464ccfa6ceeff4aacdb20615997d4ccc13c"],
  ["1054642", "fc9d06592d1454600a8a9874b31f8847eaa680bfa0aa0ecb60a6b8bcf7d3d801"],
] as const;
const aralCCS = { evseKey: "DEBPEE3F0010102", powerKW: 50, connector: ccs };
const aralCHAdeMO = { evseKey: "DEBPEE3F0010101", powerKW: 50, connector: "DC CHAdeMO" };
const aralAC = (evseKey: string) => ({ evseKey, powerKW: 22, connector: "AC Typ 2 Steckdose" });
const aralTwinAC = [aralAC("DEBPEE3F0010204"), aralAC("DEBPEE3F0010205")];

const pinnedReviews = [{
  ...initialFriedberg, reviewedAt,
  sourceHash: "ef739687f7496acf511cb2b09071a74c980627ce7c5dc40a5d195b1e4ba07bc5",
  points: [...friedbergPoints, ...Array.from({ length: 10 }, (_, i) =>
    ({ evseKey: "DEIOYE" + (217971 + i), powerKW: 400, connector: ccs }))],
  registerSlots: friedbergRegister.map(([record, hash, key]) => ({
    record, hash, key, name: key ? "IONITY Friedberg" : "IONITY GmbH",
    street: key ? "Winterbruckenweg" : "Friedberg", houseNumber: key ? "66" : "0",
    latitude: 48.406431, longitude: 10.952255, power: 350, connectors: [outlet(ccs, 350)],
  })),
}, {
  provider: "ionity_ecomovement", location: "322538", native: "Shell Recharge-5004",
  legalOperator: "Shell Deutschland GmbH", relayOperator: "Shell Deutschland GmbH",
  postal: "89343", city: "Jettingen-Scheppach", address: "Robert-Bosch-Straße 10", latitude: 48.411928, longitude: 10.440936,
  authorityURL: "https://find.shell.com/de/fuel/10024964-jettingen-scheppach-robert", reviewedAt,
  sourceHash: "9bf873beaf2c064bab819728aa1120caf1d8219bb2115952135664a86ae1bad0",
  points: ["11", "12", "21", "22", "31", "32"].map(id => ({
    evseKey: "DETNMEGL490112330" + id, powerKW: 300, connector: ccs,
  })),
  registerSlots: shellRegister.flatMap(([record, hash, latitude, longitude]) => Array.from({ length: 3 }, () => ({
    record, hash, latitude, longitude, key: null, name: "10024964_Jettingen-Scheppach",
    street: "Robert-Bosch-Str.", houseNumber: "10", power: 300, connectors: [outlet(ccs, 300)],
  }))),
}, {
  provider: "ionity_ecomovement", location: "328482", native: "Aral pulse-bca0b7ce-0d75-4cdd-89af-ca84b88c5303",
  legalOperator: "BP Europa SE", relayOperator: "BP Europa SE", postal: "85051", city: "Ingolstadt",
  address: "Fauststraße 3", latitude: 48.740054, longitude: 11.435144, reviewedAt,
  authorityURL: "https://www.aral.de/content/dam/aral/business-sites/de/global/retail/presse/pressemeldungen/2021/2021-05-05-pm-aral-pulse-ladesaeulen-rewe-ingolstadt.pdf",
  sourceHash: "b989b345a1b8b9d61381c40b4fe4423dac8ecb2625ce3777a450908e32cadc00",
  points: [aralCHAdeMO, aralCCS, aralAC("DEBPEE3F0010103"), ...aralTwinAC],
  // Aral confirms a DC charger and a separate twin AC unit. The CITO's
  // alternative DC cables serve one vehicle. Its third (AC) socket is not
  // independently confirmed as a usable position. Require all five source
  // records for identification but count only the three evidenced positions.
  physicalPoints: [{ ...aralCCS, alternate: aralCHAdeMO }, ...aralTwinAC],
  registerSlots: aralRegister.flatMap(([record, hash]) => [
    [outlet(ccs, 300)], [outlet(ccs, 300), outlet("DC CHAdeMO", 300)],
  ].map(connectors => ({
    record, hash, key: null, name: "Aral Pulse", street: "Fauststraße", houseNumber: "3",
    latitude: 48.740054, longitude: 11.435144, power: 300, connectors,
  }))),
}];

export function confirmedSiteReviewParameter(asOf: Date, registerObservedAt?: string): string {
  const registerTime = registerObservedAt === undefined ? -Infinity : Date.parse(registerObservedAt);
  if (asOf.getTime() >= Date.parse(reviewedAt)) return JSON.stringify(pinnedReviews);
  const reviewed = Date.parse(initialFriedberg.reviewedAt);
  return JSON.stringify(registerTime <= reviewed && reviewed <= asOf.getTime() ? [initialFriedberg] : []);
}
