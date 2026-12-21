import { registerCCS } from "../../domain/ccs-accessory.js";
import {
  germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius, type GermanSiteInventory,
} from "../../domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { namesCarriageway, near, potentiallySameOperator, words } from "../../domain/motorway-operator-neighbours.js";
import type { GermanNearbySites } from "../mobilithek/nearby-sites.js";
import { registerEVSEs, registerScope } from "./public-evses.js";
import { normalized } from "./shared-page.js";


type Rows = readonly PowerRegisterOutlet[];
type Site = GermanSiteInventory;
export type ReviewGroup = "renumbered" | "motorway" | "reissued" | "capacity";

// A replacement is reviewable only as a whole. Never infer a one-to-one
// mapping from position, order or similar suffixes. A surviving old key
// precludes this path even when another publishing party claims it.
export function replacementGroup(rows: Rows, site: Site, nearby: GermanNearbySites): ReviewGroup | undefined {
  const first = rows[0]!;
  if (site.repairedPostcode || site.points.length !== rows.length || registerEVSEs(rows).length !== rows.length ||
      !first.number || first.number === "0" || !first.street || !first.city ||
      !/^\d{5}$/u.test(first.postal) || first.postal !== site.postalCode ||
      normalized(first.city) !== normalized(site.city) ||
      normalized(first.street + " " + first.number) !== normalized(site.address)) return;
  const old = new Set<string>();
  for (const r of rows) {
    if (!r.key || !r.native || r.key!==normalizeOICPEVSEIdentity(r.native) ||
        r.directional || r.locationReference.motorwayServiceArea || r.sourceReference.motorwayServiceArea ||
        r.city !== first.city || r.postal !== first.postal || r.street !== first.street || r.number !== first.number ||
        !near(r,site,close) || r.connectors.length !== 1 || r.connectors[0]?.sourceValue !== registerCCS) return;
    old.add(r.key);
  }
  if (old.size !== rows.length || site.points.some(p=>p.connector!==registerCCS || p.circleKCabinet ||
      "shellCabinet" in p || "plenitudeCable" in p || normalizeOICPEVSEIdentity(p.evseKey)!==p.evseKey) ||
      new Set(site.points.map(p=>p.evseKey)).size!==rows.length ||
      nearby.siteInventories.some(s => s.points.some(p=>old.has(p.evseKey))) ||
      nearby.geographicClaims.some(c=>c.exactIdentity?.exactEVSEKeys.some(k=>old.has(k)) ||
        c.issuerEvidence?.evseKeys.some(k=>old.has(k)))) return;

  if (rows.some(r=>r.key?.startsWith("DE2GO"))) {
    // The documented EWE issuer change allows a different kW mix only
    // when the user's threshold includes both complete inventories.
    if (site.providerId !== "ewe_go" || site.operatorName !== "DE*EWE" || first.operator!=="EWE Go GmbH" ||
        rows.some(r=>!/^DE\*2GO\*EMCD\d{4}\*(?:[1-9][A-D]\*)?[1-9]\d?$/u.test(r.native ?? "")) ||
        new Set(rows.map(r=>r.key?.slice(0,13))).size!==1 ||
        site.points.some(p=>!/^DEEWEE\d{6}S\d{4}$/u.test(p.evseKey)) ||
        new Set(site.points.map(p=>p.evseKey.slice(0,12))).size!==1) return;
    return "renumbered";
  }
  // Different ratings are safe for this aggregate only if the API can
  // prove that both full sets are above the requested power threshold.
  return "reissued";
}

// This evidence is attached only to the local, filtered copy of the register.
// Do not expose coordinates, internal IDs or neighbouring stops to the model.
const pairedSide = Symbol("paired register sites");
interface SideEvidence { own: PowerRegisterOutlet; opposite: PowerRegisterOutlet; floor: number }
type WithSide = Rows & { readonly [pairedSide]?: SideEvidence };
const oppositeOf = new Map([["nord","süd"],["süd","nord"],["ost","west"],["west","ost"]]);
const anonymous = (r: PowerRegisterOutlet) =>
  r.decision === "unresolved" && r.native === null && r.key === null && r.providerKey === null;
const samePoint = (a: PowerRegisterOutlet,b: PowerRegisterOutlet) =>
  a.latitude === b.latitude && a.longitude === b.longitude;

