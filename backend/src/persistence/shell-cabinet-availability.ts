import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteAddress, normalizedSiteText } from "./german-site-matching.js";

const register = bundesnetzagenturDescriptor.id;
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const cabinet = "49-02-[0-9]{4}-[0-9]{2}";
export const shellCabinetIdSQL = (p: string) => `(${p}.identity_decision='unresolved'
  AND ${p}.canonical_evse_identity IS NULL AND ${p}.native_identity ~ '^(ID: *)?${cabinet}$'
  AND ${p}.provider_evse_key=regexp_replace(${p}.native_identity,'[^A-Z0-9]','','g'))`;

// The authority repeats a cabinet identifier on both EVSEs. Read both published
// outlet states only when the complete cabinet has the same power on both sides.
// A power threshold can therefore never split an indistinguishable pair.
export const shellCabinetProofSQL = `scope.geographic AND s.provider_id='ionity_ecomovement'
  AND scope.operator_name='Shell Deutschland GmbH' AND s.operator_name=scope.operator_name
  AND s.native_site_id ~ '^Shell Recharge-[1-9][0-9]*$'
  AND bool_and((p.member AND p.verified_operator AND p.operator_name=scope.operator_name
    AND p.provider_id='${register}' AND ${shellCabinetIdSQL("p")} AND p.valid
    AND p.standards=ARRAY['${ccs}'] AND p.strongest=p.standards
    AND EXISTS (SELECT FROM geographic_anchors a WHERE a.id=scope.id AND a.anchor=p.location_id
      AND (a.provider_id,a.location_id)=(s.provider_id,s.location_id)
      AND a.register_address->>'houseNumber' NOT IN ('','0')
      AND ${normalizedSiteText("a.register_address->>'city'")}=${normalizedSiteText("s.city")}
      AND ${normalizedSiteAddress("(a.register_address->>'street') || ' ' || (a.register_address->>'houseNumber')")}=${normalizedSiteAddress("s.address")})) IS TRUE)
  AND EXISTS (
    WITH register_cabinets AS (
      SELECT regexp_replace(r.native_identity,'^ID: *','') AS cabinet, min(r.maximum_power_kw) AS power,
        min(r.location_id::text)::uuid AS installation,
        count(*)=2 AND count(DISTINCT r.location_id)=1 AND min(r.maximum_power_kw)=max(r.maximum_power_kw) AS valid
      FROM registry r GROUP BY 1
    ), source_cabinets AS (
      SELECT e."shellCabinet"->>'registerKey' AS cabinet, min(e."powerKW") AS power, min(e."shellCabinet"->>'hardwareId') AS hardware,
        count(*)=2 AND count(DISTINCT e."evseKey")=2 AND min(e."powerKW")=max(e."powerKW")
        AND count(DISTINCT e."shellCabinet"->>'hardwareId')=1 AND bool_and((
          e."shellCabinet"->>'hardwareId' ~ '^[0-9a-f]{32}$' AND e."shellCabinet"->>'registerKey' ~ '^${cabinet}$'
          AND e.connector='${ccs}' AND e."powerKW">0 AND right(e."evseKey",1) IN ('1','2')
          AND left(e."evseKey",-1)='DETNMEGL'||replace(e."shellCabinet"->>'registerKey','-','')) IS TRUE) AS valid
      FROM jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer,connector text,"shellCabinet" jsonb) GROUP BY 1
    ) SELECT FROM register_cabinets r FULL JOIN source_cabinets u USING (cabinet)
      HAVING count(*)>0 AND NOT nextstop.register_shell_cabinet_conflict($1,array_agg(r.cabinet))
        AND count(*)=count(DISTINCT u.hardware) AND count(*)=count(DISTINCT r.installation)
        AND bool_and((r.valid AND u.valid AND r.power=u.power AND NOT EXISTS (
          SELECT FROM nextstop.normalized_charging_points claim WHERE claim.projection_id=$1 AND claim.provider_id='${register}'
            AND claim.provider_evse_key IN (replace(r.cabinet,'-',''),'ID'||replace(r.cabinet,'-',''))
            AND claim.location_id<>r.installation)) IS TRUE)
  )`;
