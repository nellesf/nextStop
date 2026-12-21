import type { Pool } from "pg";
import type { PowerRegisterOutlet } from "../domain/local-site-power.js";
import { formerEweIdSQL } from "./ewe-site-availability.js";

/** Only the local projection can rule out old IDs claimed elsewhere or in
 * quarantine. Never consult a remote catalogue for this additional veto. */
export async function reviewRenumbering(pool: Pool, projection: string, local: readonly PowerRegisterOutlet[],
  rows: readonly PowerRegisterOutlet[]): Promise<boolean> {
  const keys=rows.map(r=>r.key), ids=rows.map(r=>r.id);
  if (!rows.length || rows.length!==local.length || local.some(r=>!ids.includes(r.id)) ||
      keys.includes(null) || new Set(keys).size!==keys.length || new Set(ids).size!==ids.length) return false;
  const result=await pool.query(`
    SELECT 1 WHERE NOT nextstop.register_quarantine_key_conflict($1,$2::text[])
      AND (SELECT count(*) FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
        AND p.charging_point_id=ANY($3::uuid[]) AND p.canonical_evse_identity=ANY($2)
        AND (CASE WHEN p.canonical_evse_identity LIKE 'DE2GO%' THEN ${formerEweIdSQL("p")}
          ELSE p.identity_decision='exact' AND p.provider_evse_key=p.canonical_evse_identity END))=cardinality($2)
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
        AND p.canonical_evse_identity=ANY($2) AND NOT p.charging_point_id=ANY($3))
      AND NOT EXISTS (SELECT FROM nextstop.projection_conflicts c WHERE c.projection_id=$1
        AND c.canonical_evse_identity=ANY($2))
      AND NOT EXISTS (SELECT FROM unnest($2::text[]) k WHERE
        EXISTS (SELECT FROM nextstop.german_site_inventories s
          WHERE s.points @> jsonb_build_array(jsonb_build_object('evseKey',k)))
        OR EXISTS (SELECT FROM nextstop.german_site_claims c
          WHERE c.issuer_evidence @> jsonb_build_object('exactEVSEKeys',jsonb_build_array(k))
             OR c.issuer_evidence @> jsonb_build_object('evseKeys',jsonb_build_array(k)))
        OR EXISTS (SELECT FROM nextstop.verified_site_bindings b
          WHERE b.inventory->'points' @> jsonb_build_array(jsonb_build_object('evseKey',k)))
        OR EXISTS (SELECT FROM nextstop.availability_snapshots s JOIN nextstop.availability_observations a
          ON a.snapshot_id=s.id AND a.provider_evse_key=k WHERE s.status='active'))`,
    [projection,keys,ids]);
  return result.rowCount===1;
}
