import { setTimeout as sleep } from "node:timers/promises";
import { unconfirmedCatalogueRetrySeconds, type GermanLiveCursor, type GermanLiveProviderId } from "../../domain/live-provider.js";
import { readJSON, type DownloadByteBudget } from "./read-json.js";
import { TransferSlot } from "./transfer-slot.js";
import { InventoryDrift, observeRelayRetries, readRelayPages, relayDownloadTimeoutMs, withRelayBackoff } from "./relay-pages.js";
import { RelayError, relayFailure, type GermanSiteInventoryReporter } from "./relay-diagnostics.js";
import { directPublications, relayBase, relaySourceMetadata, providers } from "./sources.js";
import { reviewedGermanSites, reviewedSiteReadings, verifyReportedSiteInventories } from "./reviewed-sites.js";
import { GermanSiteCatalogue, maximumStaticImportAgeMs, readGermanSiteInventories } from "./site-inventories.js";
import { readGermanDatex } from "./datex.js";
import { digest, relayEVSEKey, list, LiveObservations, ocpiStatus, record, sourceInstant, type GermanLiveFeed } from "./observations.js";
export type { GermanLiveProviderId } from "../../domain/live-provider.js";
export type { GermanLiveFeed } from "./observations.js";

const MiB = 1_024 * 1_024;
const fullReconciliationIntervalMs = 24 * 60 * 60 * 1_000;
// The overlap protects changes during an import. A periodic full reconciliation also discovers deletions and backdated updates.
const cursorOverlapMs = 2 * 60 * 1_000;
// The national status download keeps its three-minute deadline. When due, the optional location
// catalogue can use the fourth minute of the same 300-second task, leaving time for publication.
const catalogueDeadlineMs = 240_000;
// The nationwide Eco-Movement baseline spans about 18 bulk pages. Its dedicated
// task allows 540 s, reserving 90 s for publication before the lease expires.
const ecoMovementCatalogueDeadlineMs = 450_000;
const ecoMovementRestartDelayMs = 10_000;
const locationsPath = new URL(relayBase + "/ocpi/3.0/locations").pathname;

class IncompleteLocationSnapshot extends Error {}

async function evseInventoryAnchor(url: URL, fetcher: typeof fetch, signal: AbortSignal) {
  const request = new URL(url);
  request.pathname = request.pathname.replace(/locations$/u, "evses");
  request.searchParams.set("limit", "1");
  request.searchParams.set("sorted_by", "id");
  const page = record(await readJSON(request.href, fetcher, signal, MiB));
  const count = page.total_count, items = list(page.items);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 40_000 || items.length !== Math.min(count, 1)
    || (count > 1 ? page.next_offset !== 1 : page.next_offset != null)) throw new RelayError("pagination", "Invalid EVSE inventory count.");
  const first = items.length ? record(items[0]).uid : null;
  if (count && (typeof first !== "string" || !first || first.length > 128)) throw new RelayError("invalid_row", "Invalid EVSE inventory anchor.");
  return { count, first };
}

interface FeedOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly slots?: { readonly relay: TransferSlot; readonly publication: TransferSlot };
  readonly now?: () => Date;
  readonly cursor?: GermanLiveCursor;
  readonly unconfirmedCatalogAt?: string;
  readonly reportInventory?: GermanSiteInventoryReporter;
  readonly waitForInventoryChange?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Inject one instance per worker, shared across every provider and every task. */
export function sharedGermanDownloader(): typeof downloadGermanLiveFeed {
  const slots = { relay: new TransferSlot(), publication: new TransferSlot() };
  return (provider, options) => downloadGermanLiveFeed(provider, { ...options, slots });
}

