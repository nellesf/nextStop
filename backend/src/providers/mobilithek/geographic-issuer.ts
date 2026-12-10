import type { GermanGeographicClaim } from "../../domain/live-provider.js";
import { digest, relayEVSEKey } from "./observations.js";

// Verified from the German code registry on 10 December 2026:
// https://bdew-codes.de/Codenumbers/EMobilityId/DownloadActiveEVSECodes
export const bdewIssuerDirectoryHash = "dcc6addee46ee21dcbcd0280acb142e0d913c742a44cea5e2975ac71109c146b";
export const reviewedGermanIssuers = [
  { code: "DEEDR", legalName: "E.ON Drive GmbH", publishedName: "E.ON Drive" },
  { code: "DEUFC", legalName: "E.ON Drive Infrastructure GmbH", publishedName: "E.ON Drive Infrastructure" },
] as const;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Resolve only this publisher's unlocated records. Original names and source location ID remain on the claim. */
export function unlocatedIssuerEvidence(
  record: Readonly<Record<string, unknown>>,
  claim: GermanGeographicClaim,
): GermanGeographicClaim["issuerEvidence"] {
  if (
    claim.latitude !== null ||
    claim.longitude !== null ||
    record.source !== "datex2_ecomovement" ||
    !Array.isArray(record.charging_pool)
  )
    return;
  const publisher = object(record.operator)?.name;
  const originalId = record.original_id;
  if (publisher !== object(record.owner)?.name || typeof originalId !== "string") return;
  const issuer = reviewedGermanIssuers.find(
    (i) => i.publishedName === publisher && originalId.startsWith(i.publishedName + "-"),
  );
  if (!issuer || !record.charging_pool.length || record.charging_pool.length > 256) return;
  const outlets = new Set<string>();
  for (const pool of record.charging_pool) {
    const evses = object(pool)?.evses;
    if (!Array.isArray(evses) || !evses.length || evses.length > 256) return;
    for (const entry of evses) {
      const evse = relayEVSEKey("ionity_ecomovement", object(entry)?.evse_id);
      if (!evse || !evse.startsWith(issuer.code + "E") || outlets.has(evse) || outlets.size >= 256) return;
      outlets.add(evse);
    }
  }
  return {
    code: issuer.code,
    legalName: issuer.legalName,
    evseKeys: [...outlets].sort(),
    directoryHash: bdewIssuerDirectoryHash,
    sourceHash: digest(record),
  };
}