// A generic motorway address on a high-power installation cannot identify a
// direction alone. Demand two separately named authority anchors on opposing
// sides of the same rest area and a uniquely adjacent one for this pin.
export function reviewMotorwayGroup(local: Rows, first: PowerRegisterOutlet): PowerRegisterOutlet[] | undefined {
  if (first.number !== "0" || !/^(?:autobahn|bab|a)(?: ?[0-9]{1,3})?$/u.test(words(first.street)) || !first.city || !/^\d{5}$/u.test(first.postal) ||
      !registerScope(local) || !local.includes(first) || local.some(r => !anonymous(r) ||
        r.postal !== first.postal || r.city !== first.city || r.directional)) return;
  const upper = local.filter(r=>r.location===first.location);
  if (upper.some(r=>!samePoint(first,r) ||
      r.street!==first.street || r.number!==first.number || !r.connectors.some(c=>c.sourceValue===registerCCS &&
        c.maximumPowerKW===r.power) || r.connectors.some(c=>c.sourceValue!==registerCCS && c.sourceValue!=="DC CHAdeMO"))) return;
  const named = local.filter(r=>r.location!==first.location);
  if (named.some(r=>!r.locationReference.motorwayServiceArea || r.number!=="0")) return;
  const floor=Math.max(...named.map(r=>r.power));
  if (!Number.isSafeInteger(floor) || floor<=0 || upper.some(r=>r.power<=floor)) return;
  const groups = Map.groupBy(named,r=>r.location);
  if (groups.size!==2) return;
  const sides: PowerRegisterOutlet[] = [];
  for (const group of groups.values()) {
    const side=group[0]!;
    if (group.some(r=>r.street!==side.street || !samePoint(r,side)) ||
        !group.some(r=>r.connectors.some(c=>c.sourceValue===registerCCS))) return;
    sides.push(side);
  }
  const own=sides.find(s=>near(first,s,close)), opposite=sides.find(s=>!near(first,s,radius));
  if (!own || !opposite) return;
  const match=/^(autobahnraststätte .+) (nord|süd|ost|west)$/u.exec(words(own.street));
  if (!match || words(opposite.street)!==match[1]+" "+oppositeOf.get(match[2]!)) return;
  const direction=match[2];
  const delta=direction==="nord" || direction==="süd" ? own.latitude-opposite.latitude : own.longitude-opposite.longitude;
  if ((direction==="nord" || direction==="ost" ? delta : -delta)<=0) return;
  const side={own,opposite,floor};
  return Object.assign(upper,{[pairedSide]:side});
}

export function motorwayEvidence(rows: Rows) {
  return (rows as WithSide)[pairedSide];
}

export function motorwayPoints(rows: Rows, site: Site, nearby: GermanNearbySites,
  current: (s:Site)=>boolean, issuer: (s:Site)=>string|undefined): Site["points"] | undefined {
  const evidence=motorwayEvidence(rows);
  if (!evidence) return;
  const {own,opposite,floor}=evidence;
  const prefix=issuer(site);
  if (!prefix) return;
  const named = (s: Site, anchor: PowerRegisterOutlet) => current(s) && s.providerId===site.providerId && issuer(s)===prefix &&
    s.operatorName===site.operatorName && !s.repairedPostcode && s.postalCode===anchor.postal &&
    words(s.city)===words(anchor.city) && namesCarriageway(s.address,anchor.street) && near(s,anchor,close);
  if (!named(site,own) || !rows.every(r=>near(r,site,1))) return;
  const relevant=(s: Site)=>potentiallySameOperator(s.operatorName,own.operator) || potentiallySameOperator(s.operatorName,site.operatorName);
  const sites=nearby.siteInventories.filter(relevant);
  const other=sites.find(s=>s!==site && named(s,opposite));
  if (sites.length!==2 || !other || near(other,site,radius) || other.points.some(p=>p.powerKW>floor) ||
      !other.points.some(p=>p.connector===registerCCS && p.powerKW<=floor) ||
      nearby.geographicClaims.some(c=>!c.operatorNames.length || c.operatorNames.some(n=>
        potentiallySameOperator(n,own.operator) || potentiallySameOperator(n,site.operatorName)))) return;
  const points=site.points.filter(p=>p.powerKW>floor);
  const ratings=points.map(p=>p.powerKW).sort((a,b)=>a-b);
  if (points.length!==rows.length || points.some(p=>p.connector!==registerCCS) ||
      rows.map(r=>r.power).sort((a,b)=>a-b).some((power,i)=>power!==ratings[i]) ||
      !site.points.some(p=>p.powerKW<=floor && p.connector===registerCCS)) return;
  const all=[...site.points,...other.points];
  if (new Set(all.map(p=>p.evseKey)).size!==all.length || all.some(p=>!p.evseKey.startsWith(prefix) ||
      normalizeOICPEVSEIdentity(p.evseKey)!==p.evseKey || p.circleKCabinet || "shellCabinet" in p || "plenitudeCable" in p)) return;
  return points;
}
