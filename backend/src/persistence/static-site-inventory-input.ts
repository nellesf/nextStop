import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { GermanSiteInventory } from "../domain/live-provider.js";
import { confirmedSiteReviewParameter } from "../providers/mobilithek/confirmed-site-reviews.js";
import { maximumStaticImportAgeMs } from "../providers/mobilithek/site-inventories.js";

type SiteRow = Omit<GermanSiteInventory, "observedAt" | "fetchedAt"> & { observedAt: Date; fetchedAt: Date };

/** One database statement pins membership and the complete catalogue's publication together. */
export async function readStaticSiteInventories(pool: Pool, asOf: Date): Promise<readonly GermanSiteInventory[]> {
  const { rows } = await pool.query<SiteRow>(`
    SELECT site.provider_id AS "providerId", site.location_id AS "locationId", site.native_site_id AS "nativeSiteId",
           site.operator_name AS "operatorName", site.postal_code AS "postalCode", site.city, site.address,
           site.latitude, site.longitude, site.points, site.observed_at AS "observedAt", site.fetched_at AS "fetchedAt",
           site.source_url AS "sourceUrl", site.content_hash AS "contentHash"
    FROM nextstop.german_site_inventories site
    JOIN nextstop.availability_snapshots snapshot ON snapshot.provider_id = site.provider_id AND snapshot.status = 'active'
    WHERE site.observed_at BETWEEN $1 AND site.fetched_at
      AND snapshot.german_site_catalog_at BETWEEN site.fetched_at AND $2
    ORDER BY site.provider_id COLLATE "C", site.location_id COLLATE "C"`,
  [new Date(asOf.getTime() - maximumStaticImportAgeMs), asOf]);
  return rows.map(row => ({ ...row, observedAt: row.observedAt.toISOString(), fetchedAt: row.fetchedAt.toISOString() }));
}

/** Rows are ordered by source and site. Rechecking identical evidence must not rebuild the register. */
export function staticSiteInventoryFingerprint(sites: readonly GermanSiteInventory[], asOf: Date,
  registerObservedAt?: string): string {
  const hash = createHash("sha256");
  if (sites.length > 0) hash.update(confirmedSiteReviewParameter(asOf, registerObservedAt));
  const registerTime = registerObservedAt === undefined ? -Infinity : Date.parse(registerObservedAt);
  for (const site of sites) {
    // A repeat observation is material if it first confirms this edition of the register.
    hash.update(JSON.stringify([site.providerId, site.locationId, site.contentHash, Date.parse(site.observedAt) >= registerTime]));
  }
  return hash.digest("hex");
}
