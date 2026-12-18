import { createHash } from "node:crypto";

import type { IchTankeStromFeed, IchTankeStromFeedOptions } from "./feed-client.js";
import { OcpiStatusRateLimitError } from "./ocpi-status.js";
import { readOcpiInstant } from "./ocpi-status-key.js";

export const locationsURL = "https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/locations";
const pageLimit = 1_000;
const maximumPages = 128;
export const maximumRecords = 100_000;
const byteLimit = 50 * 1024 * 1024;
const maximumClockSkew = 5 * 60_000;

type Options = Pick<IchTankeStromFeedOptions, "fetchImplementation" | "now" | "maximumBytes"> & {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
};

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function locations(payload: unknown): readonly unknown[] {
  if (!isRecord(payload) || (payload.status_code !== undefined && payload.status_code !== 1000)
      || !Array.isArray(payload.data) || !payload.data.length || payload.data.length > maximumRecords) {
    throw new Error("Invalid BFE OCPI locations list.");
  }
  return payload.data;
}

function count(response: Response, header: string, maximum: number): number {
  const value = response.headers.get(header);
  if (!value || !/^[1-9]\d*$/u.test(value) || Number(value) > maximum) {
    throw new Error(`Invalid BFE OCPI ${header}.`);
  }
  return Number(value);
}

async function body(response: Response, remaining: number, signal: AbortSignal): Promise<Buffer> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) throw new OcpiStatusRateLimitError();
    throw new Error(`BFE OCPI locations unavailable (HTTP ${response.status}).`);
  }
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    await response.body.cancel();
    throw new Error("Unexpected BFE OCPI locations content type.");
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    signal.throwIfAborted();
    remaining -= chunk.length;
    if (remaining < 0) throw new Error("BFE OCPI locations exceed the download limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decode(bytes: Buffer): Readonly<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error("Invalid BFE OCPI locations JSON.");
  }
  if (!isRecord(payload) || payload.status_code !== 1000) throw new Error("BFE OCPI locations request failed.");
  return payload;
}

function pageURL(offset: number, limit: number): string {
  return `${locationsURL}?offset=${offset}&limit=${limit}`;
}

// All pages share one deadline and decompressed byte budget. Never request a
// provider-supplied URL. The Link header only corroborates the expected offset.
export async function downloadOcpiLocations(options: Options = {}): Promise<IchTankeStromFeed> {
  const now = options.now ?? (() => new Date());
  const timeout = AbortSignal.timeout(options.timeoutMilliseconds ?? 120_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let remaining = Math.min(options.maximumBytes ?? byteLimit, byteLimit);
  if (!Number.isSafeInteger(remaining) || remaining < 1) throw new Error("Invalid BFE OCPI download limit.");
  const data: unknown[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let earliest = Infinity;
  let limit = pageLimit;
  for (let page = 0; page < maximumPages; page++) {
    signal.throwIfAborted();
    const url = pageURL(data.length, limit);
    const response = await (options.fetchImplementation ?? fetch)(url, {
      headers: { accept: "application/json", "user-agent": "nextStop-backend/0.1 (+https://github.com/)" },
      redirect: "error", credentials: "omit", signal,
    });
    if (response.redirected || (response.url && response.url !== url)) {
      await response.body?.cancel();
      throw new Error("Unexpected BFE OCPI locations redirect.");
    }
    const bytes = await body(response, remaining, signal);
    remaining -= bytes.length;
    const payload = decode(bytes);
    const timestamp = readOcpiInstant(payload.timestamp);
    if (Date.parse(timestamp) > now().getTime() + maximumClockSkew) {
      throw new Error("Invalid BFE OCPI locations timestamp.");
    }
    earliest = Math.min(earliest, Date.parse(timestamp));
    const entries = locations(payload);
    const reported = count(response, "x-total-count", maximumRecords);
    total ??= reported;
    limit = count(response, "x-limit", limit);
    if (reported !== total || entries.length > limit || data.length + entries.length > total) {
      throw new Error("Inconsistent BFE OCPI locations pagination.");
    }
    for (const entry of entries) {
      if (!isRecord(entry)) throw new Error("Invalid BFE OCPI location object.");
      const key = JSON.stringify([entry.country_code, entry.party_id, entry.id]);
      if (seen.has(key)) throw new Error("Repeated BFE OCPI location during pagination.");
      seen.add(key);
      data.push(entry);
    }
    const link = response.headers.get("link");
    if (data.length < total) {
      if (link !== `<${pageURL(data.length, limit)}>; rel="next"`) {
        throw new Error("Missing or unexpected BFE OCPI locations next page.");
      }
      continue;
    }
    if (link !== null) throw new Error("Unexpected trailing BFE OCPI locations page.");
    const observedAt = new Date(earliest).toISOString();
    // A changed status is not a new static inventory. Removal or commissioning is.
    const staticJSON = JSON.stringify(data, (key, value: unknown) => {
      if (key === "last_updated" || key === "timestamp") return undefined;
      if (key === "status" && value !== "REMOVED" && value !== "PLANNED") return undefined;
      return value;
    });
    const sha256 = createHash("sha256").update(staticJSON).digest("hex");
    signal.throwIfAborted();
    return {
      kind: "static", payload: { data }, sha256, observedAt,
      fetchedAt: now().toISOString(), lastModified: observedAt,
    };
  }
  throw new Error("Too many BFE OCPI locations pages.");
}
