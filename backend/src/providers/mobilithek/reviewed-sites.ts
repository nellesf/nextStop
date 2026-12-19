import type { GermanLiveProviderId, NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { ReviewedMotorwaySite } from "../../domain/motorway-service-areas.js";
import type { SourceReference } from "../../domain/normalized-charging.js";
import { digest, instant, list, ocpiStatus, record } from "./observations.js";
import { readJSON } from "./read-json.js";
import { maximumStaticImportAgeMs } from "./site-inventories.js";
import { providers, relayBase, relaySourceMetadata } from "./sources.js";

interface SiteReview {
  readonly id: string;
  readonly providerId: GermanLiveProviderId;
  readonly operatorName: string;
  readonly registerLocations: readonly { sourceRecordId: string; pointCount: number; latitude: number; longitude: number }[];
  readonly registryStreet: string;
  readonly registryHouseNumber: string;
  readonly registryCity: string;
  readonly registryPostalCode: string;
  readonly reviewedRoad?: string;
  readonly powerKW: number;
  readonly locationId: string;
  readonly nativeSiteId: string;
  readonly relayOperator: string;
  readonly relayAddress: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly nativeEvseIds: readonly string[];
  readonly relayOwner?: string;
  readonly relayPowerWatts?: number;
  /** One registered EVSE exposes two mutually exclusive cables as separate status IDs. */
  readonly sharedOutlet?: {
    readonly primary: string; readonly secondary: string; readonly secondaryWatts: number;
    readonly spiriiOutlet: string; readonly registerRecord: string;
  };
}

// Reviewed against the public 2026-11-12 register and full OCPI operator locations.
// A review links two complete sets. The order of IDs establishes no relation to the order of anonymous register slots.
const registerStations = (latitude: number, longitude: number, pointCount: number, ...sourceRecordIds: string[]) =>
  sourceRecordIds.map(sourceRecordId => ({ sourceRecordId, pointCount, latitude, longitude }));
const reviews: readonly SiteReview[] = [
  {
    id: "reichertshofen-ewe-v1", providerId: "ewe_go", operatorName: "EWE Go GmbH",
    registerLocations: registerStations(48.644283, 11.520237, 2, "1140408", "1140409"), registryStreet: "Am Auer Bach", registryHouseNumber: "2",
    registryCity: "Reichertshofen", registryPostalCode: "85084", powerKW: 300,
    locationId: "392843", nativeSiteId: "3cb5322d-9b4b-45a8-b2fa-902a981b001e", relayOperator: "DE*EWE",
    relayAddress: "Am Auer Bach 2", latitude: 48.64428, longitude: 11.52024,
    nativeEvseIds: ["DE*EWE*E013084S01*01", "DE*EWE*E013084S01*02", "DE*EWE*E013084S02*01", "DE*EWE*E013084S02*02"],
  },
  {
    id: "reichertshofen-enbw-v1", providerId: "enbw", operatorName: "EnBW mobility+ AG und Co.KG",
    registerLocations: registerStations(48.6434, 11.52016, 2, "1027134", "1027135", "1027136"), registryStreet: "Logistikring", registryHouseNumber: "10",
    registryCity: "Reichertshofen", registryPostalCode: "85084", powerKW: 300,
    locationId: "309823", nativeSiteId: "800006319", relayOperator: "ENBW",
    relayAddress: "Logistikring 10", latitude: 48.6434, longitude: 11.520259,
    nativeEvseIds: ["DE*EBW*E906469*1", "DE*EBW*E906469*2", "DE*EBW*E906470*1", "DE*EBW*E906470*2", "DE*EBW*E906471*1", "DE*EBW*E906471*2"],
  },
  {
    id: "koeschinger-forst-ost-ionity-v1", providerId: "ionity_ecomovement", operatorName: "IONITY GmbH",
    registerLocations: registerStations(48.836599, 11.472234, 1, "1039462", "1039463", "1039464", "1039465", "1039726", "1039727"),
    registryStreet: "Köschinger Forst Ost", registryHouseNumber: "0", registryCity: "Hepberg", registryPostalCode: "85120", powerKW: 350,
    locationId: "321567", nativeSiteId: "IONITY-208", relayOperator: "IONITY",
    relayAddress: "A9 Köschinger Forst", reviewedRoad: "A9", latitude: 48.836599, longitude: 11.472234,
    nativeEvseIds: ["DE*IOY*E100301", "DE*IOY*E100302", "DE*IOY*E100303", "DE*IOY*E100304", "DE*IOY*E100305", "DE*IOY*E100306"],
  },
  {
    id: "koeschinger-forst-west-ionity-v1", providerId: "ionity_ecomovement", operatorName: "IONITY GmbH",
    registerLocations: [...registerStations(48.837085, 11.469313, 1, "1039728", "1039729"),
      ...registerStations(48.837071, 11.469323, 1, "1039762", "1039763", "1039764", "1039765")],
    registryStreet: "Köschinger Forst West", registryHouseNumber: "0", registryCity: "Hepberg", registryPostalCode: "85120", powerKW: 350,
    locationId: "317042", nativeSiteId: "IONITY-209", relayOperator: "IONITY",
    relayAddress: "A9 Köschinger Forst", reviewedRoad: "A9", latitude: 48.837085, longitude: 11.469313,
    nativeEvseIds: ["DE*IOY*E100401", "DE*IOY*E100402", "DE*IOY*E100403", "DE*IOY*E100404", "DE*IOY*E100405", "DE*IOY*E100406"],
  },
  {
    id: "alsfeld-circle-k-v1", providerId: "ionity_ecomovement", operatorName: "Circle K Deutschland GmbH",
    registerLocations: registerStations(50.733329, 9.240842, 1, "1032229", "1032230", "1032231", "1032232"),
    registryStreet: "Pfefferhöhe", registryHouseNumber: "18", registryCity: "Alsfeld", registryPostalCode: "36304",
    powerKW: 175, relayPowerWatts: 174_800, locationId: "316755", nativeSiteId: "Spirii-32529",
    relayOperator: "Spirii", relayOwner: "Circle K", relayAddress: "Autohof Pfefferhoehe 18",
    latitude: 50.733066, longitude: 9.241991,
    nativeEvseIds: ["DE*CKE*EXD124140*01*1", "DE*CKE*EXD124140*02*1", "DE*CKE*EXD124140*03*1", "DE*CKE*EXD124140*04*1"],
    sharedOutlet: { primary: "DE*CKE*EXD124140*04*1", secondary: "DE*CKE*EXD124140*04*2",
      secondaryWatts: 100_280, spiriiOutlet: "40957", registerRecord: "1032232" },
  },
];

export const reviewedGermanSites = reviews.map(site => {
  const sourceIds = site.sharedOutlet ? [...site.nativeEvseIds, site.sharedOutlet.secondary] : site.nativeEvseIds;
  return { ...site, evseKeys: site.nativeEvseIds.map(id => id.replaceAll("*", "")),
    sourceKeys: sourceIds.map(id => id.replaceAll("*", "")), sourceIds };
});
export type ReviewedGermanSite = (typeof reviewedGermanSites)[number];

// Only the fixed authority references are needed to separate carriageways during import.
export const reviewedMotorwaySites: readonly ReviewedMotorwaySite[] = reviews.flatMap(site => site.reviewedRoad ? [{
  road: site.reviewedRoad, operatorName: site.operatorName, name: site.registryStreet,
  houseNumber: site.registryHouseNumber, postalCode: site.registryPostalCode, city: site.registryCity,
  stations: site.registerLocations,
}] : []);

const maximumSiteBytes = 256 * 1024;
type Evidence = NonNullable<SourceReference["siteInventoryEvidence"]>;

export function reviewedSiteReadings(site: ReviewedGermanSite, input: unknown) {
  const data = record(input);
  const coordinates = record(data.coordinates);
  if (data.publish !== true || data.id !== site.locationId || data.original_id !== site.nativeSiteId ||
    data.source !== providers[site.providerId].relay || record(data.operator).name !== site.relayOperator ||
    data.country !== "DEU" || data.city !== site.registryCity || data.postal_code !== site.registryPostalCode ||
    data.address !== site.relayAddress || coordinates.latitude !== site.latitude || coordinates.longitude !== site.longitude ||
    (site.relayOwner && record(data.owner).name !== site.relayOwner)) {
    throw new Error("Reviewed operator location changed.");
  }
  const readings = new Map<string, { state: ReturnType<typeof ocpiStatus>; observedAt: string | undefined; point: Readonly<Record<string, unknown>> }>();
  const physicalOutlets = new Set<string>();
  for (const station of list(data.charging_pool)) {
    for (const raw of list(record(station).evses)) {
      const point = record(raw);
      const id = point.evse_id;
      if (typeof id !== "string" || !site.sourceIds.includes(id) || point.presence !== "PRESENT") {
        throw new Error("Reviewed operator EVSE changed.");
      }
      const key = id.replaceAll("*", "");
      const connectors = list(point.connectors);
      if (readings.has(key) || connectors.length !== 1) throw new Error("Reviewed operator inventory is ambiguous.");
      const plug = record(connectors[0]);
      const shared = site.sharedOutlet;
      const secondary = id === shared?.secondary;
      const expectedWatts = secondary ? shared.secondaryWatts : (site.relayPowerWatts ?? site.powerKW * 1_000);
      if (shared) {
        const outlet = typeof point.original_uid === "string" && /^(\d+)\*\d+$/u.exec(point.original_uid)?.[1];
        if (!outlet || (outlet === shared.spiriiOutlet) !== (secondary || id === shared.primary) || plug.format !== "CABLE") {
          throw new Error("Reviewed physical outlet identity changed.");
        }
        physicalOutlets.add(outlet);
      }
      if (plug.standard !== (secondary ? "CHADEMO" : "IEC_62196_T2_COMBO") || plug.power_type !== "DC" || plug.max_electric_power !== expectedWatts) {
        throw new Error("Reviewed EVSE power or connector changed.");
      }
      readings.set(key, { point, state: ocpiStatus(point.status),
        observedAt: point.status_last_updated == null ? undefined : instant(point.status_last_updated) });
    }
  }
  if (readings.size !== site.sourceKeys.length) throw new Error("Incomplete reviewed site inventory.");
  if (site.sharedOutlet && physicalOutlets.size !== site.evseKeys.length) throw new Error("Ambiguous physical outlet inventory.");
  return readings;
}

/** Validate fixed public operator inventories only for keys already present in this provider's live feed. */
export async function verifyReportedSiteInventories(provider: GermanLiveProviderId, observations: readonly NormalizedAvailabilityObservation[],
  options: { readonly fetchImplementation?: typeof fetch; readonly now?: () => Date; readonly catalogue?: unknown;
    readonly locations?: ReadonlyMap<string, unknown>; readonly withdrawals?: Set<string>; readonly recheckAll?: boolean } = {}): Promise<readonly NormalizedAvailabilityObservation[]> {
  // Each publication needs its own positive proof, including when a previously marked input is retried.
  const unverified = observations.map(row => {
    if (row.sourceReference.verifiedSiteInventory === undefined && row.sourceReference.siteInventoryEvidence === undefined) return row;
    const sourceReference = { ...row.sourceReference };
    delete sourceReference.verifiedSiteInventory;
    delete sourceReference.siteInventoryEvidence;
    return { ...row, sourceReference };
  });
  const byKey = new Map(unverified.map(row => [row.providerEVSEKey, row]));
  const relevantSites = reviewedGermanSites.filter(site => site.providerId === provider &&
    ((options.recheckAll && !site.sharedOutlet) || site.sourceKeys.some(key => byKey.has(key))));
  if (!relevantSites.length) return unverified;
  const now = options.now ?? (() => new Date());
  const fetcher = options.fetchImplementation ?? fetch;
  const signal = AbortSignal.timeout(6_000);
  const withdrawAll = () => { for (const site of relevantSites) options.withdrawals?.add(site.id); return unverified; };
  let staticImport: string;
  try {
    const source = relaySourceMetadata(options.catalogue ?? await readJSON(`${relayBase}/v1/sources`, fetcher, signal, maximumSiteBytes), provider);
    staticImport = instant(source.static_data_updated_at);
    const age = now().getTime() - Date.parse(staticImport);
    if (source.static_status !== "ACTIVE" || source.static_error_count !== 0 || age < 0 || age > maximumStaticImportAgeMs) return withdrawAll();
  } catch { return withdrawAll(); }
  const marked = new Map<NormalizedAvailabilityObservation, NormalizedAvailabilityObservation>();
  await Promise.all(relevantSites.map(async site => {
    if (options.withdrawals?.has(site.id)) return;
    try {
      const url = `${relayBase}/ocpi/3.0/locations/${site.locationId}`;
      const readings = reviewedSiteReadings(site, options.locations ? options.locations.get(site.locationId) : await readJSON(url, fetcher, signal, maximumSiteBytes));
      const fetchedAt = now().toISOString();
      const evidence: Evidence = { sourceUrl: url, sourceRecordId: site.nativeSiteId, observedAt: staticImport, fetchedAt,
        contentHash: digest([site.id, site.providerId, site.locationId, site.nativeSiteId, site.relayOperator, site.latitude, site.longitude,
          site.relayAddress, site.powerKW, site.nativeEvseIds,
          ...(site.sharedOutlet ? [site.relayOwner, site.relayPowerWatts, site.sharedOutlet] : [])]) };
      const confirmed: NormalizedAvailabilityObservation[] = [];
      for (const [key, reading] of readings) {
        const row = byKey.get(key);
        if (row && row.sourceReference.providerId === provider && reading.state !== undefined && reading.state === row.state &&
          reading.observedAt === row.observedAt && Date.parse(row.observedAt) <= Date.parse(fetchedAt) && !row.sourceReference.removed) {
          confirmed.push(row);
        }
      }
      if (options.recheckAll && confirmed.length !== site.sourceKeys.length) {
        options.withdrawals?.add(site.id);
        return;
      }
      for (const row of confirmed) {
        marked.set(row, { ...row, sourceReference: { ...row.sourceReference, verifiedSiteInventory: site.id, siteInventoryEvidence: evidence } });
      }
    } catch { options.withdrawals?.add(site.id); }
  }));
  return unverified.map(row => marked.get(row) ?? row);
}