export async function downloadGermanLiveFeed(provider: GermanLiveProviderId, options: FeedOptions = {}): Promise<GermanLiveFeed> {
  const fetcher = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  const baseline = options.cursor;
  const revision = Date.parse(baseline?.siteInventoryObservedAt ?? "");
  let canKeepCatalogue = Number.isFinite(revision) && revision <= +now();
  // A transport failure supplies no new static evidence. An explicitly changed,
  // unhealthy or unlicensed source does invalidate the previous catalogue.
  const inspectSource = (payload: unknown) => {
    try {
      const source = relaySourceMetadata(payload, provider);
      if (source.static_status !== "ACTIVE" || source.static_error_count !== 0 ||
        Date.parse(sourceInstant(source.static_data_updated_at, now().toISOString())) !== revision) canKeepCatalogue = false;
      return source;
    } catch (error) {
      canKeepCatalogue = false;
      throw error;
    }
  };
  try {
    // The bulk relay can still return 429 after two attempts on the same national page.
    const relayFetcher = withRelayBackoff(fetcher, undefined, provider === "ionity_ecomovement" ? 3 : 2, options.slots?.relay);
    const ecoMovement = provider === "ionity_ecomovement";
    const deadline = AbortSignal.timeout(ecoMovement ? ecoMovementCatalogueDeadlineMs : catalogueDeadlineMs);
    const budget = ecoMovement ? { remainingBytes: 64 * MiB } : undefined;
    try {
      return await readRelay(provider, relayFetcher, now, options.cursor, deadline, true, inspectSource, budget, options);
    } catch (error) {
      if (ecoMovement && error instanceof InventoryDrift && error.collection === locationsPath) {
        // Only a full Eco-Movement reconciliation paginates locations. No rows from
        // the discarded generation enter the new snapshot, including its cursor.
        const wait = options.waitForInventoryChange ?? ((ms, signal) => sleep(ms, undefined, { signal }));
        await wait(ecoMovementRestartDelayMs, deadline);
        deadline.throwIfAborted();
        return await readRelay(provider, relayFetcher, now, undefined, deadline, true, inspectSource, budget, options);
      }
      // A structurally incomplete location view cannot define withdrawals. Retry the ordinary
      // flat status feed with new accumulators and the remaining task budget.
      if (!(error instanceof IncompleteLocationSnapshot)) throw error;
      canKeepCatalogue = false;
      return await readRelay(provider, relayFetcher, now, options.cursor, deadline, false, inspectSource, budget, options);
    }
  } catch (error) {
    if (provider !== "chargecloud" && provider !== "tesla_de") throw error;
    const url = `https://mobilithek.info/mdp-api/mdp-conn-server/v1/publication/${directPublications[provider].publication}/file/noauth`;
    const direct = options.slots ? withRelayBackoff(fetcher, undefined, 0, options.slots.publication) : fetcher;
    const payload = await readJSON(url, direct, AbortSignal.timeout(10_000), 24 * MiB);
    const feed = readGermanDatex(provider, payload, now().toISOString());
    // DATEX describes status. It has no list of civic addresses, equipment or
    // competing sites. Keep the original OCPI receipt and cursor on transport
    // outages; repeated direct polls must never extend the static evidence.
    const retained = baseline && canKeepCatalogue && +now() - revision <= maximumStaticImportAgeMs
      ? baseline.fullFetchedAt : undefined;
    return { ...feed, sha256: digest([feed.sha256, retained ?? "no-site-inventory"]),
      ...(retained ? { retainedRelayFullAt: retained } : { siteInventories: [] }) };
  }
}

