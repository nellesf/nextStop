import type { AvailabilityState, SourceReference } from "./normalized-charging.js";

export const germanLiveProviderIds = ["chargecloud", "tesla_de", "ewe_go", "enbw", "ionity_ecomovement"] as const;
export type GermanLiveProviderId = typeof germanLiveProviderIds[number];
export const liveProviderIds = ["ich_tanke_strom", ...germanLiveProviderIds] as const;
export type LiveProviderId = typeof liveProviderIds[number];

export interface NormalizedAvailabilityObservation {
  readonly providerEVSEKey: string;
  readonly nativeIdentity: string;
  readonly state: AvailabilityState;
  readonly observedAt: string;
  readonly sourceReference: SourceReference;
}
