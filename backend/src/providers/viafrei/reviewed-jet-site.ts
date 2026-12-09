import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import type { NormalizedChargingConnector } from "../../domain/normalized-charging.js";
import type { ViaFreiSite } from "./observation.js";

export interface RegisterSitePoint extends GeographicCoordinate {
  readonly installationId: string;
  readonly powerKW: number;
  readonly connectors: readonly NormalizedChargingConnector[];
}

// Reviewed against the 2026-11-12 register and Monta's site-894279 on 2026-12-09.
// Both installations are at 2a in the register. Monta records all four EVSEs at 2b.
export const reviewedJetSite = {
  registerAddress: "Am Hochfeldweg 2a", sourceAddress: "Am Hochfeldweg 2b",
  postalCode: "85051", city: "Ingolstadt", total: 4, powerKW: 300,
  installations: [
    { id: "1139318", latitude: 48.705339, longitude: 11.421667 },
    { id: "1139319", latitude: 48.705339, longitude: 11.421752 },
  ],
  sourceRecordId: "site-894279", latitude: 48.705087, longitude: 11.422148,
} as const;

export function matchesReviewedJetRegister(site: ViaFreiSite): boolean {
  const review = reviewedJetSite;
  if (site.operator !== "jet" || site.postalCode !== review.postalCode || site.city !== review.city ||
      site.total !== review.total || site.registerPoints?.length !== review.total) return false;
  const points = site.registerPoints;
  return review.installations.every(installation => points.filter(point =>
    point.installationId === installation.id && geodesicDistanceMeters(point, installation) <= 1 &&
    point.powerKW === review.powerKW && point.connectors.length === 1 &&
    point.connectors[0]?.sourceValue === "DC Fahrzeugkupplung Typ Combo 2 (CCS)" &&
    point.connectors[0].maximumPowerKW === review.powerKW).length === 2);
}
