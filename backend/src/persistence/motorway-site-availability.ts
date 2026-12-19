import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { normalizedSiteOperator as party, sameSiteOperator } from "./german-site-matching.js";

const sitePin = (a: string) => `ST_SetSRID(ST_MakePoint(${a}.longitude,${a}.latitude),4326)::geography`;
const close = (x: string, y: string) => `ST_DWithin(${x},${y},${germanLiveSiteMatchRadiusMeters})`;
const nearArea = (coordinate: string) => `EXISTS (SELECT FROM motorway_neighbourhood pins
  WHERE pins.id=pair.id AND ${close("pins.coordinate", coordinate)})`;
const matchesParty = (name: string) => sameSiteOperator(party(name), party("pair.operator_name"));

// The static import verified all EVSE identities, equipment and both names together. A changed
// source hash withdraws the group until the next import. Exclude new competing locations and
// malformed raw claims in the active catalogues, including along the register's original pins.
export const motorwayInventorySQL = `motorway_areas AS MATERIALIZED (
  SELECT r.id,side,r."operatorNames" AS names FROM requested r JOIN nextstop.charging_park_projection p
    ON $2='park' AND p.projection_id=$1 AND p.park_id=r.id
  CROSS JOIN LATERAL jsonb_array_elements(p.motorway_side->'operatorSites') inventory(side)
  WHERE $9 AND p.motorway_side IS NOT NULL
  UNION ALL
  SELECT r.id,side,r."operatorNames" AS names FROM requested r JOIN nextstop.charging_campus_projection c
    ON $2='campus' AND c.projection_id=$1 AND c.campus_id=r.id
  CROSS JOIN LATERAL jsonb_array_elements(c.motorway_side->'operatorSites') inventory(side)
  WHERE $9 AND c.motorway_side IS NOT NULL
), motorway_candidates AS MATERIALIZED (
  SELECT id,side,false AS neighbour FROM motorway_areas WHERE side->>'operator'=ANY(names)
  UNION ALL
  -- A secondary operator may inherit the carriageway only. Revalidate both
  -- catalogue hashes and both sides' exclusions. Its equipment requires an
  -- independent, complete proof of the selected power group below.
  SELECT id,jsonb_build_object('operator',item->>'operator',
    'own',jsonb_build_object('live',item->'site','locationIds',
      jsonb_agg(DISTINCT member)),
    'opposite',jsonb_build_object('live',item->'oppositeSite','locationIds',
      jsonb_build_array(item->'namedOppositeId'))),true
  FROM motorway_areas a CROSS JOIN LATERAL jsonb_array_elements(side->'operatorMemberships') item
  CROSS JOIN LATERAL (VALUES (item->'locationId'),(item->'namedNeighbourId')) x(member)
  WHERE item->>'operator'=ANY(a.names)
  GROUP BY id,item->>'operator',item->'site',item->'oppositeSite',item->'namedOppositeId'
), motorway_pairs AS MATERIALIZED (
  SELECT c.*,side->>'operator' AS operator_name,
    ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(side#>'{own,locationIds}')) AS own_ids,
    ARRAY(SELECT value::uuid FROM jsonb_array_elements_text((side#>'{own,locationIds}')||(side#>'{opposite,locationIds}'))) AS member_ids
  FROM motorway_candidates c
), motorway_neighbourhood AS MATERIALIZED (
  SELECT DISTINCT pair.id,l.coordinate FROM motorway_pairs pair CROSS JOIN unnest(pair.member_ids) member(id)
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=member.id
  UNION
  SELECT pair.id,${sitePin("site")} FROM motorway_pairs pair
  CROSS JOIN unnest(ARRAY[pair.side#>'{own,live}',pair.side#>'{opposite,live}']) source(receipt)
  JOIN nextstop.german_site_inventories site ON (site.provider_id,site.location_id)=(receipt->>'providerId',receipt->>'locationId')
), motorway_matches AS MATERIALIZED (
  SELECT pair.id,pair.operator_name,s.provider_id,s.location_id,s.points,s.latitude,s.longitude,
    ARRAY(SELECT p.charging_point_id FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
      AND p.location_id=ANY(pair.own_ids)) AS point_ids,false AS former_ewe,pair.neighbour,pair.own_ids
  FROM motorway_pairs pair
  JOIN nextstop.german_site_inventories s ON (s.provider_id,s.location_id,s.content_hash)=
    (pair.side#>>'{own,live,providerId}',pair.side#>>'{own,live,locationId}',pair.side#>>'{own,live,contentHash}')
  JOIN nextstop.german_site_inventories t ON (t.provider_id,t.location_id,t.content_hash)=
    (pair.side#>>'{opposite,live,providerId}',pair.side#>>'{opposite,live,locationId}',pair.side#>>'{opposite,live,contentHash}')
  JOIN nextstop.availability_snapshots snap ON snap.status='active' AND snap.provider_id=s.provider_id
  WHERE s.provider_id=t.provider_id AND s.location_id<>t.location_id
    AND s.observed_at BETWEEN $7::timestamptz-interval '48 hours' AND s.fetched_at
    AND t.observed_at BETWEEN $7::timestamptz-interval '48 hours' AND t.fetched_at
    AND snap.german_site_catalog_at BETWEEN greatest(s.fetched_at,t.fetched_at) AND $7
    AND NOT EXISTS (SELECT FROM unnest(pair.own_ids) member(id) WHERE NOT EXISTS
      (SELECT FROM locations membership WHERE membership.id=pair.id AND membership.location_id=member.id))
    AND NOT EXISTS (SELECT FROM unnest(ARRAY['ionity_ecomovement','chargecloud',s.provider_id] || CASE
      WHEN lower(pair.operator_name) LIKE 'enbw %' THEN ARRAY['enbw'] WHEN lower(pair.operator_name) LIKE 'ewe go%' THEN ARRAY['ewe_go']
      WHEN lower(pair.operator_name) LIKE 'tesla %' THEN ARRAY['tesla_de'] ELSE '{}'::text[] END) supply(provider)
      WHERE NOT EXISTS (SELECT FROM nextstop.german_geographic_catalogues cat JOIN nextstop.availability_snapshots active
        ON active.provider_id=cat.provider_id AND active.status='active' AND active.german_site_catalog_at=cat.fetched_at
        WHERE cat.provider_id=supply.provider AND cat.fetched_at BETWEEN $7::timestamptz-interval '48 hours' AND $7))
    AND NOT EXISTS (SELECT FROM motorway_neighbourhood pin JOIN nextstop.german_site_inventories other
      ON ${close("pin.coordinate", sitePin("other"))} WHERE pin.id=pair.id AND (other.provider_id<>s.provider_id OR other.location_id NOT IN (s.location_id,t.location_id))
        AND ${matchesParty("other.operator_name")})
    -- Resolve the small spatial neighbourhood before evaluating aliases.
    -- Claims without coordinates remain global vetoes.
    AND NOT EXISTS (SELECT FROM (
      SELECT provider_id,location_id,operator_names FROM nextstop.german_site_claims WHERE coordinate IS NULL
      UNION ALL
      SELECT nearby.* FROM motorway_neighbourhood pins CROSS JOIN LATERAL (
        SELECT provider_id,location_id,operator_names FROM nextstop.german_site_claims candidate
        WHERE ${close("pins.coordinate","candidate.coordinate")} OFFSET 0
      ) nearby WHERE pins.id=pair.id
    ) claim WHERE (claim.provider_id<>s.provider_id OR claim.location_id NOT IN (s.location_id,t.location_id)) AND (cardinality(claim.operator_names)=0 OR
          EXISTS (SELECT FROM unnest(claim.operator_names) x(name) WHERE ${matchesParty("x.name")})))
    AND NOT EXISTS (SELECT FROM nextstop.register_quarantine_locations($1) q
      WHERE (${party("q.operator_name")} IS NULL OR ${party("q.operator_name")} IN ('','unknown','unbekannt') OR ${matchesParty("q.operator_name")})
        AND (q.latitude IS NULL OR q.longitude IS NULL OR ${nearArea(sitePin("q"))}))
    AND NOT nextstop.register_quarantine_key_conflict($1,ARRAY(SELECT p->>'evseKey' FROM jsonb_array_elements(s.points || t.points) p))
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(s.points || t.points) p
      JOIN nextstop.normalized_charging_points other ON other.projection_id=$1 AND other.canonical_evse_identity=p->>'evseKey'
        AND NOT (other.location_id=ANY(pair.member_ids)))
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(s.points || t.points) p CROSS JOIN LATERAL (
      SELECT provider_id, location_id FROM nextstop.german_site_inventories
      WHERE points @> jsonb_build_array(jsonb_build_object('evseKey',p->>'evseKey')) OFFSET 0
    ) other
      WHERE other.provider_id<>s.provider_id OR other.location_id NOT IN (s.location_id,t.location_id))
)`;
