import { viaFreiRadiusKm, viaFreiSources as sources, type ViaFreiOperator } from "./sources.js";
import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { germanGeographicMatchRadiusMeters } from "../../domain/live-provider.js";
import { digest, list, record, sourceInstant } from "../mobilithek/observations.js";
import { accessoryPower, reviewedRegisterAddress, type RegisterSitePoint } from "./reviewed-site-addresses.js";
import type { IdentifiedOutlet } from "../../domain/verified-power-inventory.js";

import type { ERoundMeteredPair } from "../../domain/normalized-charging.js";
import type { ERoundProof } from "./eround-directory.js";

export interface ViaFreiSite extends GeographicCoordinate {
  readonly operator: ViaFreiOperator;
  readonly registerOperator?: string;
  readonly eroundProof?: ERoundProof;
  readonly verifiedERound?: { readonly siteId: string; readonly operator: string; readonly numberless: boolean };
  readonly meteredPair?: ERoundMeteredPair | null;
  readonly registerHouseNumber?: string | null;
  readonly verifyGeographicSite?: (source: GeographicCoordinate, signal: AbortSignal, registerPinIds?: readonly string[]) => Promise<boolean>;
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
  readonly qualifiedOutlets?: readonly IdentifiedOutlet[];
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
  /** One isolated hardware class. Never extrapolate this reading to the rest of the site. */
  readonly selectedHardware?: {
    readonly excludedMaximumPowerKW: number;
    readonly outlets?: readonly IdentifiedOutlet[];
    readonly installations?: readonly (readonly [string,string|null,number])[];
  };
  /** Keep original timestamps, hashes and native IDs when multiple disjoint groups are added. */
  readonly sourceGroups?: readonly {
    readonly ids: readonly string[];
    readonly powerKW: number;
    readonly observedAt: string;
    readonly fetchedAt: string;
    readonly contentHash: string;
  }[];
  readonly meteredPair?: ERoundMeteredPair;
  readonly geographicSite?: GeographicCoordinate;
  /** A smaller isolated CCS report covers only part of this homogeneous register inventory.
   * Keep total and unknown scoped to the publisher. The signed query supplies the remainder. */
  readonly partialRegister?: { readonly total: number; readonly address: string; readonly postalCode: string };
  /** A different source postcode requires the tighter radius on every poll. */
  readonly geographicPostcode?: string;
  /** A lower-rated accessory is immaterial only above its own rating. */
  readonly accessoryPowerKW?: number;
  /** Digest of the independent catalogue used to identify an anonymous source site. */
  readonly inventoryHash?: string;
  readonly catalogueHash?: string;
  /** No response was available for the group request. A delivered, unusable response never sets this flag. */
  readonly powerGroupsTransportFailed?: true;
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

function normalized(value: string): string {
  return value.toLowerCase().normalize("NFKC").replaceAll("ß", "ss").replaceAll("ä", "ae").replaceAll("ö", "oe")
    .replaceAll("ü", "ue").replace(/[^\p{L}\p{N}]+/gu, "");
}

// Keep meaningful house-number separators. In particular, 1–3 and 13 are distinct addresses.
function streetKey(value: string): string | undefined {
  const match = /^(.*?[^0-9\s])\s*(\d+\s*[a-z]?(?:\s*[-–/]\s*\d+\s*[a-z]?)?)\s*$/iu.exec(value);
  if (!match?.[1] || !match[2]) return undefined;
  const street = match[1].trim().replace(/^bgm\.(?=[ -])/iu, "Bürgermeister").replace(/str(?:asse|aße|\.)?$/iu, "strasse");
  return normalized(street) + ":" + match[2].toLowerCase().replace(/\s/gu, "").replaceAll("–", "-");
}

export type SiteRow = Readonly<Record<string, unknown>>;
const maxIdentityDistanceM = 100;
const maxEVSEs = 256;
export const candidateLimit = 10;
// ViaFrei limits lines, nearest first. Places up to 50 m from a line's anchor
// can be folded on opposite sides, so allow 100 m for the full group.
export const foldedGroupDiameterM = 100;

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
  if (result.radiusKm !== viaFreiRadiusKm || rows.length > 256) throw new Error("Invalid ViaFrei site list.");
  return rows.map(record);
}

