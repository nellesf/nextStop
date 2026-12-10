import { geodesicDistanceMeters, type GeographicCoordinate } from "./geodesy.js";
import {
  germanGeographicMatchRadiusMeters as pinRadius,
  germanLiveSiteMatchRadiusMeters as siteRadius,
  type GermanSiteInventory,
  type GermanGeographicClaim,
} from "./live-provider.js";
import type { MotorwayServiceArea } from "./motorway-service-areas.js";
import type { NormalizedChargingLocation as Location } from "./normalized-charging.js";
import { dedicatedGermanOperatorLabels } from "./german-operator-labels.js";

export interface MotorwayOperatorInventory extends GermanSiteInventory {
  readonly hasNeighbourhoodReceipt?: boolean;
}
type OperatorSiteEvidence = Pick<
  GermanSiteInventory,
  "providerId" | "locationId" | "nativeSiteId" | "sourceUrl" | "contentHash" | "observedAt" | "fetchedAt"
>;
export interface MotorwayOperatorMembership {
  readonly locationId: string;
  readonly namedNeighbourId: string;
  readonly namedOppositeId: string;
  readonly operator: string;
  readonly site: OperatorSiteEvidence;
  readonly oppositeSite: OperatorSiteEvidence;
}
function siteEvidence({
  providerId,
  locationId,
  nativeSiteId,
  sourceUrl,
  contentHash,
  observedAt,
  fetchedAt,
}: GermanSiteInventory): OperatorSiteEvidence {
  return { providerId, locationId, nativeSiteId, sourceUrl, contentHash, observedAt, fetchedAt };
}
export type MotorwayClaim = Pick<
  GermanGeographicClaim,
  "locationId" | "operatorNames" | "latitude" | "longitude"
