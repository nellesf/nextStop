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

/** These are hints for OpenAI's hosted web tool. The worker never follows a link. */
export function stationHint(site: ResearchSite): string | undefined {
  if (site.brand === "shell" && site.stationNumber && /^\d{6,12}$/u.test(site.stationNumber)) {
    return "https://find.shell.com/de/fuel/" + site.stationNumber;
  }
  if (site.brand !== "jet") return;
  const path = slug(site.city) + "/" + slug(site.street + " " + site.houseNumber);
  return /^[a-z0-9-]+\/[a-z0-9-]+$/u.test(path) ? "https://www.jet.de/tankstellen/" + path : undefined;
}

export function sourceURL(brand: ResearchSite["brand"], value: unknown, stationNumber?: string): string | undefined {
  if (typeof value !== "string" || value.length > 1024) return;
  const link = value.replace(/\?utm_source=chatgpt\.com$/u,"");
  // No backend dereferencing. Keep only a plain public HTTPS citation and
  // reject credentials, lookalike operator hosts, local names and routing tricks.
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_.*~@%+/-]+$/u.test(link) || !URL.canParse(link)) return;
  const url = new URL(link), host = url.hostname;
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

// Shell redirects a station number to a localised path. Only the same
// numeric station on the same operator origin is an equivalent citation.
export function citationKey(brand: ResearchSite["brand"], value:unknown, stationNumber?:string) {
  const link=sourceURL(brand,value,stationNumber);
  return link?.match(/^https:\/\/find\.shell\.com\/de\/fuel\/\d+(?=[-/]|$)/u)?.[0] ?? link;
}

export function openedCitation(site:ResearchSite, value:unknown, opened:ReadonlySet<string>) {
  const key=citationKey(site.brand,value,site.stationNumber);
  if (!key) return;
  for (const raw of opened) {
    if (citationKey(site.brand,raw,site.stationNumber)===key) return sourceURL(site.brand,raw,site.stationNumber);
  }
  return undefined;
}
