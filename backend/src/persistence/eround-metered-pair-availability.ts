import { germanLiveProviderIds, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";

import { registerCCS } from "../providers/viafrei/reviewed-site-addresses.js";
import { normalizedSiteOperator, sameSiteOperator } from "./german-site-matching.js";

export const pairMarker = "p.source_reference->'eroundMeteredPair'";

// Other publishers may corroborate this exact same pair. A new national publication
// matters only if it claims an outlet key or a potentially competing nearby installation.
export function meteredPairInventoriesAgree(pin: string, owner: string, postalCode: string, keys: string, power: string): string {
  const relevant = (name:string) => `(coalesce(${normalizedSiteOperator(name)},'') IN ('','unknown','unbekannt')
    OR ${sameSiteOperator(normalizedSiteOperator(owner),normalizedSiteOperator(name))})`;
  const location = "ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography";
  const owns = (index: number) => {
    const key = `jsonb_build_object('evseKey',${keys}->>${index})`;
    return `(s.points @> jsonb_build_array(${key}) OR s.points @>
      jsonb_build_array(jsonb_build_object('circleKCabinet',jsonb_build_object('alternate',${key}))))`;
  };
  return `EXISTS (WITH corroborated AS MATERIALIZED (
    SELECT s.provider_id,s.location_id FROM nextstop.german_site_inventories s
    WHERE ST_DWithin(${location},${pin},1) AND ST_Equals((${location})::geometry,(${pin})::geometry) AND s.geographic_unique AND s.postal_code=${postalCode}
      AND s.operator_name=${owner}
      AND jsonb_array_length(s.points)=2 AND NOT EXISTS (SELECT FROM jsonb_array_elements(s.points) outlet
        WHERE (outlet->>'connector'='${registerCCS}' AND outlet->'powerKW'=to_jsonb(${power}) AND NOT outlet ? 'circleKCabinet') IS NOT TRUE)
      AND (SELECT jsonb_agg(outlet->>'evseKey' ORDER BY (outlet->>'evseKey') COLLATE "C")
        FROM jsonb_array_elements(s.points) outlet)=${keys}
  ) SELECT 1 WHERE NOT EXISTS (SELECT FROM nextstop.german_site_inventories s WHERE
      ((ST_DWithin(${location},${pin},${germanLiveSiteMatchRadiusMeters}) AND ${relevant("s.operator_name")})
        OR ${owns(0)} OR ${owns(1)})
      AND NOT EXISTS (SELECT FROM corroborated c WHERE (c.provider_id,c.location_id)=(s.provider_id,s.location_id)))
    AND NOT EXISTS (SELECT FROM nextstop.german_site_claims s
      WHERE (s.coordinate IS NULL OR ST_DWithin(s.coordinate,${pin},${germanLiveSiteMatchRadiusMeters}))
        AND (cardinality(s.operator_names)=0 OR EXISTS (SELECT FROM unnest(s.operator_names) n WHERE ${relevant("n")}))
        AND NOT EXISTS (SELECT FROM corroborated c WHERE (c.provider_id,c.location_id)=(s.provider_id,s.location_id))))`;
}

// No individual status ever attaches to a register slot carrying a repeated EVSE key.
// Independent reports can disprove a whole-site count, including after the site was cached.
export const meteredPairCacheSQL = `CASE WHEN inv.metered_pair IS NULL THEN NOT cache.observation ? 'meteredPair' ELSE
  cache.observation->'meteredPair'=inv.metered_pair
  AND cache.observation->>'sourceRecordId'=inv.metered_pair->>'siteId'
  AND cache.observation->>'operator'='eround'
  AND cache.observation->>'catalogueHash' IS NOT NULL AND inv.total=2 AND scope.total=2
  AND ${meteredPairInventoriesAgree("a.coordinate","a.operator_name","(a.address->>'postalCode')",
    "(inv.metered_pair->'sourceEVSEKeys')","inv.min_power")}
  AND EXISTS (
    SELECT FROM jsonb_array_elements_text(inv.metered_pair->'sourceEVSEKeys') k(evse)
    LEFT JOIN LATERAL (
      SELECT count(DISTINCT CASE WHEN r.availability_state='available' THEN 'free'
          WHEN r.availability_state IN ('occupied','reserved','out_of_service') THEN 'unavailable' END) AS states,
        bool_or(r.availability_state='available') AS free,
        bool_or(r.availability_state IN ('occupied','reserved','out_of_service')) AS unavailable,
        bool_or(r.source_reference ? 'conflictingObservations') AS disputed
      FROM nextstop.availability_snapshots snap JOIN nextstop.availability_observations r
        ON r.snapshot_id=snap.id AND r.provider_id=snap.provider_id AND r.provider_evse_key=k.evse
      WHERE snap.status='active' AND snap.provider_id IN (${germanLiveProviderIds.map(id=>"'"+id+"'").join(",")})
        AND snap.observed_at<=receipt.proof_at AND r.observed_at<=receipt.proof_at
    ) evidence ON true
    HAVING count(*)=2 AND NOT bool_or(evidence.states>1 OR coalesce(evidence.disputed,false))
      AND count(*) FILTER (WHERE evidence.free)<=((cache.observation->>'knownAvailable')::int+(cache.observation->>'unknown')::int)
      AND count(*) FILTER (WHERE evidence.unavailable)<=((cache.observation->>'knownUnavailable')::int+(cache.observation->>'unknown')::int))
  END`;
