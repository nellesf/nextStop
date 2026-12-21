import { registerCCS } from "../../domain/ccs-accessory.js";
import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { dedicatedGermanOperatorLabels } from "../../domain/german-operator-labels.js";
import { germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius,
  type GermanInventoryConnector, type GermanSiteInventory, type NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { near, potentiallySameOperator, words } from "../../domain/motorway-operator-neighbours.js";
import { siteReadingKeys } from "../../domain/partial-inventory.js";
import { researchBrand } from "../../domain/research-brands.js";
import { bundesnetzagenturDescriptor as register } from "../bundesnetzagentur/descriptor.js";
import { germanRetailBrands } from "../mobilithek/german-retail-brands.js";
import type { GermanNearbySites } from "../mobilithek/nearby-sites.js";
import { relayEVSEKey } from "../mobilithek/observations.js";
import { maximumStaticImportAgeMs } from "../mobilithek/site-inventories.js";
import { relayBase } from "../mobilithek/sources.js";
import type { ResearchSite } from "./types.js";

export interface Alternative {
  readonly address: string;
  readonly city: string;
  readonly postalCode: string;
  readonly meters: number;
  readonly operator: string;
  readonly providerId: string;
  readonly locationId: string;
  readonly sourceUrl: string;
  readonly contentHash: string;
  readonly fetchedAt: string;
  readonly outlets: readonly {
    readonly powerKW: number;
    readonly state: "available" | "unavailable" | "unknown";
    readonly observedAt: string;
  }[];
}

type Brand = ResearchSite["brand"];
type Site = GermanSiteInventory;
type Point = Site["points"][number];
type Rows = readonly PowerRegisterOutlet[];

// Brand alone is not evidence. The relay catalogue checks both parties for
// retail publications before assigning their German legal operator names.
function issuer(brand: Brand, site: Site) {
  const dedicated = dedicatedGermanOperatorLabels.find(rule => researchBrand(rule.registered) === brand);
  if (dedicated) return site.providerId === dedicated.provider && site.operatorName === dedicated.label
    ? dedicated.issuer : undefined;
  if (site.providerId !== "ionity_ecomovement") return;
  if (brand === "ionity" && site.operatorName === "IONITY") return "DEIOYE";
  if (brand === "allego" && site.operatorName === "Allego") return "DEALLEGO";
  return germanRetailBrands.find(rule => researchBrand(rule.legalOperator) === brand &&
    site.operatorName === rule.legalOperator && site.nativeSiteId.startsWith(rule.brand + "-"))?.issuer;
}

function isolated(rows: Rows, site: Site, nearby: GermanNearbySites) {
  const keys = siteReadingKeys(site);
  const relevant = (pin: GeographicCoordinate) => near(pin,site,radius) || rows.some(r => near(pin,r,radius));
  const retail = germanRetailBrands.find(rule => rule.legalOperator === site.operatorName);
  const rival = (name: string) => potentiallySameOperator(name,rows[0]!.operator) ||
    potentiallySameOperator(name,site.operatorName) || (retail && potentiallySameOperator(name,retail.brand));
  for (const other of nearby.siteInventories) {
    if (other === site) continue;
    if (other.locationId === site.locationId || (relevant(other) && rival(other.operatorName)) ||
        [...siteReadingKeys(other)].some(key => keys.has(key))) return false;
  }
  for (const claim of nearby.geographicClaims) {
    if (claim.locationId === site.locationId && claim.providerId === site.providerId) continue;
    if (claim.exactIdentity?.exactEVSEKeys.some(key => keys.has(key)) ||
        claim.issuerEvidence?.evseKeys.some(key => keys.has(key))) return false;
    if ((!claim.operatorNames.length || claim.operatorNames.some(rival)) &&
        (claim.latitude === null || claim.longitude === null ||
          relevant({ latitude:claim.latitude, longitude:claim.longitude }))) return false;
  }
  return true;
}

const street = (value: string) => words(value).replace(/ ?str(?:asse)?(?= |$)/gu,"strasse");
const directions = (value: string) => words(value).split(" ").filter(t => /^(?:nord|ost|süd|west)$/u.test(t));

function samePlace(rows: Rows, site: Site, fullyKeyed: boolean) {
  if (site.repairedPostcode || !/^\d{5}$/u.test(site.postalCode) || !site.city || !site.address) return false;
  const first = rows[0]!;
  const samePin = rows.every(row => row.latitude === site.latitude && row.longitude === site.longitude);
  if (!fullyKeyed && !samePin && rows.some(row => row.number !== first.number)) return false;
  const number = site.address.toLowerCase().trim().match(/(?:^|\s)(\d+(?:[-/]\d+)?\s*[a-z]?)$/u)?.[1];
  return rows.every(row => {
    if (row.directional || row.locationReference.motorwayServiceArea || row.postal !== site.postalCode ||
        !row.street || !row.city || words(row.city) !== words(first.city) ||
        street(row.street) !== street(first.street) || !near(row,site,radius) ||
        !rows.every(other => near(row,other,radius))) return false;
    const side = directions(row.street + " " + row.name);
    if (new Set([...side, ...directions(site.address)]).size > 1) return false;
    // Distinct house numbers can be separate installations even on a single
    // street. A street spelling discrepancy needs independent pin evidence.
    if (fullyKeyed || samePin) return true;
    const official = words(row.number ?? "").replaceAll(" ","");
    if (official && official !== "0" && number && official !== words(number).replaceAll(" ","")) return false;
    return near(row,site,close) || (words(row.city) === words(site.city) &&
      street(row.street + " " + row.number) === street(site.address));
  });
}

function ccs(connectors: readonly GermanInventoryConnector[], power: number) {
  if (!connectors.length || !Number.isSafeInteger(power) || power <= 0 || power > 10_000 ||
      new Set(connectors.map(c => c.sourceValue)).size !== connectors.length ||
      connectors.some(c => !c.sourceValue || !Number.isSafeInteger(c.maximumPowerKW) || c.maximumPowerKW <= 0) ||
      Math.max(...connectors.map(c => c.maximumPowerKW)) !== power) return;
  const plug = connectors.find(c => c.sourceValue === registerCCS);
  if (plug && plug.maximumPowerKW !== power) return;
  return !!plug;
}

function matchesKey(row: PowerRegisterOutlet, site: Site, brand: Brand) {
  if (!row.key || !row.native || row.decision !== "exact" || row.providerKey !== row.key) return false;
  if (brand === "allego" && /^DEALLEGO\d{6}_[1-9]\d?$/u.test(row.native)) {
    return row.native.replace("_","") === row.key;
  }
  return relayEVSEKey(site.providerId, row.native) === row.key;
}

// Return EVSEs, never individual plugs. No assignment of anonymous physical
// positions is implied: a consumer can only use the group as a whole.
function inventory(rows: Rows, brand: Brand, site: Site) {
  const prefix = issuer(brand,site);
  if (!prefix || !site.points.length || site.points.length > maximumLocalSiteOutlets) return;
  const points = new Map<string,Point>();
  const ccsKeys = new Set<string>();
  for (const point of site.points) {
    if (point.circleKCabinet || "plenitudeCable" in point || !point.evseKey.startsWith(prefix) ||
        relayEVSEKey(site.providerId,point.evseKey) !== point.evseKey || points.has(point.evseKey)) return;
    const hasCCS = ccs(point.connectors ?? [{ sourceValue:point.connector,maximumPowerKW:point.powerKW }],point.powerKW);
    if (hasCCS === undefined) return;
    if (hasCCS) ccsKeys.add(point.evseKey);
    points.set(point.evseKey,point);
  }
  const claimed = new Set<string>();
  let anonymous = 0;
  let officialCount = 0;
  for (const row of rows) {
    const hasCCS = ccs(row.connectors,row.power);
    if (hasCCS === undefined) return;
    if (hasCCS) officialCount++;
    if (row.decision === "unresolved" && row.key === null && row.providerKey === null && row.native === null) {
      if (hasCCS) anonymous++;
      continue;
    }
    if (!matchesKey(row,site,brand) || !row.key || claimed.has(row.key) || !points.has(row.key) ||
        hasCCS !== ccsKeys.has(row.key)) return;
    claimed.add(row.key);
  }
  if (!officialCount || !samePlace(rows,site,anonymous === 0)) return;
  const selected = site.points.filter(p => ccsKeys.has(p.evseKey) && (anonymous || claimed.has(p.evseKey)));
  if (selected.length !== officialCount) return;
  const floor = Math.min(...selected.map(p => p.powerKW));
  if (anonymous && (site.points.some(p => !ccsKeys.has(p.evseKey) && p.powerKW >= floor) ||
      rows.some(r => r.power >= floor && !r.connectors.some(c => c.sourceValue === registerCCS)))) return;
  return selected;
}

function current(site: Site, nearby: GermanNearbySites) {
  const age = Date.parse(site.fetchedAt) - Date.parse(site.observedAt);
  return age >= 0 && age <= maximumStaticImportAgeMs && site.fetchedAt === nearby.fetchedAt &&
    site.observedAt === nearby.sourceRevisions[site.providerId] && /^[a-f0-9]{64}$/u.test(site.contentHash) &&
    /^[1-9]\d{0,18}$/u.test(site.locationId) && site.sourceUrl === relayBase + "/ocpi/3.0/locations/" + site.locationId;
}

function validReading(site: Site, reading: NormalizedAvailabilityObservation) {
  const ref = reading.sourceReference;
  return !ref.removed && !ref.conflictingObservations?.length && ref.providerId === site.providerId &&
    ref.sourceUrl === site.sourceUrl && ref.fetchedAt === site.fetchedAt && ref.observedAt === reading.observedAt &&
    Date.parse(reading.observedAt) <= Date.parse(site.fetchedAt) && ref.sourceRecordId === reading.nativeIdentity &&
    relayEVSEKey(site.providerId,reading.nativeIdentity) === reading.providerEVSEKey;
}

/** Reuse the complete bounded relay page, including its negative evidence.
 * The caller still checks register uniqueness, candidate scope and power. */
export async function alternatives(rows: Rows, brand: Brand, nearby: GermanNearbySites): Promise<readonly Alternative[]> {
  const first = rows[0];
  if (!first || rows.length > maximumLocalSiteOutlets || new Set(rows.map(r => r.id)).size !== rows.length ||
      researchBrand(first.operator) !== brand || rows.some(row => row.operator !== first.operator ||
        row.sourceReference.providerId !== register.id || row.locationReference.providerId !== register.id ||
        row.sourceReference.confirmedAlternateCableKey || row.sourceReference.plenitudeCableKeys)) return [];
  const matches = nearby.siteInventories.flatMap(site => {
    if (!current(site,nearby)) return [];
    const points = inventory(rows,brand,site);
    return points ? [{site,points}] : [];
  });
  if (matches.length !== 1) return [];
  const {site,points} = matches[0]!;
  if (!isolated(rows,site,nearby)) return [];
  const readings = await nearby.observations(site.providerId,site.locationId,site.contentHash);
  const byKey = new Map(readings.map(r => [r.providerEVSEKey,r]));
  if (byKey.size !== readings.length) return [];
  const outlets: Alternative["outlets"][number][] = [];
  for (const point of points) {
    const observation = byKey.get(point.evseKey);
    if (!observation || !validReading(site,observation)) return [];
    if (brand === "allego" && rows.some(r => r.key === point.evseKey && r.native?.includes("_")) &&
        observation.nativeIdentity !== point.evseKey) return [];
    const {state,observedAt} = observation;
    outlets.push({ powerKW:point.powerKW, observedAt,
      state:state === "available" || state === "unknown" ? state : "unavailable" });
  }
  const {address,city,postalCode,operatorName,providerId,locationId,sourceUrl,contentHash,fetchedAt} = site;
  const meters = Math.ceil(Math.max(...rows.map(row => geodesicDistanceMeters(row,site))));
  return [{address,city,postalCode,meters,operator:operatorName,providerId,locationId,sourceUrl,contentHash,fetchedAt,outlets}];
}
