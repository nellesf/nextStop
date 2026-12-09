import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
const decimal = (column: string) => `CASE WHEN trim(q.raw_payload->>'${column}') ~ '^[+]?[0-9]{1,3}([.,][0-9]{1,18})?$'
  THEN replace(trim(q.raw_payload->>'${column}'),',','.')::double precision END`;

// A malformed row is unavailable for search, but can still identify a competing public location.
export const quarantinedRegisterLocationsSQL = `quarantined_register_locations AS MATERIALIZED (
  SELECT q.raw_payload->>'Betreiber' AS operator_name,
    CASE WHEN lat BETWEEN 47 AND 56 AND lon BETWEEN 5 AND 16
      THEN ST_SetSRID(ST_MakePoint(lon,lat),4326)::geography END AS coordinate
  FROM nextstop.provider_quarantine q CROSS JOIN LATERAL
    (SELECT ${decimal("Breitengrad")} AS lat,${decimal("Längengrad")} AS lon) pin
  WHERE q.projection_id=$1 AND q.provider_id='${register}'
)`;

// Match explicit identifiers from all six slots, including multiline declarations. Bootstrap data
// already preserves the original authority fields even if normalization rejected their equipment.
export function quarantinedRegisterKeySQL(projection: string, matches: (key: string) => string): string {
  return `EXISTS (SELECT FROM nextstop.provider_quarantine q
    CROSS JOIN generate_series(1,6) slot
    CROSS JOIN LATERAL (SELECT q.raw_payload->>('EVSE-ID'||slot) AS raw) value
    CROSS JOIN LATERAL (SELECT value.raw UNION ALL
      SELECT regexp_split_to_table(value.raw,'[[:space:],;/|]+')) mention
    CROSS JOIN LATERAL (SELECT upper(regexp_replace(mention.raw,'[^A-Za-z0-9]','','g')) AS key) claim
    WHERE q.projection_id=${projection} AND q.provider_id='${register}' AND claim.key<>'' AND ${matches("claim.key")})`;
}
