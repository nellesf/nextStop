import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type SiteStatusDispatch } from "../application/site-status-task.js";
import type { AvailabilityContext } from "../application/candidate-availability.js";
import { hasStationPageReader, researchBrand } from "../domain/research-brands.js";
import type { AvailabilityRow } from "./postgres-candidate-availability.js";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
interface Reply {
  pending?: boolean;
  pointIds?: string[];
  source?: string;
  status?: { free: number; total: number; fetchedAt: string; observedAt?: string };
}

function withReply(row: AvailabilityRow, reply: Reply, now: Date): AvailabilityRow {
  const { status, pointIds } = reply;
  const brand = researchBrand(row.operatorName);
  // Never finish filtering early on a page aggregate while a publisher
  // request could still deliver individual occupied or conflicting points.
  if (!hasStationPageReader(brand) || row.unresolvedSitePending || row.knownAvailable + row.knownUnavailable > 0) return row;
  if (reply.pending || (status && Date.parse(status.fetchedAt) > +now)) {
    return { ...row, siteRefreshPending: true, unresolvedSitePending: true };
  }
  // Aggregate evidence must describe *exactly* the qualified EVSEs. A page
  // count cannot be added to individual readings or override a known outage.
  if (!status || reply.source !== brand || !Array.isArray(pointIds) || !row.researchPoints || pointIds.length !== row.total ||
      row.researchPoints.length !== row.total || pointIds.some((id,i) => id !== row.researchPoints?.[i]) ||
      status.total !== row.total || !Number.isSafeInteger(status.free) || status.free < 0 ||
      status.free > row.total || !Number.isFinite(Date.parse(status.fetchedAt)) ||
      !Number.isFinite(Date.parse(status.observedAt ?? status.fetchedAt))) return row;
  return { ...row, knownAvailable: status.free, knownUnavailable: status.total - status.free,
    observedAt: new Date(status.observedAt ?? status.fetchedAt), staleReportAt: null };
}

/** A signed search reuses each site's reply across polls and replacement pages.
 * Neither route order nor the nonce leaves the API. No provider I/O happens here. */
export async function dispatchPreferred(pool: Pool, queue: SiteStatusDispatch, context: AvailabilityContext,
  now: Date, rows: AvailabilityRow[]): Promise<AvailabilityRow[]> {
  if (!context.nonce || context.expiresAt <= +now) return rows;
  const keys = new Map<string,string>();
  const verifiable = new Set<string>();
  for (const row of rows) {
    const { researchAnchor: anchor, operatorName } = row;
    const brand = researchBrand(operatorName);
    if (anchor && brand && !row.knownAvailable && !row.knownUnavailable && row.researchPoints?.length === row.total) {
      if (hasStationPageReader(brand)) verifiable.add(anchor);
      keys.set(anchor, digest(["preferred-v1",context.nonce,context.expiresAt,context.projectionId,anchor]));
    }
  }
  if (!verifiable.size || keys.size > maximumResearchSites) return rows;
  const receipts = await pool.query<{ key:string; payload:Reply }>(`
    SELECT receipt_key AS key, payload FROM nextstop.site_status_receipts
    WHERE receipt_key=ANY($1::text[]) AND expires_at > $2`, [[...keys.values()],now]);
  const replies = new Map(receipts.rows.map(row => [row.key,row.payload]));
  const sites = [...keys].filter(([,key]) => !replies.has(key)).map(([anchor,key]) => ({anchor,key}))
    .sort((a,b) => a.key.localeCompare(b.key));
  if (sites.some(site => verifiable.has(site.anchor))) {
    const task = { providerId:"preferred_sources" as const, projectionId:context.projectionId, sites,
      deadline: Math.min(+now + siteStatusLimits.queueSeconds * 1_000, context.expiresAt),
      receiptKey: digest(["research-round", sites.map(site => site.key)]) };
    // A lost acknowledgement can be retried under the same Cloud Tasks name.
    const queued = await queue.enqueueSite(task).catch(() => true);
    if (queued) for (const {key} of sites) replies.set(key, {pending:true});
  }
  return rows.map(row => {
    const key = row.researchAnchor && keys.get(row.researchAnchor);
    return key ? withReply(row, replies.get(key) ?? {}, now) : row;
  });
}
