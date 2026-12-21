import { registerCCS } from "./ccs-accessory.js";
import { normalizeOICPEVSEIdentity } from "./evse-identity.js";
import type { GermanSiteInventory } from "./live-provider.js";
import { maximumLocalSiteOutlets, provesLocalSite, type RegisterOutlet } from "./local-site-proof.js";
import type { NormalizedChargingLocation, SourceReference } from "./normalized-charging.js";
import { resolveOperatorPower } from "./operator-power.js";
import { correctedGroup } from "./operator-site-power.js";

export interface PowerRegisterOutlet extends RegisterOutlet {
  readonly providerKey: string | null;
  readonly locationReference: SourceReference;
  readonly sourceReference: SourceReference;
  readonly directional: boolean;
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

/** Provisional equipment proof. The worker must also verify the complete
 * neighbourhood, retained claims, and the fresh source inventory hash. */
export function correctedLocalRegister(rows: readonly PowerRegisterOutlet[], site: GermanSiteInventory,
  register: string, at: Date): readonly RegisterOutlet[] | undefined {
  if (!rows.length || rows.length > maximumLocalSiteOutlets || rows.length !== site.points.length ||
      site.repairedPostcode || !/^\d{5}$/u.test(site.postalCode) || !/^[a-f0-9]{64}$/u.test(site.contentHash) ||
      !site.sourceUrl.startsWith("https://") || !(Date.parse(site.observedAt) <= Date.parse(site.fetchedAt) &&
        Date.parse(site.fetchedAt) <= +at) || new Set(site.points.map(p=>p.evseKey)).size !== rows.length ||
      site.points.some(p=>normalizeOICPEVSEIdentity(p.evseKey)!==p.evseKey || !Number.isSafeInteger(p.powerKW) ||
        p.powerKW<=0 || p.powerKW>10000 || p.circleKCabinet || "plenitudeCable" in p || "shellCabinet" in p)) return;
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
