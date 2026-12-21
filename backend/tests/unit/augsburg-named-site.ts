import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { bundesnetzagenturDescriptor as register } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { GermanNearbySites } from "../../src/providers/mobilithek/nearby-sites.js";
import { LiveObservations } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

const fetchedAt = "2026-12-21T14:21:01.088Z";
const observedAt = "2026-12-21T13:00:00.000Z";
const pin = {latitude:48.411614,longitude:10.914898};
const area = "Augsburg Ost";
export const augsburgSite: GermanSiteInventory = {
  ...pin, city:"Augsburg", postalCode:"86169", address:"Rastanlage Augsburg Ost, A8",
  providerId:"ionity_ecomovement", operatorName:"IONITY", nativeSiteId:"IONITY-28", locationId:"328996",
  sourceUrl:relayBase+"/ocpi/3.0/locations/328996", contentHash:"f".repeat(64), fetchedAt, observedAt,
  points:[1,2,3,4,5,6].map(n=>({evseKey:"DEIOYE21100"+n,powerKW:350,connector:registerCCS})),
};

// The four anonymous installations have no individually known counterpart.
// Only the two at the civic address carry IDs in both publications.
export const augsburgRows: PowerRegisterOutlet[] = augsburgSite.points.map(({evseKey,powerKW},i)=>{
  const key=i>=4 ? evseKey : null;
  const operator="IONITY GmbH";
  const ref={providerId:register.id,sourceRecordId:String(i+1),qualityTier:"authority" as const,
    observedAt,fetchedAt,contentHash:"e".repeat(64)};
  return {id:"point-"+i,location:"location-"+i,operator,postal:augsburgSite.postalCode,city:augsburgSite.city,
    directional:false,...(key ? pin : {latitude:48.412051,longitude:10.912778}),name:key ? area : operator,
    street:key ? "Mühlhauser Str." : area,number:key ? "51c" : "0",power:powerKW,
    connectors:[{sourceValue:registerCCS,maximumPowerKW:powerKW}],key,providerKey:key,
    native:key ? "DE*IOY*E21100"+(i+1) : null,decision:key ? "exact" : "unresolved",sourceReference:ref,
    locationReference:key ? {...ref,motorwayServiceArea:true} : ref};
});

export function augsburgPage(site=augsburgSite): GermanNearbySites {
  const live=new LiveObservations(site.providerId,site.sourceUrl,fetchedAt);
  const states=["available","occupied","unknown","occupied","available","available"] as const;
  for (const [i,p] of site.points.entries()) {
    live.add(p.evseKey,states[i] ?? "unknown",observedAt,p,fetchedAt,false,String(i));
  }
  return {siteInventories:[site],geographicClaims:[],fetchedAt,
    sourceRevisions:{chargecloud:observedAt,tesla_de:observedAt,enbw:observedAt,ewe_go:observedAt,ionity_ecomovement:observedAt},
    observations:()=>Promise.resolve(live.result("snapshot",fetchedAt).observations)};
}