/** A returned line wholly beyond the required radius proves that the nearest
 * lines include that radius, even if the 1 km response itself is truncated. */
export function coversRadius(rows: readonly SiteRow[], site: GeographicCoordinate, radius = maxIdentityDistanceM): boolean {
  return rows.length < candidateLimit || rows.some(row =>
    geodesicDistanceMeters(site, coordinate(row)) > radius + foldedGroupDiameterM);
}

// An operator filter would discard anonymous Ampeco locations. Require the
// unfiltered directory to cover the address match and reveal individual IDs
// for every nearby group that might conceal a competitor.
export function coversEDRIAddress(rows: readonly SiteRow[], site: ViaFreiSite): boolean {
  return rows.every(row => {
    if (typeof row.lat !== "number" || typeof row.lon !== "number") return false;
    const distance = geodesicDistanceMeters(site, coordinate(row));
    if (distance > viaFreiRadiusKm * 1000 + foldedGroupDiameterM) return false;
    return distance > maxIdentityDistanceM + foldedGroupDiameterM ||
      (typeof row.siteId === "string" && Array.isArray(row.siteIds) && row.siteIds.length === 1 && row.siteIds[0] === row.siteId);
  }) && coversRadius(rows, site);
}

export function matchesOperatorLabel(label: unknown, site: ViaFreiSite): boolean {
  const name = text(label);
  return site.operator === "eround" ? name === site.registerOperator || name === site.verifiedERound?.operator : sources[site.operator].labels.includes(normalized(name));
}

// A number embedded in a motorway name is not a house number. For a
// verified numberless record require the published street verbatim.
function numberlessKey(street: string): string {
  return "street:" + street.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ");
}

function candidateStreetKey(row: SiteRow, site: ViaFreiSite, verifiedAnonymousId?: string): string | undefined {
  if (row.fromRegister === true) return undefined;
  if (row.fromRegister !== false) throw new Error("ViaFrei did not identify the site's origin.");
  if (geodesicDistanceMeters(site, coordinate(row)) > maxIdentityDistanceM) return undefined;
  const anonymous = site.operator === "edri" || (site.operator === "eround" &&
    verifiedAnonymousId !== undefined && row.siteId === verifiedAnonymousId);
  if (row.operator === null ? !anonymous : !matchesOperatorLabel(row.operator, site)) {
    return undefined;
  }
  const address = record(row.address);
  const street = text(address.street);
  const house = address.number == null ? "" : text(address.number);
  if (address.postcode !== site.postalCode ||
      normalized(text(address.city).replace(/\s+\([^()]+\)$/u, "")) !== normalized(site.city.replace(/\s+\([^()]+\)$/u, ""))) return undefined;
  if (site.verifiedERound?.numberless) {
    return !house && row.siteId === site.verifiedERound.siteId ? numberlessKey(street) : undefined;
  }
  return streetKey((street + " " + house).trim());
}

/** Link a filtered response to the already verified full site, including a reviewed alternative address. */
export function sameIsolatedSite(row: SiteRow, full: SiteRow & { readonly siteId: string }, site: ViaFreiSite): boolean {
  const ids = list(row.siteIds);
  const street = candidateStreetKey(row, site, full.siteId);
  return street !== undefined && street === candidateStreetKey(full, site, full.siteId) && row.operator === full.operator &&
    ids.length === 1 && ids[0] === full.siteId && identifiesTarget(row, { ...coordinate(full), siteId: full.siteId });
}

