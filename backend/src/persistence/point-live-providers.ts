import { chargePointOutletCandidateSQL, verifiedChargePointOutletSQL } from "./chargepoint-outlet-identity.js";
import { germanLiveProviderIds, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { ichTankeStromDescriptor } from "../providers/ich-tanke-strom/descriptor.js";

export const exactGermanPointSQL = `(point.provider_id = '${bundesnetzagenturDescriptor.id}' OR
    (point.provider_id IN (${germanLiveProviderIds.map(id => `'${id}'`).join(",")}) AND
      point.source_reference->'confirmedOperatorInventory'->>'providerId'=point.provider_id))
    AND point.identity_decision = 'exact'
    AND length(point.native_identity) <= 64
    AND point.native_identity ~* '^[A-Z]{2}[*]?[A-Z0-9]{3}[*]?E[*]?[A-Z0-9]+([*][A-Z0-9]+)*$'
    AND upper(replace(point.native_identity, '*', '')) = point.canonical_evse_identity
    AND point.canonical_evse_identity = point.provider_evse_key
    AND point.canonical_evse_identity ~ '^[A-Z]{2}[A-Z0-9]{3}E[A-Z0-9]+$'`;

// The Eco-Movement publisher is scoped by physical country, independently of
// the CPO's issuing country or brand. Its stored provider ID predates this scope.
export const germanPointProvidersSQL = `CASE left(point.canonical_evse_identity, 6)
      WHEN 'DETSLE' THEN ARRAY['ionity_ecomovement', 'chargecloud', 'tesla_de']
      WHEN 'DEEWEE' THEN ARRAY['ionity_ecomovement', 'chargecloud', 'ewe_go']
      WHEN 'DEEBWE' THEN ARRAY['ionity_ecomovement', 'chargecloud', 'enbw']
      ELSE CASE WHEN left(point.canonical_evse_identity, 2) = 'DE'
        THEN ARRAY['ionity_ecomovement', 'chargecloud'] ELSE ARRAY['ionity_ecomovement'] END END`;

const uniqueRegisterKey = `NOT EXISTS (
      SELECT 1 FROM nextstop.normalized_charging_points other
      WHERE other.projection_id = point.projection_id
        AND other.canonical_evse_identity = point.canonical_evse_identity
        AND other.charging_point_id <> point.charging_point_id
    )`;

/** Some Allego register records separate the outlet suffix with an underscore.
 * Bind that spelling only to the actual compact ID in a single Allego catalogue
 * site and its status publication. The two records represent one EVSE. */
function verifiedAllegoPoint(asOf: string, snapshotScope: string): string {
  return `EXISTS (
    WITH allego_site_claims AS MATERIALIZED (
      SELECT s.* FROM nextstop.german_site_inventories s
      WHERE s.points @> jsonb_build_array(jsonb_build_object('evseKey',point.provider_evse_key))
    )
    SELECT FROM allego_site_claims s JOIN nextstop.normalized_charging_locations l
      ON l.projection_id=point.projection_id AND l.location_id=point.location_id
    JOIN nextstop.availability_snapshots snap ON snap.provider_id=s.provider_id AND ${snapshotScope}
    JOIN nextstop.availability_observations reading ON reading.snapshot_id=snap.id
      AND reading.provider_id=s.provider_id AND reading.provider_evse_key=point.provider_evse_key
      AND reading.native_identity=point.provider_evse_key AND reading.observed_at<=${asOf}
    WHERE (SELECT count(*) FROM allego_site_claims)=1 AND s.provider_id='ionity_ecomovement' AND s.operator_name='Allego'
      AND l.active AND l.operator_name='Allego GmbH' AND l.source_reference->>'providerId' = '${bundesnetzagenturDescriptor.id}'
      AND l.source_reference->>'sourceRecordId'=point.source_reference->>'sourceRecordId'
      AND l.address->>'postalCode'=s.postal_code AND s.postal_code ~ '^[0-9]{5}$'
      AND ST_DWithin(l.coordinate,ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,${germanLiveSiteMatchRadiusMeters})
      AND s.points @> jsonb_build_array(jsonb_build_object('evseKey',point.provider_evse_key,'powerKW',point.maximum_power_kw))
      AND s.observed_at BETWEEN ${asOf}::timestamptz-interval '48 hours' AND s.fetched_at
      AND s.fetched_at<=${asOf} AND snap.german_site_catalog_at BETWEEN s.fetched_at AND ${asOf}
  )`;
}

/** SQL for a normalized point aliased as `point`. Uniqueness spans the entire
 * static projection, including other parks and points below the requested power. */
export const pointLiveProvidersSQL = (asOf: string, snapshotScope: string) => `CASE
  WHEN point.provider_id = '${ichTankeStromDescriptor.id}' THEN ARRAY['${ichTankeStromDescriptor.id}']
  WHEN ${exactGermanPointSQL} AND ${uniqueRegisterKey} THEN CASE
    WHEN point.source_reference ? 'confirmedAlternateCableKey' THEN ARRAY[point.provider_id]
    ELSE ${germanPointProvidersSQL} END
  WHEN point.provider_id='${bundesnetzagenturDescriptor.id}' AND point.identity_decision='exact'
    AND point.native_identity ~ '^DEALLEGO[0-9]{6}_[1-9][0-9]?$'
    AND replace(point.native_identity,'_','')=point.canonical_evse_identity AND point.canonical_evse_identity=point.provider_evse_key
    THEN CASE WHEN ${uniqueRegisterKey} AND ${verifiedAllegoPoint(asOf, snapshotScope)}
      THEN ARRAY['ionity_ecomovement','chargecloud'] ELSE ARRAY[]::text[] END
  WHEN ${chargePointOutletCandidateSQL} THEN CASE WHEN ${verifiedChargePointOutletSQL(asOf, snapshotScope)}
    THEN ARRAY['ionity_ecomovement','chargecloud'] ELSE ARRAY[]::text[] END
  ELSE ARRAY[]::text[] END`;
