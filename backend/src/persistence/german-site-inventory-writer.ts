import type { PoolClient } from "pg";
import type { GermanGeographicClaim, GermanSiteInventory } from "../domain/live-provider.js";

/** Reconcile the complete location catalogue in the same transaction as the live snapshot. */
export async function replaceGermanSiteInventories(client: PoolClient, providerId: string,
  sites: readonly GermanSiteInventory[], claims: readonly GermanGeographicClaim[] | undefined, fetchedAt: Date): Promise<void> {
  if (sites.some(site => site.providerId !== providerId)) throw new Error("Foreign operator inventory in feed.");
  const ids = sites.map(site => site.locationId);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate operator location in feed.");
  await client.query(`DELETE FROM nextstop.german_site_inventories s WHERE provider_id = $1 AND NOT EXISTS
    (SELECT FROM unnest($2::text[]) AS reported(id) WHERE reported.id = s.location_id)`, [providerId, ids]);
  // Bound the size of each parameter while preserving all-or-nothing publication.
  for (let offset = 0; offset < sites.length; offset += 250) {
    await client.query(`INSERT INTO nextstop.german_site_inventories AS current
      (provider_id, location_id, native_site_id, operator_name, postal_code, city, address,
       latitude, longitude, points, observed_at, fetched_at, source_url, content_hash, geographic_unique)
      SELECT $1, "locationId", "nativeSiteId", "operatorName", "postalCode", city, address,
        latitude, longitude, points, "observedAt", "fetchedAt", "sourceUrl", "contentHash", "geographicUnique"
      FROM jsonb_to_recordset($2::jsonb) AS site("locationId" text, "nativeSiteId" text, "operatorName" text,
        "postalCode" text, city text, address text, latitude double precision, longitude double precision,
        points jsonb, "observedAt" timestamptz, "fetchedAt" timestamptz, "sourceUrl" text, "contentHash" text, "geographicUnique" boolean)
      ON CONFLICT (provider_id, location_id) DO UPDATE SET
        (native_site_id,operator_name,postal_code,city,address,latitude,longitude,points,observed_at,fetched_at,source_url,content_hash,geographic_unique) =
        (excluded.native_site_id,excluded.operator_name,excluded.postal_code,excluded.city,excluded.address,
         excluded.latitude,excluded.longitude,excluded.points,excluded.observed_at,excluded.fetched_at,excluded.source_url,excluded.content_hash,excluded.geographic_unique)
      WHERE (current.content_hash,current.observed_at,current.geographic_unique) IS DISTINCT FROM (excluded.content_hash,excluded.observed_at,excluded.geographic_unique)`,
    [providerId, JSON.stringify(sites.slice(offset, offset + 250))]);
  }
  if (claims === undefined) {
    // A replacement without complete neighbourhood evidence also withdraws the previous proof.
    await client.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1", [providerId]);
    await client.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1", [providerId]);
    return;
  }
  await client.query(`INSERT INTO nextstop.german_geographic_catalogues (provider_id,fetched_at) VALUES ($1,$2)
    ON CONFLICT (provider_id) DO UPDATE SET fetched_at=excluded.fetched_at`, [providerId,fetchedAt]);
  const claimIds = claims.map(claim => claim.locationId);
  if (new Set(claimIds).size !== claimIds.length) throw new Error("Duplicate geographic location claim.");
  await client.query(`DELETE FROM nextstop.german_site_claims WHERE provider_id=$1
    AND NOT (location_id = ANY($2::text[]))`, [providerId,claimIds]);
  for (let offset=0; offset<claims.length; offset+=250) {
    await client.query(`INSERT INTO nextstop.german_site_claims AS existing (provider_id,location_id,operator_names,coordinate)
      SELECT $1,"locationId","operatorNames",ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography
      FROM jsonb_to_recordset($2::jsonb) AS claim("locationId" text,"operatorNames" text[],latitude double precision,longitude double precision)
      ON CONFLICT (provider_id,location_id) DO UPDATE SET operator_names=excluded.operator_names,coordinate=excluded.coordinate
      WHERE (existing.operator_names,existing.coordinate) IS DISTINCT FROM (excluded.operator_names,excluded.coordinate)`,
    [providerId,JSON.stringify(claims.slice(offset,offset+250))]);
  }
}
