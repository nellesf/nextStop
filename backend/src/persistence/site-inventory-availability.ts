import { qualifiedInventorySQL } from "./qualified-inventory.js";
import { motorwayInventorySQL } from "./motorway-site-availability.js";
import { germanLiveProviderIds, germanLiveSiteMatchRadiusMeters, unconfirmedCatalogueRetrySeconds } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { germanRetailBrands, sharedRetailBrands } from "../providers/mobilithek/german-retail-brands.js";

import { normalizedSiteAddress, normalizedSiteText as normalized, normalizedSiteOperator as operator, sameSiteOperator as sameOperator } from "./german-site-matching.js";
import { exactGermanPointSQL } from "./point-live-providers.js";
import { geographicSiteAnchorsSQL, matchesGeographicRegisterSQL, equivalentPublisher } from "./geographic-site-availability.js";
import { formerEweIdSQL, formerEweInventorySQL } from "./ewe-site-availability.js";
import { formerMbltyIdSQL, formerMbltyInventorySQL } from "./mblty-inventory-availability.js";
import { shellCabinetIdSQL, shellCabinetProofSQL } from "./shell-cabinet-availability.js";
import { circleKCabinetProofSQL, circleKCabinetSerialSQL } from "./circle-k-cabinet-availability.js";
import { plenitudeCablesSQL } from "./plenitude-cable-availability.js";

const register = bundesnetzagenturDescriptor.id;
const providers = germanLiveProviderIds.map(id => `'${id}'`).join(", ");
// A verified brand inventory keeps its source-native site ID. Restrict its new legal-name
// association to the exact register party, while preserving the previous raw-brand matching.
const availabilityOperatorMatch = (location: string, site: string) => {
  const raw = operator(`${location}.operator_name`);
  const brandCases = germanRetailBrands.map(({ brand, legalOperator, registerDisplayName }) =>
    `WHEN ${site}.provider_id='ionity_ecomovement' AND ${site}.operator_name='${legalOperator}'
      AND ${site}.native_site_id LIKE '${brand}-_%' THEN ((${location}.operator_name='${legalOperator}'
      ${registerDisplayName ? `AND lower(trim(${location}.name))='${registerDisplayName.toLowerCase()}'` : ""})
      ${sharedRetailBrands.includes(brand) ? "" : `OR ${sameOperator(raw, `'${brand.toLowerCase()}'`)}`})`);
  const unverifiedSharedBrand = sharedRetailBrands.map(brand =>
    `WHEN ${site}.provider_id='ionity_ecomovement' AND ${site}.operator_name='${brand}' THEN FALSE`);
  return `(CASE ${brandCases.join(" ")} ${unverifiedSharedBrand.join(" ")} ELSE ${sameOperator(raw, operator(`${site}.operator_name`))} END)`;
};
const address = (location: string) => normalizedSiteAddress(`${location}.address->>'street' || ' ' || (${location}.address->>'houseNumber')`);
const sameTown = (location: string, site: string) => `(${location}.address->>'postalCode' = ${site}.postal_code
  AND ${normalized(`${location}.address->>'city'`)} = ${normalized(`${site}.city`)})`;
const addressMatches = (location: string, site: string) => `(${sameTown(location, site)}
  AND ${location}.address->>'houseNumber' NOT IN ('','0')
  AND ${address(location)} = ${normalizedSiteAddress(`${site}.address`)})`;
const withinSite = (location: string, site: string) => `ST_DWithin(${location}.coordinate,
  ST_SetSRID(ST_MakePoint(${site}.longitude,${site}.latitude),4326)::geography,${germanLiveSiteMatchRadiusMeters})`;
const siteWords = (sql: string) => `' ' || trim(regexp_replace(lower(${sql}), '[^[:alnum:]]+', ' ', 'g')) || ' '`;
const matchesAnchoredName = (location: string) => `EXISTS (SELECT FROM named_site_anchors a
  WHERE a.id=scope.id AND (a.provider_id,a.location_id)=(s.provider_id,s.location_id)
    AND (${location}.location_id=ANY(a.anchor_locations) OR (${sameTown(location,"s")}
      AND ${location}.address->>'houseNumber'='0' AND ${normalized(`${location}.address->>'street'`)}=a.name)))`;

