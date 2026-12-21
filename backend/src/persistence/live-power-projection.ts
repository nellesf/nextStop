// Demand searches only. Mirror migration 0012 at the requested threshold for
// the affected parks or campuses. Keep the published projection immutable.
// In particular, a downgrade can leave a candidate with no qualifying EVSEs.
const recalculation = `
power_edits AS MATERIALIZED (
  SELECT edit.id, edit.power, point.location_id
  FROM jsonb_to_recordset($18::jsonb) AS edit(id uuid, power integer, "originalPower" integer)
  JOIN nextstop.normalized_charging_points AS point
    ON point.projection_id = $1 AND point.charging_point_id = edit.id
   AND point.maximum_power_kw = edit."originalPower"
  WHERE edit.power > 0 AND edit.power <> point.maximum_power_kw
), affected_parks AS MATERIALIZED (
  SELECT DISTINCT membership.park_id
  FROM power_edits AS edit
  JOIN nextstop.charging_park_location_memberships AS membership
    ON membership.projection_id = $1 AND membership.location_id = edit.location_id
), affected_candidates AS MATERIALIZED (
  SELECT park.park_id AS candidate_id, park.navigation_coordinate, park.member_location_ids
  FROM affected_parks
  JOIN nextstop.charging_park_projection AS park USING (park_id)
  WHERE park.projection_id = $1 AND ($13::text IS NOT NULL OR $17::text[] IS NOT NULL)
  UNION ALL
  SELECT campus.campus_id, campus.navigation_coordinate, campus.member_location_ids
  FROM nextstop.charging_campus_projection AS campus
  WHERE campus.projection_id = $1 AND $13::text IS NULL AND $17::text[] IS NULL
    AND campus.campus_id IN (
      SELECT membership.campus_id
      FROM affected_parks
      JOIN nextstop.charging_campus_park_memberships AS membership USING (park_id)
      WHERE membership.projection_id = $1
    )
), qualifying_points AS MATERIALIZED (
  SELECT candidate.candidate_id, location.location_id, location.coordinate,
         location.operator_name, point.charging_point_id,
         COALESCE(edit.power, point.maximum_power_kw) AS power,
         CASE
           WHEN point.canonical_evse_identity IS NULL
             THEN 'source:' || COALESCE(point.provider_id, 'legacy') || ':' || point.charging_point_id::text
           WHEN EXISTS (
             SELECT FROM nextstop.projection_conflicts AS conflict
             WHERE conflict.projection_id = $1
               AND conflict.canonical_evse_identity = point.canonical_evse_identity
               AND conflict.resolution = 'kept_distinct'
           ) THEN 'point:' || point.charging_point_id::text
           ELSE 'canonical:' || point.canonical_evse_identity
         END AS evse_key
  FROM affected_candidates AS candidate
  CROSS JOIN LATERAL unnest(candidate.member_location_ids) AS member(location_id)
  JOIN nextstop.normalized_charging_locations AS location
    ON location.projection_id = $1 AND location.location_id = member.location_id
  JOIN nextstop.normalized_charging_points AS point
    ON point.projection_id = $1 AND point.location_id = location.location_id
  LEFT JOIN power_edits AS edit ON edit.id = point.charging_point_id
  WHERE COALESCE(edit.power, point.maximum_power_kw) >= $6
), qualifying_evses AS (
  SELECT candidate_id, evse_key, max(power) AS power,
         (array_agg(operator_name ORDER BY charging_point_id, operator_name))[1] AS operator_name
  FROM qualifying_points
  GROUP BY candidate_id, evse_key
), qualifying_operators AS (
  SELECT candidate_id, operator_name, count(*)::integer AS total, max(power) AS power
  FROM qualifying_evses
  GROUP BY candidate_id, operator_name
), qualifying_geometry AS (
  SELECT loc.candidate_id,
         ST_Centroid(ST_Collect(loc.coordinate::geometry))::geography AS centroid,
         (array_agg(loc.coordinate ORDER BY ST_Distance(loc.coordinate, candidate.navigation_coordinate),
                                          loc.location_id))[1] AS navigation_coordinate
  FROM (SELECT DISTINCT candidate_id, location_id, coordinate FROM qualifying_points) AS loc
  JOIN affected_candidates AS candidate USING (candidate_id)
  GROUP BY loc.candidate_id
), revised_power AS MATERIALIZED (
  SELECT counts.*, geometry.centroid, geometry.navigation_coordinate
  FROM (
    SELECT candidate_id, sum(total)::integer AS charging_point_count, max(power) AS maximum_power_kw,
           array_agg(operator_name ORDER BY operator_name) AS operators,
           jsonb_agg(jsonb_build_object('name', operator_name, 'chargingPoints', total)
                     ORDER BY operator_name) AS operator_charging_point_counts
    FROM qualifying_operators
    GROUP BY candidate_id
  ) AS counts
  JOIN qualifying_geometry AS geometry USING (candidate_id)
)`;

// Inlining this CTE and parameters keeps both spatial predicates inside
// the indexed static branch of the union.
function powerProjection(kind: "park" | "campus"): string {
  return `search_${kind}_power AS NOT MATERIALIZED (
  SELECT projection_id, ${kind}_id, minimum_power_kw, centroid, navigation_coordinate,
         charging_point_count, known_available_count, known_unavailable_count, unknown_count,
         last_live_observation_at, maximum_power_kw, operators, operator_charging_point_counts
  FROM nextstop.charging_${kind}_power_projection
  WHERE projection_id = $1 AND minimum_power_kw = $6
    AND ${kind}_id NOT IN (SELECT candidate_id FROM affected_candidates)
  UNION ALL
  SELECT $1::uuid, candidate_id, $6::integer, centroid, navigation_coordinate,
         charging_point_count, 0, 0, charging_point_count, NULL::timestamptz,
         maximum_power_kw, operators, operator_charging_point_counts
  FROM revised_power
)`;
}

/** Reuse the normal candidate selection and pagination after correcting power.
 * The dynamic values are bound separately. Fail closed if its SQL shape changes. */
export function withLivePowerProjection(candidateQuery: string): string {
  const substitutions = [
    ["FROM nextstop.charging_park_power_projection AS power", "FROM search_park_power AS power", 1],
    // The preferred radius semi-join only needs already eligible parks. Reuse
    // their revised pins across the whole corridor, before cursor and limit.
    ["JOIN nextstop.charging_park_power_projection AS power",
      `JOIN (SELECT projection_id, candidate_id AS park_id, navigation_coordinate,
                    $6::integer AS minimum_power_kw FROM eligible_base) AS power`, 1],
    ["nextstop.charging_campus_power_projection AS power", "search_campus_power AS power", 1],
    ["point.maximum_power_kw >= $6",
      "COALESCE((SELECT power FROM power_edits WHERE id = point.charging_point_id), point.maximum_power_kw) >= $6", 2],
    ["WITH parameters AS (",
      `WITH ${recalculation}, ${powerProjection("park")}, ${powerProjection("campus")}, parameters AS NOT MATERIALIZED (`, 1],
  ] as const;
  for (const [pattern, replacement, occurrences] of substitutions) {
    const parts = candidateQuery.split(pattern);
    if (parts.length !== occurrences + 1) throw new Error("Unexpected candidate power query");
    candidateQuery = parts.join(replacement);
  }
  return candidateQuery;
}
