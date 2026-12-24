import { preferredOperatorKeys } from "../src/domain/candidate-search.js";
import scenarios from "../../scripts/historical-simulator/scenarios.json" with { type: "json" };
import { operatorName } from "./historical-operators.js";
import { alwaysRun, expectations, staticExpectations, type Scenario } from "./historical-sites.js";

type Mode = "live" | "static";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// A site can be split over several installation addresses. Treat a full address
// as one key so that house no. 2 never accidentally matches no. 2a or 20.
export function addressKey(text: string) {
  return text.toLowerCase().replaceAll("ß", "ss").replace(/\s+/gu, " ").trim()
    .replace(/ ?str(?:\.|asse)(?= \d)/gu, "strasse");
}

function named(name: string, operator: string) {
  if (operator === "EWE Go") return operatorName(name) === operator;
  return (addressKey(name) + " ").startsWith(addressKey(operator) + " ") ||
    (operator === "Aral" && name === "BP Europa SE");
}

export interface SiteObservation {
  route: Scenario;
  name: string;
  address: string;
  unknown: number;
  hidden: boolean;
  invalid: boolean;
}

type Observe = (observation: SiteObservation) => void;

interface Seen extends SiteObservation {
  rank: number;
  addresses: string[];
  raw: number;
  latitude: unknown;
}

function checkStops(route: Scenario, seen: Seen[], issues: string[], mode: Mode) {
  const { parks, exclude, horgau } = (mode === "static" ? staticExpectations : expectations)[route];
  for (const address of exclude ?? []) {
    const excluded = seen.filter(r => r.addresses.includes(addressKey(address)));
    for (const site of excluded) site.invalid = true;
    if (excluded.length) issues.push("unexpected stop at " + address);
  }
  const distinct = new Set<number>();
  const invalidRanks = new Set<number>();
  for (const group of parks) {
    const ranks = new Set<number>();
    for (const [operator, address, total] of group) {
      const match = seen.filter(r => named(r.name, operator) && r.addresses.includes(addressKey(address)));
      const label = operator + " at " + address;
      if (match.length !== 1) {
        for (const site of match) site.invalid = true;
        issues.push(label + " expected once, found " + match.length);
        continue;
      }
      const site = match[0]!;
      ranks.add(site.rank);
      if (site.raw !== total) {
        site.invalid = true;
        issues.push(label + " expected " + total + " EVSEs, got " + site.raw);
      }
      // Both Streitheimer Forst carriageways use the very same register address.
      if (horgau && (typeof site.latitude !== "number" || (horgau === "north"
        ? !(site.latitude > 48.412 && site.latitude < 48.413)
        : !(site.latitude > 48.409 && site.latitude < 48.410)))) {
        site.invalid = true;
        issues.push(label + " expected the " + horgau + " carriageway");
      }
    }
    if (ranks.size > 1) issues.push("split park: " + group.map(row => row[1]).join(", "));
    for (const rank of ranks) {
      if (ranks.size > 1 || distinct.has(rank)) invalidRanks.add(rank);
      if (distinct.has(rank)) issues.push("distinct sites merged at stop " + rank);
      distinct.add(rank);
    }
  }
  for (const site of seen) if (invalidRanks.has(site.rank)) site.invalid = true;
}

// Keep the original three operators fixed for archived occupancy runs.
const archivedPreferredOperatorKeys = [
  "enbw", "enbwag", "enbwmobility", "enbwmobilityagundcokg",
  "jet", "jetstrom", "jettankstellendeutschlandgmbh",
  "ewego", "ewegogmbh",
];

function preferred(name: string, mode: Mode) {
  const key = name.toLowerCase().replace(/[^a-z0-9]/gu, "");
  const keys: readonly string[] = mode === "live" ? archivedPreferredOperatorKeys : preferredOperatorKeys;
  return keys.includes(key);
}

/** Only explicit static mode checks candidate counts instead of terminal
 * occupancy responses. Never select a weaker check based on the input. */
