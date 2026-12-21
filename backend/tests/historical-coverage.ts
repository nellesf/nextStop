import { addressKey, auditJourney, type SiteObservation } from "./historical-availability.js";
import { comparisonSites, operatorName } from "./historical-operators.js";

function identity(operator: string, address: string) {
  const parts = new Set(address.split(/[·|]/u).map(addressKey));
  return JSON.stringify([operator, [...parts].sort()]);
}

interface Site {
  operator: string;
  address: string;
  observations: SiteObservation[];
}

export function totals(sites: Site[]) {
  const seen = sites.filter(s => s.observations.length);
  return {
    sites: sites.length,
    seen: seen.length,
    complete: seen.filter(s => s.observations.every(o => !o.invalid && !o.unknown)).length,
    gaps: seen.filter(s => s.observations.some(o => o.unknown)).length,
    hidden: seen.filter(s => s.observations.some(o => o.hidden)).length,
    invalid: seen.filter(s => s.observations.some(o => o.invalid)).length,
  };
}

/** One journey per revision. A later sighting can never erase an earlier gap. */
export function reviewJourney(evidence: unknown, selected: readonly string[] = []) {
  const sites = new Map<string, Site>();
  const required: Site[] = [], additional: Site[] = [], others: Site[] = [];
  function add(operator: string, address: string, bucket: Site[]) {
    const site: Site = { operator, address, observations: [] };
    const id = identity(operator, address);
    if (sites.has(id)) throw new Error("Duplicate comparison site " + id);
    sites.set(id, site);
    bucket.push(site);
    return site;
  }
  for (const [operator, addresses] of Object.entries(comparisonSites)) {
    for (const address of addresses) add(operator, address, required);
  }
  const audit = auditJourney(evidence, selected, row => {
    const operator = operatorName(row.name);
    const site = sites.get(identity(operator, row.address)) ??
      add(operator, row.address, Object.hasOwn(comparisonSites, operator) ? additional : others);
    site.observations.push(row);
  });
  return { audit, required, additional, others };
}

export function coverageReport(review: ReturnType<typeof reviewJourney>) {
  const lines = ["Distinct operator and address groups. Every sighting must be valid and fully known.",
    "Scope | Sites | Seen | Always complete | Any unknown | Hidden gaps | Invalid evidence"];
  function row(label: string, sites: Site[]) {
    const t = totals(sites);
    lines.push([label, t.sites, t.seen, t.complete, t.gaps, t.hidden, t.invalid].join(" | "));
  }
  function section(title: string, sites: Site[]) {
    row(title, sites);
    for (const op of new Set(sites.map(s => s.operator))) row("  " + op, sites.filter(s => s.operator === op));
  }
  section("Seven operators, fixed comparison", review.required);
  section("Seven operators, additional locations", review.additional);
  section("Other operators", review.others);
  for (const site of review.required) {
    if (!site.observations.length) lines.push("Not seen | " + site.operator + " | " + site.address);
  }
  return lines.join("\n");
}
