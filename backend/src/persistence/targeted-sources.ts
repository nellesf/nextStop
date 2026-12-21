import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { viaFreiOperatorSQL } from "./viafrei-targets.js";
import { maximumSwissRefreshEVSEs } from "../application/live-refresh-request.js";

// SQL fragments are internal constants, never supplied by a caller. Keep the
// existing identity, conflict and power rules for both snapshot and site reads.
// Retain the publication that originally certified the neighbourhood. A
// structural receipt cannot provide a reading or advance an observation clock.
export const siteCataloguesSQL = (at: string) => `site_catalogues AS MATERIALIZED (
  SELECT provider_id, provider_id AS id, 'active'::text AS status, fetched_at AS german_site_catalog_at, fetched_at AS observed_at
  FROM nextstop.german_geographic_catalogues
  WHERE fetched_at <= ${at}::timestamptz
)`;

export function withSiteCatalogues(fragment: string, at = "$7"): string {
  let sql = fragment.replaceAll("nextstop.availability_snapshots", "site_catalogues")
    .replaceAll("nextstop.availability_observations", "site_readings");
  // Test freshness at admission only for the retained German structural
  // evidence. Direct reads revalidate the inventory hash against the live site.
  for (const gap of ["-", " - "]) {
    const since = `${at}::timestamptz${gap}interval '48 hours'`;
    for (const alias of ["s","t"]) {
      sql = sql.replaceAll(`${alias}.observed_at BETWEEN ${since} AND ${alias}.fetched_at`,
        `${alias}.observed_at BETWEEN ${alias}.fetched_at-interval '48 hours' AND ${alias}.fetched_at`);
    }
    // ViaFrei rechecks the same structural evidence at the receipt clock.
    // Keep source staleness and the separate eRound publication window intact.
    for (const clock of [at, "receipt.proof_at"]) {
      for (const alias of ["s","cat","receipt"]) {
        const window = `${clock}::timestamptz${gap}interval '48 hours' AND ${clock}`;
        sql = sql.replaceAll(`${alias}.fetched_at BETWEEN ${window}`,`${alias}.fetched_at <= ${clock}`);
      }
    }
  }
  return sql;
}

