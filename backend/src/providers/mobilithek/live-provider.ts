import type { GermanLiveProviderId } from "../../domain/live-provider.js";
import { readJSON } from "./read-json.js";
import { readRelayPages, relayDownloadTimeoutMs, withRelayBackoff } from "./relay-pages.js";
import { directPublications, relayBase, relaySourceMetadata, providers } from "./sources.js";
import { reviewedGermanSites, verifyReportedSiteInventories } from "./reviewed-sites.js";
import { GermanSiteCatalogue, maximumStaticImportAgeMs, readGermanSiteInventories } from "./site-inventories.js";
import { readGermanDatex } from "./datex.js";
import { digest, germanEVSEKey, list, LiveObservations, ocpiStatus, record, sourceInstant, type GermanLiveFeed } from "./observations.js";
export type { GermanLiveProviderId } from "../../domain/live-provider.js";
export type { GermanLiveFeed } from "./observations.js";

const MiB = 1_024 * 1_024;
const fullReconciliationIntervalMs = 24 * 60 * 60 * 1_000;
// The overlap protects changes during an import. A periodic full reconciliation also discovers deletions and backdated updates.
const cursorOverlapMs = 2 * 60 * 1_000;
// The national status download keeps its three-minute deadline. When due, the optional location
// catalogue can use the fourth minute of the same 300-second task, leaving time for publication.
const catalogueDeadlineMs = 240_000;

class IncompleteLocationSnapshot extends Error {}

async function evseInventoryAnchor(url: URL, fetcher: typeof fetch, signal: AbortSignal) {
  const request = new URL(url);
  request.pathname = request.pathname.replace(/locations$/u, "evses");
  request.searchParams.set("limit", "1");
  request.searchParams.set("sorted_by", "id");
  const page = record(await readJSON(request.href, fetcher, signal, MiB));
  const count = page.total_count, items = list(page.items);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 40_000 || items.length !== Math.min(count, 1)
    || (count > 1 ? page.next_offset !== 1 : page.next_offset != null)) throw new Error("Invalid EVSE inventory count.");
  const first = items.length ? record(items[0]).uid : null;
  if (count && (typeof first !== "string" || !first || first.length > 128)) throw new Error("Invalid EVSE inventory anchor.");
  return { count, first };
}

interface FeedOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
  readonly cursor?: { readonly fullFetchedAt: string; readonly lastFetchedAt: string; readonly siteInventoryObservedAt?: string };
}

export async function downloadGermanLiveFeed(provider: GermanLiveProviderId, options: FeedOptions = {}): Promise<GermanLiveFeed> {
  const fetcher = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  try {
    const relayFetcher = withRelayBackoff(fetcher);
    const deadline = AbortSignal.timeout(catalogueDeadlineMs);
    try {
      return await readRelay(provider, relayFetcher, now, options.cursor, deadline, true);
    } catch (error) {
      // A structurally incomplete location view cannot define withdrawals. Retry the ordinary
      // flat status feed with new accumulators and the remaining task budget.
      if (!(error instanceof IncompleteLocationSnapshot)) throw error;
      return await readRelay(provider, relayFetcher, now, options.cursor, deadline, false);
    }
  } catch (error) {
    if (provider !== "chargecloud" && provider !== "tesla_de") throw error;
    const url = `https://mobilithek.info/mdp-api/mdp-conn-server/v1/publication/${directPublications[provider].publication}/file/noauth`;
    const payload = await readJSON(url, fetcher, AbortSignal.timeout(10_000), 24 * MiB);
    const feed = readGermanDatex(provider, payload, now().toISOString());
    return { ...feed, sha256: digest([feed.sha256, "no-site-inventory"]), siteInventories: [] };
  }
}

