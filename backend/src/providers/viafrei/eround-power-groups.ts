import { geodesicDistanceMeters } from "../../domain/geodesy.js";
import { germanGeographicMatchRadiusMeters } from "../../domain/live-provider.js";
import { minimumPowerOptions } from "../../domain/candidate-search.js";
import { identifiesTarget, readObservation, searchRows, singleCandidate, type ViaFreiSite } from "./observation.js";
import { matchesStation, spelling } from "./eround-directory.js";
import type { ViaFreiTransport } from "./transport.js";
import groups from "./eround-power-groups.generated.json" with { type: "json" };

export const eroundGroupHash = groups.sourceSHA256;
const stations = groups.sites.flatMap(site => site.stations);
export const eroundGroupInstallations = stations.filter(s => s.indexed).map(s => s.id);
export const eroundGroupOutlets = stations.flatMap(s => s.points.map(p => p.evse));

/** Use this fallback only for the highest independently verified CCS rating.
 * Each installation must be wholly above or wholly below the selection.
 * Lower stations can disagree on power and count, never on a present ID. */
export async function readERoundGroup(site: ViaFreiSite, transport: ViaFreiTransport, signal: AbortSignal, now: () => Date) {
  const points = site.registerPoints;
  if (!site.eroundProof || !site.includePowerGroups || site.meteredPair || site.operator !== "eround" ||
      !points || points.length !== site.total || !site.registerHouseNumber?.trim() || site.registerHouseNumber.trim()==="0") return null;
  const candidates = groups.sites.filter(group => group.operator === site.registerOperator &&
    group.postalCode === site.postalCode && spelling(group.city) === spelling(site.city) &&
    spelling(group.street+" "+group.houseNumber) === spelling(site.address));
  const source = candidates[0];
  if (!source || candidates.length !== 1) return null;
  const installations = Map.groupBy(points,p=>p.installationId);
  if (installations.size !== source.stations.length) return null;
  const keys = new Map<string,string>();
  for (const p of points) {
    if (!Number.isSafeInteger(p.powerKW) || p.powerKW<=0 || !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude)) return null;
    if (p.evseKey != null) {
      if (keys.has(p.evseKey)) return null;
      keys.set(p.evseKey,p.installationId);
    }
  }
  const rating = Math.max(...points.map(p=>p.powerKW));
  const fast = points.filter(p=>p.powerKW===rating);
  const published = source.stations.flatMap(s=>s.points.map(p=>p.kw));
  if (fast.length===points.length || Math.max(...published)!==rating) return null;
  // Both sources must put every other outlet strictly below the threshold.
  const excludedMaximumPowerKW = Math.max(...points.filter(p=>p.powerKW<rating).map(p=>p.powerKW),
    ...published.filter(kw=>kw<rating));
  const minimum = minimumPowerOptions.findLast(kw=>kw<=rating && kw>excludedMaximumPowerKW);
  if (!minimum) return null;
  const disputed = new Set<string>();
  for (const station of source.stations) {
    const id = station.indexed ? station.id : keys.get(station.points[0]!.evse);
    if (!id || !installations.has(id)) return null;
    const members = installations.get(id)!;
    installations.delete(id);
    if ((!station.indexed && station.points.some(p=>keys.get(p.evse)!==id)) ||
        members.some(p=>geodesicDistanceMeters(station,p)>germanGeographicMatchRadiusMeters ||
          (p.evseKey != null && !station.points.some(other=>other.evse===p.evseKey)))) return null;
    if (station.id && station.id !== id) disputed.add(station.id);
    if (station.points.every(p=>p.kw<rating)) {
      if (!members.every(p=>p.powerKW<rating)) return null;
    } else if (station.sourceSite!==source.id || !station.points.every(p=>p.kw===rating) || !matchesStation(station,members)) return null;
  }
  if (installations.size || !await site.eroundProof({source,sourceOnlyInstallationIds:[...disputed],
    differentAddress:false,selectedHardware:true},signal)) return null;
  const anchor = source.stations[0]!;
  // Query the public hardware class, never the driver's threshold. A report
  // for the whole site, a folded result or an incomplete class cannot substitute.
  const result = await transport.search(anchor,1,AbortSignal.any([signal,AbortSignal.timeout(12_000)]),undefined,minimum);
  const isolated = searchRows(result);
  const partial = {...site, total:fast.length,registerPoints:fast,
    verifiedERound:{siteId:source.id,operator:source.operator,numberless:false}};
  const row = isolated.length===1 ? singleCandidate(isolated,partial,source.id) : null;
  if (!row || !source.stations.some(st=>st.sourceSite===source.id &&
        identifiesTarget(row,{...st,siteId:source.id})) || row.maxPowerKw!==rating ||
      !Array.isArray(row.connectors) || row.connectors.length!==1) return null;
  const plug:unknown=row.connectors[0];
  if (!plug || typeof plug!=="object" || !("type" in plug) || plug.type!=="CCS2" ||
      !("powerKw" in plug) || plug.powerKw!==rating) return null;
  const observation=readObservation(partial,row,result,now().toISOString());
  if (!observation || observation.minimumReportedPowerKW!==rating) return null;
  const proof=fast.map(p=>[p.installationId,p.evseKey??null,p.powerKW] as const)
    .sort(([a,x],[b,y])=>a!==b ? (a<b?-1:1) : x===y ? 0 : (x??"")<(y??"") ? -1:1);
  return {...observation,inventoryHash:eroundGroupHash,
    selectedHardware:{excludedMaximumPowerKW,installations:proof}};
}
