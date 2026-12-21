import { registerCCS } from "./ccs-accessory.js";
import { normalizeOICPEVSEIdentity } from "./evse-identity.js";
import { germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius,
  type GermanSiteInventory } from "./live-provider.js";
import { maximumLocalSiteOutlets, provesLocalSite, type RegisterOutlet } from "./local-site-proof.js";
import { near } from "./motorway-operator-neighbours.js";
import type { NormalizedChargingLocation, SourceReference } from "./normalized-charging.js";
import { resolveOperatorPower } from "./operator-power.js";
import { correctedGroup } from "./operator-site-power.js";

export interface PowerRegisterOutlet extends RegisterOutlet {
  readonly providerKey: string | null;
  readonly locationReference: SourceReference;
  readonly sourceReference: SourceReference;
  readonly directional: boolean;
}

export interface PowerSelection {
  readonly rows: readonly PowerRegisterOutlet[];
  readonly corrected: readonly RegisterOutlet[];
  readonly points: GermanSiteInventory["points"];
}

// Reconstruct only the structural inputs to the two power policies. A point
// keeps its original register ID and never receives an inferred EVSE key.
function location(row: PowerRegisterOutlet, register: string, site: GermanSiteInventory): NormalizedChargingLocation | undefined {
  const ref = row.sourceReference;
  if (!ref || !row.locationReference || row.directional || row.locationReference.motorwayServiceArea ||
      row.locationReference.confirmedOperatorInventory || row.locationReference.providerId !== register ||
      ref.providerId !== register || !ref.sourceRecordId || ref.sourceRecordId !== row.locationReference.sourceRecordId ||
      ref.confirmedOperatorInventory || ref.eroundMeteredPair || ref.confirmedAlternateCableKey || ref.plenitudeCableKeys ||
      !(Date.parse(ref.observedAt) <= Date.parse(site.observedAt)) || row.postal !== site.postalCode ||
      (row.decision !== "exact" && row.decision !== "unresolved") || row.providerKey !== row.key) return;
  return {
    id:row.location, name:row.name, operatorName:row.operator, active:true,
    coordinate:{latitude:row.latitude,longitude:row.longitude}, sourceReference:row.locationReference,
    address:{postalCode:row.postal,city:row.city,street:row.street,houseNumber:row.number},
    chargingPoints:[{
      id:row.id, maximumPowerKW:row.power, connectors:row.connectors, identityDecision:row.decision,
      sourceReference:ref, availability:{state:"unknown",isLive:false},
      ...(row.key && {canonicalEVSEIdentity:row.key,providerEVSEKey:row.key}),
      ...(row.native && {nativeIdentity:row.native}),
    }],
  };
}

function validPowerInventory(site: GermanSiteInventory, at: Date) {
  return site.points.length>0 && site.points.length<=maximumLocalSiteOutlets &&
    !site.repairedPostcode && /^\d{5}$/u.test(site.postalCode) && /^[a-f0-9]{64}$/u.test(site.contentHash) &&
    site.sourceUrl.startsWith("https://") && Date.parse(site.observedAt)<=Date.parse(site.fetchedAt) &&
    Date.parse(site.fetchedAt)<=+at && new Set(site.points.map(p=>p.evseKey)).size===site.points.length &&
    site.points.every(p=>normalizeOICPEVSEIdentity(p.evseKey)===p.evseKey && Number.isSafeInteger(p.powerKW) &&
      p.powerKW>0 && p.powerKW<=10000 && !p.circleKCabinet && !("plenitudeCable" in p || "shellCabinet" in p));
}

/** Provisional equipment proof. The worker must also verify the complete
 * neighbourhood, retained claims, and the fresh source inventory hash. */
export function correctedLocalRegister(rows: readonly PowerRegisterOutlet[], site: GermanSiteInventory,
  register: string, at: Date): readonly RegisterOutlet[] | undefined {
  if (rows.length!==site.points.length || !validPowerInventory(site,at)) return;
  const locations: NormalizedChargingLocation[] = [];
  for (const row of rows) {
    const item = location(row,register,site);
    if (!item) return;
    locations.push(item);
  }
  const edits = new Map(resolveOperatorPower(locations,[site],new Set(),register,at));
  if (site.points.every(p=>p.connector===registerCCS)) {
    for (const point of correctedGroup(site,locations,register,edits) ?? []) edits.set(point.id,point);
  }
  if (!edits.size) return;
  const effective: RegisterOutlet[] = [];
  for (const row of rows) {
    const edit = edits.get(row.id);
    if (!edit) { effective.push(row); continue; }
    const connectors = edit.connectors.flatMap(c=>c.maximumPowerKW ? [{...c,maximumPowerKW:c.maximumPowerKW}] : []);
    if (!connectors.length || connectors.length!==edit.connectors.length) return;
    effective.push({...row,power:edit.maximumPowerKW,connectors});
  }
  return provesLocalSite(effective,site) ? effective : undefined;
}

