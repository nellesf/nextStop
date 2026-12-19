import { createHash } from "node:crypto";
import { JSONParser } from "@streamparser/json";
import { geodesicDistanceMeters, type GeographicCoordinate } from "../../domain/geodesy.js";
import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../../domain/live-provider.js";
import { list, record, sourceInstant } from "../mobilithek/observations.js";
import directory from "./eround-directory.generated.json" with { type: "json" };
import { autostromSites, autostromOperator, autostromBackend } from "./eround-seeds.js";

export type ERoundSite = (typeof directory.sites)[number];
export const eroundSites = [...directory.sites, ...directory.identifiedSites];
const seeds = new Map([...eroundSites, ...autostromSites].map(site => [site.id, site]));
const autostromIds = new Set(autostromSites.map(site => site.id));
const offer = directory.source;
export const eroundRegisterCheckMilliseconds = 28_000;
export const eroundCatalogueTransferMilliseconds = 90_000;
const limitWire = 32 * 1024 * 1024;
const limitDecoded = 192 * 1024 * 1024;
export type Neighbours = Readonly<Record<string, readonly GeographicCoordinate[]>>;
export interface ERoundPublication { readonly hash: string; readonly publishedAt: string; readonly neighbours: Neighbours }

function check(value: unknown): asserts value {
  if (!value) throw new Error("Incomplete eRound static publication.");
}
function path(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) value = record(value)[key];
  return value;
}
function german(value: unknown): string {
  const names = new Set(list(path(value, "values")).map(record).filter(v => v.lang === "de").map(v => v.value));
  const [name] = names;
  check(names.size === 1 && typeof name === "string" && name.trim() && name.length <= 256);
  return name.trim();
}
function external(value: unknown, kind: string): string[] {
  return list(path(value,"externalIdentifier")).map(record)
    .filter(x => path(x,"typeOfIdentifier","extendedValueG") === kind)
    .map(x => { check(typeof x.identifier === "string" && x.identifier.length <= 128); return x.identifier; });
}
function pin(station: unknown): GeographicCoordinate {
  const {latitude,longitude} = record(path(station,"locationReference","locAreaLocation","coordinatesForDisplay"));
  check(typeof latitude === "number" && Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    typeof longitude === "number" && Number.isFinite(longitude) && Math.abs(longitude) <= 180);
  return {latitude,longitude};
}
function operatorName(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/(?: (?:gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$/u, "");
}
function possiblySameOperator(a: string, b: string): boolean {
  return !a || !b || ["unknown","unbekannt"].includes(b) || a === b || a.startsWith(b + " ") || b.startsWith(a + " ");
}
function sameStation(station: unknown, index: number, seed: ERoundSite): boolean {
  const expected = seed.stations[index];
  if (!expected) return false;
  const declared = external(station,"stationIdBNetzA");
  const where = pin(station);
  const address = record(path(station,"locationReference","locAreaLocation","locLocationExtensionG","FacilityLocation","address"));
  const lines = list(address.addressLine).map(record);
  const line = (kind: string) => {
    const values = lines.filter(v => path(v,"type","value") === kind);
    if (kind === "houseNumber" && !seed.houseNumber && autostromIds.has(seed.id)) {
      if (values.length !== 1) return null;
      const entries = list(path(values[0],"text","values")).map(record).filter(v => v.lang === "de");
      return entries.length === 1 && typeof entries[0]!.value === "string" ? entries[0]!.value.trim() : null;
    }
    return values.length === 1 ? german(values[0]!.text) : null;
  };
  const refills = list(path(station,"refillPoint"));
  if (declared.length > 1 || (declared[0] ?? "") !== expected.id || where.latitude !== expected.latitude || where.longitude !== expected.longitude ||
    german(path(station,"operator","afacAnOrganisation","name")) !== seed.operator || address.countryCode !== "DE" || address.postcode !== seed.postalCode ||
    line("street") !== seed.street || line("houseNumber") !== seed.houseNumber || german(address.city) !== seed.city ||
    list(path(station,"refillPointByReference")).length || path(station,"numberOfRefillPoints") !== expected.points.length || refills.length !== expected.points.length) return false;
  return refills.every(item => {
    const point = record(path(item,"aegiElectricChargingPoint"));
    const ids = external(point,"evseId");
    const plug = list(point.connector);
    return ids.length === 1 && point.numberOfConnectors === 1 && path(point,"currentType","value") === "dc" && plug.length === 1 &&
      path(plug[0],"connectorType","value") === "iec62196T2COMBO" && expected.points.some(p =>
        p.evse === ids[0]!.toUpperCase().replaceAll("*", "") && path(plug[0],"maxPowerAtSocket") === p.kw*1000);
  });
}

/** Read metadata and one DATEX site at a time; even ineligible sites can disprove a neighbour match. */
export async function readERoundPublication(body: AsyncIterable<Uint8Array>, now: Date, signal?: AbortSignal): Promise<ERoundPublication> {
  const root = "$.payload.aegiEnergyInfrastructureTablePublication";
  const parser = new JSONParser({keepStack:false, paths:[root+".publicationTime",root+".publicationCreator",root+".headerInformation",
    root+".energyInfrastructureTable.*.energyInfrastructureSite.*",root+".energyInfrastructureTableByReference",
    root+".energyInfrastructureTable.*.idG",root+".energyInfrastructureTable.*.energyInfrastructureSiteByReference"]});
  const claims: {id:string; owner:string; position:GeographicCoordinate}[] = [];
  const occurrences = new Set<string>(), repeated = new Set<string>();
  const candidates = new Map<string,string[]>();
  const metadata = new Map<string,unknown>();
  const tables = new Set<string>();
  let count = 0;
  const claim = (id: string) => { if (occurrences.has(id)) repeated.add(id); occurrences.add(id); };
  parser.onValue = ({key,value}) => {
    if (typeof key === "string") {
      if (key === "idG") { check(typeof value === "string" && !tables.has(value)); tables.add(value); return; }
      if (key === "energyInfrastructureSiteByReference" || key === "energyInfrastructureTableByReference") { check(!list(value).length); return; }
      check(!metadata.has(key)); metadata.set(key,value); return;
    }
    const site = record(value), id = site.idG;
    check(typeof id === "string" && id.length > 0 && id.length <= 128 && ++count <= 100_000);
    claim("site:"+id);
    const stations = list(site.energyInfrastructureStation);
    check(stations.length > 0 && stations.length <= 256 && (!site.energyInfrastructureStationByReference || !list(site.energyInfrastructureStationByReference).length));
    const nativePoints: string[] = [];
    for (const st of stations) {
      const station = record(st), name = german(path(station,"operator","afacAnOrganisation","name"));
      claims.push({id,owner:operatorName(name),position:pin(station)});
      for (const installation of external(station,"stationIdBNetzA")) claim("installation:"+installation);
      check(!list(station.refillPointByReference).length && claims.length <= 200_000);
      for (const refill of list(station.refillPoint)) {
        const point = record(refill).aegiElectricChargingPoint;
        if (!point) continue;
        const nativeId = path(point,"idG"); check(typeof nativeId === "string" && nativeId.length <= 128);
        nativePoints.push("native:"+nativeId); claim("native:"+nativeId);
        for (const raw of external(point,"evseId")) claim("evse:"+raw.toUpperCase().replaceAll("*",""));
      }
    }
    const seed = seeds.get(id);
    if (seed && stations.length === seed.stations.length && stations.every((st,i) => sameStation(st,i,seed))) candidates.set(id,nativePoints);
  };
  const hash = createHash("sha256"); let size = 0;
  for await (const chunk of body) {
    signal?.throwIfAborted();
    size += chunk.length; check(size <= limitDecoded); hash.update(chunk); parser.write(chunk);
  }
  if (!parser.isEnded) parser.end();
  const creator = record(metadata.get("publicationCreator")), header = metadata.get("headerInformation");
  check(tables.size === directory.tableIds.length && directory.tableIds.every(id => tables.has(id)) && count && creator.country === "DE" && creator.nationalIdentifier === "DE-NAP-eRound" &&
    path(header,"informationStatus","value") === "real" && path(header,"confidentiality","value") === "noRestriction");
  const publishedAt = sourceInstant(metadata.get("publicationTime"), now.toISOString());
  const neighbours: Record<string,GeographicCoordinate[]> = {};
  for (const [id,nativePoints] of candidates) {
    const seed = seeds.get(id)!;
    if (repeated.has("site:"+id) || nativePoints.some(key => repeated.has(key)) || seed.stations.some(st =>
      st.points.some(p => repeated.has("evse:"+p.evse) || !occurrences.has("evse:"+p.evse)))) continue;
    const station = seed.stations[0]!;
    if (seed.stations.length === 1 && station.points.length === 2 && station.id && !repeated.has("installation:"+station.id)) {
      neighbours["metered-pair:"+id] = [];
    } else if (seed.stations.every(st => st.id && !repeated.has("installation:"+st.id))) {
      // Matching EVSEs alone cannot prove that the declared register installation
      // numbers are still unique across the full replacement publication.
      neighbours["power-installations:"+id] = [];
    }
    const owner = operatorName(seed.operator);
    const radius = germanLiveSiteMatchRadiusMeters + germanGeographicMatchRadiusMeters;
    const partner = owner === operatorName(autostromBackend) && autostromIds.has(id) ? operatorName(autostromOperator) : undefined;
    neighbours[id] = claims.filter(other => other.id !== id &&
      (possiblySameOperator(owner,other.owner) || (partner && possiblySameOperator(partner,other.owner))) &&
      seed.stations.some(st => Math.abs(st.latitude - other.position.latitude) < 0.003 &&
        geodesicDistanceMeters(st,other.position) <= radius)).map(other => other.position);
  }
  signal?.throwIfAborted();
  return {hash:hash.digest("hex"),publishedAt,neighbours};
}

/** Both HTTP methods must refer to the same fixed offer, UTC publication file and bounded wire length. */
export async function eroundFile(method: "HEAD"|"GET", fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(offer,{method,signal,redirect:"error",headers:{accept:"application/json, application/octet-stream"}});
  const disposition = response.headers.get("content-disposition") ?? "";
  const version = /^attachment;\s*filename="961625658278940672-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.json"$/u.exec(disposition)?.[1];
  const bytes = Number(response.headers.get("content-length"));
  if (!version || response.status !== 200 || (response.url !== "" && response.url !== offer) ||
    !["application/json","application/octet-stream"].includes(response.headers.get("content-type")?.split(";")[0] ?? "") ||
    !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limitWire) {
    await response.body?.cancel(); throw new Error("eRound static publication headers rejected.");
  }
  return {version: version+"Z",response};
}
