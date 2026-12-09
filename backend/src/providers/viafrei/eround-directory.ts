import { geodesicDistanceMeters } from "../../domain/geodesy.js";
import { verifiedPowerInventory, type IdentifiedOutlet } from "../../domain/verified-power-inventory.js";
import directory from "./eround-directory.generated.json" with { type: "json" };
import type { DirectoryTarget, SiteRow, ViaFreiSite } from "./observation.js";
import { registerCCS, type RegisterSitePoint } from "./reviewed-site-addresses.js";

type SourceSite = (typeof directory.sites)[number];
type Station = SourceSite["stations"][number];

export interface ERoundDirectoryTarget extends DirectoryTarget {
  readonly verifiedOutlets?: readonly IdentifiedOutlet[];
  readonly address: string;
  readonly city: string;
  readonly postalCode: string;
  matchesEquipment(row: SiteRow): boolean;
}

// The extraction checks each installation and native EVSE identity against the entire static offer.
const installationSites = new Map(directory.sites.flatMap(site =>
  site.stations.map(station => [station.id, site] as const)));
export const eroundOperatorNames: readonly string[] = Object.freeze([...new Set(directory.sites.map(site => site.operator))].sort());
export const eroundInstallationIds: readonly string[] = Object.freeze([...installationSites.keys()].sort());
export const eroundInventoryHash: string = directory.sourceSHA256;

function spelling(value: string): string {
  return value.trim().normalize("NFC").toLowerCase().replaceAll("ß", "ss").replace(/str\.(?=\s|$)/gu, "strasse").replace(/\s+/gu, " ");
}

// A municipality qualifier or whitespace in a street name cannot identify a site on its own.
// These variants require every individually identified outlet and coincident installation pins.
function municipalityBase(value: string): string {
  return spelling(value).replace(/ (?:am |a\. )[^()]+$| \([^()]+\)$/u, "");
}

function streetWithNumber(value: string): string | undefined {
  const parts = /^(.+?) ([0-9]+[a-z]?(?:[-/][0-9]+[a-z]?)?)$/u.exec(spelling(value));
  if (!parts?.[1] || !parts[2]) return undefined;
  // Only fold a terminal abbreviation in the street, after separating the complete house number.
  const street = parts[1].replace(/str$/u, "strasse").replace(/\s+/gu, "");
  return street + " " + parts[2];
}

function matchesStation(station: Station, points: readonly RegisterSitePoint[]): boolean {
  if (points.length !== station.points.length) return false;
  const keys = new Set<string>();
  const sourcePowers = station.points.map(point => point.kw).sort((a,b) => a - b);
  const powers = points.map(point => point.powerKW).sort((a,b) => a - b);
  if (!powers.every((power, index) => power === sourcePowers[index])) return false;
  return points.every(point => {
    if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) ||
        geodesicDistanceMeters(point, station) > 20 || point.connectors.length !== 1 ||
        point.connectors[0]?.sourceValue !== registerCCS || point.connectors[0].maximumPowerKW !== point.powerKW) return false;
    if (point.evseKey == null) return true;
    const key = point.evseKey.toUpperCase().replaceAll("*", "");
    if (keys.has(key) || !station.points.some(other => other.evse === key && other.kw === point.powerKW)) return false;
    keys.add(key);
    return true;
  });
}

/** Resolve a public register location through the pinned eRound static publication. No network request is made. */
export function eroundDirectoryTarget(site: ViaFreiSite, signal: AbortSignal): Promise<ERoundDirectoryTarget | null> {
  signal.throwIfAborted();
  return Promise.resolve(resolveDirectoryTarget(site));
}

function resolveDirectoryTarget(site: ViaFreiSite): ERoundDirectoryTarget | null {
  const points = site.registerPoints;
  if (site.operator !== "eround" || !points?.length || points.length !== site.total) return null;
  const source = installationSites.get(points[0]!.installationId);
  if (!source || source.operator !== site.registerOperator || source.postalCode !== site.postalCode) return null;
  const grouped = Map.groupBy(points, point => point.installationId);
  if (grouped.size !== source.stations.length || !source.stations.every(station => matchesStation(station, grouped.get(station.id) ?? []))) return null;
  const anchor = source.stations[0]!;
  if (!Number.isFinite(site.latitude) || !Number.isFinite(site.longitude) || geodesicDistanceMeters(site, anchor) > 100) return null;
  const address = `${source.street} ${source.houseNumber}`;
  const sameStreet = spelling(address) === spelling(site.address);
  const sameCity = spelling(source.city) === spelling(site.city);
  if (!sameStreet || !sameCity) {
    const exactOutlets = source.stations.every(station => grouped.get(station.id)!.every(point =>
      point.evseKey && geodesicDistanceMeters(point, station) <= 1));
    const street = streetWithNumber(address);
    const sameStreetSpelling = street !== undefined && street === streetWithNumber(site.address);
    const cityBase = municipalityBase(source.city);
    // Only one locality may carry a qualifier; two different suffixes are different addresses.
    const cityVariant = cityBase === spelling(site.city) || municipalityBase(site.city) === spelling(source.city);
    if (!sameCity && !(exactOutlets && (sameStreet || sameStreetSpelling) && cityVariant)) return null;
    if (!sameStreet && !(exactOutlets && sameStreetSpelling && (sameCity || cityVariant))) {
      // A house-number placeholder on the same street still needs all individual EVSE IDs.
      const registerStreet = /^(.*) 0$/u.exec(spelling(site.address))?.[1];
      if (!sameCity || !registerStreet || spelling(source.street).replace(/^parkplatz /u, "") !== registerStreet ||
          !points.every(point => Boolean(point.evseKey))) return null;
    }
  }
  const peak = Math.max(...points.map(point => point.powerKW));
  const verifiedOutlets = verifiedPowerInventory(points.map(p => [p.evseKey, p.powerKW]),
    source.stations.flatMap(s => s.points.map(p => [p.evse, p.kw] as const)));
  return { siteId: source.id, latitude: anchor.latitude, longitude: anchor.longitude, address, city: source.city,
    ...(verifiedOutlets ? { verifiedOutlets } : {}),
    postalCode: source.postalCode, matchesEquipment(row) {
      if (!Array.isArray(row.connectors) || row.connectors.length !== 1 || row.maxPowerKw !== peak) return false;
      const connector: unknown = row.connectors[0];
      return typeof connector === "object" && connector !== null && "type" in connector && connector.type === "CCS2" &&
        "powerKw" in connector && connector.powerKw === peak && "count" in connector && connector.count === points.length;
    } };
}
