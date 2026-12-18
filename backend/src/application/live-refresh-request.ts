import { liveProviderIds, type LiveProviderId } from "../domain/live-provider.js";

/** Both IDs refer to the public static register. Clients cannot supply a URL or coordinates. */
export interface ViaFreiRefresh {
  readonly providerId: "viafrei";
  readonly projectionId: string;
  readonly anchorLocationId: string;
  /** Read public equipment groups at this site. No driver-selected power travels with the task. */
  readonly includePowerGroups?: true;
}

/** Public provider keys only. Never include a search context, location or route. */
export interface SwissRefresh {
  readonly providerId: "ich_tanke_strom";
  readonly evseKeys: readonly string[];
}

export const maximumSwissRefreshEVSEs = 64;
const swissKey = /^[A-Z0-9]{4,64}$/u;
export type LiveRefreshRequest = { readonly providerId: LiveProviderId } | ViaFreiRefresh | SwissRefresh;
export type LiveRefreshTarget = LiveProviderId | ViaFreiRefresh | SwissRefresh;
export type SiteRefreshHandler = (site: ViaFreiRefresh) => Promise<void>;

export function refreshRequest(target: LiveRefreshTarget): LiveRefreshRequest {
  if (typeof target === "string") return { providerId: target };
  if (target.providerId === "viafrei") return target;
  const keys = target.evseKeys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > maximumSwissRefreshEVSEs) {
    throw new Error("Invalid Swiss refresh size.");
  }
  const unique = [...new Set<string>(keys)];
  if (unique.some(key => typeof key !== "string" || !swissKey.test(key))) throw new Error("Invalid Swiss refresh keys.");
  return { providerId: "ich_tanke_strom", evseKeys: unique.sort() };
}

export const liveRefreshRequestSchema = {
  oneOf: [
    { type: "object", additionalProperties: false, required: ["providerId"],
      properties: { providerId: { type: "string", enum: liveProviderIds } } },
    { type: "object", additionalProperties: false, required: ["providerId", "evseKeys"],
      properties: { providerId: { const: "ich_tanke_strom" },
        evseKeys: { type: "array", minItems: 1, maxItems: maximumSwissRefreshEVSEs, uniqueItems: true,
          items: { type: "string", pattern: swissKey.source } } } },
    { type: "object", additionalProperties: false, required: ["providerId", "projectionId", "anchorLocationId"],
      properties: { providerId: { const: "viafrei" }, projectionId: { type: "string", format: "uuid" },
        anchorLocationId: { type: "string", format: "uuid" }, includePowerGroups: { type: "boolean", const: true } } },
  ],
};
