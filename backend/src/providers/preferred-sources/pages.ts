import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { researchBrand } from "../../domain/research-brands.js";
import { normalized } from "./shared-page.js";
import type { ResearchSite } from "./types.js";

export const domains: Record<ResearchSite["brand"], string[]> = {
  jet: ["www.jet.de"], ewe: ["www.ewe-go.de"], enbw: ["www.enbw.com"],
  ionity: ["www.ionity.eu", "maps.ionity.eu"], aral: ["www.aral.de", "tankstelle.aral.de"],
  shell: ["find.shell.com"], allego: ["www.allego.eu"],
  lew: ["www.lew.de"], plenitude: ["www.eniplenitude.de"], other: [],
};

function slug(value: string): string {
  return normalized(value).replaceAll("ä", "ae").replaceAll("ö", "oe").replaceAll("ü", "ue")
    .replace(/[ -]+/gu, "-");
}

// Only the spacing of a final house-number suffix can vary. Never
// discard a letter or accept a different number on the same street.
export function jetAddress(value:string):string {
  return normalized(value).replace(/ (\d+) ([a-z])$/u," $1$2");
}

type Address = Pick<ResearchSite,"brand"|"city"|"street"|"houseNumber"|"stationNumber">;
function addressHint(site: Address): string | undefined {
  if (site.brand === "shell" && site.stationNumber && /^\d{6,12}$/u.test(site.stationNumber)) {
    return "https://find.shell.com/de/fuel/" + site.stationNumber;
  }
  if (site.brand !== "jet") return;
  if (!site.houseNumber || site.houseNumber==="0") return;
  const path = slug(site.city) + "/" + slug(jetAddress(site.street + " " + site.houseNumber));
  return /^[a-z0-9-]+\/[a-z0-9-]+$/u.test(path) ? "https://www.jet.de/tankstellen/" + path : undefined;
}

// A reviewed authority reference can also be a dataset, press release or
// network map. Only operator detail pages with a known station key qualify.
function detailPage(site:Address, value:unknown) {
  const link=sourceURL(site.brand,value,site.stationNumber);
  if (!link || link!==value || !domains[site.brand].includes(new URL(link).hostname)) return;
  const key=citationKey(site.brand,link,site.stationNumber);
  if (site.brand==="shell") return key;
  if (site.brand==="jet" && key===citationKey("jet",addressHint(site))) return key;
  if (site.brand!=="ewe" || !site.houseNumber || site.houseNumber==="0") return;
  const path=/^\/laden-unterwegs\/ewe-go-ladestationen\/l\/([a-z0-9-]+)\/([a-z0-9-]+)\/[1-9]\d{0,14}$/u.exec(new URL(link).pathname);
  const part=(s:string)=>normalized(s).normalize("NFD").replace(/\p{M}/gu,"").replace(/[^a-z0-9]+/gu,"-");
  return path && path[1]===part(site.city) && path[2]===part(site.street+" "+site.houseNumber) ? link : undefined;
}

/** Reuse the reviewed operator page only if its proof covers the entire group. */
export function reviewedStationHint(rows:readonly PowerRegisterOutlet[],brand:ResearchSite["brand"],stationNumber?:string) {
  const proof=rows[0]?.locationReference.confirmedOperatorInventory;
  if (!proof?.authorityReviewedAt || !Number.isFinite(Date.parse(proof.authorityReviewedAt))) return;
  let link:string|undefined;
  for (const row of rows) {
    const ref=row.locationReference.confirmedOperatorInventory;
    if (!ref || ref.authorityReviewedAt!==proof.authorityReviewedAt || ref.authorityUrl!==proof.authorityUrl ||
        ref.providerId!==proof.providerId || ref.sourceRecordId!==proof.sourceRecordId ||
        !Array.isArray(ref.registerLocationIds) || !ref.registerLocationIds.includes(row.location) ||
        researchBrand(row.operator)!==brand) return;
    const page=detailPage({brand,city:row.city,street:row.street,houseNumber:row.number,
      ...(stationNumber && {stationNumber})},ref.authorityUrl);
    if (!page || (link && page!==link)) return;
    link=page;
  }
  return link;
}

