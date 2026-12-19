import type { GeographicCoordinate } from "./geodesy.js";
import { ccsAccessoryFloor } from "./ccs-accessory.js";
import { dedicatedGermanOperatorLabels } from "./german-operator-labels.js";
import {
  germanCrossPostcodeMatchRadiusMeters, germanLiveSiteMatchRadiusMeters as radius,
  type GermanGeographicClaim, type GermanInventoryConnector,
  type GermanSiteInventory,
} from "./live-provider.js";
import { near, party, potentiallySameOperator, words } from "./motorway-operator-neighbours.js";

export const maximumLocalSiteOutlets = 256;
type LocalClaim = GermanGeographicClaim & { readonly providerId: string };

export interface RegisterOutlet extends GeographicCoordinate {
  readonly id: string;
  readonly location: string;
  readonly operator: string;
  readonly name: string;
  readonly postal: string;
  readonly city: string;
  readonly street: string;
  readonly number: string;
  readonly power: number;
  readonly connectors: readonly GermanInventoryConnector[];
  readonly key: string | null;
  readonly native: string | null;
  readonly decision: string;
}

const text = (value: string) => value.toLowerCase().replaceAll("ß","ss").trim().replace(/\s+/gu," ");
const address = (value: string) => text(value).replace(/^(\d+[a-z]?) ([^\d].*)$/u,"$2 $1")
  .replace(/str\.(?= \d)/u,"strasse").replace(/ (\d+) ([a-z])$/u," $1$2");

const legalName = (name:string) => party(name).replace(/ (deutschland|germany)$/u,"");
const registerAddress = (row:RegisterOutlet) => address(row.street+" "+row.number);

function agrees(row: RegisterOutlet, site: GermanSiteInventory) {
  const dedicated = dedicatedGermanOperatorLabels.find(rule => rule.registered === row.operator && rule.provider === site.providerId);
  const place = row.postal === site.postalCode
    ? !!row.street && !!row.number && row.number !== "0" && !!row.city && text(row.city) === text(site.city) &&
      registerAddress(row) === address(site.address) && near(row,site,radius)
    : !site.repairedPostcode && !!row.city && !!row.street && !!row.number &&
      /^\d{5}$/u.test(row.postal) && /^\d{5}$/u.test(site.postalCode) &&
      near(row,site,germanCrossPostcodeMatchRadiusMeters);
  return place && !["","unbekannt","unknown"].includes(legalName(row.operator)) &&
    (legalName(row.operator) === legalName(site.operatorName) || (dedicated && words(site.operatorName) === words(dedicated.label) &&
      site.points.every(p => p.evseKey.startsWith(dedicated.issuer))));
}

// Do not combine different register sites even when their pins coincide.
function sameSite(rows: readonly RegisterOutlet[], site: GermanSiteInventory) {
  const first = rows[0];
  return first && rows.every(row => agrees(row,site) && row.operator === first.operator &&
    row.postal === first.postal && text(row.city) === text(first.city) && registerAddress(row) === registerAddress(first));
}

function publishedConnectors(point: GermanSiteInventory["points"][number]) {
  return point.connectors ?? (point.connector ? [{sourceValue:point.connector,maximumPowerKW:point.powerKW}] : []);
}

function sameEquipment(row: RegisterOutlet, point: GermanSiteInventory["points"][number]) {
  if (row.power !== point.powerKW || point.circleKCabinet || ("plenitudeCable" in point && point.plenitudeCable) ||
      ("shellCabinet" in point && point.shellCabinet)) return false;
  const source = publishedConnectors(point);
  const standards = (c: readonly GermanInventoryConnector[]) => c.map(v=>v.sourceValue).sort().join("|");
  return standards(source) === standards(row.connectors) && source.some(a=>a.maximumPowerKW===row.power &&
    row.connectors.some(b=>a.sourceValue===b.sourceValue && b.maximumPowerKW===row.power));
}

// A row can share its maximum on either cable while a later row only fits
// one of them. Reassign earlier choices along augmenting paths. Each attempt
// visits each outlet at most once, bounded by the site limit.
function coversAnonymous(rows: readonly RegisterOutlet[], points: GermanSiteInventory["points"]) {
  const choices = rows.map(row => points.flatMap((point, index) => sameEquipment(row, point) ? [index] : []));
  const assigned = new Map<number, number>();
  function place(row: number, visited: Set<number>): boolean {
    for (const point of choices[row]!) {
      if (visited.has(point)) continue;
      visited.add(point);
      const owner = assigned.get(point);
      if (owner === undefined || place(owner, visited)) {
        assigned.set(point, row);
        return true;
      }
    }
    return false;
  }
  return choices.every((_, row) => place(row, new Set()));
}

