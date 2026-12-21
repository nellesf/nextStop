import type { AvailabilityState, SourceReference } from "./normalized-charging.js";

export const germanLiveProviderIds = ["chargecloud", "tesla_de", "ewe_go", "enbw", "ionity_ecomovement"] as const;
const maximumRealtimeFeedAgeMs = 5 * 60_000;

/** Compare the publisher's whole-feed update with the lookup time.
 * A station's last change can legitimately predate a fresh publication. */
export function freshRealtimeFeed(publishedAt: string, checkedAt: string): boolean {
  const age = Date.parse(checkedAt) - Date.parse(publishedAt);
  return age >= 0 && age <= maximumRealtimeFeedAgeMs;
}

export const germanLiveSiteMatchRadiusMeters = 200;
export const germanGeographicMatchRadiusMeters = 50;
/** A different valid German postcode requires an isolated, nearly coincident site. */
export const germanCrossPostcodeMatchRadiusMeters = 10;
/** Unconfirmed attempts are retried only on subsequent demand, never on a timer. */
export const unconfirmedCatalogueRetrySeconds = 300;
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
  /** A cable row from the named German Plenitude owner and operator in its own relay namespace. */
  readonly plenitudeCable?: true;
  /** Public cabinet ID and independent source hardware ID shared by its two CCS outlets. */
  readonly shellCabinet?: { readonly registerKey: string; readonly hardwareId: string };
  readonly evseKey: string;
  readonly powerKW: number;
  readonly connector: string;
  readonly connectors?: never;
  /** A verified single-standard Spirii cabinet can retain the ordinary CCS connector for existing readers. */
  readonly circleKCabinet?: { readonly id: string; readonly connector: string; readonly alternate?: never };
}

interface GermanPointConnectorInventory {
  readonly evseKey: string;
  readonly powerKW: number;
  readonly connectors: readonly GermanInventoryConnector[];
  readonly connector?: never;
  readonly circleKCabinet?: never;
}

export interface GermanCircleKCabinetPoint {
  readonly evseKey: string;
  readonly powerKW: number;
  /** One CCS outlet. A cabinet's alternate cable can serve exactly one of its CCS outlets. */
  readonly circleKCabinet: { readonly id: string; readonly connector: string;
    readonly alternate?: { readonly evseKey: string; readonly powerKW: number } };
  // Older readers must not interpret a cable on its own as the complete physical point.
  readonly connector?: never;
  readonly connectors?: never;
}

export interface GermanSiteInventory {
  readonly providerId: GermanLiveProviderId;
  readonly locationId: string;
  readonly nativeSiteId: string;
  readonly operatorName: string;
  readonly postalCode: string;
  /** A repaired leading zero is usable only with independent address or ID proof. */
  readonly repairedPostcode?: true;
  readonly city: string;
  readonly address: string;
  readonly latitude: number;
  readonly longitude: number;
  /** A complete published source catalogue contained no potentially competing site within 200 m. */
  readonly geographicUnique?: boolean;
  readonly points: readonly (GermanSingleConnectorPoint | GermanPointConnectorInventory | GermanCircleKCabinetPoint)[];
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  readonly contentHash: string;
}

/** Exclusion evidence from a raw location whose possible parties or geography are absent from accepted inventories. */
export interface GermanGeographicClaim {
  readonly issuerEvidence?: { readonly code: string; readonly legalName: string; readonly evseKeys: readonly string[];
    readonly sourceHash: string; readonly directoryHash: string };
  /** A lookup address for independently identified EVSEs. Cannot certify site capacity or a shared outlet. */
  readonly exactIdentity?: { readonly exactEVSEKeys: readonly string[]; readonly exactObservedAt: string; readonly exactSourceHash: string };
  readonly locationId: string;
  readonly operatorNames: readonly string[];
  readonly latitude: number | null;
  readonly longitude: number | null;
}

export interface NormalizedAvailabilityObservation {
  readonly providerEVSEKey: string;
  readonly nativeIdentity: string;
  readonly state: AvailabilityState;
  readonly observedAt: string;
  readonly sourceReference: SourceReference;
}
