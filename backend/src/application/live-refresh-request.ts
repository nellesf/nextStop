import { liveProviderIds, type LiveProviderId } from "../domain/live-provider.js";

/** Both IDs refer to the public static register. Clients cannot supply a URL or coordinates. */
export interface ViaFreiRefresh {
  readonly providerId: "viafrei";
  readonly projectionId: string;
  readonly anchorLocationId: string;
  /** Read public equipment groups at this site. No driver-selected power travels with the task. */
  readonly includePowerGroups?: true;
}

export type LiveRefreshRequest = { readonly providerId: LiveProviderId } | ViaFreiRefresh;
export type LiveRefreshTarget = LiveProviderId | ViaFreiRefresh;
export type SiteRefreshHandler = (site: ViaFreiRefresh) => Promise<void>;

export function refreshRequest(target: LiveRefreshTarget): LiveRefreshRequest {
  return typeof target === "string" ? { providerId: target } : target;
}

export const liveRefreshRequestSchema = {
  oneOf: [
    { type: "object", additionalProperties: false, required: ["providerId"],
      properties: { providerId: { type: "string", enum: liveProviderIds } } },
    { type: "object", additionalProperties: false, required: ["providerId", "projectionId", "anchorLocationId"],
      properties: { providerId: { const: "viafrei" }, projectionId: { type: "string", format: "uuid" },
        anchorLocationId: { type: "string", format: "uuid" }, includePowerGroups: { type: "boolean", const: true } } },
  ],
};
