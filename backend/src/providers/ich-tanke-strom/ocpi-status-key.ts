/** BFE retains the originating CPO, which need not have a Swiss country code. */
export interface OcpiStatusKey {
  readonly country_code: string;
  readonly party_id: string;
  readonly location_id: string;
  readonly evse_uid: string;
}

function pathId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_*:.-]{1,64}$/u.test(value) &&
    value !== "." && value !== "..";
}

export function readOcpiStatusKey(value: unknown): OcpiStatusKey {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Missing BFE status identity.");
  }
  const { country_code, party_id, location_id, evse_uid } = value as Record<string, unknown>;
  if (typeof country_code !== "string" || !/^[A-Z]{2}$/u.test(country_code) ||
      typeof party_id !== "string" || !/^[A-Z0-9]{3}$/u.test(party_id) ||
      !pathId(location_id) || !pathId(evse_uid)) {
    throw new Error("Invalid BFE status identity.");
  }
  return { country_code, party_id, location_id, evse_uid };
}

/** Do not normalize opaque IDs like public EVSE identifiers or conflate separators. */
export function ocpiStatusKey(value: unknown): string {
  const key = readOcpiStatusKey(value);
  return JSON.stringify([key.country_code, key.party_id, key.location_id, key.evse_uid]);
}

export function readOcpiInstant(value: unknown): string {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|\+00:00)$/u.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error("Invalid BFE UTC timestamp.");
  }
  return new Date(value).toISOString();
}
