import { createHash } from "node:crypto";
import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../../domain/live-provider.js";
import { citationKey, domains, jetAddress, openedCitation, stationHint } from "./pages.js";
import { fresh, normalized, record } from "./shared-page.js";
import type { PowerCount, ResearchSite, SiteProposal, VerifiedOutlet } from "./types.js";

export const maxCitations = 20;
const hash = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const integer = (value:unknown, max=maximumLocalSiteOutlets):value is number =>
  typeof value==="number" && Number.isSafeInteger(value) && value>=0 && value<=max;

function citation(item:Record<string,unknown>, site:ResearchSite, opened:Set<string>, now:number) {
  const url=openedCitation(site,item.url,opened);
  if (!url || item.live!==true) return;
  const time=item.publishedAt;
  const instant = time===null ? now : typeof time==="string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(time)
    ? Date.parse(time) : NaN;
  if (!fresh(instant,now)) return;
  return {url,observedAt:new Date(instant).toISOString(),contentHash:hash(item)};
}

function fraction(label:unknown, free:number, total:number, powerKW?:number) {
  if (typeof label!=="string" || label.length>120 || !/\b(frei|verfügbar|available|free)\b/iu.test(label) ||
    /\b(nicht|kein\w*|not|unavailable|zuletzt|gestern|yesterday|belegt|occupied|historical|forecast|unbekannt\w*|unknown|offline|no|AC|CHAdeMO)\b/iu.test(label)) return false;
  const prefix=/^\s*(?:max\.\s*)?(\d{1,5})(?:[.,]0+)?\s*kW\s+/iu.exec(label);
  if (prefix && Number(prefix[1])!==powerKW) return false;
  const counts=/^\D*(\d+)\s*(?:\/|von|of)\s*(\d+)\D*$/iu.exec(label.slice(prefix?.[0].length ?? 0));
  return !!counts && Number(counts[1])===free && Number(counts[2])===total;
}

// Some official tables place "Verfügbarkeit" in the header, then show
// a CCS rating and a bare fraction in separate cells. Accept the complete
// row only on an opened station detail page, never a list or a map index.
function stationTable(site:ResearchSite, url:string, web:Record<string,unknown>, rating:number|undefined) {
  if (!rating || web.live!==true || web.total!==site.powerKW.length ||
      !Array.isArray(web.groups) || web.groups.length || typeof web.label!=="string" || web.label.length>120) return false;
  const row=/^(?:EV-Station\s+)?(?:Verfügbarkeit|Availability)\s+CCS2?\s+\(DC\s+([1-9]\d{0,4})\s*kW\)\s+(0|[1-9]\d{0,2})\s*\/\s*([1-9]\d{0,2})$/iu.exec(web.label.trim());
  if (!row || Number(row[1])!==rating || Number(row[2])!==web.free || Number(row[3])!==web.total) return false;
  const {hostname,pathname}=new URL(url);
  if (!domains[site.brand].includes(hostname)) return false;
  const hint=stationHint(site);
  if (hint) return citationKey(site.brand,url,site.stationNumber)===hint;
  // Without a known station hint, require both address components and a
  // numeric station ID. EWE uses ASCII slugs without German diacritics.
  const slug=(text:string)=>normalized(text).normalize("NFD").replace(/\p{M}/gu,"").replace(/[^a-z0-9]+/gu,"-");
  const base=pathname.replace(/\/[1-9]\d{0,14}$/u,"");
  if (base===pathname || !base.endsWith("/"+slug(site.city)+"/"+slug(site.street+" "+site.houseNumber))) return false;
  return site.brand!=="ewe" || /^\/laden-unterwegs\/ewe-go-ladestationen\/l\/[a-z0-9-]+\/[a-z0-9-]+$/u.test(base);
}

const cityName=(value:string)=>normalized(value).replace(/\s*\/\s*/gu,"/");
const civicNumber=(street:string)=>normalized(street).match(/ (\d+[a-z]?)$/u)?.[1];

