import { directOperator } from "./direct-site.js";
import { registerCCS } from "./ccs-accessory.js";
import { normalizeOICPEVSEIdentity } from "./evse-identity.js";
import { dedicatedGermanOperatorLabels } from "./german-operator-labels.js";
import type { GeographicCoordinate as Pin } from "./geodesy.js";
import { germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius } from "./live-provider.js";
import { maximumLocalSiteOutlets, provesLocalSite, type RegisterOutlet } from "./local-site-proof.js";
import {
  near, potentiallySameOperator, words, type MotorwayClaim as Claim, type MotorwayOperatorInventory as Site,
} from "./motorway-operator-neighbours.js";
import type { NormalizedChargingLocation as Location, NormalizedChargingPoint as Point } from "./normalized-charging.js";
import { siteReadingKeys } from "./partial-inventory.js";
import type { OperatorPowerSite } from "./operator-power.js";

// In Germany one hundredth of a degree exceeds both proof radii. Always
// check distances on the ellipsoid, including across adjacent cell edges.
function neighbourhood<T>(items: readonly T[], pin: (item:T) => Pin | null) {
  const grid = new Map<number, T[]>(), unlocated: T[] = [];
  const cell = (p: Pin) => Math.floor(p.latitude * 100) * 10000 + Math.floor(p.longitude * 100);
  for (const item of items) {
    const p = pin(item);
    if (!p) { unlocated.push(item); continue; }
    const key = cell(p);
    const group = grid.get(key);
    if (group) group.push(item);
    else grid.set(key,[item]);
  }
  return (center: Pin) => {
    const result = [...unlocated];
    for (const dy of [-10000,0,10000]) for (const dx of [-1,0,1]) {
      const bucket = grid.get(cell(center)+dy+dx);
      if (bucket) result.push(...bucket);
    }
    return result;
  };
}

// Callers must establish isolation separately, either from a full catalogue
// or from a complete neighbourhood plus retained register and source claims.
export function correctedGroup(site: Site, group: Location[], register: string, exact: ReadonlyMap<string,Point>) {
  const initial = group[0];
  const direct = directOperator(site.providerId,site.operatorName);
  // Only a complete, homogeneous issuer inventory can disambiguate a single
  // register pin at the same civic address outside the ordinary 50 m radius.
  const extended = initial && direct && direct.registered === initial.operatorName &&
    group.some(l => l.chargingPoints.some(p => p.maximumPowerKW === site.points[0]?.powerKW)) &&
    group.every(l => l.coordinate.latitude === initial.coordinate.latitude &&
      l.coordinate.longitude === initial.coordinate.longitude &&
      l.chargingPoints.every(p => p.identityDecision === "unresolved")) &&
    site.points.every(p => p.evseKey.startsWith(direct.issuer) && p.powerKW === site.points[0]?.powerKW);
  if (!initial || group.some(l => l.operatorName !== initial.operatorName || !l.active ||
      l.address.postalCode !== site.postalCode || !near(l.coordinate,site,extended ? radius : close) ||
      l.sourceReference.confirmedOperatorInventory || l.motorwayAnchor || l.motorwaySide ||
      l.sourceReference.motorwayServiceArea || !l.chargingPoints.length)) return;
  const rows: RegisterOutlet[] = [];
  const remaining = new Map(site.points.map(p=>[p.evseKey,p]));
  const anonymous: Point[] = [];
  for (const location of group) for (const original of location.chargingPoints) {
    const point = exact.get(original.id) ?? original;
    const ref = point.sourceReference;
    if (ref.providerId !== register || ref.sourceRecordId !== location.sourceReference.sourceRecordId ||
        !(Date.parse(ref.observedAt) <= Date.parse(site.observedAt)) ||
        ref.confirmedAlternateCableKey || ref.eroundMeteredPair || ref.plenitudeCableKeys ||
        ref.confirmedOperatorInventory || ref.operatorSitePower || point.connectors.length !== 1 ||
        point.connectors[0]?.sourceValue !== registerCCS || point.connectors[0].maximumPowerKW !== point.maximumPowerKW) return;
    if (point.identityDecision === "exact") {
      const key = point.canonicalEVSEIdentity;
      if (!key || point.providerEVSEKey !== key || !remaining.delete(key)) return;
    } else {
      if (point.nativeIdentity || point.canonicalEVSEIdentity || point.providerEVSEKey) return;
      anonymous.push(point);
    }
    const a = location.address;
    rows.push({ id:point.id, location:location.id, operator:location.operatorName, name:location.name,
      ...location.coordinate, postal:a.postalCode ?? "", city:a.city ?? "", street:a.street ?? "", number:a.houseNumber ?? "",
      key:point.canonicalEVSEIdentity ?? null, native:point.nativeIdentity ?? null, decision:point.identityDecision,
      power:point.maximumPowerKW, connectors:[{sourceValue:registerCCS,maximumPowerKW:point.maximumPowerKW}] });
  }
  if (!anonymous.length || anonymous.length !== remaining.size || rows.length !== site.points.length) return;

  // Cancel complete identical rating groups. Never split a register group
  // or choose between two possible new ratings by position in a file.
  const source = Map.groupBy(remaining.values(),p=>p.powerKW);
  const old = Map.groupBy(anonymous,p=>p.maximumPowerKW);
  for (const [kw,points] of old) {
    const count = source.get(kw)?.length ?? 0;
    if (!count) continue;
    if (count < points.length) return;
    old.delete(kw);
    if (count === points.length) source.delete(kw);
  }
  const [power] = source.keys();
  if (source.size !== 1 || !power || !old.size) return;
  const connectors = [{sourceValue:registerCCS,maximumPowerKW:power}];
  const changed = [...old.values()].flat();
  const ids = new Set(changed.map(p=>p.id));
  const candidate = rows.map(r => ids.has(r.id) ? {...r,power,connectors} : r);
  if (!provesLocalSite(candidate,site)) return;
  return changed.map(point => ({ ...point, connectors, maximumPowerKW:power,
    sourceReference:{...point.sourceReference,operatorSitePower:{
      providerId:site.providerId,sourceRecordId:site.locationId,sourceUrl:site.sourceUrl,contentHash:site.contentHash,
      observedAt:site.observedAt,fetchedAt:site.fetchedAt,qualityTier:"operator" as const,siteCount:rows.length,
      originalPowerKW:point.maximumPowerKW,originalConnectors:point.connectors,maximumPowerKW:power,
    }} }));
}

