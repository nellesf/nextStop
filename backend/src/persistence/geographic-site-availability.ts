import { dedicatedGermanOperatorLabels } from "../domain/german-operator-labels.js";
import { shellCabinetIdSQL } from "./shell-cabinet-availability.js";
import { circleKBareSerialSQL } from "./circle-k-cabinet-availability.js";
import { exactGermanPointSQL } from "./point-live-providers.js";
import { ewePartySQL, formerEweIdSQL } from "./ewe-site-availability.js";
import { germanCrossPostcodeMatchRadiusMeters, germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteAddress, normalizedSiteOperator as operator, normalizedSiteText, sameSiteOperator } from "./german-site-matching.js";

const point = (site: string) => `ST_SetSRID(ST_MakePoint(${site}.longitude,${site}.latitude),4326)::geography`;
const close = (left: string, right: string, meters: number) => `ST_DWithin(${left},${right},${meters})`;
// Keep the outer radius indexable. Every installation must independently
// satisfy the tighter limit when crossing a postcode boundary.
const closeToSite = (member: string) => `(${close(member+".coordinate",point("s"),germanGeographicMatchRadiusMeters)}
  AND (${member}.address->>'postalCode'=s.postal_code OR
    (${member}.address->>'postalCode' ~ '^[0-9]{5}$' AND s.postal_code ~ '^[0-9]{5}$'
      AND ${close(member+".coordinate",point("s"),germanCrossPostcodeMatchRadiusMeters)})))`;
const nearEither = (coordinate: string) => `(${close(coordinate,point("s"),germanLiveSiteMatchRadiusMeters)}
  OR ${close(coordinate,"a.coordinate",germanLiveSiteMatchRadiusMeters)})`;
const civicAddress = (address: string) => normalizedSiteAddress(`coalesce(${address}->>'street','') || ' ' || coalesce(${address}->>'houseNumber','')`);
const sameRegisterAddress = (a: string, b: string) => `(${a}->>'postalCode'=${b}->>'postalCode'
  AND ${normalizedSiteText(`${a}->>'city'`)} IS NOT DISTINCT FROM ${normalizedSiteText(`${b}->>'city'`)}
  AND ${civicAddress(a)}=${civicAddress(b)})`;
const register = bundesnetzagenturDescriptor.id;
export const equivalentPublisher = (alias: string) => `(${alias}.provider_id<>s.provider_id AND
  ${close(point(alias),point("s"),germanGeographicMatchRadiusMeters)} AND
  ${alias}.points @> s.points AND s.points @> ${alias}.points AND ${alias}.geographic_unique)`;
const legalName = (column: string) => `regexp_replace(${operator(column)}, ' (deutschland|germany)$', '')`;

// The two publishers use short legal codes in every German OCPI location. Bind
// those labels to the dedicated feed and every EVSE issuer before using them
// as evidence for an otherwise differently addressed register installation.
const dedicatedParty = `EXISTS (SELECT FROM (VALUES
  ${dedicatedGermanOperatorLabels.map(r => `('${r.provider}','${r.label}','${r.issuer}','${r.registered}')`).join(',')}
) party(provider,label,issuer,registered) WHERE s.provider_id=party.provider AND
    s.operator_name=party.label AND a.operator_name=party.registered AND NOT EXISTS
    (SELECT FROM jsonb_array_elements(s.points) outlet WHERE left(outlet->>'evseKey',6) IS DISTINCT FROM party.issuer))`;

// Only a candidate with two distinct, globally unique authority EVSEs inside
// this exact source inventory can bridge the two official address spellings.
const linkedRegisterAddress = (campus: string, a: string, b: string) => `(
  ${sameRegisterAddress(`${a}.address`,`${b}.address`)} OR EXISTS (
    SELECT FROM register_name_bridges bridge
    WHERE bridge.id=${campus} AND (bridge.provider_id,bridge.location_id)=(s.provider_id,s.location_id)
      AND ST_Equals(${a}.coordinate::geometry,${b}.coordinate::geometry)
      AND ((bridge.alias_id=${a}.location_id AND ${sameRegisterAddress(`${b}.address`,"bridge.anchor_address")})
        OR (bridge.alias_id=${b}.location_id AND ${sameRegisterAddress(`${a}.address`,"bridge.anchor_address")}))
  ))`;

