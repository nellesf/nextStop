import { createHash } from "node:crypto";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { providers } from "./sources.js";
import type { GermanLiveProviderId, GermanSiteInventory, NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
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
  readonly relayCursorAt?: string;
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

export function germanEVSEKey(id: unknown): string | undefined {
  if (typeof id !== "string" || id.length > 64 || !/^DE\*?[A-Z0-9]{3}\*?E\*?[A-Z0-9]+(?:\*[A-Z0-9]+)*$/iu.test(id)) return undefined;
  return normalizeOICPEVSEIdentity(id);
}

export class LiveObservations {
  private readonly rows = new Map<string, { observedAt: string; states: Map<AvailabilityState, NormalizedAvailabilityObservation> }>();
  quarantineCount = 0;

  constructor(private readonly provider: GermanLiveProviderId, private readonly sourceUrl: string,
    private readonly fetchedAt: string) {}

  add(id: unknown, state: AvailabilityState, time: unknown, raw: unknown, fetchedAt = this.fetchedAt, removed = false): boolean {
    const key = germanEVSEKey(id);
    if (!key || typeof id !== "string") throw new Error("Invalid German charging point ID.");
    if (!key.startsWith(providers[this.provider].prefix)) {
      // The Eco-Movement relay also carries valid German observations for other operators.
      if (this.provider === "ionity_ecomovement") return false;
      throw new Error("Unexpected charging point identity.");
    }
    const observedAt = sourceInstant(time, fetchedAt);
    const sourceReference: NormalizedAvailabilityObservation["sourceReference"] = { providerId: this.provider, sourceRecordId: id,
      qualityTier: this.provider === "ionity_ecomovement" ? "open_data" : "operator",
      sourceUrl: this.sourceUrl, observedAt, fetchedAt, contentHash: digest(raw), ...(removed ? { removed: true as const } : {}) };
    const previous = this.rows.get(key);
    if (previous !== undefined && observedAt < previous.observedAt) return true;
    const group = previous?.observedAt === observedAt ? previous : { observedAt, states: new Map<AvailabilityState, NormalizedAvailabilityObservation>() };
    const sameState = group.states.get(state);
    if (sameState === undefined || sameState.sourceReference.contentHash > sourceReference.contentHash) {
      group.states.set(state, { providerEVSEKey: key, nativeIdentity: id, observedAt, state, sourceReference });
    }
    this.rows.set(key, group);
    return true;
  }

  result(kind: GermanLiveFeed["kind"], observedAt: string, fetchedAt = this.fetchedAt): GermanLiveFeed {
    const observations: NormalizedAvailabilityObservation[] = [];
    let quarantineCount = this.quarantineCount;
    for (const group of this.rows.values()) {
      const states = [...group.states.values()].sort((a, b) => a.state.localeCompare(b.state));
      const first = states[0];
      if (first === undefined) continue;
      if (states.length === 1) { observations.push(first); continue; }
      quarantineCount += states.length - 1;
      const conflictingObservations = states.map(row => ({ state: row.state, contentHash: row.sourceReference.contentHash }));
      observations.push({ ...first, state: "unknown", sourceReference: { ...first.sourceReference,
        contentHash: digest(conflictingObservations), conflictingObservations } });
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
