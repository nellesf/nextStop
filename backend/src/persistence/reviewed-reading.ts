import { normalizeOICPEVSEIdentity } from "../domain/evse-identity.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { researchBrand } from "../domain/research-brands.js";
import { relayBase } from "../providers/mobilithek/sources.js";
import { capacityPublisher } from "../providers/preferred-sources/capacity.js";
import { domains,sourceURL } from "../providers/preferred-sources/pages.js";
import { fresh,record } from "../providers/preferred-sources/shared-page.js";
import { maxCitations } from "../providers/preferred-sources/web-evidence.js";
import type { AvailabilityRow } from "./postgres-candidate-availability.js";

interface Count { total:number; free:number; blocked:number }
const integer = (n:unknown,max=maximumLocalSiteOutlets):n is number =>
  typeof n==="number" && Number.isSafeInteger(n) && n>=0 && n<=max;
const power = (n:unknown):n is number => integer(n,10000) && n>0;
const digest = (s:unknown) => typeof s==="string" && /^[a-f0-9]{64}$/u.test(s);
function tally(outlets:readonly {state:string}[]):Count {
  return {total:outlets.length,free:outlets.filter(o=>o.state==="available").length,
    blocked:outlets.filter(o=>o.state==="unavailable").length};
}

function byPower(groups:unknown,minimum:number,free:unknown,total:unknown) {
  if (!Array.isArray(groups) || !groups.length || !integer(total) || !total || !integer(free,total)) return;
  let points=0,available=0;
  const seen=new Set<number>();
  const result={total:0,free:0,blocked:0};
  for (const group of groups as unknown[]) {
    if (!record(group) || !power(group.powerKW) || seen.has(group.powerKW) ||
      !integer(group.total) || !group.total || !integer(group.free,group.total)) return;
    points+=group.total;
    available+=group.free;
    seen.add(group.powerKW);
    if (group.powerKW<minimum) continue;
    result.total+=group.total;
    result.free+=group.free;
    result.blocked+=group.total-group.free;
  }
  return points===total && available===free ? result : undefined;
}

function patch(row:AvailabilityRow,status:Record<string,unknown>,minimum:number,now:number,
  powers:number[],urls:Set<string>) {
  const {base,updates}=status;
  if (!Array.isArray(updates) || !updates.length || updates.length>powers.length) return;
  let outlets:{evseId:string|null; state:string; powerKW:number}[]=[];
  if (base!==undefined) {
    if (!record(base) || !digest(base.contentHash) || typeof base.fetchedAt!=="string" ||
      !fresh(Date.parse(base.fetchedAt),now) || !Array.isArray(base.outlets) || base.outlets.length!==powers.length) return;
    for (const item of base.outlets as unknown[]) {
      if (!record(item) || !power(item.powerKW) || typeof item.evseId!=="string" ||
        normalizeOICPEVSEIdentity(item.evseId)!==item.evseId || typeof item.state!=="string" ||
        !["available","unavailable","unknown"].includes(item.state)) return;
      outlets.push({evseId:item.evseId,powerKW:item.powerKW,state:item.state});
    }
    if (new Set(outlets.map(o=>o.evseId)).size!==powers.length) return;
  } else {
    // Only use directly joined states. A partial anonymous site sum cannot
    // tell us whether this particular ID already contributed to the result.
    if (!row.researchStates || row.researchStates.length!==row.total) return;
    const selected=powers.filter(p=>p>=minimum);
    outlets=row.researchStates.map(({evseId,state},i)=>({evseId,powerKW:selected[i]!,
      state:state==="available"?state:["occupied","reserved","out_of_service"].includes(state)?"unavailable":"unknown"}));
    const prior=tally(outlets);
    if (prior.free!==row.knownAvailable || prior.blocked!==row.knownUnavailable) return;
  }
  const touched=new Set<string>(),used=new Set<string>();
  for (const u of updates as unknown[]) {
    if (!record(u) || typeof u.evseId!=="string" || normalizeOICPEVSEIdentity(u.evseId)!==u.evseId ||
        touched.has(u.evseId) || !power(u.powerKW) || !digest(u.contentHash) ||
        typeof u.url!=="string" || !urls.has(u.url) || typeof u.observedAt!=="string" ||
        !fresh(Date.parse(u.observedAt),now) || (u.state!=="available" && u.state!=="unavailable")) return;
    const matches=outlets.filter(o=>o.evseId===u.evseId);
    if (matches.length!==1) return;
    const item=matches[0]!;
    touched.add(u.evseId);
    if (item.powerKW<minimum && u.powerKW<minimum) continue;
    used.add(u.url);
    item.powerKW=u.powerKW;
    item.state=u.state;
  }
  if (!used.size || used.size!==urls.size) return;
  const result=tally(outlets.filter(o=>o.powerKW>=minimum));
  if (result.free+result.blocked<result.total && (result.total!==row.total ||
      result.free+result.blocked<=row.knownAvailable+row.knownUnavailable)) return;
  return result;
}

