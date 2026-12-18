import { createHash } from "node:crypto";

import { normalizeOICPEVSEIdentity, normalizeProviderEVSEKey } from "../../domain/evse-identity.js";
import type { NormalizedChargingLocation, SourceReference } from "../../domain/normalized-charging.js";
import { stableId } from "../../domain/stable-id.js";
import { ichTankeStromDescriptor as provider } from "./descriptor.js";
import { isRecord, locations, locationsURL, maximumRecords } from "./ocpi-location-client.js";
import { ocpiStatusKey, readOcpiInstant, readOcpiStatusKey, type OcpiStatusKey } from "./ocpi-status-key.js";
import type { IchTankeStromStaticRecordResult } from "./static-provider.js";

export { downloadOcpiLocations } from "./ocpi-location-client.js";

type ObjectData = Readonly<Record<string, unknown>>;
type Identity = OcpiStatusKey & { readonly nativeIdentity: string };
interface Entry {
  readonly site: ObjectData;
  readonly evse: ObjectData;
  readonly rowNumber: number;
  readonly publicKey: string | undefined;
  readonly statusKey: string | undefined;
  readonly identity: Identity | undefined;
}

function statusAddress(site: ObjectData, evse: ObjectData): OcpiStatusKey | undefined {
  try {
    return readOcpiStatusKey({
      country_code: site.country_code, party_id: site.party_id,
      location_id: site.id, evse_uid: evse.uid,
    });
  } catch {
    return undefined;
  }
}

// Check both directions before accepting a single match. An otherwise malformed
// record claiming the same public ID or the same status URL is still a conflict.
function inventory(payload: unknown) {
  const rows: Entry[] = [];
  const publicIDs = new Set<string>();
  const statusURLs = new Set<string>();
  const duplicateIDs = new Set<string>();
  const duplicateURLs = new Set<string>();
  let rowNumber = 0;
  for (const site of locations(payload)) {
    if (!isRecord(site) || !Array.isArray(site.evses)) throw new Error("Missing BFE OCPI EVSE list.");
    for (const evse of site.evses as unknown[]) {
      if (++rowNumber > maximumRecords) throw new Error("Too many BFE OCPI EVSEs.");
      if (!isRecord(evse)) throw new Error("Invalid BFE OCPI EVSE.");
      if (evse.status === "REMOVED" || evse.status === "PLANNED") continue;
      const nativeIdentity = typeof evse.evse_id === "string" ? evse.evse_id : "";
      const publicKey = normalizeProviderEVSEKey(nativeIdentity);
      if (publicKey) {
        if (publicIDs.has(publicKey)) duplicateIDs.add(publicKey);
        publicIDs.add(publicKey);
      }
      const address = statusAddress(site, evse);
      const statusKey = address && ocpiStatusKey(address);
      if (statusKey) {
        if (statusURLs.has(statusKey)) duplicateURLs.add(statusKey);
        statusURLs.add(statusKey);
      }
      // country_code identifies the CPO, not the physical location.
      if (site.publish === false || (site.country !== undefined && site.country !== "CHE")) continue;
      const identity = address && /^[A-Za-z0-9*]{1,64}$/u.test(nativeIdentity)
        && normalizeOICPEVSEIdentity(nativeIdentity) ? { ...address, nativeIdentity } : undefined;
      rows.push({ site, evse, rowNumber, publicKey, statusKey, identity });
    }
  }
  return rows.map(row => {
    const issues: string[] = [];
    if (!row.identity) issues.push("invalid_ocpi_identity");
    if (row.publicKey && duplicateIDs.has(row.publicKey)) issues.push("duplicate_evse_id");
    if (row.statusKey && duplicateURLs.has(row.statusKey)) issues.push("duplicate_status_identity");
    if (row.site.publish !== true || row.site.country !== "CHE") issues.push("unverified_public_swiss_location");
    return { ...row, issues };
  });
}

export function ocpiLocationIndex(payload: unknown): ReadonlyMap<string, Identity> {
  const index = new Map<string, Identity>();
  for (const { publicKey, identity, issues } of inventory(payload)) {
    if (publicKey && identity && !issues.length) index.set(publicKey, identity);
  }
  return index;
}

/** A projection stores the already checked public ID and opaque status address together.
 * Revalidate the binding before using any part of it in an upstream URL. */
export function importedStatusIndex(rows: readonly unknown[]): ReadonlyMap<string, Identity> {
  const index = new Map<string, Identity>();
  const owners = new Map<string, string>();
  for (const encoded of rows) {
    if (encoded == null) continue;
    if (typeof encoded !== "string" || encoded.length > 512) throw new Error("Invalid imported Swiss identity.");
    const data: unknown = JSON.parse(encoded);
    const nativeIdentity = isRecord(data) ? data.nativeIdentity : undefined;
    if (typeof nativeIdentity !== "string" || !/^[A-Za-z0-9*]{1,64}$/u.test(nativeIdentity)) {
      throw new Error("Invalid imported Swiss public ID.");
    }
    const key = normalizeOICPEVSEIdentity(nativeIdentity);
    if (!key) throw new Error("Invalid imported Swiss public ID.");
    const address = readOcpiStatusKey(data);
    const urlKey = ocpiStatusKey(address);
    const previous = index.get(key);
    if ((previous && ocpiStatusKey(previous) !== urlKey) || (owners.has(urlKey) && owners.get(urlKey) !== key)) {
      throw new Error("Conflicting imported Swiss identities.");
    }
    index.set(key, { ...address, nativeIdentity });
    owners.set(urlKey, key);
  }
  return index;
}

