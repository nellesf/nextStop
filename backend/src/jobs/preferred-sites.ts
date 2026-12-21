import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type PreferredTask } from "../application/site-status-task.js";
import { registerCCS } from "../domain/ccs-accessory.js";
import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { normalizeOICPEVSEIdentity } from "../domain/evse-identity.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { near } from "../domain/motorway-operator-neighbours.js";
import { researchBrand } from "../domain/research-brands.js";
import { registerSiteOutlets } from "../persistence/german-site-discovery.js";
import type { PowerRegisterOutlet } from "../domain/local-site-power.js";
import { registerEVSEs, type Alternative, type IdentityEvidence } from "../providers/preferred-sources/alternatives.js";
import { motorwayEvidence, reviewMotorwayGroup } from "../providers/preferred-sources/review-groups.js";
import { reviewRenumbering } from "../persistence/renumbered-site-review.js";
import { fresh, normalized } from "../providers/preferred-sources/shared-page.js";
import type { ResearchSite, SiteProposal } from "../providers/preferred-sources/types.js";

export interface ResearchSources {
  reserve(signal: AbortSignal): Promise<boolean>;
  research(sites: readonly ResearchSite[], signal: AbortSignal): Promise<readonly SiteProposal[]>;
  alternatives(rows: readonly PowerRegisterOutlet[], brand:ResearchSite["brand"], signal:AbortSignal): Promise<readonly Alternative[] | {options:readonly Alternative[]; evidence:readonly IdentityEvidence[]}>;
  report?(counts: { reserved: boolean; requested: number; proposed: number; verified: number; disagreements: number;
    completeOptions: number; partialOptions: number; directApi:number }): void;
}

interface Candidate {
  key: string;
  site: ResearchSite;
  pointIds: string[];
  alternatives: readonly Alternative[];
  sameAddress: boolean;
  registerOnly: boolean;
  direct:boolean;
  powers: number[];
}

// alternatives() already excludes competing publishers, incomplete coverage,
// connector conflicts, reused IDs and unverified operators. Require a second
// proof here before bypassing review. Anonymous points never receive an ID.
function unambiguous(rows:readonly PowerRegisterOutlet[], site:ResearchSite, sameAddress:boolean) {
  const option=site.options[0], ids=site.register ?? [];
  if (!option || option.reviewGroup || site.options.length!==1 || option.unknown!==0 || option.postalCode!==site.postalCode ||
      !option.outlets || option.outlets.length!==rows.length || !Number.isSafeInteger(option.meters) ||
      option.meters<0 || option.meters>germanLiveSiteMatchRadiusMeters ||
      option.free+option.blocked!==rows.length || option.powerKW.some((p,i)=>site.powerKW[i]!==p) ||
      rows.some(r=>r.directional || r.locationReference.motorwayServiceArea ||
        r.sourceReference.motorwayServiceArea || (r.key===null && (r.decision!=="unresolved" ||
          r.native!==null || r.providerKey!==null))) || ids.length!==rows.filter(r=>r.key).length) return false;
  const points=new Map(option.outlets.map(o=>[o.evseId,o.powerKW]));
  if (points.size!==rows.length || option.outlets.some(o=>normalizeOICPEVSEIdentity(o.evseId)!==o.evseId) ||
      ids.some(o=>points.get(o.evseId)!==o.powerKW)) return false;
  if (ids.length===rows.length) return true;
  if (normalized(site.city)!==normalized(option.city)) return false;
  const address=normalized(option.address);
  if (sameAddress) return option.meters<=germanGeographicMatchRadiusMeters &&
    normalized(site.street+" "+site.houseNumber)===address;
  // Several register labels can describe the very same pin. One of the
  // labelled installations must be independently identified at that pin.
  return option.meters===0 && rows.every(r=>!!r.number && r.number!=="0") &&
    rows.some(r=>r.key && normalized(r.street+" "+r.number)===address);
}

