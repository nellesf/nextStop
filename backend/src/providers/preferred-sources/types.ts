/** Public equipment only. The key is local to one request and carries no
 * database, user, route, search or provider credentials. */
export interface ResearchSite {
  readonly key: string;
  readonly brand: "jet" | "ewe" | "enbw" | "ionity" | "aral" | "shell" | "allego";
  readonly street: string;
  readonly houseNumber: string;
  readonly postalCode: string;
  readonly city: string;
  readonly powerKW: readonly number[];
  /** Local cross-check only. Never include these in a model request. */
  readonly registerKeys?: readonly string[];
  /** Locally checked Shell location number, when supplied by the register. */
  readonly stationNumber?: string;
}

/** Untrusted discovery result. Never use these counts to filter a park. */
export interface SiteProposal {
  readonly key: string;
  readonly url: string;
  readonly free: number | null;
  readonly total: number | null;
}

export interface VerifiedSiteStatus {
  readonly total: number;
  readonly free: number;
  readonly url: string;
  readonly fetchedAt: string;
  readonly observedAt?: string;
  readonly contentHash: string;
}
