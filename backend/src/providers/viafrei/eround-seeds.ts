import { createHash } from "node:crypto";
import directory from "./eround-directory.generated.json" with { type: "json" };
import autostrom from "./eround-autostrom.generated.json" with { type: "json" };

// Keep the original static installation proofs stable across a supplemental
// operator import. Only the shared, on-demand catalogue indexes both inputs.
export const eroundCatalogueSeedHash = createHash("sha256")
  .update(directory.sourceSHA256).update(autostrom.sourceSHA256).digest("hex");
export const autostromOperator = "Autostrom plus GmbH";
export const autostromBackend = "Westfalen Weser Ladeservice GmbH";
export const autostromInventoryHash = autostrom.sourceSHA256;
export const autostromSites = [...autostrom.sites, ...autostrom.identifiedSites];
export const autostromOutlets = new Map(autostromSites.flatMap(site => site.stations.flatMap(station =>
  station.points.map(point => [point.evse, site] as const))));
const baseIds = new Set([...directory.sites, ...directory.identifiedSites].map(site => site.id));
if (autostrom.source !== directory.source || autostrom.license !== directory.license ||
    JSON.stringify(autostrom.tableIds) !== JSON.stringify(directory.tableIds) ||
    autostromSites.some(site => baseIds.has(site.id) || site.operator !== autostromBackend ||
      site.stations.some(station => station.points.some(point => !/^DEAUPE[A-Z0-9]+$/u.test(point.evse) ||
        autostromOutlets.get(point.evse) !== site)))) {
  throw new Error("Conflicting eRound autostrom plus inventory.");
}
