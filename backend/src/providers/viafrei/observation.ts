import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { digest, list, record, sourceInstant } from "../mobilithek/observations.js";
import { reviewedRegisterAddress, type RegisterSitePoint } from "./reviewed-site-addresses.js";

export interface ViaFreiSite extends GeographicCoordinate {
  readonly operator: "jet" | "edri";
  readonly postalCode: string;
  readonly city: string;
  readonly address: string;
  /** EVSE count of the complete public operator inventory, independent of the requested power filter. */
  readonly total: number;
  /** Complete physical register inventory for reviewed addresses and equipment-specific status reports. */
  readonly registerPoints?: readonly RegisterSitePoint[];
  /** A subset was requested locally. Its threshold is never passed through from the driver. */
  readonly includePowerGroups?: boolean;
}

export interface ViaFreiPowerGroup {
  readonly minimumPowerKW: number;
  readonly total: number;
  readonly knownAvailable: number;
  readonly knownUnavailable: number;
  readonly unknown: number;
  readonly observedAt: string;
  readonly stale: boolean;
  readonly contentHash: string;
}

export interface ViaFreiObservation {
  /** Directly observed cumulative public hardware groups, keyed by their exact minimum. */
  readonly powerGroups?: readonly ViaFreiPowerGroup[];
  readonly providerId: "viafrei";
  readonly operator: ViaFreiSite["operator"];
  readonly knownAvailable: number;
  readonly knownUnavailable: number;
  readonly unknown: number;
  readonly total: number;
  readonly minimumReportedPowerKW: number;
  readonly stale: boolean;
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  readonly sourceRecordId: string;
  readonly attribution: string;
  readonly contentHash: string;
}

const sources = {
  jet: { dynamic: "963870983660167168", inventory: "963836072152719360", publisher: "Monta ApS",
    labels: ["jet", "jetstrom", "jettankstellendeutschlandgmbh"] },
  edri: { dynamic: "972842599324557312", inventory: "972837891969273856", publisher: "Ampeco Ltd. (EDRI)",
    labels: ["edri", "eondriveinfrastructure", "eondriveinfrastructuregmbh", "eondrivepublic"] },
};

function normalized(value: string): string {
  return value.toLowerCase().normalize("NFKC").replaceAll("ß", "ss").replaceAll("ä", "ae").replaceAll("ö", "oe")
    .replaceAll("ü", "ue").replace(/[^\p{L}\p{N}]+/gu, "");
}

// Keep meaningful house-number separators. In particular, 1–3 and 13 are distinct addresses.
function streetKey(value: string): string | undefined {
  const match = /^(.*?[^0-9\s])\s*(\d+\s*[a-z]?(?:\s*[-–/]\s*\d+\s*[a-z]?)?)\s*$/iu.exec(value);
  if (!match?.[1] || !match[2]) return undefined;
  const street = match[1].trim().replace(/str(?:asse|aße|\.)?$/iu, "strasse");
  return normalized(street) + ":" + match[2].toLowerCase().replace(/\s/gu, "").replaceAll("–", "-");
}

export type SiteRow = Readonly<Record<string, unknown>>;
const maxIdentityDistanceM = 100;
const maxEVSEs = 256;
export const candidateLimit = 10;

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > 256 || /\p{Cc}/u.test(value)) throw new Error("Invalid ViaFrei text.");
  return value;
}

export function coordinate(row: SiteRow): GeographicCoordinate {
  if (typeof row.lat !== "number" || !Number.isFinite(row.lat) || Math.abs(row.lat) > 90 ||
      typeof row.lon !== "number" || !Number.isFinite(row.lon) || Math.abs(row.lon) > 180) {
    throw new Error("Invalid ViaFrei coordinate.");
  }
  return { latitude: row.lat, longitude: row.lon };
}

export function searchRows(result: SiteRow): readonly SiteRow[] {
  const rows = list(result.sites);
  // The documented limit counts displayed lines, and several site records can belong to one line.
  if (result.radiusKm !== 1 || rows.length > 256) throw new Error("Invalid ViaFrei site list.");
  return rows.map(record);
}

function candidateStreetKey(row: SiteRow, site: ViaFreiSite): string | undefined {
  if (row.fromRegister === true) return undefined;
  if (row.fromRegister !== false) throw new Error("ViaFrei did not identify the site's origin.");
  if (geodesicDistanceMeters(site, coordinate(row)) > maxIdentityDistanceM) return undefined;
  if (row.operator === null ? site.operator !== "edri" : !sources[site.operator].labels.includes(normalized(text(row.operator)))) {
    return undefined;
  }
  const address = record(row.address);
  const street = text(address.street);
  const house = address.number == null ? "" : text(address.number);
  if (address.postcode !== site.postalCode ||
      normalized(text(address.city).replace(/\s+\([^()]+\)$/u, "")) !== normalized(site.city.replace(/\s+\([^()]+\)$/u, ""))) return undefined;
  return streetKey((street + " " + house).trim());
}