// A power filter qualifies an EVSE when at least one of its connectors reaches the
// requested power. Keep the whole connector set and the standards reaching its
// maximum separate so a lower-rated second cable cannot establish that maximum.
const connectorProfile = (connectors: string, maximumKW: string) => `SELECT
  array_agg(plug->>'sourceValue' ORDER BY plug->>'sourceValue') AS standards,
  array_agg(plug->>'sourceValue') FILTER (WHERE plug->'maximumPowerKW'=to_jsonb(${maximumKW})) AS strongest,
  count(*)>0 AND count(*)=count(DISTINCT plug->>'sourceValue') AND bool_and((
    jsonb_typeof(plug->'sourceValue')='string' AND plug->>'sourceValue'<>''
    AND jsonb_typeof(plug->'maximumPowerKW')='number' AND plug->'maximumPowerKW'>'0'::jsonb
    AND plug->'maximumPowerKW'<=to_jsonb(${maximumKW})) IS TRUE) AS valid
  FROM jsonb_array_elements(${connectors}) plug`;

// Signed requests identify candidate membership. Use the complete, locally held
// operator site for proof, including installations below the requested power.
// The replacement associates sets of points, never individual anonymous slots.
export const siteInventoryMembershipsSQL = `
pending_site_locations AS MATERIALIZED (
  SELECT DISTINCT m.id, l.location_id, l.operator_name, l.name, l.address, l.coordinate
  FROM reviewed_memberships m
  JOIN requested r ON r.id=m.id AND m.operator_name=ANY(r."operatorNames")
  JOIN nextstop.normalized_charging_points p ON p.projection_id=$1 AND p.charging_point_id=m.charging_point_id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=p.projection_id AND l.location_id=p.location_id
  WHERE $9 AND p.provider_id='${register}' AND (
      (p.identity_decision='unresolved' AND (p.native_identity IS NULL OR
        (l.operator_name='Circle K Deutschland GmbH' AND ${circleKCabinetSerialSQL("p")}) OR
        (l.operator_name='Shell Deutschland GmbH' AND ${shellCabinetIdSQL("p")}))) OR
      (l.operator_name='Tank & Rast Entwicklungsgesellschaft mbH' AND ${formerMbltyIdSQL("p")}) OR
      (l.operator_name='EWE Go GmbH' AND ${formerEweIdSQL("p")}))
    AND l.active AND l.source_reference->>'providerId'='${register}'
    AND l.address->>'postalCode' ~ '^[0-9]{5}$'
), named_site_anchors AS MATERIALIZED (
  -- Motorway sites can list the service area's name as the street and 0 as its house number.
  -- Bind that name to two independent, exactly identified points in this signed candidate.
  SELECT pending.id, pending.location_id AS pending_location, s.provider_id, s.location_id,
    ${normalized("l.name")} AS name, array_agg(DISTINCT l.location_id) AS anchor_locations
  FROM pending_site_locations pending JOIN locations member ON member.id=pending.id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=member.location_id
  JOIN nextstop.normalized_charging_points point ON point.projection_id=$1 AND point.location_id=l.location_id
  JOIN nextstop.german_site_inventories s ON s.points @> jsonb_build_array(jsonb_build_object('evseKey',point.canonical_evse_identity))
  WHERE pending.address->>'houseNumber'='0' AND l.active AND l.source_reference->>'providerId'='${register}'
    AND l.operator_name=pending.operator_name AND ${availabilityOperatorMatch("l","s")}
    AND l.address->>'houseNumber' NOT IN ('','0') AND point.provider_id='${register}' AND ${exactGermanPointSQL}
    AND point.source_reference->>'sourceRecordId'=l.source_reference->>'sourceRecordId'
    AND ${normalized("l.name")}=${normalized("pending.address->>'street'")}
    AND ${normalized("l.name")}<>${normalized("l.operator_name")}
    AND strpos(${siteWords("s.address")},${siteWords("l.name")})>0
    AND ${sameTown("l","s")} AND ${sameTown("pending","s")} AND ${withinSite("l","s")} AND ${withinSite("pending","s")}
    AND NOT EXISTS (SELECT FROM nextstop.german_site_inventories other
      WHERE (other.provider_id,other.location_id)<>(s.provider_id,s.location_id)
        AND other.postal_code=s.postal_code AND ${withinSite("pending","other")}
        AND ${availabilityOperatorMatch("l","other")}
        AND (other.provider_id=s.provider_id OR NOT (s.points @> other.points AND other.points @> s.points)))
  GROUP BY pending.id,pending.location_id,s.provider_id,s.location_id,${normalized("l.name")}
  HAVING count(DISTINCT point.canonical_evse_identity)>=2
), ${geographicSiteAnchorsSQL}, unresolved_locations AS MATERIALIZED (
  SELECT p.* FROM pending_site_locations p WHERE p.address->>'houseNumber'<>'0' OR
    EXISTS (SELECT FROM named_site_anchors a WHERE a.id=p.id AND a.pending_location=p.location_id) OR
    EXISTS (SELECT FROM geographic_anchors a WHERE a.id=p.id AND a.anchor=p.location_id)
), inventory_matches AS MATERIALIZED (
  SELECT a.id, a.location_id AS anchor, a.operator_name, s.provider_id, s.location_id, s.points,
    geo.anchor IS NOT NULL AS geographic
  FROM unresolved_locations a JOIN nextstop.german_site_inventories s
    ON s.postal_code=a.address->>'postalCode'
    AND ${withinSite("a","s")}
    AND ${availabilityOperatorMatch("a","s")}
  LEFT JOIN geographic_anchors geo ON geo.id=a.id AND geo.anchor=a.location_id
    AND (geo.provider_id,geo.location_id)=(s.provider_id,s.location_id)
  JOIN nextstop.availability_snapshots active ON active.provider_id=s.provider_id AND active.status='active'
  WHERE (${addressMatches("a","s")} OR geo.anchor IS NOT NULL OR EXISTS (SELECT FROM named_site_anchors n
    WHERE n.id=a.id AND n.pending_location=a.location_id AND (n.provider_id,n.location_id)=(s.provider_id,s.location_id)))
    AND s.fetched_at BETWEEN $7::timestamptz - interval '48 hours' AND $7
    AND s.observed_at BETWEEN $7::timestamptz - interval '48 hours' AND s.fetched_at
    AND active.german_site_catalog_at BETWEEN s.fetched_at AND $7
), unique_sites AS (
  SELECT m.id, m.operator_name, m.provider_id, m.location_id, bool_or(m.geographic) AS geographic FROM inventory_matches m
  GROUP BY m.id, m.operator_name, m.provider_id, m.location_id
  HAVING bool_and(NOT EXISTS (SELECT FROM inventory_matches other WHERE other.id=m.id AND other.anchor=m.anchor
    AND ((other.provider_id=m.provider_id AND other.location_id<>m.location_id)
      OR NOT (other.points @> m.points AND m.points @> other.points))))
), matched_inventories AS MATERIALIZED (
  SELECT scope.id, scope.operator_name, s.provider_id, s.location_id, s.points, s.latitude, s.longitude,
    registry.point_ids, registry.former_ewe
  FROM unique_sites scope JOIN nextstop.german_site_inventories s USING (provider_id,location_id)
  CROSS JOIN LATERAL (
    WITH upstream AS MATERIALIZED (
      SELECT e."evseKey", e."powerKW", profile.*
      FROM jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer,connector text,connectors jsonb)
      CROSS JOIN LATERAL (${connectorProfile(`coalesce(e.connectors,
        jsonb_build_array(jsonb_build_object('sourceValue',e.connector,'maximumPowerKW',e."powerKW")))`, 'e."powerKW"')}) profile
    ), nearby AS MATERIALIZED (
      -- Probe the 200 m GiST index first. Combining it with a bitmap of every
      -- installation in the active projection costs more than filtering the few neighbours.
      SELECT l.projection_id,l.location_id,l.active,l.source_reference,l.address,l.operator_name,l.name,l.coordinate
      FROM nextstop.normalized_charging_locations l WHERE ${withinSite("l","s")}
    ), registry AS (
      SELECT p.*, profile.*, l.operator_name, ${availabilityOperatorMatch("l","s")} AS verified_operator, EXISTS (
        SELECT FROM locations member WHERE member.id=scope.id AND member.location_id=l.location_id) AS member
      FROM nearby l JOIN nextstop.normalized_charging_points p
        ON p.projection_id=l.projection_id AND p.location_id=l.location_id
      CROSS JOIN LATERAL (${connectorProfile("p.connectors", "p.maximum_power_kw")}) profile
      WHERE l.projection_id=$1 AND l.active AND l.source_reference->>'providerId'='${register}'
        AND (${addressMatches("l","s")} OR ${matchesAnchoredName("l")} OR (scope.geographic AND ${matchesGeographicRegisterSQL}))
        AND (l.operator_name=scope.operator_name OR ${availabilityOperatorMatch("l","s")})
    ), ${formerMbltyInventorySQL}, ${formerEweInventorySQL}
    SELECT array_agg(p.charging_point_id) AS point_ids, (SELECT verified FROM former_ewe_site) AS former_ewe
    FROM registry p
    HAVING CASE WHEN s.points->0 ? 'shellCabinet' AND bool_or(${shellCabinetIdSQL("p")}) THEN ${shellCabinetProofSQL}
      WHEN s.points->0 ? 'circleKCabinet' AND
      (NOT (s.points->0 ? 'connector') OR bool_or(${circleKCabinetSerialSQL("p")})) THEN ${circleKCabinetProofSQL}
      ELSE array_agg(jsonb_build_array(p.maximum_power_kw,p.standards) ORDER BY p.maximum_power_kw,p.standards)
      = (SELECT array_agg(jsonb_build_array(u."powerKW",u.standards) ORDER BY u."powerKW",u.standards)
         FROM upstream u HAVING count(*)=count(DISTINCT u."evseKey") AND bool_and(u.valid AND u.strongest IS NOT NULL))
      AND count(p.canonical_evse_identity)=count(DISTINCT p.canonical_evse_identity)
      AND bool_and((p.valid AND p.strongest IS NOT NULL AND p.member AND p.verified_operator AND p.operator_name=scope.operator_name
        AND p.provider_id='${register}' AND (
          (p.identity_decision='exact' AND p.canonical_evse_identity=p.provider_evse_key AND EXISTS (
            SELECT FROM upstream u WHERE u."evseKey"=p.provider_evse_key AND u."powerKW"=p.maximum_power_kw
              AND u.standards=p.standards AND u.strongest && p.strongest))
          OR (p.identity_decision='unresolved' AND p.native_identity IS NULL AND p.provider_evse_key IS NULL
            AND p.canonical_evse_identity IS NULL AND NOT EXISTS (
              SELECT FROM upstream u WHERE u."powerKW"=p.maximum_power_kw AND u.standards=p.standards
                AND NOT (u.strongest && p.strongest) AND NOT EXISTS (
                  -- An exact identity already assigns this source outlet to another register EVSE.
                  SELECT FROM registry pinned WHERE pinned.identity_decision='exact'
                    AND pinned.canonical_evse_identity=u."evseKey" AND pinned.provider_evse_key=u."evseKey")))
          OR (SELECT verified FROM former_mblty_ids) OR (SELECT verified FROM former_ewe_site))) IS TRUE) END
  ) registry
  WHERE NOT EXISTS (
    SELECT FROM locations member JOIN nextstop.normalized_charging_locations l
      ON l.projection_id=$1 AND l.location_id=member.location_id
    WHERE member.id=scope.id AND l.active AND l.operator_name=scope.operator_name
      AND (${addressMatches("l","s")} OR ${matchesAnchoredName("l")}) AND NOT ${withinSite("l","s")})
), ${motorwayInventorySQL}, group_scopes AS MATERIALIZED (
  SELECT id,operator_name,provider_id,location_id,own_ids FROM motorway_matches WHERE neighbour
  UNION ALL
  SELECT scope.id,scope.operator_name,s.provider_id,s.location_id,
    ARRAY(SELECT l.location_id FROM nextstop.normalized_charging_locations l
      WHERE l.projection_id=$1 AND l.active AND l.operator_name=scope.operator_name
        AND (${addressMatches("l","s")} OR (scope.geographic AND ${matchesGeographicRegisterSQL}))
        AND ${withinSite("l","s")})
  FROM unique_sites scope JOIN nextstop.german_site_inventories s USING (provider_id,location_id)
  WHERE NOT EXISTS (SELECT FROM locations member JOIN nextstop.normalized_charging_locations l
    ON l.projection_id=$1 AND l.location_id=member.location_id AND l.active
    WHERE member.id=scope.id AND l.operator_name=scope.operator_name AND ${availabilityOperatorMatch("l","s")} IS NOT TRUE)
    AND NOT EXISTS (SELECT FROM motorway_pairs paired WHERE paired.id=scope.id AND paired.operator_name=scope.operator_name)
    AND NOT EXISTS (SELECT FROM matched_inventories m WHERE m.id=scope.id AND m.operator_name=scope.operator_name)
), ${qualifiedInventorySQL}, inventory_proposals AS (
  SELECT id,operator_name,provider_id,location_id,points,latitude,longitude,point_ids,former_ewe FROM qualified_inventories
  UNION ALL
  SELECT s.* FROM matched_inventories s WHERE NOT EXISTS (
    SELECT FROM motorway_pairs paired WHERE paired.id=s.id AND paired.operator_name=s.operator_name)
), verified_inventories AS MATERIALIZED (
  SELECT id,operator_name,provider_id,location_id,points,latitude,longitude,point_ids,former_ewe
  FROM motorway_matches WHERE NOT neighbour
  UNION ALL
  SELECT s.* FROM inventory_proposals s WHERE NOT EXISTS (
    SELECT FROM jsonb_to_recordset(s.points) AS point("evseKey" text, "circleKCabinet" jsonb)
    CROSS JOIN LATERAL (VALUES (point."evseKey"),(point."circleKCabinet"#>>'{alternate,evseKey}')) e("evseKey")
    WHERE e."evseKey" IS NOT NULL AND (EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
      AND p.canonical_evse_identity=e."evseKey" AND NOT (p.charging_point_id=ANY(s.point_ids)))
    OR EXISTS (
      -- Fetch *all* claims from the EVSE-key GIN index before excluding this site.
      -- Otherwise PostgreSQL can scan the national catalogue once per outlet to
      -- try to find the first conflicting owner, particularly when none exists.
      WITH owners AS MATERIALIZED (
        SELECT owner.provider_id,owner.location_id FROM nextstop.german_site_inventories owner
        WHERE owner.points @> jsonb_build_array(jsonb_build_object('evseKey',e."evseKey"))
          OR (left(e."evseKey",6)='DECKEE' AND owner.points @> jsonb_build_array(jsonb_build_object(
            'circleKCabinet',jsonb_build_object('alternate',jsonb_build_object('evseKey',e."evseKey")))))
      ) SELECT FROM owners owner WHERE (owner.provider_id,owner.location_id)<>(s.provider_id,s.location_id)
        AND NOT (s.former_ewe IS TRUE AND EXISTS (SELECT FROM nextstop.german_site_inventories mirror
          WHERE (mirror.provider_id,mirror.location_id)=(owner.provider_id,owner.location_id)
            AND ${sameOperator(operator("s.operator_name"),operator("mirror.operator_name"))}
            AND ${equivalentPublisher("mirror")}))
        AND NOT EXISTS (SELECT FROM matched_inventories same_site
          WHERE same_site.id=s.id AND same_site.operator_name=s.operator_name
            AND same_site.provider_id=owner.provider_id AND same_site.location_id=owner.location_id
            AND same_site.provider_id<>s.provider_id AND same_site.point_ids @> s.point_ids AND s.point_ids @> same_site.point_ids
            AND same_site.points @> s.points AND s.points @> same_site.points))))
), ${plenitudeCablesSQL}, memberships AS (
  SELECT m.*, (m.shared_connectors AND m.site_id IS NULL) AS catalog_match FROM reviewed_memberships m WHERE NOT EXISTS (
    SELECT FROM plenitude_matches p WHERE p.id=m.id AND p.charging_point_id=m.charging_point_id)
    AND NOT EXISTS (
    SELECT FROM verified_inventories s WHERE s.id=m.id AND m.charging_point_id=ANY(s.point_ids))
  UNION ALL
  SELECT s.id,NULL::uuid,s.operator_name,reading.key,ARRAY[s.provider_id],
    'canonical:' || e."evseKey",NULL::text,e."circleKCabinet"->'alternate' IS NOT NULL,
    CASE WHEN e."circleKCabinet"->'alternate' IS NOT NULL AND reading.key=e."evseKey"
      THEN concat('cabinet:',s.provider_id,':',s.location_id,':',e."circleKCabinet"->>'id') END,
    reading.key=e."evseKey" OR e."circleKCabinet"#>'{alternate,powerKW}' >= to_jsonb($3::integer),true
  FROM verified_inventories s CROSS JOIN LATERAL jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer,"circleKCabinet" jsonb)
  CROSS JOIN LATERAL (VALUES (e."evseKey"), (e."circleKCabinet"#>>'{alternate,evseKey}')) reading(key)
  WHERE e."powerKW" >= $3 AND reading.key IS NOT NULL
  UNION ALL
  SELECT p.id,p.charging_point_id,p.operator_name,cable->>'evseKey',ARRAY['ionity_ecomovement'],p.evse_key,
    NULL::text,jsonb_array_length(p.keys)>1,NULL::text,cable->'powerKW' >= to_jsonb($3::integer),true
  FROM plenitude_matches p CROSS JOIN LATERAL jsonb_array_elements(p.points) cable
  WHERE p.keys ? (cable->>'evseKey')
)`;