// Anonymous outlets prove only a complete power group, never a particular
// assignment. Match identified points first. No cable or issuer substitutions.
export function provesLocalSite(rows: readonly RegisterOutlet[], site: GermanSiteInventory) {
  if (!rows.length || rows.length > maximumLocalSiteOutlets || rows.length !== site.points.length ||
    new Set(rows.map(row => row.id)).size !== rows.length || !sameSite(rows, site)) return false;
  const remaining = new Map(site.points.map(p=>[p.evseKey,p]));
  if (remaining.size!==rows.length) return false;
  for (const row of rows) {
    if (row.key===null && row.native===null && row.decision==="unresolved") continue;
    if (!row.key || !row.native || row.decision!=="exact" || !/^[a-z0-9*]+$/iu.test(row.native) ||
        row.native.replaceAll("*","").toUpperCase()!==row.key) return false;
    const point = remaining.get(row.key);
    if (!point || !sameEquipment(row,point)) return false;
    remaining.delete(row.key);
  }
  return coversAnonymous(rows.filter(row => row.key === null), [...remaining.values()]);
}

// A discovery worker receives no user filter. Prove a contiguous set of
// upper ratings and let the API compare the excluded boundary to the signed
// request. Even a lower group may veto the proof through an identity conflict.
export function provenPowerFloor(rows: readonly RegisterOutlet[], site: GermanSiteInventory): number | undefined {
  if (provesLocalSite(rows, site)) return 0;
  if (!rows.length || rows.length > maximumLocalSiteOutlets || site.points.length > maximumLocalSiteOutlets ||
      new Set(rows.map(r => r.id)).size !== rows.length || !sameSite(rows, site)) return;
  const source = new Map(site.points.map(p => [p.evseKey, p]));
  const claimed = new Set<string>();
  if (source.size !== site.points.length || site.points.some(p => p.circleKCabinet || "plenitudeCable" in p || "shellCabinet" in p)) return;
  let floor = 0;
  for (const row of rows) {
    if (row.key === null && row.native === null && row.decision === "unresolved") continue;
    const point = row.key && source.get(row.key);
    if (!point || claimed.has(point.evseKey) || !row.native || row.decision !== "exact" ||
        !/^[a-z0-9*]+$/iu.test(row.native) || row.native.replaceAll("*","").toUpperCase() !== row.key ||
        row.power !== point.powerKW) return;
    if (!sameEquipment(row,point)) {
      const registerFloor = ccsAccessoryFloor(row.connectors,row.power);
      const publishedFloor = ccsAccessoryFloor(publishedConnectors(point),point.powerKW);
      if (registerFloor === undefined || publishedFloor === undefined) return;
      floor = Math.max(floor,registerFloor,publishedFloor);
    }
    claimed.add(point.evseKey);
  }
  const byPower = Map.groupBy(rows, r => r.power);
  const published = Map.groupBy(site.points, p => p.powerKW);
  const ratings = [...new Set([...byPower.keys(), ...published.keys()])].sort((a,b) => b-a);
  for (const power of ratings) {
    if (power <= floor) break;
    const group = byPower.get(power) ?? [];
    const points = published.get(power) ?? [];
    const limits = [
      ...group.map(r => ccsAccessoryFloor(r.connectors,power)),
      ...points.map(p => ccsAccessoryFloor(publishedConnectors(p),power)),
    ];
    if (group.length !== points.length || limits.some(v => v === undefined) ||
        (group.some(r => r.connectors.length > 1) && site.points.some(p => p.connector === "DC CHAdeMO"))) {
      return power === ratings[0] ? undefined : power;
    }
    for (const limit of limits) floor = Math.max(floor,limit!);
  }
  return floor || undefined;
}

export function uniqueLocalSite(anchor: RegisterOutlet, rows: readonly RegisterOutlet[],
  sites: readonly GermanSiteInventory[], claims: readonly LocalClaim[]) {
  const matches = sites.filter(site=>provenPowerFloor(rows,site)!==undefined);
  const site = matches[0];
  if (!site || matches.length!==1) return;
  const keys = new Set(site.points.map(p=>p.evseKey));
  const relevant = (pin: GeographicCoordinate)=>near(anchor,pin,radius) || near(site,pin,radius);
  const competitor = (name:string)=>potentiallySameOperator(name,anchor.operator) || potentiallySameOperator(name,site.operatorName);
  if (sites.some(other=>other!==site && ((relevant(other) && competitor(other.operatorName)) ||
    other.points.some(point=>keys.has(point.evseKey))))) return;
  for (const claim of claims) {
    if (claim.providerId === site.providerId && claim.locationId === site.locationId) continue;
    if (claim.exactIdentity?.exactEVSEKeys.some(key => keys.has(key)) ||
        claim.issuerEvidence?.evseKeys.some(key => keys.has(key))) return;
    if ((claim.latitude === null || claim.longitude === null ||
        relevant({ latitude: claim.latitude, longitude: claim.longitude })) &&
        (!claim.operatorNames.length || claim.operatorNames.some(competitor))) return;
  }
  return site;
}
