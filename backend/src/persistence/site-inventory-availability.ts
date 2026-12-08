import { germanLiveProviderIds } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
const providers = germanLiveProviderIds.map(id => `'${id}'`).join(", ");
const normalized = (sql: string) => `trim(regexp_replace(replace(lower(${sql}), 'ß', 'ss'), '[[:space:]]+', ' ', 'g'))`;
// The relay may publish a brand or DE*CPO code instead of the legal business name.
const operator = (sql: string) => {
  const words = `trim(regexp_replace(regexp_replace(lower(${sql}), '^de[*]([a-z0-9]{3})$', '\\1'),
    '[^[:alnum:]]+', ' ', 'g'))`;
  return `regexp_replace(${words}, '( (gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$', '')`;
};
const sameOperator = (a: string, b: string) => `(${a} NOT IN ('','unknown','unbekannt') AND ${b} NOT IN ('','unknown','unbekannt') AND (${a} = ${b}
  OR (length(${a}) >= 3 AND ${b} LIKE ${a} || ' %')
  OR (length(${b}) >= 3 AND ${a} LIKE ${b} || ' %')))`;
const address = (location: string) => normalized(`${location}.address->>'street' || ' ' || (${location}.address->>'houseNumber')`);
const addressMatches = (location: string, site: string) => `(${location}.address->>'postalCode' = ${site}.postal_code
  AND ${normalized(`${location}.address->>'city'`)} = ${normalized(`${site}.city`)}
  AND ${address(location)} = ${normalized(`${site}.address`)})`;
const withinSite = (location: string, site: string) => `ST_DWithin(${location}.coordinate,
  ST_SetSRID(ST_MakePoint(${site}.longitude,${site}.latitude),4326)::geography,100)`;

