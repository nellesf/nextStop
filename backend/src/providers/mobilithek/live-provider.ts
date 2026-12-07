import type { GermanLiveProviderId } from "../../domain/live-provider.js";
import { readJSON } from "./read-json.js";
import { directPublications, relayBase, relaySourceMetadata, providers } from "./sources.js";
import { verifyReportedSiteInventories } from "./reviewed-sites.js";
import { readGermanDatex } from "./datex.js";
import { digest, instant, list, LiveObservations, maximumAgeMs, ocpiStatus, record, requireFresh, type GermanLiveFeed, type NoFreshData } from "./observations.js";
export type { GermanLiveProviderId } from "../../domain/live-provider.js";
export type { GermanLiveFeed } from "./observations.js";

const relayPageSize = 1_000;
const maximumPages = 12;
const MiB = 1_024 * 1_024;

interface FeedOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
}

/** Read the licensed relay, falling back only where a public operator delivery has been verified. */
export async function downloadGermanLiveFeed(provider: GermanLiveProviderId, options: FeedOptions = {}): Promise<GermanLiveFeed | NoFreshData> {
  const fetcher = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  let feed: GermanLiveFeed | NoFreshData;
  try {
    feed = await readRelay(provider, fetcher, now);
  } catch (error) {
    if (provider !== "chargecloud" && provider !== "tesla_de") throw error;
    const url = `https://mobilithek.info/mdp-api/mdp-conn-server/v1/publication/${directPublications[provider].publication}/file/noauth`;
    const payload = await readJSON(url, fetcher, AbortSignal.timeout(10_000), 24 * MiB);
    feed = readGermanDatex(provider, payload, now().toISOString());
  }
  if (feed.kind === "no_fresh_data") return feed;
  const observations = await verifyReportedSiteInventories(provider, feed.observations, options);
  const verified = observations.filter(row => row.sourceReference.verifiedSiteInventory !== undefined);
  if (verified.length === 0) return feed;
  const sha256 = digest([feed.sha256, verified.map(row => [row.providerEVSEKey, row.sourceReference.verifiedSiteInventory,
    row.sourceReference.siteInventoryEvidence?.contentHash])]);
  return { ...feed, sha256, observations };
}

async function readRelay(provider: GermanLiveProviderId, fetcher: typeof fetch, now: () => Date): Promise<GermanLiveFeed | NoFreshData> {
  const started = now();
  const signal = AbortSignal.timeout(15_000);
  const source = relaySourceMetadata(await readJSON(`${relayBase}/v1/sources`, fetcher, signal, MiB), provider);
  if (source.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0) {
    throw new Error("Operator relay is unavailable.");
  }
  const sourceTime = instant(source.realtime_data_updated_at);
  const relayOnly = !Object.hasOwn(directPublications, provider);
  if (relayOnly && now().getTime() - Date.parse(sourceTime) > maximumAgeMs) return { kind: "no_fresh_data" };
  requireFresh(sourceTime, now().toISOString());
  const url = new URL(`${relayBase}/ocpi/3.0/evses`);
  url.searchParams.set("source_uid", providers[provider].relay);
  url.searchParams.set("last_updated_since", new Date(started.getTime() - maximumAgeMs).toISOString());
  url.searchParams.set("limit", String(relayPageSize));
  url.searchParams.set("sorted_by", "id");
  const rows = new LiveObservations(provider, "https://mobidata-bw.de/dataset/e-ladesaulen", now().toISOString());
  let offset = 0;
  let hasRecognizedState = false;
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
        const fresh = rows.add(evse.evse_id, state ?? "unknown", evse.status_last_updated, {
          uid: evse.uid, evse_id: evse.evse_id, status: evse.status, status_last_updated: evse.status_last_updated,
        }, fetchedAt);
        if (state === undefined) rows.quarantineCount++;
        else if (fresh) hasRecognizedState = true;
      } catch { rows.quarantineCount++; }
    }
    offset += items.length;
    if (offset === data.total_count && data.next_offset == null) {
      if (relayOnly && !hasRecognizedState && rows.quarantineCount) throw new Error("Charging feed contains only quarantined EVSE observations.");
      if (relayOnly && now().getTime() - Date.parse(sourceTime) > maximumAgeMs) return { kind: "no_fresh_data" };
      requireFresh(sourceTime, now().toISOString());
      return rows.result("snapshot", sourceTime, fetchedAt, relayOnly);
    }
    if (items.length === 0 || data.next_offset !== offset) throw new Error("Incomplete charging feed page.");
  }
  throw new Error("Charging feed exceeds page limit.");
}
