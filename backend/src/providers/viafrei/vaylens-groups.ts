import { geodesicDistanceMeters } from "../../domain/geodesy.js";
import { germanGeographicMatchRadiusMeters } from "../../domain/live-provider.js";
import type { IdentifiedOutlet } from "../../domain/verified-power-inventory.js";
import { digest } from "../mobilithek/observations.js";
import { coordinate, coversRadius, hasVaylensAndRegister, identifiesTarget, matchesRegisterPin, matchesVaylensMembers,
  readObservation, searchRows, type DirectoryTarget, type SiteRow, type ViaFreiObservation, type ViaFreiSite } from "./observation.js";
import { registerCCS } from "./reviewed-site-addresses.js";
import type { ViaFreiTransport } from "./transport.js";

const prefix = "afir_vaylens_stat:";
const stationID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// The register groups installations by civic address. The publisher can issue
// separate reports by power instead. Never infer an individual EVSE status.
export async function readVaylensGroups(site: ViaFreiSite, directory: SiteRow, transport: ViaFreiTransport,
  deadline: AbortSignal, now: () => Date): Promise<ViaFreiObservation | null> {
  const points = site.registerPoints;
  if (site.operator !== "vaylens" || !points || points.length !== site.total || !hasVaylensAndRegister(directory) ||
      !points.every(p => p.latitude === site.latitude && p.longitude === site.longitude && p.evseKey &&
        /^DE[A-Z0-9]{3}E[A-Z0-9]+$/u.test(p.evseKey) && Number.isSafeInteger(p.powerKW) && p.powerKW > 0 &&
        p.connectors.length === 1 && p.connectors[0]?.sourceValue === registerCCS && p.connectors[0].maximumPowerKW === p.powerKW) ||
      new Set(points.map(p => p.evseKey)).size !== points.length) return null;
  const installations = Map.groupBy(points, p => p.installationId);
  const ratings = [...new Set(points.map(p => p.powerKW))].sort((a,b) => a-b);
  if (ratings.length !== 2 || installations.size < 2 || installations.size > 3 ||
      [...installations.values()].some(ps => ps.length !== 2 || ps[0]!.powerKW !== ps[1]!.powerKW)) return null;

  const rows = searchRows(directory);
  if (!coversRadius(rows, site)) return null;
  const nearby = rows.filter(row => geodesicDistanceMeters(site,coordinate(row)) <= 100);
  if (nearby.length !== installations.size + 1 || !nearby.every(row => row.operator === site.registerOperator &&
      (row.siteIds === undefined || (Array.isArray(row.siteIds) && row.siteIds.length === 1 && row.siteIds[0] === row.siteId)))) return null;
  const pins = nearby.filter(matchesRegisterPin);
  if (pins.length !== 1 || pins[0]!.maxPowerKw !== ratings[1] || geodesicDistanceMeters(site,coordinate(pins[0]!)) > 1) return null;
  const byPower = new Map<number,DirectoryTarget[]>();
  const seen = new Set<string>();
  for (const row of nearby) {
    if (row === pins[0]) continue;
    if (typeof row.siteId !== "string" || !row.siteId.startsWith(prefix) ||
        typeof row.maxPowerKw !== "number" || !ratings.includes(row.maxPowerKw) ||
        geodesicDistanceMeters(site,coordinate(row)) > germanGeographicMatchRadiusMeters) return null;
    const siteId = row.siteId.slice(prefix.length);
    if (!stationID.test(siteId) || seen.has(siteId)) return null;
    seen.add(siteId);
    const members = byPower.get(row.maxPowerKw) ?? [];
    members.push({...coordinate(row),siteId});
    byPower.set(row.maxPowerKw,members);
  }
  if (ratings.some(power => points.filter(p => p.powerKW === power).length !== 2 * (byPower.get(power)?.length ?? 0))) return null;

  // With two distinct ratings, a proper subset is always the upper group.
  // Never send the driver's threshold or request the lower group's status for it.
  const groups = [];
  for (const powerKW of site.includePowerGroups ? ratings.slice(1) : ratings) {
    const registerPoints = points.filter(p => p.powerKW === powerKW);
    const members = byPower.get(powerKW)!;
    const ids = members.map(m => m.siteId).sort();
    const target = members[0]!;
    const part = {...site, total: registerPoints.length, registerPoints};
    const result = await transport.search(target, 1, deadline);
    const isolated = searchRows(result);
    const row = isolated[0];
    if (isolated.length !== 1 || !row || !identifiesTarget(row,target) || !matchesVaylensMembers(row,part,ids)) return null;
    const observation = readObservation(part,row,result,now().toISOString());
    if (!observation) return null;
    const {observedAt,fetchedAt,contentHash} = observation;
    groups.push({observation, evidence:{ids,powerKW,observedAt,fetchedAt,contentHash}});
  }
  const first = groups[0]!.observation;
  const sourceGroups = groups.map(g => g.evidence);
  // A UUID cannot contain "+". Keep every constituent ID for collision checks.
  const sourceRecordId = sourceGroups.flatMap(g => g.ids).sort().join("+");
  const contentHash = digest(sourceGroups.map(({ids,powerKW,contentHash}) => ({ids,powerKW,contentHash})));
  if (site.includePowerGroups) {
    const outlets: IdentifiedOutlet[] = points.filter(p => p.powerKW === ratings[1]).map(p => [p.evseKey!, p.powerKW]);
    outlets.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
    return {...first, sourceRecordId, sourceGroups, contentHash, selectedHardware:{excludedMaximumPowerKW:ratings[0]!,outlets}};
  }
  const second = groups[1]!.observation;
  return {...first, sourceRecordId, sourceGroups, contentHash, total:site.total,
    knownAvailable:first.knownAvailable + second.knownAvailable, knownUnavailable:first.knownUnavailable + second.knownUnavailable,
    unknown:first.unknown + second.unknown, stale:first.stale || second.stale, fetchedAt:second.fetchedAt,
    observedAt:first.observedAt < second.observedAt ? first.observedAt : second.observedAt};
}
