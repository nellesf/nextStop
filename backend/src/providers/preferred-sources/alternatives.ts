import { registerCCS } from "../../domain/ccs-accessory.js";
import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { dedicatedGermanOperatorLabels } from "../../domain/german-operator-labels.js";
import { germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius,
  type GermanSiteInventory, type NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { fitsRegister, maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { namesCarriageway, near, potentiallySameOperator, words } from "../../domain/motorway-operator-neighbours.js";
import { siteReadingKeys } from "../../domain/partial-inventory.js";
import { researchBrand } from "../../domain/research-brands.js";
import { germanRetailBrands } from "../mobilithek/german-retail-brands.js";
import type { GermanNearbySites } from "../mobilithek/nearby-sites.js";
import { relayEVSEKey } from "../mobilithek/observations.js";
import { maximumStaticImportAgeMs } from "../mobilithek/site-inventories.js";
import { relayBase } from "../mobilithek/sources.js";
import { ccs, evidenceOperator, registerEVSEs, registerScope, type PublicEVSE } from "./public-evses.js";
import { capacityGroups } from "./capacity.js";
import { motorwayEvidence, motorwayPoints, replacementGroup, type ReviewGroup } from "./review-groups.js";
import { normalized } from "./shared-page.js";
import type { ResearchSite } from "./types.js";

export { registerEVSEs };

export interface Alternative {
  /** One verified civic address and its register alias, for the worker only. */
  readonly namedSite?: {readonly street:string; readonly houseNumber:string; readonly serviceArea:string};
  readonly reviewGroup?: ReviewGroup;
  readonly reviewFloor?: number;
  /** Internal membership proof, never included in the model request. */
  readonly registerIndices?: readonly number[];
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
    readonly evseId?: string;
    readonly powerKW: number;
    readonly state: "available" | "unavailable" | "unknown";
    /** A catalogued EVSE with no status row has no observation time. */
    readonly observedAt?: string;
  }[];
}

export interface IdentityEvidence extends Omit<Alternative,"outlets"> {
  readonly selectable: false;
  readonly outlets: readonly (PublicEVSE & {
    readonly state: "available" | "unavailable" | "unknown";
    readonly observedAt?: string;
  })[];
}

type Brand = ResearchSite["brand"];
type Site = GermanSiteInventory;
type Point = Site["points"][number];
type Rows = readonly PowerRegisterOutlet[];
type Match = Pick<Alternative,"reviewGroup"|"namedSite"> & {site:Site; points:readonly Point[]};

// Brand alone is not evidence. The relay catalogue checks both parties for
// retail publications before assigning their German legal operator names.
function issuer(brand: Brand, site: Site) {
  const dedicated = dedicatedGermanOperatorLabels.find(rule => researchBrand(rule.registered) === brand);
  if (dedicated) return site.providerId === dedicated.provider && site.operatorName === dedicated.label
    ? dedicated.issuer : undefined;
  if (site.providerId !== "ionity_ecomovement") return;
  if (brand === "ionity" && site.operatorName === "IONITY") return "DEIOYE";
  if (brand === "allego" && site.operatorName === "Allego") return "DEALLEGO";
  if (brand !== "aral" && brand !== "shell") return;
  return germanRetailBrands.find(rule => researchBrand(rule.legalOperator) === brand &&
    site.operatorName === rule.legalOperator && site.nativeSiteId.startsWith(rule.brand + "-"))?.issuer;
}

function isolated(rows: Rows, site: Site, nearby: GermanNearbySites, separated?: ReadonlySet<Site>) {
  const keys = siteReadingKeys(site);
  const relevant = (pin: GeographicCoordinate) => near(pin,site,radius) || rows.some(r => near(pin,r,radius));
  const retail = germanRetailBrands.find(rule => rule.legalOperator === site.operatorName);
  const rival = (name: string) => potentiallySameOperator(name,rows[0]!.operator) ||
    potentiallySameOperator(name,site.operatorName) || (retail && potentiallySameOperator(name,retail.brand));
  for (const other of nearby.siteInventories) {
    if (other === site) continue;
    if (other.locationId === site.locationId || (!separated?.has(other) && relevant(other) && rival(other.operatorName)) ||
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

// A hyphenated district can corroborate an otherwise identical civic address
// for model review. Require every CCS position, including the slowest group.
// Never rewrite either locality or relax the direct API shortcut.
function districtInventory(rows: Rows, site: Site) {
  const first=rows[0]!;
  const a=first.city.trim().toLowerCase(), b=site.city.trim().toLowerCase();
  const suffix=a.startsWith(b+"-") ? a.slice(b.length+1) : b.startsWith(a+"-") ? b.slice(a.length+1) : "";
  if (!a || !b || !/^\p{L}{2,}$/u.test(suffix) || /^(?:nord|süd|ost|west|(?:nord|süd)(?:ost|west))$/u.test(suffix) ||
      !/^[1-9]\d*[a-z]?$/iu.test(first.number) || site.points.length!==rows.length ||
      site.points.some(p=>p.connector!==registerCCS) || rows.some(r=>r.city!==first.city ||
        r.number!==first.number || r.sourceReference.motorwayServiceArea || r.connectors.length!==1 ||
        r.connectors[0]?.sourceValue!==registerCCS || directions(r.street+" "+r.name).length ||
        (r.key!==null && !site.points.some(p=>p.evseKey===r.key && p.powerKW===r.power)))) return false;
  const powers=site.points.map(p=>p.powerKW).sort((x,y)=>x-y);
  return rows.map(r=>r.power).sort((x,y)=>x-y).every((kw,i)=>kw===powers[i]);
}

function samePlace(rows: Rows, site: Site, fullyKeyed: boolean, complete=false) {
  if (site.repairedPostcode || !/^\d{5}$/u.test(site.postalCode) || !site.city || !site.address) return false;
  const first = rows[0]!;
  const civicTown = words(first.city)===words(site.city) || (complete && !fullyKeyed && districtInventory(rows,site));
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
    return near(row,site,close) || (civicTown &&
      street(row.street + " " + row.number) === street(site.address));
  });
}

function matchesKey(row: PowerRegisterOutlet, site: Site, brand: Brand) {
  if (!row.key || !row.native || row.decision !== "exact" || row.providerKey !== row.key) return false;
  if (brand === "allego" && /^DEALLEGO\d{6}_[1-9]\d?$/u.test(row.native)) {
    return row.native.replace("_","") === row.key;
  }
  return relayEVSEKey(site.providerId, row.native) === row.key;
}

// Mirror named_site_anchors for a complete, isolated CCS inventory. A zero
// house number is a site label only when the numbered installations pin it
// to this publication with at least two distinct public identities. No
// anonymous register position acquires an ID from the order of the rows.
function namedSiteAddress(rows: Rows, site: Site): Alternative["namedSite"] {
  const anchors = rows.filter(r=>r.number!=="0");
  const first = anchors[0];
  if (!first || anchors.length<2 || anchors.length===rows.length || !first.street ||
      !/^[1-9]\d*[a-z]?$/iu.test(first.number) || !words(first.name) ||
      words(first.name)===words(first.operator) || !namesCarriageway(site.address,first.name) ||
      site.repairedPostcode || !/^\d{5}$/u.test(site.postalCode) || !site.city ||
      rows.length!==site.points.length || registerEVSEs(rows).length!==anchors.length) return;
  const retailName = germanRetailBrands.find(rule=>rule.legalOperator===site.operatorName)?.registerDisplayName;
  const name = normalized(first.name);
  const sides = new Set(directions(site.address));
  for (const row of rows) {
    if (row.directional || row.postal!==site.postalCode || normalized(row.city)!==normalized(site.city) ||
        (retailName && normalized(row.name)!==normalized(retailName)) ||
        !row.sourceReference.sourceRecordId || row.sourceReference.sourceRecordId!==row.locationReference.sourceRecordId ||
        row.sourceReference.eroundMeteredPair || !near(row,site,radius) || !rows.every(other=>near(row,other,radius))) return;
    for (const side of directions(row.name+" "+row.street)) sides.add(side);
    if (row.number==="0") {
      if (row.key!==null || normalized(row.street)!==name) return;
    } else if (!row.key || row.street!==first.street || row.number!==first.number ||
        normalized(row.name)!==name) return;
  }
  if (sides.size>1 || !fitsRegister(rows,site)) return;
  return {street:first.street,houseNumber:first.number,serviceArea:first.name};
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
  if (!officialCount) return;
  const namedSite = anonymous && officialCount===rows.length ? namedSiteAddress(rows,site) : undefined;
  if (!namedSite && !samePlace(rows,site,anonymous === 0,true)) return;
  const selected = site.points.filter(p => ccsKeys.has(p.evseKey) && (anonymous || claimed.has(p.evseKey)));
  if (selected.length !== officialCount) return;
  const floor = Math.min(...selected.map(p => p.powerKW));
  if (anonymous && (site.points.some(p => !ccsKeys.has(p.evseKey) && p.powerKW >= floor) ||
      rows.some(r => r.power >= floor && !r.connectors.some(c => c.sourceValue === registerCCS)))) return;
  return {points:selected,...(namedSite && {namedSite})};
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

function details(rows: Rows, site: Site) {
  const {address,city,postalCode,operatorName,providerId,locationId,sourceUrl,contentHash,fetchedAt} = site;
  const meters = Math.ceil(Math.max(...rows.map(row => geodesicDistanceMeters(row,site))));
  return {address,city,postalCode,meters,operator:operatorName,providerId,locationId,sourceUrl,contentHash,fetchedAt};
}

// A separately published CHAdeMO cable may share an anonymous CCS bay.
// Apply the same veto as the power worker before offering any API count
// or base for a partial web correction. Keep IDs and blocked states.
function uncertainAuxiliary(rows: Rows, site: Site, byKey: ReadonlyMap<string,NormalizedAvailabilityObservation>) {
  return rows.some(r=>r.key===null && r.native===null) && site.points.some(p=>{
    if (p.connector!=="DC CHAdeMO" && !(p.connectors?.some(c=>c.sourceValue==="DC CHAdeMO") &&
        !p.connectors.some(c=>c.sourceValue===registerCCS))) return false;
    const reading=byKey.get(p.evseKey);
    return !reading || !validReading(site,reading) ||
      (reading.state!=="available" && reading.state!=="out_of_service");
  });
}

function reported(observation: NormalizedAvailabilityObservation, uncertain: boolean) {
  const {state,observedAt} = observation;
  if (uncertain && state==="available") return {state:"unknown"} as const;
  return {state:state === "available" || state === "unknown" ? state : "unavailable", observedAt} as const;
}

async function correctedCapacity(rows: Rows, brand: Brand, nearby: GermanNearbySites) {
  const groups=capacityGroups(rows,brand,nearby.siteInventories.filter(site=>{
    if (!current(site,nearby)) return false;
    const prefix=issuer(brand,site);
    return prefix ? site.points.every(p=>p.evseKey.startsWith(prefix)) :
      brand==="jet" && site.operatorName===rows[0]!.operator;
  }));
  if (!groups) return [];
  const separated=new Set(groups.map(g=>g.site));
  if (groups.some(g=>!isolated(g.rows,g.site,nearby,separated))) return [];
  const result: Alternative[]=[];
  for (const {site,points,rows:group,registerIndices} of groups) {
    const readings=await nearby.observations(site.providerId,site.locationId,site.contentHash);
    const byKey=new Map(readings.map(r=>[r.providerEVSEKey,r]));
    if (byKey.size!==readings.length || readings.some(r=>!site.points.some(p=>p.evseKey===r.providerEVSEKey))) return [];
    const outlets: Alternative["outlets"][number][]=[];
    for (const {evseKey,powerKW} of points) {
      const row=byKey.get(evseKey);
      if (!row || row.state==="unknown" || !validReading(site,row) ||
          (brand==="allego" && group.some(r=>r.key===evseKey && r.native?.includes("_")) &&
            row.nativeIdentity!==evseKey)) return [];
      outlets.push({evseId:evseKey,powerKW,...reported(row,false)});
    }
    result.push({...details(group,site),reviewGroup:"capacity",registerIndices,outlets});
  }
  return result;
}

/** Reuse the complete bounded relay page, including its negative evidence.
 * The caller still checks register uniqueness, candidate scope and power. */
export async function alternatives(rows: Rows, brand: Brand, nearby: GermanNearbySites): Promise<readonly Alternative[]> {
  if (!registerScope(rows) || researchBrand(rows[0]!.operator) !== brand || rows.some(row =>
        row.sourceReference.confirmedAlternateCableKey || row.sourceReference.plenitudeCableKeys)) return [];
  const side=motorwayEvidence(rows);
  if (!side) {
    const correction=await correctedCapacity(rows,brand,nearby);
    if (correction.length) return correction;
  }
  const matches: Match[] = [];
  for (const site of nearby.siteInventories) {
    if (!current(site,nearby)) continue;
    if (side) {
      const points=motorwayPoints(rows,site,nearby,s=>current(s,nearby),s=>issuer(brand,s));
      if (points) matches.push({site,points,reviewGroup:"motorway"});
      continue;
    }
    const equipment=inventory(rows,brand,site);
    if (equipment) {
      matches.push({site,...equipment});
      continue;
    }
    const prefix=issuer(brand,site);
    if (prefix ? !site.points.every(p=>p.evseKey.startsWith(prefix)) :
        !evidenceOperator(rows[0]!.operator,brand,site)) continue;
    const reviewGroup=replacementGroup(rows,site,nearby);
    if (reviewGroup) matches.push({site,points:site.points,reviewGroup});
  }
  if (matches.length !== 1) return [];
  const {site,points,reviewGroup,namedSite} = matches[0]!;
  if (!isolated(rows,site,nearby)) return [];
  const readings = await nearby.observations(site.providerId,site.locationId,site.contentHash);
  const byKey = new Map(readings.map(r => [r.providerEVSEKey,r]));
  if (byKey.size !== readings.length ||
      (namedSite && readings.some(r=>!points.some(p=>p.evseKey===r.providerEVSEKey)))) return [];
  const uncertain=uncertainAuxiliary(rows,site,byKey);
  const outlets: Alternative["outlets"][number][] = [];
  for (const point of points) {
    const observation = byKey.get(point.evseKey);
    if (reviewGroup && (!observation || observation.state==="unknown" ||
        (uncertain && observation.state==="available"))) return [];
    // Anonymous positions need the independently checked complete inventory
    // to apply an individual web correction. A vacancy in the status feed
    // supplies neither a timestamp nor a selectable state.
    if (!observation && rows.some(r=>r.key===null) && readings.length>0) {
      outlets.push({evseId:point.evseKey,powerKW:point.powerKW,state:"unknown"});
      continue;
    }
    if (!observation || !validReading(site,observation)) return [];
    if (brand === "allego" && rows.some(r => r.key === point.evseKey && r.native?.includes("_")) &&
        observation.nativeIdentity !== point.evseKey) return [];
    outlets.push({ evseId:point.evseKey, powerKW:point.powerKW, ...reported(observation,uncertain) });
  }
  return [{...details(rows,site),outlets,...(reviewGroup && {reviewGroup}),...(namedSite && {namedSite}),
    ...(side && {reviewFloor:side.floor})}];
}

// Unlike a selectable inventory, this is a list of the source's own public
// CCS identities. Do not assign any of them to an anonymous register row.
function publicPoints(rows: Rows, site: Site, brand: Brand, ids: ReadonlySet<string>) {
  if (!site.points.length || site.points.length > maximumLocalSiteOutlets) return;
  const prefix = issuer(brand,site);
  if (prefix ? !site.points.every(p => p.evseKey.startsWith(prefix)) :
      !evidenceOperator(rows[0]!.operator,brand,site)) return;
  const keys = new Set<string>();
  const points: Point[] = [];
  for (const point of site.points) {
    if (keys.has(point.evseKey) || relayEVSEKey(site.providerId,point.evseKey) !== point.evseKey) return;
    keys.add(point.evseKey);
    const sourceValue = point.connector ?? point.circleKCabinet?.connector;
    const hasCCS = ccs(point.connectors ?? (sourceValue ? [{sourceValue,maximumPowerKW:point.powerKW}] : []),point.powerKW);
    if (hasCCS === undefined) return;
    if (hasCCS) points.push(point);
  }
  const shared = points.filter(p => ids.has(p.evseKey));
  if (ids.size && !shared.length) return;
  if (!samePlace(rows,site,shared.length === rows.length)) return;
  // When either list is incomplete, an identity that disagrees cannot
  // corroborate the missing one. Supply only their unambiguous intersection.
  return shared.length < ids.size ? shared : points;
}

/** Source-only evidence for follow-up research. It cannot certify a site
 * count, a new kW threshold, or a status for another public identity.
 * The supplied page already contains both metadata and observations. */
export async function identityEvidence(rows: Rows, brand: Brand, nearby: GermanNearbySites): Promise<readonly IdentityEvidence[]> {
  if (!registerScope(rows)) return [];
  if (researchBrand(rows[0]!.operator) !== brand) return [];
  const ids = new Set(registerEVSEs(rows).map(r => r.evseId));
  if (rows.some(r => r.key !== null && !ids.has(r.key))) return [];
  const matches = nearby.siteInventories.flatMap(site => {
    if (!current(site,nearby)) return [];
    const points = publicPoints(rows,site,brand,ids);
    return points?.length ? [{site,points}] : [];
  });
  if (matches.length !== 1) return [];
  const {site,points} = matches[0]!;
  if (!isolated(rows,site,nearby)) return [];
  const readings = await nearby.observations(site.providerId,site.locationId,site.contentHash);
  const byKey = new Map(readings.map(r => [r.providerEVSEKey,r]));
  if (byKey.size !== readings.length) return [];
  const uncertain=uncertainAuxiliary(rows,site,byKey);
  const outlets: IdentityEvidence["outlets"][number][] = [];
  for (const point of points) {
    const evseId = point.evseKey;
    const observation = byKey.get(evseId);
    if (observation && (!validReading(site,observation) || (brand === "allego" &&
        rows.some(r => r.key === evseId && r.native?.includes("_")) && observation.nativeIdentity !== evseId))) return [];
    outlets.push({ evseId, powerKW:point.powerKW, ...(observation ? reported(observation,uncertain) : { state:"unknown" }) });
  }
  return [{...details(rows,site),selectable:false,outlets}];
}
