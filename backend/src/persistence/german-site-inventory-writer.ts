import type { PoolClient } from "pg";
import type { GermanSiteInventory } from "../domain/live-provider.js";

/** Reconcile the complete location catalogue in the same transaction as the live snapshot. */
export async function replaceGermanSiteInventories(client: PoolClient, providerId: string,
  sites: readonly GermanSiteInventory[]): Promise<void> {
  if (sites.some(site => site.providerId !== providerId)) throw new Error("Foreign operator inventory in feed.");
  const ids = sites.map(site => site.locationId);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate operator location in feed.");
  await client.query(`DELETE FROM nextstop.german_site_inventories s WHERE provider_id = $1 AND NOT EXISTS
    (SELECT FROM unnest($2::text[]) AS reported(id) WHERE reported.id = s.location_id)`, [providerId, ids]);
  // Bound the size of each parameter while preserving all-or-nothing publication.
  for (let offset = 0; offset < sites.length; offset += 250) {
    await client.query(`INSERT INTO nextstop.german_site_inventories AS current
      (provider_id, location_id, native_site_id, operator_name, postal_code, city, address,
       latitude, longitude, points, observed_at, fetched_at, source_url, content_hash)
      SELECT $1, "locationId", "nativeSiteId", "operatorName", "postalCode", city, address,
        latitude, longitude, points, "observedAt", "fetchedAt", "sourceUrl", "contentHash"
      FROM jsonb_to_recordset($2::jsonb) AS site("locationId" text, "nativeSiteId" text, "operatorName" text,
        "postalCode" text, city text, address text, latitude double precision, longitude double precision,
        points jsonb, "observedAt" timestamptz, "fetchedAt" timestamptz, "sourceUrl" text, "contentHash" text)
      ON CONFLICT (provider_id, location_id) DO UPDATE SET
        (native_site_id,operator_name,postal_code,city,address,latitude,longitude,points,observed_at,fetched_at,source_url,content_hash) =
        (excluded.native_site_id,excluded.operator_name,excluded.postal_code,excluded.city,excluded.address,
         excluded.latitude,excluded.longitude,excluded.points,excluded.observed_at,excluded.fetched_at,excluded.source_url,excluded.content_hash)
      WHERE (current.content_hash, current.observed_at) IS DISTINCT FROM (excluded.content_hash, excluded.observed_at)`,
    [providerId, JSON.stringify(sites.slice(offset, offset + 250))]);
  }
}
