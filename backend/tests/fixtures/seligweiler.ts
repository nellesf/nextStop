import { registerCCS } from "../../src/domain/ccs-accessory.js";
import { stableId } from "../../src/domain/stable-id.js";
import { records, register } from "./merklingen.js";

// Seligweiler, Ulm. Register and MobiData BW pins are 76 m apart.
// Structural counts follow the public inventories, identities and states are fixtures.
const address = { street:"Seligweiler",houseNumber:"1",postalCode:"89081",city:"Ulm" };
export const coordinate = { latitude:48.456812, longitude:10.030017 };
export const operatorName = "Tesla Germany GmbH";
const template = records[0]!.location;
export const registerLocations = Array.from({length:36},(_,i) => {
  const maximumPowerKW = i<16 ? 150 : 250;
  const sourceReference = { ...template.sourceReference,sourceRecordId:String(1099855+i) };
  return { ...template, id:stableId("charging-location",[register,sourceReference.sourceRecordId]), coordinate,address,operatorName,name:operatorName,sourceReference,
    chargingPoints:[{...template.chargingPoints[0]!, id:stableId("charging-point",[register,sourceReference.sourceRecordId,"1"]), sourceReference, maximumPowerKW,
      connectors:[{sourceValue:registerCCS,maximumPowerKW}]}] };
});
const plug = (id: number) => ({
  id: String(id+1000), original_id: String(id), standard:"IEC_62196_T2_COMBO", format:"CABLE",
  power_type:"DC", max_voltage:470, max_amperage:780, max_electric_power:250000,
});
export function location() {
  const evses = Array.from({length:36},(_,i)=>{
    const evse_id = "DE*TSL*E"+String(1000+i);
    return {uid:String(i+1),evse_id, original_uid:evse_id, status:"AVAILABLE",presence:"PRESENT",
      connectors: i === 0 ? [plug(0),plug(1)] : [plug(i+1)] };
  });
  return { id:"315362",original_id:"ulmsupercharger",source:"datex2_tesla",publish:true,country:"DEU",
    operator:{name:"Tesla, Inc."},owner:{name:"Tesla, Inc."},
    address:"Seligweiler 1",postal_code:"89081",city:"Ulm",coordinates:{latitude:48.457062,longitude:10.030968},
    charging_pool:[{evses}] };
}
