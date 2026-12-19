import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { ccsAccessoryFloor, registerCCS } from "../../domain/ccs-accessory.js";
import type { NormalizedChargingConnector } from "../../domain/normalized-charging.js";
import type { ViaFreiSite } from "./observation.js";

export { registerCCS };

export interface RegisterSitePoint extends GeographicCoordinate {
  readonly installationId: string;
  readonly evseKey?: string | null;
  readonly powerKW: number;
  readonly connectors: readonly NormalizedChargingConnector[];
}

// Only the register describes individual plugs here. The isolated publisher
// response must still report one CCS per EVSE and no unexplained connectors.
export function accessoryPower(points: readonly RegisterSitePoint[]): number | undefined {
  let maximum = 0;
  for (const point of points) {
    const floor = ccsAccessoryFloor(point.connectors, point.powerKW);
    if (floor === undefined) return;
    maximum = Math.max(maximum, floor);
  }
  return maximum;
}

// Reviewed against the November 2026 register and the individual publisher inventories.
const reviewedAddresses = [
  {
    operator: "jet", registerAddress: "Am Hochfeldweg 2a", sourceAddress: "Am Hochfeldweg 2b",
    postalCode: "85051", city: "Ingolstadt", total: 4, sourcePowerKW: 300,
    installations: [
      { id: "1139318", latitude: 48.705339, longitude: 11.421667, powerKW: 300 },
      { id: "1139319", latitude: 48.705339, longitude: 11.421752, powerKW: 300 },
    ],
    sourceRecordId: "site-894279", latitude: 48.705087, longitude: 11.422148,
  },
  {
    // All four register street fields already include the separately recorded house number.
    // EDRI's aggregate covers the entire operator. The register power gate still excludes subsets.
    operator: "edri", registerAddress: "Rebstockstraße 2 2", sourceAddress: "Rebstockstraße 2",
    postalCode: "15517", city: "Fürstenwalde/Spree-Nord", total: 8, sourcePowerKW: 300,
    installations: [
      { id: "1049815", latitude: 52.37848, longitude: 14.06463, powerKW: 300 },
      { id: "1049816", latitude: 52.37848, longitude: 14.06463, powerKW: 300 },
      { id: "1049821", latitude: 52.37848, longitude: 14.06463, powerKW: 150 },
      { id: "1049823", latitude: 52.37848, longitude: 14.06463, powerKW: 150 },
    ],
    sourceRecordId: "2251", latitude: 52.37848, longitude: 14.06463,
  },
] as const;

export function reviewedRegisterAddress(site: ViaFreiSite) {
  const review = reviewedAddresses.find(entry => entry.operator === site.operator &&
    entry.postalCode === site.postalCode && entry.city === site.city && site.total === entry.total);
  const points = site.registerPoints;
  if (!review || points?.length !== review.total) return undefined;
  const complete = review.installations.every(installation => points.filter(point =>
    point.installationId === installation.id && geodesicDistanceMeters(point, installation) <= 1 &&
    point.powerKW === installation.powerKW && point.connectors.length === 1 &&
    point.connectors[0]?.sourceValue === registerCCS &&
    point.connectors[0].maximumPowerKW === installation.powerKW).length === 2);
  return complete ? review : undefined;
}
