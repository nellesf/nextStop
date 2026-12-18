import type { Pool, PoolClient } from "pg";
import { GermanSiteCatalogue, maximumStaticImportAgeMs } from "../providers/mobilithek/site-inventories.js";
import { list, record, sourceInstant } from "../providers/mobilithek/observations.js";
import type { GermanGeographicClaim, GermanLiveProviderId, GermanSiteInventory } from "../domain/live-provider.js";

/** Publish a complete static source and its neighbourhood receipt together.
 * The monthly job owns the maintenance lock. No live snapshot is required or modified. */
export async function publishGermanSiteCatalogue(pool: Pool, providerId: GermanLiveProviderId,
  catalogue: ReturnType<GermanSiteCatalogue["reconciliation"]>, fetchedAt: Date): Promise<void> {
  const { siteInventories, geographicClaims } = catalogue;
  const revision = siteInventories[0]?.observedAt;
  if (!revision || siteInventories.some(site => site.observedAt !== revision ||
    Date.parse(site.fetchedAt) < Date.parse(revision) || Date.parse(site.fetchedAt) > +fetchedAt)) {
    throw new Error("Missing or inconsistent static inventory revision.");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const newer = await client.query(`SELECT FROM nextstop.german_site_inventories
      WHERE provider_id=$1 AND (observed_at > $2 OR fetched_at > $3)
      UNION ALL SELECT FROM nextstop.german_geographic_catalogues WHERE provider_id=$1 AND fetched_at > $3
      LIMIT 1`, [providerId, revision, fetchedAt]);
    if (newer.rowCount) throw new Error("Out-of-order static inventory publication.");
    await replaceGermanSiteInventories(client, providerId, siteInventories, geographicClaims, fetchedAt);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/** Reconcile the complete location catalogue inside the caller's publication transaction. */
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
    await client.query(`INSERT INTO nextstop.german_site_claims AS existing (provider_id,location_id,operator_names,coordinate,issuer_evidence)
      SELECT $1,"locationId","operatorNames",ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography,
        CASE WHEN "issuerEvidence" IS NOT NULL OR "exactIdentity" IS NOT NULL THEN
          coalesce("issuerEvidence",'{}'::jsonb) || coalesce("exactIdentity",'{}'::jsonb)
            || jsonb_build_object('catalogueUnixSeconds',extract(epoch FROM $3::timestamptz)) END
      FROM jsonb_to_recordset($2::jsonb) AS claim("locationId" text,"operatorNames" text[],latitude double precision,
        longitude double precision,"issuerEvidence" jsonb,"exactIdentity" jsonb)
      ON CONFLICT (provider_id,location_id) DO UPDATE SET operator_names=excluded.operator_names,coordinate=excluded.coordinate,issuer_evidence=excluded.issuer_evidence
      WHERE (existing.operator_names,existing.coordinate,existing.issuer_evidence) IS DISTINCT FROM (excluded.operator_names,excluded.coordinate,excluded.issuer_evidence)`,
    [providerId,JSON.stringify(claims.slice(offset,offset+250)),fetchedAt]);
  }
}

interface UnlocatedIssuerCheck {
  readonly locationId: string;
  readonly record: unknown;
  readonly expectedCatalogueFetchedAt: Date;
  readonly fetchedAt: Date;
}

/** Enrich one existing claim under the original catalogue version, using a fresh read of that same public location. */
export async function reconcileUnlocatedIssuer(client: Pick<PoolClient, "query">, check: UnlocatedIssuerCheck): Promise<boolean> {
  const { locationId, expectedCatalogueFetchedAt, fetchedAt } = check;
  const age = +fetchedAt - +expectedCatalogueFetchedAt;
  if (!Number.isFinite(age) || age < 0 || age > maximumStaticImportAgeMs) return false;
  const cutoff = expectedCatalogueFetchedAt.toISOString();
  let claim: GermanGeographicClaim | undefined;
  try {
    const site = record(check.record);
    if (site.id !== locationId) return false;
    const baseline = new GermanSiteCatalogue("ionity_ecomovement", cutoff);
    baseline.add(site, fetchedAt.toISOString());
    const result = baseline.reconciliation();
    claim = result.geographicClaims[0];
    if (result.geographicClaims.length !== 1 || !claim?.issuerEvidence || result.siteInventories.length !== 0) return false;
    // A changed site or outlet can belong to a newer version than the stored national catalogue.
    sourceInstant(site.last_updated, cutoff);
    for (const pool of list(site.charging_pool)) {
      const station = record(pool);
      sourceInstant(station.last_updated, cutoff);
      for (const entry of list(station.evses)) {
        const outlet = record(entry);
        sourceInstant(outlet.last_updated, cutoff);
        for (const connector of list(outlet.connectors)) sourceInstant(record(connector).last_updated, cutoff);
      }
    }
  } catch {
    return false;
  }
  // Fence changes to the active snapshot and receipt before updating the single claim.
  // Rechecking is idempotent and can never replace contradictory evidence or advance a receipt.
  const result = await client.query(`WITH active AS MATERIALIZED (
    SELECT provider_id,german_site_catalog_at FROM nextstop.availability_snapshots
    WHERE provider_id='ionity_ecomovement' AND status='active' AND german_site_catalog_at=$1 FOR SHARE
  ), original AS MATERIALIZED (
    SELECT cat.fetched_at FROM active JOIN nextstop.german_geographic_catalogues cat
      ON cat.provider_id=active.provider_id AND cat.fetched_at=active.german_site_catalog_at FOR SHARE OF cat
  ), evidence AS (SELECT $4::jsonb || jsonb_build_object('catalogueUnixSeconds',extract(epoch FROM fetched_at)) AS value FROM original)
  UPDATE nextstop.german_site_claims claim SET issuer_evidence=evidence.value FROM evidence
    WHERE claim.provider_id='ionity_ecomovement' AND claim.location_id=$2 AND claim.coordinate IS NULL
      AND claim.operator_names=$3::text[] AND (claim.issuer_evidence IS NULL OR claim.issuer_evidence=evidence.value)`,
  [expectedCatalogueFetchedAt, locationId, claim.operatorNames, JSON.stringify(claim.issuerEvidence)]);
  return result.rowCount === 1;
}