// Bind the proof to both map pins. A neighbouring operator site can have a different
// address, municipality or postal code. Rejected raw locations also count as competitors.
export const geographicSiteAnchorsSQL = `quarantined_register_locations AS MATERIALIZED (
  SELECT q.operator_name,${point("q")} AS coordinate FROM nextstop.register_quarantine_locations($1) q
), register_name_bridges AS MATERIALIZED (
  SELECT pending.id,pending.location_id AS alias_id,s.provider_id,s.location_id,l.address AS anchor_address
  FROM pending_site_locations pending JOIN locations member ON member.id=pending.id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=member.location_id
    AND l.active AND l.operator_name=pending.operator_name
  JOIN nextstop.normalized_charging_points point ON point.projection_id=l.projection_id AND point.location_id=l.location_id
  JOIN nextstop.german_site_inventories s ON s.points @> jsonb_build_array(jsonb_build_object('evseKey',point.canonical_evse_identity))
    AND s.geographic_unique AND s.postal_code=pending.address->>'postalCode'
    AND ${close("pending.coordinate",point("s"),germanGeographicMatchRadiusMeters)}
  WHERE pending.address->>'houseNumber'='0' AND point.provider_id='${register}' AND ${exactGermanPointSQL}
    AND point.source_reference->>'sourceRecordId'=l.source_reference->>'sourceRecordId'
    AND l.source_reference->>'providerId'='${register}'
    AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points duplicate
      WHERE duplicate.projection_id=$1 AND duplicate.canonical_evse_identity=point.canonical_evse_identity
        AND duplicate.charging_point_id<>point.charging_point_id)
    AND nextstop.register_site_name_matches($1,pending.location_id,l.location_id)
  GROUP BY pending.id,pending.location_id,s.provider_id,s.location_id,l.address
  HAVING count(DISTINCT point.canonical_evse_identity)>=2
), geographic_inputs AS MATERIALIZED (
  SELECT * FROM pending_site_locations
  UNION ALL
  -- A high-power selection may omit whole cabinets. Check the original
  -- coordinates and competing claims of those lower-power installations as well.
  SELECT m.id,l.location_id,l.operator_name,l.name,l.address,l.coordinate FROM locations m
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=m.location_id
  WHERE l.active AND l.operator_name IN ('Shell Deutschland GmbH','Circle K Deutschland GmbH')
    AND l.source_reference->>'providerId'='${register}'
    AND EXISTS (SELECT FROM pending_site_locations p WHERE p.id=m.id AND p.operator_name=l.operator_name)
    AND NOT EXISTS (SELECT FROM pending_site_locations p WHERE p.id=m.id AND p.location_id=m.location_id)
    AND EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1 AND p.location_id=m.location_id
      AND p.provider_id='${register}' AND (l.operator_name='Circle K Deutschland GmbH' OR ${shellCabinetIdSQL("p")}))
), geographic_anchors AS MATERIALIZED (
  SELECT a.id,a.location_id AS anchor,a.address AS register_address,a.coordinate AS register_coordinate,s.provider_id,s.location_id
  FROM geographic_inputs a JOIN nextstop.german_site_inventories s
    ON s.geographic_unique AND ${closeToSite("a")}
    AND (${legalName("a.operator_name")}=${legalName("s.operator_name")} OR ${dedicatedParty})
    AND ${operator("s.operator_name")} NOT IN ('','unknown','unbekannt')
  WHERE ((a.address->>'postalCode'=s.postal_code AND ${normalizedSiteText("a.address->>'city'")}=${normalizedSiteText("s.city")}
    AND a.address->>'houseNumber' NOT IN ('','0') AND
    ${normalizedSiteAddress("(a.address->>'street') || ' ' || (a.address->>'houseNumber')")}=${normalizedSiteAddress("s.address")}) IS NOT TRUE
    -- Check each installation's pin, including anonymous installations at the
    -- same register address as a retired EWE ID in the selected park.
    OR (${ewePartySQL("a","s")} AND EXISTS (SELECT FROM pending_site_locations member
      JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.location_id=member.location_id
      WHERE member.id=a.id AND member.operator_name=a.operator_name
        AND ${sameRegisterAddress("a.address","member.address")} AND ${formerEweIdSQL("p")}))
    OR (s.provider_id='ionity_ecomovement' AND s.operator_name='Circle K' AND s.points->0 ? 'circleKCabinet'
      AND EXISTS (SELECT FROM geographic_inputs member
        JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.location_id=member.location_id
        WHERE member.id=a.id AND member.operator_name=a.operator_name
          AND ${sameRegisterAddress("a.address","member.address")} AND ${circleKBareSerialSQL("p")}))
    OR (s.provider_id='ionity_ecomovement' AND s.operator_name='Shell Deutschland GmbH' AND s.points->0 ? 'shellCabinet'
      AND EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
        AND p.location_id=a.location_id AND ${shellCabinetIdSQL("p")})))
    AND NOT EXISTS (
    SELECT FROM unnest(ARRAY['ionity_ecomovement','chargecloud',s.provider_id] || CASE
      WHEN lower(a.operator_name) LIKE 'enbw %' THEN ARRAY['enbw']
      WHEN lower(a.operator_name) LIKE 'ewe go%' THEN ARRAY['ewe_go']
      WHEN lower(a.operator_name) LIKE 'tesla %' THEN ARRAY['tesla_de'] ELSE '{}'::text[] END) required(provider)
    WHERE NOT EXISTS (SELECT FROM nextstop.german_geographic_catalogues receipt
      JOIN nextstop.availability_snapshots snap ON snap.provider_id=receipt.provider_id AND snap.status='active'
        AND snap.german_site_catalog_at=receipt.fetched_at
      WHERE receipt.provider_id=required.provider AND receipt.fetched_at BETWEEN $7::timestamptz-interval '48 hours' AND $7)
  ) AND NOT EXISTS (
    SELECT FROM nextstop.normalized_charging_locations other
    WHERE other.projection_id=$1 AND other.active AND other.source_reference->>'providerId'='${register}'
      AND ${nearEither("other.coordinate")} AND ${sameSiteOperator(operator("a.operator_name"),operator("other.operator_name"))}
      AND (other.operator_name<>a.operator_name OR NOT (${linkedRegisterAddress("a.id","a","other")})
        OR ${closeToSite("other")} IS NOT TRUE
        OR NOT EXISTS (SELECT FROM locations member WHERE member.id=a.id AND member.location_id=other.location_id))
  ) AND NOT EXISTS (
    SELECT FROM quarantined_register_locations claim
    WHERE (claim.coordinate IS NULL OR ${nearEither("claim.coordinate")})
      AND (coalesce(${operator("claim.operator_name")},'') IN ('','unknown','unbekannt')
        OR ${sameSiteOperator(operator("a.operator_name"),operator("claim.operator_name"))}
        OR ${sameSiteOperator(operator("s.operator_name"),operator("claim.operator_name"))})
  ) AND NOT nextstop.register_quarantine_key_conflict($1,ARRAY(
    SELECT DISTINCT k.key FROM jsonb_array_elements(s.points) outlet
    CROSS JOIN LATERAL (VALUES (outlet->>'evseKey'),(outlet#>>'{circleKCabinet,alternate,evseKey}')) k(key)
    WHERE k.key IS NOT NULL))
  AND NOT EXISTS (
    SELECT FROM nextstop.german_site_inventories other WHERE (other.provider_id,other.location_id)<>(s.provider_id,s.location_id)
      AND ${nearEither(point("other"))} AND ${sameSiteOperator(operator("s.operator_name"),operator("other.operator_name"))}
      AND ${equivalentPublisher("other")} IS NOT TRUE
  ) AND NOT EXISTS (
    SELECT FROM nextstop.german_site_claims claim WHERE (claim.provider_id,claim.location_id)<>(s.provider_id,s.location_id)
      AND (claim.coordinate IS NULL OR ${nearEither("claim.coordinate")}) AND (cardinality(claim.operator_names)=0 OR EXISTS (
        SELECT FROM unnest(claim.operator_names) raw(name) WHERE ${sameSiteOperator(operator("a.operator_name"),operator("raw.name"))}
          OR ${sameSiteOperator(operator("s.operator_name"),operator("raw.name"))}))
      AND NOT EXISTS (SELECT FROM nextstop.german_site_inventories corroboration
        WHERE corroboration.provider_id=claim.provider_id AND corroboration.location_id=claim.location_id
          AND ${equivalentPublisher("corroboration")})
  )
)`;

export const matchesGeographicRegisterSQL = `EXISTS (SELECT FROM geographic_anchors a
  WHERE a.id=scope.id AND (a.provider_id,a.location_id)=(s.provider_id,s.location_id)
    AND ${closeToSite("l")}
    AND EXISTS (SELECT FROM (SELECT a.anchor AS location_id,a.register_address AS address,
      a.register_coordinate AS coordinate) anchor WHERE ${linkedRegisterAddress("a.id","anchor","l")}))`;
