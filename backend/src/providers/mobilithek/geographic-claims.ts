import { earthCenteredCoordinate, geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import {
  germanLiveSiteMatchRadiusMeters as radius, type GermanGeographicClaim, type GermanSiteInventory,
} from "../../domain/live-provider.js";
import { germanRetailBrands } from "./german-retail-brands.js";

// Use the same word boundaries, company suffixes and DE*CPO form as the database operator match.
function partyKey(name: string): string {
  const words = name.toLowerCase().replace(/^de\*([a-z0-9]{3})$/u, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const key = words.replace(/( (?:gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$/u, "");
  return ["unknown", "unbekannt"].includes(key) ? "" : key;
}

function couldShareParty(a: string, b: string): boolean {
  return a === b || (a.length >= 3 && b.startsWith(a + " ")) || (b.length >= 3 && a.startsWith(b + " "));
}

export function geographicClaim(locationId: string, operator: string | undefined, owner: string | undefined,
  latitude: unknown, longitude: unknown): GermanGeographicClaim {
  const names = new Set([operator, owner].filter((name): name is string => !!name && !!partyKey(name)));
  const reportedKeys = [...names].map(partyKey);
  // For exclusion, either publication party naming a reviewed brand is sufficient. It never certifies a match.
  for (const { brand, legalOperator } of germanRetailBrands) {
    if (reportedKeys.some(name => couldShareParty(name, partyKey(brand)) || couldShareParty(name, partyKey(legalOperator)))) {
      names.add(legalOperator);
      names.add(brand);
    }
  }
  // Apply the same plausibility envelope as the German register. A zero or transposed coordinate is unlocated.
  const located = typeof latitude === "number" && latitude >= 47 && latitude <= 56 &&
    typeof longitude === "number" && longitude >= 5 && longitude <= 16;
  return { locationId, operatorNames: [...names].sort(), latitude: located ? latitude : null, longitude: located ? longitude : null };
}

function cell(coordinate: GeographicCoordinate): readonly [number, number, number] {
  const { x, y, z } = earthCenteredCoordinate(coordinate);
  return [Math.floor(x / radius), Math.floor(y / radius), Math.floor(z / radius)];
}

interface IndexedClaim {
  locationId: string;
  parties: readonly string[];
  coordinate: GeographicCoordinate | null;
}

function firstWord(key: string): string {
  return key.split(" ")[0]!;
}

export function reconcileGeography(inventories: readonly GermanSiteInventory[], raw: readonly GermanGeographicClaim[]) {
  // A party-prefix match always has the same first word. Empty first words stand for every operator.
  const inBucket = new Map<string, IndexedClaim[]>();
  const byId = new Map<string, IndexedClaim>();
  const extraClaims: GermanGeographicClaim[] = [];
  const storedOperators = new Map(inventories.map(s => [s.locationId, partyKey(s.operatorName)]));
  for (const claim of raw) {
    const parties = [...new Set(claim.operatorNames.map(partyKey))];
    const coordinate = claim.latitude === null || claim.longitude === null ? null : { latitude: claim.latitude, longitude: claim.longitude };
    const entry = { locationId: claim.locationId, parties, coordinate };
    if (byId.has(claim.locationId)) throw new Error("Repeated German geographic location.");
    byId.set(claim.locationId, entry);
    const gridKey = coordinate ? cell(coordinate).join(",") : "unlocated";
    const prefixes = new Set(parties.map(firstWord));
    if (prefixes.size === 0) prefixes.add("");
    for (const prefix of prefixes) {
      const key = gridKey + ":" + prefix;
      const bucket = inBucket.get(key);
      if (bucket) bucket.push(entry);
      else inBucket.set(key, [entry]);
    }
    // Accepted locations already carry their normalized operator and coordinate. Keep only the missing evidence.
    const stored = storedOperators.get(claim.locationId);
    if (stored === undefined || !coordinate || parties.length === 0) {
      extraClaims.push(claim);
    } else {
      const operatorNames = claim.operatorNames.filter(name => partyKey(name) !== stored);
      if (operatorNames.length) extraClaims.push({ ...claim, operatorNames });
    }
  }

  function isUnique(site: GermanSiteInventory): boolean {
    const subject = byId.get(site.locationId);
    if (!subject?.coordinate || subject.parties.length === 0) return false;
    const prefixes = new Set(["", ...subject.parties.map(firstWord)]);
    const coordinate = subject.coordinate;
    function hasCompetitor(gridKey: string): boolean {
      for (const prefix of prefixes) {
        const found = inBucket.get(gridKey + ":" + prefix)?.some(other => other.locationId !== site.locationId &&
          (other.parties.length === 0 || subject!.parties.some(a => other.parties.some(b => couldShareParty(a, b)))) &&
          (!other.coordinate || geodesicDistanceMeters(coordinate, other.coordinate) <= radius));
        if (found) return true;
      }
      return false;
    }
    if (hasCompetitor("unlocated")) return false;
    // A point within the geodesic radius must be in one of the 27 neighboring ECEF grid cells.
    const [x, y, z] = cell(coordinate);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (hasCompetitor([x + dx, y + dy, z + dz].join(","))) return false;
        }
      }
    }
    return true;
  }
  return {
    siteInventories: inventories.map(site => site.geographicUnique !== false && isUnique(site) ? { ...site, geographicUnique: true } : site),
    geographicClaims: extraClaims.sort((a, b) => a.locationId.localeCompare(b.locationId)),
  };
}