async function readRelay(provider: GermanLiveProviderId, fetcher: typeof fetch, now: () => Date,
  cursor: FeedOptions["cursor"], catalogueSignal: AbortSignal, allowCombined: boolean,
  inspectSource: (payload: unknown) => Record<string, unknown>, budget?: DownloadByteBudget,
  options: Pick<FeedOptions, "reportInventory" | "unconfirmedCatalogAt"> = {}): Promise<GermanLiveFeed> {
  const started = now();
  const signal = AbortSignal.any([catalogueSignal, AbortSignal.timeout(relayDownloadTimeoutMs)]);
  const catalogue = await readJSON(`${relayBase}/v1/sources`, fetcher, signal, MiB, undefined, budget);
  const source = inspectSource(catalogue);
  if (source.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0) throw new RelayError("source_unhealthy", "Operator relay is unavailable.");
  if (source.static_status !== "ACTIVE" || source.static_error_count !== 0) throw new RelayError("source_unhealthy", "Operator inventory is unavailable.");
  const staticTime = sourceInstant(source.static_data_updated_at, now().toISOString());
  const sourceTime = sourceInstant(source.realtime_data_updated_at, now().toISOString());
  const fullAt = Date.parse(cursor?.fullFetchedAt ?? ""), previous = Date.parse(cursor?.lastFetchedAt ?? "");
  const sameInventory = !cursor?.siteInventoryObservedAt || Date.parse(cursor.siteInventoryObservedAt) === Date.parse(staticTime);
  const ecoMovement = provider === "ionity_ecomovement";
  const hasScope = !ecoMovement || (cursor?.ecoMovementEVSEKeys?.size ?? 0) > 0;
  // A fresh status cursor alone cannot confirm the location directory. In
  // particular a status-only delta cannot recover quiet, anonymous EVSEs.
  const recovering = !!options.unconfirmedCatalogAt &&
    +started - Date.parse(options.unconfirmedCatalogAt) >= unconfirmedCatalogueRetrySeconds * 1_000 &&
    +started - Date.parse(staticTime) <= maximumStaticImportAgeMs;
  const incremental = !recovering && hasScope && sameInventory && Date.parse(staticTime) <= fullAt && fullAt <= previous && previous <= +started &&
    +started - fullAt < fullReconciliationIntervalMs;
  const ecoMovementSnapshot = ecoMovement && !incremental;
  // Reuse the completeness-checked reader to avoid downloading both
  // nationwide feeds when recovering EnBW's directory.
  const combined = allowCombined && !incremental && (provider === "chargecloud" || (recovering && provider === "enbw"));
  const locations = ecoMovementSnapshot || combined;
  const url = new URL(`${relayBase}/ocpi/3.0/${locations ? "locations" : "evses"}`);
  url.searchParams.set("source_uid", providers[provider].relay);
  if (ecoMovementSnapshot) url.searchParams.set("country", "DEU");
  if (incremental) url.searchParams.set("last_updated_since", new Date(previous - cursorOverlapMs).toISOString());
  const rows = new LiveObservations(provider, "https://mobidata-bw.de/dataset/e-ladesaulen", started.toISOString());
  const progress = { page: 0, offset: 0, rows: 0, retries: 0, retryWaitMs: 0, bytes: 0 };
  const counted = observeRelayRetries(fetcher, ms => { progress.retries++; progress.retryWaitMs += ms; });
  const countBytes = (size: number) => {
    progress.bytes += size;
    if (progress.bytes > (locations ? 64 : 32) * MiB) throw new RelayError("total_bytes", "Charging feed exceeds its total byte budget.");
  };
  let recognized = false;
  let unverifiable = false;
  const updatedOutletReviews = new Set<string>();
  const reviewedSites = reviewedGermanSites.filter(site => site.providerId === provider);
  const outletReviewsByKey = new Map(reviewedSites.filter(site => site.sharedOutlet)
    .flatMap(site => site.sourceKeys.map(key => [key, site.id] as const)));
  const addPoint = (value: unknown) => {
    const point = record(value);
    const relayUid = ecoMovement && typeof point.uid === "string" ? point.uid : undefined;
    if (ecoMovement && incremental) {
      // The flat change feed carries no location country. Scope it to the last
      // complete German baseline, including the relay UID to prevent name collisions.
      const key = relayUid && cursor?.ecoMovementEVSEKeys?.get(relayUid);
      if (!key) return;
      if (key !== relayEVSEKey(provider, point.evse_id)) throw new Error("Scoped relay EVSE identity changed.");
      const review = outletReviewsByKey.get(key);
      if (review) updatedOutletReviews.add(review);
    }
    const fetchedAt = now().toISOString();
    try {
      const removed = point.presence === "REMOVED" || point.status === "REMOVED";
      if (!(removed || point.presence === "PRESENT" || point.presence === "PLANNED")) throw new Error("Invalid EVSE presence.");
      const state = removed || point.presence === "PLANNED" ? "unknown" : ocpiStatus(point.status);
      const observedAt = removed ? point.last_updated ?? point.status_last_updated : point.status_last_updated;
      rows.add(point.evse_id, state ?? "unknown", observedAt, { uid: point.uid, evse_id: point.evse_id,
        presence: point.presence, status: point.status, status_last_updated: point.status_last_updated, ...(removed ? { removedAt: observedAt } : {}) },
      fetchedAt, removed, relayUid);
      if (state === undefined) rows.quarantineCount++;
      else recognized = true;
    } catch {
      rows.quarantineCount++;
      // A present, identifiable row with bad status data is unknown. Its real OCPI row timestamp can record this
      // uncertainty; never substitute a check time as a status change or mistake malformed data for a removal.
      if (relayEVSEKey(provider, point.evse_id)) {
        try { rows.add(point.evse_id, "unknown", point.last_updated, { uid: point.uid, invalidStatus: true, last_updated: point.last_updated }, fetchedAt, false, relayUid); }
        catch { unverifiable = true; }
      }
    }
  };
  let siteCatalogue = locations ? new GermanSiteCatalogue(provider, staticTime) : undefined;
  const nestedUIDs = new Set<string>();
  const reviewedLocations = new Map<string, unknown>();
  const addLocation = (raw: unknown) => {
    const location = record(raw);
    if (location.source !== providers[provider].relay) throw new RelayError("invalid_source", "Unexpected operator location source.");
    if (typeof location.country !== "string" || typeof location.publish !== "boolean") throw new RelayError("invalid_row", "Invalid operator location.");
    if (ecoMovementSnapshot && (location.country !== "DEU" || !location.publish)) return;
    if (ecoMovementSnapshot && typeof location.id === "string" && reviewedSites.some(site => site.locationId === location.id)) {
      reviewedLocations.set(location.id, location);
    }
    for (const station of list(location.charging_pool)) {
      const points = list(record(station).evses);
      if (points.length === 0) throw new RelayError("invalid_row", "Incomplete nested EVSE inventory.");
      for (const point of points) {
        const uid = record(point).uid;
        if (typeof uid !== "string" || !uid || uid.length > 128) throw new RelayError("invalid_row", "Invalid nested EVSE identifier.");
        if (nestedUIDs.has(uid)) throw new RelayError("duplicate_row", "Ambiguous nested EVSE inventory.");
        nestedUIDs.add(uid);
        addPoint(point);
      }
    }
    try { siteCatalogue?.add(location, now().toISOString()); }
    catch {
      options.reportInventory?.({ ...progress, outcome: "failure", stage: "locations", reason: "invalid_row", inventoryCount: 0 });
      siteCatalogue = undefined;
    }
  };
  const pageSize = 1_000;
  let total: number;
  if (combined) {
    try {
      // Both endpoints are scoped to exactly the same national source, with no geographic,
      // operator, publication or status filter. Count distinct relay UIDs before EVSE key deduplication.
      const before = await evseInventoryAnchor(url, counted, catalogueSignal);
      total = await readRelayPages(url, pageSize, counted, catalogueSignal, countBytes, addLocation, 8 * MiB, undefined, progress);
      const after = await evseInventoryAnchor(url, counted, catalogueSignal);
      if (before.count !== after.count || before.first !== after.first || nestedUIDs.size !== after.count ||
        (typeof after.first === "string" && !nestedUIDs.has(after.first))) throw new RelayError("inventory_drift", "Incomplete nested EVSE inventory.");
    } catch (cause) {
      options.reportInventory?.({ ...progress, outcome: "failure", stage: "locations", inventoryCount: 0, ...relayFailure(cause) });
      if (recovering && ["rate_limited", "timeout", "aborted"].includes(relayFailure(cause).reason)) throw cause;
      throw new IncompleteLocationSnapshot("Complete operator location snapshot unavailable.", { cause });
    }
  } else {
    try {
      total = await readRelayPages(url, pageSize, counted, ecoMovementSnapshot ? catalogueSignal : signal, countBytes, locations ? addLocation : addPoint,
        ecoMovementSnapshot ? 8 * MiB : undefined, budget, progress);
    } catch (error) {
      if (locations) options.reportInventory?.({ ...progress, outcome: "failure", stage: "locations", inventoryCount: 0, ...relayFailure(error) });
      throw error;
    }
  }
  const withdrawals = new Set<string>();
  if (incremental) {
    // Recheck the complete reviewed site's EVSE list even when none of its statuses changed in this delta.
    for (const site of reviewedSites) {
      if (ecoMovement) {
        // A static revision already forces a full location scan. An unchanged shared
        // outlet needs no additional location request during an unrelated status delta.
        if (site.sharedOutlet && !updatedOutletReviews.has(site.id)) {
          if (+started - Date.parse(staticTime) > maximumStaticImportAgeMs) withdrawals.add(site.id);
          continue;
        }
        try {
          const location = await readJSON(`${relayBase}/ocpi/3.0/locations/${site.locationId}`, fetcher, signal, 256 * 1024, countBytes);
          const readings = reviewedSiteReadings(site, location);
          for (const { point } of readings.values()) addPoint(point);
          reviewedLocations.set(site.locationId, location);
        } catch { withdrawals.add(site.id); }
        continue;
      }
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
  if (ecoMovement || combined || (!incremental && total > pageSize)) {
    const after = inspectSource(await readJSON(`${relayBase}/v1/sources`, fetcher, locations ? catalogueSignal : signal, MiB, undefined, budget));
    if (after.realtime_status !== "ACTIVE" || after.realtime_error_count !== 0 ||
      sourceInstant(after.realtime_data_updated_at, now().toISOString()) < sourceTime) throw new RelayError("source_unhealthy", "Operator relay changed health or regressed during reconciliation.");
    if (after.static_status !== "ACTIVE" || after.static_error_count !== 0 || sourceInstant(after.static_data_updated_at, now().toISOString()) !== staticTime) {
      throw new RelayError("catalogue_changed", "Operator inventory changed during full reconciliation.");
    }
  }
  if (unverifiable) throw new Error("Charging feed contains an identifiable EVSE without a valid record timestamp.");
  if (!recognized && rows.quarantineCount > 0) throw new Error("Charging feed contains only quarantined EVSE observations.");
  const feed = rows.result(incremental ? "delta" : "snapshot", sourceTime, now().toISOString());
  const observations = await verifyReportedSiteInventories(provider, feed.observations, {
    fetchImplementation: fetcher, now, catalogue, withdrawals, recheckAll: incremental,
    ...(ecoMovement ? { locations: reviewedLocations } : {}),
  });
  const evidence = observations.filter(row => row.sourceReference.verifiedSiteInventory).map(row => [row.providerEVSEKey,
    row.sourceReference.verifiedSiteInventory, row.sourceReference.siteInventoryEvidence?.contentHash]);
  const withdrawnSiteInventoryIds = [...withdrawals].sort();
  const expiredInventory = +now() - Date.parse(staticTime) > maximumStaticImportAgeMs;
  let siteInventories: GermanLiveFeed["siteInventories"];
  let geography: ReturnType<GermanSiteCatalogue["reconciliation"]> | undefined;
  if (incremental) {
    if (expiredInventory) siteInventories = [];
  } else {
    if ((allowCombined || (provider === "enbw" && recovering)) && (!locations || siteCatalogue)) {
      // The Eco-Movement baseline has already reconciled every published German location and its static revision.
      if (ecoMovementSnapshot && !expiredInventory) {
        geography = siteCatalogue?.reconciliation();
        options.reportInventory?.({ ...progress, outcome: "success", stage: "reconciliation", reason: "ok",
          inventoryCount: geography?.siteInventories.length ?? 0 });
      } else {
        geography = await readGermanSiteInventories(provider, staticTime, fetcher, now, catalogueSignal, siteCatalogue,
          options.reportInventory, locations ? progress : undefined);
      }
    }
    siteInventories = geography?.siteInventories ?? [];
  }
  const inventoryEvidence = siteInventories?.map(site => [site.contentHash, site.observedAt, site.geographicUnique === true]) ?? null;
  return { ...feed, fetchedAt: now().toISOString(), sha256: digest([feed.sha256, evidence, withdrawnSiteInventoryIds, inventoryEvidence,
    geography?.geographicClaims ?? null,
    ...(ecoMovement ? [ecoMovementSnapshot ? "published-DEU-locations-v2" : "published-DEU-locations-v1"] : [])]), observations,
    ...(ecoMovementSnapshot ? { inventoryScope: "published_DEU_locations" as const } : {}),
    ...(siteInventories === undefined ? {} : { siteInventories }),
    ...(geography ? { geographicClaims: geography.geographicClaims } : {}),
    relayCursorAt: started.toISOString(), withdrawnSiteInventoryIds };
}