// Signed requests identify candidate membership. Use the complete, locally held
// operator site for proof, including installations below the requested power.
// The replacement associates sets of points, never individual anonymous slots.
export const siteInventoryMembershipsSQL = `
unresolved_locations AS MATERIALIZED (
  SELECT DISTINCT m.id, l.location_id, l.operator_name, l.address, l.coordinate
  FROM reviewed_memberships m
  JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=p.projection_id AND l.location_id=p.location_id
  WHERE $9 AND p.provider_id='${register}' AND p.identity_decision='unresolved' AND p.native_identity IS NULL
    AND l.active AND l.source_reference->>'providerId'='${register}'
    AND l.address->>'postalCode' ~ '^[0-9]{5}$' AND l.address->>'city'<>'' AND l.address->>'street'<>''
    AND l.address->>'houseNumber'<>'' AND l.address->>'houseNumber'<>'0'
), inventory_matches AS MATERIALIZED (
  SELECT a.id, a.location_id AS anchor, a.operator_name, s.provider_id, s.location_id, s.points
  FROM unresolved_locations a JOIN nextstop.german_site_inventories s
    ON ${addressMatches("a","s")} AND ${withinSite("a","s")}
    AND ${sameOperator(operator("a.operator_name"),operator("s.operator_name"))}
  JOIN nextstop.availability_snapshots active ON active.provider_id=s.provider_id AND active.status='active'
  WHERE s.fetched_at BETWEEN $7::timestamptz - interval '48 hours' AND $7
    AND s.observed_at BETWEEN $7::timestamptz - interval '48 hours' AND s.fetched_at
    AND active.german_site_catalog_at BETWEEN s.fetched_at AND $7
), unique_sites AS (
  SELECT m.id, m.operator_name, m.provider_id, m.location_id FROM inventory_matches m
  GROUP BY m.id, m.operator_name, m.provider_id, m.location_id
  HAVING bool_and(NOT EXISTS (SELECT FROM inventory_matches other WHERE other.id=m.id AND other.anchor=m.anchor
    AND ((other.provider_id=m.provider_id AND other.location_id<>m.location_id)
      OR NOT (other.points @> m.points AND m.points @> other.points))))
), matched_inventories AS MATERIALIZED (
  SELECT scope.id, scope.operator_name, s.provider_id, s.location_id, s.points, registry.point_ids
  FROM unique_sites scope JOIN nextstop.german_site_inventories s USING (provider_id,location_id)
  CROSS JOIN LATERAL (
    SELECT array_agg(p.charging_point_id) AS point_ids,
      array_agg(jsonb_build_array(p.maximum_power_kw, p.connectors->0->>'sourceValue')
        ORDER BY p.maximum_power_kw, p.connectors->0->>'sourceValue') AS inventory
    FROM nextstop.normalized_charging_locations l JOIN nextstop.normalized_charging_points p
      ON p.projection_id=l.projection_id AND p.location_id=l.location_id
    WHERE l.projection_id=$1 AND l.active AND l.source_reference->>'providerId'='${register}'
      AND ${withinSite("l","s")} AND ${addressMatches("l","s")}
      AND ${sameOperator(operator("l.operator_name"),operator("s.operator_name"))}
    HAVING count(p.canonical_evse_identity)=count(DISTINCT p.canonical_evse_identity)
      AND bool_and(l.operator_name=scope.operator_name AND EXISTS (
        SELECT FROM locations member WHERE member.id=scope.id AND member.location_id=l.location_id))
      AND bool_and((p.provider_id='${register}' AND
        p.connectors=jsonb_build_array(jsonb_build_object('sourceValue',p.connectors->0->>'sourceValue',
          'maximumPowerKW',p.maximum_power_kw))
        AND ((p.identity_decision='unresolved' AND p.native_identity IS NULL AND p.provider_evse_key IS NULL AND p.canonical_evse_identity IS NULL)
          OR (p.identity_decision='exact' AND p.canonical_evse_identity=p.provider_evse_key
            AND s.points @> jsonb_build_array(jsonb_build_object('evseKey',p.provider_evse_key,
              'powerKW',p.maximum_power_kw,'connector',p.connectors->0->>'sourceValue'))))) IS TRUE)
  ) registry
  CROSS JOIN LATERAL (
    SELECT array_agg(jsonb_build_array(e."powerKW",e.connector) ORDER BY e."powerKW",e.connector) AS inventory
    FROM jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer,connector text)
    HAVING count(*)=count(DISTINCT e."evseKey")
  ) upstream
  WHERE registry.inventory=upstream.inventory AND NOT EXISTS (
    SELECT FROM locations member JOIN nextstop.normalized_charging_locations l
      ON l.projection_id=$1 AND l.location_id=member.location_id
    WHERE member.id=scope.id AND l.active AND l.operator_name=scope.operator_name
      AND ${addressMatches("l","s")} AND NOT ${withinSite("l","s")})
), verified_inventories AS MATERIALIZED (
  SELECT s.* FROM matched_inventories s WHERE NOT EXISTS (
    SELECT FROM jsonb_to_recordset(s.points) AS e("evseKey" text)
    WHERE EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
      AND p.canonical_evse_identity=e."evseKey" AND NOT (p.charging_point_id=ANY(s.point_ids)))
    OR EXISTS (SELECT FROM nextstop.german_site_inventories owner
      WHERE owner.points @> jsonb_build_array(jsonb_build_object('evseKey',e."evseKey"))
        AND (owner.provider_id,owner.location_id)<>(s.provider_id,s.location_id)
        AND NOT EXISTS (SELECT FROM matched_inventories same_site
          WHERE same_site.id=s.id AND same_site.operator_name=s.operator_name
            AND same_site.provider_id=owner.provider_id AND same_site.location_id=owner.location_id
            AND same_site.provider_id<>s.provider_id AND same_site.point_ids @> s.point_ids AND s.point_ids @> same_site.point_ids
            AND same_site.points @> s.points AND s.points @> same_site.points)))
), memberships AS (
  SELECT m.*, false AS catalog_match FROM reviewed_memberships m WHERE NOT EXISTS (
    SELECT FROM verified_inventories s WHERE s.id=m.id AND m.charging_point_id=ANY(s.point_ids))
  UNION ALL
  SELECT s.id,NULL::uuid,s.operator_name,e."evseKey",ARRAY[s.provider_id],
    'canonical:' || e."evseKey",NULL::text,true
  FROM verified_inventories s CROSS JOIN LATERAL jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer)
  WHERE e."powerKW" >= $3
), catalog_refresh AS (
  SELECT provider FROM unnest(ARRAY[${providers}]) AS source(provider)
  WHERE EXISTS (SELECT FROM unresolved_locations) AND NOT EXISTS (
    SELECT FROM nextstop.availability_snapshots current WHERE current.provider_id=source.provider
      AND current.status='active' AND current.german_site_catalog_at BETWEEN $7::timestamptz - interval '24 hours' AND $7
      AND (current.provider_id<>'ionity_ecomovement' OR EXISTS (
        SELECT FROM nextstop.availability_observations baseline WHERE baseline.snapshot_id=current.id
          AND baseline.source_reference ? 'relayEVSEUid')))
)`;
