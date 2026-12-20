import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { MotorwayOperatorInventory } from "../../src/domain/motorway-operator-neighbours.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { stableId } from "../../src/domain/stable-id.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { digest } from "../../src/providers/mobilithek/observations.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";

// BNetzA, register edition 2026-11-12 (CC BY 4.0), and Eco-Movement via
// MobiData BW (CC BY 4.0), public equipment grouped by nextStop. No status stored.
export const register = bundesnetzagenturDescriptor.id;
export const operator = "IONITY GmbH";
const coordinate = { latitude: 48.516511, longitude: 9.756944 };
const address = { street: "Nellingerstr.", houseNumber: "25", postalCode: "89188", city: "Merklingen" };
export const reportedAt = "2026-12-17T06:14:37.000Z";
export const fetchedAt = "2026-12-18T06:58:07.036Z";
export const registerTime = "2026-11-12T00:00:00.000Z";
export const records: NormalizedLocationObservation[] = Array.from({length:20},(_,i) => {
  const sourceRecordId = String(1039901+i);
  const maximumPowerKW = i<16 ? 350 : 200;
  const rawPayload = {sourceRecordId, maximumPowerKW, address, coordinate};
  const sourceReference = { providerId:register, sourceRecordId, observedAt:registerTime, fetchedAt:registerTime,
    qualityTier:"authority" as const,contentHash:digest(rawPayload) };
  return { rawPayload, location: {
    id:stableId("charging-location",[register,sourceRecordId]), active:true,
    operatorName:operator,name:operator,address,coordinate,sourceReference,
    chargingPoints:Array.from({length:i<16?1:2},(_,j)=>({
      id:stableId("charging-point",[register,sourceRecordId,String(j+1)]),sourceReference,
      maximumPowerKW,connectors:[{sourceValue:registerCCS,maximumPowerKW}],identityDecision:"unresolved",
      availability:{state:"unknown",isLive:false},
    })),
  }};
});
const identity = {
  providerId:"ionity_ecomovement" as const,locationId:"327309",nativeSiteId:"IONITY-770",operatorName:"IONITY",
  ...coordinate,postalCode:address.postalCode,city:address.city,address:"Nellinger Str. 25",
  points:Array.from({length:24},(_,i)=>({evseKey:"DEIOYE"+(i<16?221201+i:221271+i-16),
    powerKW:i<16?350:400,connector:registerCCS})),
};
export const site: MotorwayOperatorInventory = { ...identity,observedAt:reportedAt,fetchedAt,
  sourceUrl:relayBase+"/ocpi/3.0/locations/"+identity.locationId,contentHash:digest(identity),
  geographicUnique:true,hasNeighbourhoodReceipt:true };
