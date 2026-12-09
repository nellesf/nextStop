import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;

// The register groups these cables into a physical EVSE. Verify each named cable, including
// the secondary outlet below the search threshold, before emitting any membership for that EVSE.
export const plenitudeCablesSQL = `plenitude_points AS MATERIALIZED (
  SELECT m.id, m.charging_point_id, m.operator_name, m.evse_key,
    p.source_reference->'plenitudeCableKeys' AS keys, p.connectors, l.address->>'postalCode' AS postal, l.coordinate
  FROM reviewed_memberships m JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  JOIN nextstop.normalized_charging_points p ON $9 AND p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=p.projection_id AND l.location_id=p.location_id
  WHERE p.source_reference ? 'plenitudeCableKeys' AND p.provider_id='${register}' AND l.active
    AND p.source_reference->>'sourceRecordId'=l.source_reference->>'sourceRecordId'
    AND p.identity_decision='unresolved' AND p.canonical_evse_identity IS NULL
    AND trim(regexp_replace(l.operator_name,'[[:space:]]+',' ','g'))='Plenitude On The Road S.r.l.'
), plenitude_matches AS MATERIALIZED (
  SELECT p.id,p.charging_point_id,p.operator_name,p.evse_key,p.keys
  FROM plenitude_points p JOIN nextstop.german_site_inventories s
    ON s.points @> jsonb_build_array(jsonb_build_object('evseKey',p.keys->>0))
  JOIN nextstop.availability_snapshots active ON active.provider_id=s.provider_id AND active.status='active'
  WHERE s.provider_id='ionity_ecomovement' AND s.operator_name='Plenitude On The Road'
    AND s.postal_code=p.postal AND p.postal ~ '^[0-9]{5}$'
    AND ST_DWithin(p.coordinate,ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,${germanLiveSiteMatchRadiusMeters})
    AND s.observed_at BETWEEN $7::timestamptz-interval '48 hours' AND s.fetched_at
    AND active.german_site_catalog_at BETWEEN s.fetched_at AND $7
    AND jsonb_array_length(p.keys)=jsonb_array_length(p.connectors) AND jsonb_array_length(p.keys) BETWEEN 1 AND 2
    AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(p.keys) WITH ORDINALITY AS cable(key,n)
      WHERE NOT s.points @> jsonb_build_array(jsonb_build_object('evseKey',cable.key,'plenitudeCable',true,
        'connector',p.connectors->(cable.n::integer-1)->>'sourceValue','powerKW',p.connectors->(cable.n::integer-1)->'maximumPowerKW'))
        OR EXISTS (
          WITH owners AS MATERIALIZED (SELECT owner.provider_id,owner.location_id FROM nextstop.german_site_inventories owner
            WHERE owner.points @> jsonb_build_array(jsonb_build_object('evseKey',cable.key)))
          SELECT FROM owners other WHERE (other.provider_id,other.location_id)<>(s.provider_id,s.location_id)))
)`;
