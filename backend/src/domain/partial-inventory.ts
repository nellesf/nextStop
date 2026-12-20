import { registerCCS } from "./ccs-accessory.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "./live-provider.js";
import type { RegisterOutlet } from "./local-site-proof.js";
import type { AvailabilityState } from "./normalized-charging.js";

// Assign each reported outlet (or cabinet) once, allowing unused register
// positions. Augmenting paths handle ambiguous choices without using row order.
export function fitsDistinct<T,U>(reported: readonly T[], registered: readonly U[], fits: (a:T,b:U)=>boolean) {
  if (reported.length > registered.length) return false;
  const choices = reported.map(a => registered.flatMap((b,i) => fits(a,b) ? [i] : []));
  const assigned = new Map<number, number>();
  function place(row: number, visited: Set<number>): boolean {
    for (const slot of choices[row]!) {
      if (visited.has(slot)) continue;
      visited.add(slot);
      const owner = assigned.get(slot);
      if (owner === undefined || place(owner, visited)) {
        assigned.set(slot, row);
        return true;
      }
    }
    return false;
  }
  return choices.every((_, row) => place(row, new Set()));
}

export function siteReadingKeys(site: GermanSiteInventory) {
  const keys = new Set<string>();
  for (const point of site.points) {
    keys.add(point.evseKey);
    const alternate = point.circleKCabinet?.alternate;
    if (alternate) keys.add(alternate.evseKey);
  }
  return keys;
}

const byCabinet = (site: GermanSiteInventory) => Map.groupBy(site.points, p => p.circleKCabinet?.id);

// The relay has already established the cabinet ID and the owner. Never
// treat its separate secondary cable as another parking position. Require
// the entire mixed cabinet, since a missing primary could share that cable.
export function partialCabinetsMatch(rows: readonly RegisterOutlet[], site: GermanSiteInventory) {
  if (site.providerId !== "ionity_ecomovement" || site.operatorName !== "Circle K" ||
      !/^Spirii-[1-9]\d*$/u.test(site.nativeSiteId) || rows.some(r =>
        r.operator !== "Circle K Deutschland GmbH" || r.key !== null || r.native !== null || r.decision !== "unresolved")) return false;
  const cabinets = [...byCabinet(site).values()];
  const keys = new Set<string>();
  for (const members of cabinets) {
    const cabinet = members[0]!.circleKCabinet, alt = cabinet?.alternate;
    if (!cabinet || !/^[1-9]\d*$/u.test(cabinet.id) || members.length > 2 ||
        members.some(p => p.circleKCabinet?.connector !== registerCCS ||
          p.circleKCabinet.alternate?.evseKey !== alt?.evseKey || p.circleKCabinet.alternate?.powerKW !== alt?.powerKW ||
          !Number.isSafeInteger(p.powerKW) || p.powerKW <= 0 ||
          (alt && (p.powerKW !== members[0]!.powerKW || !Number.isSafeInteger(alt.powerKW) ||
            alt.powerKW <= 0 || alt.powerKW > p.powerKW)))) return false;
    for (const key of [...members.map(p => p.evseKey), ...(alt ? [alt.evseKey] : [])]) {
      if (!/^DECKEE[A-Z0-9]+$/u.test(key) || keys.has(key)) return false;
      keys.add(key);
    }
  }
  const slots = [...Map.groupBy(rows, r => r.location).values()];
  return fitsDistinct(cabinets, slots, (members, group) => {
    const mixed = !!members[0]!.circleKCabinet?.alternate;
    if (group.length > 2 || (mixed && members.length !== group.length)) return false;
    const plugs = group.flatMap(r => r.connectors);
    if (plugs.length !== group.length + Number(mixed) ||
        plugs.filter(c => c.sourceValue === "DC CHAdeMO" && c.maximumPowerKW > 0 &&
          c.maximumPowerKW <= members[0]!.powerKW).length !== Number(mixed)) return false;
    return group.every(r => r.connectors.some(c => c.sourceValue === registerCCS && c.maximumPowerKW === r.power)) &&
      fitsDistinct(members, group, (p,r) => p.powerKW === r.power);
  });
}

function sharedState(primary: AvailabilityState, alternate: AvailabilityState, ccsOnly: boolean): AvailabilityState {
  if (primary === "occupied" || primary === "reserved") return primary;
  if (alternate === "occupied" || alternate === "reserved") return alternate;
  if (primary === "unknown" || alternate === "unknown") return "unknown";
  return ccsOnly || primary === alternate ? primary : "unknown";
}

function cabinetStates(primary: AvailabilityState[], alternate: AvailabilityState, ccsOnly: boolean) {
  const variants = primary.map((_,wired) => primary.map((state,i) =>
    i === wired ? sharedState(state,alternate,ccsOnly) : state));
  const free = Math.min(...variants.map(v => v.filter(s => s === "available").length));
  const blocked = variants.map(v => v.filter(s => s !== "available" && s !== "unknown")).sort((a,b) => a.length-b.length)[0]!;
  return primary.map((_,i) => i<free ? "available" : blocked[i-free] ?? "unknown");
}

interface Contribution {
  power: number;
  state: AvailabilityState;
  sourceReference?: NormalizedAvailabilityObservation["sourceReference"];
  observedAt?: string | undefined;
  alternatePowerKW?: number;
  ccsState?: AvailabilityState;
}

// Return the minimum provable counts across possible wirings, never a
// guessed mapping to an individual register point. Preserve source evidence
// separately from these anonymous contributions in the short-lived receipt.
export function partialOutlets(rows: readonly RegisterOutlet[], site: GermanSiteInventory,
  readings: ReadonlyMap<string,NormalizedAvailabilityObservation>) {
  const outlets: Contribution[] = [];
  for (const group of byCabinet(site).values()) {
    const alt = group[0]!.circleKCabinet?.alternate;
    if (!alt) {
      for (const point of group) {
        const reading = readings.get(point.evseKey);
        outlets.push({power:point.powerKW, state:reading?.state ?? "unknown", observedAt:reading?.observedAt,
          ...(reading?.sourceReference.tesla800V && { sourceReference:reading.sourceReference })});
      }
      continue;
    }
    const primary = group.map(p => readings.get(p.evseKey)), secondary = readings.get(alt.evseKey);
    const observedAt = [...primary,secondary].flatMap(o => o && o.state !== "unknown" ? [o.observedAt] : []).sort()[0];
    const states = primary.map(o => o?.state ?? "unknown");
    const both = cabinetStates(states,secondary?.state ?? "unknown",false);
    const ccs = cabinetStates(states,secondary?.state ?? "unknown",true);
    for (const [i,point] of group.entries()) {
      outlets.push({power:point.powerKW,state:both[i]!,observedAt,alternatePowerKW:alt.powerKW,ccsState:ccs[i]!});
    }
  }
  // Fill the registered denominator per rating without inventing identities.
  const reported = Map.groupBy(site.points, p => p.powerKW);
  for (const [power,group] of Map.groupBy(rows, r => r.power)) {
    for (let i=reported.get(power)?.length ?? 0; i<group.length; i++) outlets.push({power,state:"unknown"});
  }
  return outlets;
}
