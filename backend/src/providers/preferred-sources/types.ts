import type { GeographicCoordinate } from "../../domain/geodesy.js";

/** Only public station facts and request-local labels leave the worker. */
export interface PublicOutlet {
  readonly evseId: string;
  readonly powerKW: number;
  readonly state?: "available" | "unavailable" | "unknown";
  readonly statusChangedAt?: string;
}
export interface ResearchSite {
  readonly key: string;
  readonly brand: "jet" | "ewe" | "enbw" | "ionity" | "aral" | "shell" | "allego" | "lew" | "plenitude" | "other";
  readonly operator?: string;
  readonly serviceArea?: string;
  /** The register name, civic address and single API inventory were proved to be one site. */
  readonly verifiedNamedSite?: true;
  /** No station-wide counter can be assigned to this selection. */
  readonly pointUpdatesOnly?: true;
  readonly stationPin?: GeographicCoordinate;
  readonly reviewedStationURL?: string;
  readonly coLocatedAddresses?: readonly string[];
  readonly register?: readonly PublicOutlet[];
  readonly evidence?: readonly PublicOutlet[];
  readonly street: string;
  readonly houseNumber: string;
  readonly postalCode: string;
  readonly city: string;
  readonly powerKW: readonly number[];
  readonly options: readonly {
    /** A reviewed aggregate only. Neither implies a one-to-one ID mapping. */
    readonly reviewGroup?: "motorway" | "renumbered" | "reissued" | "capacity";
    readonly operator: string; readonly address: string; readonly city: string; readonly postalCode: string;
    readonly meters: number; readonly powerKW: readonly number[];
    readonly fetchedAt?: string;
    readonly outlets?: readonly PublicOutlet[];
    readonly free: number; readonly blocked: number; readonly unknown: number;
  }[];
  /** A public Shell station number used to construct and validate a page hint. */
  readonly stationNumber?: string;
}

export interface SiteProposal {
  readonly key: string;
  /** A request-local index into a fresh, independently collected API response. */
  readonly choice: number | null;
  /** A verified single EVSE can repair a partial response. Never invent an ID. */
  readonly updates?: readonly VerifiedOutlet[];
  /** A station count from an opened web page. */
  readonly web?: {
    readonly groups?: readonly PowerCount[];
    readonly url: string; readonly free: number; readonly total: number;
    readonly observedAt: string; readonly contentHash: string;
  };
}

export interface PowerCount {
  readonly powerKW: number;
  readonly total: number;
  readonly free: number;
}

export interface VerifiedOutlet extends PublicOutlet {
  readonly url: string;
  readonly state: "available" | "unavailable";
  readonly observedAt: string;
  readonly contentHash: string;
}