export function singleCandidate(rows: readonly SiteRow[], site: ViaFreiSite, verifiedAnonymousId?: string): (SiteRow & { readonly siteId: string }) | null {
  const registerKey = site.verifiedERound?.numberless ? numberlessKey(site.address) : streetKey(site.address);
  const review = reviewedRegisterAddress(site);
  const reviewedSpelling = review && (registerKey ? registerKey === streetKey(review.registerAddress) :
    site.address.trim().replace(/\s+/gu, " ") === review.registerAddress);
  const alternateKey = reviewedSpelling ? streetKey(review.sourceAddress) : undefined;
  if (!registerKey && !alternateKey) return null;
  const matches = rows.map(row => ({ row, key: candidateStreetKey(row, site, verifiedAnonymousId) }))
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

function validDirectoryId(operator: ViaFreiOperator, id: string): boolean {
  if (operator === "vaylens") return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id);
  return operator === "jet" && /^[\w.:-]{1,128}$/u.test(id);
}

export function matchesRegisterPin(row: SiteRow): boolean {
  const match = typeof row.siteId === "string" && /^bnetza_lsr:(-?\d{1,2}\.\d{6}),(-?\d{1,3}\.\d{6}):[a-f0-9]{12}$/u.exec(row.siteId);
  if (!match) return false;
  const pin = coordinate(row);
  return match[1] === pin.latitude.toFixed(6) && match[2] === pin.longitude.toFixed(6);
}

// Two separate official pins can distinguish an adjacent lower-rated site in the
// named public directory. The isolated status still has to verify the whole site.
function distinguishAdjacentSites(site: ViaFreiSite, sourcesAtPins: readonly SiteRow[], authority: readonly SiteRow[]): SiteRow | undefined {
  const rating = site.registerPoints?.[0]?.powerKW;
  if (site.operator !== "vaylens" || !rating || sourcesAtPins.length !== 2 || authority.length !== 2 ||
      site.registerPoints?.length !== site.total || !site.registerPoints.every(p => p.powerKW === rating)) return undefined;
  if (![...sourcesAtPins,...authority].every(row => row.operator === site.registerOperator &&
    typeof row.maxPowerKw === "number" && Number.isSafeInteger(row.maxPowerKw) && row.maxPowerKw > 0 &&
    (row.siteIds === undefined || (Array.isArray(row.siteIds) && row.siteIds.length === 1 && row.siteIds[0] === row.siteId))) ||
    !authority.every(matchesRegisterPin) || !sourcesAtPins.every(row => typeof row.siteId === "string" &&
      row.siteId.startsWith("afir_vaylens_stat:") && validDirectoryId("vaylens", row.siteId.slice("afir_vaylens_stat:".length)))) return undefined;
  const own = authority.find(row => row.maxPowerKw === rating && geodesicDistanceMeters(site,coordinate(row)) <= 1);
  const source = sourcesAtPins.find(row => row.maxPowerKw === rating);
  if (!own || !source) return undefined;
  const neighbour = authority.find(row => row !== own);
  const other = sourcesAtPins.find(row => row !== source);
  if (!neighbour || !other || other.siteId === source.siteId || own.siteId === neighbour.siteId ||
      typeof other.maxPowerKw !== "number" || other.maxPowerKw >= rating || other.maxPowerKw !== neighbour.maxPowerKw) return undefined;
  const distance = (a: SiteRow,b: SiteRow) => geodesicDistanceMeters(coordinate(a),coordinate(b));
  const first = distance(own,source), second = distance(neighbour,other);
  const closestCrossPair = Math.min(distance(own,other),distance(neighbour,source));
  return Math.max(first,second) <= germanGeographicMatchRadiusMeters &&
    Math.max(first,second) < closestCrossPair ? source : undefined;
}

