import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteAddress, normalizedSiteOperator as operator, normalizedSiteText, sameSiteOperator } from "./german-site-matching.js";
import { quarantinedRegisterKeySQL, quarantinedRegisterLocationsSQL } from "./register-quarantine-claims.js";

const point = (site: string) => `ST_SetSRID(ST_MakePoint(${site}.longitude,${site}.latitude),4326)::geography`;
const close = (left: string, right: string, meters: number) => `ST_DWithin(${left},${right},${meters})`;
const nearEither = (coordinate: string) => `(${close(coordinate,point("s"),germanLiveSiteMatchRadiusMeters)}
  OR ${close(coordinate,"a.coordinate",germanLiveSiteMatchRadiusMeters)})`;
const civicAddress = (address: string) => normalizedSiteAddress(`coalesce(${address}->>'street','') || ' ' || coalesce(${address}->>'houseNumber','')`);
const sameRegisterAddress = (a: string, b: string) => `(${a}->>'postalCode'=${b}->>'postalCode'
  AND ${normalizedSiteText(`${a}->>'city'`)} IS NOT DISTINCT FROM ${normalizedSiteText(`${b}->>'city'`)}
  AND ${civicAddress(a)}=${civicAddress(b)})`;
const register = bundesnetzagenturDescriptor.id;
const equivalentPublisher = (alias: string) => `(${alias}.provider_id<>s.provider_id AND
  ${close(point(alias),point("s"),germanGeographicMatchRadiusMeters)} AND
  ${alias}.points @> s.points AND s.points @> ${alias}.points AND ${alias}.geographic_unique)`;
const legalName = (column: string) => `regexp_replace(${operator(column)}, ' (deutschland|germany)$', '')`;

// The two publishers use short legal codes in every German OCPI location. Bind
// those labels to the dedicated feed and every EVSE issuer before using them
// as evidence for an otherwise differently addressed register installation.
const dedicatedParty = `EXISTS (SELECT FROM (VALUES
  ('ewe_go','DE*EWE','DEEWEE','EWE Go GmbH'),
  ('enbw','ENBW','DEEBWE','EnBW mobility+ AG und Co.KG')
) party(provider,label,issuer,registered) WHERE s.provider_id=party.provider AND
    s.operator_name=party.label AND a.operator_name=party.registered AND NOT EXISTS
    (SELECT FROM jsonb_array_elements(s.points) outlet WHERE left(outlet->>'evseKey',6) IS DISTINCT FROM party.issuer))`;

// Bind the proof to both map pins. A neighbouring operator site can have a different
// address, municipality or postal code. Rejected raw locations also count as competitors.
export const geographicSiteAnchorsSQL = `${quarantinedRegisterLocationsSQL}, geographic_anchors AS MATERIALIZED (
  SELECT a.id,a.location_id AS anchor,a.address AS register_address,s.provider_id,s.location_id
  FROM pending_site_locations a JOIN nextstop.german_site_inventories s
    ON s.geographic_unique AND s.postal_code=a.address->>'postalCode'
    AND ${close("a.coordinate",point("s"),germanGeographicMatchRadiusMeters)}
    AND (${legalName("a.operator_name")}=${legalName("s.operator_name")} OR ${dedicatedParty})
    AND ${operator("s.operator_name")} NOT IN ('','unknown','unbekannt')
  WHERE (${normalizedSiteText("a.address->>'city'")}=${normalizedSiteText("s.city")}
    AND a.address->>'houseNumber' NOT IN ('','0') AND
    ${normalizedSiteAddress("(a.address->>'street') || ' ' || (a.address->>'houseNumber')")}=${normalizedSiteAddress("s.address")}) IS NOT TRUE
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
      AND (other.operator_name<>a.operator_name OR NOT (${sameRegisterAddress("a.address","other.address")})
        OR NOT ${close("other.coordinate",point("s"),germanGeographicMatchRadiusMeters)}
        OR NOT EXISTS (SELECT FROM locations member WHERE member.id=a.id AND member.location_id=other.location_id))
  ) AND NOT EXISTS (
    SELECT FROM quarantined_register_locations claim
    WHERE (claim.coordinate IS NULL OR ${nearEither("claim.coordinate")})
      AND (coalesce(${operator("claim.operator_name")},'') IN ('','unknown','unbekannt')
        OR ${sameSiteOperator(operator("a.operator_name"),operator("claim.operator_name"))}
        OR ${sameSiteOperator(operator("s.operator_name"),operator("claim.operator_name"))})
  ) AND NOT ${quarantinedRegisterKeySQL("$1", key => `(s.points @> jsonb_build_array(jsonb_build_object('evseKey',${key}))
    OR s.points @> jsonb_build_array(jsonb_build_object('circleKCabinet',jsonb_build_object('alternate',jsonb_build_object('evseKey',${key})))))`)}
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
    AND ${close("l.coordinate",point("s"),germanGeographicMatchRadiusMeters)}
    AND ${sameRegisterAddress("a.register_address","l.address")})`;
