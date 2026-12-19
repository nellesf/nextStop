import {
  assignNeighbouringMotorwayOperators,
  namesCarriageway,
  words,
  party,
  near,
  potentiallySameOperator,
  type MotorwayClaim,
  type MotorwayOperatorMembership,
  type MotorwayOperatorInventory,
} from "./motorway-operator-neighbours.js";
import { geodesicDistanceMeters, type GeographicCoordinate } from "./geodesy.js";
import {
  germanGeographicMatchRadiusMeters as pinRadius,
  germanLiveSiteMatchRadiusMeters as siteRadius,
  type GermanSiteInventory,
} from "./live-provider.js";
import type { NormalizedChargingLocation, NormalizedChargingConnector } from "./normalized-charging.js";

export interface MotorwayAnchor {
  readonly name: string;
  readonly road?: string;
}
export interface ReviewedMotorwaySite {
  readonly road: string;
  readonly name: string;
  readonly operatorName: string;
  readonly houseNumber: string;
  readonly postalCode: string;
  readonly city: string;
  readonly stations: readonly (GeographicCoordinate & { readonly sourceRecordId: string })[];
}
interface ServiceAreaPin extends GeographicCoordinate {
  readonly name: string;
  readonly locationIds: readonly string[];
  readonly live?: Pick<GermanSiteInventory, "providerId" | "locationId" | "contentHash">;
}
export interface MotorwayServiceArea {
  readonly operatorMemberships?: readonly MotorwayOperatorMembership[];
  readonly road: string;
  readonly own: ServiceAreaPin;
  readonly opposite: ServiceAreaPin;
  readonly operator: string;
}

export function sameCarriageway(first?: MotorwayServiceArea, second?: MotorwayServiceArea): boolean {
  if (!first || !second) return first === second;
  return first.road === second.road && words(first.own.name) === words(second.own.name);
}

const directionalName = /^(.+) (nord|süd|ost|west)$/u;
const carriagewayDirection = new Map<
  string,
  { opposite: string; axis: keyof GeographicCoordinate; sign: number }
>([
  ["nord", { opposite: "süd", axis: "latitude", sign: 1 }],
  ["süd", { opposite: "nord", axis: "latitude", sign: -1 }],
  ["ost", { opposite: "west", axis: "longitude", sign: 1 }],
  ["west", { opposite: "ost", axis: "longitude", sign: -1 }],
]);

/** Only original authority fields identifying a named motorway service area establish a directional anchor. */
export function registerMotorwayAnchor(name: string, addressSupplement: string): MotorwayAnchor | undefined {
  const normalized = words(name);
  const address = words(addressSupplement);
  const road = /\b(?:a|bab) ?([1-9]\d{0,2})\b/u.exec(address)?.[1];
  if (name.length > 200 || !directionalName.test(normalized)) return undefined;
  if (!address) return { name: name.trim() };
  if (!/(?:rastanlage|raststätte|rasthof)\b/u.test(address) || !` ${address} `.includes(` ${normalized} `))
    return undefined;
  return { name: name.trim(), ...(road && { road: `A${road}` }) };
}

type Location = NormalizedChargingLocation;
interface OutletEquipment {
  readonly group: string;
  readonly strongest: readonly string[];
}
function equipment(
  connectors: readonly NormalizedChargingConnector[],
  max: number,
): OutletEquipment | undefined {
  if (
    !Number.isSafeInteger(max) ||
    max <= 0 ||
    !connectors.length ||
    new Set(connectors.map((c) => c.sourceValue)).size !== connectors.length ||
    !connectors.every(
      (c) =>
        c.sourceValue &&
        c.maximumPowerKW &&
        Number.isSafeInteger(c.maximumPowerKW) &&
        c.maximumPowerKW > 0 &&
        c.maximumPowerKW <= max,
    )
  )
    return undefined;
  const strongest = connectors.filter((c) => c.maximumPowerKW === max).map((c) => c.sourceValue);
  return strongest.length
    ? { group: JSON.stringify([max, connectors.map((c) => c.sourceValue).sort()]), strongest }
    : undefined;
}
function commonMaximum(register: OutletEquipment, source: OutletEquipment): boolean {
  return (
    register.group === source.group &&
    register.strongest.some((standard) => source.strongest.includes(standard))
  );
}

function namesSourceSide(site: GermanSiteInventory, side: Side): boolean {
  return namesCarriageway(site.address, side.name);
}