async function readRelay(provider: GermanLiveProviderId, fetcher: typeof fetch, now: () => Date,
  cursor: FeedOptions["cursor"], catalogueSignal: AbortSignal, allowCombined: boolean): Promise<GermanLiveFeed> {
  const started = now();
  const signal = AbortSignal.any([catalogueSignal, AbortSignal.timeout(relayDownloadTimeoutMs)]);
  const catalogue = await readJSON(`${relayBase}/v1/sources`, fetcher, signal, MiB);
  const source = relaySourceMetadata(catalogue, provider);
  if (source.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0) throw new Error("Operator relay is unavailable.");
  if (source.static_status !== "ACTIVE" || source.static_error_count !== 0) throw new Error("Operator inventory is unavailable.");
  const staticTime = sourceInstant(source.static_data_updated_at, now().toISOString());
  const sourceTime = sourceInstant(source.realtime_data_updated_at, now().toISOString());
  const fullAt = Date.parse(cursor?.fullFetchedAt ?? ""), previous = Date.parse(cursor?.lastFetchedAt ?? "");
  const sameInventory = !cursor?.siteInventoryObservedAt || Date.parse(cursor.siteInventoryObservedAt) === Date.parse(staticTime);
  const incremental = provider !== "ionity_ecomovement" && sameInventory && Date.parse(staticTime) <= fullAt && fullAt <= previous && previous <= +started &&
    +started - fullAt < fullReconciliationIntervalMs;
  const ionity = provider === "ionity_ecomovement";
  const combined = allowCombined && provider === "chargecloud" && !incremental;
  const locations = ionity || combined;
  const url = new URL(`${relayBase}/ocpi/3.0/${locations ? "locations" : "evses"}`);
  url.searchParams.set("source_uid", providers[provider].relay);
  if (ionity) url.searchParams.set("operator_name", "IONITY");
  if (incremental) url.searchParams.set("last_updated_since", new Date(previous - cursorOverlapMs).toISOString());
  const rows = new LiveObservations(provider, "https://mobidata-bw.de/dataset/e-ladesaulen", started.toISOString());
  let receivedBytes = 0;
  const countBytes = (size: number) => {
    receivedBytes += size;
    if (receivedBytes > (combined ? 64 : 32) * MiB) throw new Error("Charging feed exceeds its total byte budget.");
  };
  let recognized = false;
  let unverifiable = false;
  const addPoint = (value: unknown) => {
    const point = record(value);
    const fetchedAt = now().toISOString();
    try {
      const removed = point.presence === "REMOVED" || point.status === "REMOVED";
      if (!(removed || point.presence === "PRESENT" || point.presence === "PLANNED")) throw new Error("Invalid EVSE presence.");
      const state = removed || point.presence === "PLANNED" ? "unknown" : ocpiStatus(point.status);
      const observedAt = removed ? point.last_updated ?? point.status_last_updated : point.status_last_updated;
      const accepted = rows.add(point.evse_id, state ?? "unknown", observedAt, { uid: point.uid, evse_id: point.evse_id,
        presence: point.presence, status: point.status, status_last_updated: point.status_last_updated, ...(removed ? { removedAt: observedAt } : {}) },
      fetchedAt, removed);
      if (state === undefined) rows.quarantineCount++;
      else if (accepted) recognized = true;
    } catch {
      rows.quarantineCount++;
      // A present, identifiable row with bad status data is unknown. Its real OCPI row timestamp can record this
      // uncertainty; never substitute a check time as a status change or mistake malformed data for a removal.
      const key = germanEVSEKey(point.evse_id);
      if (key && key.startsWith(providers[provider].prefix)) {
        try { rows.add(point.evse_id, "unknown", point.last_updated, { uid: point.uid, invalidStatus: true, last_updated: point.last_updated }, fetchedAt); }
        catch { unverifiable = true; }
      }
    }
  };
  let siteCatalogue = locations ? new GermanSiteCatalogue(provider, staticTime) : undefined;
  const nestedUIDs = new Set<string>();
  const addLocation = (raw: unknown) => {
    const location = record(raw);
    if (location.source !== providers[provider].relay || (ionity && record(location.operator).name !== "IONITY")) throw new Error("Unexpected operator location source.");
    if (typeof location.country !== "string" || typeof location.publish !== "boolean") throw new Error("Invalid operator location.");
    if (ionity && (location.country !== "DEU" || !location.publish)) return;
    for (const station of list(location.charging_pool)) for (const point of list(record(station).evses ?? [])) {
      if (combined) {
        const uid = record(point).uid;
        if (typeof uid !== "string" || !uid || uid.length > 128 || nestedUIDs.has(uid)) throw new Error("Ambiguous nested EVSE inventory.");
        nestedUIDs.add(uid);
      }
      addPoint(point);
    }
    try { siteCatalogue?.add(location, now().toISOString()); }
    catch { siteCatalogue = undefined; }
  };
  const pageSize = ionity ? 100 : 1_000;
  let total: number;
  if (combined) {
    try {
      // Both endpoints are scoped to exactly the same national source, with no geographic,
      // operator, publication or status filter. Count distinct relay UIDs before EVSE key deduplication.
      const before = await evseInventoryAnchor(url, fetcher, catalogueSignal);
      total = await readRelayPages(url, pageSize, fetcher, catalogueSignal, countBytes, addLocation, 8 * MiB);
      const after = await evseInventoryAnchor(url, fetcher, catalogueSignal);
      if (before.count !== after.count || before.first !== after.first || nestedUIDs.size !== after.count ||
        (typeof after.first === "string" && !nestedUIDs.has(after.first))) throw new Error("Incomplete nested EVSE inventory.");
    } catch (cause) {
      throw new IncompleteLocationSnapshot("Complete operator location snapshot unavailable.", { cause });
    }
  } else {
    total = await readRelayPages(url, pageSize, fetcher, signal, countBytes, locations ? addLocation : addPoint);
  }
  if (combined || (!incremental && total > pageSize)) {
    const after = relaySourceMetadata(await readJSON(`${relayBase}/v1/sources`, fetcher, combined ? catalogueSignal : signal, MiB), provider);
    if (after.realtime_status !== "ACTIVE" || after.realtime_error_count !== 0 ||
      sourceInstant(after.realtime_data_updated_at, now().toISOString()) < sourceTime) throw new Error("Operator relay changed health or regressed during reconciliation.");
    if (after.static_status !== "ACTIVE" || after.static_error_count !== 0 || sourceInstant(after.static_data_updated_at, now().toISOString()) !== staticTime) {
      throw new Error("Operator inventory changed during full reconciliation.");
    }
  }
  const withdrawals = new Set<string>();
  if (incremental) {
    // Recheck the complete reviewed site's EVSE list even when none of its statuses changed in this delta.
    for (const site of reviewedGermanSites.filter(site => site.providerId === provider)) {
      const siteUrl = new URL(url);
      siteUrl.searchParams.delete("last_updated_since");
      siteUrl.searchParams.set("location_id", site.locationId);
      try {
        const points: unknown[] = [];
        await readRelayPages(siteUrl, 100, fetcher, signal, countBytes, value => {
          if (points.length >= site.nativeEvseIds.length || !site.nativeEvseIds.some(id => id === record(value).evse_id)) {
            throw new Error("Reviewed site membership changed.");
          }
          points.push(value);
        });
        if (new Set(points.map(value => record(value).evse_id)).size !== site.nativeEvseIds.length) throw new Error("Incomplete reviewed site.");
        points.forEach(addPoint);
      }
      catch { withdrawals.add(site.id); }
    }
  }
  if (unverifiable) throw new Error("Charging feed contains an identifiable EVSE without a valid record timestamp.");
  if (!recognized && rows.quarantineCount > 0) throw new Error("Charging feed contains only quarantined EVSE observations.");
  const feed = rows.result(incremental ? "delta" : "snapshot", sourceTime, now().toISOString());
  const observations = await verifyReportedSiteInventories(provider, feed.observations, {
    fetchImplementation: fetcher, now, catalogue, withdrawals, recheckAll: incremental,
  });
  const evidence = observations.filter(row => row.sourceReference.verifiedSiteInventory).map(row => [row.providerEVSEKey,
    row.sourceReference.verifiedSiteInventory, row.sourceReference.siteInventoryEvidence?.contentHash]);
  const withdrawnSiteInventoryIds = [...withdrawals].sort();
  const siteInventories = incremental
    ? (+now() - Date.parse(staticTime) > maximumStaticImportAgeMs ? [] : undefined)
    : !allowCombined || (locations && !siteCatalogue) ? [] : await readGermanSiteInventories(provider, staticTime, fetcher, now, catalogueSignal, siteCatalogue);
  const inventoryEvidence = siteInventories?.map(site => [site.contentHash, site.observedAt]) ?? null;
  return { ...feed, fetchedAt: now().toISOString(), sha256: digest([feed.sha256, evidence, withdrawnSiteInventoryIds, inventoryEvidence]), observations,
    ...(siteInventories === undefined ? {} : { siteInventories }),
    relayCursorAt: started.toISOString(), withdrawnSiteInventoryIds };
}