// Resolve only selected public outlets. The GIN lookup also finds a secondary
// Circle K cable. Special aliases are only proposals here: the final aggregation
// still requires the live native ID, unique ownership and all static proofs.
export const sitePlanSQL = `site_keys AS MATERIALIZED (
  SELECT m.*, p.location_id AS register_location_id, p.native_identity,
    p.source_reference->'confirmedOperatorInventory' AS confirmed
  FROM memberships m JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  LEFT JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  WHERE m.provider_evse_key IS NOT NULL
), swiss_keys AS (
  SELECT id,operator_name,register_location_id,
    (row_number() OVER (PARTITION BY id,operator_name ORDER BY register_location_id) - 1) / ${maximumSwissRefreshEVSEs} AS chunk
  FROM site_keys WHERE 'ich_tanke_strom'=ANY(live_provider_ids)
), direct_requests AS MATERIALIZED (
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
  WHERE k.site_id IS NULL AND NOT k.catalog_match AND k.confirmed IS NULL AND claim.provider_id=ANY(k.live_provider_ids)
    AND claim.issuer_evidence->'catalogueUnixSeconds'=to_jsonb(extract(epoch FROM cat.german_site_catalog_at))
  UNION
  SELECT k.id,k.operator_name,jsonb_strip_nulls(jsonb_build_object('providerId',s.provider_id,
    'locationId',s.location_id,'inventoryHash',max(s.content_hash) FILTER (WHERE k.catalog_match OR k.confirmed IS NOT NULL)))
  FROM site_keys k CROSS JOIN LATERAL (
    SELECT i.provider_id,i.location_id,i.content_hash FROM nextstop.german_site_inventories i
    WHERE (i.points @> jsonb_build_array(jsonb_build_object('evseKey',k.provider_evse_key))
      OR (left(k.provider_evse_key,6)='DECKEE' AND i.points @> jsonb_build_array(jsonb_build_object(
        'circleKCabinet',jsonb_build_object('alternate',jsonb_build_object('evseKey',k.provider_evse_key))))))
    OFFSET 0
  ) s
  WHERE k.site_id IS NULL AND (k.confirmed IS NULL OR
    (s.provider_id,s.location_id,s.content_hash)=(k.confirmed->>'providerId',k.confirmed->>'sourceRecordId',k.confirmed->>'contentHash'))
    AND (s.provider_id=ANY(k.live_provider_ids)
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
    min(o."observedAt") AS observed_at,
    (array_agg(o."sourceReference"))[1] AS source_reference,
    count(*)=1 AND bool_and(o."sourceReference" @> '{"tesla800V":true}') AS voltage800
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

// Freeze one public anchor per operator. Candidate membership, power and
// exclusions are checked again on every poll. No anonymous point is relabelled.
export const localRequestsSQL = `site_anchors AS MATERIALIZED (
  SELECT m.id,m.operator_name,coalesce(min(edit.anchor::text),min(m.location_id::text))::uuid AS anchor,
    bool_or(edit.id IS NOT NULL) AS adjusted,
    array_agg(m.charging_point_id ORDER BY m.charging_point_id) AS members
  FROM register_memberships m JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  LEFT JOIN power_edits edit ON edit.id=m.charging_point_id AND edit."originalPower"=p.maximum_power_kw
  WHERE (${viaFreiOperatorSQL("m.operator_name")}) IS NULL
    AND NOT EXISTS (SELECT FROM viafrei_targets v WHERE v.id=m.id AND v.operator_name=m.operator_name)
  GROUP BY m.id,m.operator_name HAVING bool_and(p.provider_id='${bundesnetzagenturDescriptor.id}')
), site_requests AS MATERIALIZED (
  SELECT d.id,d.operator_name,d.target ||
    CASE WHEN a.anchor IS NOT NULL AND d.target ? 'inventoryHash'
      AND count(*) OVER (PARTITION BY d.id,d.operator_name)=1
      THEN jsonb_build_object('projectionId',$1::uuid,'anchorLocationId',a.anchor) ELSE '{}'::jsonb END AS target
  FROM direct_requests d LEFT JOIN site_anchors a USING(id,operator_name)
  WHERE a.adjusted IS NOT TRUE
  UNION ALL
  SELECT a.id,a.operator_name,jsonb_build_object('projectionId',$1::uuid,
    'providerId','german_nearby','anchorLocationId',a.anchor)
  FROM site_anchors a WHERE a.adjusted OR NOT EXISTS (SELECT FROM direct_requests d WHERE d.id=a.id AND d.operator_name=a.operator_name)
), local_totals AS (
  SELECT a.id,a.operator_name,
    count(*) FILTER (WHERE capability.voltage800)::int AS voltage800,
    count(*) FILTER (WHERE capability.voltage800 AND o.state<>'unknown')::int AS reported800,
    count(*) FILTER (WHERE o.state='available')::int AS available,
    count(*) FILTER (WHERE o.state IN ('occupied','reserved','out_of_service'))::int AS unavailable,
    min(o."observedAt") FILTER (WHERE o.state<>'unknown') AS observed_at
  FROM site_anchors a JOIN replies t ON t."anchorLocationId"=a.anchor
  CROSS JOIN LATERAL (VALUES (coalesce(t.payload->'localSite',
    CASE WHEN (t.payload#>>'{powerGroup,excludedMaximumPowerKW}')::int < $3 THEN t.payload->'powerGroup' END))) proof(site)
  CROSS JOIN LATERAL jsonb_to_recordset(proof.site->'outlets')
    AS slot(power int,state text,"observedAt" timestamptz,"alternatePowerKW" int,"ccsState" text,
      "sourceReference" jsonb)
  CROSS JOIN LATERAL (VALUES (proof.site->>'providerId'='tesla_de' AND
    slot."sourceReference" @> '{"providerId":"tesla_de","tesla800V":true}')) AS capability(voltage800)
  -- A busy secondary cable blocks its EVSE even when only CCS meets the signed minimum.
  CROSS JOIN LATERAL (VALUES (slot.power,slot."observedAt",CASE WHEN slot."alternatePowerKW" < $3
    THEN slot."ccsState" ELSE slot.state END)) AS o(power,"observedAt",state)
  WHERE o.power >= $3 AND (proof.site->>'fetchedAt')::timestamptz <= $7
    AND (o."observedAt" IS NULL OR (o."observedAt"<=$7 AND ($9 OR o."observedAt">=$5)))
    AND a.members=ARRAY(SELECT p.id FROM jsonb_to_recordset(proof.site->'register')
      AS p(id uuid,power int) WHERE p.power >= $3 ORDER BY p.id)
    AND NOT EXISTS (SELECT FROM selected_evses ev WHERE ev.id=a.id AND ev.operator_name=a.operator_name AND ev.has_observation)
  GROUP BY a.id,a.operator_name,a.members
  HAVING count(*)=cardinality(a.members)
)`;
