import type { GermanInventoryConnector, GermanLiveProviderId } from "../../domain/live-provider.js";

const registeredOwner = "Stadtwerke Ingolstadt Energie GmbH";
const outletKeys = new Set(["DE333E00151001", "DE333E00152001", "DE333E00153001", "DE333E00154001"]);

// SWI identifies its four 300 kW units at Am Auwaldsee 6 at https://sw-i.de/e-mobilitaet/oeffentliches-laden/.
// The chargecloud record names the exact register party as owner and a different group company as operator.
export function ingolstadtSiteOwner(
  provider: GermanLiveProviderId, locationId: string, nativeSiteId: string, operatorName: string,
  issuer: unknown, owner: unknown, address: string, postalCode: string, city: string, latitude: number, longitude: number,
  points: readonly { evseKey: string; powerKW: number; connectors: readonly GermanInventoryConnector[] }[],
): string | undefined {
  if (provider !== "chargecloud" || locationId !== "352613" || nativeSiteId !== "d263de9f-e1f1-4240-9522-cdda5f7373ae" ||
    operatorName !== "Stadtwerke Ingolstadt Beteiligungen GmbH" || issuer !== "333" || owner !== registeredOwner ||
    address !== "Am Auwaldsee 6" || postalCode !== "85053" || city !== "Ingolstadt" ||
    latitude !== 48.75225 || longitude !== 11.4606 || points.length !== outletKeys.size) return undefined;
  const keys = new Set(points.map(point => point.evseKey));
  if (keys.size !== outletKeys.size || !points.every(point => outletKeys.has(point.evseKey) && point.powerKW === 300 &&
    point.connectors.length === 1 && point.connectors[0]?.sourceValue === "DC Fahrzeugkupplung Typ Combo 2 (CCS)")) return undefined;
  return registeredOwner;
}