/** Link a filtered response to the already verified full site, including a reviewed alternative address. */
export function sameIsolatedSite(row: SiteRow, full: SiteRow & { readonly siteId: string }, site: ViaFreiSite): boolean {
  const ids = list(row.siteIds);
  const street = candidateStreetKey(row, site);
  return street !== undefined && street === candidateStreetKey(full, site) && row.operator === full.operator &&
    ids.length === 1 && ids[0] === full.siteId && identifiesTarget(row, { ...coordinate(full), siteId: full.siteId });
}

export function singleCandidate(rows: readonly SiteRow[], site: ViaFreiSite): (SiteRow & { readonly siteId: string }) | null {
  const registerKey = streetKey(site.address);
  const review = reviewedRegisterAddress(site);
  const reviewedSpelling = review && (registerKey ? registerKey === streetKey(review.registerAddress) :
    site.address.trim().replace(/\s+/gu, " ") === review.registerAddress);
  const alternateKey = reviewedSpelling ? streetKey(review.sourceAddress) : undefined;
  if (!registerKey && !alternateKey) return null;
  const matches = rows.map(row => ({ row, key: candidateStreetKey(row, site) }))
    .filter(({ key }) => key !== undefined && (key === registerKey || key === alternateKey));
  if (matches.length !== 1) return null;
  const { row, key } = matches[0]!;
  if (key === alternateKey && review) {
    if (!registerKey && rows.some(other => other !== row && couldBelongToOperator(other, site))) return null;
    if (row.siteId !== review.sourceRecordId || geodesicDistanceMeters(coordinate(row), review) > 1) return null;
    const connectors = list(row.connectors);
    if (connectors.length !== 1) return null;
    const connector = record(connectors[0]);
    if (connector.type !== "CCS2" || connector.count !== review.total || connector.powerKw !== review.sourcePowerKW) return null;
  }
  const ids = list(row.siteIds);
  if (typeof row.siteId !== "string" || !/^[\w.:-]{1,128}$/u.test(row.siteId) || ids.length !== 1 || ids[0] !== row.siteId) return null;
  return { ...row, siteId: row.siteId };
}

// A crowded initial response must never hide an already visible potential competitor or malformed group.
export function couldBelongToOperator(row: SiteRow, site: ViaFreiSite): boolean {
  if (row.fromRegister === true) return false;
  if (row.fromRegister !== false) throw new Error("ViaFrei did not identify the site's origin.");
  return geodesicDistanceMeters(site, coordinate(row)) <= maxIdentityDistanceM &&
    (row.operator === null || sources[site.operator].labels.includes(normalized(text(row.operator))));
}

export interface DirectoryTarget extends GeographicCoordinate {
  readonly siteId: string;
}

export function identifiesTarget(row: SiteRow, target: DirectoryTarget): boolean {
  return row.siteId === target.siteId && geodesicDistanceMeters(coordinate(row), target) <= 1;
}

// The filtered directory contains static source IDs. Only the neutral isolated result can supply availability.
export function jetDirectoryTarget(rows: readonly SiteRow[], site: ViaFreiSite): DirectoryTarget | null {
  if (site.operator !== "jet" || rows.length >= candidateLimit) return null;
  const nearby = rows.filter(row => {
    if (typeof row.siteId !== "string") throw new Error("Invalid ViaFrei directory ID.");
    if (row.siteId.startsWith("bnetza_lsr:")) return false;
    return geodesicDistanceMeters(site, coordinate(row)) <= maxIdentityDistanceM;
  });
  const only = nearby[0];
  if (nearby.length !== 1 || !only || !sources.jet.labels.includes(normalized(text(only.operator)))) return null;
  if (only.siteIds !== undefined) {
    const ids = list(only.siteIds);
    if (ids.length !== 1 || ids[0] !== only.siteId) return null;
  }
  const id = /^afir_monta_stat:([\w.:-]{1,128})$/u.exec(text(only.siteId))?.[1];
  return id ? { ...coordinate(only), siteId: id } : null;
}

