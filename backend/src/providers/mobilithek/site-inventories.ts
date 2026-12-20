import { directOperator } from "../../domain/direct-site.js";
import { registerCCS } from "../../domain/ccs-accessory.js";
import { unlocatedIssuerEvidence } from "./geographic-issuer.js";
import type { GermanGeographicClaim, GermanInventoryConnector, GermanLiveProviderId, GermanSiteInventory } from "../../domain/live-provider.js";
import { digest, relayEVSEKey, record, sourceInstant } from "./observations.js";
import { readJSON } from "./read-json.js";
import { observeRelayRetries, readRelayPages, withRelayBackoff } from "./relay-pages.js";
import { TransferSlot } from "./transfer-slot.js";
import { RelayError, relayFailure, type GermanSiteInventoryDiagnostic, type GermanSiteInventoryProgress,
  type GermanSiteInventoryReporter } from "./relay-diagnostics.js";
import { providers, relayBase, relaySourceMetadata } from "./sources.js";
import { germanRetailBrands } from "./german-retail-brands.js";
import { circleKCabinetPoints, circleKCCS, circleKCHAdeMO } from "./circle-k-cabinets.js";
import { geographicClaim, reconcileGeography } from "./geographic-claims.js";
import { ShellCabinetCatalogue } from "./shell-cabinets.js";
import { ingolstadtSiteOwner } from "./ingolstadt-site-owner.js";

// One complete, bounded publication is necessary to exclude competing claims.
const maximumCatalogueBytes = 64 * 1024 * 1024;
export const maximumStaticImportAgeMs = 48 * 60 * 60 * 1000;
// Eco-Movement spans about 18 bulk pages. Reserve 90 seconds of its legacy
// 540-second worker task for publication, or 60 seconds of the other 300-second tasks.
export function catalogueLimits(provider: GermanLiveProviderId) {
  return provider === "ionity_ecomovement" ? { deadlineMs: 450_000, retries: 3 } : { deadlineMs: 240_000, retries: 2 };
}

function text(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string" || value.length > maximum || /\p{Cc}/u.test(value)) return undefined;
  return value.trim() || undefined;
}

// Optional nested OCPI fields may be absent, for example connectors on a planned EVSE.
// Such a row invalidates its complete site; keep scanning the other rows for duplicate IDs.
function fields(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? record(value) : {};
}

