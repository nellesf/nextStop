import { bdewIssuerDirectoryHash, reviewedGermanIssuers } from "../providers/mobilithek/geographic-issuer.js";
import {
  germanGeographicMatchRadiusMeters,
  germanLiveSiteMatchRadiusMeters,
} from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { viaFreiSources } from "../providers/viafrei/sources.js";
import { normalizedSiteOperator, sameSiteOperator } from "./german-site-matching.js";

const register = bundesnetzagenturDescriptor.id;
const siteRadius = germanLiveSiteMatchRadiusMeters;
const point = (lon: string, lat: string) => `ST_SetSRID(ST_MakePoint(${lon},${lat}),4326)::geography`;

/** A cached source pin is evidence only if the stored JSON contains bounded numeric coordinates. */
export function viaFreiCachedPin(value: string): string {
  const lat = `(${value}->'latitude')`,
    lon = `(${value}->'longitude')`;
  return `(CASE WHEN jsonb_typeof(${lat})='number' AND jsonb_typeof(${lon})='number'
    AND ${lat} BETWEEN '47'::jsonb AND '56'::jsonb AND ${lon} BETWEEN '5'::jsonb AND '16'::jsonb
    THEN ${point(`(${lon})::double precision`, `(${lat})::double precision`)} END)`;
}

// The public register key includes the operator hash and rounded WGS84 coordinates.
// A grouped ViaFrei row may stand for several such pins. Recheck them against the
// active version both on admission and when serving a cached geographic observation.
function distantRegisterPinsSQL(ids: string, projection: string, legalOperator: string): string {
  const pin = point("member.longitude", "member.latitude");
  return `CASE WHEN ${ids} IS NULL THEN true WHEN jsonb_typeof(${ids})='array' THEN EXISTS (
    WITH parsed AS MATERIALIZED (SELECT id,regexp_match(id,'^([0-9]{2}[.][0-9]{6}),([0-9]{1,2}[.][0-9]{6}):([a-f0-9]{12})$') AS fields
      FROM jsonb_array_elements_text(${ids}) AS value(id)),
    members AS MATERIALIZED (SELECT id,fields[1]::numeric AS latitude,fields[2]::numeric AS longitude,fields[3] AS suffix FROM parsed),
    verified AS (SELECT member.id FROM members member WHERE member.latitude BETWEEN 47 AND 56 AND member.longitude BETWEEN 5 AND 16
      AND member.suffix=left(encode(sha256(convert_to(lower(trim(${legalOperator})), 'UTF8')), 'hex'),12)
      AND EXISTS (SELECT FROM nextstop.normalized_charging_locations l WHERE l.projection_id=${projection} AND l.active
        AND l.source_reference->>'providerId'='${register}' AND l.operator_name=${legalOperator} AND ST_DWithin(l.coordinate,${pin},1)
        AND round(ST_Y(l.coordinate::geometry)::numeric,6)=member.latitude AND round(ST_X(l.coordinate::geometry)::numeric,6)=member.longitude)
      AND NOT EXISTS (SELECT FROM pins WHERE ST_DWithin(pins.coordinate,${pin},${siteRadius}))
      AND NOT EXISTS (SELECT FROM nextstop.register_quarantine_locations(${projection}) q WHERE q.latitude IS NOT NULL AND q.longitude IS NOT NULL
        AND ST_DWithin(${point("q.longitude", "q.latitude")},${pin},1)))
    SELECT FROM verified HAVING count(DISTINCT id) BETWEEN 2 AND 256 AND count(DISTINCT id)=(SELECT count(*) FROM parsed)) ELSE false END`;
}

