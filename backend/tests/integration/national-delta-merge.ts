import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { mergeGermanState, type GermanActiveSnapshot } from "../../src/persistence/german-availability-state.js";

/** A new snapshot is visible inside the writer transaction before statistics cover its key. */
export async function verifyNationalDeltaMerge(pool: Pool): Promise<void> {
  const client = await pool.connect();
  const historical = randomUUID(), prior = randomUUID(), incoming = randomUUID(), replay = randomUUID();
  const observed = new Date("2026-12-01T10:00:00Z");
  const sourceHash = "a".repeat(64);
  const metadata = (id: string): GermanActiveSnapshot => ({ id, sourceHash, observedAt: observed,
    fetchedAt: observed, projectionId: null, fullAt: observed, cursorAt: observed, catalogAt: observed });
  const publication = { kind: "delta", projectionId: null } as const;
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO nextstop.availability_snapshots (id,provider_id,source_hash,observed_at,fetched_at,status)
      SELECT id,'ionity_ecomovement',$2,$3,$3,'building' FROM unnest($1::uuid[]) id`, [[historical,prior,incoming,replay],sourceHash,observed]);
    // A previous collection accounts for the rows sampled by ANALYZE. The two
    // newly written IDs have no histogram entry, as in the actual delta worker.
    await client.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,'ionity_ecomovement',i::text,i::text,'available',$2,'{}'::jsonb
      FROM generate_series(1,30000) i`, [historical,observed]);
    await client.query("ANALYZE nextstop.availability_observations");
    const oldCount = 40_000, updateCount = 4_000;
    await client.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,'ionity_ecomovement',i::text,i::text,CASE WHEN i=4 THEN 'unknown' ELSE 'available' END,
        $3,CASE WHEN i=4 THEN '{"removed":true}' ELSE '{}' END::jsonb FROM generate_series(1,$2::integer) i`, [prior,oldCount,observed]);
    await client.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,'ionity_ecomovement',key,key,CASE WHEN i IN (1,2,3,$2) THEN 'occupied' ELSE 'available' END,
        $3::timestamptz + CASE WHEN i IN (1,4) THEN -interval '1 minute' WHEN i=3 THEN interval '1 minute'
          ELSE interval '0' END,'{}'::jsonb FROM generate_series(1,$2::integer) i
        CROSS JOIN LATERAL (SELECT CASE WHEN i=$2 THEN 'new' ELSE i::text END AS key) point`, [incoming,updateCount,observed]);
    // Exercise the same underestimated nested-loop case independently of local planner history.
    await client.query("SET LOCAL enable_hashjoin=off; SET LOCAL enable_mergejoin=off; SET LOCAL statement_timeout='5s'");
    assert.deepEqual(await mergeGermanState(client,incoming,metadata(prior),publication,observed,observed,sourceHash),
      { added: oldCount - updateCount + 1, unchanged: false });
    // Compare every key and state. An older report loses, a tie conflicts,
    // a newer report wins, and the previous removal marker survives a stale delta.
    const result = await client.query<{ total: number; correct: boolean }>(`SELECT count(*)::int AS total,
      bool_and(availability_state = CASE provider_evse_key WHEN '2' THEN 'unknown' WHEN '3' THEN 'occupied'
        WHEN '4' THEN 'unknown' WHEN 'new' THEN 'occupied' ELSE 'available' END
        AND CASE provider_evse_key WHEN '2' THEN source_reference ? 'conflict'
          WHEN '4' THEN source_reference @> '{"removed":true}'::jsonb ELSE true END) AS correct
      FROM nextstop.availability_observations WHERE snapshot_id=$1`, [incoming]);
    assert.deepEqual(result.rows[0], { total: oldCount + 1, correct: true });
    await client.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $2,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference
      FROM nextstop.availability_observations WHERE snapshot_id=$1 ORDER BY provider_evse_key LIMIT $3`, [incoming,replay,updateCount]);
    assert.deepEqual(await mergeGermanState(client,replay,metadata(incoming),publication,observed,observed,sourceHash),
      { added: 0, unchanged: true });
  } finally { await client.query("ROLLBACK"); client.release(); }
}