/** These are hints for OpenAI's hosted web tool. The worker never follows a link. */
export function stationHint(site: ResearchSite): string | undefined {
  return detailPage(site, site.reviewedStationURL) ?? addressHint(site);
}

export function sourceURL(brand: ResearchSite["brand"], value: unknown, stationNumber?: string): string | undefined {
  if (typeof value !== "string" || value.length > 1024) return;
  const link = value.replace(/\?utm_source=chatgpt\.com$/u,"");
  // No backend dereferencing. Keep only a plain public HTTPS citation and
  // reject credentials, lookalike operator hosts, local names and routing tricks.
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_.*~@%+/-]+$/u.test(link) || !URL.canParse(link)) return;
  const url = new URL(link), host = url.hostname;
  // Other JET origins cannot bypass the station check as third-party maps.
  if ((host==="jet.de" || host.endsWith(".jet.de")) && host!=="www.jet.de") return;
  // GoingElectric's station counter reports operability based on user
  // reports, even where the text says "verfügbar". It can help identify
  // equipment but cannot substantiate a vacancy or occupied state.
  if (host==="goingelectric.de" || host.endsWith(".goingelectric.de")) return;
  if (host.length > 253 || !/^[a-z]{2,63}$/u.test(host.split(".").at(-1) ?? "") || !host.includes(".") ||
      host.split(".").some(part => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u.test(part) || part.startsWith("xn--")) ||
      /\.(?:invalid|localhost|local|internal|onion|example|home|lan|arpa|test)$/u.test(host) ||
      url.href !== link || url.pathname.startsWith("//") || /%(?![\da-fA-F]{2})|%(?:2f|5c|[01][a-f0-9]|7f|25)/iu.test(link)) return;
  const path = url.pathname.replace(/\/$/u,"");
  if (!path) return;
  const owner = Object.entries(domains).find(([,names])=>names.includes(host))?.[0];
  if (owner && owner!==brand) return;
  if (owner === "shell") {
    const id = /^\/de\/fuel\/(\d{6,12})(?:-[a-z0-9-]+)?(?:\/[a-z]{2}_[A-Z]{2})?$/u.exec(path)?.[1];
    if (!id || (stationNumber && id !== stationNumber)) return;
  } else if (owner === "jet" && !/^\/tankstellen\/[a-z0-9-]+\/[a-z0-9-]+$/u.test(path)) return;
  return url.origin + path;
}

// Compare official URLs by station. Shell uses a numeric ID. JET uses
// the town, street and full civic number. Keep the actual opened URL.
const jetOrigin = "https://www.jet.de/tankstellen/";
export function citationKey(brand: ResearchSite["brand"], value:unknown, stationNumber?:string) {
  const link=sourceURL(brand,value,stationNumber);
  if (brand==="jet" && link?.startsWith(jetOrigin)) {
    return link.replace(/-(\d+)-([a-z])$/u,"-$1$2").replace(/str(?=-\d+[a-z]?$)/u,"strasse");
  }
  return link?.match(/^https:\/\/find\.shell\.com\/de\/fuel\/\d+(?=[-/]|$)/u)?.[0] ?? link;
}

export function wrongJetStation(site:ResearchSite, value:unknown) {
  if (site.brand!=="jet") return false;
  const key=citationKey(site.brand,value,site.stationNumber);
  return !!key?.startsWith(jetOrigin) &&
    key!==citationKey(site.brand,stationHint(site));
}

export function openedCitation(site:ResearchSite, value:unknown, opened:ReadonlySet<string>) {
  const key=citationKey(site.brand,value,site.stationNumber);
  if (!key || wrongJetStation(site,value)) return;
  const reviewed=detailPage(site,site.reviewedStationURL);
  if (reviewed && domains[site.brand].includes(new URL(key).hostname) && key!==reviewed) return;
  for (const raw of opened) {
    if (citationKey(site.brand,raw,site.stationNumber)===key) return sourceURL(site.brand,raw,site.stationNumber);
  }
  return undefined;
}
