import { siteStatusLimits } from "../application/site-status-task.js";
import { maximumSwissRefreshEVSEs } from "../application/live-refresh-request.js";

// SQL fragments are internal constants, never supplied by a caller. Keep the
// existing identity, conflict and power rules for both snapshot and site reads.
// A monthly catalogue receipt certifies even unchanged rows whose own timestamps
// predate the latest successful import. Check live equipment separately on read.
export const siteCataloguesSQL = (at: string) => `site_catalogues AS MATERIALIZED (
  SELECT provider_id, provider_id AS id, 'active'::text AS status, fetched_at AS german_site_catalog_at, fetched_at AS observed_at
  FROM nextstop.german_geographic_catalogues
  WHERE fetched_at BETWEEN ${at}::timestamptz - interval '${siteStatusLimits.catalogueDays} days' AND ${at}::timestamptz
)`;

export function withSiteCatalogues(fragment: string, at = "$7"): string {
  return fragment.replaceAll("nextstop.availability_snapshots", "site_catalogues")
    .replaceAll("nextstop.availability_observations", "site_readings")
    // The full catalogue must have been at most 48 h old when admitted.
    // Keep that source clock separate from the monthly publication receipt.
    .replaceAll(`${at}::timestamptz-interval '48 hours'`, `${at}::timestamptz-interval '${siteStatusLimits.catalogueDays} days 48 hours'`)
    .replaceAll(`${at}::timestamptz - interval '48 hours'`, `${at}::timestamptz-interval '${siteStatusLimits.catalogueDays} days 48 hours'`);
}

// Resolve only selected public outlets. The GIN lookup also finds a secondary
// Circle K cable. Special aliases are only proposals here: the final aggregation
// still requires the live native ID, unique ownership and all static proofs.
export const sitePlanSQL = `site_keys AS MATERIALIZED (
  SELECT m.*, p.location_id AS register_location_id, p.native_identity
  FROM memberships m JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  LEFT JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  WHERE m.provider_evse_key IS NOT NULL
), swiss_keys AS (
  SELECT id,operator_name,register_location_id,
    (row_number() OVER (PARTITION BY id,operator_name ORDER BY register_location_id) - 1) / ${maximumSwissRefreshEVSEs} AS chunk
  FROM site_keys WHERE 'ich_tanke_strom'=ANY(live_provider_ids)
), site_requests AS MATERIALIZED (
  SELECT id,operator_name,jsonb_build_object('providerId','ich_tanke_strom',
    'projectionId',$1::uuid,'locationIds',array_agg(DISTINCT register_location_id ORDER BY register_location_id)) AS target
  FROM swiss_keys GROUP BY id,operator_name,chunk
  UNION
  SELECT DISTINCT k.id,k.operator_name,jsonb_build_object('providerId',d.provider,'locationId',d.relay_location)
  FROM site_keys k JOIN site_definitions d ON d.id=k.site_id
  UNION
  -- Incomplete equipment can supply a direct, unique EVSE lookup, never
  -- anonymous inventory evidence. Bind it to this same static publication.
  SELECT k.id,k.operator_name,jsonb_build_object('providerId',claim.provider_id,'locationId',claim.location_id)
  FROM site_keys k CROSS JOIN LATERAL (
    SELECT c.provider_id,c.location_id,c.issuer_evidence FROM nextstop.german_site_claims c
    WHERE c.issuer_evidence @> jsonb_build_object('exactEVSEKeys',jsonb_build_array(k.provider_evse_key))
    OFFSET 0
  ) claim JOIN site_catalogues cat ON cat.provider_id=claim.provider_id
  WHERE k.site_id IS NULL AND NOT k.catalog_match AND claim.provider_id=ANY(k.live_provider_ids)
    AND claim.issuer_evidence->'catalogueUnixSeconds'=to_jsonb(extract(epoch FROM cat.german_site_catalog_at))
  UNION
  SELECT k.id,k.operator_name,jsonb_strip_nulls(jsonb_build_object('providerId',s.provider_id,
    'locationId',s.location_id,'inventoryHash',max(s.content_hash) FILTER (WHERE k.catalog_match)))
  FROM site_keys k CROSS JOIN LATERAL (
    SELECT i.provider_id,i.location_id,i.content_hash FROM nextstop.german_site_inventories i
    WHERE (i.points @> jsonb_build_array(jsonb_build_object('evseKey',k.provider_evse_key))
      OR (left(k.provider_evse_key,6)='DECKEE' AND i.points @> jsonb_build_array(jsonb_build_object(
        'circleKCabinet',jsonb_build_object('alternate',jsonb_build_object('evseKey',k.provider_evse_key))))))
    OFFSET 0
  ) s
  WHERE k.site_id IS NULL AND (s.provider_id=ANY(k.live_provider_ids)
    OR (s.provider_id='ionity_ecomovement' AND k.native_identity ~ '^(DEALLEGO[0-9]{6}_[1-9][0-9]?|DE[*]CPI[*]E?[0-9]{7}[-*][12])$'))
  GROUP BY k.id,k.operator_name,s.provider_id,s.location_id
)`;

