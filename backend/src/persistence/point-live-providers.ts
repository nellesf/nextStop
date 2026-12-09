import { germanLiveProviderIds } from "../domain/live-provider.js";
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

/** SQL for a normalized point aliased as `point`. Uniqueness spans the entire
 * static projection, including other parks and points below the requested power. */
export const pointLiveProvidersSQL = `CASE
  WHEN point.provider_id = '${ichTankeStromDescriptor.id}' THEN ARRAY['${ichTankeStromDescriptor.id}']
  WHEN ${exactGermanPointSQL}
    AND NOT EXISTS (
      SELECT 1 FROM nextstop.normalized_charging_points other
      WHERE other.projection_id = point.projection_id
        AND other.canonical_evse_identity = point.canonical_evse_identity
        AND other.charging_point_id <> point.charging_point_id
    ) THEN ${germanPointProvidersSQL}
  ELSE ARRAY[]::text[] END`;
