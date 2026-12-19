import { createHash } from "node:crypto";
import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { germanCrossPostcodeMatchRadiusMeters, germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../../domain/live-provider.js";
import { list, record } from "../mobilithek/observations.js";
import { coordinate, coversRadius, foldedGroupDiameterM, identifiesTarget, matchesOperatorLabel, readObservation, searchRows,
  type SiteRow, type ViaFreiObservation, type ViaFreiSite } from "./observation.js";
import { accessoryPower } from "./reviewed-site-addresses.js";
import type { ViaFreiTransport } from "./transport.js";

export function needsGeographicProof(site: ViaFreiSite): boolean {
  const house = site.registerHouseNumber;
  return (site.operator === "edri" || site.operator === "jet") &&
    (house === null || (typeof house === "string" && ["", "0"].includes(house.trim())));
}

function ownRegisterRow(row: SiteRow, pins: readonly GeographicCoordinate[]): boolean {
  if (!Array.isArray(row.siteIds)) return false;
  const ids: unknown[] = row.siteIds;
  return typeof row.siteId === "string" && ids.includes(row.siteId) && new Set(ids).size === ids.length && ids.every(id => {
    const match = typeof id === "string" && /^(?:bnetza_lsr:)?(-?\d{1,2}\.\d{6}),(-?\d{1,3}\.\d{6}):[a-f0-9]{12}$/u.exec(id);
    if (!match) return false;
    const pin = {latitude:Number(match[1]), longitude:Number(match[2])};
    return pins.some(point => geodesicDistanceMeters(point, pin) <= 1);
  });
}

// The ViaFrei directory lists every record of a folded place in siteIds. Its
// register keys encode a six-decimal pin and a digest of the register operator.
function distantRegisterMembers(row: SiteRow, site: ViaFreiSite, ownPins: readonly GeographicCoordinate[]): string[] | null {
  if (row.fromRegister !== true || row.status !== null || !site.registerOperator ||
      typeof row.operator !== "string" || !matchesOperatorLabel(row.operator, site) ||
      !Array.isArray(row.siteIds) || row.siteIds.length < 2 || row.siteIds.length > 256 || !row.siteIds.includes(row.siteId)) return null;
  const representative = coordinate(row);
  const suffix = createHash("sha256").update(site.registerOperator.trim().toLowerCase()).digest("hex").slice(0, 12);
  const members = new Set<string>();
  for (const id of row.siteIds) {
    if (typeof id !== "string") return null;
    const key = id.replace(/^bnetza_lsr:/u, "");
    const match = /^(\d{2}\.\d{6}),(\d{1,2}\.\d{6}):([a-f0-9]{12})$/u.exec(key);
    if (!match || match[3] !== suffix || members.has(key)) return null;
    const pin = {latitude: Number(match[1]), longitude: Number(match[2])};
    if (pin.latitude < 47 || pin.latitude > 56 || pin.longitude < 5 || pin.longitude > 16 ||
        `${pin.latitude.toFixed(6)},${pin.longitude.toFixed(6)}:${suffix}` !== key ||
        geodesicDistanceMeters(pin, representative) > foldedGroupDiameterM ||
        ownPins.some(own => geodesicDistanceMeters(own, pin) <= germanLiveSiteMatchRadiusMeters)) return null;
    members.add(key);
  }
  const representativeId = `${representative.latitude.toFixed(6)},${representative.longitude.toFixed(6)}:${suffix}`;
  return typeof row.siteId === "string" && row.siteId.replace(/^bnetza_lsr:/u, "") === representativeId ? [...members] : null;
}

export function smallerReport(row: SiteRow, site: ViaFreiSite): boolean {
  const total = row.status && record(row.status).total;
  return typeof total === "number" && Number.isSafeInteger(total) && total > 0 && total < site.total;
}

function candidate(row: SiteRow, site: ViaFreiSite, powerKW: number, numberedTargetId?: string):
    row is SiteRow & { siteId: string; status: { total: number } } {
  if (row.fromRegister !== false || typeof row.siteId !== "string" ||
      !(site.operator === "edri" ? /^\d{1,32}$/u : /^site-\d{1,32}$/u).test(row.siteId) ||
      (row.operator === null ? site.operator !== "edri" : !matchesOperatorLabel(row.operator, site))) return false;
  const ids = list(row.siteIds);
  const address = record(row.address);
  const connectors = list(row.connectors);
  if (ids.length !== 1 || ids[0] !== row.siteId || typeof address.postcode !== "string" || !/^\d{5}$/u.test(address.postcode) ||
      typeof address.street !== "string" || !address.street.trim() || typeof address.city !== "string" || !address.city.trim() ||
      row.maxPowerKw !== powerKW || connectors.length !== 1 || !row.status) return false;
  const total = record(row.status).total;
  if (total !== site.total) {
    // A subset cannot repair an address or postcode mismatch. A numbered site
    // must already have passed the ordinary unique civic-address lookup.
    if (!smallerReport(row, site) || address.postcode !== site.postalCode ||
        (!needsGeographicProof(site) && numberedTargetId !== row.siteId) ||
        !site.registerPoints?.every(point => point.connectors.length === 1)) return false;
  } else if (numberedTargetId !== undefined || (address.postcode === site.postalCode && !needsGeographicProof(site))) return false;
  const plug = record(connectors[0]);
  return plug.type === "CCS2" && plug.powerKw === powerKW && plug.count === total;
}

/** A homogeneous anonymous operator site can only use an isolated publisher aggregate. */
export async function readGeographicSite(site: ViaFreiSite, rows: readonly SiteRow[], transport: ViaFreiTransport,
    deadline: AbortSignal, now: () => Date, numberedTargetId?: string): Promise<ViaFreiObservation | null> {
  const points = site.registerPoints;
  const powerKW = points?.[0]?.powerKW;
  if (!site.verifyGeographicSite || !points || points.length !== site.total || !powerKW ||
      !Number.isSafeInteger(powerKW) || powerKW < 1 || powerKW > 1000 || !/^\d{5}$/u.test(site.postalCode) ||
      !points.every(p => p.evseKey == null && p.powerKW === powerKW)) return null;
  if (accessoryPower(points) === undefined) return null;

  const withinRange = (row: SiteRow) => {
    const radius = record(row.address).postcode === site.postalCode
      ? germanGeographicMatchRadiusMeters : germanCrossPostcodeMatchRadiusMeters;
    return [site, ...points].every(p => geodesicDistanceMeters(p, coordinate(row)) <= radius);
  };
  const matches = rows.filter(row => candidate(row, site, powerKW, numberedTargetId) && withinRange(row));
  const target = matches[0];
  if (matches.length !== 1 || !target || typeof target.siteId !== "string") return null;
  const reportedTotal = record(target.status).total;
  if (typeof reportedTotal !== "number") return null;
  const partial = reportedTotal < site.total;
  const source = coordinate(target);
  const clearNeighbourhood = (sourcePin: GeographicCoordinate): string[] | null => {
    const registerPinIds = new Set<string>();
    const pins = [site, ...points, sourcePin];
    const radius = germanLiveSiteMatchRadiusMeters + Math.max(...pins.map(p => geodesicDistanceMeters(p, site)));
    if (!coversRadius(rows, site, radius)) return null;
    for (const other of rows) {
      if (other === target) continue;
      const ids = Array.isArray(other.siteIds) ? other.siteIds : [];
      if (partial && (other.siteId === target.siteId || ids.includes(target.siteId))) return null;
      const resolved = ids.length === 1 && typeof other.siteId === "string" && ids[0] === other.siteId;
      // A folded representative outside the exclusion circle can still hide a member inside it.
      const exclusion = germanLiveSiteMatchRadiusMeters + (resolved ? 0 : foldedGroupDiameterM);
      if (!pins.some(pin => geodesicDistanceMeters(pin, coordinate(other)) <= exclusion)) continue;
      if (other.fromRegister === true && typeof other.operator === "string" &&
          matchesOperatorLabel(other.operator, site) && ownRegisterRow(other, points)) continue;
      if (resolved && (other.fromRegister === true || other.fromRegister === false) &&
          typeof other.operator === "string" && other.operator.trim() &&
          !matchesOperatorLabel(other.operator, site)) continue;
      const explicitMembers = distantRegisterMembers(other, site, pins);
      if (!explicitMembers) return null;
      for (const id of explicitMembers) {
        if (registerPinIds.has(id) || registerPinIds.size >= 256) return null;
        registerPinIds.add(id);
      }
    }
    return [...registerPinIds].sort();
  };
  const confirmedNeighbourhood = async (pin: GeographicCoordinate) => {
    const ids = clearNeighbourhood(pin);
    return ids !== null && await site.verifyGeographicSite!(pin, deadline, ids.length ? ids : undefined);
  };
  if (!await confirmedNeighbourhood(source)) return null;

  // The unfiltered row reports a maximum per connector standard. Isolate the same
  // site at the exact public hardware rating: unchanged count proves every EVSE
  // actually reaches that rating. readObservation also checks both publisher offers.
  const isolated = await transport.search(source, 1, deadline, undefined, powerKW);
  const singles = searchRows(isolated);
  const row = singles[0];
  if (singles.length !== 1 || !row || !candidate(row, site, powerKW, numberedTargetId) || row.status.total !== reportedTotal ||
      !identifiesTarget(row, {...source, siteId:target.siteId}) ||
      row.operator !== target.operator) return null;
  const address = record(row.address), previous = record(target.address);
  if (address.street !== previous.street || address.number !== previous.number || address.city !== previous.city ||
      typeof address.postcode !== "string" || address.postcode !== previous.postcode) return null;
  const observation = readObservation({...site, total:reportedTotal}, row, isolated, now().toISOString());
  if (!observation) return null;
  const confirmed = coordinate(row);
  if ((source.longitude !== confirmed.longitude || source.latitude !== confirmed.latitude) &&
      (!withinRange(row) || !await confirmedNeighbourhood(confirmed))) return null;
  return {...observation, geographicSite:confirmed,
    ...(partial ? {partialRegister:{total:site.total,address:site.address,postalCode:site.postalCode}} : {}),
    ...(address.postcode === site.postalCode ? {} : { geographicPostcode:address.postcode })};
}
