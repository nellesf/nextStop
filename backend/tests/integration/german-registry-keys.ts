import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { eligibleGermanInputsSQL, reviewedGermanKeys } from "../../src/persistence/german-availability-state.js";
import { AvailabilitySnapshotWriter } from "../../src/persistence/availability-snapshot-writer.js";
import type { NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";

/** Historical matches cannot mask a unique current EVSE; even an ineligible current duplicate makes its EVSE ambiguous. */
export async function verifyGermanRegistryKeys(pool: Pool): Promise<void> {
  const prior = randomUUID(), current = randomUUID(), writer = new AvailabilitySnapshotWriter(pool);
  const snapshots = [randomUUID(), randomUUID()];
  const location = randomUUID(), inactive = randomUUID(), now = new Date().toISOString();
  const catalogLocation = randomUUID(), sharedKey = "DECATE991", ecoOnlyKey = "DECATE992";
  const registry = bundesnetzagenturDescriptor.id;
  const keys = ["DEEWEE1", "DEEWEE2", "DEEWEE3", "DEEWEE4", reviewedGermanKeys[0]!];
  try {
    for (const id of [prior, current]) {
      await pool.query(`INSERT INTO nextstop.projection_versions
        (id,source_dataset_hash,source_observed_at,built_at,status,coverage_status,active_sources,unavailable_sources)
        VALUES ($1, repeat('f',64), now(), now(), 'building','complete','{}','{}')`, [id]);
      await pool.query(`INSERT INTO nextstop.normalized_charging_locations
        SELECT $1,id,'register','operator',st_point(11,48,4326)::geography,'{}',id=$2,'{}'
        FROM unnest(ARRAY[$2,$3]::uuid[]) id`, [id, location, inactive]);
    }
    const add = (projection: string, key: string, count: number, valid = true, locationId = location) =>
      pool.query(`INSERT INTO nextstop.normalized_charging_points
        (projection_id,charging_point_id,location_id,provider_id,native_identity,canonical_evse_identity,identity_decision,
         provider_evse_key,connectors,maximum_power_kw,availability_state,availability_is_live,source_reference)
        SELECT $1,gen_random_uuid(),$2,$3,$4,$4,$5,$4,'[]',22,'unknown',false,'{}' FROM generate_series(1,$6)`,
      [projection, locationId, registry, key, valid ? "exact" : "unresolved", count]);
    // Historical copies are inserted first. Filtering or limiting across history would misclassify EVSE1.
    await add(prior, keys[0]!, 4);
    await add(current, keys[0]!, 1);
    await add(current, keys[1]!, 1);
    await add(current, keys[1]!, 1, false, inactive);
    await add(current, keys[2]!, 1, true, inactive);
    await add(current, keys[3]!, 1, false);
    // A DEU location can carry an EVSE ID issued by a CPO outside Germany.
    const additional = ["DEFASE4900301", "DEBPEE0FB170101", "DETNMEGLELLI01191", "NLEXAE123", "DEEDRE320001461"];
    for (const key of additional) await add(current, key, 1);
    // Both catalogues publish the same EVSE. Only Eco-Movement publishes the second one.
    // Neither key has register or reviewed-site evidence to admit it independently.
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash)
      SELECT id,$1,$1,id,'00000','Test','Test 1',48,11,points,now(),now(),'https://example.test',repeat('c',64)
      FROM (VALUES ('ewe_go',$2::jsonb),('ionity_ecomovement',$3::jsonb)) sites(id,points)`,
    [catalogLocation, JSON.stringify([{ evseKey: sharedKey }]), JSON.stringify([{ evseKey: sharedKey }, { evseKey: ecoOnlyKey }])]);
    for (const [index, providerId] of (["ewe_go", "ionity_ecomovement"] as const).entries()) {
      const snapshotId = snapshots[index]!;
      await writer.create({ id: snapshotId, providerId, observedAt: now, fetchedAt: now, sourceHash: "a".repeat(64) });
      const inputs = [...(index === 0 ? keys : keys.slice(0, 4)), ...additional, sharedKey, ecoOnlyKey];
      const observations = inputs.map((providerEVSEKey): NormalizedAvailabilityObservation => ({
        providerEVSEKey, nativeIdentity: providerEVSEKey, state: "available", observedAt: now,
        sourceReference: { providerId, sourceRecordId: providerEVSEKey, qualityTier: "operator",
          contentHash: "f".repeat(64), fetchedAt: now, observedAt: now },
      }));
      await writer.write(snapshotId, observations, { projectionId: current });
      const { rows } = await pool.query<{ key: string }>("SELECT provider_evse_key AS key FROM nextstop.availability_observations WHERE snapshot_id=$1", [snapshotId]);
      assert.deepEqual(rows.map(row => row.key).sort(),
        (index === 0 ? [keys[0]!, keys[4]!, sharedKey] : [keys[0]!, ...additional, sharedKey, ecoOnlyKey]).sort());
    }
    // At national scale even an index bitmap can cover the entire projection. Enforce one
    // registry access per batch, independently of the observed test-machine runtime.
    const batch = Array.from({ length: 1_000 }, (_, i) => ({ provider_id: "ewe_go", provider_evse_key: "DEEWEE" + (i + 1) }));
    const plan = await pool.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) WITH input AS (SELECT * FROM jsonb_to_recordset($1::jsonb) i(provider_id text, provider_evse_key text)),
       ${eligibleGermanInputsSQL("$2", "$3")} SELECT * FROM eligible`, [JSON.stringify(batch), current, reviewedGermanKeys]);
    const scans = planNodes(plan.rows[0]!["QUERY PLAN"][0]!.Plan).filter(node => node["Relation Name"] === "normalized_charging_points");
    assert.ok(scans.some(node => node["Actual Loops"] === 1));
    assert.ok(scans.every(node => node["Actual Loops"] <= 1));
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1", [catalogLocation]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1::uuid[])", [snapshots]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=ANY($1::uuid[])", [[prior, current]]);
  }
}

interface PlanNode { "Relation Name"?: string; "Actual Loops": number; Plans?: PlanNode[] }
function planNodes(node: PlanNode): PlanNode[] { return [node, ...(node.Plans ?? []).flatMap(planNodes)]; }
