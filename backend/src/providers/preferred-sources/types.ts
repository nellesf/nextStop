/** Only public station facts and request-local labels leave the worker. */
export interface ResearchSite {
  readonly key: string;
  readonly brand: "jet" | "ewe" | "enbw" | "ionity" | "aral" | "shell" | "allego";
  readonly street: string;
  readonly houseNumber: string;
  readonly postalCode: string;
  readonly city: string;
  readonly powerKW: readonly number[];
  readonly options: readonly {
    readonly operator: string; readonly address: string; readonly city: string; readonly postalCode: string;
    readonly meters: number; readonly powerKW: readonly number[];
    readonly free: number; readonly blocked: number; readonly unknown: number;
  }[];
  /** A public Shell station number used to construct and validate a page hint. */
  readonly stationNumber?: string;
}

export interface SiteProposal {
  readonly key: string;
  /** A request-local index into a fresh, independently collected API response. */
  readonly choice: number | null;
  /** Only accepted for a specific operator page opened by the hosted web tool. */
  readonly web?: {
    readonly url: string; readonly free: number; readonly total: number;
    readonly observedAt: string; readonly contentHash: string;
  };
}
