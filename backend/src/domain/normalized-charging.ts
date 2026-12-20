import type { MotorwayAnchor, MotorwayServiceArea } from "./motorway-service-areas.js";
import type { QualityTier } from "./candidate-search.js";

export type AvailabilityState =
  | "available"
  | "occupied"
  | "out_of_service"
  | "reserved"
  | "unknown";

export type IdentityDecision = "exact" | "unresolved";

/** Evidence for the complete two-slot installation, shared by both register slots. */
export interface ERoundMeteredPair {
  readonly siteId: string;
  readonly registerEVSEKey: string;
  readonly sourceEVSEKeys: readonly string[];
  readonly inventoryHash: string;
  readonly meterKeyHashes: readonly string[];
  readonly sourceUrl: string;
  readonly observedAt: string;
}

export interface ConfirmedOperatorInventory {
  readonly providerId: string;
  readonly sourceRecordId: string;
  readonly nativeSiteId: string;
  readonly sourceUrl: string;
  readonly authorityUrl: string;
  readonly authorityReviewedAt?: string;
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly contentHash: string;
  readonly registerLocationIds: readonly string[];
  readonly supersededPointIds: readonly string[];
}

export interface SourceReference {
  /** Group evidence only. No individual EVSE identifier or occupancy is inferred. */
  readonly operatorSitePower?: Readonly<{
    providerId: string;
    sourceRecordId: string;
    sourceUrl: string;
    observedAt: string;
    fetchedAt: string;
    qualityTier: "operator";
    contentHash: string;
    siteCount: number;
    originalPowerKW: number;
    originalConnectors: readonly NormalizedChargingConnector[];
    maximumPowerKW: number;
  }>;
  /** The register remains the identity authority. Preserve the superseded rating and its evidence. */
  readonly operatorPower?: Readonly<{
    providerId: string;
    sourceRecordId: string;
    installationId?: string;
    sourceUrl: string;
    observedAt: string;
    fetchedAt: string;
    qualityTier: "operator";
    contentHash: string;
    evseKey: string;
    originalPowerKW: number;
    originalConnectors: readonly NormalizedChargingConnector[];
    maximumPowerKW: number;
  }>;
  /** Authority evidence for an individual German motorway rest area, independent of any opposite site. */
  readonly motorwayServiceArea?: true;
  /** Local negative lookup against a complete public OCPI identity directory. */
  readonly lookupFailure?: "unmapped" | "not_found";
  /** Opaque Swiss status address validated when the public EVSE was imported. */
  readonly swissStatusIdentity?: string;
  readonly eroundMeteredPair?: ERoundMeteredPair;
  /** Distinct, nationally unique operator cable IDs, in the order of the connectors on this register EVSE. */
  readonly plenitudeCableKeys?: readonly string[];
  readonly confirmedOperatorInventory?: ConfirmedOperatorInventory;
  /** A reviewed second cable sharing this physical position and its operator publication. */
  readonly confirmedAlternateCableKey?: string;
  readonly providerId: string;
  readonly sourceRecordId: string;
  readonly qualityTier: QualityTier;
  readonly sourceUrl?: string;
  /** Time the provider last changed the record, distinct from the current status observation. */
  readonly providerUpdatedAt?: string;
  readonly removed?: true;
  /** 800 V capability confirmed by this Tesla EVSE's DC output ratings, independent of availability. */
  readonly tesla800V?: true;
  /** OCPI row verified inside a published German Eco-Movement location. */
  readonly relayEVSEUid?: string;
  readonly verifiedSiteInventory?: string;
  readonly siteInventoryEvidence?: Readonly<{
    sourceUrl: string;
    sourceRecordId: string;
    observedAt: string;
    fetchedAt: string;
    contentHash: string;
  }>;
  readonly conflictingObservations?: readonly Readonly<{ state: AvailabilityState; contentHash: string }>[];
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly contentHash: string;
}

export interface NormalizedChargingConnector {
  readonly sourceValue: string;
  readonly maximumPowerKW?: number;
}

export interface NormalizedChargingPoint {
  readonly id: string;
  readonly nativeIdentity?: string;
  readonly providerEVSEKey?: string;
  readonly canonicalEVSEIdentity?: string;
  readonly identityDecision: IdentityDecision;
  readonly connectors: readonly NormalizedChargingConnector[];
  readonly maximumPowerKW: number;
  readonly availability: Readonly<{
    state: AvailabilityState;
    isLive: boolean;
    observedAt?: string;
  }>;
  readonly sourceReference: SourceReference;
}

export interface NormalizedChargingLocation {
  readonly motorwayAnchor?: MotorwayAnchor;
  /** Bare authority road number on a separately named motorway installation. */
  readonly motorwaySignRoad?: string;
  readonly motorwaySide?: MotorwayServiceArea;
  readonly id: string;
  readonly name: string;
  readonly operatorName: string;
  readonly coordinate: Readonly<{
    latitude: number;
    longitude: number;
  }>;
  readonly address: Readonly<{
    street?: string;
    houseNumber?: string;
    postalCode?: string;
    city?: string;
    state?: string;
  }>;
  readonly chargingPoints: readonly NormalizedChargingPoint[];
  readonly active: boolean;
  readonly sourceReference: SourceReference;
}

export interface NormalizedLocationObservation {
  readonly location: NormalizedChargingLocation;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

export interface QuarantinedProviderRecord {
  readonly rowNumber: number;
  readonly sourceRecordId?: string;
  readonly issueCodes: readonly string[];
}

export interface OperatorChargingPointCount {
  readonly operatorName: string;
  readonly chargingPointCount: number;
}

export interface ChargingParkProjection {
  readonly motorwaySides?: readonly MotorwayServiceArea[];
  readonly id: string;
  readonly name: string;
  readonly centroid: Readonly<{
    latitude: number;
    longitude: number;
  }>;
  readonly navigationCoordinate: Readonly<{
    latitude: number;
    longitude: number;
  }>;
  readonly memberLocationIds: readonly string[];
  readonly operators: readonly string[];
  readonly operatorChargingPointCounts: readonly OperatorChargingPointCount[];
  readonly chargingPointCount: number;
  readonly availability: Readonly<{
    knownAvailableCount: number;
    knownUnavailableCount: number;
    unknownCount: number;
    totalCount: number;
    complete: boolean;
    lastLiveObservationAt?: string;
  }>;
  readonly maximumPowerKW: number;
  readonly sourceReferences: readonly SourceReference[];
  readonly lastStaticObservationAt: string;
}

export interface ChargingCampusProjection extends ChargingParkProjection {
  readonly memberParkIds: readonly string[];
}

export interface EVSEIdentityConflict {
  readonly id: string;
  readonly type: "evse_coordinate_disagreement";
  readonly canonicalEVSEIdentity: string;
  readonly locationIds: readonly string[];
  readonly chargingPointIds: readonly string[];
  readonly maximumDistanceMeters: number;
  readonly resolution: "kept_distinct" | "audit_only";
}
