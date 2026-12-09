import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { availabilityLimits } from "../application/candidate-availability.js";
import type { ViaFreiClient, ViaFreiObservation, ViaFreiSite } from "../providers/viafrei/client.js";
import { viaFreiWorkerSiteSQL } from "./viafrei-targets.js";

// A lease outlives the provider timeout; delayed responses are fenced by token.
const leaseSeconds = 45;
const backoffSeconds = 300;
const keepInactiveCacheDays = 7;

interface CachedSite {
  observation: ViaFreiObservation | null;
  conflict_at: Date | null;
}

function equalReportedCounts(a: ViaFreiObservation, b: ViaFreiObservation): boolean {
  return a.sourceRecordId === b.sourceRecordId && a.minimumReportedPowerKW === b.minimumReportedPowerKW &&
    a.knownAvailable === b.knownAvailable && a.knownUnavailable === b.knownUnavailable && a.unknown === b.unknown;
}

/** Private worker invocation. No cloud task request contains a route, coordinate or provider payload. */
export async function refreshViaFreiSite(pool: Pool, projectionId: string, anchorLocationId: string,
  client: Pick<ViaFreiClient, "read">, now: () => Date = () => new Date()): Promise<void> {
  const site = (await pool.query<ViaFreiSite>(viaFreiWorkerSiteSQL, [projectionId, anchorLocationId])).rows[0];
  if (!site) return;
  const token = randomUUID(), start = now();
  const lease = await pool.query<CachedSite>(`INSERT INTO nextstop.viafrei_site_cache AS cache
      (projection_id,anchor_id,next_attempt_at,lease_token) VALUES ($1,$2,$3,$4)
    ON CONFLICT (projection_id,anchor_id) DO UPDATE SET lease_token=excluded.lease_token,
      next_attempt_at=excluded.next_attempt_at WHERE cache.next_attempt_at <= $5
    RETURNING observation,conflict_at`, [projectionId,anchorLocationId,new Date(+start+leaseSeconds*1000),token,start]);
  const previous = lease.rows[0];
  if (!previous) return;

  // Bound cleanup work to requested sites; no task ever polls an idle provider.
  await pool.query(`DELETE FROM nextstop.viafrei_site_cache WHERE (projection_id,anchor_id) IN (
    SELECT cache.projection_id,cache.anchor_id FROM nextstop.viafrei_site_cache cache
    LEFT JOIN nextstop.projection_versions v ON v.id=cache.projection_id
    WHERE cache.next_attempt_at<$1 AND (v.id IS NULL OR v.search_pruned_at IS NOT NULL)
    ORDER BY cache.next_attempt_at LIMIT 64 FOR UPDATE OF cache SKIP LOCKED)`,
  [new Date(+start-keepInactiveCacheDays*86_400_000)]);
  let received: ViaFreiObservation | null;
  try { received = await client.read(site); }
  catch {
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET next_attempt_at=$4,lease_token=NULL,last_attempt_failed=true
      WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
    [projectionId,anchorLocationId,token,new Date(+now()+backoffSeconds*1000)]);
    return;
  }
  let observation = received, conflict = previous.conflict_at;
  // An older response cannot resurrect a conflicting report or undo a newer state.
  if (!received) conflict = null;
  else if (previous.observation) {
    const previousAt = Date.parse(previous.observation.observedAt), incomingAt = Date.parse(received.observedAt);
    if (incomingAt < previousAt) observation = previous.observation;
    else if (incomingAt > previousAt) conflict = null;
    else if (!equalReportedCounts(received,previous.observation)) conflict = new Date(incomingAt);
  }
  const cooldown = received ? availabilityLimits.refreshAfterSeconds : backoffSeconds;
  await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=$4::jsonb,conflict_at=$5,
      next_attempt_at=$6,lease_token=NULL,last_attempt_failed=false
    WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
  [projectionId,anchorLocationId,token,observation ? JSON.stringify(observation) : null,conflict,new Date(+now()+cooldown*1000)]);
}
