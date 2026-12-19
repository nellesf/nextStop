import { eroundPowerEvidence } from "../providers/viafrei/eround-power-evidence.js";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { MotorwayClaim, MotorwayOperatorInventory } from "../domain/motorway-operator-neighbours.js";
import { confirmedSiteReviewParameter } from "../providers/mobilithek/confirmed-site-reviews.js";
import { maximumStaticImportAgeMs } from "../providers/mobilithek/site-inventories.js";
import { meteredPairSites, type ERoundStaticReceipt } from "../providers/viafrei/eround-metered-pairs.js";

type SiteRow = Omit<MotorwayOperatorInventory, "observedAt" | "fetchedAt" | "geographicUnique"> &
  { observedAt: Date; fetchedAt: Date; geographicUnique: boolean | null };

/** One database statement pins membership and the complete catalogue's publication together. */
export async function readStaticSiteInventories(pool: Pool | PoolClient, asOf: Date): Promise<readonly MotorwayOperatorInventory[]> {
  const { rows } = await pool.query<SiteRow>(`
    SELECT site.provider_id AS "providerId", site.location_id AS "locationId", site.native_site_id AS "nativeSiteId",
           site.operator_name AS "operatorName", site.postal_code AS "postalCode", site.city, site.address,
           site.latitude, site.longitude, site.points, site.geographic_unique AS "geographicUnique",
           (receipt.fetched_at IS NOT NULL) AS "hasNeighbourhoodReceipt", site.observed_at AS "observedAt", site.fetched_at AS "fetchedAt",
           site.source_url AS "sourceUrl", site.content_hash AS "contentHash"
    FROM nextstop.german_site_inventories site
    LEFT JOIN nextstop.german_geographic_catalogues receipt ON receipt.provider_id=site.provider_id
    -- Older imports that lack a geographic receipt retain only ordinary equipment evidence.
    LEFT JOIN nextstop.availability_snapshots snapshot ON receipt.provider_id IS NULL
      AND snapshot.provider_id = site.provider_id AND snapshot.status = 'active'
    WHERE site.observed_at <= site.fetched_at
      AND (site.observed_at >= $1 OR (receipt.fetched_at IS NOT NULL
        AND site.observed_at >= site.fetched_at - interval '48 hours'))
      AND COALESCE(receipt.fetched_at, snapshot.german_site_catalog_at) BETWEEN site.fetched_at AND $2
    ORDER BY site.provider_id COLLATE "C", site.location_id COLLATE "C"`,
  [new Date(asOf.getTime() - maximumStaticImportAgeMs), asOf]);
  return rows.map(({ hasNeighbourhoodReceipt, observedAt, fetchedAt, geographicUnique, ...site }) => ({
    ...site,
    ...(geographicUnique !== null && { geographicUnique }),
    ...(hasNeighbourhoodReceipt && { hasNeighbourhoodReceipt: true }),
    observedAt: observedAt.toISOString(),
    fetchedAt: fetchedAt.toISOString(),
  }));
}

/** Freeze accepted and rejected locations together, including unlocated claims which can veto a side. */
export async function readStaticMotorwayInput(pool: Pool, asOf: Date) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const sites = await readStaticSiteInventories(client, asOf);
    const { rows: claims } = await client.query<MotorwayClaim>(`
      SELECT provider_id AS "providerId", location_id AS "locationId", operator_names AS "operatorNames",
             ST_Y(coordinate::geometry) AS latitude, ST_X(coordinate::geometry) AS longitude
      FROM nextstop.german_site_claims ORDER BY provider_id COLLATE "C", location_id COLLATE "C"`);
    const { rows: receipts } = await client.query<ERoundStaticReceipt>(`
      SELECT known_version AS "knownVersion", verified_version AS "verifiedVersion",
             published_at AS "publishedAt", checked_at AS "checkedAt", seed_hash AS "seedHash", body_hash AS "bodyHash", neighbours FROM nextstop.eround_catalogue WHERE singleton`);
    const { rows: blocked } = await client.query<{ key: string }>(`
      SELECT DISTINCT jsonb_array_elements_text(keys) AS key
      FROM nextstop.german_site_claims CROSS JOIN LATERAL
        (VALUES (issuer_evidence->'exactEVSEKeys'),(issuer_evidence->'evseKeys')) claim(keys)
      WHERE jsonb_typeof(keys)='array' ORDER BY key`);
    await client.query("COMMIT");
    return { sites, claims, blockedKeys: blocked.map(row => row.key), eround: eroundPowerEvidence(receipts[0],asOf),
      meteredSites: meteredPairSites(asOf, receipts[0]) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Rows are ordered by source and site. Rechecking identical evidence must not rebuild the register. */
export function staticSiteInventoryFingerprint(sites: readonly MotorwayOperatorInventory[], asOf: Date,
  registerObservedAt?: string, claims: readonly MotorwayClaim[] = []): string {
  const hash = createHash("sha256");
  if (sites.length > 0) hash.update(confirmedSiteReviewParameter(asOf, registerObservedAt));
  const registerTime = registerObservedAt === undefined ? -Infinity : Date.parse(registerObservedAt);
  for (const site of sites) {
    // A repeat observation is material if it first confirms this edition of the register.
    // A direct CPO can also authorize a new correction when a current publication
    // replaces retained evidence without a change in the equipment itself.
    const direct = site.providerId === "enbw" || site.providerId === "ewe_go" || site.providerId === "tesla_de";
    const observed = Date.parse(site.observedAt);
    hash.update(JSON.stringify([site.providerId, site.locationId, site.contentHash, site.hasNeighbourhoodReceipt === true,
      site.geographicUnique === true, observed >= registerTime, direct && observed >= asOf.getTime() - maximumStaticImportAgeMs]));
  }
  for (const claim of claims) hash.update(JSON.stringify([claim.providerId, claim.locationId, claim.operatorNames, claim.latitude, claim.longitude]));
  return hash.digest("hex");
}
