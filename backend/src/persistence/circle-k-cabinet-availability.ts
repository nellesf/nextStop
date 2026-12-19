import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteAddress, normalizedSiteText } from "./german-site-matching.js";

const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const chademo = "DC CHAdeMO";

// A serial corroborates an installation, never an individual EVSE. A bare
// serial is only a proposal until the two slots and the site are verified.
const hyperchargerSerial = "[0-9]{2}BZ[0-9]{4}[A-Z]";
const model = "HYC[ _]?(150|300|400)";
const serialLabel = "(Seriennummer|Serial ?number):? +";
const delimiter = "( +|_| *- *)";
const labelledCabinet = "^(" + serialLabel + "(" + model + delimiter + ")?|" + model + delimiter + ")" + hyperchargerSerial + "$";

export const circleKBareSerialSQL = (point: string) => `(${point}.native_identity ~ '^${hyperchargerSerial}$'
  AND ${point}.provider_evse_key=${point}.native_identity)`;
export const circleKCabinetSerialSQL = (point: string) => `((${point}.native_identity ~* '${labelledCabinet}' OR ${circleKBareSerialSQL(point)})
  AND ${point}.identity_decision='unresolved' AND ${point}.canonical_evse_identity IS NULL)`;

// Zero represents a present, strictly weaker cable after validating its positive rating.
// At an otherwise identical civic address the source may use spaces between
// words in a hyphenated street name. Keep the house number, ranges and suffix.
const streetWords = (sql: string) =>
  `regexp_replace(${normalizedSiteAddress(sql)}, '(?<=[[:alpha:].])-(?=[[:alpha:]])', ' ', 'g')`;
const alternateProfile = "CASE WHEN (SELECT same FROM civic_address) AND alternate_power < powers[1] THEN 0 ELSE alternate_power END";

// The source publishes cables, whereas one register location is one cabinet.
// Compare complete multisets of cabinet profiles: each CCS provides one position,
// and exactly one CCS in a mixed cabinet shares the additional CHAdeMO cable.
export const circleKCabinetProofSQL = `s.provider_id='ionity_ecomovement' AND s.operator_name='Circle K'
  AND scope.operator_name='Circle K Deutschland GmbH' AND s.native_site_id ~ '^Spirii-[0-9]+$'
  AND bool_and((p.member AND p.verified_operator AND p.operator_name=scope.operator_name
    AND p.provider_id='${bundesnetzagenturDescriptor.id}' AND p.identity_decision='unresolved'
    AND p.canonical_evse_identity IS NULL AND (p.native_identity IS NULL AND p.provider_evse_key IS NULL
      OR ${circleKCabinetSerialSQL("p")})) IS TRUE)
  AND EXISTS (
    WITH civic_address AS (
      SELECT NOT scope.geographic OR NOT EXISTS (
        SELECT FROM registry r WHERE NOT EXISTS (
          SELECT FROM geographic_anchors a WHERE a.id=scope.id AND a.anchor=r.location_id
            AND (a.provider_id,a.location_id)=(s.provider_id,s.location_id)
            AND a.register_address->>'houseNumber' NOT IN ('','0')
            AND ${normalizedSiteText("a.register_address->>'city'")}=${normalizedSiteText("s.city")}
            AND ${streetWords("(a.register_address->>'street') || ' ' || (a.register_address->>'houseNumber')")}=${streetWords("s.address")}
        )
      ) AS same
    ), source_cabinets AS (
      SELECT e."circleKCabinet"->>'id' AS cabinet,
        array_agg(e."powerKW" ORDER BY e."powerKW") AS powers,
        max(alt.power_kw) AS alternate_power,
        bool_and((e."circleKCabinet"->>'connector'='${ccs}'
          AND e."circleKCabinet"->>'id' ~ '^[0-9]+$' AND e."evseKey" LIKE 'DECKEE%'
          AND e."powerKW">0 AND (NOT (e."circleKCabinet" ? 'alternate') OR
            (alt.power_kw>0 AND alt.power_kw<=e."powerKW"
             AND e."circleKCabinet"#>>'{alternate,evseKey}' LIKE 'DECKEE%'))) IS TRUE) AND count(*) BETWEEN 1 AND 2
          AND count(DISTINCT e."circleKCabinet")=1
          AND (count(e."circleKCabinet"->'alternate')=0 OR min(e."powerKW")=max(e."powerKW")) AS valid
      FROM jsonb_to_recordset(s.points) AS e("evseKey" text,"powerKW" integer,"circleKCabinet" jsonb)
      CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(e."circleKCabinet"#>'{alternate,powerKW}')='number'
        THEN (e."circleKCabinet"#>>'{alternate,powerKW}')::numeric END AS power_kw) alt
      GROUP BY e."circleKCabinet"->>'id'
    ), register_points AS (
      SELECT r.*, (
        SELECT (plug->>'maximumPowerKW')::numeric FROM jsonb_array_elements(r.connectors) plug
        WHERE plug->>'sourceValue'='${chademo}' AND jsonb_typeof(plug->'maximumPowerKW')='number' LIMIT 1
      ) AS alternate_power
      FROM registry r
    ), register_cabinets AS (
      SELECT r.location_id, array_agg(r.maximum_power_kw ORDER BY r.maximum_power_kw) AS powers,
        max(r.alternate_power) AS alternate_power,
        max(upper(substring(r.native_identity FROM '([[:alnum:]]+)$'))) AS serial,
        bool_or(${circleKBareSerialSQL("r")}) IS TRUE AS bare,
        count(*) BETWEEN 1 AND 2 AND count(r.alternate_power)<=1 AND
        bool_and((r.valid AND '${ccs}'=ANY(r.strongest)
          AND cardinality(r.standards)=1+(r.alternate_power IS NOT NULL)::int) IS TRUE)
          AND (count(r.native_identity)=0 OR (count(r.native_identity)=count(*)
            AND count(DISTINCT r.native_identity)=1)) AS valid
      FROM register_points r GROUP BY r.location_id
    )
    SELECT FROM (SELECT array_agg(jsonb_build_array(powers,${alternateProfile}) ORDER BY powers,${alternateProfile}) AS profiles
      FROM source_cabinets HAVING bool_and(valid)) source
    JOIN (SELECT array_agg(jsonb_build_array(powers,${alternateProfile}) ORDER BY powers,${alternateProfile}) AS profiles
      FROM register_cabinets c HAVING bool_and(valid) AND count(serial)=count(DISTINCT serial)
        AND bool_and(NOT c.bare OR (cardinality(c.powers)=2 AND scope.geographic AND (SELECT same FROM civic_address)
          AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points claim
            WHERE claim.projection_id=$1 AND claim.provider_id='${bundesnetzagenturDescriptor.id}'
              AND claim.provider_evse_key=c.serial AND claim.location_id<>c.location_id)))) registered USING (profiles)
  )`;

