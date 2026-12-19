import { dedicatedGermanOperatorLabels } from "./german-operator-labels.js";
import {
  germanLiveSiteMatchRadiusMeters, type GermanInventoryConnector, type GermanSiteInventory,
} from "./live-provider.js";
import { near, party, words } from "./motorway-operator-neighbours.js";
import type { NormalizedChargingLocation, NormalizedChargingPoint } from "./normalized-charging.js";

/** Only an identified connector can override a register rating. Aggregated availability is never evidence. */
export type OperatorPowerSite = Pick<GermanSiteInventory,
  "locationId" | "operatorName" | "postalCode" | "latitude" | "longitude" |
  "sourceUrl" | "observedAt" | "fetchedAt" | "contentHash"> & {
  readonly providerId: "eround";
  readonly installationId?: string;
  readonly points: readonly { readonly evseKey: string; readonly powerKW: number; readonly connector: string; readonly connectors?: never; readonly circleKCabinet?: never }[];
};

type Site = GermanSiteInventory | OperatorPowerSite;
type Outlet = Site["points"][number];
interface Claim { site: Site; outlet: Outlet }
type Point = NormalizedChargingPoint;
type Location = NormalizedChargingLocation;

function matchesOperator(site: Site, location: Location, key: string) {
  const name = party(location.operatorName);
  return (!!name && !["unknown","unbekannt"].includes(name) && name === party(site.operatorName)) ||
    dedicatedGermanOperatorLabels.some(rule => rule.provider === site.providerId &&
      rule.registered === location.operatorName && key.startsWith(rule.issuer) && words(rule.label) === words(site.operatorName));
}

function matchingConnectors(point: Point, outlet: Outlet): GermanInventoryConnector[] | undefined {
  // Do not turn two separately identified cables into independent physical EVSEs.
  if ("plenitudeCable" in outlet || outlet.circleKCabinet?.alternate) return;
  const plugs = outlet.connectors ?? (outlet.connector && [{ sourceValue: outlet.connector, maximumPowerKW: outlet.powerKW }]);
  if (!plugs || !plugs.length || plugs.length !== point.connectors.length ||
    plugs.some(c => !Number.isSafeInteger(c.maximumPowerKW) || c.maximumPowerKW <= 0 || c.maximumPowerKW > 10_000) ||
    new Set(plugs.map(c => c.sourceValue)).size !== plugs.length ||
    new Set(point.connectors.map(c => c.sourceValue)).size !== plugs.length ||
    Math.max(...plugs.map(c => c.maximumPowerKW)) !== outlet.powerKW) return;
  const result: GermanInventoryConnector[] = [];
  for (const plug of point.connectors) {
    const matched = plugs.find(c => c.sourceValue === plug.sourceValue);
    if (!matched) return;
    result.push(matched);
  }
  return result;
}

function correction(location: Location, point: Point, claim: Claim, asOf: Date): Point {
  const { site, outlet } = claim;
  const { sourceReference: original } = point;
  const key = outlet.evseKey;
  if (outlet.powerKW === point.maximumPowerKW || point.identityDecision !== "exact" ||
      !point.nativeIdentity || point.nativeIdentity.length > 64 ||
      !/^[A-Z]{2}[*]?[A-Z0-9]{3}[*]?E[*]?[A-Z0-9]+([*][A-Z0-9]+)*$/iu.test(point.nativeIdentity) ||
      point.nativeIdentity.toUpperCase().replaceAll("*","") !== key || point.providerEVSEKey !== key ||
      original.confirmedAlternateCableKey || original.eroundMeteredPair || original.plenitudeCableKeys ||
      original.sourceRecordId !== location.sourceReference.sourceRecordId ||
      (site.providerId === "eround" && site.installationId !== original.sourceRecordId) ||
      !matchesOperator(site, location, key) || !/^[0-9]{5}$/u.test(site.postalCode) ||
      site.postalCode !== location.address.postalCode || !near(location.coordinate, site, germanLiveSiteMatchRadiusMeters) ||
      !/^[a-f0-9]{64}$/u.test(site.contentHash) || !site.sourceUrl.startsWith("https://") ||
      !(Date.parse(original.observedAt) <= Date.parse(site.observedAt) &&
        Date.parse(site.observedAt) <= Date.parse(site.fetchedAt) && Date.parse(site.fetchedAt) <= +asOf)) return point;
  const connectors = matchingConnectors(point, outlet);
  if (!connectors) return point;
  return { ...point, connectors, maximumPowerKW: outlet.powerKW, sourceReference: { ...original, operatorPower: {
    providerId: site.providerId, sourceRecordId: site.locationId, sourceUrl: site.sourceUrl,
    ...(site.providerId === "eround" && { installationId: site.installationId }),
    observedAt: site.observedAt, fetchedAt: site.fetchedAt, contentHash: site.contentHash, qualityTier: "operator",
    evseKey: key, originalPowerKW: point.maximumPowerKW, originalConnectors: point.connectors, maximumPowerKW: outlet.powerKW,
  } } };
}

/** Resolve identities across the complete input, including slower and inactive register rows.
 * Any second claimant vetoes a correction, even if it is farther away or quotes the same power. */
export function resolveOperatorPower(locations: readonly Location[], sites: readonly Site[], excluded: ReadonlySet<string>,
  registerId: string, asOf: Date): ReadonlyMap<string,Point> {
  const seen = new Set<string>();
  const ambiguous = new Set(excluded);
  for (const location of locations) for (const p of location.chargingPoints) {
    const key = p.canonicalEVSEIdentity ?? p.providerEVSEKey;
    if (!key) continue;
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  const claims = new Map<string,Claim>();
  for (const site of sites) for (const outlet of site.points) {
    if ("circleKCabinet" in outlet && outlet.circleKCabinet?.alternate) ambiguous.add(outlet.circleKCabinet.alternate.evseKey);
    if (!seen.has(outlet.evseKey)) continue;
    if (claims.has(outlet.evseKey)) ambiguous.add(outlet.evseKey);
    else claims.set(outlet.evseKey, { site, outlet });
  }
  const edits = new Map<string,Point>();
  for (const location of locations) {
    if (!location.active || location.sourceReference.providerId !== registerId || location.sourceReference.confirmedOperatorInventory) continue;
    for (const point of location.chargingPoints) {
      const key = point.canonicalEVSEIdentity;
      if (!key || ambiguous.has(key) || point.sourceReference.providerId !== registerId) continue;
      const claim = claims.get(key);
      if (!claim) continue;
      const edited = correction(location, point, claim, asOf);
      if (edited !== point) edits.set(point.id, edited);
    }
  }
  return edits;
}
