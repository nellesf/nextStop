import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import type { NormalizedChargingPoint } from "../../domain/normalized-charging.js";

/** Unparsed slots and quarantined records can contradict an otherwise unique EVSE. */
export function blockUnresolvedKeys(raw: Readonly<Record<string, unknown>>, blocked: Set<string>,
  points: readonly NormalizedChargingPoint[] = []): void {
  for (let slot = 1; slot <= 6; slot++) {
    const rawId = raw["EVSE-ID" + slot];
    if (typeof rawId !== "string" || !rawId.trim()) continue;
    const point = points[slot - 1];
    if (point?.identityDecision === "exact" && point.nativeIdentity === rawId.trim() && !/[\s,;/|]/u.test(rawId.trim())) continue;
    for (const value of [rawId, ...rawId.split(/[\s,;/|]+/u)]) {
      const key = normalizeOICPEVSEIdentity(value);
      if (key) blocked.add(key);
    }
  }
}