function inventoryReceipt(candidate:Candidate,choice:number,qualityTier:"direct_api"|"reviewed_api",now:number) {
  const {pointIds,powers,alternatives,site}=candidate;
  const item=alternatives[choice], option=site.options[choice];
  if (!item || !option || option.unknown!==0 || option.free+option.blocked!==pointIds.length ||
      (item.reviewGroup && qualityTier!=="reviewed_api") ||
      !fresh(Date.parse(item.fetchedAt),now)) return;
  const times=item.outlets.flatMap(o=>o.observedAt ? [Date.parse(o.observedAt)] : []);
  if (times.length!==pointIds.length || !times.every(Number.isFinite)) return;
  return {pointIds,source:site.brand,qualityTier,status:{total:pointIds.length,
    ...(item.reviewGroup && {reviewGroup:item.reviewGroup}),
    ...(item.reviewFloor!==undefined && {reviewFloor:item.reviewFloor}),
    free:option.free,powerKW:option.powerKW,originalPowers:powers,outlets:item.outlets,fetchedAt:item.fetchedAt,
    providerId:item.providerId,locationId:item.locationId,contentHash:item.contentHash,sourceUrl:item.sourceUrl,
    observedAt:new Date(Math.max(...times)).toISOString()}};
}

// Reconstruct public equipment here. Never send a search, coordinates, keys,
// a profile, or qualified membership to the model.
async function candidate(pool: Pool, projectionId: string, anchor: string, key: string, index: number,
  sources:ResearchSources, signal:AbortSignal, now:()=>Date): Promise<Candidate | undefined> {
  const local = await registerSiteOutlets(pool, { projectionId, anchorLocationId: anchor });
  const first = local.find(row => row.location === anchor &&
    row.connectors.some(c => c.sourceValue === registerCCS && c.maximumPowerKW === row.power));
  if (!first || local.length > maximumLocalSiteOutlets || !first.street || !first.city ||
      !/^\d{5}$/u.test(first.postal)) return;
  const brand = researchBrand(first.operator);
  if (!brand) return;
  const motorway = reviewMotorwayGroup(local,first);
  const rows = motorway ?? local.filter(row => row.connectors.some(c => c.sourceValue === registerCCS &&
    c.maximumPowerKW === row.power) && near(first,row,germanLiveSiteMatchRadiusMeters));
  if (!rows.includes(first) || rows.some(row=>row.postal!==first.postal || row.city!==first.city)) return;
  const keys = rows.flatMap(row => row.key ? [row.key] : []);
  const numbers = new Set(brand === "shell" ? rows.flatMap(row => /^(\d{6,12})_/u.exec(row.name)?.[1] ?? []) : []);
  const sameAddress = !!first.number && first.number !== "0" && rows.every(row=>row.street===first.street && row.number===first.number);
  if (new Set(keys).size !== keys.length || numbers.size > 1 ||
      (!sameAddress && rows.some(row=>!near(row,first,1)))) return;
  const nearby = await sources.alternatives(rows,brand,signal).catch(()=>[]);
  const evidence = "evidence" in nearby ? nearby.evidence.filter(item=>fresh(Date.parse(item.fetchedAt),+now())) : [];
  let alternatives = ("options" in nearby ? nearby.options : nearby).filter(option =>
    (option.reviewGroup==="motorway")===!!motorway &&
    fresh(Date.parse(option.fetchedAt),+now()) && option.outlets.length===rows.length &&
    option.outlets.every(outlet=>(outlet.observedAt===undefined ? outlet.state==="unknown" :
      Date.parse(outlet.observedAt)<=Date.parse(option.fetchedAt)) &&
      Number.isSafeInteger(outlet.powerKW) && outlet.powerKW>0));
  if (motorway && !alternatives.length) return;
  const register=registerEVSEs(rows);
  const registerOnly=alternatives.some(a=>a.reviewGroup==="renumbered" || a.reviewGroup==="reissued") &&
    !(await reviewRenumbering(pool,projectionId,local,rows));
  if (registerOnly) {
    // A surviving old key vetoes the replacement, not a fresh report on
    // that exact public ID. Ambiguous register keys still veto both.
    if (rows.length!==local.length || register.length!==rows.length || keys.length!==rows.length) return;
    const unique=await pool.query(`
      SELECT 1 WHERE NOT nextstop.register_quarantine_key_conflict($1,$2::text[])
        AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
          AND p.canonical_evse_identity=ANY($2) AND NOT p.charging_point_id=ANY($3::uuid[]))
        AND NOT EXISTS (SELECT FROM nextstop.projection_conflicts c WHERE c.projection_id=$1
          AND c.canonical_evse_identity=ANY($2))`,[projectionId,keys,rows.map(r=>r.id)]);
    if (unique.rowCount!==1) return;
    alternatives=[];
  }
  const options = alternatives.map(({operator,address,city,postalCode,meters,outlets,reviewGroup})=>({
    ...(reviewGroup && {reviewGroup}),
    operator,address,city,postalCode,meters,powerKW:outlets.map(o=>o.powerKW).sort((a,b)=>a-b),
    outlets:outlets.flatMap(({evseId,powerKW,state})=>evseId ? [{evseId,powerKW,state}] : []),
    free:outlets.filter(o=>o.state==="available").length,blocked:outlets.filter(o=>o.state==="unavailable").length,
    unknown:outlets.filter(o=>o.state==="unknown").length,
  }));
  const side=motorwayEvidence(rows);
  const site: ResearchSite = { key: "s" + index, brand, street: first.street, houseNumber: first.number ?? "",
    ...(side && {serviceArea:side.own.street}),
    operator:first.operator,register,
    ...(!sameAddress && {coLocatedAddresses:[...new Set(rows.map(r=>[r.street,r.number].join(" ").trim()))]}),
    evidence:registerOnly ? [] : evidence.flatMap(item=>item.outlets.map(({evseId,powerKW,state})=>({evseId,powerKW,state}))),
    ...(numbers.size ? {stationNumber:[...numbers][0]!} : {}),
    city: first.city, postalCode: first.postal, powerKW: rows.map(row => row.power).sort((a,b) => a-b), options };
  const complete=local.every(row=>rows.includes(row) || !near(first,row,germanLiveSiteMatchRadiusMeters) ||
    !row.connectors.some(c=>c.sourceValue===registerCCS));
  return {key,site,pointIds:rows.map(row => row.id),powers:rows.map(row=>row.power),alternatives,
    direct:complete && unambiguous(rows,site,sameAddress),
    registerOnly,sameAddress:sameAddress && !rows.some(row=>row.directional) && complete};
}