function members(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function readPlug(raw: unknown): GermanInventoryConnector | undefined {
  const plug = fields(raw);
  const watts = plug.max_electric_power;
  // The register projection stores integer kW. Rounding two different ratings could establish a false match.
  if (typeof watts !== "number" || !Number.isSafeInteger(watts) || watts <= 0 || watts % 1000 !== 0 || watts > 10_000_000) return undefined;
  const maximumPowerKW = watts / 1000;
  if (plug.power_type === "DC" && plug.format === "CABLE") {
    if (plug.standard === "IEC_62196_T2_COMBO") return { maximumPowerKW, sourceValue: "DC Fahrzeugkupplung Typ Combo 2 (CCS)" };
    if (plug.standard === "CHADEMO") return { maximumPowerKW, sourceValue: "DC CHAdeMO" };
  }
  if (plug.power_type === "AC_1_PHASE" || plug.power_type === "AC_2_PHASE" || plug.power_type === "AC_3_PHASE") {
    if (plug.standard === "IEC_62196_T2" && plug.format === "SOCKET") return { maximumPowerKW, sourceValue: "AC Typ 2 Steckdose" };
    if (plug.standard === "IEC_62196_T2" && plug.format === "CABLE") return { maximumPowerKW, sourceValue: "AC Typ 2 Fahrzeugkupplung" };
    if (plug.standard === "DOMESTIC_F" && plug.format === "SOCKET") return { maximumPowerKW, sourceValue: "AC Schuko" };
  }
  return undefined;
}

// A single direct-publisher EVSE can expose two equivalent DC cables.
// Both must have their own connector identifiers and equal electrical data.
// The EVSE always has just one status. Preserve both cables in the proof.
function equivalentCCS(plugs: readonly unknown[], points: readonly GermanInventoryConnector[]) {
  if (plugs.length !== 2 || points.length !== 2 || points.some(p => p.sourceValue !== registerCCS ||
      p.maximumPowerKW !== points[0]?.maximumPowerKW)) return;
  const [a,b] = [fields(plugs[0]),fields(plugs[1])] as const;
  const valid = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  if (!valid(a.max_voltage) || !valid(a.max_amperage) ||
      a.max_voltage !== b.max_voltage || a.max_amperage !== b.max_amperage) return;
  for (const key of ["id","original_id"]) {
    if (!text(a[key],64) || !text(b[key],64) || text(a[key],64) === text(b[key],64)) return;
  }
  return { ids:[String(a.original_id),String(b.original_id)].sort(), volts:a.max_voltage, amps:a.max_amperage };
}

/** Assemble complete sites. Conflicting keys also disqualify an otherwise valid location
 * when its conflicting counterpart has an unsupported connector or a malformed inventory. */
export class GermanSiteCatalogue {
  private readonly inventories: GermanSiteInventory[] = [];
  private readonly rawGeography: GermanGeographicClaim[] = [];
  private readonly ownerByIdentity = new Map<string, string>();
  private readonly uniqueLocationsByKey?: Map<string, string>;
  private readonly ambiguous = new Set<string>();
  private readonly shellCabinets = new ShellCabinetCatalogue();

  constructor(private readonly provider: GermanLiveProviderId, private readonly staticTime: string, collectExactKeys = false) {
    if (collectExactKeys) this.uniqueLocationsByKey = new Map();
  }

  private claim(identity: string, locationId: string): void {
    const owner = this.ownerByIdentity.get(identity);
    if (owner !== undefined) {
      this.ambiguous.add(owner);
      this.ambiguous.add(locationId);
    } else {
      this.ownerByIdentity.set(identity, locationId);
    }
  }

  private claimAddress(operator: string, postalCode: string, address: string, locationId: string): void {
    const signature = [operator, postalCode, address].map(part =>
      part.toLowerCase().replaceAll("ß", "ss").replaceAll(/[^\p{L}\p{N}]+/gu, ""));
    this.claim("address:" + JSON.stringify(signature), locationId);
  }

  add(raw: unknown, fetchedAt: string): void {
    const site = record(raw);
    if (site.source !== providers[this.provider].relay || typeof site.publish !== "boolean" || typeof site.country !== "string") {
      throw new Error("Unexpected operator inventory source or scope.");
    }
    if (!site.publish || site.country !== "DEU") return;
    if (typeof site.id !== "string" || !/^[1-9]\d{0,18}$/u.test(site.id)) throw new Error("Invalid relay location identifier.");
    const locationId = site.id;
    const nativeSiteId = text(site.original_id, 200);
    if (this.provider === "ionity_ecomovement") this.shellCabinets.recordSite(locationId, site.name);
    const relayOperator = text(fields(site.operator).name, 200);
    // At German Circle K sites the register names the owner, while Eco-Movement
    // names its charging-platform provider as operator. Never alias Spirii alone.
    const circleK = this.provider === "ionity_ecomovement" && relayOperator === "Spirii" && fields(site.owner).name === "Circle K";
    let operatorName = circleK ? "Circle K" : relayOperator;
    const brandRules = this.provider === "ionity_ecomovement" ? germanRetailBrands.filter(({ brand }) =>
      nativeSiteId?.startsWith(brand + "-") && nativeSiteId.length > brand.length + 1) : [];
    const address = text(site.address, 300);
    const reportedPostalCode = site.postal_code;
    // Recover one leading zero observed in the German Eco-Movement feed. A shortened code
    // can corroborate an exact address or point identity, but cannot support geographic-only matching.
    const shortGermanCode = this.provider === "ionity_ecomovement" && typeof reportedPostalCode === "string" &&
      /^[1-9][0-9]{3}$/u.test(reportedPostalCode);
    const postalCode = shortGermanCode ? "0" + reportedPostalCode : text(reportedPostalCode, 5);
    const city = text(site.city, 200);
    const coordinates = fields(site.coordinates);
    const latitude = coordinates.latitude, longitude = coordinates.longitude;
    const claim = geographicClaim(locationId, relayOperator, text(fields(site.owner).name, 200), latitude, longitude);
    const issuerEvidence = unlocatedIssuerEvidence(site, claim);
    this.rawGeography.push(issuerEvidence ? {...claim, issuerEvidence} : claim);
    if (nativeSiteId) this.claim("site:" + nativeSiteId, locationId);
    if (operatorName && postalCode && address) {
      this.claimAddress(operatorName, postalCode, address, locationId);
    }
    const inventory: { evseKey: string; powerKW: number; connectors: readonly GermanInventoryConnector[] }[] = [];
    const cabinetsByKey = new Map<string,string>();
    const claimedCabinets = new Set<string>();
    let plenitudeCables = this.provider === "ionity_ecomovement" && relayOperator === "Plenitude On The Road" &&
      fields(site.owner).name === relayOperator && /^Plenitude On The Road-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(nativeSiteId ?? "");
    const paired = new Map<string, NonNullable<ReturnType<typeof equivalentCCS>>>();
    const direct = directOperator(this.provider,relayOperator);
    let complete = true;
    for (const rawStation of members(site.charging_pool)) {
      const evses = members(fields(rawStation).evses);
      if (evses.length === 0) complete = false;
      for (const rawPoint of evses) {
        const point = fields(rawPoint);
        const evseKey = relayEVSEKey(this.provider, point.evse_id);
        if (this.provider === "ionity_ecomovement") this.shellCabinets.recordOutlet(locationId, point.evse_id, point.original_uid);
        if (evseKey) {
          const identity = "evse:" + evseKey;
          if (this.uniqueLocationsByKey) {
            // Count every occurrence, even a conflicting row that has an
            // unsupported connector or is no longer present.
            if (this.ownerByIdentity.has(identity)) this.uniqueLocationsByKey.delete(evseKey);
            else if (point.presence === "PRESENT" && point.status !== "REMOVED" && point.status !== "PLANNED" && text(point.uid, 128)) {
              this.uniqueLocationsByKey.set(evseKey, locationId);
            }
          }
          this.claim(identity, locationId);
        }
        if (this.provider === "ionity_ecomovement" && relayOperator === "Spirii" && typeof point.original_uid === "string") {
          const cabinet = /^([1-9]\d{0,18})\*[1-9]\d{0,18}$/u.exec(point.original_uid)?.[1];
          if (cabinet) {
            this.claim("spirii-cable:" + point.original_uid, locationId);
            claimedCabinets.add(cabinet);
            if (evseKey) cabinetsByKey.set(evseKey,cabinet);
          }
        }
        if (plenitudeCables && !(typeof point.evse_id === "string" && /^DE\*PLN\*EH[0-9]{6}\*[123]$/u.test(point.evse_id))) {
          plenitudeCables = false;
        }
        const plugs = members(point.connectors);
        const connectors = plugs.map(readPlug).filter(plug => plug !== undefined);
        const duplicate = direct && evseKey?.startsWith(direct.issuer) && point.original_uid === point.evse_id &&
          text(point.uid,128) && fields(site.owner).name === relayOperator && equivalentCCS(plugs,connectors);
        // Multi-standard Circle K outlets can have one relay ID per cable.
        if (evseKey && (!circleK || (evseKey.startsWith("DECKEE") && connectors.length === 1 &&
          (connectors[0]?.sourceValue === circleKCCS || connectors[0]?.sourceValue === circleKCHAdeMO))) &&
          point.presence === "PRESENT" &&
          point.status !== "REMOVED" && point.status !== "PLANNED" && connectors.length > 0 &&
          connectors.length === plugs.length && (duplicate || new Set(connectors.map(c => c.sourceValue)).size === plugs.length)) {
          if (duplicate) {
            paired.set(evseKey,duplicate);
            connectors.pop();
          }
          connectors.sort((a,b) => a.sourceValue.localeCompare(b.sourceValue));
          inventory.push({ evseKey, powerKW: Math.max(...connectors.map(c => c.maximumPowerKW)), connectors });
        } else {
          complete = false;
        }
      }
    }
    for (const cabinet of claimedCabinets) this.claim("spirii-cabinet:" + cabinet, locationId);
    if (!complete || inventory.length === 0 || inventory.length > 256 || !nativeSiteId || !operatorName || !address ||
      !postalCode || !/^\d{5}$/u.test(postalCode) || !city || typeof latitude !== "number" || !Number.isFinite(latitude) ||
      Math.abs(latitude) > 90 || typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return;
    // Reserve the canonical legal name in this namespace for positively verified brand publications.
    // Unverified brands retain their own published names and cannot activate this association.
    if (brandRules.some(rule => rule.legalOperator === operatorName)) return;
    const verifiedBrand = brandRules.find(rule => rule.brand === relayOperator && rule.brand === fields(site.owner).name &&
      inventory.every(point => point.evseKey.startsWith(rule.issuer)));
    const reviewedOwner = ingolstadtSiteOwner(this.provider, locationId, nativeSiteId, operatorName,
      fields(site.operator).emobility_uid, fields(site.owner).name, address, postalCode, city, latitude, longitude, inventory);
    if (verifiedBrand || reviewedOwner) {
      operatorName = reviewedOwner ?? verifiedBrand!.legalOperator;
      this.claimAddress(operatorName, postalCode, address, locationId);
    }
    inventory.sort((a, b) => a.evseKey.localeCompare(b.evseKey));
    // A pure CCS site retains its ordinary connectors. Mixed cables need a cabinet proof before counting positions.
    let points: GermanSiteInventory["points"];
    const cabinets = circleK && /^Spirii-[1-9]\d{0,18}$/u.test(nativeSiteId)
      ? circleKCabinetPoints(inventory, cabinetsByKey) : undefined;
    if (circleK && inventory.some(p => p.connectors[0]?.sourceValue === circleKCHAdeMO)) {
      if (!cabinets) return;
      points = cabinets;
    } else if (cabinets) {
      points = cabinets.map(({evseKey,powerKW,circleKCabinet:{id,connector}}) =>
        ({evseKey,powerKW,connector,circleKCabinet:{id,connector}}));
    } else {
      points = inventory.some(p => p.connectors.length > 1) ? inventory :
        inventory.map(p => ({ evseKey: p.evseKey, powerKW: p.powerKW, connector: p.connectors[0]!.sourceValue,
          ...(plenitudeCables ? { plenitudeCable: true as const } : {}) }));
    }
    if (paired.size && (!direct || inventory.some(p => !p.evseKey.startsWith(direct.issuer) ||
        p.connectors.length !== 1 || p.connectors[0]?.sourceValue !== registerCCS ||
        p.powerKW !== inventory[0]?.powerKW))) return;
    const identity = { providerId: this.provider, locationId, nativeSiteId, operatorName, postalCode, city, address,
      latitude, longitude, points, ...(shortGermanCode ? { repairedPostcode: true as const } : {}) };
    this.inventories.push({ ...identity, ...(shortGermanCode ? { geographicUnique: false } : {}), observedAt: this.staticTime, fetchedAt,
      sourceUrl: relayBase + "/ocpi/3.0/locations/" + locationId,
      contentHash: digest(paired.size ? { ...identity, paired:[...paired].sort(([a],[b]) => a.localeCompare(b)) } :
        circleK || verifiedBrand || reviewedOwner ? { ...identity, relayOperator, owner: fields(site.owner).name } : identity) });
  }

  result(): readonly GermanSiteInventory[] {
    return this.reconciliation().siteInventories;
  }

  reconciliation() {
    const accepted = this.inventories.filter(site => !this.ambiguous.has(site.locationId)).sort((a, b) => a.locationId.localeCompare(b.locationId));
    const result = reconcileGeography(accepted.map(site => this.shellCabinets.attach(site)),this.rawGeography);
    if (!this.uniqueLocationsByKey) return result;
    // Keep an exact-ID lookup for a rejected site separate from the complete
    // inventories. These keys confer no authority over anonymous register slots.
    const complete = new Set(accepted.map(site => site.locationId));
    const byLocation = new Map<string, string[]>();
    for (const [key, locationId] of this.uniqueLocationsByKey) {
      if (complete.has(locationId)) continue;
      const keys = byLocation.get(locationId) ?? [];
      keys.push(key);
      byLocation.set(locationId, keys);
    }
    return { ...result, geographicClaims: result.geographicClaims.map(claim => {
      const keys = byLocation.get(claim.locationId);
      if (!keys || keys.length > 256) return claim;
      const exactEVSEKeys = keys.sort();
      return { ...claim, exactIdentity: { exactEVSEKeys, exactObservedAt: this.staticTime,
        exactSourceHash: digest([this.provider, claim.locationId, exactEVSEKeys]) } };
    }) };
  }
}

/** One serial relay client for a scheduled static import. Only the Locations
 * module supplies identity evidence. Embedded occupancy never enters a status store. */
export function germanStaticCatalogueReader(now: () => Date, fetcher: typeof fetch = fetch) {
  const slot = new TransferSlot();
  return async (provider: GermanLiveProviderId, report: GermanSiteInventoryReporter) => {
    const limits = catalogueLimits(provider);
    const scoped = withRelayBackoff(fetcher, undefined, limits.retries, slot);
    return readGermanSiteInventories(provider, undefined, scoped, now, AbortSignal.timeout(limits.deadlineMs), undefined, report);
  };
}

export async function readGermanSiteInventories(provider: GermanLiveProviderId, knownRevision: string | undefined, fetcher: typeof fetch,
  now: () => Date, signal: AbortSignal, existing?: GermanSiteCatalogue, report?: GermanSiteInventoryReporter,
  progress: GermanSiteInventoryProgress = { page: 0, offset: 0, rows: 0, bytes: 0, retries: 0, retryWaitMs: 0 }) {
  let stage: GermanSiteInventoryDiagnostic["stage"] = "source";
  const notify = (diagnostic: GermanSiteInventoryDiagnostic) => {
    try { report?.(diagnostic); } catch { /* Diagnostics cannot affect catalogue publication. */ }
  };
  // Select fields explicitly even when an existing inventory supplied its own progress.
  const counters = () => ({
    stage, page: progress.page, offset: progress.offset, rows: progress.rows, bytes: progress.bytes,
    retries: progress.retries, retryWaitMs: progress.retryWaitMs,
    ...(progress.total === undefined ? {} : { total: progress.total }),
  });
  try {
    const observed = observeRelayRetries(fetcher, ms => { progress.retries++; progress.retryWaitMs += ms; });
    const readRevision = async () => {
      const source = relaySourceMetadata(await readJSON(relayBase + "/v1/sources", observed, signal, 1024 * 1024), provider);
      if (source.static_status !== "ACTIVE" || source.static_error_count !== 0) {
        throw new RelayError("source_unhealthy", "Operator inventory unavailable.");
      }
      return sourceInstant(source.static_data_updated_at, now().toISOString());
    };
    const staticTime = knownRevision ?? await readRevision();
    stage = "freshness";
    if (now().getTime() - Date.parse(staticTime) > maximumStaticImportAgeMs) {
      throw new RelayError("catalogue_expired", "Operator catalogue is too old.");
    }
    const catalogue = existing ?? new GermanSiteCatalogue(provider, staticTime, knownRevision === undefined);
    if (!existing) {
      stage = "locations";
      const url = new URL(relayBase + "/ocpi/3.0/locations");
      url.searchParams.set("source_uid", providers[provider].relay);
      url.searchParams.set("country", "DEU");
      // The larger catalogues require bulk pages to fit the 40-page cap.
      // Tesla locations have many EVSEs per site, so use smaller pages for that catalogue.
      const bulk = provider === "chargecloud" || provider === "ionity_ecomovement";
      const pageSize = bulk ? 1000 : provider === "tesla_de" ? 50 : 250;
      await readRelayPages(url, pageSize, observed, signal, size => {
        progress.bytes += size;
        if (progress.bytes > maximumCatalogueBytes) throw new RelayError("total_bytes", "Operator inventory exceeds the total byte budget.");
      }, site => {
        try { catalogue.add(site, now().toISOString()); }
        catch { throw new RelayError("invalid_row", "Invalid operator inventory row."); }
      }, bulk ? 8 * 1024 * 1024 : undefined, undefined, progress);
    }
    stage = "source";
    if (await readRevision() !== staticTime) {
      throw new RelayError("catalogue_changed", "Operator catalogue changed.");
    }
    stage = "reconciliation";
    const result = catalogue.reconciliation();
    if (knownRevision === undefined && !result.siteInventories.length) {
      throw new RelayError("invalid_row", "Static directory contained no usable German locations.");
    }
    notify({ ...counters(), outcome: "success", reason: "ok", inventoryCount: result.siteInventories.length });
    return result;
  } catch (error) {
    // A failed attempt can never publish a partial catalogue or advance a receipt.
    const failure = relayFailure(error);
    const reason = failure.reason === "unexpected" && stage === "source" ? "invalid_source" : failure.reason;
    notify({ ...counters(), outcome: "failure", inventoryCount: 0, ...failure, reason });
    return undefined;
  }
}
