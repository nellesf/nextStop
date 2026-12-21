import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type PreferredTask } from "../application/site-status-task.js";
import { registerCCS } from "../domain/ccs-accessory.js";
import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { near } from "../domain/motorway-operator-neighbours.js";
import { researchBrand } from "../domain/research-brands.js";
import { registerSiteOutlets } from "../persistence/german-site-discovery.js";
import type { PowerRegisterOutlet } from "../domain/local-site-power.js";
import type { Alternative } from "../providers/preferred-sources/alternatives.js";
import { fresh } from "../providers/preferred-sources/shared-page.js";
import type { ResearchSite, SiteProposal } from "../providers/preferred-sources/types.js";

export interface ResearchSources {
  reserve(signal: AbortSignal): Promise<boolean>;
  research(sites: readonly ResearchSite[], signal: AbortSignal): Promise<readonly SiteProposal[]>;
  alternatives(rows: readonly PowerRegisterOutlet[], brand:ResearchSite["brand"], signal:AbortSignal): Promise<readonly Alternative[]>;
  report?(counts: { reserved: boolean; requested: number; proposed: number; verified: number; disagreements: number }): void;
}

interface Candidate {
  key: string;
  site: ResearchSite;
  pointIds: string[];
  alternatives: readonly Alternative[];
  sameAddress: boolean;
}

// Reconstruct public equipment here. Never send a search, coordinates, keys,
// a profile, or qualified membership to the model.
async function candidate(pool: Pool, projectionId: string, anchor: string, key: string, index: number,
  sources:ResearchSources, signal:AbortSignal, now:()=>Date): Promise<Candidate | undefined> {
  const local = await registerSiteOutlets(pool, { projectionId, anchorLocationId: anchor });
  const first = local.find(row => row.location === anchor);
  if (!first || local.length > maximumLocalSiteOutlets || !first.street || !first.city ||
      !first.number || !/^\d{5}$/u.test(first.postal)) return;
  const brand = researchBrand(first.operator);
  if (!brand) return;
  const rows = local.filter(row => row.connectors.some(c => c.sourceValue === registerCCS &&
    c.maximumPowerKW === row.power) && near(first,row,germanLiveSiteMatchRadiusMeters));
  if (!rows.includes(first) || rows.some(row=>row.postal!==first.postal || row.city!==first.city)) return;
  const keys = rows.flatMap(row => row.key ? [row.key] : []);
  const numbers = new Set(brand === "shell" ? rows.flatMap(row => /^(\d{6,12})_/u.exec(row.name)?.[1] ?? []) : []);
  const sameAddress = first.number !== "0" && rows.every(row=>row.street===first.street && row.number===first.number);
  if (new Set(keys).size !== keys.length || numbers.size > 1 ||
      (!sameAddress && rows.some(row=>!near(row,first,1)))) return;
  const alternatives = (await sources.alternatives(rows,brand,signal).catch(()=>[])).filter(option =>
    fresh(Date.parse(option.fetchedAt),+now()) && option.outlets.length===rows.length &&
    option.outlets.every(outlet=>Date.parse(outlet.observedAt)<=Date.parse(option.fetchedAt) &&
      Number.isSafeInteger(outlet.powerKW) && outlet.powerKW>0));
  const options = alternatives.map(({operator,address,city,postalCode,meters,outlets})=>({
    operator,address,city,postalCode,meters,powerKW:outlets.map(o=>o.powerKW).sort((a,b)=>a-b),
    free:outlets.filter(o=>o.state==="available").length,blocked:outlets.filter(o=>o.state==="unavailable").length,
    unknown:outlets.filter(o=>o.state==="unknown").length,
  }));
  const site: ResearchSite = { key: "s" + index, brand, street: first.street, houseNumber: first.number,
    ...(numbers.size ? {stationNumber:[...numbers][0]!} : {}),
    city: first.city, postalCode: first.postal, powerKW: rows.map(row => row.power).sort((a,b) => a-b), options };
  return {key,site,pointIds:rows.map(row => row.id),alternatives,sameAddress};
}

