import { createHash } from "node:crypto";

import { normalizeProviderEVSEKey } from "../../domain/evse-identity.js";
import type { NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { AvailabilityState } from "../../domain/normalized-charging.js";
import { ichTankeStromDescriptor } from "./descriptor.js";
import { ocpiStatusKey, readOcpiInstant, readOcpiStatusKey, type OcpiStatusKey } from "./ocpi-status-key.js";

export { ocpiStatusKey, readOcpiStatusKey, type OcpiStatusKey };

const endpoint = "https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/status";
const maximumChanges = 5_000;
const maximumDeltaBytes = 2 * 1024 * 1024;
const maximumSingleBytes = 16 * 1024;
const timeoutMilliseconds = 30_000;
const maximumClockSkewMilliseconds = 2_000;

export interface OcpiStatusOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
  readonly maximumBytes?: number;
  readonly signal?: AbortSignal;
}

export interface OcpiStatusRecord extends OcpiStatusKey {
  readonly state: AvailabilityState;
  /** CPO change time, not the BFE response time or the delta cursor. */
  readonly lastUpdated: string;
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly contentHash: string;
  readonly removed?: true;
}

export interface OcpiStatusChanges {
  readonly records: readonly OcpiStatusRecord[];
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sha256: string;
}

export class OcpiStatusOverflowError extends Error {
  constructor() {
    super("Incomplete BFE status delta; a new baseline is required.");
    this.name = "OcpiStatusOverflowError";
  }
}

/** BFE's WAF returns 403 without a JSON body or Retry-After. Never burst-retry. */
export class OcpiStatusRateLimitError extends Error {
  readonly retryAfterSeconds = 300;
  constructor() {
    super("BFE status request rate limited.");
    this.name = "OcpiStatusRateLimitError";
  }
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid BFE status object.");
  }
  return value as Record<string, unknown>;
}

function observationTime(observedAt: string, fetchedAt: string): string {
  const age = Date.parse(fetchedAt) - Date.parse(observedAt);
  if (age < -maximumClockSkewMilliseconds || age > ichTankeStromDescriptor.maximumLiveAgeSeconds * 1_000) {
    throw new Error("Stale or future BFE status response.");
  }
  // Small clock skew must never extend the lifetime past five minutes from receipt.
  return age < 0 ? fetchedAt : observedAt;
}

function state(status: unknown): AvailabilityState {
  switch (status) {
    case "AVAILABLE": return "available";
    case "CHARGING": return "occupied";
    case "RESERVED": return "reserved";
    case "BLOCKED": case "INOPERATIVE": case "OUTOFORDER": case "PLANNED": return "out_of_service";
    case "REMOVED": case "UNKNOWN": return "unknown";
    default: throw new Error("Invalid BFE status value.");
  }
}

/** Also accepts the explicit key and status fields extracted from a fresh Locations baseline. */
export function readOcpiStatusRecord(value: unknown, observedAt: string, fetchedAt: string): OcpiStatusRecord {
  const row = object(value);
  const key = readOcpiStatusKey(row);
  const observed = readOcpiInstant(observedAt);
  const fetched = readOcpiInstant(fetchedAt);
  const observation = observationTime(observed, fetched);
  const lastUpdated = readOcpiInstant(row.last_updated);
  if (lastUpdated > observed) throw new Error("BFE status change is in the future.");
  return {
    ...key, state: state(row.status), lastUpdated, observedAt: observation, fetchedAt: fetched,
    contentHash: createHash("sha256").update(JSON.stringify([key, row.status, row.last_updated])).digest("hex"),
    ...(row.status === "REMOVED" ? { removed: true } : {}),
  };
}

/** The caller resolves the complete OCPI tuple to one unambiguous static EVSE. */
export function normalizeOcpiStatus(
  record: OcpiStatusRecord, nativeIdentity: string,
): NormalizedAvailabilityObservation {
  const providerEVSEKey = normalizeProviderEVSEKey(nativeIdentity);
  if (!providerEVSEKey) throw new Error("Invalid BFE EVSE identity.");
  const { observedAt, fetchedAt, contentHash } = record;
  return {
    providerEVSEKey, nativeIdentity, state: record.state, observedAt,
    sourceReference: {
      providerId: ichTankeStromDescriptor.id,
      qualityTier: ichTankeStromDescriptor.qualityTier,
      sourceRecordId: nativeIdentity,
      sourceUrl: statusURL(record),
      providerUpdatedAt: record.lastUpdated,
      observedAt, fetchedAt, contentHash,
      ...(record.removed ? { removed: true } : {}),
    },
  };
}

