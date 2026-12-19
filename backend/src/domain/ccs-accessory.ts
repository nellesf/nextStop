import type { NormalizedChargingConnector } from "./normalized-charging.js";

export const registerCCS = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

/** Return the exclusive lower bound above which CCS is the only qualifying
 * connector of a single physical EVSE. A separately reported cable must
 * still pass the publisher's shared-outlet proof. */
export function ccsAccessoryFloor(connectors: readonly NormalizedChargingConnector[], power: number): number | undefined {
  const seen = new Set<string>();
  let floor = 0;
  for (const { sourceValue, maximumPowerKW } of connectors) {
    if (!sourceValue || seen.has(sourceValue) || maximumPowerKW === undefined ||
        !Number.isSafeInteger(maximumPowerKW) || maximumPowerKW <= 0) return;
    seen.add(sourceValue);
    if (sourceValue === registerCCS) {
      if (maximumPowerKW !== power) return;
    } else {
      if (maximumPowerKW >= power) return;
      floor = Math.max(floor,maximumPowerKW);
    }
  }
  return seen.has(registerCCS) ? floor : undefined;
}
