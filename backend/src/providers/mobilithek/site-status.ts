import type { GeographicCoordinate } from "../../domain/geodesy.js";
import { germanLiveProviderIds, type GermanLiveProviderId, type LiveProviderId,
  type NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import { readNearbySites, type GermanNearbySites } from "./nearby-sites.js";
import { list, LiveObservations, ocpiStatus, record, relayEVSEKey, sourceInstant } from "./observations.js";
import { readJSON } from "./read-json.js";
import { RelayError } from "./relay-diagnostics.js";
import { withRelayBackoff } from "./relay-pages.js";
import { verifyReportedSiteInventories } from "./reviewed-sites.js";
import { GermanSiteCatalogue, maximumStaticImportAgeMs } from "./site-inventories.js";
import { providers, relayBase, relaySourceMetadata } from "./sources.js";
import { TransferSlot } from "./transfer-slot.js";

const sourceMetadataLifetimeMs = 60_000;
const lookupTimeoutMs = 6_000;
const maxBytes = 1_024 * 1_024;
const maxOutlets = 256;

function liveRevision(catalogue: unknown, provider: GermanLiveProviderId, checkedAt: string) {
  const source = relaySourceMetadata(catalogue, provider);
  if (source.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0 ||
    source.static_status !== "ACTIVE" || source.static_error_count !== 0) {
    throw new RelayError("source_unhealthy", "Operator relay is unavailable.");
  }
  sourceInstant(source.realtime_data_updated_at, checkedAt);
  return sourceInstant(source.static_data_updated_at, checkedAt);
}

function observations(provider: GermanLiveProviderId, location: ReturnType<typeof record>, url: string, fetchedAt: string) {
  const rows = new LiveObservations(provider, url, fetchedAt);
  const uids = new Set<string>();
  const invalid = new Set<string>();
  for (const station of list(location.charging_pool)) {
    for (const value of list(record(station).evses)) {
      const point = record(value);
      const uid = point.uid;
      if (typeof uid !== "string" || !uid || uid.length > 128 || uids.has(uid) || uids.size >= maxOutlets) {
        throw new RelayError("invalid_row", "Invalid site outlet set.");
      }
      uids.add(uid);
      const key = relayEVSEKey(provider, point.evse_id);
      if (!key) continue;
      const removed = point.presence === "REMOVED" || point.status === "REMOVED";
      const state = !removed && point.presence === "PRESENT" ? ocpiStatus(point.status) : undefined;
      const time = removed ? point.last_updated ?? point.status_last_updated : point.status_last_updated;
      try {
        rows.add(point.evse_id, state ?? "unknown", time, point, fetchedAt, removed, uid);
      } catch {
        // A bad event clock disqualifies this key, including any conflicting
        // copies. Never substitute a request timestamp for a provider event.
        invalid.add(key);
      }
    }
  }
  return rows.result("snapshot", fetchedAt).observations.filter(row => !invalid.has(row.providerEVSEKey));
}

/** One instance per service. Only source metadata and upstream cooldown survive a request. */
export class GermanSiteStatusClient {
  private readonly now: () => Date;
  private readonly fetcher: typeof fetch;
  private readonly metadataSlot = new TransferSlot();
  private metadata?: { checkedAt: number; payload: unknown };

  constructor(options: { readonly now?: () => Date; readonly fetchImplementation?: typeof fetch } = {}) {
    this.now = options.now ?? (() => new Date());
    // Keep the shared relay slot through the response body. During a cooldown
    // give the queue slot back immediately so other sources can still finish.
    const relay = new TransferSlot(() => +this.now(), () =>
      Promise.reject(new RelayError("rate_limited", "Operator relay cooldown in effect.", 429)));
    this.fetcher = withRelayBackoff(options.fetchImplementation ?? fetch, undefined, 0, relay);
  }

  private sources(signal: AbortSignal) {
    return this.metadataSlot.run(signal, async () => {
      const age = this.metadata ? +this.now() - this.metadata.checkedAt : Infinity;
      if (this.metadata && age >= 0 && age < sourceMetadataLifetimeMs) return this.metadata.payload;
      const payload = await readJSON(relayBase + "/v1/sources", this.fetcher, signal, maxBytes);
      this.metadata = { checkedAt: +this.now(), payload };
      return payload;
    });
  }

  private readings(provider: GermanLiveProviderId, locationId: string, site: ReturnType<typeof record>,
    catalogue: unknown, fetchedAt: string) {
    // Both targeted paths bind the same public location URL and collection
    // time. Reviewed equipment and occupancy always use the same response.
    const url = relayBase + "/ocpi/3.0/locations/" + locationId;
    return verifyReportedSiteInventories(provider, observations(provider, site, url, fetchedAt), {
      catalogue, locations: new Map([[locationId, site]]), now: () => new Date(fetchedAt),
    });
  }

  async discover(center: GeographicCoordinate, signal: AbortSignal): Promise<GermanNearbySites> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(lookupTimeoutMs)]);
    return readNearbySites(center, deadline, {
      now: this.now, fetcher: this.fetcher, sources: () => this.sources(deadline),
      readings: (provider, site, catalogue, fetchedAt) => {
        liveRevision(catalogue, provider, fetchedAt);
        return this.readings(provider, String(site.id), site, catalogue, fetchedAt);
      },
    });
  }

  async read(providerId: LiveProviderId, locationId: string, signal: AbortSignal,
    expectedInventoryHash?: string): Promise<readonly NormalizedAvailabilityObservation[]> {
    const provider = germanLiveProviderIds.find(id => id === providerId);
    if (!provider || typeof locationId !== "string" || !/^[1-9]\d{0,18}$/u.test(locationId) ||
      (expectedInventoryHash !== undefined && !/^[a-f0-9]{64}$/u.test(expectedInventoryHash))) {
      throw new RelayError("invalid_row", "Invalid operator site demand.");
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(lookupTimeoutMs)]);
    const catalogue = await this.sources(deadline);
    const revision = liveRevision(catalogue, provider, this.now().toISOString());
    const url = relayBase + "/ocpi/3.0/locations/" + locationId;
    const site = record(await readJSON(url, this.fetcher, deadline, maxBytes));
    deadline.throwIfAborted();
    if (site.id !== locationId || site.source !== providers[provider].relay || site.publish !== true || site.country !== "DEU") {
      throw new RelayError("invalid_row", "Operator site identity or scope changed.");
    }
    const fetchedAt = this.now().toISOString();
    if (expectedInventoryHash !== undefined) {
      // Recheck the entire inventory for anonymous groups, including the
      // outlets below the power filter. The hash excludes status and clocks.
      if (Date.parse(fetchedAt) - Date.parse(revision) > maximumStaticImportAgeMs) {
        throw new RelayError("catalogue_expired", "Operator catalogue is too old.");
      }
      const current = new GermanSiteCatalogue(provider, revision);
      current.add(site, fetchedAt);
      if (current.result()[0]?.contentHash !== expectedInventoryHash) {
        throw new RelayError("catalogue_changed", "Operator site inventory changed.");
      }
    }
    return this.readings(provider, locationId, site, catalogue, fetchedAt);
  }
}
