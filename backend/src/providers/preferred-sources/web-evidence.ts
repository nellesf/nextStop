import { createHash } from "node:crypto";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { sourceURL } from "./pages.js";
import { fresh, normalized, record } from "./shared-page.js";
import type { PowerCount, ResearchSite, SiteProposal, VerifiedOutlet } from "./types.js";

export const maxCitations = 20;
const hash = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const integer = (value:unknown, max=maximumLocalSiteOutlets):value is number =>
  typeof value==="number" && Number.isSafeInteger(value) && value>=0 && value<=max;

function citation(item:Record<string,unknown>, site:ResearchSite, opened:Set<string>, now:number) {
  const clean = (link:unknown) => sourceURL(site.brand,link,site.stationNumber);
  const url=clean(item.url);
  if (!url || ![...opened].some(link=>clean(link)===url)) return;
  const time=item.publishedAt;
  // Undated values must be explicitly identified as dynamic observations.
  const instant = time===null && item.live===true ? now : typeof time==="string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(time)
    ? Date.parse(time) : NaN;
  if (!fresh(instant,now)) return;
  return {url,observedAt:new Date(instant).toISOString(),contentHash:hash(item)};
}

function fraction(label:unknown, free:number, total:number) {
  if (typeof label!=="string" || label.length>120 || !/\b(frei|verfügbar|available|free)\b/iu.test(label) ||
    /\b(nicht|kein|not|unavailable|zuletzt|gestern|yesterday|belegt|occupied|historical|forecast)\b/iu.test(label)) return false;
  const counts=/^\D*(\d+)\s*(?:\/|von|of)\s*(\d+)\D*$/iu.exec(label);
  return !!counts && Number(counts[1])===free && Number(counts[2])===total;
}

function powerLabel(label:unknown, power:number) {
  if (typeof label!=="string" || label.length>120 || !/\bCCS(?:2)?\b/iu.test(label)) return false;
  const matches=[...label.matchAll(/\b(\d{1,5})\s*kW\b/giu)];
  return matches.length===1 && Number(matches[0]?.[1])===power;
}

export function stationReport(web:unknown,site:ResearchSite,opened:Set<string>,now:number):SiteProposal["web"] {
  if (!record(web)) return;
  const ref=citation(web,site,opened,now);
  const {free,total,streetAddress,city}=web;
  if (!ref || typeof streetAddress!=="string" || typeof city!=="string" ||
      !site.houseNumber || site.houseNumber==="0" || web.postalCode!==site.postalCode ||
      normalized(city)!==normalized(site.city) ||
      normalized(streetAddress)!==normalized(site.street+" "+site.houseNumber) ||
      !integer(total) || !total || !integer(free,total) || !fraction(web.label,free,total)) return;
  if (!Array.isArray(web.groups)) return;
  if (web.groups.length===0) {
    if (total!==site.powerKW.length) return;
    return {...ref,free,total};
  }
  const groups:PowerCount[]=[];
  for (const group of web.groups as unknown[]) {
    if (!record(group) || !integer(group.powerKW,10_000) || !group.powerKW ||
      !integer(group.total) || !group.total || !integer(group.free,group.total) ||
      !powerLabel(group.equipment,group.powerKW) || !fraction(group.label,group.free,group.total) ||
      groups.some(g=>g.powerKW===group.powerKW)) return;
    groups.push({powerKW:group.powerKW,total:group.total,free:group.free});
  }
  if (groups.reduce((n,g)=>n+g.free,0)!==free || groups.reduce((n,g)=>n+g.total,0)!==total) return;
  return {...ref,free,total,groups};
}

export function pointReports(items:unknown[],site:ResearchSite,opened:Set<string>,now:number) {
  const updates:VerifiedOutlet[]=[];
  const candidates=[...(site.register ?? []),...(site.evidence ?? []),...site.options.flatMap(o=>o.outlets ?? [])];
  if (!items.length || items.length>maximumLocalSiteOutlets) return;
  for (const item of items) {
    if (!record(item) || typeof item.evseId!=="string" || !/^[a-z\d*-]{7,64}$/iu.test(item.evseId) ||
      typeof item.label!=="string" || item.label.length>120) return;
    const evseId=normalizeOICPEVSEIdentity(item.evseId);
    const ref=citation(item,site,opened,now);
    if (!ref || !evseId || !candidates.some(p=>p.evseId===evseId) ||
      updates.some(u=>u.evseId===evseId) || !integer(item.powerKW,10_000) || !item.powerKW ||
      (!candidates.every(p=>p.evseId!==evseId || p.powerKW===item.powerKW) &&
        !powerLabel(item.equipment,item.powerKW))) return;
    const state=item.state;
    if (state!=="available" && state!=="unavailable") return;
    const label=normalized(item.label);
    if (state==="available" ? !/^(?:verfügbar|frei|available|free)$/u.test(label) :
        state!=="unavailable" || !/^(?:nicht verfügbar|belegt|lädt|reserviert|außer betrieb|ausser betrieb|defekt|occupied|in use|charging|reserved|out of service|unavailable)$/u.test(label)) return;
    updates.push({...ref,evseId,state,powerKW:item.powerKW});
  }
  if (new Set(updates.map(item=>item.url)).size>maxCitations) return;
  return updates;
}
