import type { PoolClient } from "pg";
import type { GermanLiveProviderId, GermanSingleConnectorPoint, GermanSiteInventory } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { maximumStaticImportAgeMs } from "../providers/mobilithek/site-inventories.js";
import { relayBase } from "../providers/mobilithek/sources.js";
import { normalizedSiteAddress as address, normalizedSiteText as normalize, normalizedSiteOperator as business, sameSiteOperator as sameBusiness } from "./german-site-matching.js";
import { exactGermanPointSQL } from "./point-live-providers.js";

const register = bundesnetzagenturDescriptor.id;
const noIdentity = `point.identity_decision='unresolved' AND point.native_identity IS NULL
  AND point.canonical_evse_identity IS NULL AND point.provider_evse_key IS NULL`;

interface CapacityMatch {
  readonly register_location_ids: string[];
  readonly register_charging_point_ids_to_suppress: string[];
  readonly anchor_location_id: string;
  readonly provider_id: GermanLiveProviderId;
  readonly source_location_id: string;
  readonly source_native_site_id: string;
  readonly source_url: string;
  readonly authority_url: string;
  readonly authority_reviewed_at: Date | null;
  readonly source_observed_at: Date;
  readonly source_fetched_at: Date;
  readonly content_hash: string;
  readonly additional_points: readonly GermanSingleConnectorPoint[];
}

// Use the worker's existing TEMP privilege and its current transaction. A new
// projection has no per-version statistics yet, and jsonb_to_recordset alone
// estimates one qualifying site even with tens of thousands of input records.
export async function readConfirmedSiteCapacities(client: PoolClient, projection: string, asOf: Date,
  reviews: string, sites: readonly GermanSiteInventory[]): Promise<CapacityMatch[]> {
  await client.query(stageCatalogSQL,[asOf,JSON.stringify(sites)]);
  await client.query('CREATE INDEX ON pg_temp.capacity_catalog ("postalCode",street); ANALYZE pg_temp.capacity_catalog');
  await client.query(stageSitesSQL,[asOf,reviews]);
  await client.query('CREATE INDEX ON pg_temp.capacity_sites ("providerId","locationId"); ANALYZE pg_temp.capacity_sites');
  return (await client.query<CapacityMatch>(confirmedSiteCapacitySQL,[projection])).rows;
}

const stageCatalogSQL = `CREATE TEMP TABLE capacity_catalog ON COMMIT DROP AS
  SELECT s.*, ${business('s."operatorName"')} AS business, ${address("s.address")} AS street,
    ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography AS coordinate,
    sha256(convert_to(s.points::text,'UTF8')) AS point_set_hash, ${normalize("s.city")} AS city_name
  FROM jsonb_to_recordset($2::jsonb) AS s("providerId" text,"locationId" text,"nativeSiteId" text,
    "operatorName" text,"postalCode" text,city text,address text,latitude float8,longitude float8,
    points jsonb,"observedAt" timestamptz,"fetchedAt" timestamptz,"sourceUrl" text,"contentHash" text)
  WHERE s."observedAt" BETWEEN $1::timestamptz - ${maximumStaticImportAgeMs} * interval '1 millisecond' AND s."fetchedAt"
    AND s."fetchedAt" <= $1 AND s."sourceUrl"='${relayBase}/ocpi/3.0/locations/' || s."locationId"`;

const directOperatorsSQL = `direct(provider, prefix, owner_names, authority_url) AS (
  -- A CPO publication can also contain a partner-operated site. Require its
  -- own named party on both inventories as well as a shared physical EVSE.
  VALUES ('enbw','DEEBWE',ARRAY['enbw','enbw mobility','enbw energie baden württemberg'],'https://mobilithek.info/offers/907574882292453376'),
         ('ewe_go','DEEWEE',ARRAY['ewe','ewe go'],'https://mobilithek.info/offers/1024264572575293440'),
         ('tesla_de','DETSLE',ARRAY['tsl','tesla','tesla germany'],'https://mobilithek.info/offers/953828817873125376')
)`;

