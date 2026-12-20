import { createHash } from "node:crypto";
import { withLiveLookupTimeout } from "../../domain/live-lookup.js";
import { eweStatus } from "./ewe-page.js";
import { shellStatus } from "./shell-page.js";
import { embeddedJSON, fresh, matchesAddress, maxSnapshotAgeMs, normalized, record, records } from "./shared-page.js";
import type { ResearchSite, SiteProposal, VerifiedSiteStatus } from "./types.js";

const jetPath = /^https:\/\/www\.jet\.de\/tankstellen\/[a-z0-9-]+\/[a-z0-9-]+$/u;
const ewePath = /^https:\/\/www\.ewe-go\.de\/laden-unterwegs\/ewe-go-ladestationen\/l\/[a-z0-9-]+\/[a-z0-9-]+\/([1-9]\d{0,9})$/u;
const shellPath = /^https:\/\/find\.shell\.com\/de\/fuel\/(\d{6,12})(?:-[a-z0-9-]+)?(?:\/de_DE)?$/u;
const maxPageBytes = 1_048_576;
const maxURLLength = 320;

function slug(value: string): string {
  return normalized(value).replaceAll("ä", "ae").replaceAll("ö", "oe").replaceAll("ü", "ue")
    .replace(/[ -]+/gu, "-");
}

function complete(site: ResearchSite): boolean {
  return !!site.city.trim() && !!site.street.trim() && /^\d[\da-zA-Z -]*$/u.test(site.houseNumber) &&
    /^\d{5}$/u.test(site.postalCode) && site.powerKW.length > 0 &&
    site.powerKW.every(power => Number.isSafeInteger(power) && power > 0);
}

/** A candidate URL only. The canonical URL, operator, address and the entire
 * equipment count must still be confirmed in the returned document. */
export function jetURL(site: ResearchSite): string | undefined {
  if (site.brand !== "jet" || !complete(site) || !site.powerKW.every(power => power === site.powerKW[0])) return;
  const url = "https://www.jet.de/tankstellen/" + slug(site.city) + "/" + slug(site.street + " " + site.houseNumber);
  return url.length <= maxURLLength && jetPath.test(url) ? url : undefined;
}

// Shell serves the public station number without a slug or redirect. As with
// JET, a known URL is only a way to locate the document, never a count.
export function directPageURL(site: ResearchSite): string | undefined {
  if (site.brand === "shell" && site.stationNumber && /^\d{6,12}$/u.test(site.stationNumber) &&
      complete(site) && site.powerKW.every(power => power === site.powerKW[0])) {
    return "https://find.shell.com/de/fuel/" + site.stationNumber;
  }
  return jetURL(site);
}

/** Consume each block once, rejecting truncated documents even when the
 * visible text before the last block looks like a valid status. */
function withoutBlocks(html: string, start: string, end: string): string {
  const parts: string[] = [];
  let offset = 0;
  for (;;) {
    const from = html.indexOf(start, offset);
    if (from < 0) return parts.join("") + html.slice(offset);
    const to = html.indexOf(end, from + start.length);
    if (to < 0) return "";
    parts.push(html.slice(offset, from), " ");
    offset = to + end.length;
  }
}

