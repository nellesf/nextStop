import { minimumPowerOptions } from "../../domain/candidate-search.js";
import { digest, list, record } from "../mobilithek/observations.js";
import {
  coordinate, readObservation, sameIsolatedSite, searchRows,
  type SiteRow, type ViaFreiObservation, type ViaFreiPowerGroup, type ViaFreiSite,
} from "./observation.js";
import { groupTransportUnavailable, type ViaFreiTransport } from "./transport.js";
import { registerCCS } from "./reviewed-site-addresses.js";

// ViaFrei groups connectors of one standard into one row and reports their maximum kW.
// A connector count can stand in for the physical EVSE count only for single-connector EVSEs.
function matchesCCS(row: SiteRow, total: number, maximumKW: number): boolean {
  const connectors = list(row.connectors);
  if (connectors.length !== 1 || row.maxPowerKw !== maximumKW) return false;
  const connector = record(connectors[0]);
  return connector.type === "CCS2" && connector.count === total && connector.powerKw === maximumKW;
}

/** Each threshold and its expected inventory come from the complete public register site. */
export async function readPowerGroups(
  site: ViaFreiSite, fullRow: SiteRow & { readonly siteId: string }, full: ViaFreiObservation,
  transport: ViaFreiTransport, deadline: AbortSignal, now: () => Date,
): Promise<ViaFreiObservation> {
  const points = site.registerPoints;
  if (points?.length !== full.total || !points.every(point =>
    Number.isSafeInteger(point.powerKW) && point.powerKW > 0 && point.connectors.length === 1 &&
    point.connectors[0]?.sourceValue === registerCCS && point.connectors[0].maximumPowerKW === point.powerKW
  )) return full;
  const ratings = [...new Set(points.map(point => point.powerKW))].sort((a, b) => a - b);
  if (ratings.length < 2 || ratings.length > 3) return full;
  const maximumKW = ratings[ratings.length - 1]!;
  const thresholds = minimumPowerOptions.filter(power => power > ratings[0]! && ratings.includes(power));
  if (!thresholds.length || !matchesCCS(fullRow, full.total, maximumKW)) return full;

  const groups: ViaFreiPowerGroup[] = [];
  let previous: ViaFreiObservation = full;
  let previousStatus = record(fullRow.status);
  try {
    for (const minimumPowerKW of thresholds) {
      const expected = points.filter(point => point.powerKW >= minimumPowerKW).length;
      const result = await transport.search(coordinate(fullRow), 1, deadline, undefined, minimumPowerKW);
      const rows = searchRows(result);
      const row = rows[0];
      if (rows.length !== 1 || !row || !sameIsolatedSite(row, fullRow, site) || !matchesCCS(row, expected, maximumKW)) return full;
      const part = readObservation({ ...site, total: expected }, row, result, now().toISOString());
      if (!part || part.observedAt !== full.observedAt || part.stale !== full.stale ||
          part.knownAvailable > previous.knownAvailable || part.unknown > previous.unknown) return full;
      const status = record(row.status);
      // readObservation already validated occupied and outOfOrder as bounded integer counts.
      if (Number(status.occupied) > Number(previousStatus.occupied) ||
          Number(status.outOfOrder) > Number(previousStatus.outOfOrder)) return full;
      groups.push({
        minimumPowerKW, total: part.total, knownAvailable: part.knownAvailable, knownUnavailable: part.knownUnavailable,
        unknown: part.unknown, observedAt: part.observedAt, stale: part.stale,
        contentHash: digest({ minimumPowerKW, sourceHash: part.contentHash }),
      });
      previous = part;
      previousStatus = status;
    }
  } catch (error) {
    // Previously validated groups may survive only a missing response, never a partial new proof.
    return groups.length === 0 && groupTransportUnavailable(error, deadline) ? { ...full, powerGroupsTransportFailed: true } : full;
  }
  return { ...full, powerGroups: groups };
}