> & { readonly providerId: string };
export const words = (value: string) =>
  value
    .toLocaleLowerCase("de")
    .replaceAll("ß", "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
export const party = (value: string) =>
  words(value).replace(/( (?:gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$/u, "");
// A broader name can rule out a match but cannot establish one.
export function potentiallySameOperator(name: string, registered: string): boolean {
  const key = party(name),
    official = party(registered);
  return (
    ["", "unknown", "unbekannt"].includes(key) ||
    key === official ||
    (key.length >= 3 && official.startsWith(`${key} `)) ||
    (official.length >= 3 && key.startsWith(`${official} `))
  );
}

export function near(a: GeographicCoordinate, b: GeographicCoordinate, radius: number): boolean {
  // Coarse rejection in Germany before the exact ellipsoidal distance.
  return (
    Math.abs(a.latitude - b.latitude) < 0.01 &&
    Math.abs(a.longitude - b.longitude) < 0.01 &&
    geodesicDistanceMeters(a, b) <= radius
  );
}
const cardinalDirections = new Set(["nord", "süd", "ost", "west"]);

export function namesCarriageway(address: string, sideName: string): boolean {
  const text = ` ${words(address)} `;
  const side = words(sideName);
  const name = ` ${side} `;
  const direction = side.split(" ").at(-1);
  return (
    text.includes(name) &&
    !text
      .replace(name, " ")
      .split(" ")
      .some((token) => cardinalDirections.has(token) && token !== direction)
  );
}

/** A named authority installation and an independently named operator site must both establish the same side. */
export function assignNeighbouringMotorwayOperators(
  locations: readonly Location[],
  register: string,
  sites: readonly MotorwayOperatorInventory[],
  claims: readonly MotorwayClaim[],
  sides: Map<string, MotorwayServiceArea>,
): void {
  const named = locations
    .filter((l) => sides.has(l.id) && sides.get(l.id)!.operator !== l.operatorName)
    .toSorted((a, b) => a.id.localeCompare(b.id));
  const inRegister = locations.filter((l) => l.active && l.sourceReference.providerId === register);
  const proposed = new Map<string, Map<MotorwayServiceArea, MotorwayOperatorMembership>>();
  for (const anchor of named) {
    const area = sides.get(anchor.id)!;
    const postal = anchor.address.postalCode;
    const isNamed = (site: GermanSiteInventory, side: typeof area.own) =>
      namesCarriageway(site.address, side.name) && near(site, side, pinRadius);
    const couldBeThisOperator = (name: string) =>
      potentiallySameOperator(name, anchor.operatorName) ||
      dedicatedGermanOperatorLabels.some(
        (rule) => rule.registered === anchor.operatorName && words(rule.label) === words(name),
      );
    const localSites = sites.filter(
      (s) =>
        (near(s, area.own, siteRadius) || near(s, area.opposite, siteRadius)) &&
        couldBeThisOperator(s.operatorName),
    );
    if (localSites.length !== 2) continue;
    const own = localSites.find((s) => isNamed(s, area.own));
    const other = localSites.find((s) => isNamed(s, area.opposite));
    if (!own || !other) continue;
    const counterpart = named.find(
      (l) =>
        l.operatorName === anchor.operatorName &&
        sides.get(l.id)?.own === area.opposite &&
        near(l.coordinate, other, pinRadius),
    );
    if (!counterpart) continue;
    const confirmedParty = (s: GermanSiteInventory) =>
      words(s.operatorName) === words(anchor.operatorName) ||
      dedicatedGermanOperatorLabels.some(
        (r) =>
          r.provider === s.providerId &&
          r.label === s.operatorName &&
          r.registered === anchor.operatorName &&
          s.points.length > 0 &&
          s.points.every((p) => p.evseKey.startsWith(r.issuer)),
      );
    if (
      own.providerId !== other.providerId ||
      own.nativeSiteId === other.nativeSiteId ||
      own.locationId === other.locationId ||
      !localSites.every(
        (s) => s.hasNeighbourhoodReceipt === true && s.postalCode === postal && confirmedParty(s),
      ) ||
      own.points.some((p) => other.points.some((q) => q.evseKey === p.evseKey)) ||
      !near(anchor.coordinate, own, pinRadius)
    )
      continue;
    const neighbourhood = [area.own, area.opposite, anchor.coordinate, counterpart.coordinate, own, other];
    const conflictingClaim = claims.some(
      (c) =>
        !localSites.some((s) => s.providerId === c.providerId && s.locationId === c.locationId) &&
        (!c.operatorNames.length || c.operatorNames.some(couldBeThisOperator)) &&
        (c.latitude === null ||
          c.longitude === null ||
          neighbourhood.some((pin) =>
            near(pin, { latitude: c.latitude!, longitude: c.longitude! }, siteRadius),
          )),
    );
    if (conflictingClaim) continue;
    const localRegister = inRegister.filter(
      (l) =>
        couldBeThisOperator(l.operatorName) &&
        neighbourhood.some((pin) => near(pin, l.coordinate, siteRadius)),
    );
    function supports(
      l: Location,
      neighbour: Location,
      side: typeof area.own,
      opposite: typeof area.own,
      source: GermanSiteInventory,
    ): boolean {
      if (
        l.operatorName !== anchor.operatorName ||
        l.address.postalCode !== postal ||
        !near(l.coordinate, neighbour.coordinate, pinRadius) ||
        !near(l.coordinate, source, pinRadius) ||
        geodesicDistanceMeters(l.coordinate, side) >= geodesicDistanceMeters(l.coordinate, opposite)
      )
        return false;
      const sourceKeys = new Set(source.points.map((point) => point.evseKey));
      const hasConflictingId = l.chargingPoints.some((point) => {
        if (!point.canonicalEVSEIdentity && !point.providerEVSEKey && !point.nativeIdentity) return false;
        return (
          point.identityDecision !== "exact" ||
          !point.canonicalEVSEIdentity ||
          point.providerEVSEKey !== point.canonicalEVSEIdentity ||
          !sourceKeys.has(point.canonicalEVSEIdentity)
        );
      });
      if (hasConflictingId) return false;
      const existing = sides.get(l.id);
      if (existing) return existing.own === side;
      const street = words(l.address.street ?? "");
      const name = words(l.motorwayAnchor?.name ?? l.name);
      const namedSide =
        (namesCarriageway(street, side.name) || namesCarriageway(name, side.name)) &&
        namesCarriageway(`${street} ${name}`, side.name);
      const genericRoad = [
        "autobahn",
        "bundesautobahn",
        words(area.road),
        `bab ${area.road.slice(1)}`,
        `bab${area.road.slice(1)}`,
      ].includes(street);
      return namedSide || (genericRoad && party(name) === party(anchor.operatorName));
    }
    if (
      !localRegister.every(
        (l) =>
          supports(l, anchor, area.own, area.opposite, own) !==
          supports(l, counterpart, area.opposite, area.own, other),
      )
    )
      continue;
    for (const l of localRegister) {
      if (sides.has(l.id) || !supports(l, anchor, area.own, area.opposite, own)) continue;
      const choices = proposed.get(l.id) ?? new Map<MotorwayServiceArea, MotorwayOperatorMembership>();
      if (!choices.has(area))
        choices.set(area, {
          operator: l.operatorName,
          locationId: l.id,
          namedNeighbourId: anchor.id,
          namedOppositeId: counterpart.id,
          site: siteEvidence(own),
          oppositeSite: siteEvidence(other),
        });
      proposed.set(l.id, choices);
    }
  }
  const memberships = new Map<MotorwayServiceArea, MotorwayOperatorMembership[]>();
  for (const [id, choices] of proposed) {
    if (choices.size !== 1) continue;
    const [area, proof] = [...choices][0]!;
    sides.set(id, area);
    const members = memberships.get(area) ?? [];
    members.push(proof);
    memberships.set(area, members);
  }
  // Keep one shared side per carriageway. Membership evidence never becomes a second live inventory.
  const documented = new Map(
    [...memberships].map(([area, members]) => [
      area,
      { ...area, operatorMemberships: members.toSorted((a, b) => a.locationId.localeCompare(b.locationId)) },
    ]),
  );
  for (const [id, area] of sides) if (documented.has(area)) sides.set(id, documented.get(area)!);
}