function jetStatus(site: ResearchSite, url: string, html: string): Pick<VerifiedSiteStatus, "free" | "observedAt"> | undefined {
  const metadata = embeddedJSON(html, '<script type="application/ld+json">');
  if (!records(metadata) || metadata.length !== 1) return;
  const station = metadata[0];
  if (!station || station["@type"] !== "GasStation" || station.url !== url ||
      !record(station.brand) || station.brand.name !== "JET Tankstellen Deutschland GmbH" ||
      !record(station.address) || station.address.addressCountry !== "DE" ||
      !matchesAddress(site, station.address.addressLocality, station.address.postalCode, station.address.streetAddress)) return;

  // JET shows a maximum and a site total, not a row per plug. Both copies of
  // the availability must agree. A total cannot resolve a mixed-power group.
  const fields = withoutBlocks(html, "<script", "</script>").replace(/\s+/gu, " ");
  const power = fields.split('<h6 class="lable">Leistung</h6>');
  const counts = fields.split('<h6 class="lable">Ladepunkte</h6>');
  const service = fields.split('<span class="service-label">Ladestation (');
  if (power.length !== 2 || counts.length !== 2 || service.length !== 2) return;
  const start = ' </div> <div class="col-lg col-6"> <div class="value text-end">';
  if (!power[1]?.startsWith(start) || !counts[1]?.startsWith(start)) return;
  const maximum = /^max\. ([1-9]\d{0,3}) kW<\/div>/u.exec(power[1].slice(start.length));
  const match = /^(0|[1-9]\d{0,2})\/([1-9]\d{0,2}) frei<\/div>/u.exec(counts[1].slice(start.length));
  if (!maximum || !match || !site.powerKW.every(power => power === Number(maximum[1])) ||
      !service[1]?.startsWith(match[1] + "/" + match[2] + ")</span>") ||
      Number(match[2]) !== site.powerKW.length || Number(match[1]) > site.powerKW.length) return;
  return { free: Number(match[1]) };
}

async function download(url: string, fetcher: typeof fetch, signal: AbortSignal, now: () => Date) {
  const response = await fetcher(url, {
    redirect: "error", credentials: "omit", cache: "no-store", signal, headers: { accept: "text/html" },
  });
  const headers = response.headers;
  const age = headers.get("age") ?? "0";
  const length = headers.get("content-length") ?? "0";
  if (response.status !== 200 || response.redirected || (response.url !== "" && response.url !== url) ||
      !/^text\/html(?:;\s*charset=utf-8)?$/iu.test(headers.get("content-type") ?? "") ||
      !/^\d+$/u.test(length) || Number(length) > maxPageBytes ||
      !/^\d+$/u.test(age) || Number(age) * 1000 > maxSnapshotAgeMs || headers.has("warning")) {
    await response.body?.cancel();
    return;
  }
  if (!response.body) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > maxPageBytes) return;
    chunks.push(Buffer.from(chunk));
  }
  const fetchedAt = now();
  if (!fresh(Date.parse(headers.get("date") ?? ""), fetchedAt.getTime())) return;
  return { body: Buffer.concat(chunks, bytes), fetchedAt };
}

export async function readVerifiedOperatorPage(site: ResearchSite, proposal: SiteProposal, signal: AbortSignal,
  fetcher: typeof fetch = fetch, now: () => Date = () => new Date()): Promise<VerifiedSiteStatus | undefined> {
  if (site.key !== proposal.key || !complete(site) || typeof proposal.url !== "string" ||
      proposal.url.length > maxURLLength) return;
  const url = proposal.url.replace(/\/$/u, "");
  const homogeneous = site.powerKW.every(power => power === site.powerKW[0]);
  const isJet = site.brand === "jet" && homogeneous && jetPath.test(url);
  const eweID = site.brand === "ewe" ? ewePath.exec(url)?.[1] : undefined;
  const shellID = site.brand === "shell" && homogeneous ? shellPath.exec(url)?.[1] : undefined;
  if ((!isJet && !eweID && !shellID) || (site.stationNumber && site.stationNumber !== shellID)) return;

  try {
    const page = await withLiveLookupTimeout(signal, attempt => download(url, fetcher, attempt, now), () => false);
    if (!page) return;
    const html = withoutBlocks(new TextDecoder("utf-8", { fatal: true }).decode(page.body), "<!--", "-->");
    const observed = shellID ? shellStatus(site, url, shellID, html, page.fetchedAt.getTime()) :
      eweID ? eweStatus(site, Number(eweID), html, page.fetchedAt.getTime()) : jetStatus(site, url, html);
    if (!observed) return;
    return { ...observed, total: site.powerKW.length, url, fetchedAt: page.fetchedAt.toISOString(),
      contentHash: createHash("sha256").update(page.body).digest("hex") };
  } catch {
    signal.throwIfAborted();
    return;
  }
}
