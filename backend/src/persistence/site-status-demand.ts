import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { availabilityLimits, InvalidAvailabilityContextError, type AvailabilityContext } from "../application/candidate-availability.js";
import { siteStatusLimits, type SiteStatusDispatch, type SiteStatusTarget, type SingleSiteTask } from "../application/site-status-task.js";

interface Plan {
  readonly id: string;
  readonly operatorName: string;
  readonly targets?: SiteStatusTarget[];
  readonly refreshSiteIds: string[];
  readonly powerGroupSiteIds: string[];
}

export function replyKey(context: AvailabilityContext, target: SiteStatusTarget) {
  // A new initial search gets a random nonce, retained on subsequent pages.
  // Never send the nonce itself to a queue, database or external provider.
  const source = target.providerId === "viafrei" ? [target.anchorLocationId, !!target.includePowerGroups]
    : target.providerId === "german_nearby" ? [target.anchorLocationId]
    : target.providerId === "ich_tanke_strom" ? target.locationIds : [target.locationId, target.inventoryHash ?? null, target.anchorLocationId];
  return createHash("sha256").update(JSON.stringify([context.nonce,context.projectionId,context.expiresAt,
    target.providerId,...source])).digest("hex");
}

const operatorKey = (row: Plan) => JSON.stringify([row.id,row.operatorName]);

/** Read-only API. Acknowledgements and short-lived worker replies are independent for
 * each (signed search, site). Read the current replies again through the exact
 * EVSE aggregation, including fresh negative results and conflicting sources. */
export async function dispatchSiteLookups<T extends Plan>(pool: Pool, queue: SiteStatusDispatch,
  context: AvailabilityContext, now: Date, plan: T[], aggregate: (tasks: SingleSiteTask[]) => Promise<T[]>) {
  const tasks = new Map<string,SingleSiteTask>();
  const byOperator = new Map<string,Set<string>>();
  const deadline = Math.min(+now + siteStatusLimits.queueSeconds * 1_000, context.expiresAt);
  for (const row of plan) {
    const keys = new Set<string>();
    const add = (target: SiteStatusTarget) => {
      const receiptKey = replyKey(context,target);
      keys.add(receiptKey);
      tasks.set(receiptKey,{...target,receiptKey,deadline});
    };
    for (const target of row.targets ?? []) add(target);
    for (const anchorLocationId of row.refreshSiteIds) add({ providerId:"viafrei",projectionId:context.projectionId,
      anchorLocationId,...(row.powerGroupSiteIds.includes(anchorLocationId) ? {includePowerGroups:true} : {}) });
    byOperator.set(operatorKey(row),keys);
  }
  const pending = new Set<string>();
  let rows = plan;
  if (tasks.size) {
    // The operator plan can take longer than a site lookup. Aggregation rejects
    // observations newer than this poll's start. Keep a reread pending for just
    // those replies, without another upstream request or hiding older points.
    const receipts = await pool.query<{key:string; pending:boolean; newer:boolean}>(`SELECT receipt_key AS key,
        payload ? 'pending' AS pending,
        coalesce((payload->'localSite'->>'fetchedAt')::timestamptz > $2,false) OR
        coalesce((payload->'powerGroup'->>'fetchedAt')::timestamptz > $2,false) OR
        coalesce((payload->'observation'->>'fetchedAt')::timestamptz > $2, false) OR EXISTS (
          SELECT FROM jsonb_array_elements(payload->'points') point
          WHERE (point->>'observedAt')::timestamptz > $2
        ) AS newer
      FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[]) AND expires_at > $2`,[[...tasks.keys()],now]);
    const received = new Set<string>();
    for (const {key,pending:busy} of receipts.rows) {
      received.add(key);
      if (busy) pending.add(key);
    }
    const ready = [...tasks.values()].filter(task => received.has(task.receiptKey) && !pending.has(task.receiptKey));
    if (ready.length) rows = await aggregate(ready);
    for (const {key, newer} of receipts.rows) if (newer) pending.add(key);
    if (rows.length!==plan.length || rows.some(row=>!byOperator.has(operatorKey(row)))) throw new InvalidAvailabilityContextError();
    const missing = [...tasks.values()].filter(task=>!received.has(task.receiptKey));
    const batch = missing.slice(0,availabilityLimits.maximumSiteRefreshesPerRead);
    await Promise.all(batch.map(async task=>{
      try { if (await queue.enqueueSite(task)) pending.add(task.receiptKey); }
      catch { /* An ambiguous enqueue is safe to repeat under the same task name. */ pending.add(task.receiptKey); }
    }));
    for (const task of missing.slice(batch.length)) pending.add(task.receiptKey);
  }
  return rows.map(row=>{
    const busy = [...byOperator.get(operatorKey(row))!].some(key=>pending.has(key));
    // Never pass snapshot-based demand on to the legacy provider queue.
    return {...row, refreshProviders:[], unresolvedProviders:[], swissEVSEKey:null, unresolvedSwissEVSEKeys:[],
      refreshSiteIds:[], powerGroupSiteIds:[], missingStatusSiteIds:[], unresolvedSiteIds:[],
      siteRetryAt:null, siteRefreshPending:busy, unresolvedSitePending:busy };
  });
}
