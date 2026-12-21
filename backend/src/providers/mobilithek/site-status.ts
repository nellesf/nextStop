import type { GeographicCoordinate } from "../../domain/geodesy.js";
import { freshRealtimeFeed, germanLiveProviderIds, type GermanLiveProviderId, type LiveProviderId,
  type NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import { readNearbySites, type GermanNearbySites } from "./nearby-sites.js";
import { list, LiveObservations, ocpiStatus, record, relayEVSEKey, sourceInstant } from "./observations.js";
import { readLiveJSON } from "./read-json.js";
import { RelayError } from "./relay-diagnostics.js";
import { withRelayBackoff } from "./relay-pages.js";
import { verifyReportedSiteInventories } from "./reviewed-sites.js";
import { GermanSiteCatalogue, maximumStaticImportAgeMs } from "./site-inventories.js";
import { providers, relayBase, relaySourceMetadata } from "./sources.js";
import { TransferSlot } from "./transfer-slot.js";

const sourceMetadataLifetimeMs = 60_000;
const maxBytes = 1_024 * 1_024;
const maxOutlets = 256;
/** Only the location endpoint can establish removal. A metadata 404 never can. */
export class RemovedRelaySite extends RelayError {
  constructor(readonly locationId: string, readonly status: 404 | 410) {
    super("http", "Operator location no longer published.", status);
  }
}
const tesla800V = { minimumVolts: 800, maximumVolts: 1_000, legacyMaximumWatts: 250_000, maximumWatts: 500_000 };

function liveRevision(catalogue: unknown, provider: GermanLiveProviderId, checkedAt: string) {
  const source = relaySourceMetadata(catalogue, provider);
  if (source.realtime_status !== "ACTIVE" || source.realtime_error_count !== 0 ||
    source.static_status !== "ACTIVE" || source.static_error_count !== 0) {
    throw new RelayError("source_unhealthy", "Operator relay is unavailable.");
  }
  return {
    publishedAt: sourceInstant(source.realtime_data_updated_at, checkedAt),
    inventoryAt: sourceInstant(source.static_data_updated_at, checkedAt),
  };
}

// A V4 post can be fed by a lower-voltage cabinet. Use only a single unambiguous
// CCS output with both ratings from this response. Optional hardware fields
// must never disqualify an otherwise usable status.
function supportsTesla800V(connectors: unknown): boolean {
  if (!Array.isArray(connectors) || connectors.length !== 1) return false;
  const raw: unknown = connectors[0];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const plug = record(raw);
  const volts = plug.max_voltage, watts = plug.max_electric_power;
  return plug.standard === "IEC_62196_T2_COMBO" && plug.format === "CABLE" && plug.power_type === "DC"
    && typeof volts === "number" && Number.isSafeInteger(volts)
    && volts >= tesla800V.minimumVolts && volts <= tesla800V.maximumVolts
    && typeof watts === "number" && Number.isSafeInteger(watts)
    && watts > tesla800V.legacyMaximumWatts && watts <= tesla800V.maximumWatts;
}

function observations(provider: GermanLiveProviderId, location: ReturnType<typeof record>, url: string,
  fetchedAt: string, revision: string) {
  const rows = new LiveObservations(provider, url, fetchedAt);
  const uids = new Set<string>();
  const invalid = new Set<string>();
  const checkVoltage = provider === "tesla_de" && Date.parse(fetchedAt) - Date.parse(revision) <= maximumStaticImportAgeMs;
  const highVoltage = new Set<string>();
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
      if (checkVoltage && state !== undefined && point.status !== "PLANNED" && supportsTesla800V(point.connectors)) {
        highVoltage.add(uid);
      }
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
  const readings = rows.result("snapshot", fetchedAt).observations.filter(row => !invalid.has(row.providerEVSEKey));
  if (!highVoltage.size) return readings;
  // LiveObservations drops the relay UID for duplicate EVSE identities.
  return readings.map(row => row.sourceReference.relayEVSEUid && highVoltage.has(row.sourceReference.relayEVSEUid)
    ? { ...row, sourceReference: { ...row.sourceReference, tesla800V: true as const } } : row);
}

/** One instance per service. Only source metadata and upstream cooldown survive a request. */
export class GermanSiteStatusClient {
  private readonly now: () => Date;
  private readonly fetcher: typeof fetch;
  private readonly reportExpired?: (provider: GermanLiveProviderId, ageSeconds: number) => void;
  private readonly metadataSlot = new TransferSlot();
  private metadata?: { checkedAt: number; payload: unknown };

  constructor(options: { readonly now?: () => Date; readonly fetchImplementation?: typeof fetch;
    readonly reportExpired?: (provider: GermanLiveProviderId, ageSeconds: number) => void } = {}) {
    this.now = options.now ?? (() => new Date());
    if (options.reportExpired) this.reportExpired = options.reportExpired;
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
      const payload = await readLiveJSON(relayBase + "/v1/sources", this.fetcher, signal, maxBytes);
      this.metadata = { checkedAt: +this.now(), payload };
      return payload;
    });
  }

  private async readings(provider: GermanLiveProviderId, locationId: string, site: ReturnType<typeof record>,
    catalogue: unknown, fetchedAt: string, revision: ReturnType<typeof liveRevision>) {
    // Both targeted paths bind the same public location URL and collection
    // time. Reviewed equipment and occupancy always use the same response.
    const url = relayBase + "/ocpi/3.0/locations/" + locationId;
    const rows = await verifyReportedSiteInventories(provider, observations(provider, site, url, fetchedAt, revision.inventoryAt), {
      catalogue, locations: new Map([[locationId, site]]), now: () => new Date(fetchedAt),
    });
    // Check the publication again on every read, including deferred neighbourhood
    // lookups. Keep the verified equipment and event times for follow-up research.
    const checkedAt = this.now();
    if (freshRealtimeFeed(revision.publishedAt, checkedAt.toISOString())) return rows;
    this.reportExpired?.(provider, Math.ceil((+checkedAt - Date.parse(revision.publishedAt)) / 1000));
    return rows.map(row => ({ ...row, state: "unknown" as const }));
  }

  async discover(center: GeographicCoordinate, signal: AbortSignal): Promise<GermanNearbySites> {
    return readNearbySites(center, signal, {
      now: this.now, fetcher: this.fetcher, sources: () => this.sources(signal),
      readings: (provider, site, catalogue, fetchedAt) => {
        const revision = liveRevision(catalogue, provider, fetchedAt);
        return this.readings(provider, String(site.id), site, catalogue, fetchedAt, revision);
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
    const catalogue = await this.sources(signal);
    const revision = liveRevision(catalogue, provider, this.now().toISOString());
    const url = relayBase + "/ocpi/3.0/locations/" + locationId;
    const site = record(await readLiveJSON(url, this.fetcher, signal, maxBytes).catch((error: unknown) => {
      if (error instanceof RelayError && error.reason === "http" && (error.httpStatus === 404 || error.httpStatus === 410)) {
        throw new RemovedRelaySite(locationId, error.httpStatus);
      }
      throw error;
    }));
    signal.throwIfAborted();
    if (site.id !== locationId || site.source !== providers[provider].relay || site.publish !== true || site.country !== "DEU") {
      throw new RelayError("invalid_row", "Operator site identity or scope changed.");
    }
    const fetchedAt = this.now().toISOString();
    if (expectedInventoryHash !== undefined) {
      // Recheck the entire inventory for anonymous groups, including the
      // outlets below the power filter. The hash excludes status and clocks.
      if (Date.parse(fetchedAt) - Date.parse(revision.inventoryAt) > maximumStaticImportAgeMs) {
        throw new RelayError("catalogue_expired", "Operator catalogue is too old.");
      }
      const current = new GermanSiteCatalogue(provider, revision.inventoryAt);
      current.add(site, fetchedAt);
      if (current.result()[0]?.contentHash !== expectedInventoryHash) {
        throw new RelayError("catalogue_changed", "Operator site inventory changed.");
      }
    }
    return this.readings(provider, locationId, site, catalogue, fetchedAt, revision);
  }
}