export function auditRoute(route: Scenario, report: unknown, observe?: Observe, mode: Mode = "live"): string[] {
  const issues: string[] = [];
  if (!record(report) || !Array.isArray(report.parks)) return ["missing or malformed simulator evidence"];
  const spec = scenarios[route];
  const food = spec.food ?? "off";
  if (mode === "static") {
    if (report.staticOnly !== true || report.effectiveFree !== 0 ||
        !count(report.searchRequests) || !report.searchRequests || report.liveMs !== undefined) {
      issues.push("expected static candidate searches without a free minimum or live requests");
    }
  } else if (report.staticOnly === true || route === "A8PreferredWide") {
    issues.push("static results cannot establish live coverage");
  }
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
  const searchValid = issues.length === 0;
  const seen: Seen[] = [];
  let previous = 0;
  const parks: unknown[] = report.parks;
  for (const [index, park] of parks.entries()) {
    const rank = index + 1;
    const label = "stop " + rank;
    const beforePark = issues.length;
    if (!record(park) || !Array.isArray(park.ops) || !park.ops.length) {
      issues.push(label + " missing operators");
      continue;
    }
    if (park.rank !== rank || !count(park.m) || park.m < previous ||
        park.m < min! * 1000 || park.m > max! * 1000) issues.push(label + " unexpected rank or driving distance");
    if (count(park.m)) previous = park.m;
    if (park.food !== food || park.preferred !== spec.preferred) issues.push(label + " wrong grouping");
    // A structural failure affects every operator in this park. Unknown
    // statuses are findings on a single row, even when they are hidden.
    const members: Seen[] = [];
    let parkValid = searchValid && issues.length === beforePark;
    const failPark = (message: string) => {
      parkValid = false;
      issues.push(message);
    };
    const names = new Set<string>();
    let raw = 0, shown = 0, eligible = 0;
    const operators: unknown[] = park.ops;
    let sawAlternative = false;
    for (const row of operators) {
      if (!record(row) || typeof row.name !== "string" || !row.name || typeof row.address !== "string" || !row.address) {
        issues.push(label + " invalid operator or counts");
        continue;
      }
      if (!count(row.raw) || !row.raw || !count(row.shown)) {
        issues.push(label + " invalid operator or counts");
        observe?.({ route, name: row.name, address: row.address, invalid: true,
          unknown: count(row.unknown) ? row.unknown : 0, hidden: false });
        continue;
      }
      const beforeOperator = issues.length;
      const where = label + " " + row.name + " at " + row.address;
      const location = { route, name: row.name, rank, raw: row.raw, latitude: row.latitude,
        address: row.address, addresses: row.address.split(/[·|]/u).map(addressKey) };
      if (names.has(row.name)) failPark(where + " duplicate operator");
      names.add(row.name);
      if (!preferred(row.name, mode)) sawAlternative = true;
      else if (spec.preferred && sawAlternative) failPark(where + " preferred anchor placed after an alternative");
      raw += row.raw;
      shown += row.shown;
      if (mode === "static") {
        if (row.registered !== row.raw || row.shown !== row.raw) {
          issues.push(where + " displayed count differs from the static candidate evidence");
        }
        if (row.text !== "" || row.voltageHint !== "" || row.citations !== 0 ||
            ["free", "blocked", "unknown", "api"].some(key => Object.hasOwn(row, key))) {
          issues.push(where + " unexpected live data or status text");
        }
        members.push({ ...location, unknown: 0, hidden: false, invalid: issues.length !== beforeOperator });
        continue;
      }
      if (!count(row.free) || !count(row.blocked) || !count(row.unknown)) {
        issues.push(label + " invalid operator or counts");
        observe?.({ route, name: row.name, address: row.address, invalid: true,
          unknown: count(row.unknown) ? row.unknown : 0, hidden: false });
        continue;
      }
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
      members.push({ ...location, unknown, hidden: unknown > 0 && !unknownOnly, invalid: issues.length !== beforeOperator });
      // Count hidden unknowns too. They affect the minimum even if the UI omits them.
      if (unknown) issues.push(where + " " + unknown + "/" + row.raw + " unknown" +
        (unknownOnly ? "" : " (hidden in the app)"));
      eligible += row.free + row.unknown;
    }
    if (park.raw !== raw || park.shown !== shown) failPark(label + " park totals differ from operator sums");
    if (raw < spec.points || (mode === "live" && eligible < (spec.available ?? 0))) {
      failPark(label + " fails the park-wide minimum");
    }
    if (spec.preferred && ![...names].some(name => preferred(name, mode))) failPark(label + " missing a preferred anchor");
    if (!parkValid) for (const site of members) site.invalid = true;
    seen.push(...members);
  }
  checkStops(route, seen, issues, mode);
  if (mode === "live") for (const site of seen) observe?.(site);
  return issues;
}

// Even a focused run must cover both owner profiles and report any unknowns
// in the rest of the supplied evidence. No implicit success on missing rows.
export function auditJourney(
  journey: unknown, selected: readonly string[] = [], observe?: Observe, mode: Mode = "live",
): Map<string, string[]> {
  const rows = record(journey) ? journey : {};
  const required = selected.length ? [...alwaysRun, ...selected] :
    Object.keys(expectations).filter(route => mode === "static" || route !== "A8PreferredWide");
  return new Map([...new Set([...required, ...Object.keys(rows)])].map(route => [
    route, Object.hasOwn(expectations, route) ? auditRoute(route as Scenario, rows[route], observe, mode) : ["unknown scenario"],
  ]));
}