export function stationAddress(site: ResearchSite, web:Record<string,unknown>) {
  const {streetAddress,city}=web;
  if (typeof streetAddress!=="string" || typeof city!=="string" || !site.houseNumber ||
      site.houseNumber==="0" || web.postalCode!==site.postalCode) return false;
  const canonical=site.brand==="jet" ? jetAddress : normalized;
  const address=canonical(streetAddress), town=cityName(city);
  if (town===cityName(site.city) && address===canonical(site.street+" "+site.houseNumber)) return true;
  const option=site.options[0];
  // The worker has independently proved the named site and the civic address
  // describe one inventory. Do not strip house-number suffixes or side labels.
  if (site.verifiedNamedSite && site.serviceArea && option && site.options.length===1 && !option.reviewGroup &&
      town===cityName(site.city) && option.postalCode===site.postalCode &&
      option.meters>=0 && option.meters<=germanLiveSiteMatchRadiusMeters &&
      (address===canonical(site.serviceArea) || address===canonical(option.address))) return true;
  // Use only an independently observed spelling from the single isolated
  // inventory. Never fuzzy-match street names or neighbouring house numbers.
  return site.options.length===1 && !!option && !option.reviewGroup &&
    option.meters>=0 && option.meters<=germanGeographicMatchRadiusMeters &&
    option.postalCode===site.postalCode && option.powerKW.length===site.powerKW.length &&
    option.powerKW.every((p,i)=>p===site.powerKW[i]) && option.outlets?.length===site.powerKW.length &&
    civicNumber(address)===normalized(site.houseNumber) && address===normalized(option.address) &&
    (town===cityName(site.city) || town===cityName(option.city));
}

function powerLabel(label:unknown, power:number) {
  if (typeof label!=="string" || label.length>120 || !/\bCCS(?:2)?\b/iu.test(label)) return false;
  const matches=[...label.matchAll(/\b(\d{1,5})\s*kW\b/giu)];
  return matches.length===1 && Number(matches[0]?.[1])===power;
}

// A civic address on a charging map can list multiple operators, even
// with identical power and outlet counts. Check the operator of the count.
function matchingOperator(site:ResearchSite,url:string,label:unknown) {
  const official=domains[site.brand].includes(new URL(url).hostname);
  if (official && !label) return true;
  if (typeof label!=="string" || !label.trim() || label.length>120) return false;
  const name=normalized(label);
  if (site.operator && name===normalized(site.operator)) return true;
  if (site.brand==="other") return false;
  if (site.brand==="ewe" && name==="de*ewe") return true;
  const words=name.split(/[^\p{L}\p{N}]+/u);
  return (words.includes(site.brand) || (official && site.brand==="aral" && name==="bp europa se")) &&
    !Object.keys(domains).some(b=>b!==site.brand && words.includes(b));
}

type CounterIssue = "rejectedOperator" | "rejectedCount" | "rejectedLabel" | "rejectedGroups";

export function stationReport(web:unknown,site:ResearchSite,opened:Set<string>,now:number,
  issue?:(reason:CounterIssue)=>void):SiteProposal["web"] {
  if (!record(web)) return;
  const ref=citation(web,site,opened,now);
  if (!ref || !stationAddress(site,web)) return;
  const reject=(reason:CounterIssue)=>{issue?.(reason);return undefined;};
  if (!matchingOperator(site,ref.url,web.operatorLabel)) return reject("rejectedOperator");
  const {free,total}=web;
  const rating=new Set(site.powerKW).size===1 ? site.powerKW[0] : undefined;
  if (!integer(total) || !total || !integer(free,total)) return reject("rejectedCount");
  if (!(fraction(web.label,free,total,rating) || stationTable(site,ref.url,web,rating))) return reject("rejectedLabel");
  if (!Array.isArray(web.groups)) return reject("rejectedGroups");
  if (web.groups.length===0) {
    if (total!==site.powerKW.length) return reject("rejectedCount");
    return {...ref,free,total};
  }
  // The official JET page displays a single maximum and a station
  // counter. A redundant copy may corroborate the registered rating.
  // Never use that maximum to correct equipment or split power groups.
  const duplicate:unknown=web.groups[0];
  if (site.brand==="jet" && new URL(ref.url).hostname==="www.jet.de" &&
      rating && total===site.powerKW.length && web.groups.length===1 && record(duplicate) &&
      duplicate.powerKW===rating && duplicate.free===free && duplicate.total===total &&
      typeof duplicate.equipment==="string" && duplicate.equipment.length<=48 &&
      Number(/^max\.\s*(\d{1,5})\s*kW$/iu.exec(duplicate.equipment.trim())?.[1])===rating &&
      fraction(duplicate.label,free,total,rating)) return {...ref,free,total};
  const groups:PowerCount[]=[];
  for (const group of web.groups as unknown[]) {
    if (!record(group) || !integer(group.powerKW,10_000) || !group.powerKW ||
      !integer(group.total) || !group.total || !integer(group.free,group.total) ||
      !powerLabel(group.equipment,group.powerKW) || !fraction(group.label,group.free,group.total,group.powerKW) ||
      groups.some(g=>g.powerKW===group.powerKW)) return reject("rejectedGroups");
    groups.push({powerKW:group.powerKW,total:group.total,free:group.free});
  }
  if (groups.reduce((n,g)=>n+g.free,0)!==free || groups.reduce((n,g)=>n+g.total,0)!==total) return reject("rejectedGroups");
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
