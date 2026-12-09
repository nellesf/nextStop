import { createHash } from "node:crypto";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { providers } from "./sources.js";
import type { GermanGeographicClaim, GermanLiveProviderId, GermanSiteInventory, NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { AvailabilityState } from "../../domain/normalized-charging.js";

export interface GermanLiveFeed {
  readonly kind: "snapshot" | "delta";
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sha256: string;
  readonly observations: readonly NormalizedAvailabilityObservation[];
  readonly quarantineCount: number;
  readonly withdrawnSiteInventoryIds?: readonly string[];
  /** Present on replacement (including withdrawal); absent on a delta for the same static baseline. */
  readonly siteInventories?: readonly GermanSiteInventory[];
  /** Present only after every published German location in a healthy, unchanged baseline was read. */
  readonly geographicClaims?: readonly GermanGeographicClaim[];
  readonly relayCursorAt?: string;
  /** Direct DATEX status using this previously verified OCPI baseline, without advancing it. */
  readonly retainedRelayFullAt?: string;
  readonly inventoryScope?: "published_DEU_locations";
}

export function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid charging feed object.");
  return value as Record<string, unknown>;
}

export function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid charging feed list.");
  return value;
}

export function instant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error("Invalid charging feed timestamp.");
  }
  return new Date(value).toISOString();
}

export function sourceInstant(value: unknown, fetchedAt: string): string {
  const timestamp = instant(value);
  if (timestamp > instant(fetchedAt)) throw new Error("Charging feed timestamp is in the future.");
  return timestamp;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function relayEVSEKey(provider: GermanLiveProviderId, id: unknown): string | undefined {
  if (typeof id !== "string" || id.length > 64 || !/^[A-Z]{2}\*?[A-Z0-9]{3}\*?E\*?[A-Z0-9]+(?:\*[A-Z0-9]+)*$/iu.test(id)) return undefined;
  const key = normalizeOICPEVSEIdentity(id);
  const prefix = providers[provider].prefix;
  return !prefix || key?.startsWith(prefix) ? key : undefined;
}

export class LiveObservations {
  // Usually there is just one observation per key. Keep different states only
  // when their event times tie, or when distinct Eco-Movement relay UIDs claim it.
  private readonly rows = new Map<string, [NormalizedAvailabilityObservation, ...NormalizedAvailabilityObservation[]]>();
  private readonly conflictingRelayRows = new Map<string, Map<string, NormalizedAvailabilityObservation>>();
  quarantineCount = 0;

  constructor(private readonly provider: GermanLiveProviderId, private readonly sourceUrl: string,
    private readonly fetchedAt: string) {}

  add(id: unknown, state: AvailabilityState, time: unknown, raw: unknown, fetchedAt = this.fetchedAt, removed = false, relayEVSEUid?: string): void {
    const key = relayEVSEKey(this.provider, id);
    if (!key || typeof id !== "string") throw new Error("Invalid charging point identity for provider.");
    const observedAt = sourceInstant(time, fetchedAt);
    const sourceReference: NormalizedAvailabilityObservation["sourceReference"] = { providerId: this.provider, sourceRecordId: id,
      qualityTier: this.provider === "ionity_ecomovement" ? "open_data" : "operator",
      sourceUrl: this.sourceUrl, observedAt, fetchedAt, ...(relayEVSEUid ? { relayEVSEUid } : {}), contentHash: digest(raw), ...(removed ? { removed: true as const } : {}) };
    const observation = { providerEVSEKey: key, nativeIdentity: id, observedAt, state, sourceReference };
    const previous = this.rows.get(key);
    const first = previous?.[0];
    const previousUid = first?.sourceReference.relayEVSEUid;
    if (relayEVSEUid && first && previousUid && (previousUid !== relayEVSEUid || this.conflictingRelayRows.has(key))) {
      const conflicts = this.conflictingRelayRows.get(key) ?? new Map([[previousUid, first]]);
      conflicts.set(relayEVSEUid, observation);
      this.conflictingRelayRows.set(key, conflicts);
    }
    if (!previous || observedAt > previous[0].observedAt) {
      this.rows.set(key, [observation]);
    } else if (observedAt === previous[0].observedAt) {
      const index = previous.findIndex(row => row.state === state);
      if (index < 0) previous.push(observation);
      else if (sourceReference.contentHash < previous[index]!.sourceReference.contentHash) previous[index] = observation;
    }
  }

  result(kind: GermanLiveFeed["kind"], observedAt: string, fetchedAt = this.fetchedAt): GermanLiveFeed {
    const observations: NormalizedAvailabilityObservation[] = [];
    let quarantineCount = this.quarantineCount;
    for (const group of this.rows.values()) {
      const first = group[0];
      const conflicts = this.conflictingRelayRows.get(first.providerEVSEKey);
      if (group.length === 1 && !conflicts) { observations.push(first); continue; }
      const states = (conflicts ? [...conflicts.values()] : group).sort((a, b) =>
        a.state.localeCompare(b.state) || a.sourceReference.contentHash.localeCompare(b.sourceReference.contentHash));
      quarantineCount += states.length - 1;
      const conflictingObservations = states.map(row => ({ state: row.state, contentHash: row.sourceReference.contentHash }));
      const base = states.reduce((latest, row) => row.observedAt > latest.observedAt ? row : latest);
      const sourceReference = { ...base.sourceReference, contentHash: digest(conflictingObservations), conflictingObservations };
      if (conflicts) delete sourceReference.relayEVSEUid;
      observations.push({ ...base, state: "unknown", sourceReference });
    }
    observations.sort((a, b) => a.providerEVSEKey.localeCompare(b.providerEVSEKey));
    const sha256 = digest([this.provider, this.sourceUrl, kind, observedAt, quarantineCount,
      observations.map(row => [row.providerEVSEKey, row.state, row.observedAt, row.sourceReference.contentHash])]);
    return { kind, observedAt, fetchedAt, sha256, observations, quarantineCount };
  }
}

export function ocpiStatus(value: unknown): AvailabilityState | undefined {
  switch (value) {
    case "AVAILABLE": return "available";
    case "CHARGING": return "occupied";
    case "RESERVED": return "reserved";
    case "BLOCKED": case "INOPERATIVE": case "OUTOFORDER": case "PLANNED": return "out_of_service";
    case "REMOVED": case "UNKNOWN": case "STATIC": return "unknown";
    default: return undefined;
  }
}
