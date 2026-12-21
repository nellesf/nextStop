import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type SiteStatusDispatch } from "../application/site-status-task.js";
import type { AvailabilityContext } from "../application/candidate-availability.js";
import { reviewedReading } from "./reviewed-reading.js";
import { researchBrand } from "../domain/research-brands.js";
import type { AvailabilityRow } from "./postgres-candidate-availability.js";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
interface Reply extends Record<string,unknown> {
  pending?: boolean;
  status?: { fetchedAt?: string };
}

function needsPage(row: AvailabilityRow) {
  return row.knownAvailable + row.knownUnavailable < row.total &&
    row.researchPoints?.length === row.total && researchBrand(row.operatorName)!==undefined;
}

function withReply(row: AvailabilityRow, reply: Reply, now: Date, context: AvailabilityContext): AvailabilityRow {
  if (!needsPage(row) || row.unresolvedSitePending) return row;
  const fetched=Date.parse(reply.status?.fetchedAt ?? "");
  if (reply.pending || (fetched>+now && fetched<=+now+siteStatusLimits.clockSkewMilliseconds)) {
    return { ...row, siteRefreshPending: true, unresolvedSitePending: true };
  }
  return reviewedReading(row,reply,now,context.minimumPowerKW,context.acceptsReview===true) ?? row;
}

/** A signed search reuses each site's reply across polls and replacement pages.
 * Neither route order nor the nonce leaves the API. No provider I/O happens here. */
export async function dispatchPreferred(pool: Pool, queue: SiteStatusDispatch, context: AvailabilityContext,
  now: Date, rows: AvailabilityRow[]): Promise<AvailabilityRow[]> {
  // Stale publisher snapshots are not live readings. A status-change
  // timestamp on its own does not indicate a stale snapshot.
  rows = rows.map(row=>row.staleReportAt ? {...row,knownAvailable:0,knownUnavailable:0,
    staleReportAt:null,observedAt:null} : row);
  if (!context.nonce || context.expiresAt <= +now) return rows;
  const keys = new Map<string,string>();
  // Keep the original metered namespace across rollouts. An exhausted
  // automation receipt cannot suppress a manual review, or vice versa.
  const deviceReview = context.acceptsReview === true && context.deviceReview === true;
  const namespace = deviceReview ? "preferred-device-review-v3" : "preferred-review-v3";
  for (const row of rows) {
    const anchor = row.researchAnchor;
    if (anchor && needsPage(row)) {
      keys.set(anchor, digest([namespace,context.nonce,context.expiresAt,context.projectionId,anchor]));
    }
  }
  if (!keys.size || keys.size > maximumResearchSites) return rows;
  // Bundle only gaps that remain once the feeds for this round have finished.
  // The client must keep unresolved rows in its poll set until then.
  if (rows.some(row => row.unresolvedSitePending && row.researchAnchor && keys.has(row.researchAnchor))) {
    return rows.map(row => row.researchAnchor && keys.has(row.researchAnchor) && needsPage(row)
      ? { ...row, siteRefreshPending: true, unresolvedSitePending: true } : row);
  }
  const receipts = await pool.query<{ key:string; payload:Reply }>(`
    SELECT receipt_key AS key, payload FROM nextstop.site_status_receipts
    WHERE receipt_key=ANY($1::text[]) AND expires_at > $2`, [[...keys.values()],now]);
  const replies = new Map(receipts.rows.map(row => [row.key,row.payload]));
  const sites = [...keys].filter(([,key]) => !replies.has(key)).map(([anchor,key]) => ({anchor,key}))
    .sort((a,b) => a.key.localeCompare(b.key));
  if (sites.length) {
    const task = { providerId:"preferred_sources" as const, projectionId:context.projectionId, sites,
      ...(deviceReview && { deviceReview: true as const }),
      deadline: Math.min(+now + siteStatusLimits.queueSeconds * 1_000, context.expiresAt),
      receiptKey: digest(["research-round", sites.map(site => site.key)]) };
    // A lost acknowledgement can be retried under the same Cloud Tasks name.
    const queued = await queue.enqueueSite(task).catch(() => true);
    if (queued) for (const {key} of sites) replies.set(key, {pending:true});
  }
  return rows.map(row => {
    const key = row.researchAnchor && keys.get(row.researchAnchor);
    return key ? withReply(row, replies.get(key) ?? {}, now,context) : row;
  });
}
