import { germanGeographicMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteAddress, normalizedSiteText } from "./german-site-matching.js";

// Both register spellings delimit a seven-digit ChargePoint cabinet and one
// outlet. Check the registry's stored decision before looking up the physical site.
const legacyRegisterOutlet = `point.identity_decision='unresolved' AND point.canonical_evse_identity IS NULL
  AND point.native_identity ~ '^DE[*]CPI[*][0-9]{7}[*][12]$'
  AND point.provider_evse_key=replace(point.native_identity,'*','')`;
const hyphenatedRegisterOutlet = `point.identity_decision='exact' AND point.canonical_evse_identity=point.provider_evse_key
  AND point.native_identity ~ '^DE[*]CPI[*]E[0-9]{7}-[12]$'
  AND point.provider_evse_key=translate(point.native_identity,'*-','')`;
export const chargePointOutletCandidateSQL = `(point.provider_id='${bundesnetzagenturDescriptor.id}'
  AND ((${legacyRegisterOutlet}) OR (${hyphenatedRegisterOutlet})))`;
const cabinet = `substring(point.native_identity from '[0-9]{7}')`;
const outletSuffix = `${cabinet} || right(point.native_identity,1)`;
const outletKey = `('DECPIE' || ${outletSuffix})`;
const legacyKey = `('DECPI' || ${outletSuffix})`;
export const germanReadingKeySQL = `CASE WHEN ${chargePointOutletCandidateSQL} THEN ${outletKey} ELSE point.provider_evse_key END`;

/** Confirm a strictly delimited cabinet/slot against ChargePoint's native site
 * ID, physical connector, unique register claim and the reported outlet itself. */
export function verifiedChargePointOutletSQL(asOf: string, snapshotScope: string): string {
  return `EXISTS (
    WITH claims AS MATERIALIZED (SELECT s.* FROM nextstop.german_site_inventories s
      WHERE s.points @> jsonb_build_array(jsonb_build_object('evseKey',${outletKey})))
    SELECT FROM claims s JOIN nextstop.normalized_charging_locations l
      ON l.projection_id=point.projection_id AND l.location_id=point.location_id
    JOIN nextstop.availability_snapshots snap ON snap.provider_id=s.provider_id AND ${snapshotScope}
    JOIN nextstop.availability_observations reading ON reading.snapshot_id=snap.id AND reading.provider_id=s.provider_id
      AND reading.provider_evse_key=${outletKey} AND reading.native_identity ~ '^DE[*]?CPI[*]?E[0-9]{7}[*]?[12]$'
      AND replace(reading.native_identity,'*','')=${outletKey} AND reading.observed_at<=${asOf}
    WHERE (SELECT count(*) FROM claims)=1 AND s.provider_id='ionity_ecomovement' AND s.operator_name='ChargePoint'
      AND s.native_site_id='ChargePoint-DECPIL' || ${cabinet} AND l.active
      AND l.source_reference->>'providerId'='${bundesnetzagenturDescriptor.id}'
      AND l.source_reference->>'sourceRecordId'=point.source_reference->>'sourceRecordId'
      AND l.address->>'postalCode'=s.postal_code AND s.postal_code ~ '^[0-9]{5}$'
      AND ${normalizedSiteText("l.address->>'city'")}=${normalizedSiteText("s.city")}
      AND (${normalizedSiteAddress("s.address")}=${normalizedSiteAddress("(l.address->>'street') || ' ' || (l.address->>'houseNumber')")}
        OR ${normalizedSiteText("s.address")}=${normalizedSiteText("l.address->>'street'")})
      AND ST_DWithin(l.coordinate,ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,${germanGeographicMatchRadiusMeters})
      AND jsonb_array_length(point.connectors)=1 AND point.connectors->0->'maximumPowerKW'=to_jsonb(point.maximum_power_kw)
      AND s.points @> jsonb_build_array(jsonb_build_object('evseKey',${outletKey},'powerKW',point.maximum_power_kw,
        'connector',point.connectors->0->>'sourceValue'))
      AND s.observed_at BETWEEN ${asOf}::timestamptz-interval '48 hours' AND s.fetched_at
      AND s.fetched_at<=${asOf} AND snap.german_site_catalog_at BETWEEN s.fetched_at AND ${asOf}
      AND NOT nextstop.register_quarantine_key_conflict(point.projection_id,ARRAY[${legacyKey},${outletKey}])
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points other WHERE other.projection_id=point.projection_id
        AND other.canonical_evse_identity=${outletKey} AND other.charging_point_id<>point.charging_point_id)
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points other WHERE other.projection_id=point.projection_id
        AND other.provider_id=point.provider_id AND other.provider_evse_key IN (${legacyKey},${outletKey})
        AND other.charging_point_id<>point.charging_point_id))`;
}
