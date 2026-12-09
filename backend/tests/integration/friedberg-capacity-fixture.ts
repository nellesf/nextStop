import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

const connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const keys = ["DEIOYE217907","DEIOYE217908","DEIOYE217909","DEIOYE217910","DEIOYE217911","DEIOYE217912"];
export const friedbergAssessment = new Date("2026-12-09T08:00:00Z");
// Real installation IDs, EVSE IDs, coordinates and ratings. The times of the
// simulated catalogue delivery are fixed independently of the real collection.
export const friedbergInventory: GermanSiteInventory = {
  providerId: "ionity_ecomovement", locationId: "328831", nativeSiteId: "IONITY-133",
  operatorName: "IONITY", address: "Winterbruckenweg 66", postalCode: "86316", city: "Friedberg",
  latitude: 48.406431, longitude: 10.952255,
  points: keys.map(evseKey => ({ evseKey, powerKW: 350, connector })),
  observedAt: "2026-12-09T03:00:00Z", fetchedAt: "2026-12-09T04:00:00Z",
  contentHash: "a".repeat(64), sourceUrl: relayBase + "/ocpi/3.0/locations/328831",
};

const records = ["1053365","1053366","1053369","1053370","1053372","1053373",
  "1039738","1039739","1039740","1039741","1039758","1039759"];
export const friedbergRegisterObservations: readonly NormalizedLocationObservation[] = records.map((sourceRecordId,i) => {
  const providerId = bundesnetzagenturDescriptor.id;
  const sourceReference = { providerId, sourceRecordId, qualityTier: "authority" as const,
    observedAt:"2026-11-12T00:00:00Z", fetchedAt:"2026-12-08T10:00:00Z", contentHash: "b".repeat(64) };
  const key = keys[i];
  return { rawPayload: {}, location: {
    id: stableId("charging-location",[providerId,sourceRecordId]), name: "IONITY Friedberg", operatorName: "IONITY GmbH",
    coordinate: { latitude: friedbergInventory.latitude, longitude: friedbergInventory.longitude },
    address: { city: "Friedberg", postalCode: "86316", street: key ? "Winterbruckenweg":"Friedberg", houseNumber: key ? "66":"0" },
    active: true, sourceReference, chargingPoints: [{
      id: stableId("charging-point",[providerId,sourceRecordId,"1"]), identityDecision: key ? "exact" : "unresolved",
      ...(key ? { nativeIdentity: key.replace("DEIOYE","DE*IOY*E"), providerEVSEKey:key,canonicalEVSEIdentity:key } : {}),
      maximumPowerKW:350, connectors:[{sourceValue:connector,maximumPowerKW:350}],
      availability:{state:"unknown",isLive:false},sourceReference,
    }],
  } };
});

interface NeighborStation {
  id: string;
  operator: string;
  house: string;
  latitude: number;
  longitude: number;
  ratings: number[];
  nativeKeys?: string[];
  extraCHAdeMO?: boolean;
}

const enbw = "EnBW mobility+ AG und Co.KG", lew = "LEW Natur GmbH", fastned = "Fastned Deutschland GmbH & Co. KG";
const neighbors: NeighborStation[] = [
  {id:"1063212",operator:lew,house:"55",latitude:48.407396,longitude:10.952592,ratings:[150,150],
    nativeKeys:["DE*LEW*EDC10031*1","DE*LEW*EDC10031*2"]},
  {id:"1118522",operator:lew,house:"66",latitude:48.406466,longitude:10.952034,ratings:[300,300]},
  {id:"1027491",operator:enbw,house:"51",latitude:48.4072,longitude:10.95071,ratings:[150,150,22]},
  {id:"1027492",operator:enbw,house:"51",latitude:48.4072,longitude:10.95071,ratings:[300,300]},
  {id:"1030470",operator:fastned,house:"53",latitude:48.40745,longitude:10.952012,ratings:[300,300],extraCHAdeMO:true},
  {id:"1030471",operator:fastned,house:"53",latitude:48.40745,longitude:10.952012,ratings:[300,300],extraCHAdeMO:true},
];
export const friedbergNeighborObservations: readonly NormalizedLocationObservation[] = neighbors.map(row => {
  const providerId = bundesnetzagenturDescriptor.id;
  const sourceReference = { providerId, sourceRecordId:row.id, qualityTier:"authority" as const,
    observedAt:"2026-11-12T00:00:00Z", fetchedAt:"2026-12-08T10:00:00Z", contentHash:"c".repeat(64) };
  return { rawPayload:{},location:{
    id:stableId("charging-location",[providerId,row.id]),name:row.operator,operatorName:row.operator,
    coordinate:{latitude:row.latitude,longitude:row.longitude},active:true,sourceReference,
    address:{city:"Friedberg",postalCode:"86316",street:"Winterbruckenweg",houseNumber:row.house},
    chargingPoints:row.ratings.map((maximumPowerKW,index) => {
      const nativeIdentity = row.nativeKeys?.[index];
      const canonical = nativeIdentity?.replaceAll("*","");
      const types = maximumPowerKW===22 ? ["AC Typ 2 Steckdose"] : [connector];
      if (row.extraCHAdeMO && index===1) types.push("DC CHAdeMO");
      return {id:stableId("charging-point",[providerId,row.id,String(index+1)]),
        identityDecision:nativeIdentity ? "exact":"unresolved",
        ...(nativeIdentity && canonical ? {nativeIdentity,canonicalEVSEIdentity:canonical,providerEVSEKey:canonical} : {}),
        maximumPowerKW, connectors:types.map(sourceValue => ({sourceValue,maximumPowerKW})),
        availability:{state:"unknown",isLive:false},sourceReference};
    }),
  }};
});
