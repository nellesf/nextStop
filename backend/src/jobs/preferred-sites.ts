import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type PreferredTask } from "../application/site-status-task.js";
import { registerCCS } from "../domain/ccs-accessory.js";
import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { near } from "../domain/motorway-operator-neighbours.js";
import { hasStationPageReader, researchBrand } from "../domain/research-brands.js";
import { registerSiteOutlets } from "../persistence/german-site-discovery.js";
import { directPageURL } from "../providers/preferred-sources/pages.js";
import type { ResearchSite, SiteProposal, VerifiedSiteStatus } from "../providers/preferred-sources/types.js";

export interface ResearchSources {
  reserve(signal: AbortSignal): Promise<boolean>;
  research(sites: readonly ResearchSite[], signal: AbortSignal): Promise<readonly SiteProposal[]>;
  verify(site: ResearchSite, proposal: SiteProposal, signal: AbortSignal): Promise<VerifiedSiteStatus | undefined>;
  report?(counts: { reserved: boolean; requested: number; proposed: number; verified: number; disagreements: number }): void;
}

interface Candidate {
  key: string;
  site: ResearchSite;
  pointIds: string[];
}

// Reconstruct the public equipment from the projection. No client-supplied
// addresses, links, power thresholds or IDs are sent to the model.
async function candidate(pool: Pool, projectionId: string, anchor: string, key: string, index: number): Promise<Candidate | undefined> {
  const rows = await registerSiteOutlets(pool, { projectionId, anchorLocationId: anchor });
  const first = rows.find(row => row.location === anchor);
  if (!first || rows.length > maximumLocalSiteOutlets || !first.street || !first.city ||
      !first.number || first.number === "0" || !/^\d{5}$/u.test(first.postal)) return;
  const brand = researchBrand(first.operator);
  const keys = rows.flatMap(row => row.key ? [row.key] : []);
  const numbers = new Set(brand === "shell" ? rows.flatMap(row => /^(\d{6,12})_/u.exec(row.name)?.[1] ?? []) : []);
  if (numbers.size > 1) return;
  if (!brand || new Set(keys).size !== keys.length || rows.some(row =>
    row.street !== first.street || row.number !== first.number || row.postal !== first.postal ||
    row.city !== first.city || !near(first,row,germanLiveSiteMatchRadiusMeters) ||
    !row.connectors.some(c => c.sourceValue === registerCCS && c.maximumPowerKW === row.power))) return;
  const site: ResearchSite = { key: "s" + index, brand, street: first.street, houseNumber: first.number,
    ...(numbers.size ? {stationNumber:[...numbers][0]!} : {}),
    city: first.city, postalCode: first.postal, registerKeys: keys, powerKW: rows.map(row => row.power).sort((a,b) => a-b) };
  return {key,site,pointIds:rows.map(row => row.id)};
}

async function collect(pool: Pool, task: PreferredTask, keys: Set<string>, sources: ResearchSources,
  signal: AbortSignal, replies: Map<string,object>) {
  const candidates: Candidate[] = [];
  for (const {anchor,key} of task.sites) {
    if (!keys.has(key)) continue;
    signal.throwIfAborted();
    const item = await candidate(pool, task.projectionId, anchor, key, candidates.length);
    if (item && hasStationPageReader(item.site.brand) &&
      (item.site.brand === "ewe" || item.site.powerKW.every(power => power === item.site.powerKW[0]))) {
      candidates.push(item);
    }
  }
  if (!candidates.length) return;
  // Avoid paid discovery for known station paths. Only JET slugs can change.
  // A second Shell URL for the same station number returns the same document.
  const missing: Candidate[] = [];
  let verified = 0, disagreements = 0;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    const {site,key,pointIds} = candidate;
    const url = directPageURL(site);
    const status = url && await sources.verify(site,{key:site.key,url,free:null,total:null},signal).catch(() => undefined);
    if (!status || signal.aborted) {
      if (!url || site.brand !== "shell") missing.push(candidate);
      continue;
    }
    replies.set(key, { pointIds, status, source:site.brand, qualityTier:"operator" });
    verified++;
  }
  signal.throwIfAborted();
  const reserved = missing.length > 0 && await sources.reserve(signal).catch(() => false);
  const proposals = reserved ? await sources.research(missing.map(item => item.site),signal).catch(() => []) : [];
  for (const {key,site,pointIds} of missing) {
    if (signal.aborted) break;
    const hint = proposals.find(p => p.key === site.key);
    const url = hint?.url;
    if (!url || url === directPageURL(site)) continue;
    const status = await sources.verify(site, {key:site.key,url,free:null,total:null},signal).catch(() => undefined);
    if (status && !signal.aborted) {
      replies.set(key, { pointIds, status, source:site.brand, qualityTier:"operator" });
      if (hint && hint.free !== null && hint.free !== status.free) disagreements++;
      verified++;
    }
  }
  sources.report?.({reserved, requested:candidates.length, proposed:proposals.length, verified, disagreements});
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
      await collect(pool,task,claimed,sources,AbortSignal.timeout(remaining),replies);
    }
  } catch {
    report(new Error("Station research could not be completed."));
  }
  if (+now() > finishBy) replies.clear();
  await pool.query(`UPDATE nextstop.site_status_receipts r SET payload=item.value
    FROM jsonb_each($1::jsonb) item WHERE r.receipt_key=item.key AND r.payload ? 'pending'`,
  [JSON.stringify(Object.fromEntries([...claimed].map(key => [key, replies.get(key) ?? {}])))]);
}
