import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import {
  germanLiveProviderIds, germanLiveSiteMatchRadiusMeters, type GermanGeographicClaim,
  type GermanLiveProviderId, type GermanSiteInventory, type NormalizedAvailabilityObservation,
} from "../../domain/live-provider.js";
import { record, sourceInstant } from "./observations.js";
import { readLiveJSON } from "./read-json.js";
import { RelayError } from "./relay-diagnostics.js";
import { GermanSiteCatalogue, maximumStaticImportAgeMs } from "./site-inventories.js";
import { providers, relayBase, relaySourceMetadata } from "./sources.js";

// A competing site may be up to 200 m beyond the source pin. Only locations
// in the inner radius are candidates. Never expand a truncated local page.
const searchRadiusMeters = 2 * germanLiveSiteMatchRadiusMeters;
const maximumLocations = 100;
const maximumPageBytes = 2 * 1_024 * 1_024;

type Claim = GermanGeographicClaim & { readonly providerId: GermanLiveProviderId };
type SourceRevisions = Readonly<Record<GermanLiveProviderId, string>>;
type Site = ReturnType<typeof record>;
type Readings = Promise<readonly NormalizedAvailabilityObservation[]>;

/** A bounded response, including negative evidence. Exact keys are unique
 * within this response only. No national publication receipt can be inferred. */
export interface GermanNearbySites {
  readonly siteInventories: readonly GermanSiteInventory[];
  readonly geographicClaims: readonly Claim[];
  readonly fetchedAt: string;
  readonly sourceRevisions: SourceRevisions;
  observations(provider: GermanLiveProviderId, locationId: string, expectedInventoryHash?: string): Readings;
}

function nearbyURL(center: GeographicCoordinate): URL {
  if (!(Number.isFinite(center.latitude) && center.latitude >= 47 && center.latitude <= 56 &&
    Number.isFinite(center.longitude) && center.longitude >= 5 && center.longitude <= 16)) {
    throw new RelayError("invalid_row", "Invalid public register pin.");
  }
  const url = new URL(relayBase + "/ocpi/3.0/locations");
  url.searchParams.set("source_uids", germanLiveProviderIds.map(id => providers[id].relay).join(","));
  url.searchParams.set("country", "DEU");
  url.searchParams.set("lat", String(center.latitude));
  url.searchParams.set("lon", String(center.longitude));
  url.searchParams.set("radius", String(searchRadiusMeters));
  url.searchParams.set("limit", String(maximumLocations));
  return url;
}

function revisions(metadata: unknown, at: string): SourceRevisions {
  return Object.fromEntries(germanLiveProviderIds.map(provider => {
    const source = relaySourceMetadata(metadata, provider);
    if (source.static_status !== "ACTIVE" || source.static_error_count !== 0) {
      throw new RelayError("source_unhealthy", "Operator inventory unavailable.");
    }
    const revision = sourceInstant(source.static_data_updated_at, at);
    if (Date.parse(at) - Date.parse(revision) > maximumStaticImportAgeMs) {
      throw new RelayError("catalogue_expired", "Operator catalogue is too old.");
    }
    return [provider, revision];
  })) as SourceRevisions;
}

export async function readNearbySites(center: GeographicCoordinate, signal: AbortSignal, client: {
  readonly now: () => Date;
  readonly fetcher: typeof fetch;
  readonly sources: () => Promise<unknown>;
  readonly readings: (provider: GermanLiveProviderId, site: Site, metadata: unknown, fetchedAt: string) => Readings;
}): Promise<GermanNearbySites> {
  const url = nearbyURL(center);
  const metadata = await client.sources();
  const sourceRevisions = revisions(metadata, client.now().toISOString());
  const page = record(await readLiveJSON(url.href, client.fetcher, signal, maximumPageBytes));
  signal.throwIfAborted();
  const fetchedAt = client.now().toISOString();
  if (!Array.isArray(page.items) || page.total_count !== page.items.length ||
    page.items.length > maximumLocations || page.next_offset != null) {
    throw new RelayError("pagination", "Incomplete operator neighbourhood.");
  }
  const catalogues = new Map<GermanLiveProviderId, GermanSiteCatalogue>();
  const locations = new Map<string, Site>();
  for (const raw of page.items) {
    const site = record(raw);
    const provider = germanLiveProviderIds.find(id => providers[id].relay === site.source);
    if (!provider || typeof site.id !== "string" || !/^[1-9]\d{0,18}$/u.test(site.id) ||
      site.country !== "DEU" || site.publish !== true) {
      throw new RelayError("invalid_row", "Unexpected public operator location.");
    }
    if (locations.has(site.id)) throw new RelayError("duplicate_row", "Repeated public operator location.");
    locations.set(site.id, site);
    const catalogue = catalogues.get(provider) ?? new GermanSiteCatalogue(provider, sourceRevisions[provider], true);
    catalogue.add(site, fetchedAt);
    catalogues.set(provider, catalogue);
  }

  const siteInventories: GermanSiteInventory[] = [];
  const geographicClaims: Claim[] = [];
  for (const [providerId, catalogue] of catalogues) {
    const result = catalogue.reconciliation();
    for (const site of result.siteInventories) {
      if (geodesicDistanceMeters(center, site) > searchRadiusMeters) {
        throw new RelayError("invalid_row", "Site outside the requested neighbourhood.");
      }
      siteInventories.push({ ...site, geographicUnique: false });
    }
    for (const claim of result.geographicClaims) geographicClaims.push({ ...claim, providerId });
  }

  return { fetchedAt, sourceRevisions, siteInventories, geographicClaims,
    async observations(provider, locationId, expectedInventoryHash) {
      const location = locations.get(locationId);
      const inventory = siteInventories.find(s => s.providerId === provider && s.locationId === locationId);
      const claim = geographicClaims.find(c => c.providerId === provider && c.locationId === locationId);
      const pin = inventory ?? claim;
      if (!location || !pin || pin.latitude === null || pin.longitude === null ||
        geodesicDistanceMeters(center, { latitude: pin.latitude, longitude: pin.longitude }) > germanLiveSiteMatchRadiusMeters) {
        throw new RelayError("invalid_row", "No matching public site in range.");
      }
      if (expectedInventoryHash !== undefined && inventory?.contentHash !== expectedInventoryHash) {
        throw new RelayError("catalogue_changed", "Operator site inventory changed.");
      }
      const exact = claim?.exactIdentity?.exactEVSEKeys;
      if (!inventory && !exact) return [];
      const rows = await client.readings(provider, location, metadata, fetchedAt);
      return inventory ? rows : rows.filter(row => exact?.includes(row.providerEVSEKey));
    },
  };
}
