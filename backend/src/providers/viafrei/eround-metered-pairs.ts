import { createHash, createPublicKey } from "node:crypto";

import type { StaticProviderRecordResult } from "../../application/static-projection-importer.js";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import type { GeographicCoordinate } from "../../domain/geodesy.js";
import { germanLiveSiteMatchRadiusMeters, type GermanSiteInventory } from "../../domain/live-provider.js";
import { near, potentiallySameOperator, type MotorwayClaim } from "../../domain/motorway-operator-neighbours.js";
import type { ERoundMeteredPair, NormalizedLocationObservation } from "../../domain/normalized-charging.js";
import directory from "./eround-directory.generated.json" with { type: "json" };
import { eroundCatalogueSeedHash } from "./eround-seeds.js";
import type { ERoundSite, Neighbours } from "./eround-publication.js";
import { registerCCS } from "./reviewed-site-addresses.js";

export interface ERoundStaticReceipt {
  readonly knownVersion: Date | null;
  readonly verifiedVersion: Date | null;
  readonly publishedAt?: Date | null;
  readonly checkedAt?: Date | null;
  readonly seedHash: string | null;
  readonly bodyHash: string | null;
  readonly neighbours: Neighbours | null;
}

type CandidateSites = ReadonlyMap<string, ERoundSite>;
type RawRow = Readonly<Record<string, unknown>>;
const radius = germanLiveSiteMatchRadiusMeters;

function validPins(value: unknown): value is readonly GeographicCoordinate[] {
  if (!Array.isArray(value)) return false;
  return value.every((pin: unknown) =>
    typeof pin === "object" && pin !== null && "latitude" in pin && "longitude" in pin &&
    typeof pin.latitude === "number" && Number.isFinite(pin.latitude) && Math.abs(pin.latitude) <= 90 &&
    typeof pin.longitude === "number" && Number.isFinite(pin.longitude) && Math.abs(pin.longitude) <= 180);
}

// The generated index includes only nationally unique installations and EVSEs and
// carries neighbour evidence extracted from the entire original DATEX publication.
export function meteredPairSites(asOf: Date, receipt?: ERoundStaticReceipt): CandidateSites {
  const result = new Map<string, ERoundSite>();
  if (Date.parse(directory.publishedAt) > asOf.getTime()) return result;
  // The offer version is the HTTP filename timestamp. The validated DATEX timestamp
  // may differ by up to an hour, including a version slightly before publication.
  const knownSeed = receipt?.seedHash === directory.sourceSHA256 || receipt?.seedHash === eroundCatalogueSeedHash;
  const newer = receipt?.knownVersion && (knownSeed ||
    receipt.knownVersion.getTime() >= Date.parse(directory.publishedAt) - 3_600_000);
  if (newer && (!knownSeed || !/^[a-f0-9]{64}$/u.test(receipt.bodyHash ?? "") || !receipt.verifiedVersion ||
    +receipt.verifiedVersion !== +receipt.knownVersion || +receipt.verifiedVersion > +asOf)) return result;
  const original: Neighbours = directory.neighbours;
  for (const site of directory.sites) {
    const [station] = site.stations;
    if (site.stations.length !== 1 || !station || station.points.length !== 2 ||
      station.points[0]!.kw !== station.points[1]!.kw || station.points[0]!.evse === station.points[1]!.evse) continue;
    const updated = newer ? receipt.neighbours?.[site.id] : [];
    if (newer && receipt.bodyHash !== directory.sourceSHA256) {
      const marker = receipt.neighbours?.["metered-pair:" + site.id];
      if (!Array.isArray(marker) || marker.length !== 0) continue;
    }
    if (!validPins(updated) || [...(original[site.id] ?? []), ...updated].some(pin => near(pin, station, radius))) continue;
    result.set(station.id, site);
  }
  return result;
}

export function meteredPairInventoryFingerprint(sites: CandidateSites): string {
  return createHash("sha256").update("eround-metered-pairs-v1:").update(directory.sourceSHA256)
    .update(JSON.stringify([...sites.keys()].sort())).digest("hex");
}