// A civic address can corroborate an independently signed direction only at the
// exact identified installation. Preserve the house number and any suffix.
function matchesAnchorAddress(site: GermanSiteInventory, side: Side): boolean {
  const normalize = (address: string) => address.trim().toLocaleLowerCase("de")
    .replaceAll("ß", "ss").replace(/\s+/gu, " ").replace(/str\.(?= \d)/u, "strasse");
  return side.anchors.every(({ address: { street, houseNumber } }) =>
    street && houseNumber && houseNumber !== "0" &&
    normalize(street + " " + houseNumber) === normalize(site.address));
}

function hasUnspecifiedMotorwaySide(site: GermanSiteInventory, side: Side): boolean {
  // A motorway number or the common rest-area name can omit the carriageway.
  // An unrelated named place or an explicit conflicting direction cannot.
  const base = directionalName.exec(words(side.name))?.[1];
  if (!base) return false;
  const address = ` ${words(site.address)} `.replace(` ${base} `, " ");
  const roads = [...address.matchAll(/\b(?:a|bab) ?([1-9]\d{0,2})\b/gu)];
  if (
    roads.length &&
    !roads.some((match) => side.members.some((member) => member.motorwayAnchor?.road === `A${match[1]}`))
  )
    return false;
  const remaining = address.replace(/\b(?:a|bab) ?[1-9]\d{0,2}\b/gu, " ").trim();
  return remaining
    .split(/\s+/u)
    .every((word) =>
      [
        "",
        "an",
        "am",
        "der",
        "auf",
        "im",
        "bab",
        "autobahn",
        "bundesautobahn",
        "rastanlage",
        "raststätte",
        "rasthof",
      ].includes(word),
    );
}

function corroboratesBothDirections(
  first: MotorwayOperatorInventory,
  firstSide: Side,
  second: MotorwayOperatorInventory,
  secondSide: Side,
  claims: readonly MotorwayClaim[] | undefined,
  sites: readonly GermanSiteInventory[],
  inNeighbourhood: (pin: GeographicCoordinate) => boolean,
  requireExactPins: boolean,
): boolean {
  if (!requireExactPins && namesSourceSide(first, firstSide) && namesSourceSide(second, secondSide)) return true;
  if (first.hasNeighbourhoodReceipt !== true || second.hasNeighbourhoodReceipt !== true) return false;
  const exactPins = (site: GermanSiteInventory, side: Side) =>
    side.anchors.every(
      ({ coordinate }) => coordinate.latitude === site.latitude && coordinate.longitude === site.longitude,
    );
  if (!claims || !exactPins(first, firstSide) || !exactPins(second, secondSide)) return false;
  const isExpected = (record: { providerId: string; locationId: string }) =>
    record.providerId === first.providerId &&
    (record.locationId === first.locationId || record.locationId === second.locationId);
  const keys = new Set([...first.points, ...second.points].map((point) => point.evseKey));
  if (sites.some((site) => !isExpected(site) && site.points.some((point) => keys.has(point.evseKey))))
    return false;
  return !claims.some(
    (claim) =>
      !isExpected(claim) &&
      (!claim.operatorNames.length ||
        claim.operatorNames.some((name) => potentiallySameOperator(name, firstSide.first.operatorName))) &&
      (claim.latitude === null ||
        claim.longitude === null ||
        inNeighbourhood({ latitude: claim.latitude, longitude: claim.longitude })),
  );
}

