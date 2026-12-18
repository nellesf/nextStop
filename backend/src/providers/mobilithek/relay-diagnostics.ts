const reasons = [
  "timeout", "aborted", "network", "rate_limited", "http", "invalid_response", "invalid_json",
  "page_bytes", "total_bytes", "page_limit", "pagination", "inventory_drift", "invalid_row", "duplicate_row",
  "catalogue_expired", "catalogue_changed", "source_unhealthy", "invalid_source", "unexpected",
] as const;
export type RelayFailureReason = typeof reasons[number];
export interface RelayFailure {
  readonly reason: RelayFailureReason;
  readonly httpStatus?: number;
}

export class RelayError extends Error {
  constructor(readonly reason: RelayFailureReason, message: string, readonly httpStatus?: number) { super(message); }
}

/** Project errors into a closed vocabulary. Messages, causes and remote fields never leave the worker. */
export function relayFailure(error: unknown): RelayFailure {
  if (error instanceof RelayError && reasons.includes(error.reason)) {
    const status = error.httpStatus;
    return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
      ? { reason: error.reason, httpStatus: status } : { reason: error.reason };
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || (error.cause instanceof Error && error.cause.name === "TimeoutError")) {
      return { reason: "timeout" };
    }
    if (error.name === "AbortError") return { reason: "aborted" };
  }
  return { reason: "unexpected" };
}

export interface GermanSiteInventoryProgress {
  page: number;
  offset: number;
  rows: number;
  total?: number;
  bytes: number;
  retries: number;
  /** Sum of scheduled backoff delays, including a wait interrupted by a deadline. */
  retryWaitMs: number;
}

export type GermanSiteInventoryDiagnostic = Readonly<GermanSiteInventoryProgress> & {
  readonly stage: "freshness" | "locations" | "source" | "reconciliation";
  readonly inventoryCount: number;
} & ({ readonly outcome: "success"; readonly reason: "ok" } | ({ readonly outcome: "failure" } & RelayFailure));
export type GermanSiteInventoryReporter = (diagnostic: GermanSiteInventoryDiagnostic) => void;