interface MeterKey { hash: string; x: Buffer }
function decodeMeter(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || value.length > 1024) return undefined;
  const encoded = value.trim();
  if (/^(?:[\da-f]{2})+$/iu.test(encoded)) return Buffer.from(encoded, "hex");
  if (!/^[\da-z+/]+={0,2}$/iu.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.toString("base64") === encoded ? bytes : undefined;
}

function meterKey(value: unknown): MeterKey | undefined {
  const der = decodeMeter(value);
  if (!der) return undefined;
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || !key.export({ format: "der", type: "spki" }).equals(der)) return undefined;
    const { crv, x, y } = key.export({ format: "jwk" });
    if (!crv || !x || !y) return undefined;
    return { hash: createHash("sha256").update(JSON.stringify([crv, x, y])).digest("hex"), x: Buffer.from(x, "base64url") };
  } catch {
    return undefined;
  }
}

function samePin(a: GeographicCoordinate, b: GeographicCoordinate): boolean {
  return a.latitude === b.latitude && a.longitude === b.longitude;
}

function meteredInstallation(observation: NormalizedLocationObservation, sites: CandidateSites) {
  const { location, rawPayload: raw } = observation;
  const source = sites.get(location.sourceReference.sourceRecordId);
  const station = source?.stations[0];
  const [first, second] = location.chargingPoints;
  if (!location.active || !source || !station || source.operator !== location.operatorName ||
    source.postalCode !== location.address.postalCode || !samePin(station, location.coordinate) ||
    location.chargingPoints.length !== 2 || !first || !second ||
    typeof first.nativeIdentity !== "string" || !/^[A-Z\d*]+$/iu.test(first.nativeIdentity) ||
    first.nativeIdentity !== second.nativeIdentity || first.id === second.id) return;
  const repeated = normalizeOICPEVSEIdentity(first.nativeIdentity);
  const sourceKeys = station.points.map(p => p.evse).sort();
  if (!repeated || !sourceKeys.includes(repeated) || raw["Anzahl Ladepunkte"] !== "2" ||
    raw["Ladeeinrichtungs-ID"] !== station.id || !location.chargingPoints.every((p, i) => {
      const slot = i + 1, kw = station.points[0]!.kw;
      const stated = raw["Nennleistung Stecker" + slot];
      return typeof stated === "string" && /^\d+(?:[,.]0+)?$/u.test(stated.trim()) && Number(stated.replace(",", ".")) === kw &&
        raw["EVSE-ID" + slot] === p.nativeIdentity && p.identityDecision === "exact" && p.canonicalEVSEIdentity === repeated &&
        p.maximumPowerKW === kw && p.connectors.length === 1 && p.connectors[0]?.sourceValue === registerCCS &&
        p.connectors[0].maximumPowerKW === kw;
    })) return;
  for (let slot = 3; slot <= 6; slot++) {
    if (["EVSE-ID", "Public Key", "Steckertypen", "Nennleistung Stecker"].some(field => raw[field + slot])) return;
  }
  const a = meterKey(raw["Public Key1"]), b = meterKey(raw["Public Key2"]);
  if (!a || !b || a.hash === b.hash) return;
  const proof: ERoundMeteredPair = {
    siteId: source.id, registerEVSEKey: repeated, sourceEVSEKeys: sourceKeys,
    meterKeyHashes: [a.hash, b.hash].sort(), inventoryHash: directory.sourceSHA256,
    sourceUrl: directory.source, observedAt: directory.publishedAt
  };
  return { source, station, proof, meters: [a, b], location };
}

type MeteredCandidate = NonNullable<ReturnType<typeof meteredInstallation>>;

function conflictsWithKeys(raw: RawRow, candidate: MeteredCandidate): boolean {
  for (let slot = 1; slot <= 6; slot++) {
    const evse = raw["EVSE-ID" + slot];
    if (typeof evse === "string" && evse && [evse, ...evse.split(/[\s,;/|]+/u)].some(part =>
      candidate.proof.sourceEVSEKeys.includes(normalizeOICPEVSEIdentity(part) ?? ""))) return true;
    const meterField = raw["Public Key" + slot];
    if (typeof meterField === "string" && meterField) {
      // Rejected rows may list more than one key. Recognise wrapped PEM/DER as
      // well as separate keys and both compressed and uncompressed EC points.
      const contents = meterField.replace(/-----(?:BEGIN|END) PUBLIC KEY-----/gu, "");
      const mentions = new Set([contents.replace(/\s/gu, ""), ...contents.split(/[\s,;|]+/u)]);
      for (const mention of mentions) {
        const meter = decodeMeter(mention);
        if (meter && candidate.meters.some(key => meter.includes(key.x))) return true;
      }
    }
  }
  return false;
}