async function collect(pool: Pool, task: PreferredTask, keys: Set<string>, sources: ResearchSources,
  signal: AbortSignal, replies: Map<string,object>, now:()=>Date) {
  const candidates: Candidate[] = [];
  // Keep the worker's transfer limit. Leave time for one shared model request.
  const lookup = AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
  for (const {anchor,key} of task.sites) {
    if (!keys.has(key)) continue;
    signal.throwIfAborted();
    const item = await candidate(pool, task.projectionId, anchor, key, candidates.length,sources,lookup,now);
    if (item) candidates.push(item);
  }
  if (!candidates.length || signal.aborted) return;
  const reserved = await sources.reserve(signal).catch(() => false);
  const proposals = reserved ? await sources.research(candidates.map(item=>item.site),signal).catch(()=>[]) : [];
  let disagreements = 0;
  for (const {key,site,pointIds,alternatives,sameAddress} of candidates) {
    const matches = proposals.filter(p=>p.key===site.key);
    const proposal = matches[0];
    if (!proposal || matches.length!==1) continue;
    const {web,choice} = proposal;
    if (web && choice===null && sameAddress && web.total===pointIds.length && fresh(Date.parse(web.observedAt),+now())) {
      if (site.options.some(o=>o.free>web.free || o.blocked>web.total-web.free)) disagreements++;
      replies.set(key,{pointIds,source:site.brand,qualityTier:"web",status:{...web,
        fetchedAt:now().toISOString(),powerKW:site.powerKW}});
    } else if (!web && choice!==null) {
      const item=alternatives[choice], option=site.options[choice];
      if (!item || !option || option.unknown!==0 || option.free+option.blocked!==pointIds.length ||
          !fresh(Date.parse(item.fetchedAt),+now())) continue;
      replies.set(key,{pointIds,source:site.brand,qualityTier:"reviewed_api",status:{total:pointIds.length,
        free:option.free, powerKW:option.powerKW, fetchedAt:item.fetchedAt, providerId:item.providerId,
        locationId:item.locationId,contentHash:item.contentHash,sourceUrl:item.sourceUrl,
        observedAt:new Date(Math.max(...item.outlets.map(o=>Date.parse(o.observedAt)))).toISOString()}});
    }
  }
  sources.report?.({reserved,requested:candidates.length,proposed:proposals.length,verified:replies.size,disagreements});
}

/** One atomic claim per unseen site, even when two partially overlapping
 * rounds race. No database connection is retained across external I/O. */
export async function publishPreferredSites(pool: Pool, task: PreferredTask, sources: ResearchSources | undefined,
  started: Date, now: () => Date, report: (error: unknown) => void) {
  const finishBy = +started + siteStatusLimits.taskSeconds * 1_000;
  const keys = new Set(task.sites.map(item => item.key));
  if (!keys.size || keys.size !== task.sites.length || keys.size > maximumResearchSites ||
      new Set(task.sites.map(item => item.anchor)).size !== keys.size ||
      +started >= task.deadline + siteStatusLimits.taskSeconds * 1_000 + siteStatusLimits.pollAllowanceMilliseconds) return;
  await pool.query(`DELETE FROM nextstop.site_status_receipts WHERE receipt_key IN (
    SELECT receipt_key FROM nextstop.site_status_receipts WHERE expires_at <= $1
    ORDER BY expires_at LIMIT ${siteStatusLimits.cleanupBatch} FOR UPDATE SKIP LOCKED)`, [started]);
  const claims = await pool.query<{key:string}>(`
    INSERT INTO nextstop.site_status_receipts(receipt_key,expires_at,payload)
    SELECT k,$2,'{"pending":true}'::jsonb FROM unnest($1::text[]) k ORDER BY k
    ON CONFLICT DO NOTHING RETURNING receipt_key AS key`,
  [[...keys],new Date(+started + siteStatusLimits.receiptLifetimeMilliseconds)]);
  if (!claims.rowCount) return;
  const claimed = new Set(claims.rows.map(row => row.key));
  const replies = new Map<string,object>();
  const remaining = finishBy - +now() - siteStatusLimits.publicationReserveMilliseconds;
  try {
    if (sources && +started < task.deadline && remaining > 0) {
      await collect(pool,task,claimed,sources,AbortSignal.timeout(remaining),replies,now);
    }
  } catch {
    report(new Error("Station research could not be completed."));
  }
  if (+now() > finishBy) replies.clear();
  await pool.query(`UPDATE nextstop.site_status_receipts r SET payload=item.value
    FROM jsonb_each($1::jsonb) item WHERE r.receipt_key=item.key AND r.payload ? 'pending'`,
  [JSON.stringify(Object.fromEntries([...claimed].map(key => [key, replies.get(key) ?? {}])))]);
}
