import type { AvailabilityState, SourceReference } from "./normalized-charging.js";

export const germanLiveProviderIds = ["chargecloud", "tesla_de", "ewe_go", "enbw", "ionity_ecomovement"] as const;
export const germanLiveSiteMatchRadiusMeters = 200;
export type GermanLiveProviderId = typeof germanLiveProviderIds[number];
export const liveProviderIds = ["ich_tanke_strom", ...germanLiveProviderIds] as const;
export type LiveProviderId = typeof liveProviderIds[number];

export interface GermanLiveCursor {
  readonly fullFetchedAt: string;
  readonly lastFetchedAt: string;
  readonly siteInventoryObservedAt?: string;
  readonly ecoMovementEVSEKeys?: ReadonlyMap<string, string>;
}

export interface GermanInventoryConnector {
  readonly sourceValue: string;
  readonly maximumPowerKW: number;
}

export interface GermanSingleConnectorPoint {
  readonly evseKey: string;
  readonly powerKW: number;
  readonly connector: string;
  readonly connectors?: never;
}

interface GermanPointConnectorInventory {
  readonly evseKey: string;
  readonly powerKW: number;
  readonly connectors: readonly GermanInventoryConnector[];
  readonly connector?: never;
}

export interface GermanSiteInventory {
  readonly providerId: GermanLiveProviderId;
  readonly locationId: string;
  readonly nativeSiteId: string;
  readonly operatorName: string;
  readonly postalCode: string;
  readonly city: string;
  readonly address: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly points: readonly (GermanSingleConnectorPoint | GermanPointConnectorInventory)[];
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  readonly contentHash: string;
}

export interface NormalizedAvailabilityObservation {
  readonly providerEVSEKey: string;
  readonly nativeIdentity: string;
  readonly state: AvailabilityState;
  readonly observedAt: string;
  readonly sourceReference: SourceReference;
}
