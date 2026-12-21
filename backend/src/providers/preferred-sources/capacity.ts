import { maximumResearchSites } from "../../application/site-status-task.js";
import { registerCCS } from "../../domain/ccs-accessory.js";
import { germanGeographicMatchRadiusMeters as close, germanLiveSiteMatchRadiusMeters as radius,
  type GermanLiveProviderId, type GermanSiteInventory } from "../../domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../domain/local-site-power.js";
import { maximumLocalSiteOutlets } from "../../domain/local-site-proof.js";
import { near, words } from "../../domain/motorway-operator-neighbours.js";
import { relayEVSEKey } from "../mobilithek/observations.js";
import { registerEVSEs } from "./public-evses.js";
import { normalized } from "./shared-page.js";
import type { ResearchSite } from "./types.js";

type Rows = readonly PowerRegisterOutlet[];
type Site = GermanSiteInventory;
type Brand = ResearchSite["brand"];
interface CapacityGroup {
  readonly site: Site;
  readonly points: Site["points"];
  readonly rows: Rows;
  readonly registerIndices: readonly number[];
}
const publishers: Partial<Record<Brand, GermanLiveProviderId>> = {
  ewe: "ewe_go", enbw: "enbw", aral: "ionity_ecomovement", ionity: "ionity_ecomovement",
  shell: "ionity_ecomovement", allego: "ionity_ecomovement", jet: "ionity_ecomovement",
};
export function capacityPublisher(brand: Brand, provider: unknown) {
  return typeof provider === "string" && publishers[brand] === provider;
}

const address = (r: PowerRegisterOutlet) => normalized(r.street + " " + r.number);
const sameRatings = (a: number[], b: number[]) =>
  a.sort((x,y)=>x-y).join(",")===b.sort((x,y)=>x-y).join(",");

// A pair of cables is never proof of two independent EVSEs. A matching
// connector profile can corroborate an otherwise unnumbered site, but
// only distinct, individually observed source IDs establish the count.
function equipment(rows: Rows, site: Site) {
  const first=rows[0]!;
  if (site.repairedPostcode || !site.points.length || site.points.length>maximumLocalSiteOutlets ||
      first.postal!==site.postalCode || normalized(first.city)!==normalized(site.city) ||
      site.points.some(p=>p.circleKCabinet || "plenitudeCable" in p ||
        !p.connector || (p.connector!==registerCCS && !p.connector.startsWith("AC ")) ||
        relayEVSEKey(site.providerId,p.evseKey)!==p.evseKey) ||
      new Set(site.points.map(p=>p.evseKey)).size!==site.points.length) return;
  const points=site.points.filter(p=>p.connector===registerCCS);
  if (!points.length || rows.some(r=>!points.some(p=>p.powerKW===r.power) ||
        (r.key!==null && !points.some(p=>p.evseKey===r.key && p.powerKW===r.power))) ||
      points.some(p=>!rows.some(r=>r.power===p.powerKW))) return;
  const numbered=!!first.number && first.number!=="0";
  if (numbered) {
    if (address(first)!==normalized(site.address) || rows.some(r=>!near(r,site,close))) return;
  } else {
    if (!/\s[1-9]\d*[a-z]?$/iu.test(site.address) ||
        normalized(first.street+" 0")!==normalized(site.address.replace(/\s\d+[a-z]?$/iu," 0")) ||
        rows.some(r=>!near(r,site,radius) || r.key!==null)) return;
  }
  const multiple=rows.some(r=>r.connectors.length!==1);
  if (multiple || !numbered) {
    const plugs=rows.flatMap(r=>r.connectors);
    if (!rows.every(r=>r.connectors.filter(c=>c.sourceValue===registerCCS).length===2 &&
        r.connectors.every(c=>c.sourceValue===registerCCS ? c.maximumPowerKW===r.power : c.sourceValue.startsWith("AC "))) ||
        !sameRatings(plugs.filter(c=>c.sourceValue===registerCCS).map(c=>c.maximumPowerKW),points.map(p=>p.powerKW))) return;
    const ac=plugs.filter(c=>c.sourceValue!==registerCCS).map(c=>c.sourceValue+" "+c.maximumPowerKW).sort();
    const other=site.points.filter(p=>p.connector!==registerCCS).map(p=>p.connector+" "+p.powerKW).sort();
    if (ac.length!==other.length || ac.some((v,i)=>v!==other[i])) return;
  } else if (site.points.length!==points.length || rows.some(r=>r.connectors[0]?.sourceValue!==registerCCS ||
      r.connectors[0]?.maximumPowerKW!==r.power)) return;
  return points;
}

/** One bounded page can disambiguate distinct numbered addresses. Require
 * an exclusive match in both directions. No register index leaves the worker. */
export function capacityGroups(rows: Rows, brand: Brand, sites: readonly Site[]): readonly CapacityGroup[] | undefined {
  const first=rows[0]!;
  if (!publishers[brand] || rows.some(r=>r.directional || r.locationReference.motorwayServiceArea ||
      r.sourceReference.motorwayServiceArea || r.sourceReference.eroundMeteredPair || !r.street || !r.city ||
      r.postal!==first.postal || r.city!==first.city || !near(r,first,radius) ||
      /\b(nord|ost|süd|west)\b/u.test(words(r.name+" "+r.street)) ||
      (r.key===null && (r.decision!=="unresolved" || r.native!==null || r.providerKey!==null))) ||
      registerEVSEs(rows).length!==rows.filter(r=>r.key!==null).length) return;
  const groups=Map.groupBy(rows,address);
  if (groups.size>maximumResearchSites) return;
  const result=[];
  for (const group of groups.values()) {
    const matches=sites.flatMap(site=>{
      if (!capacityPublisher(brand,site.providerId) || !near(first,site,radius)) return [];
      const points=equipment(group,site);
      if (!points) return [];
      if (groups.size>1 && (!group[0]!.number || group[0]!.number==="0" ||
          rows.some(r=>!group.includes(r) && near(r,site,close)))) return [];
      return [{site,points,rows:group,registerIndices:group.map(r=>rows.indexOf(r))}];
    });
    if (matches.length!==1) return;
    result.push(matches[0]!);
  }
  if (new Set(result.map(g=>g.site.locationId)).size!==groups.size ||
      result.reduce((n,g)=>n+g.points.length,0)>maximumLocalSiteOutlets ||
      result.every(g=>g.rows.length===g.points.length)) return;
  return result;
}