/** Correct a complete group only. The availability query must still re-prove
 * the membership against the current site and obtain a fresh status. */
export function resolveOperatorSitePower(locations: readonly Location[], inputs: readonly (Site | OperatorPowerSite)[],
  claims: readonly Claim[], excluded: ReadonlySet<string>, register: string, now: Date, exact: ReadonlyMap<string,Point>) {
  const sites = inputs.filter((s):s is Site => s.providerId !== "eround");
  const edits = new Map<string,Point>();
  if (!sites.some(s=>s.geographicUnique && s.hasNeighbourhoodReceipt)) return edits;
  const registerNear = neighbourhood(locations.filter(l=>l.sourceReference.providerId===register),l=>l.coordinate);
  const otherSites = neighbourhood(sites,s=>s);
  const otherClaims = neighbourhood(claims,c=>c.latitude===null || c.longitude===null ? null :
    {latitude:c.latitude,longitude:c.longitude});
  const registered = new Map<string,string>();
  const seen = new Set<string>(), blocked = new Set(excluded);
  for (const l of locations) for (const p of l.chargingPoints) {
    const key = p.canonicalEVSEIdentity ?? p.providerEVSEKey;
    if (!key) continue;
    if (registered.has(key)) blocked.add(key);
    registered.set(key,p.id);
  }
  for (const s of inputs) for (const key of s.providerId==="eround" ? s.points.map(p=>p.evseKey) : siteReadingKeys(s)) {
    if (seen.has(key)) blocked.add(key);
    seen.add(key);
  }
  for (const s of sites) {
    if (!s.geographicUnique || !s.hasNeighbourhoodReceipt || s.repairedPostcode || !/^\d{5}$/u.test(s.postalCode) ||
        !/^[a-f0-9]{64}$/u.test(s.contentHash) || !s.sourceUrl.startsWith("https://") ||
        !(Date.parse(s.observedAt)<=Date.parse(s.fetchedAt) && Date.parse(s.fetchedAt)<=+now) ||
        !s.points.length || s.points.length>maximumLocalSiteOutlets || new Set(s.points.map(p=>p.evseKey)).size!==s.points.length ||
        s.points.some(p=>blocked.has(p.evseKey) || normalizeOICPEVSEIdentity(p.evseKey)!==p.evseKey ||
          !Number.isSafeInteger(p.powerKW) || p.powerKW<=0 || p.powerKW>10000 ||
          p.connector!==registerCCS || p.circleKCabinet || "plenitudeCable" in p || "shellCabinet" in p)) continue;
    const nearby = registerNear(s);
    const alias = dedicatedGermanOperatorLabels.find(rule => rule.provider === s.providerId &&
      words(rule.label) === words(s.operatorName))?.registered;
    const publisher = directOperator(s.providerId,s.operatorName)?.registered;
    const group = nearby.filter(l=>near(l.coordinate,s,publisher === l.operatorName ? radius : close) &&
      (l.operatorName===alias || potentiallySameOperator(s.operatorName,l.operatorName)));
    const first = group[0];
    if (!first || !group.some(l=>l.chargingPoints.some(p=>p.identityDecision==="unresolved"))) continue;
    const matches = correctedGroup(s,group,register,exact);
    if (!matches) continue;
    const ids = new Set(group.flatMap(l=>l.chargingPoints.map(p=>p.id)));
    if (s.points.some(p=>registered.has(p.evseKey) && !ids.has(registered.get(p.evseKey)!))) continue;
    const competitor = (name:string) => potentiallySameOperator(name,first.operatorName) || potentiallySameOperator(name,s.operatorName);
    const relevant = (pin:Pin) => near(pin,s,radius) || group.some(l=>near(pin,l.coordinate,radius));
    if (nearby.some(l=>!group.includes(l) && competitor(l.operatorName) && relevant(l.coordinate)) ||
        otherSites(s).some(other=>other!==s && competitor(other.operatorName) && relevant(other)) ||
        otherClaims(s).some(c=>(c.providerId!==s.providerId || c.locationId!==s.locationId) &&
          (!c.operatorNames.length || c.operatorNames.some(competitor)) &&
          (c.latitude===null || c.longitude===null || relevant({latitude:c.latitude,longitude:c.longitude})))) continue;
    for (const point of matches) edits.set(point.id,point);
  }
  return edits;
}
