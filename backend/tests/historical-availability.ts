import { preferredOperatorKeys } from "../src/domain/candidate-search.js";
import scenarios from "../../scripts/historical-simulator/scenarios.json" with { type: "json" };
import { alwaysRun, expectations, type Scenario } from "./historical-sites.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// A site can be split over several installation addresses. Treat a full address
// as one key so that house no. 2 never accidentally matches no. 2a or 20.
function key(text: string) {
  return text.toLowerCase().replaceAll("ß", "ss").replace(/\s+/gu, " ").trim()
    .replace(/ ?str(?:\.|asse)(?= \d)/gu, "strasse");
}

function named(name: string, operator: string) {
  return (key(name) + " ").startsWith(key(operator) + " ") ||
    (operator === "Aral" && name === "BP Europa SE");
}

interface Seen {
  name: string;
  rank: number;
  addresses: string[];
  raw: number;
  latitude: unknown;
}

function checkStops(route: Scenario, seen: Seen[], issues: string[]) {
  const { parks, exclude, horgau } = expectations[route];
  for (const address of exclude ?? []) {
    if (seen.some(r => r.addresses.includes(key(address)))) issues.push("unexpected stop at " + address);
  }
  const distinct = new Set<number>();
  for (const group of parks) {
    const ranks = new Set<number>();
    for (const [operator, address, total] of group) {
      const match = seen.filter(r => named(r.name, operator) && r.addresses.includes(key(address)));
      const label = operator + " at " + address;
      if (match.length !== 1) {
        issues.push(label + " expected once, found " + match.length);
        continue;
      }
      const site = match[0]!;
      ranks.add(site.rank);
      if (site.raw !== total) issues.push(label + " expected " + total + " EVSEs, got " + site.raw);
      // Both Streitheimer Forst carriageways use the very same register address.
      if (horgau && (typeof site.latitude !== "number" || (horgau === "north"
        ? !(site.latitude > 48.412 && site.latitude < 48.413)
        : !(site.latitude > 48.409 && site.latitude < 48.410)))) {
        issues.push(label + " expected the " + horgau + " carriageway");
      }
    }
    if (ranks.size > 1) issues.push("split park: " + group.map(row => row[1]).join(", "));
    for (const rank of ranks) {
      if (distinct.has(rank)) issues.push("distinct sites merged at stop " + rank);
      distinct.add(rank);
    }
  }
}

function preferred(name: string) {
  return preferredOperatorKeys.some(k => k === name.toLowerCase().replace(/[^a-z0-9]/gu, ""));
}

/** Check the app snapshot against the final operator responses from the same
 * search. Separate later reference reads cannot establish the exact free count. */
export function auditRoute(route: Scenario, report: unknown): string[] {
  const issues: string[] = [];
  if (!record(report) || !Array.isArray(report.parks)) return ["missing or malformed simulator evidence"];
  const spec = scenarios[route];
  const food = spec.food ?? "off";
  if (report.minKW !== spec.power || report.points !== spec.points || report.free !== (spec.available ?? 0) ||
      report.range !== spec.range || report.preferred !== spec.preferred || report.food !== food) {
    issues.push("actual search filters differ from the scenario");
  }
  if (report.timeout !== false || report.stable !== true || report.httpOK !== true) {
    issues.push("incomplete search, timeout, transport failure or changing snapshot");
  }
  if (!report.parks.length || report.parks.length > 5 || report.rows !== report.parks.length) {
    issues.push("expected one to five verifiable stops and a matching result count");
  }
  const [min, max] = spec.range.split("_").map(Number);
  const seen: Seen[] = [];
  let previous = 0;
  const parks: unknown[] = report.parks;
  for (const [index, park] of parks.entries()) {
    const rank = index + 1;
    const label = "stop " + rank;
    if (!record(park) || !Array.isArray(park.ops) || !park.ops.length) {
      issues.push(label + " missing operators");
      continue;
    }
    if (park.rank !== rank || !count(park.m) || park.m < previous ||
        park.m < min! * 1000 || park.m > max! * 1000) issues.push(label + " unexpected rank or driving distance");
    if (count(park.m)) previous = park.m;
    if (park.food !== food || park.preferred !== spec.preferred) issues.push(label + " wrong grouping");
    const names = new Set<string>();
    let raw = 0, shown = 0, eligible = 0;
    const operators: unknown[] = park.ops;
    let sawAlternative = false;
    for (const row of operators) {
      if (!record(row) || typeof row.name !== "string" || !row.name || typeof row.address !== "string" ||
          !row.address || !count(row.raw) || !row.raw || !count(row.free) || !count(row.blocked) ||
          !count(row.unknown) || !count(row.shown)) {
        issues.push(label + " invalid operator or counts");
        continue;
      }
      const where = label + " " + row.name + " at " + row.address;
      if (names.has(row.name)) issues.push(where + " duplicate operator");
      names.add(row.name);
      if (!preferred(row.name)) sawAlternative = true;
      else if (spec.preferred && sawAlternative) issues.push(where + " preferred anchor placed after an alternative");
      seen.push({ name: row.name, rank, raw: row.raw, latitude: row.latitude,
        addresses: row.address.split(/[·|]/u).map(key) });
      const { api, free, blocked, unknown } = row;
      if (!record(api) || api.complete !== true || api.required !== row.raw || api.total !== row.raw ||
          api.free !== free || api.blocked !== blocked || api.unknown !== unknown) {
        issues.push(where + " app counts differ from the final API evidence or evidence is incomplete");
      }
      if (free + blocked + unknown !== row.raw || row.shown !== (free + blocked || row.raw)) {
        issues.push(where + " invalid operator total or visible count");
      }
      const unknownOnly = row.unknown === row.raw;
      const german = free + " frei gemeldet" + (unknownOnly ? ", " + unknown + " unbekannt" : "");
      const english = free + " reported available" + (unknownOnly ? ", " + unknown + " unknown" : "");
      if (row.text !== german && row.text !== english) issues.push(where + " incorrect or pending display text");
      // Count hidden unknowns too. They affect the minimum even if the UI omits them.
      if (unknown) issues.push(where + " " + unknown + "/" + row.raw + " unknown" +
        (unknownOnly ? "" : " (hidden in the app)"));
      raw += row.raw;
      shown += row.shown;
      eligible += row.free + row.unknown;
    }
    if (park.raw !== raw || park.shown !== shown) issues.push(label + " park totals differ from operator sums");
    if (raw < spec.points || eligible < (spec.available ?? 0)) issues.push(label + " fails the park-wide minimum");
    if (spec.preferred && ![...names].some(preferred)) issues.push(label + " missing a preferred anchor");
  }
  checkStops(route, seen, issues);
  return issues;
}

// Even a focused run must cover both owner profiles and report any unknowns
// in the rest of the supplied evidence. No implicit success on missing rows.
export function auditJourney(journey: unknown, selected: readonly string[] = []): Map<string, string[]> {
  const rows = record(journey) ? journey : {};
  const required = selected.length ? [...alwaysRun, ...selected] : Object.keys(expectations);
  return new Map([...new Set([...required, ...Object.keys(rows)])].map(route => [
    route, Object.hasOwn(expectations, route) ? auditRoute(route as Scenario, rows[route]) : ["unknown scenario"],
  ]));
}