const stageSitesSQL = `CREATE TEMP TABLE capacity_sites ON COMMIT DROP AS
  WITH ${directOperatorsSQL}, reviews AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(provider text, location text, native text,
      "legalOperator" text, "relayOperator" text, address text, postal text, city text, latitude float8, longitude float8,
      "authorityURL" text,"reviewedAt" timestamptz, points jsonb,
      "identifiedRecords" text[], "legacyRecords" text[], "legacyAddress" jsonb, "legacyPower" integer, "legacyConnector" text)
    WHERE r."reviewedAt" <= $1::timestamptz
  )
  SELECT c.*, coalesce(d.authority_url,r."authorityURL") AS authority_url, r."reviewedAt" AS authority_reviewed_at,
    d.owner_names,
    r."legalOperator" AS reviewed_operator, r."identifiedRecords" AS identified_records, r."legacyRecords" AS legacy_records,
    r."legacyAddress" AS legacy_address,
    r."legacyPower" AS legacy_power, r."legacyConnector" AS legacy_connector
  FROM pg_temp.capacity_catalog c LEFT JOIN direct d ON d.provider=c."providerId" AND c.business=ANY(d.owner_names) AND NOT EXISTS
    (SELECT FROM jsonb_array_elements(c.points) p WHERE left(p->>'evseKey',6) IS DISTINCT FROM d.prefix)
  LEFT JOIN reviews r ON (r.provider,r.location,r.native,r."relayOperator",r.address,r.postal,r.city,r.latitude,r.longitude)
    =(c."providerId",c."locationId",c."nativeSiteId",c."operatorName",c.address,c."postalCode",c.city,c.latitude,c.longitude)
    AND c.points @> r.points AND r.points @> c.points AND jsonb_array_length(c.points)=jsonb_array_length(r.points)
  WHERE (d.provider IS NOT NULL OR r.location IS NOT NULL) AND jsonb_array_length(c.points)>0
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(c.points) p WHERE p ? 'connectors')`;