/** Reconcile the complete register selection against a larger publication.
 * The caller checks isolation and all keys of the unabridged inventory, and
 * pins that inventory's original hash for subsequent reads. */
export function selectedCCSPower(all: readonly PowerRegisterOutlet[], anchor: string, site: GermanSiteInventory,
  register: string, at: Date): PowerSelection | undefined {
  const first = all.find(r=>r.location===anchor);
  if (!first || all.length>maximumLocalSiteOutlets || site.providerId!=="ionity_ecomovement" ||
      !near(first,site,radius) || !validPowerInventory(site,at)) return;
  const rows = all.filter(r=>near(r,first,radius));
  if (new Set(rows.map(r=>r.id)).size!==rows.length ||
      rows.some(r=>r.operator!==first.operator || !location(r,register,site) ||
        r.sourceReference.motorwayServiceArea || r.sourceReference.operatorSitePower ||
        r.connectors.length!==1 || r.connectors[0]?.sourceValue!==registerCCS ||
        r.connectors[0].maximumPowerKW!==r.power)) return;
  const keys = new Set(site.points.map(p=>p.evseKey));
  if (all.some(r=>!rows.includes(r) && (near(r,site,radius) || rows.some(other=>near(r,other,radius)) ||
      (r.providerKey && keys.has(r.providerKey)) || (r.key && keys.has(r.key))))) return;
  if (first.operator==="Allego GmbH" && site.operatorName==="Allego" &&
      /^Allego-DELOC\d+$/u.test(site.nativeSiteId)) {
    // Both sides identify each CCS outlet independently. A site may publish
    // more positions than the authority, but they must never enter its count.
    if (site.points.some(p=>p.connector!==registerCCS || !/^DEALLEGO\d{6}[1-9]\d?$/u.test(p.evseKey)) ||
        new Set(rows.map(r=>r.key)).size!==rows.length ||
        rows.some(r=>r.latitude!==site.latitude || r.longitude!==site.longitude || r.decision!=="exact" ||
          !r.native || !/^DEALLEGO\d{6}_[1-9]\d?$/u.test(r.native) || !r.key ||
          r.native.replace("_","")!==r.key || !keys.has(r.key))) return;
    const indexed = new Map(site.points.map(p=>[p.evseKey,p]));
    const points = rows.map(r=>indexed.get(r.key!)!);
    const corrected = rows.map((r,i)=>{
      const power = points[i]!.powerKW;
      return {...r,power,connectors:[{sourceValue:registerCCS,maximumPowerKW:power}]};
    });
    if (corrected.some((r,i)=>r.power!==rows[i]!.power)) return {rows,corrected,points};
  }
  if (first.operator!=="BP Europa SE" || site.operatorName!==first.operator ||
      !site.nativeSiteId.startsWith("Aral pulse-") || !site.city.trim() ||
      rows.some(r=>r.city!==first.city || r.name!=="Aral Pulse" || r.decision!=="unresolved" ||
        r.key!==null || r.native!==null || !near(r,site,close)) ||
      site.points.some(p=>!p.evseKey.startsWith("DEBPEE"))) return;
  // An explicit district can qualify its municipality only at the same
  // street, number and postcode. The existing group proof checks these.
  const city = first.city.toLowerCase(), town = site.city.toLowerCase();
  if (city!==town && !(city.startsWith(town+"-") && /^[\p{L}]+$/u.test(city.slice(town.length+1)))) return;
  const points = site.points.filter(p=>p.connector===registerCCS);
  const rating = points[0]?.powerKW;
  if (!rating || points.length!==rows.length || points.some(p=>p.powerKW!==rating) ||
      site.points.some(p=>p.connector!==registerCCS && (p.connector!=="DC CHAdeMO" || p.powerKW>=rating))) return;
  const corrected = correctedLocalRegister(rows,{...site,points,city:first.city},register,at);
  return corrected && {rows,corrected,points};
}