const vaylensDirectoryCredits = [
  `Ladepunkte: ${sources.vaylens.publisher} via Mobilithek, CC0 1.0 (https://mobilithek.info/offers/${sources.vaylens.inventory}; Lizenz: CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/)`,
  "Ladesäulenregister: Bundesnetzagentur.de, CC BY 4.0, bearbeitet " +
    "(https://www.bundesnetzagentur.de/DE/Fachthemen/ElektrizitaetundGas/E-Mobilitaet/Ladesaeulenkarte/start.htm; Lizenz: CC BY 4.0, https://creativecommons.org/licenses/by/4.0/)",
] as const;

export function hasVaylensAndRegister(result: SiteRow): boolean {
  if (!result.metadata || (result.shareAlike !== undefined && result.shareAlike !== false) ||
      typeof result.attribution !== "string" || result.attribution.length > 2048) return false;
  const credits = result.attribution.split(" · ");
  if (credits.length !== vaylensDirectoryCredits.length || !vaylensDirectoryCredits.every(credit => credits.includes(credit))) return false;
  const meta = record(result.metadata);
  if (!meta.licenses || meta.license !== result.license || meta.attribution !== result.attribution) return false;
  const licenses = record(meta.licenses);
  return result.license === "CC0 1.0, CC BY 4.0" && Object.keys(licenses).length === 2 &&
    licenses.afir_vaylens_stat === "CC0 1.0" && licenses.bnetza_lsr === "CC BY 4.0" &&
    [meta.sources,meta.registerSources].every(value => Array.isArray(value) && value.length === 2 &&
      value.includes("afir_vaylens_stat") && value.includes("bnetza_lsr"));
}

// Unlike an ordinary single candidate, a group can represent several named
// stations. Every ID from the directory has to appear exactly once.
export function matchesVaylensMembers(row: SiteRow, site: ViaFreiSite, ids: readonly string[]): boolean {
  const key = streetKey(site.address);
  const reported = list(row.siteIds);
  return site.operator === "vaylens" && row.operator === site.registerOperator && key !== undefined &&
    key === candidateStreetKey(row, site) && reported.length === ids.length &&
    new Set(reported).size === reported.length && ids.every(id => reported.includes(id));
}

// The filtered directory contains static source IDs. Only the neutral isolated result can supply availability.
export function namedDirectoryTarget(result: SiteRow, site: ViaFreiSite): DirectoryTarget | null {
  if (site.operator !== "jet" && site.operator !== "vaylens") return null;
  const rows = searchRows(result);
  if (rows.length >= candidateLimit && (site.operator !== "vaylens" || !coversRadius(rows, site))) return null;
  const isRegister = (row: SiteRow) => typeof row.siteId === "string" && row.siteId.startsWith("bnetza_lsr:");
  const close = (row: SiteRow) => geodesicDistanceMeters(site,coordinate(row)) <= maxIdentityDistanceM;
  const nearby = rows.filter(row => {
    if (typeof row.siteId !== "string") throw new Error("Invalid ViaFrei directory ID.");
    return !isRegister(row) && close(row);
  });
  let only = nearby.length === 1 ? nearby[0] : undefined;
  if (!only && site.operator === "vaylens" && hasVaylensAndRegister(result)) {
    only = distinguishAdjacentSites(site, nearby, rows.filter(row => isRegister(row) && close(row)));
  }
  if (!only || !sources[site.operator].labels.includes(normalized(text(only.operator)))) return null;
  if (only.siteIds !== undefined) {
    const ids = list(only.siteIds);
    if (ids.length !== 1 || ids[0] !== only.siteId) return null;
  }
  const prefix = sources[site.operator].prefix + "_stat:";
  const id = text(only.siteId);
  if (!id.startsWith(prefix)) return null;
  const native = id.slice(prefix.length);
  return validDirectoryId(site.operator, native) ? { ...coordinate(only), siteId: native } : null;
}