const confirmedSiteCapacitySQL = `
WITH ${directOperatorsSQL}, claims AS MATERIALIZED (
  SELECT c."providerId", c."locationId", p->>'evseKey' AS key,
    c."postalCode",c.street,c.city_name,c.business,c.coordinate,c.point_set_hash
  FROM pg_temp.capacity_catalog c CROSS JOIN LATERAL jsonb_array_elements(c.points) p
), shared_keys AS MATERIALIZED (
  SELECT key, count(*)<>count(DISTINCT "providerId") AS within_publisher,
    count(DISTINCT ("postalCode",street,city_name,point_set_hash))<>1 AS different_inventory,
    array_agg(business ORDER BY "providerId") AS operators,
    array_agg(coordinate ORDER BY "providerId") AS coordinates
  FROM claims GROUP BY key HAVING count(*)>1
), ambiguous_keys AS MATERIALIZED (
  SELECT key FROM shared_keys k
  WHERE CASE WHEN within_publisher OR different_inventory THEN true ELSE EXISTS (
    -- At most one claim per publisher reaches this branch. Compare every pair:
    -- a chain of short distances cannot bridge two reports more than 100 m apart.
    SELECT FROM generate_subscripts(k.operators,1) a(i) CROSS JOIN generate_subscripts(k.operators,1) b(i)
    WHERE a.i<b.i AND (NOT ST_DWithin(k.coordinates[a.i],k.coordinates[b.i],100) OR NOT (
      ${sameBusiness("k.operators[a.i]","k.operators[b.i]")} OR EXISTS (SELECT FROM direct d
        WHERE k.operators[a.i]=ANY(d.owner_names) AND k.operators[b.i]=ANY(d.owner_names))))) END
), disputed AS MATERIALIZED (
  SELECT DISTINCT c."providerId",c."locationId" FROM claims c JOIN ambiguous_keys k USING(key)
  UNION
  SELECT s."providerId",s."locationId" FROM pg_temp.capacity_sites s JOIN pg_temp.capacity_catalog other
    ON other."postalCode"=s."postalCode" AND other.street=s.street
    AND (${sameBusiness("other.business","s.business")} OR other.business=ANY(s.owner_names))
    AND (other."providerId",other."locationId")<>(s."providerId",s."locationId")
    AND (other."providerId"=s."providerId" OR other.points<>s.points OR NOT ST_DWithin(other.coordinate,s.coordinate,100))
), nearby AS MATERIALIZED (
  SELECT s."providerId" AS provider, s."locationId" AS site_id, l.location_id, l.operator_name,
    l.source_reference->>'sourceRecordId' AS record_id,
    l.address->>'postalCode'=s."postalCode" AND ${normalize("l.address->>'city'")}=${normalize("s.city")}
      AND l.address->>'houseNumber'<>'' AND l.address->>'houseNumber'<>'0'
      AND ${address("concat(l.address->>'street',' ',l.address->>'houseNumber')")}=s.street
      AND (s.reviewed_operator IS NULL OR
        (ST_X(l.coordinate::geometry)=s.longitude AND ST_Y(l.coordinate::geometry)=s.latitude)) AS addressed,
    l.source_reference->>'sourceRecordId'=ANY(s.legacy_records) AND l.address @> s.legacy_address
      AND l.address->>'postalCode'=s."postalCode" AND l.address->>'city'=s.city
      AND ST_X(l.coordinate::geometry)=s.longitude AND ST_Y(l.coordinate::geometry)=s.latitude AS legacy
  FROM pg_temp.capacity_sites s
  CROSS JOIN LATERAL (
    -- Probe by geography first even when the new projection is estimated at one row.
    SELECT * FROM nextstop.normalized_charging_locations nearby
    WHERE ST_DWithin(nearby.coordinate,s.coordinate,100) OFFSET 0
  ) l
  WHERE l.projection_id=$1 AND l.active AND l.source_reference->>'providerId'='${register}'
    AND CASE WHEN s.reviewed_operator IS NOT NULL THEN l.operator_name=s.reviewed_operator
        ELSE ${business("l.operator_name")}=ANY(s.owner_names) END
    AND NOT EXISTS (SELECT FROM disputed d WHERE (d."providerId",d."locationId")=(s."providerId",s."locationId"))
), registry AS MATERIALIZED (
  SELECT n.*, point.charging_point_id, point.canonical_evse_identity AS key,
    (${exactGermanPointSQL} AND n.addressed AND (s.identified_records IS NULL OR n.record_id=ANY(s.identified_records))
       AND s.points @> jsonb_build_array(jsonb_build_object(
       'evseKey',point.canonical_evse_identity,'powerKW',point.maximum_power_kw,'connector',point.connectors->0->>'sourceValue')))
      IS TRUE AS identified,
    (${noIdentity} AND ((s.reviewed_operator IS NULL AND n.addressed) OR (n.legacy AND point.maximum_power_kw=s.legacy_power
       AND point.connectors->0->>'sourceValue'=s.legacy_connector))) IS TRUE AS anonymous,
    (point.provider_id='${register}' AND point.source_reference->>'sourceRecordId'=n.record_id
      AND (point.source_reference->>'observedAt')::timestamptz <= least(s."observedAt",s.authority_reviewed_at)
      AND point.connectors=jsonb_build_array(jsonb_build_object('sourceValue',point.connectors->0->>'sourceValue',
        'maximumPowerKW',point.maximum_power_kw))) IS TRUE AS valid_record
  FROM nearby n JOIN pg_temp.capacity_sites s ON (s."providerId",s."locationId")=(n.provider,n.site_id)
  CROSS JOIN LATERAL (SELECT * FROM nextstop.normalized_charging_points p
    WHERE p.projection_id=$1 AND p.location_id=n.location_id OFFSET 0) point
), matched AS MATERIALIZED (
  SELECT provider,site_id, array_agg(DISTINCT location_id ORDER BY location_id) AS register_location_ids,
    (array_agg(location_id ORDER BY location_id) FILTER (WHERE identified))[1] AS anchor_location_id,
    array_agg(charging_point_id ORDER BY charging_point_id) FILTER (WHERE anonymous) AS suppressed,
    array_agg(key) FILTER (WHERE identified) AS keys, array_agg(record_id ORDER BY record_id) AS record_ids
  FROM registry GROUP BY provider,site_id
  HAVING bool_and(valid_record AND (identified OR anonymous)) AND bool_or(identified)
    AND count(DISTINCT operator_name)=1
    AND count(key)=count(DISTINCT key)
), conflicting_locations AS MATERIALIZED (
  SELECT id FROM matched m CROSS JOIN LATERAL unnest(m.register_location_ids) id GROUP BY id HAVING count(*)>1
)
SELECT m.register_location_ids, coalesce(m.suppressed, ARRAY[]::uuid[]) AS register_charging_point_ids_to_suppress,
  m.anchor_location_id, m.provider AS provider_id, m.site_id AS source_location_id, s."nativeSiteId" AS source_native_site_id,
  s."sourceUrl" AS source_url, s."observedAt" AS source_observed_at, s."fetchedAt" AS source_fetched_at,
  s."contentHash" AS content_hash, s.authority_url, s.authority_reviewed_at, extra.points AS additional_points
FROM matched m JOIN pg_temp.capacity_sites s ON (s."providerId",s."locationId")=(m.provider,m.site_id)
CROSS JOIN LATERAL (
  SELECT coalesce(jsonb_agg(p ORDER BY p->>'evseKey'),'[]'::jsonb) AS points
  FROM jsonb_array_elements(s.points) p WHERE NOT (p->>'evseKey'=ANY(m.keys))
) extra
-- Never replace an anonymous register point with an unbound publisher key.
-- Only an identified superset or an identified subset proves the difference.
WHERE ((m.suppressed IS NOT NULL) <> (jsonb_array_length(extra.points)>0))
  AND (s.legacy_records IS NULL OR
    (m.record_ids @> (s.identified_records || s.legacy_records)
     AND cardinality(m.record_ids)=cardinality(s.identified_records)+cardinality(s.legacy_records)))
  AND NOT EXISTS (SELECT FROM conflicting_locations conflict WHERE conflict.id=ANY(m.register_location_ids))
  AND NOT EXISTS (SELECT FROM jsonb_array_elements(s.points) p
    CROSS JOIN LATERAL (SELECT projection_id,location_id FROM nextstop.normalized_charging_points
      WHERE canonical_evse_identity=p->>'evseKey' OFFSET 0) other
    WHERE other.projection_id=$1 AND NOT (other.location_id=ANY(m.register_location_ids)))
ORDER BY m.provider,m.site_id`;