function hasExpectedSources(result: SiteRow, site: ViaFreiSite): result is SiteRow & { attribution: string } {
  if (typeof result.attribution !== "string" || result.attribution.length > 2048 || typeof result.license !== "string") {
    throw new Error("ViaFrei returned invalid attribution metadata.");
  }
  const source = sources[site.operator];
  // The MCP's source-specific terms and notices live in _meta. Accept only the
  // exact metadata contract seen for these two single-source public offers.
  if (!result.metadata) return false;
  const metadata = record(result.metadata);
  const allowedFields = ["attribution", "license", "licenses", "asOf", "asOfLocal", "sources", "registerSources"];
  const allowedResultFields = ["place", "radiusKm", "sites", "asOf", "attribution", "license", "shareAlike", "metadata"];
  if (Object.keys(result).some((key) => !allowedResultFields.includes(key)) ||
      Object.keys(metadata).some((key) => !allowedFields.includes(key)) ||
      metadata.attribution !== result.attribution || metadata.license !== result.license) return false;
  const prefix = site.operator === "jet" ? "afir_monta" : "afir_edri";
  const dynamic = prefix + "_dyn", inventory = prefix + "_stat";
  const expectedSources = (value: unknown) =>
    Array.isArray(value) && value.length === 2 && value.includes(dynamic) && value.includes(inventory);
  if (!expectedSources(metadata.sources) || !expectedSources(metadata.registerSources) || !metadata.licenses) return false;
  const terms = record(metadata.licenses);
  if (Object.keys(terms).length !== 2 || terms[dynamic] !== (site.operator === "jet" ? "CC0 1.0" : "LICENSE_FREE_USE_OPEN_DATA") ||
      terms[inventory] !== (site.operator === "edri" ? "CC0 1.0" : "LICENSE_FREE_USE_OPEN_DATA")) return false;
  const licenses = result.license.split(",").map((part) => part.trim()).sort();
  const parts = result.attribution.split(" · ");
  const credit = (kind: string, id: string, cc0: boolean) => {
    const label = cc0 ? "CC0 1.0" : "Open Data (freie Nutzung)";
    const terms = cc0 ? "CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/" : "LICENSE_FREE_USE_OPEN_DATA, https://mobilithek.info/";
    return kind + ": " + source.publisher + " via Mobilithek, " + label + " (https://mobilithek.info/offers/" + id + "; Lizenz: " + terms + ")";
  };
  return (result.shareAlike === undefined || result.shareAlike === false) &&
    licenses.join(",") === "CC0 1.0,LICENSE_FREE_USE_OPEN_DATA" && parts.length === 2 &&
    parts.includes(credit("Ladepunkt-Verfügbarkeit", source.dynamic, site.operator === "jet")) &&
    parts.includes(credit("Ladepunkte", source.inventory, site.operator === "edri"));
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maxEVSEs) throw new Error("Invalid ViaFrei count.");
  return value;
}

export function readObservation(site: ViaFreiSite, row: SiteRow, result: SiteRow, fetchedAt: string): ViaFreiObservation | null {
  if (!hasExpectedSources(result, site) || row.status === null) return null;
  const status = record(row.status);
  const total = count(status.total);
  const knownAvailable = count(status.free);
  const knownUnavailable = count(status.occupied) + count(status.outOfOrder);
  const unknown = total - knownAvailable - knownUnavailable;
  if (unknown < 0 || typeof status.stale !== "boolean") throw new Error("Inconsistent ViaFrei availability.");
  if (total === 0 || total !== site.total) return null;
  // The feed groups connectors by standard and reports the maximum power in each group.
  // Reconcile the connector counts with the EVSE total. The register supplies the per-EVSE power gate.
  let connectorCount = 0;
  let minimumReportedPowerKW = Infinity;
  for (const raw of list(row.connectors)) {
    const connector = record(raw);
    const power = connector.powerKw;
    const n = count(connector.count);
    if (typeof power !== "number" || !Number.isFinite(power) || power <= 0 || power > 10_000 || n === 0) return null;
    connectorCount += n;
    minimumReportedPowerKW = Math.min(minimumReportedPowerKW, Math.floor(power));
  }
  if (connectorCount !== total) return null;
  const observedAt = sourceInstant(status.observedAt, fetchedAt);
  const sourceRecordId = text(row.siteId);
  return { providerId: "viafrei", operator: site.operator, knownAvailable, knownUnavailable, unknown, total,
    minimumReportedPowerKW, stale: status.stale, observedAt, fetchedAt, sourceRecordId,
    sourceUrl: "https://mobilithek.info/offers/" + sources[site.operator].dynamic, attribution: result.attribution,
    contentHash: digest({ siteId: sourceRecordId, status, connectors: row.connectors, attribution: result.attribution }) };
}
