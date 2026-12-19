import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

// Normalized public register inputs and MobiData site records, captured separately
// from the approved interpretation. No live status or private search data.
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const connectors = { ccs, chademo: "DC CHAdeMO", ac: "AC Typ 2 Steckdose" };
export const inventories: readonly GermanSiteInventory[] = [
  {
    providerId: "ionity_ecomovement", locationId: "322538", nativeSiteId: "Shell Recharge-5004",
    operatorName: "Shell Deutschland GmbH", address: "Robert-Bosch-Straße 10", postalCode: "89343", city: "Jettingen-Scheppach",
    latitude: 48.411928, longitude: 10.440936, geographicUnique: true,
    observedAt: "2026-12-17T06:14:37.000Z", fetchedAt: "2026-12-18T06:57:22.085Z",
    sourceUrl: relayBase + "/ocpi/3.0/locations/322538",
    contentHash: "9bf873beaf2c064bab819728aa1120caf1d8219bb2115952135664a86ae1bad0",
    points: [
      { evseKey: "DETNMEGL49011233011", powerKW: 300, connector: ccs },
      { evseKey: "DETNMEGL49011233012", powerKW: 300, connector: ccs },
      { evseKey: "DETNMEGL49011233021", powerKW: 300, connector: ccs },
      { evseKey: "DETNMEGL49011233022", powerKW: 300, connector: ccs },
      { evseKey: "DETNMEGL49011233031", powerKW: 300, connector: ccs },
      { evseKey: "DETNMEGL49011233032", powerKW: 300, connector: ccs },
    ],
  },
  {
    providerId: "ionity_ecomovement", locationId: "328482", nativeSiteId: "Aral pulse-bca0b7ce-0d75-4cdd-89af-ca84b88c5303",
    operatorName: "BP Europa SE", address: "Fauststraße 3", postalCode: "85051", city: "Ingolstadt",
    latitude: 48.740054, longitude: 11.435144, geographicUnique: true,
    observedAt: "2026-12-17T06:14:37.000Z", fetchedAt: "2026-12-18T06:58:26.099Z",
    sourceUrl: relayBase + "/ocpi/3.0/locations/328482",
    contentHash: "b989b345a1b8b9d61381c40b4fe4423dac8ecb2625ce3777a450908e32cadc00",
    points: [
      { evseKey: "DEBPEE3F0010101", powerKW: 50, connector: connectors.chademo },
      { evseKey: "DEBPEE3F0010102", powerKW: 50, connector: ccs },
      { evseKey: "DEBPEE3F0010103", powerKW: 22, connector: connectors.ac },
      { evseKey: "DEBPEE3F0010204", powerKW: 22, connector: connectors.ac },
      { evseKey: "DEBPEE3F0010205", powerKW: 22, connector: connectors.ac },
    ],
  },
  {
    providerId: "ionity_ecomovement", locationId: "328831", nativeSiteId: "IONITY-133",
    operatorName: "IONITY", address: "Winterbruckenweg 66", postalCode: "86316", city: "Friedberg",
    latitude: 48.406431, longitude: 10.952255, geographicUnique: true,
    observedAt: "2026-12-17T06:14:37.000Z", fetchedAt: "2026-12-18T06:58:47.867Z",
    sourceUrl: relayBase + "/ocpi/3.0/locations/328831",
    contentHash: "ef739687f7496acf511cb2b09071a74c980627ce7c5dc40a5d195b1e4ba07bc5",
    points: [
      { evseKey: "DEIOYE217907", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217908", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217909", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217910", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217911", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217912", powerKW: 350, connector: ccs },
      { evseKey: "DEIOYE217971", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217972", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217973", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217974", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217975", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217976", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217977", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217978", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217979", powerKW: 400, connector: ccs },
      { evseKey: "DEIOYE217980", powerKW: 400, connector: ccs },
    ],
  },
];

const installations = [
  ["328482", "1054642", "fc9d06592d1454600a8a9874b31f8847eaa680bfa0aa0ecb60a6b8bcf7d3d801", 48.740054, 11.435144, null, [2, 1]],
  ["328482", "1054641", "ad2ea65323feb403ed6a7f0289abb464ccfa6ceeff4aacdb20615997d4ccc13c", 48.740054, 11.435144, null, [1, 2]],
  ["328831", "1039759", "68b82d2e7c5975b82c0187a7183d2072b6db6d8816d6a84114865d543c599c9f", 48.406431, 10.952255, null, [1]],
  ["328831", "1053365", "5623434cd0ea22bec33342e3a58298fbfd69518598ebdb5e46c3e34cf9c0cfce", 48.406431, 10.952255, "DE*IOY*E217907", [1]],
  ["328831", "1053372", "6a8f6ec18556dc5ffedec249e7ef75ac8bc6f22e47f96b550823a476c5daee42", 48.406431, 10.952255, "DE*IOY*E217911", [1]],
  ["328831", "1039741", "5904e6c7791e36706bfd0f47abb47a7a6196fecff612d1b52bb9b6cdc4a6404b", 48.406431, 10.952255, null, [1]],
  ["328831", "1039740", "3367ca917634434230ae50d7dd1e4306b780e174b5dc46236d3624b7416c2db6", 48.406431, 10.952255, null, [1]],
  ["328831", "1053370", "61df95a910d8094e48bb74634fcf24be034726f1bb4dbd958d06043e285e1848", 48.406431, 10.952255, "DE*IOY*E217910", [1]],
  ["328831", "1039738", "5ec375ec0ebc6e22930fa54104d5d41cb9b97e3dda7115f548820400bbddf99e", 48.406431, 10.952255, null, [1]],
  ["328831", "1053373", "f2c95935a1c7f8c7387f266d07fb2b7238ae162212f72e452929688f50b15a16", 48.406431, 10.952255, "DE*IOY*E217912", [1]],
  ["328831", "1053366", "ebd446b5257a98f43862f473fc25151880fea6cf7a8692d49a27c90e7407b7f9", 48.406431, 10.952255, "DE*IOY*E217908", [1]],
  ["328831", "1039739", "cadafec54f0f4e8121a485bc675d555710445efb731bf16bbb20b8730c9bdf0c", 48.406431, 10.952255, null, [1]],
  ["328831", "1053369", "224a5c149b435ab9364ea8484e7104b729fb024b1b507803efc21db3b4c12444", 48.406431, 10.952255, "DE*IOY*E217909", [1]],
  ["328831", "1039758", "56021187087b2c928444344a642dce64f02ccdec0ce7c1a61c34ed26a55132dd", 48.406431, 10.952255, null, [1]],
  ["322538", "1121312", "995f8329abc6060a1e17485118fab30664a2647cca7758f14a9882f5cbf6ca1b", 48.41184, 10.441098, null, [1, 1, 1]],
  ["322538", "1121313", "90bac04487c45f8904f9ca900a3a216661cbb925e150fa2aa2430acea10d96a2", 48.411193, 10.441013, null, [1, 1, 1]],
  ["322538", "1121314", "1c7338542def9cc01bb10d0aa68f72be73fe19b319ce825f523ce96e55b672cd", 48.412047, 10.440793, null, [1, 1, 1]],
] as const;

export function reviewedRegister(observedAt: string): NormalizedLocationObservation[] {
  return installations.map(([site, sourceRecordId, contentHash, latitude, longitude, nativeIdentity, plugs]) => {
    const upstream = inventories.find(s => s.locationId === site)!;
    const providerId = bundesnetzagenturDescriptor.id;
    const sourceReference = { providerId, sourceRecordId, contentHash, qualityTier: "authority" as const, observedAt, fetchedAt: observedAt };
    const [operatorName, name, street, houseNumber, maximumPowerKW] = site === "322538"
      ? ["Shell Deutschland GmbH", "10024964_Jettingen-Scheppach", "Robert-Bosch-Str.", "10", 300] as const
      : site === "328482" ? ["BP Europa SE", "Aral Pulse", "Fauststraße", "3", 300] as const
        : nativeIdentity ? ["IONITY GmbH", "IONITY Friedberg", "Winterbruckenweg", "66", 350] as const
          : ["IONITY GmbH", "IONITY GmbH", "Friedberg", "0", 350] as const;
    const key = nativeIdentity?.replaceAll("*", "");
    return {
      rawPayload: { sourceRecordId, contentHash }, location: {
        id: stableId("charging-location", [providerId, sourceRecordId]), name, operatorName, active: true,
        coordinate: { latitude, longitude }, address: { city: upstream.city, postalCode: upstream.postalCode, street, houseNumber },
        sourceReference, chargingPoints: plugs.map((count, i) => ({
          id: stableId("charging-point", [providerId, sourceRecordId, String(i + 1)]),
          identityDecision: key ? "exact" : "unresolved", maximumPowerKW, sourceReference,
          ...(nativeIdentity && key ? { nativeIdentity, canonicalEVSEIdentity: key, providerEVSEKey: key } : {}),
          connectors: [ccs, connectors.chademo].slice(0, count).map(sourceValue => ({ sourceValue, maximumPowerKW })),
          availability: { state: "unknown", isLive: false },
        })),
      },
    };
  });
}
