import { stableId } from "../domain/stable-id.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { reviewedGermanSites } from "../providers/mobilithek/reviewed-sites.js";

// Only reviewed inventories are eligible. Look them up by the same immutable
// register IDs as the importer. No geographic nearest-neighbour join is used.
export const reviewedSiteParameter = JSON.stringify(reviewedGermanSites.map(site => ({
  id: site.id, relay_location: site.locationId, provider: site.providerId, operator: site.operatorName,
  power: site.powerKW, keys: site.evseKeys, source_keys: site.sourceKeys,
  shared_primary: site.sharedOutlet?.primary.replaceAll("*", ""), shared_secondary: site.sharedOutlet?.secondary.replaceAll("*", ""),
  secondary_watts: site.sharedOutlet?.secondaryWatts,
  address: { postalCode: site.registryPostalCode, city: site.registryCity,
    street: site.registryStreet, houseNumber: site.registryHouseNumber },
  stations: site.registerLocations.map(station => ({
    id: stableId("charging-location", [bundesnetzagenturDescriptor.id, station.sourceRecordId]),
    record: station.sourceRecordId, points: station.pointCount,
    connectors: ["DC Fahrzeugkupplung Typ Combo 2 (CCS)",
      ...(site.sharedOutlet?.registerRecord === station.sourceRecordId ? ["DC CHAdeMO"] : [])]
      .map(sourceValue => ({ sourceValue, maximumPowerKW: site.powerKW })),
    latitude: station.latitude, longitude: station.longitude,
  })),
})));

// The provider keys replace a complete *set* of anonymous points in the
// availability aggregate. No individual register slot is assigned a new ID.
export const reviewedSiteMembershipsSQL = `
site_definitions AS (
  SELECT * FROM jsonb_to_recordset($8::jsonb) AS site(
    id text, relay_location text, provider text, operator text, power integer, keys text[], source_keys text[],
    shared_primary text, shared_secondary text, secondary_watts integer, address jsonb, stations jsonb)
), site_stations AS (
  SELECT locations.id AS candidate_id, site.id AS site_id, station.id AS location_id
  FROM site_definitions site
  CROSS JOIN LATERAL jsonb_to_recordset(site.stations) AS station(
    id uuid, record text, points integer, connectors jsonb, latitude double precision, longitude double precision)
  JOIN locations ON locations.location_id = station.id
  JOIN requested ON requested.id = locations.id AND site.operator = ANY(requested."operatorNames")
  JOIN nextstop.normalized_charging_locations location ON location.projection_id = $1 AND location.location_id = station.id
  JOIN nextstop.normalized_charging_points point ON point.projection_id = $1 AND point.location_id = location.location_id
  WHERE $3 <= site.power AND location.active AND location.operator_name = site.operator
    AND location.address @> site.address
    AND ST_X(location.coordinate::geometry) = station.longitude AND ST_Y(location.coordinate::geometry) = station.latitude
    AND location.source_reference ->> 'providerId' = '${bundesnetzagenturDescriptor.id}'
    AND location.source_reference ->> 'sourceRecordId' = station.record
  GROUP BY locations.id, site.id, station.id, station.record, station.points, station.connectors, site.power
  HAVING count(*) = station.points AND bool_and(
    point.provider_id IS NOT DISTINCT FROM '${bundesnetzagenturDescriptor.id}'
    AND point.source_reference ->> 'sourceRecordId' IS NOT DISTINCT FROM station.record
    AND point.native_identity IS NULL AND point.canonical_evse_identity IS NULL AND point.provider_evse_key IS NULL
    AND point.identity_decision = 'unresolved' AND point.maximum_power_kw = site.power
    AND point.connectors = station.connectors)
), matching_sites AS (
  SELECT station.candidate_id, site.id, site.operator, site.keys, site.provider, site.shared_primary, site.shared_secondary, site.secondary_watts
  FROM site_stations station JOIN site_definitions site ON site.id = station.site_id
  WHERE NOT EXISTS (
    SELECT FROM nextstop.normalized_charging_points other
    WHERE other.projection_id = $1 AND other.canonical_evse_identity = ANY(site.source_keys))
    AND (site.shared_primary IS NULL OR NOT EXISTS (
      SELECT FROM nextstop.normalized_charging_locations other
      WHERE other.projection_id=$1 AND other.active AND other.operator_name=site.operator AND other.address @> site.address
        AND ST_DWithin(other.coordinate, ST_SetSRID(ST_MakePoint(
          (site.stations->0->>'longitude')::float8,(site.stations->0->>'latitude')::float8),4326)::geography,100)
        AND other.source_reference->>'providerId'='${bundesnetzagenturDescriptor.id}'
        AND NOT site.stations @> jsonb_build_array(jsonb_build_object('id',other.location_id))))
  GROUP BY station.candidate_id, site.id, site.operator, site.keys, site.provider, site.stations, site.shared_primary, site.shared_secondary, site.secondary_watts
  HAVING count(*) = jsonb_array_length(site.stations)
), complete_operators AS (
  SELECT s.candidate_id, s.operator FROM matching_sites s
  CROSS JOIN LATERAL unnest(s.keys) AS key
  GROUP BY s.candidate_id, s.operator
  HAVING count(*) = count(DISTINCT key) AND count(*) = (
    SELECT count(*) FROM register_memberships m WHERE m.id = s.candidate_id AND m.operator_name = s.operator)
), complete_sites AS (
  SELECT s.* FROM matching_sites s JOIN complete_operators USING (candidate_id, operator)
), reviewed_memberships AS (
  SELECT m.id, m.charging_point_id, m.operator_name, cable.key AS provider_evse_key, m.live_provider_ids,
    m.evse_key, NULL::text AS site_id, m.alternate_cable_key IS NOT NULL AS shared_connectors, NULL::text AS possible_shared_site,
    cable.primary_key OR m.alternate_qualifies AS qualifying_cable
  FROM register_memberships m
  CROSS JOIN LATERAL (VALUES (m.provider_evse_key, true), (m.alternate_cable_key, false)) cable(key, primary_key)
  WHERE (cable.primary_key OR cable.key IS NOT NULL)
    AND NOT EXISTS (SELECT FROM complete_sites s WHERE s.candidate_id = m.id AND s.operator = m.operator_name)
  UNION ALL
  SELECT s.candidate_id, NULL::uuid, s.operator, reading, ARRAY[s.provider], 'reviewed:' || s.id || ':' || key, s.id,
    key IS NOT DISTINCT FROM s.shared_primary AS shared_connectors, NULL::text AS possible_shared_site,
    reading IS DISTINCT FROM s.shared_secondary OR s.secondary_watts >= $3 * 1000 AS qualifying_cable
  FROM complete_sites s CROSS JOIN LATERAL unnest(s.keys) AS key
  CROSS JOIN LATERAL unnest(CASE WHEN key=s.shared_primary THEN ARRAY[key,s.shared_secondary] ELSE ARRAY[key] END) AS reading
)`;
