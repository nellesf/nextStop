import type { GermanInventoryConnector, GermanLiveProviderId } from "../../domain/live-provider.js";

const registeredOwner = "Stadtwerke Ingolstadt Energie GmbH";
// SWI confirms these two four-outlet parks at https://sw-i.de/e-mobilitaet/oeffentliches-laden/.
const reviewedSites = [
  { id: "352613", native: "d263de9f-e1f1-4240-9522-cdda5f7373ae", address: "Am Auwaldsee 6", postalCode: "85053",
    latitude: 48.75225, longitude: 11.4606, keys: new Set(["DE333E00151001", "DE333E00152001", "DE333E00153001", "DE333E00154001"]) },
  { id: "332649", native: "36d07b2d-c370-41e5-90c8-5fad9411c550", address: "Friedrichshofener Str. 2a", postalCode: "85049",
    latitude: 48.772944, longitude: 11.386, keys: new Set(["DE333E00047001", "DE333E00048001", "DE333E00049001", "DE333E00050001"]) },
];

// The chargecloud record names the exact register party as owner and a different group company as operator.
export function ingolstadtSiteOwner(
  provider: GermanLiveProviderId, locationId: string, nativeSiteId: string, operatorName: string,
  issuer: unknown, owner: unknown, address: string, postalCode: string, city: string, latitude: number, longitude: number,
  points: readonly { evseKey: string; powerKW: number; connectors: readonly GermanInventoryConnector[] }[],
): string | undefined {
  if (provider !== "chargecloud" || operatorName !== "Stadtwerke Ingolstadt Beteiligungen GmbH" ||
    issuer !== "333" || owner !== registeredOwner || city !== "Ingolstadt") return undefined;
  const site = reviewedSites.find(row => row.id === locationId && row.native === nativeSiteId && row.address === address &&
    row.postalCode === postalCode && row.latitude === latitude && row.longitude === longitude);
  if (!site || points.length !== site.keys.size || new Set(points.map(point => point.evseKey)).size !== site.keys.size) return undefined;
  if (!points.every(point => site.keys.has(point.evseKey) && point.powerKW === 300 &&
    point.connectors.length === 1 && point.connectors[0]?.sourceValue === "DC Fahrzeugkupplung Typ Combo 2 (CCS)")) return undefined;
  return registeredOwner;
}
