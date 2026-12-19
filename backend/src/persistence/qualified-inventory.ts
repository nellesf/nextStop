import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { registerCCS as ccs } from "../domain/ccs-accessory.js";
import { exactGermanPointSQL } from "./point-live-providers.js";

// A secondary connector carried by the same EVSE has no status of its
// own. Verify every rating and require CCS alone to reach the selection.
const qualifiedCCS = (plugs: string, power: string) => `(SELECT
  count(*)=count(DISTINCT plug->>'sourceValue') AND
  bool_or(plug->>'sourceValue'='${ccs}' AND plug->'maximumPowerKW'=to_jsonb(${power})) AND
  bool_and((jsonb_typeof(plug->'sourceValue')='string' AND plug->>'sourceValue'<>''
    AND jsonb_typeof(plug->'maximumPowerKW')='number' AND plug->'maximumPowerKW'>'0'::jsonb
    AND (plug->>'sourceValue'='${ccs}' OR plug->'maximumPowerKW'<to_jsonb($3::int))) IS TRUE)
  FROM jsonb_array_elements(${plugs}) plug)`;

// Independently reported alternates require the existing wiring and
// occupancy checks even when they are below the selected power.
const splitAlternates = `EXISTS (SELECT FROM upstream WHERE plug='DC CHAdeMO' AND kw<$3)`;
const wiredPair = `point.connectors @> jsonb_build_array(jsonb_build_object(
  'sourceValue','${ccs}','maximumPowerKW',point.maximum_power_kw))
  AND jsonb_array_length(point.connectors)=2 AND point.connectors @> '[{"sourceValue":"DC CHAdeMO"}]'::jsonb`;

// The authority describes the whole EVSE. A publisher may list a second,
// slower CHAdeMO cable separately. Only the complete CCS group can then be
// compared. Never pair anonymous outlets by their row order or ID suffix.
export const qualifiedInventorySQL = `qualified_inventories AS MATERIALIZED (
  SELECT site.id,site.operator_name,s.provider_id,s.location_id,s.points,s.latitude,s.longitude,
    proof.point_ids,false AS former_ewe,proof.separate_cables
  FROM group_scopes site
  JOIN nextstop.german_site_inventories s USING(provider_id,location_id)
  CROSS JOIN LATERAL (
    WITH upstream AS MATERIALIZED (
      SELECT e->>'evseKey' AS key,(e->>'powerKW')::int AS kw,
        CASE WHEN NOT e ? 'connectors' THEN e->>'connector'
          WHEN (e->>'powerKW')::int < $3 AND jsonb_array_length(e->'connectors')=1
            AND e#>'{connectors,0,maximumPowerKW}'=e->'powerKW' THEN e#>>'{connectors,0,sourceValue}'
          WHEN ${qualifiedCCS("e->'connectors'","(e->>'powerKW')::int")} THEN '${ccs}' END AS plug,
        NOT (e ?| ARRAY['circleKCabinet','shellCabinet','plenitudeCable']) AND
        (NOT e ? 'connectors' OR NOT e ? 'connector' OR e->'connectors'=jsonb_build_array(jsonb_build_object(
          'maximumPowerKW',e->'powerKW','sourceValue',e->'connector'))) AS ordinary
      FROM jsonb_array_elements(s.points) e
    ), authority AS MATERIALIZED (
      SELECT point.*,l.operator_name
      FROM unnest(site.own_ids) member(location_id)
      JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=member.location_id AND l.active
      JOIN nextstop.normalized_charging_points point ON point.projection_id=$1 AND point.location_id=l.location_id
    )
    SELECT array_agg(point.charging_point_id) AS point_ids,
      ${splitAlternates} AND bool_or(point.maximum_power_kw >= $3 AND ${wiredPair}) AS separate_cables
    FROM authority point
    HAVING count(DISTINCT point.location_id)=cardinality(site.own_ids)
      AND bool_and(EXISTS (SELECT FROM locations member WHERE member.id=site.id AND member.location_id=point.location_id))
      AND count(point.canonical_evse_identity)=count(DISTINCT point.canonical_evse_identity)
      AND bool_and((point.provider_id='${bundesnetzagenturDescriptor.id}' AND point.operator_name=site.operator_name
        AND ((point.identity_decision='unresolved' AND point.native_identity IS NULL
          AND point.canonical_evse_identity IS NULL AND point.provider_evse_key IS NULL)
        OR (${exactGermanPointSQL} AND EXISTS (SELECT FROM upstream u
          WHERE u.key=point.provider_evse_key AND u.kw=point.maximum_power_kw AND point.connectors @>
            jsonb_build_array(jsonb_build_object('sourceValue',u.plug,'maximumPowerKW',u.kw)))))) IS TRUE)
      AND (SELECT count(*)=count(DISTINCT key) AND bool_and((ordinary AND kw>0 AND
        (kw<$3 OR plug='${ccs}')) IS TRUE) FROM upstream)
      AND array_agg(point.maximum_power_kw ORDER BY point.maximum_power_kw) FILTER (WHERE point.maximum_power_kw >= $3)
        = (SELECT array_agg(kw ORDER BY kw) FROM upstream WHERE kw >= $3)
      AND bool_and((${qualifiedCCS("point.connectors","point.maximum_power_kw")}
        OR (${splitAlternates} AND ${wiredPair})) IS TRUE)
        FILTER (WHERE point.maximum_power_kw >= $3)
      AND (NOT bool_or(point.maximum_power_kw >= $3 AND ${wiredPair})
        OR NOT ${splitAlternates}
        OR count(*) FILTER (WHERE point.connectors @> '[{"sourceValue":"DC CHAdeMO"}]'::jsonb)
          = (SELECT count(*) FROM upstream WHERE plug='DC CHAdeMO' AND kw<$3))
      AND NOT EXISTS (SELECT FROM register_memberships m WHERE m.id=site.id AND m.operator_name=site.operator_name
        AND NOT m.location_id=ANY(site.own_ids))
      AND NOT EXISTS (SELECT FROM upstream u JOIN nextstop.projection_conflicts conflict
        ON conflict.projection_id=$1 AND conflict.canonical_evse_identity=u.key)
      AND NOT nextstop.register_quarantine_key_conflict($1,ARRAY(SELECT key FROM upstream))
  ) proof
  WHERE NOT EXISTS (SELECT FROM matched_inventories m WHERE m.id=site.id AND m.operator_name=site.operator_name)
    AND NOT EXISTS (SELECT FROM group_scopes other WHERE other.id=site.id AND other.operator_name=site.operator_name
      AND (other.provider_id,other.location_id)<>(site.provider_id,site.location_id))
)`;

// A busy or unreported alternate may share an arbitrary qualified CCS outlet.
// Preserve known blocked states, but do not claim a free outlet in that case.
// The one scoped location reply includes every cable, no extra requests.
export const uncertainCableSQL = `EXISTS (
  SELECT FROM qualified_inventories group_site
  WHERE group_site.separate_cables AND group_site.id=membership.id
    AND group_site.operator_name=membership.operator_name AND group_site.provider_id=source.provider_id
    AND EXISTS (SELECT FROM jsonb_array_elements(group_site.points) plug
      WHERE plug->>'connector'='DC CHAdeMO' AND NOT EXISTS (
        SELECT FROM nextstop.availability_observations aux WHERE aux.snapshot_id=snapshot.id
          AND aux.provider_id=source.provider_id AND aux.provider_evse_key=plug->>'evseKey'
          AND aux.observed_at<=$7 AND aux.availability_state IN ('available','out_of_service'))))`;
