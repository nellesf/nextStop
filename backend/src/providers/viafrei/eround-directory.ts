import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { verifiedPowerInventory, type IdentifiedOutlet } from "../../domain/verified-power-inventory.js";
import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../../domain/live-provider.js";
import { eroundSites, type ERoundSite, type Neighbours } from "./eround-publication.js";
import directory from "./eround-directory.generated.json" with { type: "json" };
import type { DirectoryTarget, SiteRow, ViaFreiSite } from "./observation.js";
import { registerCCS, type RegisterSitePoint } from "./reviewed-site-addresses.js";

type Station = ERoundSite["stations"][number];
export interface ERoundClaim {
  readonly source: ERoundSite;
  readonly sourceOnlyInstallationIds: readonly string[];
  readonly differentAddress: boolean;
}
export type ERoundProof = (claim: ERoundClaim, signal: AbortSignal) => Promise<{catalogueHash?:string} | null>;

export interface ERoundDirectoryTarget extends DirectoryTarget {
  readonly catalogueHash?: string;
  readonly verifiedOutlets?: readonly IdentifiedOutlet[];
  readonly address: string;
  readonly city: string;
  readonly postalCode: string;
  matchesEquipment(row: SiteRow): boolean;
}

// The extraction checks each installation and native EVSE identity against the entire static offer.
const installationSites = new Map(directory.sites.flatMap(site =>
  site.stations.map(station => [station.id, site] as const)));
const outletSites = new Map(eroundSites.flatMap(site => site.stations.flatMap(station => station.points.map(point => [point.evse, site] as const))));
export const eroundOutletIds: readonly string[] = Object.freeze([...outletSites.keys()].sort());
export const eroundOperatorNames: readonly string[] = Object.freeze([...new Set(eroundSites.map(site => site.operator))].sort());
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
  const existing = resolveDirectoryTarget(site);
  if (existing || !site.eroundProof) return Promise.resolve(existing);
  return resolveIdentifiedTarget(site, site.eroundProof, signal);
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
  return makeTarget(points, source);
}

export function nearERoundCompetitor(source: ERoundSite, points: readonly GeographicCoordinate[], neighbours: readonly GeographicCoordinate[]): boolean {
  return neighbours.some(other => [...source.stations,...points].some(p => geodesicDistanceMeters(other,p) <= germanLiveSiteMatchRadiusMeters));
}

async function resolveIdentifiedTarget(site: ViaFreiSite, prove: ERoundProof, signal: AbortSignal): Promise<ERoundDirectoryTarget | null> {
  const points = site.registerPoints;
  if (site.operator !== "eround" || !points?.length || points.length !== site.total || !points[0]?.evseKey) return null;
  const compact = (value: string) => value.toUpperCase().replaceAll("*", "");
  const source = outletSites.get(compact(points[0].evseKey));
  if (!source || source.operator !== site.registerOperator || source.postalCode !== site.postalCode ||
    !Number.isFinite(site.latitude) || !Number.isFinite(site.longitude) || geodesicDistanceMeters(site,source.stations[0]!) > germanGeographicMatchRadiusMeters) return null;
  const inventory = verifiedPowerInventory(points.map(p => [p.evseKey,p.powerKW]), source.stations.flatMap(s => s.points.map(p => [p.evse,p.kw] as const)));
  if (!inventory) return null;
  const grouped = Map.groupBy(points,p => p.installationId);
  const sitePoints = new Map(points.map(p => [compact(p.evseKey!),p]));
  const reported = new Set<string>();
  if (grouped.size !== source.stations.length || !source.stations.every(st => {
    const matched = st.points.map(p => sitePoints.get(p.evse)!);
    const id = matched[0]!.installationId;
    if (st.id && st.id !== id) reported.add(st.id);
    return grouped.get(id)?.length === matched.length && matched.every(p => p.installationId === id &&
      Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && geodesicDistanceMeters(p,st) <= germanGeographicMatchRadiusMeters &&
      p.connectors.length === 1 && p.connectors[0]?.sourceValue === registerCCS && p.connectors[0].maximumPowerKW === p.powerKW);
  })) return null;
  const differentAddress = spelling(site.address) !== spelling(source.street + " " + source.houseNumber) || spelling(site.city) !== spelling(source.city);
  const pinned: Neighbours = directory.neighbours;
  if (!differentAddress && nearERoundCompetitor(source, points, pinned[source.id] ?? [])) return null;
  const proof = await prove({source, sourceOnlyInstallationIds:[...reported], differentAddress}, signal);
  if (!proof || (differentAddress && !proof.catalogueHash)) return null;
  return {...makeTarget(points,source),...proof};
}

function makeTarget(points: readonly RegisterSitePoint[], source: ERoundSite): ERoundDirectoryTarget {
  const anchor = source.stations[0]!;
  const address = `${source.street} ${source.houseNumber}`;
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