function matchingInventory(site: GermanSiteInventory, side: Side, signedRoad?: string): boolean {
  if (signedRoad) {
    const roads = words(site.address).matchAll(/\b(?:a|bab) ?([1-9]\d{0,2})\b/gu);
    for (const match of roads) if ("A" + match[1] !== signedRoad) return false;
  }
  if (
    ["", "unknown", "unbekannt"].includes(party(site.operatorName)) ||
    party(site.operatorName) !== party(side.first.operatorName) ||
    site.postalCode !== side.first.address.postalCode ||
    words(site.city) !== words(side.first.address.city ?? "") ||
    (!namesSourceSide(site, side) &&
      !(signedRoad ? matchesAnchorAddress(site, side) : hasUnspecifiedMotorwaySide(site, side))) ||
    !near(side.first.coordinate, site, pinRadius) ||
    !side.members.every((location) => near(location.coordinate, site, siteRadius))
  )
    return false;
  const points = side.members.flatMap((location) => location.chargingPoints);
  if (points.length !== site.points.length) return false;
  const byKey = new Map<string, OutletEquipment>();
  for (const point of site.points) {
    // Per-cable and per-cabinet reports use the separate source-specific projection proofs.
    if (point.circleKCabinet || "plenitudeCable" in point || "shellCabinet" in point) return false;
    const signature = equipment(
      point.connectors ?? [{ sourceValue: point.connector, maximumPowerKW: point.powerKW }],
      point.powerKW,
    );
    if (!signature || byKey.has(point.evseKey)) return false;
    byKey.set(point.evseKey, signature);
  }
  const anonymous: OutletEquipment[] = [];
  for (const point of points) {
    const signature = equipment(point.connectors, point.maximumPowerKW);
    if (!signature) return false;
    if (point.canonicalEVSEIdentity) {
      const source = byKey.get(point.canonicalEVSEIdentity);
      if (
        !source ||
        point.identityDecision !== "exact" ||
        point.providerEVSEKey !== point.canonicalEVSEIdentity ||
        !commonMaximum(signature, source)
      )
        return false;
      byKey.delete(point.canonicalEVSEIdentity);
    } else {
      if (point.identityDecision !== "unresolved" || point.nativeIdentity || point.providerEVSEKey)
        return false;
      anonymous.push(signature);
    }
  }
  const remaining = [...byKey.values()];
  const groupCounts = (outlets: readonly OutletEquipment[]) =>
    JSON.stringify(outlets.map((outlet) => outlet.group).sort());
  return (
    groupCounts(anonymous) === groupCounts(remaining) &&
    anonymous.every((register) =>
      remaining.every((source) => register.group !== source.group || commonMaximum(register, source)),
    )
  );
}

interface Side {
  name: string;
  first: Location;
  anchors: readonly Location[];
  members: readonly Location[];
}

// A named installation can be farther from the new cabinet pin than 50 m.
// Both its name and the distances to the two pins must agree on its side.
function nearerToOwnSide(own: Side, opposite: Side): boolean {
  return own.members.every(
    (member) =>
      geodesicDistanceMeters(member.coordinate, own.first.coordinate) <
      geodesicDistanceMeters(member.coordinate, opposite.first.coordinate),
  );
}

function registeredSide(
  anchors: readonly Location[],
  aliases: readonly Location[],
  keys: ReadonlyMap<string, number>,
): Side | undefined {
  const first = anchors[0];
  if (!first?.motorwayAnchor || !first.address.city || !first.address.postalCode) return undefined;
  const points = anchors.flatMap((anchor) => anchor.chargingPoints);
  if (
    points.length < 2 ||
    !points.every(
      (point) =>
        point.canonicalEVSEIdentity &&
        point.identityDecision === "exact" &&
        point.canonicalEVSEIdentity === point.providerEVSEKey &&
        keys.get(point.canonicalEVSEIdentity) === 1,
    )
  )
    return undefined;
  const members = [...new Set([...anchors, ...aliases])];
  if (
    !members.every(
      (member) =>
        member.address.city === first.address.city &&
        member.address.postalCode === first.address.postalCode &&
        near(first.coordinate, member.coordinate, siteRadius),
    )
  )
    return undefined;
  return { name: first.motorwayAnchor.name, first, anchors, members };
}

const localityKey = (name: string, location: Location) =>
  JSON.stringify([
    words(name).replace(/^(?:autobahn)?(?:raststätte|rastanlage|rasthof) /u, ""),
    location.address.postalCode,
    location.address.city,
  ]);

// An independent operator can supply the missing road or direction, but only
// at the identified pins on both sides. A witness never supplies occupancy.
function corroboratingSigns(signs: ReadonlyMap<string, Location[]>, anchor: Location): Location[] {
  const name = anchor.motorwayAnchor!.name;
  return (signs.get(localityKey(name, anchor)) ?? []).filter((sign) =>
    !potentiallySameOperator(sign.operatorName, anchor.operatorName) &&
    namesCarriageway([sign.address.street, sign.name].join(" "), name) &&
    near(sign.coordinate, anchor.coordinate, pinRadius));
}

