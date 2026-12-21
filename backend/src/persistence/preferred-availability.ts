import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type SiteStatusDispatch } from "../application/site-status-task.js";
import type { AvailabilityContext } from "../application/candidate-availability.js";
import { sourceURL } from "../providers/preferred-sources/pages.js";
import { fresh } from "../providers/preferred-sources/shared-page.js";
import { researchBrand } from "../domain/research-brands.js";
import type { AvailabilityRow } from "./postgres-candidate-availability.js";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
interface Reply {
  pending?: boolean;
  pointIds?: string[];
  source?: string;
  qualityTier?: string;
  status?: { url?:string; contentHash?:string; powerKW?:number[]; free: number; total: number; fetchedAt: string; observedAt?: string };
}

function needsPage(row: AvailabilityRow) {
  return row.knownAvailable + row.knownUnavailable < row.total &&
    row.researchPoints?.length === row.total && researchBrand(row.operatorName)!==undefined;
}

function withReply(row: AvailabilityRow, reply: Reply, now: Date, minKW:number): AvailabilityRow {
  const { status, pointIds } = reply;
  const brand = researchBrand(row.operatorName);
  // Never finish filtering early on a page aggregate while a publisher
  // request could still deliver individual occupied or conflicting points.
  if (!needsPage(row) || row.unresolvedSitePending) return row;
  if (reply.pending || (status && Date.parse(status.fetchedAt) > +now)) {
    return { ...row, siteRefreshPending: true, unresolvedSitePending: true };
  }
  // A review is an atomic decision on this exact outlet set. Never add a
  // website count to the known subset. A fresh review can correct the feed.
  if (!status || !brand || reply.source !== brand ||
      !Array.isArray(pointIds) || !row.researchPoints || pointIds.length !== row.total ||
      new Set(pointIds).size !== row.total || pointIds.some((id,i) => id !== row.researchPoints?.[i]) ||
      !Array.isArray(status.powerKW) || status.powerKW.length!==row.total ||
      status.powerKW.some(power=>!Number.isSafeInteger(power) || power<minKW) ||
      !/^[a-f0-9]{64}$/u.test(status.contentHash ?? "") || !fresh(Date.parse(status.fetchedAt),+now) ||
      status.total !== row.total || !Number.isSafeInteger(status.free) || status.free<0 || status.free>status.total) return row;
  const observed = Date.parse(status.observedAt ?? "");
  if (!Number.isFinite(observed) || observed > Date.parse(status.fetchedAt)+10_000) return row;
  const web = reply.qualityTier==="web";
  const url = web ? sourceURL(brand,status.url) : undefined;
  if (web ? !url || !fresh(observed,+now) : reply.qualityTier!=="reviewed_api") return row;
  return { ...row, knownAvailable: status.free, knownUnavailable: status.total - status.free,
    ...(url && {researchURL:url}), observedAt:new Date(observed),staleReportAt:null };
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
  for (const row of rows) {
    const anchor = row.researchAnchor;
    if (anchor && needsPage(row)) {
      keys.set(anchor, digest(["preferred-review-v2",context.nonce,context.expiresAt,context.projectionId,anchor]));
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
      deadline: Math.min(+now + siteStatusLimits.queueSeconds * 1_000, context.expiresAt),
      receiptKey: digest(["research-round", sites.map(site => site.key)]) };
    // A lost acknowledgement can be retried under the same Cloud Tasks name.
    const queued = await queue.enqueueSite(task).catch(() => true);
    if (queued) for (const {key} of sites) replies.set(key, {pending:true});
  }
  return rows.map(row => {
    const key = row.researchAnchor && keys.get(row.researchAnchor);
    return key ? withReply(row, replies.get(key) ?? {}, now,context.minimumPowerKW) : row;
  });
}
