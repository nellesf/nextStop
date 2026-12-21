import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { maximumResearchSites, siteStatusLimits, type PreferredTask } from "../application/site-status-task.js";
import { registerCCS } from "../domain/ccs-accessory.js";
import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { normalizeOICPEVSEIdentity } from "../domain/evse-identity.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { near } from "../domain/motorway-operator-neighbours.js";
import { researchBrand, researchWebBrand } from "../domain/research-brands.js";
import { registerSiteOutlets } from "../persistence/german-site-discovery.js";
import type { PowerRegisterOutlet } from "../domain/local-site-power.js";
import { registerEVSEs, type Alternative, type IdentityEvidence } from "../providers/preferred-sources/alternatives.js";
import { registerScope } from "../providers/preferred-sources/public-evses.js";
import { motorwayEvidence, reviewMotorwayGroup } from "../providers/preferred-sources/review-groups.js";
import { reviewedStationHint } from "../providers/preferred-sources/pages.js";
import { reviewRenumbering } from "../persistence/renumbered-site-review.js";
import { fresh, normalized } from "../providers/preferred-sources/shared-page.js";
import type { ResearchSite, SiteProposal } from "../providers/preferred-sources/types.js";

type AlternativeLookup = (rows: readonly PowerRegisterOutlet[], brand:ResearchSite["brand"], signal:AbortSignal) =>
  Promise<readonly Alternative[] | {options:readonly Alternative[]; evidence:readonly IdentityEvidence[]}>;

export type ResearchSources = {
  reserve(signal: AbortSignal, deviceReview?: true): Promise<boolean>;
  research(sites: readonly ResearchSite[], signal: AbortSignal, deviceReview?: true): Promise<readonly SiteProposal[]>;
  report?(counts: { reserved: boolean; requested: number; proposed: number; verified: number; disagreements: number;
    completeOptions: number; partialOptions: number; directApi:number }): void;
} & ({ readonly webOnly:true; alternatives?: AlternativeLookup } | { readonly webOnly?:never; alternatives: AlternativeLookup });