function corroboratesSeparation(
  first: Side, firstSite: GermanSiteInventory, second: Side, secondSite: GermanSiteInventory,
  road: string, signs: ReadonlyMap<string, Location[]>, keys: ReadonlyMap<string, number>,
): boolean {
  const consistent = (side: Side, site: GermanSiteInventory) => {
    const ownKeys = new Set(side.members.flatMap((member) =>
      member.chargingPoints.map((point) => point.canonicalEVSEIdentity)));
    return site.points.every((p) => (keys.get(p.evseKey) ?? 0) === (ownKeys.has(p.evseKey) ? 1 : 0)) &&
      side.members.every((member) =>
        (!member.motorwayAnchor?.road || member.motorwayAnchor.road === road) &&
        (!member.motorwaySignRoad || member.motorwaySignRoad === road) &&
        namesCarriageway([member.address.street, member.motorwayAnchor?.name, member.name].join(" "), side.name));
  };
  if (!consistent(first, firstSite) || !consistent(second, secondSite)) return false;
  const direct = (side: Side, site: GermanSiteInventory) =>
    side.anchors.some((anchor) => anchor.motorwayAnchor?.road === road) && namesSourceSide(site, side);
  const witnesses = (own: Side, opposite: Side) => corroboratingSigns(signs, own.first).filter((sign) =>
    geodesicDistanceMeters(sign.coordinate, own.first.coordinate) <
    geodesicDistanceMeters(sign.coordinate, opposite.first.coordinate));
  const a = witnesses(first, second), b = witnesses(second, first);
  if ([...a, ...b].some((sign) => sign.motorwaySignRoad !== road)) return false;
  return (direct(first, firstSite) && direct(second, secondSite)) ||
    a.some((sign) => b.some((other) => other.id !== sign.id && other.operatorName === sign.operatorName));
}

// Reviewed authority installations can lack individual EVSE IDs. Their fixed record IDs,
// names and pins identify the two carriageways independently of any current publication.
// The separate availability check still needs the operator's complete verified inventory.
function reviewedSide(
  site: ReviewedMotorwaySite,
  byRecord: ReadonlyMap<string, Location | null>,
): Side | undefined {
  const members: Location[] = [];
  for (const station of site.stations) {
    const location = byRecord.get(station.sourceRecordId);
    if (
      !location || location.operatorName !== site.operatorName ||
      location.address.street !== site.name || location.address.houseNumber !== site.houseNumber ||
      location.address.postalCode !== site.postalCode || location.address.city !== site.city ||
      location.coordinate.latitude !== station.latitude || location.coordinate.longitude !== station.longitude ||
      (location.motorwayAnchor?.road && location.motorwayAnchor.road !== site.road) ||
      (location.motorwayAnchor && !namesCarriageway(location.motorwayAnchor.name, site.name))
    ) return undefined;
    members.push(location);
  }
  const first = members[0];
  if (!first || !members.every((l) => near(first.coordinate, l.coordinate, pinRadius))) return undefined;
  return { name: site.name, first, anchors: members, members };
}

