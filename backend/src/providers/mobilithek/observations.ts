import { createHash } from "node:crypto";
import { availabilityLimits } from "../../application/candidate-availability.js";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { providers } from "./sources.js";
import type { GermanLiveProviderId, NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import type { AvailabilityState } from "../../domain/normalized-charging.js";

export const maximumAgeMs = availabilityLimits.maximumAgeSeconds * 1_000;

export interface GermanLiveFeed {
  readonly kind: "snapshot" | "delta";
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly sha256: string;
  readonly observations: readonly NormalizedAvailabilityObservation[];
  readonly quarantineCount: number;
}
export type NoFreshData = { readonly kind: "no_fresh_data" };

export function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid charging feed object.");
  return value as Record<string, unknown>;
}

export function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid charging feed list.");
  return value;
}

export function instant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ||
    !Number.isFinite(Date.parse(value))) throw new Error("Invalid charging feed timestamp.");
  return new Date(value).toISOString();
}

export function requireFresh(observedAt: string, fetchedAt: string): void {
  const age = Date.parse(fetchedAt) - Date.parse(observedAt);
  if (age < 0 || age > maximumAgeMs) throw new Error("Charging feed is outside the live window.");
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class LiveObservations {
  private readonly rows = new Map<string, { observedAt: string; states: Map<AvailabilityState, NormalizedAvailabilityObservation> }>();
  quarantineCount = 0;

  constructor(private readonly provider: GermanLiveProviderId, private readonly sourceUrl: string,
    private readonly fetchedAt: string) {}

  add(id: unknown, state: AvailabilityState, time: unknown, raw: unknown, fetchedAt = this.fetchedAt): boolean {
    if (typeof id !== "string" || id.length > 64 || !/^DE\*?[A-Z0-9]{3}\*?E\*?[A-Z0-9]+(?:\*[A-Z0-9]+)*$/iu.test(id)) {
      throw new Error("Invalid German charging point ID.");
    }
    const key = normalizeOICPEVSEIdentity(id);
    if (!key) throw new Error("Unexpected charging point identity.");
    if (!key.startsWith(providers[this.provider].prefix)) {
      // The Eco-Movement relay also carries valid German observations for other operators.
      if (this.provider === "ionity_ecomovement") return false;
      throw new Error("Unexpected charging point identity.");
    }
    const observedAt = instant(time);
    if (observedAt > fetchedAt) throw new Error("Charging observation is in the future.");
    if (Date.parse(fetchedAt) - Date.parse(observedAt) > maximumAgeMs) return false;
    const sourceReference: NormalizedAvailabilityObservation["sourceReference"] = { providerId: this.provider, sourceRecordId: id,
      qualityTier: this.provider === "ionity_ecomovement" ? "open_data" : "operator",
      sourceUrl: this.sourceUrl, observedAt, fetchedAt, contentHash: digest(raw) };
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

  result(kind: GermanLiveFeed["kind"], observedAt: string, fetchedAt?: string): GermanLiveFeed;
  result(kind: GermanLiveFeed["kind"], observedAt: string, fetchedAt: string, allowEmpty: boolean): GermanLiveFeed | NoFreshData;
  result(kind: GermanLiveFeed["kind"], observedAt: string, fetchedAt = this.fetchedAt, allowEmpty = false): GermanLiveFeed | NoFreshData {
    const observations: NormalizedAvailabilityObservation[] = [];
    let quarantineCount = this.quarantineCount;
    for (const group of this.rows.values()) {
      if (Date.parse(fetchedAt) - Date.parse(group.observedAt) > maximumAgeMs) continue;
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
    if (!observations.length) {
      if (allowEmpty && !quarantineCount) return { kind: "no_fresh_data" };
      throw new Error("Charging feed contains no fresh EVSE observations.");
    }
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
    case "BLOCKED": case "INOPERATIVE": case "OUTOFORDER": case "PLANNED": case "REMOVED": return "out_of_service";
    case "UNKNOWN": return "unknown";
    default: return undefined;
  }
}
