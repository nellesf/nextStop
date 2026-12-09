import type { PoolClient } from "pg";
import type { NormalizedChargingLocation } from "../domain/normalized-charging.js";

export async function insertNormalizedChargingPoints(
  client: PoolClient,
  projectionId: string,
  locations: readonly Pick<NormalizedChargingLocation, "id" | "chargingPoints">[],
): Promise<void> {
  const rows = locations.flatMap((location) =>
    location.chargingPoints.map((point) => ({
      charging_point_id: point.id,
      location_id: location.id,
      provider_id: point.sourceReference.providerId,
      native_identity: point.nativeIdentity ?? null,
      provider_evse_key: point.providerEVSEKey ?? null,
      canonical_evse_identity: point.canonicalEVSEIdentity ?? null,
      identity_decision: point.identityDecision,
      connectors: point.connectors,
      maximum_power_kw: point.maximumPowerKW,
      availability_state: point.availability.state,
      availability_is_live: point.availability.isLive,
      availability_observed_at: point.availability.observedAt ?? null,
      source_reference: point.sourceReference,
    })),
  );
  await client.query(
    `INSERT INTO nextstop.normalized_charging_points (
       projection_id, charging_point_id, location_id, native_identity,
       provider_id, provider_evse_key, canonical_evse_identity, identity_decision, connectors, maximum_power_kw,
       availability_state, availability_is_live, availability_observed_at,
       source_reference
     )
     SELECT $1,
            charging_point_id,
            location_id,
            native_identity,
            provider_id,
            provider_evse_key,
            canonical_evse_identity,
            identity_decision,
            connectors,
            maximum_power_kw,
            availability_state,
            availability_is_live,
            availability_observed_at,
            source_reference
     FROM jsonb_to_recordset($2::jsonb) AS item(
       charging_point_id uuid,
       location_id uuid,
       native_identity text,
       provider_id text,
       provider_evse_key text,
       canonical_evse_identity text,
       identity_decision text,
       connectors jsonb,
       maximum_power_kw integer,
       availability_state text,
       availability_is_live boolean,
       availability_observed_at timestamptz,
       source_reference jsonb
     )`,
    [projectionId, JSON.stringify(rows)],
  );
}