export const scopedReadingsSQL = `${siteCataloguesSQL("$7")}, replies AS MATERIALIZED (
  SELECT task.*, receipt.payload FROM jsonb_to_recordset($11::jsonb) AS task(
    "providerId" text, "receiptKey" text, "anchorLocationId" uuid, "locationId" text, "inventoryHash" text)
  JOIN nextstop.site_status_receipts receipt ON receipt.receipt_key=task."receiptKey"
  WHERE receipt.expires_at > $7 AND NOT receipt.payload ? 'pending'
    AND (task."inventoryHash" IS NULL OR EXISTS (SELECT FROM nextstop.german_site_inventories i
      WHERE i.provider_id=task."providerId" AND i.location_id=task."locationId" AND i.content_hash=task."inventoryHash"))
), site_readings AS MATERIALIZED (
  SELECT t."providerId" AS snapshot_id,t."providerId" AS provider_id, o."providerEVSEKey" AS provider_evse_key,
    min(o."nativeIdentity") AS native_identity,
    CASE WHEN count(*)=1 THEN min(o.state) ELSE 'unknown' END AS availability_state,
    min(o."observedAt") AS observed_at,(array_agg(o."sourceReference"))[1] AS source_reference
  FROM replies t CROSS JOIN LATERAL jsonb_to_recordset(t.payload->'points') AS o(
    "providerEVSEKey" text,"nativeIdentity" text,state text,"observedAt" timestamptz,"sourceReference" jsonb)
  WHERE o."sourceReference"->>'providerId'=t."providerId"
    AND (t."providerId"='ich_tanke_strom' OR EXISTS (
      SELECT FROM nextstop.german_site_inventories i
      WHERE i.provider_id=t."providerId" AND i.location_id=t."locationId"
        AND (i.points @> jsonb_build_array(jsonb_build_object('evseKey',o."providerEVSEKey")) OR
          i.points @> jsonb_build_array(jsonb_build_object('circleKCabinet',
            jsonb_build_object('alternate',jsonb_build_object('evseKey',o."providerEVSEKey"))))))
    OR EXISTS (SELECT FROM nextstop.german_site_claims c JOIN site_catalogues cat USING(provider_id)
      WHERE c.provider_id=t."providerId" AND c.location_id=t."locationId"
        AND c.issuer_evidence->'catalogueUnixSeconds'=to_jsonb(extract(epoch FROM cat.german_site_catalog_at))
        AND c.issuer_evidence->'exactEVSEKeys' ? o."providerEVSEKey")
    OR EXISTS (SELECT FROM jsonb_to_recordset($8::jsonb) d(provider text,relay_location text,source_keys text[],id text)
      WHERE d.provider=t."providerId" AND d.relay_location=t."locationId" AND d.id=o."sourceReference"->>'verifiedSiteInventory'
        AND o."providerEVSEKey"=ANY(d.source_keys)))
  GROUP BY t."providerId",o."providerEVSEKey"
), site_sources AS MATERIALIZED (
  SELECT DISTINCT provider_id,provider_id AS id,'active'::text AS status,$7::timestamptz AS fetched_at,
    $7::timestamptz AS observed_at FROM site_readings
), viafrei_readings AS MATERIALIZED (
  SELECT $1::uuid AS projection_id,t."anchorLocationId" AS anchor_id,t.payload->'observation' AS observation,
    NULL::uuid AS lease_token,NULL::timestamptz AS conflict_at, false AS last_attempt_failed, NULL::timestamptz AS next_attempt_at
  FROM replies t WHERE t."providerId"='viafrei' AND jsonb_typeof(t.payload->'observation')='object'
)`;
