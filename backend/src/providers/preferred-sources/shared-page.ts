import type { ResearchSite } from "./types.js";

/** Snapshot age, not time since a plug last changed state. */
export const maxSnapshotAgeMs = 60_000;

export function fresh(timestamp: number, now: number): boolean {
  const age = now - timestamp;
  return age >= -10_000 && age <= maxSnapshotAgeMs;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function records(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(record);
}

/** Only the expected serialized JSON. Never evaluate provider scripts. */
export function embeddedJSON(html: string, marker: string): unknown {
  const start = html.indexOf(marker);
  if (start < 0 || html.lastIndexOf(marker) !== start) return;
  const end = html.indexOf("</script>", start + marker.length);
  if (end < 0) return;
  return JSON.parse(html.slice(start + marker.length, end)) as unknown;
}

export function normalized(value: string): string {
  return value.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ")
    .replaceAll("ß", "ss").replace(/str\.(?= \d)/gu, "strasse")
    .replace(/([ -])str(?= \d+[a-z]?$)/u, "$1strasse");
}

export function matchesAddress(site: ResearchSite, city: unknown, postcode: unknown, street: unknown): boolean {
  return typeof city === "string" && normalized(city) === normalized(site.city) &&
    postcode === site.postalCode && typeof street === "string" &&
    normalized(street) === normalized(site.street + " " + site.houseNumber);
}