// Only a model-selected, complete and disjoint set of API inventories can
// correct the signed register count. All counts come from outlet readings.
function capacityReading(row:AvailabilityRow, status:Record<string,unknown>, powers:number[], minimum:number,
  brand:NonNullable<ReturnType<typeof researchBrand>>, fetched:number) {
  const sources=new Set<string>(),keys=new Set<string>(),indices=new Set<number>();
  const {inventories}=status;
  if (!Array.isArray(inventories) || !inventories.length || inventories.length>maxCitations ||
      status.updates!==undefined || status.groups!==undefined || status.outlets!==undefined ||
      status.reviewFloor!==undefined || !integer(status.total) || !integer(status.free,status.total)) return;
  let free=0,latest=-Infinity,changed=false;
  const counts={total:0,free:0,blocked:0};
  const links:string[]=[];
  for (const site of inventories as unknown[]) {
    if (!record(site) || !capacityPublisher(brand,site.providerId) || !digest(site.contentHash) ||
        typeof site.locationId!=="string" || !/^[1-9]\d{0,18}$/u.test(site.locationId) ||
        site.sourceUrl!==relayBase+"/ocpi/3.0/locations/"+site.locationId || sources.has(site.locationId) ||
        !Array.isArray(site.registerIndices) || !site.registerIndices.length ||
        !Array.isArray(site.outlets) || !site.outlets.length || site.outlets.length>maximumLocalSiteOutlets) return;
    sources.add(site.locationId);
    const ratings=new Set<number>(),reported=new Set<number>();
    for (const i of site.registerIndices as unknown[]) {
      if (!integer(i,powers.length-1) || indices.has(i)) return;
      indices.add(i);
      ratings.add(powers[i]!);
    }
    const before=counts.total;
    for (const o of site.outlets as unknown[]) {
      if (!record(o) || !power(o.powerKW) || !ratings.has(o.powerKW) ||
          typeof o.evseId!=="string" || normalizeOICPEVSEIdentity(o.evseId)!==o.evseId ||
          keys.has(o.evseId) || (o.state!=="available" && o.state!=="unavailable") ||
          typeof o.observedAt!=="string" || !(Date.parse(o.observedAt)<=fetched)) return;
      keys.add(o.evseId);
      reported.add(o.powerKW);
      free+=Number(o.state==="available");
      latest=Math.max(latest,Date.parse(o.observedAt));
      if (o.powerKW<minimum) continue;
      counts.total++;
      if (o.state==="available") counts.free++;
      else counts.blocked++;
    }
    if (ratings.size!==reported.size) return;
    if (site.outlets.length!==site.registerIndices.length) changed=true;
    if (counts.total>before) links.push(site.sourceUrl);
  }
  if (!changed || !links.length || indices.size!==powers.length || status.free!==free ||
      status.total!==keys.size || status.observedAt!==new Date(latest).toISOString() ||
      counts.free<row.knownAvailable || counts.blocked<row.knownUnavailable) return;
  return {...row,total:counts.total,knownAvailable:counts.free,knownUnavailable:counts.blocked,
    ...(counts.total!==row.total && {verifiedTotal:counts.total,voltage800:0,reported800:0}),
    researchURL:links[0]!,researchURLs:links,observedAt:new Date(latest),staleReportAt:null};
}

/** All structural changes are scoped to this search. Only the API sees the
 * selected IDs and power threshold. Never apply the entire site's counts
 * to a subset or accept an identifier-only update against an anonymous sum. */