export const legacyCatalogueDemandSQL = `due_catalogs AS (
  SELECT provider FROM unnest(ARRAY[${providers}]) AS source(provider)
  WHERE NOT EXISTS (
    SELECT FROM nextstop.availability_snapshots current WHERE current.provider_id=source.provider
      AND current.status='active' AND current.german_site_catalog_at BETWEEN $7::timestamptz - interval '24 hours' AND $7
      -- Older workers also set the timestamp when the catalogue failed. A
      -- verified empty directory has a receipt. A failed one has neither.
      AND (current.german_site_catalog_at > $7::timestamptz - interval '${unconfirmedCatalogueRetrySeconds} seconds'
        OR EXISTS (SELECT FROM nextstop.german_site_inventories inv WHERE inv.provider_id=current.provider_id)
        OR EXISTS (SELECT FROM nextstop.german_geographic_catalogues receipt
          WHERE receipt.provider_id=current.provider_id AND receipt.fetched_at=current.german_site_catalog_at))
      AND (current.provider_id<>'ionity_ecomovement' OR EXISTS (
        SELECT FROM nextstop.availability_observations baseline WHERE baseline.snapshot_id=current.id
          AND baseline.source_reference ? 'relayEVSEUid')))
), catalog_refresh AS (
  -- Keep demand attached to the original selection until the ViaFrei exclusions.
  -- Shared catalogues can discover new operators. A dedicated feed needs its
  -- own operator or existing local inventory evidence. This only schedules a
  -- refresh, never a match or a change to the EVSE conflict checks above.
  SELECT l.id,l.location_id,l.operator_name,source.provider
  FROM unresolved_locations l CROSS JOIN due_catalogs source
  WHERE source.provider='ionity_ecomovement' OR (
    l.operator_name<>'Circle K Deutschland GmbH' AND (l.operator_name<>'Tank & Rast Entwicklungsgesellschaft mbH' OR
      EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1 AND p.location_id=l.location_id
        AND p.identity_decision='unresolved' AND p.native_identity IS NULL))
    AND (source.provider='chargecloud' OR source.provider=CASE split_part(${operator("l.operator_name")},' ',1)
      WHEN 'enbw' THEN 'enbw' WHEN 'ebw' THEN 'enbw' WHEN 'ewe' THEN 'ewe_go'
      WHEN 'tesla' THEN 'tesla_de' WHEN 'tsl' THEN 'tesla_de' END
      OR EXISTS (SELECT FROM inventory_matches m WHERE m.id=l.id AND m.anchor=l.location_id
        AND m.provider_id=source.provider)))
  UNION ALL
  SELECT p.id,NULL::uuid,p.operator_name,source.provider
  FROM plenitude_points p JOIN due_catalogs source ON source.provider='ionity_ecomovement'
)`;