interface Candidate {
  key: string;
  site: ResearchSite;
  capacitySites?: ResearchSite[];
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

function modelOption({operator,address,city,postalCode,meters,outlets,reviewGroup,fetchedAt}:Alternative) {
  return {
    ...(reviewGroup && {reviewGroup}),
    operator,address,city,postalCode,meters,fetchedAt,powerKW:outlets.map(o=>o.powerKW).sort((a,b)=>a-b),
    outlets:outlets.flatMap(({evseId,powerKW,state,observedAt})=>evseId ?
      [{evseId,powerKW,state,...(observedAt && {statusChangedAt:observedAt})}] : []),
    free:outlets.filter(o=>o.state==="available").length,blocked:outlets.filter(o=>o.state==="unavailable").length,
    unknown:outlets.filter(o=>o.state==="unknown").length,
  };
}

// A single signed operator selection can span adjacent independent sites.
// Each address needs its own decision. No site is counted twice or used
// as a substitute for an unanswered neighbour.
function capacityCandidate(rows:PowerRegisterOutlet[], brand:ResearchSite["brand"], key:string, index:number,
  alternatives:readonly Alternative[], now:number):Candidate | undefined {
  const capacitySites:ResearchSite[]=[];
  const indices=alternatives.flatMap(a=>a.registerIndices ?? []).sort((a,b)=>a-b);
  if (alternatives.length>maximumResearchSites || indices.length!==rows.length ||
      indices.some((value,i)=>value!==i)) return;
  for (const [i,item] of alternatives.entries()) {
    if (item.reviewGroup!=="capacity" || !item.registerIndices?.length || !item.outlets.length ||
        !fresh(Date.parse(item.fetchedAt),now) || item.outlets.some(o=>!o.evseId || !o.observedAt ||
        o.state==="unknown" || !(Date.parse(o.observedAt)<=Date.parse(item.fetchedAt)))) return;
    const group=item.registerIndices.map(n=>rows[n]!);
    const first=group[0]!;
    capacitySites.push({key:"s"+(index+i*maximumResearchSites),brand,operator:first.operator,
      street:first.street,houseNumber:first.number ?? "",postalCode:first.postal,city:first.city,
      register:registerEVSEs(group),powerKW:group.map(r=>r.power).sort((a,b)=>a-b),options:[modelOption(item)]});
  }
  return {key,site:capacitySites[0]!,capacitySites,pointIds:rows.map(r=>r.id),powers:rows.map(r=>r.power),
    alternatives,direct:false,registerOnly:false,sameAddress:false};
}

function capacityReceipt(candidate:Candidate, proposals:readonly SiteProposal[], now:number) {
  if (!candidate.capacitySites?.every(site=>{
    const decisions=proposals.filter(p=>p.key===site.key);
    const p=decisions[0];
    return decisions.length===1 && p?.choice===0 && !p.web && !p.updates?.length;
  })) return;
  const {pointIds,powers,alternatives,site}=candidate;
  const fetchedAt=alternatives[0]!.fetchedAt;
  if (!fresh(Date.parse(fetchedAt),now) || alternatives.some(a=>a.fetchedAt!==fetchedAt)) return;
  const inventories=alternatives.map(({locationId,providerId,contentHash,sourceUrl,registerIndices,outlets})=>
    ({locationId,providerId,contentHash,sourceUrl,registerIndices,outlets}));
  const outlets=inventories.flatMap(i=>i.outlets);
  return {pointIds,source:site.brand,qualityTier:"reviewed_api",status:{reviewGroup:"capacity",inventories,
    total:outlets.length,free:outlets.filter(o=>o.state==="available").length,originalPowers:powers,
    observedAt:new Date(Math.max(...outlets.map(o=>Date.parse(o.observedAt!)))).toISOString(),fetchedAt,
    contentHash:createHash("sha256").update(JSON.stringify(inventories)).digest("hex")}};
}

async function uncontested(pool:Pool, projectionId:string, rows:readonly PowerRegisterOutlet[], keys:string[]) {
  const unique=await pool.query(`
    SELECT 1 WHERE NOT nextstop.register_quarantine_key_conflict($1,$2::text[])
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
        AND p.canonical_evse_identity=ANY($2) AND NOT p.charging_point_id=ANY($3::uuid[]))
      AND NOT EXISTS (SELECT FROM nextstop.projection_conflicts c WHERE c.projection_id=$1
        AND c.canonical_evse_identity=ANY($2))`,[projectionId,keys,rows.map(r=>r.id)]);
  return unique.rowCount===1;
}

// Only a published register location can supply the public station pin.
// Keep driver coordinates, routing, internal keys and qualifications private.
async function candidate(pool: Pool, projectionId: string, anchor: string, key: string, index: number,
  sources:ResearchSources, signal:AbortSignal, now:()=>Date): Promise<Candidate | undefined> {
  const local = await registerSiteOutlets(pool, { projectionId, anchorLocationId: anchor });
  const first = local.find(row => row.location === anchor &&
    row.connectors.some(c => c.sourceValue === registerCCS && c.maximumPowerKW === row.power));
  if (!first || local.length > maximumLocalSiteOutlets || !first.street || !first.city ||
      !/^\d{5}$/u.test(first.postal)) return;
  // Recheck the public register rows even for jobs dispatched by another revision.
  const brand = sources.webOnly ? researchWebBrand(first.operator) : researchBrand(first.operator);
  if (!brand || (sources.webOnly && !registerScope(local))) return;
  const motorway = reviewMotorwayGroup(local,first);
  const rows = motorway ?? local.filter(row => row.connectors.some(c => c.sourceValue === registerCCS &&
    c.maximumPowerKW === row.power) && near(first,row,germanLiveSiteMatchRadiusMeters));
  if (!rows.includes(first) || rows.some(row=>row.postal!==first.postal || row.city!==first.city)) return;
  const keys = rows.flatMap(row => row.key ? [row.key] : []);
  const numbers = new Set(brand === "shell" ? rows.flatMap(row => /^(\d{6,12})_/u.exec(row.name)?.[1] ?? []) : []);
  // Use the same civic spelling check as the source inventory. A literal
  // "Str." vs "Straße" must not turn one site into two different addresses.
  const address=normalized(first.street+" "+first.number);
  const sameAddress = !!first.number && first.number !== "0" && rows.every(row=>
    row.number===first.number && (row.street===first.street ||
      (near(row,first,germanGeographicMatchRadiusMeters) && normalized(row.street+" "+row.number)===address)));
  if (new Set(keys).size !== keys.length || numbers.size > 1) return;
  const nearby = sources.webOnly ? [] : await sources.alternatives(rows,brand,signal).catch(()=>[]);
  const offered="options" in nearby ? nearby.options : nearby;
  if (offered.some(o=>o.reviewGroup==="capacity")) {
    if (motorway || local.length!==rows.length) return;
    return capacityCandidate(rows,brand,key,index,offered,+now());
  }
  const evidence = "evidence" in nearby ? nearby.evidence.filter(item=>fresh(Date.parse(item.fetchedAt),+now())) : [];
  let alternatives = offered.filter(option =>
    (option.reviewGroup==="motorway")===!!motorway &&
    fresh(Date.parse(option.fetchedAt),+now()) && option.outlets.length===rows.length &&
    option.outlets.every(outlet=>(outlet.observedAt===undefined ? outlet.state==="unknown" :
      Date.parse(outlet.observedAt)<=Date.parse(option.fetchedAt)) &&
      Number.isSafeInteger(outlet.powerKW) && outlet.powerKW>0));
  if (motorway && !alternatives.length) return;
  const register=registerEVSEs(rows);
  // A named site can span two register pins. Require the complete, isolated
  // option, including the IDs missing from the register, on either anchor.
  const named = alternatives.length===1 ? alternatives[0]?.namedSite : undefined;
  if (named) {
    const ids=alternatives[0]!.outlets.flatMap(o=>o.evseId ?? []);
    if (motorway || offered.length!==1 || local.length!==rows.length || register.length<2 ||
        ids.length!==rows.length || new Set(ids).size!==rows.length ||
        !await uncontested(pool,projectionId,rows,ids)) return;
  } else if (!sources.webOnly && !sameAddress && rows.some(row=>!near(row,first,1))) return;
  const registerOnly=alternatives.some(a=>a.reviewGroup==="renumbered" || a.reviewGroup==="reissued") &&
    !(await reviewRenumbering(pool,projectionId,local,rows));
  if (registerOnly) {
    // A surviving old key vetoes the replacement, not a fresh report on
    // that exact public ID. Ambiguous register keys still veto both.
    if (rows.length!==local.length || register.length!==rows.length || keys.length!==rows.length) return;
    if (!await uncontested(pool,projectionId,rows,keys)) return;
    alternatives=[];
  }
  const options = alternatives.map(modelOption);
  const side=motorwayEvidence(rows);
  const pin = named ? rows.find(r=>r.street===named.street && r.number===named.houseNumber) : first;
  if (!pin) return;
  const reviewedStationURL=reviewedStationHint(rows,brand,[...numbers][0]);
  const site: ResearchSite = { key: "s" + index, brand, street: named?.street ?? first.street,
    houseNumber: named?.houseNumber ?? first.number ?? "",
    stationPin:{latitude:pin.latitude,longitude:pin.longitude},
    ...(reviewedStationURL && {reviewedStationURL}),
    ...(named && {serviceArea:named.serviceArea,verifiedNamedSite:true}),
    ...(side && {serviceArea:side.own.street}),
    operator:first.operator,register:sources.webOnly ? register.map(r=>({...r,state:"unknown" as const})) : register,
    ...(!named && !sameAddress && rows.every(row=>near(row,first,1)) &&
      {coLocatedAddresses:[...new Set(rows.map(r=>[r.street,r.number].join(" ").trim()))]}),
    evidence:registerOnly ? [] : evidence.flatMap(item=>item.outlets.map(({evseId,powerKW,state,observedAt})=>
      ({evseId,powerKW,state,...(observedAt && {statusChangedAt:observedAt})}))),
    ...(numbers.size ? {stationNumber:[...numbers][0]!} : {}),
    city: first.city, postalCode: first.postal, powerKW: rows.map(row => row.power).sort((a,b) => a-b), options };
  const complete=local.every(row=>rows.includes(row) || !near(first,row,germanLiveSiteMatchRadiusMeters) ||
    !row.connectors.some(c=>c.sourceValue===registerCCS));
  const countable = !named && sameAddress && !rows.some(row=>row.directional) && complete;
  // A web counter cannot identify the selected subset across addresses or directions.
  // Exact register IDs can still support individual reports without any API baseline.
  if (sources.webOnly && !countable && !register.length) return;
  return {key,site:sources.webOnly && !countable ? {...site,pointUpdatesOnly:true} : site,
    pointIds:rows.map(row => row.id),powers:rows.map(row=>row.power),alternatives,
    direct:!sources.webOnly && !named && complete && unambiguous(rows,site,sameAddress),
    registerOnly:registerOnly || (!!sources.webOnly && !countable),sameAddress:countable};
}

// The named-site proof applies to this exact public inventory. It cannot
// establish that a new power group or a smaller live subset is the whole site.
function matchesNamedInventory(site:ResearchSite,web:NonNullable<SiteProposal["web"]>) {
  if (web.total!==site.powerKW.length || site.options.length!==1) return false;
  const ratings = new Set(site.powerKW);
  if (!web.groups?.length) return ratings.size===1;
  return web.groups.length===ratings.size && [...ratings].every(kw=>
    web.groups!.find(g=>g.powerKW===kw)?.total===site.powerKW.filter(p=>p===kw).length);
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
  const requests=unresolved.flatMap(c=>c.capacitySites ?? [c.site]);
  const allowed = requests.length>0 && requests.length<=maximumResearchSites &&
    await sources.reserve(signal, task.deviceReview).catch(() => false);
  const proposals = allowed ? await sources.research(requests,signal,task.deviceReview).catch(()=>[]) : [];
  let disagreements = 0;
  for (const candidate of unresolved) {
    const {key,site,pointIds,powers,alternatives,sameAddress}=candidate;
    if (candidate.capacitySites) {
      const receipt=capacityReceipt(candidate,proposals,+now());
      if (receipt) replies.set(key,receipt);
      continue;
    }
    const matches = proposals.filter(p=>p.key===site.key);
    const proposal = matches[0];
    if (!proposal || matches.length!==1) continue;
    const {web,choice,updates} = proposal;
    if (sources.webOnly && (choice!==null || (web && updates?.length) ||
        updates?.some(u=>!site.register?.some(r=>r.evseId===u.evseId)))) continue;
    if (site.verifiedNamedSite && updates?.length && (web || !updates.every(u=>
      alternatives[0]?.outlets.some(o=>o.evseId===u.evseId && o.state==="unknown" && u.powerKW===o.powerKW)))) continue;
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
    } else if (web && choice===null && (sameAddress || (site.verifiedNamedSite && matchesNamedInventory(site,web))) &&
        (web.total===pointIds.length || web.groups?.length) &&
        fresh(Date.parse(web.observedAt),+now())) {
      if (site.options.some(o=>o.free>web.free || o.blocked>web.total-web.free)) disagreements++;
      replies.set(key,{pointIds,source:site.brand,qualityTier:"web",status:{...web,
        fetchedAt:now().toISOString(),powerKW:powers,originalPowers:powers}});
    } else if (!web && choice!==null) {
      const receipt=inventoryReceipt(candidate,choice,"reviewed_api",+now());
      if (receipt) replies.set(key,receipt);
    }
  }
  const options=candidates.flatMap(c=>c.capacitySites ?? [c.site]).flatMap(s=>s.options);
  sources.report?.({reserved:allowed && !task.deviceReview,requested:requests.length,directApi,proposed:proposals.length,verified:replies.size,disagreements,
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