function hasExpectedSources(result: SiteRow, site: ViaFreiSite): result is SiteRow & { attribution: string } {
  if (typeof result.attribution !== "string" || result.attribution.length > 2048 || typeof result.license !== "string") {
    throw new Error("ViaFrei returned invalid attribution metadata.");
  }
  const source = sources[site.operator];
  // The MCP's source-specific terms and notices live in _meta. Accept only the
  // exact metadata contract seen for these single-source public offers.
  if (!result.metadata) return false;
  const metadata = record(result.metadata);
  const allowedFields = ["attribution", "license", "licenses", "asOf", "asOfLocal", "sources", "registerSources"];
  const allowedResultFields = ["place", "radiusKm", "sites", "asOf", "attribution", "license", "shareAlike", "metadata"];
  if (Object.keys(result).some((key) => !allowedResultFields.includes(key)) ||
      Object.keys(metadata).some((key) => !allowedFields.includes(key)) ||
      metadata.attribution !== result.attribution || metadata.license !== result.license) return false;
  const prefix = source.prefix;
  const dynamic = prefix + "_dyn", inventory = prefix + "_stat";
  const expectedSources = (value: unknown) =>
    Array.isArray(value) && value.length === 2 && value.includes(dynamic) && value.includes(inventory);
  if (!expectedSources(metadata.sources) || !expectedSources(metadata.registerSources) || !metadata.licenses) return false;
  const terms = record(metadata.licenses);
  if (Object.keys(terms).length !== 2 || terms[dynamic] !== source.dynamicTerms ||
      terms[inventory] !== source.inventoryTerms) return false;
  const licenses = result.license.split(",").map((part) => part.trim()).sort();
  const parts = result.attribution.split(" · ");
  const credit = (kind: string, id: string, cc0: boolean) => {
    const label = cc0 ? "CC0 1.0" : "Open Data (freie Nutzung)";
    const terms = cc0 ? "CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/" : "LICENSE_FREE_USE_OPEN_DATA, https://mobilithek.info/";
    return kind + ": " + source.publisher + " via Mobilithek, " + label + " (https://mobilithek.info/offers/" + id + "; Lizenz: " + terms + ")";
  };
  return (result.shareAlike === undefined || result.shareAlike === false) &&
    licenses.join(",") === [...new Set([source.dynamicTerms, source.inventoryTerms])].sort().join(",") && parts.length === 2 &&
    parts.includes(credit("Ladepunkt-Verfügbarkeit", source.dynamic, source.dynamicTerms === "CC0 1.0")) &&
    parts.includes(credit("Ladepunkte", source.inventory, source.inventoryTerms === "CC0 1.0"));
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
  const points = site.registerPoints;
  let accessoryPowerKW: number | undefined;
  if (site.operator === "vaylens" || ((site.operator === "jet" || site.operator === "edri") &&
      points?.some(point => point.connectors.length > 1))) {
    // These location reports give one maximum per connector standard. For a homogeneous
    // register site we can prove every selected outlet has exactly that power and standard.
    const plugs = list(row.connectors);
    if (!points || points.length !== total || plugs.length !== 1 || record(plugs[0]).type !== "CCS2" ||
        row.maxPowerKw !== minimumReportedPowerKW || !points.every(p => p.powerKW === minimumReportedPowerKW)) return null;
    accessoryPowerKW = accessoryPower(points);
    if (accessoryPowerKW === undefined || (site.operator === "vaylens" && accessoryPowerKW > 0)) return null;
  }
  const observedAt = sourceInstant(status.observedAt, fetchedAt);
  const sourceRecordId = text(row.siteId);
  return { providerId: "viafrei", operator: site.operator, knownAvailable, knownUnavailable, unknown, total,
    ...(accessoryPowerKW ? { accessoryPowerKW } : {}),
    minimumReportedPowerKW, stale: status.stale, observedAt, fetchedAt, sourceRecordId,
    sourceUrl: "https://mobilithek.info/offers/" + sources[site.operator].dynamic, attribution: result.attribution,
    contentHash: digest({ siteId: sourceRecordId, status, connectors: row.connectors, attribution: result.attribution }) };
}
