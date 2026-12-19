import { maximumSwissRefreshEVSEs, type ViaFreiRefresh } from "./live-refresh-request.js";
import { germanLiveProviderIds, type GermanLiveProviderId } from "../domain/live-provider.js";

export const siteStatusLimits = {
  // The maximum time to start a queued task and the watchdog for an
  // admitted worker use the same duration, with independent clocks.
  taskSeconds: 40,
  publicationReserveMilliseconds: 1_000,
  clockSkewMilliseconds: 5_000,
  // Preserve early results through both windows and the client's last poll.
  receiptLifetimeMilliseconds: 100_000,
  cleanupBatch: 64,
  // Up to 64 register UUIDs plus the private envelope.
  bodyBytes: 2_752,
} as const;

// An opaque, per-target reply address. Never pass the search context, route,
// filters, device identity or even a shared search identifier to a worker.
export type SiteStatusTarget =
  | { providerId: GermanLiveProviderId; locationId: string; inventoryHash?: string; anchorLocationId?: string; projectionId?: string }
  | { providerId: "german_nearby"; projectionId: string; anchorLocationId: string }
  | { providerId: "ich_tanke_strom"; projectionId: string; locationIds: readonly string[] }
  | ViaFreiRefresh;
export type SiteStatusTask = SiteStatusTarget & { receiptKey: string; deadline: number };
export interface SiteStatusDispatch {
  enqueueSite(task: SiteStatusTask): Promise<boolean>;
}

const uuid = { type: "string", format: "uuid" };
const hash = { type: "string", pattern: "^[a-f0-9]{64}$" };
function task(properties: Record<string, unknown>, ...required: string[]) {
  return { type: "object", additionalProperties: false, required: ["providerId","receiptKey","deadline",...required],
    properties: { ...properties, receiptKey: hash, deadline: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } } };
}
export const siteTaskSchemas = [
  task({ providerId: { type: "string", enum: germanLiveProviderIds },
    locationId: { type:"string", pattern: "^[1-9][0-9]{0,18}$" }, inventoryHash: hash }, "locationId"),
  task({ providerId: { type: "string", enum: germanLiveProviderIds },
    locationId: { type:"string", pattern: "^[1-9][0-9]{0,18}$" }, inventoryHash: hash,
    anchorLocationId: uuid, projectionId: uuid }, "locationId", "inventoryHash", "anchorLocationId", "projectionId"),
  task({ providerId: { const: "german_nearby" }, projectionId: uuid, anchorLocationId: uuid }, "projectionId", "anchorLocationId"),
  task({ providerId: { const: "ich_tanke_strom" }, projectionId: uuid,
    locationIds: {type:"array",minItems:1,maxItems:maximumSwissRefreshEVSEs,uniqueItems:true,items:uuid} }, "projectionId", "locationIds"),
  task({ providerId: { const: "viafrei" }, projectionId: uuid, anchorLocationId: uuid, includePowerGroups: { const:true } },
    "projectionId", "anchorLocationId"),
];
