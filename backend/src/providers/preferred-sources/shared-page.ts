export const maxSnapshotAgeMs = 60_000;

export function fresh(timestamp: number, now: number): boolean {
  const age = now - timestamp;
  return age >= -10_000 && age <= maxSnapshotAgeMs;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalized(value: string): string {
  return value.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ")
    .replaceAll("ß", "ss").replace(/str\.(?= \d)/gu, "strasse")
    .replace(/([ -])str(?= \d+[a-z]?$)/u, "$1strasse");
}