export function reviewedReading(row:AvailabilityRow,reply:Record<string,unknown>,now:Date,minimum:number,v2:boolean) {
  const brand=researchBrand(row.operatorName);
  const {status,pointIds}=reply;
  if (!brand || reply.source!==brand || !record(status) || !row.researchPoints || !Array.isArray(pointIds) ||
      !pointIds.length || pointIds.length>maximumLocalSiteOutlets || new Set(pointIds).size!==pointIds.length ||
      typeof status.fetchedAt!=="string" || !fresh(Date.parse(status.fetchedAt),+now) ||
      !digest(status.contentHash) || typeof status.observedAt!=="string") return;
  const powers:unknown=status.originalPowers ?? status.powerKW;
  if (!Array.isArray(powers) || powers.length!==pointIds.length || !powers.every(power)) return;
  const eligible=pointIds.filter((_,i)=>powers[i]!>=minimum);
  if (eligible.length!==row.total || eligible.some((id,i)=>id!==row.researchPoints?.[i])) return;
  const observed=Date.parse(status.observedAt);
  if (!Number.isFinite(observed) || observed>Date.parse(status.fetchedAt)+10_000) return;
  if (status.reviewGroup==="capacity") {
    if (!v2 || reply.qualityTier!=="reviewed_api") return;
    return capacityReading(row,status,powers,minimum,brand,Date.parse(status.fetchedAt));
  }
  const web=reply.qualityTier==="web";
  const urls=new Set<string>();
  if (web) {
    if (!fresh(observed,+now)) return;
    const links=status.urls ?? [status.url];
    if (!Array.isArray(links) || !links.length || links.length>maxCitations || links[0]!==status.url) return;
    for (const value of links as unknown[]) {
      const url=sourceURL(brand,value);
      if (!url || urls.has(url) || (!v2 && (links.length!==1 || !domains[brand].includes(new URL(url).hostname)))) return;
      urls.add(url);
    }
  } else if (reply.qualityTier!=="reviewed_api" && reply.qualityTier!=="direct_api") return;
  const direct=reply.qualityTier==="direct_api";
  const group=status.reviewGroup;
  // A model can select a complete independently checked observation set.
  // Never apply it to a smaller register selection, an unreviewed receipt or
  // a filter that also includes the low-power motorway neighbours.
  if (group!==undefined && (reply.qualityTier!=="reviewed_api" ||
      !["renumbered","reissued","motorway"].some(value=>value===group) ||
      pointIds.length!==row.total || !Array.isArray(status.outlets) || status.outlets.length!==row.total ||
      status.groups!==undefined || status.updates!==undefined ||
      (group==="renumbered" && (brand!=="ewe" || status.providerId!=="ewe_go")) ||
      (group==="motorway" && (!power(status.reviewFloor) || minimum<=status.reviewFloor)))) return;
  if (group!=="motorway" && status.reviewFloor!==undefined) return;
  if (direct && (!Array.isArray(status.outlets) || status.outlets.length!==powers.length ||
      status.groups!==undefined || status.updates!==undefined)) return;
  let counts:Count|undefined;
  if (status.updates!==undefined) {
    if (!web || !v2 || status.groups!==undefined) return;
    counts=patch(row,status,minimum,+now,powers,urls);
  } else if (status.groups!==undefined) {
    if (!web) return;
    counts=byPower(status.groups,minimum,status.free,status.total);
  } else if (!web && Array.isArray(status.outlets) && status.outlets.length===powers.length) {
    const outlets:{powerKW:number;state:string}[]=[];
    const keys=new Set<string>();
    for (const outlet of status.outlets as unknown[]) {
      if (!record(outlet) || !power(outlet.powerKW) || (outlet.state!=="available" && outlet.state!=="unavailable")) return;
      if (group!==undefined && (typeof outlet.observedAt!=="string" ||
          !(Date.parse(outlet.observedAt)<=Date.parse(status.fetchedAt)) || outlet.powerKW<minimum ||
          (group==="renumbered" && (typeof outlet.evseId!=="string" || !/^DEEWEE\d{6}S\d{4}$/u.test(outlet.evseId))))) return;
      if (direct || group!==undefined) {
        if (typeof outlet.evseId!=="string" || normalizeOICPEVSEIdentity(outlet.evseId)!==outlet.evseId ||
            keys.has(outlet.evseId)) return;
        keys.add(outlet.evseId);
      }
      outlets.push({powerKW:outlet.powerKW,state:outlet.state});
    }
    if (direct || group==="motorway") {
      const sorted=outlets.map(o=>o.powerKW).sort((a,b)=>a-b);
      if ([...powers].sort((a,b)=>a-b).some((p,i)=>p!==sorted[i])) return;
    }
    if (tally(outlets).free!==status.free || outlets.length!==status.total) return;
    counts=tally(outlets.filter(o=>o.powerKW>=minimum));
    if (counts.total!==row.total) return;
  } else {
    if (pointIds.length!==row.total || status.total!==row.total || !integer(status.free,row.total) ||
      !Array.isArray(status.powerKW) || status.powerKW.length!==row.total ||
      !status.powerKW.every(n=>power(n) && n>=minimum)) return;
    counts={total:row.total,free:status.free,blocked:row.total-status.free};
  }
  if (!counts || (counts.total!==row.total && (!web || !v2))) return;
  const links=[...urls],url=links[0];
  return {...row,total:counts.total,knownAvailable:counts.free,knownUnavailable:counts.blocked,
    ...(counts.total!==row.total && {verifiedTotal:counts.total,voltage800:0,reported800:0}),
    ...(url && {researchURL:url,...(v2 && {researchURLs:links})}),observedAt:new Date(observed),staleReportAt:null};
}
