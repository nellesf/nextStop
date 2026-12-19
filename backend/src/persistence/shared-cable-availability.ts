// A confirmed pair is one physical EVSE. A session on either cable blocks
// that EVSE. Otherwise both reports must be present and conclusive. Allow
// only the cable(s) meeting the power minimum to determine usability.
export function sharedCableStateSQL(shared: string, key: string, qualifies: string): string {
  return `WHEN bool_or(${shared}) THEN CASE
    WHEN bool_or((${shared}) AND observation.availability_state IN ('occupied','reserved')) THEN 'occupied'
    WHEN count(*)<>2 OR count(DISTINCT ${key})<>2
      OR NOT bool_and(((${shared}) AND observation.availability_state IN ('available','out_of_service')
        AND (${qualifies}) IS NOT NULL) IS TRUE) THEN 'unknown'
    WHEN count(DISTINCT observation.availability_state) FILTER (WHERE ${qualifies})=1
      THEN min(observation.availability_state) FILTER (WHERE ${qualifies})
    ELSE 'unknown' END`;
}

// Confirmed inventories store the primary connector first, then its
// alternate. Missing or malformed ratings cannot rule that alternate out.
export const confirmedAlternateQualifiesSQL = (threshold: string) => `CASE
  WHEN jsonb_typeof(point.connectors#>'{1,maximumPowerKW}')='number'
    AND point.connectors#>'{1,maximumPowerKW}'>'0'::jsonb
    AND point.connectors#>'{1,maximumPowerKW}'<=to_jsonb(point.maximum_power_kw)
  THEN point.connectors#>'{1,maximumPowerKW}'>=to_jsonb(${threshold}::integer) END`;