function coordinate(raw: unknown): NormalizedChargingLocation["coordinate"] | undefined {
  if (!isRecord(raw)) return undefined;
  const { latitude, longitude } = raw;
  if (typeof latitude !== "string" || typeof longitude !== "string"
      || !/^\d+(?:\.\d+)?$/u.test(latitude) || !/^\d+(?:\.\d+)?$/u.test(longitude)) return undefined;
  const lat = Number(latitude), lon = Number(longitude);
  return lat >= 45 && lat <= 48.5 && lon >= 5 && lon <= 11.5 ? { latitude: lat, longitude: lon } : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replaceAll(/\s+/gu, " ");
  return trimmed && trimmed.length <= 255 && !trimmed.includes("\0") ? trimmed : undefined;
}

function connector(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const sourceValue = text(raw.standard);
  if (!sourceValue || !/^[A-Z0-9_]{1,64}$/u.test(sourceValue)) return undefined;
  let watts = raw.max_electric_power;
  // OCPI 2.3 defines max_voltage as line-to-neutral on three-phase AC.
  // An explicit cap always wins, even when the electrical product is higher.
  if (watts === undefined) {
    const volts = raw.max_voltage, amps = raw.max_amperage;
    const phases = raw.power_type === "AC_3_PHASE" ? 3
      : raw.power_type === "AC_1_PHASE" || raw.power_type === "DC" ? 1 : undefined;
    if (!phases || typeof volts !== "number" || typeof amps !== "number"
        || !Number.isSafeInteger(volts) || !Number.isSafeInteger(amps) || volts <= 0 || amps <= 0) return undefined;
    watts = phases * volts * amps;
  }
  if (typeof watts !== "number" || !Number.isSafeInteger(watts) || watts < 1_000 || watts > 10_000_000) {
    return undefined;
  }
  return { sourceValue, maximumPowerKW: Math.floor(watts / 1_000) };
}

export function readOcpiLocations(
  payload: unknown, observedAt: string, fetchedAt: string,
): readonly IchTankeStromStaticRecordResult[] {
  readOcpiInstant(observedAt);
  readOcpiInstant(fetchedAt);
  const results: IchTankeStromStaticRecordResult[] = [];
  for (const { site, evse, rowNumber, publicKey, identity, issues } of inventory(payload)) {
    const operatorName = isRecord(site.operator) ? text(site.operator.name) : undefined;
    const position = coordinate(evse.coordinates) ?? coordinate(site.coordinates);
    const plugs: readonly unknown[] = Array.isArray(evse.connectors) ? evse.connectors : [];
    const connectors = plugs.map(connector).filter(value => value !== undefined);
    const rawPayload = { ...site, evses: [evse] };
    if (!operatorName) issues.push("missing_operator");
    if (!position) issues.push("implausible_swiss_coordinate");
    if (!connectors.length || connectors.length !== plugs.length) issues.push("invalid_connector_or_power");
    const sourceRecordId = text(evse.evse_id);
    if (!operatorName || !position || !publicKey || !identity || !sourceRecordId || issues.length) {
      results.push({
        kind: "quarantine", rawPayload,
        quarantine: { rowNumber, ...(sourceRecordId ? { sourceRecordId } : {}), issueCodes: issues },
      });
      continue;
    }
    const sourceReference: SourceReference = {
      providerId: provider.id, sourceRecordId, qualityTier: provider.qualityTier, observedAt, fetchedAt,
      sourceUrl: `${locationsURL}/${identity.country_code}/${identity.party_id}/${encodeURIComponent(identity.location_id)}`,
      contentHash: createHash("sha256").update(JSON.stringify(rawPayload)).digest("hex"),
    };
    const address = Object.fromEntries(Object.entries({
      street: text(site.address), city: text(site.city), postalCode: text(site.postal_code), state: text(site.state),
    }).filter(([, value]) => value !== undefined));
    const location: NormalizedChargingLocation = {
      id: stableId("charging-location", [provider.id, sourceRecordId]),
      name: text(site.name) ?? operatorName, operatorName, address, coordinate: position, active: true,
      sourceReference,
      chargingPoints: [{
        id: stableId("charging-point", [provider.id, sourceRecordId]),
        nativeIdentity: sourceRecordId, providerEVSEKey: publicKey,
        canonicalEVSEIdentity: publicKey, identityDecision: "exact",
        maximumPowerKW: connectors.reduce((max, plug) => Math.max(max, plug.maximumPowerKW), 0), connectors,
        availability: { state: "unknown", isLive: false },
        sourceReference: { ...sourceReference, swissStatusIdentity: JSON.stringify(identity) },
      }],
    };
    results.push({ kind: "observation", observation: { location, rawPayload } });
  }
  if (!results.length) throw new Error("No public BFE OCPI EVSEs.");
  return results;
}