/** With a null pin this is a register preflight. A verified source pin additionally bounds every installation. */
export function viaFreiGeographicSiteSQL(
  projection: string,
  members: string,
  legalOperator: string,
  publisher: string,
  sourcePin: string,
  at: string,
  distantRegisterIds?: string,
  exactPinRadius = String(germanGeographicMatchRadiusMeters),
): string {
  const agrees = (name: string) => {
    const normalized = normalizedSiteOperator(name);
    const dedicated = Object.entries(viaFreiSources)
      .filter(([, source]) => source.labels.length)
      .map(
        ([id, source]) =>
          `(${publisher}='${id}' AND regexp_replace(lower(${name}),'[^[:alnum:]]','','g') IN (${source.labels.map((s) => `'${s}'`).join(",")}))`,
      );
    const sameLegalParty = sameSiteOperator(normalized, normalizedSiteOperator(legalOperator));
    return `(coalesce(${normalized},'') IN ('','unbekannt','unknown') OR ${sameLegalParty}
      OR ${dedicated.join(" OR ")})`;
  };
  const verifiedOtherIssuer = `claim.provider_id='ionity_ecomovement'
    AND claim.issuer_evidence->>'sourceHash' ~ '^[0-9a-f]{64}$'
    AND EXISTS (SELECT FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(claim.issuer_evidence->'evseKeys')='array'
      THEN claim.issuer_evidence->'evseKeys' ELSE '[]'::jsonb END) AS outlet(id)
      HAVING count(*) BETWEEN 1 AND 256 AND count(*)=count(DISTINCT id)
        AND bool_and(id ~ '^[A-Z]{2}[A-Z0-9]{3}E[A-Z0-9]{1,58}$' AND left(id,5)=claim.issuer_evidence->>'code'))
    AND claim.issuer_evidence->>'directoryHash'='${bdewIssuerDirectoryHash}' AND EXISTS (
      SELECT FROM nextstop.german_geographic_catalogues cat JOIN nextstop.availability_snapshots snap
        ON snap.provider_id=cat.provider_id AND snap.status='active' AND snap.german_site_catalog_at=cat.fetched_at
      WHERE cat.provider_id=claim.provider_id AND claim.issuer_evidence->'catalogueUnixSeconds'=to_jsonb(extract(epoch FROM cat.fetched_at)))
    AND (${reviewedGermanIssuers
      .map(
        (issuer) => `(claim.issuer_evidence->>'code'='${issuer.code}'
      AND claim.issuer_evidence->>'legalName'='${issuer.legalName}' AND ${legalOperator} IN (${reviewedGermanIssuers
        .filter((other) => other !== issuer)
        .map((other) => `'${other.legalName}'`)
        .join(",")}))`,
      )
      .join(" OR ")})`;
  const near = (pin: string) =>
    `EXISTS (SELECT FROM pins WHERE ST_DWithin(${pin},pins.coordinate,${siteRadius}))`;
  return `EXISTS (WITH group_locations AS MATERIALIZED (
    SELECT l.location_id,l.coordinate FROM nextstop.normalized_charging_locations l
    WHERE l.projection_id=${projection} AND l.location_id=ANY(${members}) AND l.active AND l.operator_name=${legalOperator}
      AND l.source_reference->>'providerId'='${register}'
  ), pins AS MATERIALIZED (SELECT coordinate FROM group_locations UNION ALL SELECT ${sourcePin} WHERE ${sourcePin} IS NOT NULL),
  keys AS (SELECT array_agg(p.canonical_evse_identity) FILTER (WHERE p.canonical_evse_identity IS NOT NULL) AS ids
    FROM group_locations g JOIN nextstop.normalized_charging_points p ON p.projection_id=${projection} AND p.location_id=g.location_id)
  SELECT FROM keys WHERE (SELECT count(*) FROM group_locations)=cardinality(${members}) AND cardinality(${members})>0
    AND (${sourcePin} IS NULL OR NOT EXISTS (SELECT FROM group_locations g WHERE NOT ST_DWithin(g.coordinate,${sourcePin},${exactPinRadius})))
    AND (keys.ids IS NULL OR NOT nextstop.register_quarantine_key_conflict(${projection},keys.ids))
    ${distantRegisterIds ? `AND (${distantRegisterPinsSQL(distantRegisterIds, projection, legalOperator)})` : ""}
    AND NOT EXISTS (SELECT FROM pins JOIN nextstop.normalized_charging_locations other ON ST_DWithin(other.coordinate,pins.coordinate,${siteRadius})
      WHERE other.projection_id=${projection} AND other.source_reference->>'providerId'='${register}'
        AND other.location_id<>ALL(${members}) AND ${agrees("other.operator_name")})
    AND NOT EXISTS (SELECT FROM nextstop.register_quarantine_locations(${projection}) rejected WHERE ${agrees("rejected.operator_name")}
      AND (rejected.latitude IS NULL OR rejected.longitude IS NULL OR ${near(point("rejected.longitude", "rejected.latitude"))}))
    AND NOT EXISTS (SELECT FROM (VALUES ('ionity_ecomovement'),('chargecloud')) required(id) WHERE NOT EXISTS (
      SELECT FROM nextstop.german_geographic_catalogues cat JOIN nextstop.availability_snapshots snap
        ON snap.provider_id=cat.provider_id AND snap.status='active' AND snap.german_site_catalog_at=cat.fetched_at
      WHERE cat.provider_id=required.id AND cat.fetched_at BETWEEN ${at}::timestamptz-interval '48 hours' AND ${at}))
    AND NOT EXISTS (SELECT FROM pins JOIN nextstop.german_site_inventories other ON ST_DWithin(${point("other.longitude", "other.latitude")},pins.coordinate,${siteRadius})
      WHERE ${agrees("other.operator_name")})
    AND NOT EXISTS (SELECT FROM pins JOIN nextstop.german_site_claims claim ON ST_DWithin(claim.coordinate,pins.coordinate,${siteRadius})
      WHERE cardinality(claim.operator_names)=0 OR EXISTS (SELECT FROM unnest(claim.operator_names) AS party(name) WHERE ${agrees("party.name")}))
    -- A partial brand remains ambiguous unless all original EVSE IDs and both publisher fields identify another legal issuer.
    AND NOT EXISTS (SELECT FROM nextstop.german_site_claims claim WHERE claim.coordinate IS NULL AND (${verifiedOtherIssuer}) IS NOT TRUE
      AND (cardinality(claim.operator_names)=0 OR EXISTS (SELECT FROM unnest(claim.operator_names) AS party(name) WHERE ${agrees("party.name")}))) )`;
}
