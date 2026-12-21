import { createHash } from "node:crypto";
import { maximumSwissRefreshEVSEs, type ViaFreiRefresh } from "./live-refresh-request.js";
import { germanLiveProviderIds, type GermanLiveProviderId } from "../domain/live-provider.js";

// The app waits for admission, execution and one final poll per batch.
const siteTiming = {
  queueSeconds: 80,
  taskSeconds: 60,
  pollAllowanceMilliseconds: 10_000,
} as const;

export const siteStatusLimits = {
  ...siteTiming,
  publicationReserveMilliseconds: 1_000,
  clockSkewMilliseconds: 5_000,
  // Keep the earliest reply readable through the final poll plus ten seconds of margin.
  receiptLifetimeMilliseconds: (siteTiming.queueSeconds + siteTiming.taskSeconds) * 1_000
    + siteTiming.pollAllowanceMilliseconds + 10_000,
  cleanupBatch: 64,
  // Up to 64 register UUIDs plus the private envelope.
  bodyBytes: 2_752,
} as const;

// Separate namespace for the structural selection. It has no availability
// fields and can be used after the short-lived status has expired.
export function powerProofKey(receiptKey:string) {
  return createHash("sha256").update("nextstop-qualified-power:"+receiptKey).digest("hex");
}

// An opaque, per-target reply address. Never pass the search context, route,
// filters, device identity or even a shared search identifier to a worker.
export type SiteStatusTarget =
  | { providerId: GermanLiveProviderId; locationId: string; inventoryHash?: string; anchorLocationId?: string; projectionId?: string }
  | { providerId: "german_nearby"; projectionId: string; anchorLocationId: string }
  | { providerId: "ich_tanke_strom"; projectionId: string; locationIds: readonly string[] }
  | ViaFreiRefresh;
interface Reply { receiptKey: string; deadline: number }
export type SingleSiteTask = SiteStatusTarget & Reply;
export interface PreferredTask extends Reply {
  providerId: "preferred_sources";
  /** Optional for queued tasks from earlier releases. Absence always means metered. */
  deviceReview?: true;
  projectionId: string;
  sites: readonly { anchor: string; key: string }[];
}
export const maximumResearchSites = 20;
export type SiteStatusTask = SingleSiteTask | PreferredTask;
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
  task({ providerId: {const:"preferred_sources"}, projectionId:uuid, deviceReview: { const: true },
    sites:{type:"array",minItems:1,maxItems:maximumResearchSites,uniqueItems:true,
      items:{type:"object",additionalProperties:false,required:["anchor","key"],properties:{anchor:uuid,key:hash}}}
  }, "projectionId", "sites"),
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