function statusURL(key: OcpiStatusKey): string {
  const { country_code, party_id, location_id, evse_uid } = readOcpiStatusKey(key);
  return [endpoint, country_code, party_id, encodeURIComponent(location_id), "evses", encodeURIComponent(evse_uid)].join("/");
}

async function bodyBytes(response: Response, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  if (!response.body) throw new Error("Missing BFE status body.");
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error("BFE status body exceeds limit.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

async function request(url: string, single: boolean, options: OcpiStatusOptions) {
  const bound = single ? maximumSingleBytes : maximumDeltaBytes;
  const limit = Math.min(options.maximumBytes ?? bound, bound);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid BFE response bound.");
  const timeout = AbortSignal.timeout(timeoutMilliseconds);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const response = await (options.fetchImplementation ?? fetch)(url, {
    headers: { accept: "application/json" }, credentials: "omit", redirect: "error", signal,
  });
  const notFound = single && response.status === 404;
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.redirected || response.url !== url || (response.status !== 200 && !notFound) ||
      type !== "application/json" || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) throw new OcpiStatusRateLimitError();
    throw new Error("Unexpected BFE status response.");
  }
  const bytes = await bodyBytes(response, limit);
  signal.throwIfAborted();
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error("Invalid BFE status JSON.");
  }
  const { timestamp, status_code, data } = object(payload);
  const responseTime = readOcpiInstant(timestamp);
  const fetchedAt = (options.now?.() ?? new Date()).toISOString();
  const observedAt = observationTime(responseTime, fetchedAt);
  if (notFound ? status_code !== 2003 || data != null : status_code !== 1000) {
    throw new Error("Unexpected BFE status code.");
  }
  return { notFound, observedAt, responseTime, fetchedAt, data, headers: response.headers,
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function downloadOcpiStatus(
  key: OcpiStatusKey, options: OcpiStatusOptions = {},
): Promise<OcpiStatusRecord | undefined> {
  const requested = readOcpiStatusKey(key);
  const response = await request(statusURL(requested), true, options);
  if (response.notFound) return undefined;
  const row = object(response.data);
  // Normally the single-object payload has no identity. Any echoed field must match the request.
  for (const [field, expected] of Object.entries(requested)) {
    if (field in row && row[field] !== expected) throw new Error("Mismatched BFE status identity.");
  }
  return readOcpiStatusRecord({ ...row, ...requested }, response.responseTime, response.fetchedAt);
}

/**
 * BFE filters by server receipt time (inclusive), without exposing that field.
 * Overlap the previous successful synchronization. Never advance via last_updated.
 * Unlike Locations, the status endpoint rejects offset and omits pagination headers.
 */
export async function downloadOcpiStatusChanges(
  dateFrom: string, options: OcpiStatusOptions = {},
): Promise<OcpiStatusChanges> {
  const from = readOcpiInstant(dateFrom);
  if (Date.parse(from) > (options.now?.() ?? new Date()).getTime()) throw new Error("Future BFE status cursor.");
  const url = new URL(endpoint);
  url.searchParams.set("date_from", from);
  url.searchParams.set("limit", String(maximumChanges));
  const { observedAt, responseTime, fetchedAt, data, headers, sha256 } = await request(url.href, false, options);
  if (!Array.isArray(data) || observedAt < from) throw new Error("Invalid BFE status delta.");
  const total = headers.get("x-total-count");
  const limit = headers.get("x-limit");
  if (data.length >= maximumChanges || headers.has("link") ||
      (total !== null && total !== String(data.length)) ||
      (limit !== null && (!/^[1-9]\d*$/u.test(limit) || data.length >= Number(limit)))) {
    throw new OcpiStatusOverflowError();
  }
  const seen = new Set<string>();
  const records = data.map((value: unknown) => {
    const record = readOcpiStatusRecord(value, responseTime, fetchedAt);
    const key = ocpiStatusKey(record);
    if (seen.has(key)) throw new Error("Duplicate BFE status identity.");
    seen.add(key);
    return record;
  });
  return { records, observedAt, fetchedAt, sha256 };
}
