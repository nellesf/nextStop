import type { AvailabilityState, SourceReference } from "./normalized-charging.js";

export const liveProviderIds = ["ich_tanke_strom", "chargecloud", "tesla_de"] as const;
export type LiveProviderId = typeof liveProviderIds[number];

export interface NormalizedAvailabilityObservation {
  readonly providerEVSEKey: string;
  readonly nativeIdentity: string;
  readonly state: AvailabilityState;
  readonly observedAt: string;
  readonly sourceReference: SourceReference;
}