async function collect(pool: Pool, task: PreferredTask, keys: Set<string>, sources: ResearchSources,
  signal: AbortSignal, replies: Map<string,object>, now:()=>Date, report:(error:unknown)=>void) {
  const candidates: Candidate[] = [];
  // Keep the worker's transfer limit. Leave time for one shared model request.
  const lookup = AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
  for (const {anchor,key} of task.sites) {
    if (!keys.has(key)) continue;
    signal.throwIfAborted();
    try {
      const item = await candidate(pool, task.projectionId, anchor, key, candidates.length,sources,lookup,now);
      if (item) candidates.push(item);
    } catch {
      signal.throwIfAborted();
      report(new Error("Station candidate lookup failed."));
    }
  }
  if (!candidates.length || signal.aborted) return;
  const unresolved=candidates.filter(item=>{
    const receipt=item.direct && inventoryReceipt(item,0,"direct_api",+now());
    if (!receipt) return true;
    replies.set(item.key,receipt);
    return false;
  });
  const directApi=replies.size;
  const reserved = unresolved.length>0 && await sources.reserve(signal).catch(() => false);
  const proposals = reserved ? await sources.research(unresolved.map(item=>item.site),signal).catch(()=>[]) : [];
  let disagreements = 0;
  for (const candidate of unresolved) {
    const {key,site,pointIds,powers,alternatives,sameAddress}=candidate;
    const matches = proposals.filter(p=>p.key===site.key);
    const proposal = matches[0];
    if (!proposal || matches.length!==1) continue;
    const {web,choice,updates} = proposal;
    if (candidate.registerOnly && (web || choice!==null || !updates?.length ||
        updates.some(u=>!site.register?.some(r=>r.evseId===u.evseId)))) continue;
    if (alternatives.some(a=>a.reviewGroup) && (web || updates?.length || choice===null)) continue;
    if (updates?.length && !web) {
      // Only a vetted, one-to-one inventory can supply the other states.
      // Without one, the API can still patch directly identified register points.
      const bases=alternatives.filter(o=>updates.every(u=>o.outlets.some(p=>p.evseId===u.evseId)));
      const option = choice===null ? (bases.length===1 ? bases[0] : undefined) : alternatives[choice];
      const outlets = option?.outlets;
      if ((choice!==null || option) && (!option || !outlets || !fresh(Date.parse(option.fetchedAt),+now()) ||
          !outlets.every(o=>o.evseId) || new Set(outlets.map(o=>o.evseId)).size!==pointIds.length ||
          !updates.every(u=>outlets.some(o=>o.evseId===u.evseId)))) continue;
      const urls=[...new Set(updates.map(u=>u.url))];
      const observedAt=new Date(Math.min(...updates.map(u=>Date.parse(u.observedAt)))).toISOString();
      if (!fresh(Date.parse(observedAt),+now()) || !updates.every(u=>fresh(Date.parse(u.observedAt),+now()))) continue;
      replies.set(key,{pointIds,source:site.brand,qualityTier:"web",status:{
        url:urls[0],urls,updates,observedAt,powerKW:powers,originalPowers:powers,
        fetchedAt:now().toISOString(),contentHash:createHash("sha256").update(JSON.stringify(updates)).digest("hex"),
        ...(option && {base:{outlets,fetchedAt:option.fetchedAt,contentHash:option.contentHash,
          locationId:option.locationId,providerId:option.providerId,sourceUrl:option.sourceUrl}}),
      }});
    } else if (web && choice===null && sameAddress && (web.total===pointIds.length || web.groups?.length) &&
        fresh(Date.parse(web.observedAt),+now())) {
      if (site.options.some(o=>o.free>web.free || o.blocked>web.total-web.free)) disagreements++;
      replies.set(key,{pointIds,source:site.brand,qualityTier:"web",status:{...web,
        fetchedAt:now().toISOString(),powerKW:powers,originalPowers:powers}});
    } else if (!web && choice!==null) {
      const receipt=inventoryReceipt(candidate,choice,"reviewed_api",+now());
      if (receipt) replies.set(key,receipt);
    }
  }
  const options=candidates.flatMap(c=>c.site.options);
  sources.report?.({reserved,requested:unresolved.length,directApi,proposed:proposals.length,verified:replies.size,disagreements,
    completeOptions:options.filter(o=>o.unknown===0).length,partialOptions:options.filter(o=>o.unknown>0).length});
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
      await collect(pool,task,claimed,sources,AbortSignal.timeout(remaining),replies,now,report);
    }
  } catch {
    report(new Error("Station research could not be completed."));
  }
  if (+now() > finishBy) replies.clear();
  await pool.query(`UPDATE nextstop.site_status_receipts r SET payload=item.value
    FROM jsonb_each($1::jsonb) item WHERE r.receipt_key=item.key AND r.payload ? 'pending'`,
  [JSON.stringify(Object.fromEntries([...claimed].map(key => [key, replies.get(key) ?? {}])))]);
}
