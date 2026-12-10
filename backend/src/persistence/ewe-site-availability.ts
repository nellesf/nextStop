import { normalizedSiteAddress, normalizedSiteText } from "./german-site-matching.js";

// These two published identifier series have no known outlet-to-outlet crosswalk.
// Only the entire EWE operator inventory may inherit the counts from its dedicated feed.
export const formerEweIdSQL = (p: string) => `(${p}.identity_decision='exact'
  AND ${p}.native_identity ~ '^DE[*]2GO[*]EMCD[0-9]{4}[*]([1-9][A-D][*])?[1-9][0-9]?$'
  AND replace(${p}.native_identity,'*','')=${p}.canonical_evse_identity
  AND ${p}.canonical_evse_identity=${p}.provider_evse_key)`;

export const ewePartySQL = (location: string, site: string) => `(${location}.operator_name='EWE Go GmbH'
  AND ${site}.provider_id='ewe_go' AND ${site}.operator_name='DE*EWE')`;

export const formerEweInventorySQL = `former_ewe_site AS MATERIALIZED (
  SELECT count(*)>0 AND count(*)=count(DISTINCT r.canonical_evse_identity)
    AND NOT nextstop.register_quarantine_key_conflict($1,array_agg(r.canonical_evse_identity))
    AND NOT EXISTS (SELECT FROM upstream u WHERE (u."evseKey" ~ '^DEEWEE[0-9]{6}S[0-9]{4}$') IS NOT TRUE)
    AND bool_and((
      ${formerEweIdSQL("r")} AND r.maximum_power_kw >= $3
      AND EXISTS (SELECT FROM geographic_anchors a WHERE a.id=scope.id AND a.anchor=r.location_id
        AND (a.provider_id,a.location_id)=(s.provider_id,s.location_id)
        AND a.register_address->>'houseNumber' NOT IN ('','0')
        AND ${normalizedSiteText("a.register_address->>'city'")}=${normalizedSiteText("s.city")}
        AND ${normalizedSiteAddress("(a.register_address->>'street') || ' ' || (a.register_address->>'houseNumber')")}=${normalizedSiteAddress("s.address")})
      -- The retired issuer has no individual crosswalk. Every source outlet in the same
      -- connector/power group must share at least one maximum-rated standard with this EVSE.
      AND NOT EXISTS (SELECT FROM upstream u WHERE u."powerKW"=r.maximum_power_kw
        AND u.standards=r.standards AND NOT (u.strongest && r.strongest))
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points other WHERE other.projection_id=$1
        AND other.canonical_evse_identity=r.canonical_evse_identity AND other.charging_point_id<>r.charging_point_id)
      AND NOT EXISTS (SELECT FROM nextstop.german_site_inventories owner
        WHERE owner.points @> jsonb_build_array(jsonb_build_object('evseKey',r.canonical_evse_identity)))
      AND NOT EXISTS (SELECT FROM nextstop.availability_snapshots snap JOIN nextstop.availability_observations claim
        ON claim.snapshot_id=snap.id AND claim.provider_evse_key=r.canonical_evse_identity WHERE snap.status='active')
    ) IS TRUE) AS verified FROM registry r WHERE scope.geographic AND ${ewePartySQL("scope","s")}
)`;
