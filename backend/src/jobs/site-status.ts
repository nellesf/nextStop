import { publishPreferredSites, type ResearchSources } from "./preferred-sites.js";
import type { Pool } from "pg";
import { availabilityLimits } from "../application/candidate-availability.js";
import { powerProofKey, siteStatusLimits, type SingleSiteTask, type SiteStatusTask } from "../application/site-status-task.js";
import { maximumSwissRefreshEVSEs } from "../application/live-refresh-request.js";
import { readGermanSite, type GermanSiteReader } from "../persistence/german-site-discovery.js";
import type { SwissLiveClient } from "../providers/ich-tanke-strom/swiss-live-client.js";
import type { ViaFreiClient } from "../providers/viafrei/client.js";
import { readViaFreiSite } from "../persistence/viafrei-cache.js";

interface Sources {
  readonly preferred?: ResearchSources;
  readonly german: GermanSiteReader;
  readonly swiss: Pick<SwissLiveClient, "readTargeted">;
  readonly viaFrei: Pick<ViaFreiClient, "read">;
}

async function readSite(pool: Pool, task: SingleSiteTask, sources: Sources, signal: AbortSignal, now: () => Date, report: (error: unknown) => void) {
  if (task.providerId === "viafrei") {
    const observation = await readViaFreiSite(pool, task, { read: site => sources.viaFrei.read(site, signal) }, now);
    return { observation };
  }
  if (task.providerId === "ich_tanke_strom") {
    const { rows } = await pool.query<{key: string; identity: string | null}>(`
      SELECT provider_evse_key AS key, source_reference->>'swissStatusIdentity' AS identity
      FROM nextstop.normalized_charging_points WHERE projection_id=$1 AND location_id=ANY($2::uuid[])
        AND provider_id='ich_tanke_strom' AND provider_evse_key ~ '^[A-Z0-9]{4,64}$'
      LIMIT $3`, [task.projectionId,task.locationIds,maximumSwissRefreshEVSEs+1]);
    return { points: await sources.swiss.readTargeted(rows.map(row => row.key), signal, rows.map(row => row.identity)) };
  }
  return readGermanSite(pool, task, sources.german, signal, now, report);
}

/** The site queue already bounds dispatch to two parallel transfers. A task may
 * be redelivered. Claim its unique reply key before contacting the publisher.
 * Never hold a connection during remote I/O. Failed transfers finish as unknown. */
export async function publishSiteStatus(pool: Pool, task: SiteStatusTask, sources: Sources,
  report: (error: unknown) => void, now: () => Date = () => new Date()) {
  const started = now();
  const admissionLeft = task.deadline - +started;
  if (admissionLeft > siteStatusLimits.queueSeconds * 1_000 + siteStatusLimits.clockSkewMilliseconds) return;
  if (task.providerId === "preferred_sources") {
    return publishPreferredSites(pool, task, sources.preferred, started, now, report);
  }
  // Return a terminal miss for a late first delivery while clients can still
  // be waiting. Acknowledging it silently would leave every poll pending.
  // Never overwrite an earlier claim or revive a long-expired redelivery.
  if (admissionLeft <= 0) {
    if (-admissionLeft < siteStatusLimits.taskSeconds * 1_000 + siteStatusLimits.pollAllowanceMilliseconds) {
      await pool.query(`INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
        VALUES ($1,$2,'{}') ON CONFLICT DO NOTHING`,
      [task.receiptKey,new Date(+started + siteStatusLimits.receiptLifetimeMilliseconds)]);
    }
    return;
  }
  // The envelope expires for admission. Once dispatched, Cloud Tasks starts
  // its own clock. Waiting in the queue must not shorten a provider attempt.
  const finishBy = +started + siteStatusLimits.taskSeconds * 1_000;
  await pool.query(`DELETE FROM nextstop.site_status_receipts WHERE receipt_key IN (
    SELECT receipt_key FROM nextstop.site_status_receipts WHERE expires_at <= $1
    ORDER BY expires_at LIMIT ${siteStatusLimits.cleanupBatch} FOR UPDATE SKIP LOCKED)`, [started]);
  const claim = await pool.query(`INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
    VALUES ($1,$2,'{"pending":true}') ON CONFLICT DO NOTHING RETURNING receipt_key`,
  [task.receiptKey,new Date(+started + siteStatusLimits.receiptLifetimeMilliseconds)]);
  if (!claim.rowCount) return;
  let payload: object = {};
  try {
    // Let grouped reads publish completed EVSEs even when a sibling stalls.
    const remaining = finishBy - +now() - siteStatusLimits.publicationReserveMilliseconds;
    // A redelivery from the previous rollout must not contact a disabled feed.
    if (!sources.preferred?.webOnly && remaining > 0) payload = await readSite(pool, task, sources, AbortSignal.timeout(remaining), now, report);
  } catch (error) {
    report(error);
  }
  const result = +now() <= finishBy ? payload : {};
  if ("localSite" in result && result.localSite && typeof result.localSite==="object" &&
      "powerCorrected" in result.localSite && result.localSite.powerCorrected===true) {
    // Atomically pin the equipment through pagination. The separate row
    // contains no live states, which still expire on the short receipt timer.
    await pool.query(`WITH published AS (
        UPDATE nextstop.site_status_receipts SET payload=$2 WHERE receipt_key=$1 AND payload ? 'pending'
        RETURNING payload
      ) INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
        SELECT $3,$4,jsonb_build_object('register',payload#>'{localSite,register}') FROM published
        ON CONFLICT DO NOTHING`,[task.receiptKey,JSON.stringify(result),powerProofKey(task.receiptKey),
      new Date(+started+availabilityLimits.contextLifetimeSeconds*1000)]);
    return;
  }
  await pool.query(`UPDATE nextstop.site_status_receipts SET payload=$2 WHERE receipt_key=$1 AND payload ? 'pending'`,
    [task.receiptKey, JSON.stringify(result)]);
}
