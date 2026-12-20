import type { Pool } from "pg";
import type { NormalizedChargingLocation as Location } from "../domain/normalized-charging.js";
import { resolveOperatorPower, type OperatorPowerSite } from "../domain/operator-power.js";
import { resolveOperatorSitePower } from "../domain/operator-site-power.js";
import type { MotorwayClaim, MotorwayOperatorInventory } from "../domain/motorway-operator-neighbours.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";

const batchSize = 250;

// Use the same values for the park builder and its SQL projections. The
// register payload, physical identities, capacity and live states are immutable.
export async function applyOperatorPower(pool: Pool, projectionId: string, locations: readonly Location[],
  sites: readonly (MotorwayOperatorInventory | OperatorPowerSite)[], excluded: ReadonlySet<string>, asOf: Date,
  claims: readonly MotorwayClaim[]) {
  const exact = resolveOperatorPower(locations, sites, excluded, bundesnetzagenturDescriptor.id, asOf);
  const groups = resolveOperatorSitePower(locations, sites, claims, excluded, bundesnetzagenturDescriptor.id, asOf, exact);
  const changes = new Map([...exact,...groups]);
  if (!changes.size) return locations;
  const rows = [...changes.values()].map(point => ({
    id: point.id, power: point.maximumPowerKW, connectors: point.connectors,
    proof: point.sourceReference.operatorPower ?? point.sourceReference.operatorSitePower,
  }));
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset,offset+batchSize);
    const result = await pool.query(`
      UPDATE nextstop.normalized_charging_points p
      SET maximum_power_kw=change.power, connectors=change.connectors,
          source_reference=p.source_reference || jsonb_build_object(
            CASE WHEN change.proof ? 'evseKey' THEN 'operatorPower' ELSE 'operatorSitePower' END,change.proof)
      FROM jsonb_to_recordset($2::jsonb) AS change(id uuid,power integer,connectors jsonb,proof jsonb)
      WHERE p.projection_id=$1 AND p.charging_point_id=change.id
        AND (p.canonical_evse_identity=change.proof->>'evseKey' OR
          (change.proof ? 'siteCount' AND p.identity_decision='unresolved' AND p.native_identity IS NULL
            AND p.provider_evse_key IS NULL AND p.canonical_evse_identity IS NULL))
        AND p.maximum_power_kw=(change.proof->>'originalPowerKW')::int
        AND EXISTS(SELECT FROM nextstop.projection_versions WHERE id=$1 AND status='building')`,
    [projectionId,JSON.stringify(batch)]);
    if (result.rowCount !== batch.length) throw new Error("Unmatched power correction in unpublished projection.");
  }
  return locations.map(location => location.chargingPoints.some(p => changes.has(p.id)) ?
    { ...location, chargingPoints: location.chargingPoints.map(p => changes.get(p.id) ?? p) } : location);
}
