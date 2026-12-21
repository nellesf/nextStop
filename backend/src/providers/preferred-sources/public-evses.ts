import { registerCCS } from "../../domain/ccs-accessory.js";
import type { GermanInventoryConnector, GermanSiteInventory } from "../../domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { words } from "../../domain/motorway-operator-neighbours.js";
import { bundesnetzagenturDescriptor as register } from "../bundesnetzagentur/descriptor.js";
import { relayEVSEKey } from "../mobilithek/observations.js";
import type { PublicOutlet, ResearchSite } from "./types.js";

type Rows = readonly PowerRegisterOutlet[];
export type PublicEVSE = Pick<PublicOutlet,"evseId" | "powerKW">;

export function ccs(connectors: readonly GermanInventoryConnector[], power: number) {
  if (!connectors.length || !Number.isSafeInteger(power) || power <= 0 || power > 10_000 ||
      new Set(connectors.map(c => c.sourceValue)).size !== connectors.length ||
      connectors.some(c => !c.sourceValue || !Number.isSafeInteger(c.maximumPowerKW) || c.maximumPowerKW <= 0) ||
      Math.max(...connectors.map(c => c.maximumPowerKW)) !== power) return;
  const plug = connectors.find(c => c.sourceValue === registerCCS);
  if (plug && plug.maximumPowerKW !== power) return;
  return !!plug;
}

export function registerScope(rows: Rows) {
  const first = rows[0];
  return !!first && rows.length <= maximumLocalSiteOutlets && new Set(rows.map(r => r.id)).size === rows.length &&
    rows.every(row => row.operator === first.operator && row.sourceReference.providerId === register.id &&
      row.locationReference.providerId === register.id);
}

// Use only the authority importer's verified cable mapping. In particular,
// never reconstruct a key discarded because another (even quarantined)
// record claimed the same cable. A second cable is not another EVSE.
function plenitudeKey(row: PowerRegisterOutlet) {
  const keys = row.sourceReference.plenitudeCableKeys;
  if (!keys || !keys.length || keys.length > 2 || keys.length !== row.connectors.length ||
      words(row.operator) !== "plenitude on the road s r l" || row.decision !== "unresolved" || row.key !== null ||
      new Set(keys).size !== keys.length || !keys.every(key => /^DEPLNEH\d{6}[123]$/u.test(key) &&
        key.slice(0,-1) === keys[0]!.slice(0,-1))) return;
  return keys[row.connectors.findIndex(plug => plug.sourceValue === registerCCS)];
}

function publicKey(row: PowerRegisterOutlet) {
  if (row.sourceReference.confirmedAlternateCableKey || row.sourceReference.eroundMeteredPair ||
      row.sourceReference.sourceRecordId !== row.locationReference.sourceRecordId ||
      !ccs(row.connectors,row.power)) return;
  if (row.sourceReference.plenitudeCableKeys) return plenitudeKey(row);
  if (row.decision !== "exact" || !row.native || !row.key || row.key !== row.providerKey) return;
  // The issuer-neutral OCPI parser admits only a public EVSE format. The
  // database UUID, arbitrary source labels and raw register text stay local.
  const native = row.operator === "Allego GmbH" && /^DEALLEGO\d{6}_[1-9]\d?$/u.test(row.native)
    ? row.native.replace("_","") : row.native;
  return relayEVSEKey("ionity_ecomovement",native) === row.key ? row.key : undefined;
}

/** Uniqueness is scoped to the supplied register rows. Never synthesize a
 * missing identity from coordinates, an equipment count or a cabinet label. */
export function registerEVSEs(rows: Rows): readonly PublicEVSE[] {
  if (!registerScope(rows)) return [];
  const claims = new Map<string,number>();
  for (const row of rows) {
    const ref = row.sourceReference;
    for (const key of new Set([row.key, row.providerKey, ref.confirmedAlternateCableKey,
      ...ref.plenitudeCableKeys ?? []])) {
      if (key) claims.set(key,(claims.get(key) ?? 0)+1);
    }
  }
  return rows.flatMap(row => {
    const evseId = publicKey(row);
    return evseId && claims.get(evseId) === 1 ? [{ evseId,powerKW:row.power }] : [];
  });
}

/** Additional publishers are for identity research only. Never enable a
 * selectable aggregate based on a generic company name or an issuer alone. */
export function evidenceOperator(operator: string, brand: ResearchSite["brand"], site: GermanSiteInventory) {
  const name = words(operator);
  if (brand === "plenitude") {
    return name === "plenitude on the road s r l" && site.providerId === "ionity_ecomovement" &&
      site.operatorName === "Plenitude On The Road" && site.points.every(p =>
        "plenitudeCable" in p && p.plenitudeCable && /^DEPLNEH\d{6}[123]$/u.test(p.evseKey));
  }
  if (brand === "lew" && name !== "lew natur gmbh") return false;
  if (brand !== "other" && brand !== "lew") return false;
  if (site.providerId === "tesla_de") return operator === "Tesla Germany GmbH" &&
    site.operatorName === "Tesla, Inc." && site.points.every(p => p.evseKey.startsWith("DETSLE"));
  if (site.providerId !== "ionity_ecomovement" && site.providerId !== "chargecloud") return false;
  if (site.providerId === "ionity_ecomovement" && operator === "Circle K Deutschland GmbH" &&
      site.operatorName === "Circle K") return site.points.every(p => p.evseKey.startsWith("DECKEE"));
  if (site.providerId === "ionity_ecomovement" && operator === "Fastned Deutschland GmbH & Co. KG" &&
      site.operatorName === "Fastned") return /^Fastned-\d+$/u.test(site.nativeSiteId) &&
    site.points.every(p => p.evseKey.startsWith("DEFASE"));
  if (site.providerId === "ionity_ecomovement" && operator === "E.ON Drive Infrastructure GmbH" &&
      site.operatorName === "E.ON Drive") return site.nativeSiteId.startsWith("E.ON Drive-DEEDR") &&
    site.points.every(p => p.evseKey.startsWith("DEEDRE"));
  return name.length >= 3 && !["unknown","unbekannt"].includes(name) && name === words(site.operatorName);
}
