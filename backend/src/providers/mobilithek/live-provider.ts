import { gunzipSync } from "node:zlib";
import type { AvailabilityState } from "../../domain/normalized-charging.js";
import { readGermanDatex } from "./datex.js";
import { instant, list, LiveObservations, maximumAgeMs, providers, record, requireFresh,
  type GermanLiveFeed, type GermanLiveProviderId } from "./observations.js";
export type { GermanLiveFeed, GermanLiveProviderId } from "./observations.js";

const relayBase = "https://api.mobidata-bw.de/ocpdb/api/public";
const relayPageSize = 1_000;
const maximumPages = 12;
const MiB = 1_024 * 1_024;

interface FeedOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
}

/** A bounded attempt at the materialized operator feed, followed by its independent public DATEX delivery. */
export async function downloadGermanLiveFeed(provider: GermanLiveProviderId, options: FeedOptions = {}): Promise<GermanLiveFeed> {
  const fetcher = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  try {
    return await readRelay(provider, fetcher, now);
  } catch {
    const url = `https://mobilithek.info/mdp-api/mdp-conn-server/v1/publication/${providers[provider].publication}/file/noauth`;
    const payload = await readJSON(url, fetcher, AbortSignal.timeout(10_000), 24 * MiB);
    return readGermanDatex(provider, payload, now().toISOString());
  }
}

async function readRelay(provider: GermanLiveProviderId, fetcher: typeof fetch, now: () => Date): Promise<GermanLiveFeed> {
  const started = now();
  const signal = AbortSignal.timeout(15_000);
  const sources = record(await readJSON(`${relayBase}/v1/sources`, fetcher, signal, MiB));
  const source = list(sources.items).map(record).find(row => row.uid === providers[provider].relay);
  if (source?.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0 || source.attribution_license !== "cc-zero") {
    throw new Error("Operator relay is unavailable.");
  }
  const sourceTime = instant(source.realtime_data_updated_at);
  requireFresh(sourceTime, now().toISOString());
  const url = new URL(`${relayBase}/ocpi/3.0/evses`);
  url.searchParams.set("source_uid", providers[provider].relay);
  url.searchParams.set("last_updated_since", new Date(started.getTime() - maximumAgeMs).toISOString());
  url.searchParams.set("limit", String(relayPageSize));
  url.searchParams.set("sorted_by", "id");
  const rows = new LiveObservations(provider, "https://mobidata-bw.de/dataset/e-ladesaulen", now().toISOString());
  let offset = 0;
  for (let page = 0; page < maximumPages; page++) {
    url.searchParams.set("offset", String(offset));
    const data = record(await readJSON(url.href, fetcher, signal, 3 * MiB));
    const items = list(data.items);
    if (items.length > relayPageSize || typeof data.total_count !== "number" || !Number.isSafeInteger(data.total_count) ||
      data.total_count < offset + items.length) throw new Error("Invalid charging feed pagination.");
    const fetchedAt = now().toISOString();
    for (const item of items) {
      try {
        const evse = record(item);
        if (evse.presence !== "PRESENT") throw new Error("EVSE is absent.");
        const state = ocpiStatus(evse.status);
        rows.add(evse.evse_id, state ?? "unknown", evse.status_last_updated, {
          uid: evse.uid, evse_id: evse.evse_id, status: evse.status, status_last_updated: evse.status_last_updated,
        }, fetchedAt);
        if (state === undefined) rows.quarantineCount++;
      } catch { rows.quarantineCount++; }
    }
    offset += items.length;
    if (offset === data.total_count && data.next_offset == null) {
      requireFresh(sourceTime, now().toISOString());
      return rows.result("snapshot", sourceTime, fetchedAt);
    }
    if (items.length === 0 || data.next_offset !== offset) throw new Error("Incomplete charging feed page.");
  }
  throw new Error("Charging feed exceeds page limit.");
}

function ocpiStatus(value: unknown): AvailabilityState | undefined {
  switch (value) {
    case "AVAILABLE": return "available";
    case "CHARGING": return "occupied";
    case "RESERVED": return "reserved";
    case "BLOCKED": case "INOPERATIVE": case "OUTOFORDER": case "PLANNED": case "REMOVED": return "out_of_service";
    case "UNKNOWN": return "unknown";
    default: return undefined;
  }
}

async function readJSON(url: string, fetcher: typeof fetch, signal: AbortSignal, limit: number): Promise<unknown> {
  const response = await fetcher(url, { signal, redirect: "error", headers: { accept: "application/json, application/octet-stream" } });
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.status !== 200 || (response.url !== "" && response.url !== url) ||
      (type !== "application/json" && type !== "application/octet-stream") || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Charging feed HTTP response rejected.");
  }
  if (!response.body) throw new Error("Charging feed response is empty.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error("Charging feed exceeds its byte limit.");
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks, size);
  // Fetch decodes HTTP gzip. The same publications may also be delivered as gzip files.
  const json = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes;
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)) as unknown;
}
