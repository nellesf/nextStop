import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { ichTankeStromDescriptor } from "../providers/ich-tanke-strom/descriptor.js";

export const exactGermanPointSQL = `point.provider_id = '${bundesnetzagenturDescriptor.id}'
    AND point.identity_decision = 'exact'
    AND length(point.native_identity) <= 64
    AND point.native_identity ~* '^DE[*]?[A-Z0-9]{3}[*]?E[*]?[A-Z0-9]+([*][A-Z0-9]+)*$'
    AND point.canonical_evse_identity = point.provider_evse_key
    AND point.canonical_evse_identity ~ '^DE[A-Z0-9]{3}E[A-Z0-9]+$'`;

export const germanPointProvidersSQL = `CASE left(point.canonical_evse_identity, 6)
      WHEN 'DETSLE' THEN ARRAY['chargecloud', 'tesla_de']
      WHEN 'DEEWEE' THEN ARRAY['chargecloud', 'ewe_go']
      WHEN 'DEEBWE' THEN ARRAY['chargecloud', 'enbw']
      WHEN 'DEIOYE' THEN ARRAY['chargecloud', 'ionity_ecomovement']
      ELSE ARRAY['chargecloud'] END`;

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