function contestedRegister(candidate: MeteredCandidate, record: StaticProviderRecordResult): boolean {
  const { location, station } = candidate;
  const raw = record.kind === "quarantine" ? record.rawPayload : record.observation.rawPayload;
  if (raw["Ladeeinrichtungs-ID"] === station.id || conflictsWithKeys(raw, candidate)) return true;
  if (record.kind === "observation") {
    const other = record.observation.location;
    return other.sourceReference.sourceRecordId === station.id ||
      (potentiallySameOperator(other.operatorName, location.operatorName) && near(station, other.coordinate, radius));
  }
  if (record.quarantine.sourceRecordId === station.id) return true;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  if (!potentiallySameOperator(text(raw.Betreiber), location.operatorName)) return false;
  const coordinate = (value: unknown) => {
    const decimal = text(value).replace(",", ".");
    return /^\+?\d+(?:\.\d+)?$/u.test(decimal) ? Number(decimal) : NaN;
  };
  const latitude = coordinate(raw.Breitengrad), longitude = coordinate(raw.Längengrad);
  return !(latitude >= 47 && latitude <= 56 && longitude >= 5 && longitude <= 16) ||
    near(station, { latitude, longitude }, radius);
}

function contestedPublisher(candidate: MeteredCandidate, publishers: readonly GermanSiteInventory[], claims: readonly MotorwayClaim[]): boolean {
  const { location, station, proof } = candidate;
  const corroborating = new Set<string>();
  for (const site of publishers) {
    const relevantKey = site.points.some(p => proof.sourceEVSEKeys.includes(p.evseKey) ||
      (p.circleKCabinet?.alternate && proof.sourceEVSEKeys.includes(p.circleKCabinet.alternate.evseKey)));
    if (!relevantKey && !(potentiallySameOperator(site.operatorName, location.operatorName) && near(station, site, radius))) continue;
    if (site.operatorName !== location.operatorName || !samePin(station, site) || location.address.postalCode !== site.postalCode ||
      site.points.length !== 2 || !proof.sourceEVSEKeys.every(key => site.points.some(p =>
        p.evseKey === key && p.powerKW === station.points[0]!.kw && p.connector === registerCCS && !p.circleKCabinet))) return true;
    corroborating.add(site.providerId + "/" + site.locationId);
  }
  return claims.some(c => !corroborating.has(c.providerId + "/" + c.locationId) &&
    (!c.operatorNames.length || c.operatorNames.some(n => potentiallySameOperator(n, location.operatorName))) &&
    (c.latitude === null || c.longitude === null || near({ latitude: c.latitude, longitude: c.longitude }, station, radius)));
}

/** Preserve every raw observation; only a proven pair loses its ambiguous individual join keys. */
export function distinguishMeteredPairs(records: readonly StaticProviderRecordResult[], sites: CandidateSites,
  publishers: readonly GermanSiteInventory[], claims: readonly MotorwayClaim[]): readonly StaticProviderRecordResult[] {
  return records.map((record, index) => {
    if (record.kind !== "observation") return record;
    const candidate = meteredInstallation(record.observation, sites);
    if (!candidate || records.some((other, i) => i !== index && contestedRegister(candidate, other)) ||
      contestedPublisher(candidate, publishers, claims)) return record;
    const location = candidate.location;
    const chargingPoints = location.chargingPoints.map(point => {
      const unresolved = {
        ...point, identityDecision: "unresolved" as const,
        sourceReference: { ...point.sourceReference, eroundMeteredPair: candidate.proof }
      };
      delete unresolved.canonicalEVSEIdentity;
      delete unresolved.providerEVSEKey;
      return unresolved;
    });
    return { ...record, observation: { ...record.observation, location: { ...location, chargingPoints } } };
  });
}
