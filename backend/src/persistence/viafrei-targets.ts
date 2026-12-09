import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
export const viaFreiOperatorSQL = (name: string) => `CASE lower(trim(${name}))
  WHEN 'jet tankstellen deutschland gmbh' THEN 'jet'
  WHEN 'e.on drive infrastructure gmbh' THEN 'edri' END`;

// The anchor is an immutable register installation, never a driver's coordinate.
// A nearby installation of the same operator with a different address makes the
// boundary ambiguous. Do not lose lower-power points by filtering them here.
const workerInventoryColumn = `, jsonb_agg(jsonb_build_object(
    'installationId', l.source_reference->>'sourceRecordId', 'latitude', ST_Y(l.coordinate::geometry),
    'longitude', ST_X(l.coordinate::geometry), 'powerKW', p.maximum_power_kw, 'connectors', p.connectors
  )) AS register_points`;
const registerSite = (extraColumns = "") => `SELECT count(*)::int AS total, min(p.maximum_power_kw) AS min_power,
    array_agg(DISTINCT l.location_id ORDER BY l.location_id) AS location_ids${extraColumns}
  FROM nextstop.normalized_charging_locations l
  LEFT JOIN nextstop.normalized_charging_points p ON p.projection_id=l.projection_id AND p.location_id=l.location_id
  WHERE l.projection_id=a.projection_id AND l.active AND l.operator_name=a.operator_name
    AND ST_DWithin(l.coordinate,a.coordinate,100)
  HAVING count(*) BETWEEN 1 AND 256 AND bool_and((
    l.source_reference->>'providerId'='${register}' AND p.provider_id='${register}' AND l.address=a.address
    AND p.source_reference->>'sourceRecordId'=l.source_reference->>'sourceRecordId'
    AND ((p.identity_decision='unresolved' AND p.native_identity IS NULL AND p.provider_evse_key IS NULL
        AND p.canonical_evse_identity IS NULL) OR
      (p.identity_decision='exact' AND p.canonical_evse_identity=p.provider_evse_key
        AND p.provider_evse_key=upper(replace(p.native_identity,'*',''))
        AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points duplicate WHERE duplicate.projection_id=l.projection_id
          AND duplicate.canonical_evse_identity=p.canonical_evse_identity AND duplicate.charging_point_id<>p.charging_point_id)))
  ) IS TRUE)`;
const anchorValid = `a.active AND a.source_reference->>'providerId'='${register}'
  AND a.address->>'postalCode' ~ '^[0-9]{5}$' AND length(trim(a.address->>'city')) > 0
  AND length(trim(a.address->>'street')) > 0 AND length(trim(a.address->>'houseNumber')) > 0
  AND a.address->>'houseNumber' <> '0'`;

// Fits the existing candidate query. The entire signed operator selection must
// match this single site before a count can replace genuinely unreported EVSEs.
export const viaFreiTargetsSQL = `viafrei_operators AS MATERIALIZED (
  SELECT id, operator_name, count(*)::int AS total FROM selected_evses
  WHERE $9 AND ${viaFreiOperatorSQL("operator_name")} IS NOT NULL
  GROUP BY id, operator_name HAVING bool_and(state='unknown' AND NOT has_observation)
), viafrei_anchors AS (
  SELECT scope.id, scope.operator_name, scope.total,
    array_agg(DISTINCT l.location_id ORDER BY l.location_id) AS member_ids
  FROM viafrei_operators scope JOIN locations loc ON loc.id=scope.id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=loc.location_id
    AND l.operator_name=scope.operator_name AND l.active
  GROUP BY scope.id,scope.operator_name,scope.total
), viafrei_targets AS MATERIALIZED (
  SELECT scope.id,scope.operator_name,a.location_id AS anchor_id,
    coalesce((report.value->>'knownAvailable')::int,0) AS known_available,
    coalesce((report.value->>'knownUnavailable')::int,0) AS known_unavailable,
    (report.value->>'observedAt')::timestamptz AS observed_at,
    (report.value IS NOT NULL AND ((report.value->>'stale')::boolean OR cache.last_attempt_failed)) AS reported_stale,
    (cache.lease_token IS NOT NULL AND cache.next_attempt_at > $7) AS refresh_pending,
    (cache.next_attempt_at IS NULL OR cache.next_attempt_at <= $7) AS needs_refresh
  FROM viafrei_anchors scope JOIN nextstop.normalized_charging_locations a
    ON a.projection_id=$1 AND a.location_id=scope.member_ids[1]
  CROSS JOIN LATERAL (${registerSite()}) inv
  LEFT JOIN nextstop.viafrei_site_cache cache ON cache.projection_id=a.projection_id AND cache.anchor_id=a.location_id
  CROSS JOIN LATERAL (SELECT CASE WHEN (cache.observation->>'total')::integer=inv.total
    AND cache.observation->>'operator'=${viaFreiOperatorSQL("a.operator_name")}
    AND cache.conflict_at IS NULL AND (cache.observation->>'minimumReportedPowerKW')::numeric >= $3
    AND (cache.observation->>'fetchedAt')::timestamptz <= $7
    THEN cache.observation END AS value) report
  WHERE ${anchorValid} AND inv.total=scope.total AND inv.min_power >= $3 AND inv.location_ids=scope.member_ids
)`;

export const viaFreiWorkerSiteSQL = `SELECT ${viaFreiOperatorSQL("a.operator_name")} AS operator,
    ST_Y(a.coordinate::geometry) AS latitude, ST_X(a.coordinate::geometry) AS longitude,
    a.address->>'postalCode' AS "postalCode",a.address->>'city' AS city,
    concat_ws(' ',a.address->>'street',a.address->>'houseNumber') AS address,inv.total,inv.register_points AS "registerPoints"
  FROM nextstop.normalized_charging_locations a JOIN nextstop.projection_versions v ON v.id=a.projection_id
  CROSS JOIN LATERAL (${registerSite(workerInventoryColumn)}) inv
  WHERE a.projection_id=$1 AND a.location_id=$2 AND v.status IN ('active','retired') AND v.search_pruned_at IS NULL
    AND ${anchorValid} AND ${viaFreiOperatorSQL("a.operator_name")} IS NOT NULL AND a.location_id=inv.location_ids[1]`;
