import { normalized } from "./shared-page.js";
import type { ResearchSite } from "./types.js";

export const domains = {
  jet: ["www.jet.de"], ewe: ["www.ewe-go.de"], enbw: ["www.enbw.com"],
  ionity: ["www.ionity.eu", "maps.ionity.eu"], aral: ["www.aral.de", "tankstelle.aral.de"],
  shell: ["find.shell.com"], allego: ["www.allego.eu"],
} satisfies Record<ResearchSite["brand"], string[]>;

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
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_./%-]+$/u.test(link) || !URL.canParse(link)) return;
  const url = new URL(link);
  if (!domains[brand].includes(url.hostname) || url.href !== link || url.pathname.startsWith("//") ||
    /%(?![\da-fA-F]{2})|%(?:2f|5c|0a|0d|00)/iu.test(link)) return;
  const path = url.pathname.replace(/\/$/u,"");
  if (brand === "shell") {
    const id = /^\/de\/fuel\/(\d{6,12})(?:-[a-z0-9-]+)?(?:\/de_DE)?$/u.exec(path)?.[1];
    if (!id || (stationNumber && id !== stationNumber)) return;
  } else if (brand === "jet") {
    if (!/^\/tankstellen\/[a-z0-9-]+\/[a-z0-9-]+$/u.test(path)) return;
  } else if (!/^\/.+\/[^/]+$/u.test(path) && !/^\/[0-9]{3,}$/u.test(path)) return;
  return url.origin + path;
}
