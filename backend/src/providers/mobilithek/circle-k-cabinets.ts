import type { GermanCircleKCabinetPoint, GermanInventoryConnector } from "../../domain/live-provider.js";

export const circleKCCS = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
export const circleKCHAdeMO = "DC CHAdeMO";

interface Cable {
  readonly evseKey: string;
  readonly powerKW: number;
  readonly connectors: readonly GermanInventoryConnector[];
}

// Spirii's original_uid identifies the cabinet and cable. It does not generally identify
// which CCS shares the alternate cable. Preserve the cabinet scope for a register-backed match.
export function circleKCabinetPoints(inventory: readonly Cable[], cabinetsByKey: ReadonlyMap<string,string>):
readonly GermanCircleKCabinetPoint[] | undefined {
  const cabinets = new Map<string,Cable[]>();
  for (const point of inventory) {
    const id = cabinetsByKey.get(point.evseKey);
    if (!id) return undefined;
    const existing = cabinets.get(id);
    if (existing) existing.push(point);
    else cabinets.set(id, [point]);
  }
  const points: GermanCircleKCabinetPoint[] = [];
  for (const [id, cables] of cabinets) {
    const ccs = cables.filter(p => p.connectors[0]?.sourceValue === circleKCCS);
    const alternate = cables.filter(p => p.connectors[0]?.sourceValue === circleKCHAdeMO);
    if (ccs.length < 1 || ccs.length > 2 || alternate.length > 1 || ccs.length + alternate.length !== cables.length) return undefined;
    const secondary = alternate[0];
    if (secondary && ccs.some(p => p.powerKW !== ccs[0]!.powerKW || p.powerKW < secondary.powerKW)) return undefined;
    const circleKCabinet = { id, connector: circleKCCS,
      ...(secondary ? { alternate: { evseKey: secondary.evseKey, powerKW: secondary.powerKW } } : {}) };
    for (const { evseKey, powerKW } of ccs) points.push({ evseKey, powerKW, circleKCabinet });
  }
  return points.sort((a,b) => a.evseKey.localeCompare(b.evseKey));
}