/** Separate signed register sides even when status feeds are unavailable. Whole-site observations additionally require both complete source inventories. */
export function assignMotorwayServiceAreas(
  locations: readonly Location[],
  sites: readonly MotorwayOperatorInventory[],
  register: string,
  claims?: readonly MotorwayClaim[],
  reviewed: readonly ReviewedMotorwaySite[] = [],
): readonly Location[] {
  const groups = new Map<string, { road: string; directions: Map<string, Location[]> }>();
  const signs = new Map<string, Location[]>();
  const streetAliases = new Map<string, Location[]>();
  const keyCounts = new Map<string, number>();
  const reviewedRecords = new Set(reviewed.flatMap((site) => site.stations.map((s) => s.sourceRecordId)));
  const byRecord = new Map<string, Location | null>();
  // The register often includes the motorway in only one cabinet row. Reuse it
  // at the exact named pin. A road from a separate sign needs stricter proof.
  const roadByPin = new Map<string, Set<string>>();
  const namedPinKey = (location: Location) =>
    JSON.stringify([
      location.operatorName,
      location.motorwayAnchor?.name,
      location.address,
      location.coordinate,
    ]);
  for (const location of locations) {
    if (!location.active || location.sourceReference.providerId !== register) continue;
    const street = location.address.street;
    if (location.motorwaySignRoad && location.sourceReference.motorwayServiceArea &&
        street && directionalName.test(words(street))) {
      const key = localityKey(street, location);
      signs.set(key, [...(signs.get(key) ?? []), location]);
    }
    if (!location.motorwayAnchor?.road) continue;
    const key = namedPinKey(location);
    const roads = roadByPin.get(key) ?? new Set<string>();
    roads.add(location.motorwayAnchor.road);
    roadByPin.set(key, roads);
  }
  const addressKey = (location: Location, name: string) =>
    JSON.stringify([location.operatorName, location.address.postalCode, location.address.city, words(name)]);
  for (const location of locations) {
    if (!location.active || location.sourceReference.providerId !== register) continue;
    const record = location.sourceReference.sourceRecordId;
    if (reviewedRecords.has(record)) byRecord.set(record, byRecord.has(record) ? null : location);
    if (location.motorwayAnchor) {
      const roads = roadByPin.get(namedPinKey(location)) ??
        new Set(corroboratingSigns(signs, location).map((sign) => sign.motorwaySignRoad));
      const road = roads.size === 1 && [...roads][0];
      const match = directionalName.exec(words(location.motorwayAnchor.name));
      if (road && match) {
        const key = JSON.stringify([location.operatorName, road, match[1]]);
        const group = groups.get(key) ?? { road, directions: new Map<string, Location[]>() };
        const direction = match[2]!;
        group.directions.set(direction, [...(group.directions.get(direction) ?? []), location]);
        groups.set(key, group);
      }
    }
    if (
      location.address.houseNumber === "0" &&
      location.address.street &&
      directionalName.test(words(location.address.street))
    ) {
      const key = addressKey(location, location.address.street);
      streetAliases.set(key, [...(streetAliases.get(key) ?? []), location]);
    }
    for (const point of location.chargingPoints)
      if (point.canonicalEVSEIdentity)
        keyCounts.set(point.canonicalEVSEIdentity, (keyCounts.get(point.canonicalEVSEIdentity) ?? 0) + 1);
  }
  const result = new Map<string, MotorwayServiceArea>();
  const namedSides = new Map<string, MotorwayServiceArea[]>();
  function recordSide(side: Side, area: MotorwayServiceArea): void {
    for (const member of side.members) result.set(member.id, area);
    const key = localityKey(side.name, side.first);
    namedSides.set(key, [...(namedSides.get(key) ?? []), area]);
  }

  const pin = (side: Side, site?: GermanSiteInventory): ServiceAreaPin => ({
    name: side.name,
    ...side.first.coordinate,
    locationIds: side.members.map((member) => member.id).sort(),
    ...(site
      ? {
          live: { providerId: site.providerId, locationId: site.locationId, contentHash: site.contentHash },
        }
      : {}),
  });
  for (const { road, directions: group } of groups.values()) {
    if (group.size !== 2) continue;
    const [direction, twin] = [...group.keys()];
    if (!direction || !twin) continue;
    const rule = carriagewayDirection.get(direction);
    if (!rule || rule.opposite !== twin) continue;
    const sides = [direction, twin].map((suffix) => {
      const anchors = group.get(suffix)!;
      const location = anchors[0]!;
      return registeredSide(
        anchors,
        streetAliases.get(addressKey(location, location.motorwayAnchor!.name)) ?? [],
        keyCounts,
      );
    });
    const [firstSide, secondSide] = sides;
    if (
      !firstSide ||
      !secondSide ||
      firstSide.members.some((x) =>
        secondSide.members.some((y) => near(x.coordinate, y.coordinate, pinRadius)),
      )
    )
      continue;
    const needsCorroboration =
      !near(firstSide.first.coordinate, secondSide.first.coordinate, siteRadius) ||
      !nearerToOwnSide(firstSide, secondSide) || !nearerToOwnSide(secondSide, firstSide) ||
      [...firstSide.anchors, ...secondSide.anchors].some((l) => !roadByPin.has(namedPinKey(l)));
    // Override the distance between pins only for overlapping neighbourhoods.
    // Never pair distinct, distant places just because their names coincide.
    if (needsCorroboration && !firstSide.members.some((x) =>
      secondSide.members.some((y) => near(x.coordinate, y.coordinate, siteRadius)))) continue;
    const displacement = firstSide.first.coordinate[rule.axis] - secondSide.first.coordinate[rule.axis];
    if (displacement * rule.sign <= 0) continue;
    const members = [...firstSide.members, ...secondSide.members];
    const ids = new Set(members.map((member) => member.id));
    const unexpected = locations.some(
      (location) =>
        location.active &&
        location.sourceReference.providerId === register &&
        !ids.has(location.id) &&
        nearEitherSide(location.coordinate) &&
        potentiallySameOperator(location.operatorName, firstSide.first.operatorName),
    );
    function nearEitherSide(pin: GeographicCoordinate) {
      return members.some((member) => near(member.coordinate, pin, siteRadius));
    }
    const inventories = unexpected
      ? []
      : sites.filter(
          (source) =>
            nearEitherSide(source) &&
            potentiallySameOperator(source.operatorName, firstSide.first.operatorName),
        );
    const signedRoad = needsCorroboration ? road : undefined;
    const first = inventories.filter((source) => matchingInventory(source, firstSide, signedRoad));
    const second = inventories.filter((source) => matchingInventory(source, secondSide, signedRoad));
    const source = first[0];
    const oppositeSource = second[0];
    const completePair =
      inventories.length === 2 &&
      first.length === 1 &&
      second.length === 1 &&
      source &&
      oppositeSource &&
      source.providerId === oppositeSource.providerId &&
      source.locationId !== oppositeSource.locationId &&
      source.nativeSiteId !== oppositeSource.nativeSiteId &&
      corroboratesBothDirections(source, firstSide, oppositeSource, secondSide, claims, sites, nearEitherSide, needsCorroboration) &&
      !source.points.some((p) => oppositeSource.points.some((q) => q.evseKey === p.evseKey));
    if (needsCorroboration && (!completePair ||
        !corroboratesSeparation(firstSide, source, secondSide, oppositeSource, road, signs, keyCounts))) continue;
    const own = pin(firstSide, completePair ? source : undefined);
    const opposite = pin(secondSide, completePair ? oppositeSource : undefined);
    recordSide(firstSide, { road, own, opposite, operator: firstSide.first.operatorName });
    recordSide(secondSide, { road, own: opposite, opposite: own, operator: secondSide.first.operatorName });
  }
  // Anonymous anchor pairs still require an explicit review.
  for (const site of reviewed) {
    const name = directionalName.exec(words(site.name));
    const rule = name && carriagewayDirection.get(name[2]!);
    if (!name || !rule || rule.sign !== 1) continue;
    const peers = reviewed.filter((other) =>
      other.operatorName === site.operatorName && other.road === site.road &&
      directionalName.exec(words(other.name))?.[1] === name[1]);
    const twin = peers.find((other) => words(other.name) === name[1] + " " + rule.opposite);
    if (peers.length !== 2 || !twin) continue;
    const first = reviewedSide(site, byRecord), second = reviewedSide(twin, byRecord);
    if (!first || !second || [...first.members, ...second.members].some((l) => result.has(l.id))) continue;
    if (!nearerToOwnSide(first, second) || !nearerToOwnSide(second, first)) continue;
    const own = pin(first), opposite = pin(second);
    if (own[rule.axis] <= opposite[rule.axis] || near(own, opposite, pinRadius)) continue;
    const { road, operatorName: operator } = site;
    recordSide(first, { road, own, opposite, operator });
    recordSide(second, { road, own: opposite, opposite: own, operator });
  }
  // The other operator on an established carriageway can have a separate, lower-power
  // installation. Its explicit authority site name and nearer pin identify the side;
  // its EVSEs and live evidence stay under its own operator.
  for (const location of locations) {
    if (!location.active || location.sourceReference.providerId !== register || result.has(location.id))
      continue;
    const street = location.address.street ?? "";
    const matches = [location.motorwayAnchor?.name ?? location.name, street].flatMap(
      (label) => namedSides.get(localityKey(label, location)) ?? [],
    );
    // The register can append a cabinet number or the motorway to the named side.
    const suffix = location.address.houseNumber === "0" && /[ ,]+(?:\d+|an der (a\d+))$/iu.exec(street);
    if (suffix) {
      const base = street.slice(0, suffix.index);
      for (const side of namedSides.get(localityKey(base, location)) ?? []) {
        if (namesCarriageway(street, side.own.name)) matches.push(side);
      }
    }
    const area = matches[0];
    if (
      !area ||
      (location.motorwayAnchor?.road && location.motorwayAnchor.road !== area.road) ||
      (suffix && suffix[1] && words(suffix[1]) !== words(area.road)) ||
      !matches.every((other) => sameCarriageway(area, other)) ||
      !near(location.coordinate, area.own, siteRadius)
    )
      continue;
    if (
      geodesicDistanceMeters(location.coordinate, area.own) <
      geodesicDistanceMeters(location.coordinate, area.opposite)
    ) {
      result.set(location.id, area);
    }
  }
  if (!result.size) return locations;
  if (claims) assignNeighbouringMotorwayOperators(locations, register, sites, claims, result);
  return locations.map((location) => {
    const motorwaySide = result.get(location.id);
    return motorwaySide ? { ...location, motorwaySide } : location;
  });
}
