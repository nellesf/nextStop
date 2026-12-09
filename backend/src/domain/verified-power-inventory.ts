import { normalizeOICPEVSEIdentity } from "./evse-identity.js";

export type IdentifiedOutlet = readonly [evseId: string, powerKW: number];
type Outlet = readonly [evseId: string | null | undefined, powerKW: number];

/** Reuse a threshold report only when two independent inventories identify the same physical outlets and ratings. */
export function verifiedPowerInventory(register: readonly Outlet[], source: readonly Outlet[]): IdentifiedOutlet[] | undefined {
  if (!register.length || register.length !== source.length) return undefined;
  const normalize = (outlets: readonly Outlet[]) => {
    const ratings = new Map<string, number>();
    for (const [id, power] of outlets) {
      if (!id || !/^[a-zA-Z0-9*]+$/u.test(id) || !Number.isSafeInteger(power) || power <= 0) return undefined;
      const key = normalizeOICPEVSEIdentity(id);
      if (!key || ratings.has(key)) return undefined;
      ratings.set(key, power);
    }
    return ratings;
  };
  const official = normalize(register);
  const published = normalize(source);
  if (!official || !published || ![...official].every(([id, power]) => published.get(id) === power)) return undefined;
  return [...official].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}
