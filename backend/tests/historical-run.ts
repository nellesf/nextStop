import { readFile } from "node:fs/promises";
import { auditJourney } from "./historical-availability.js";
import { coverageReport, reviewJourney } from "./historical-coverage.js";

const staticOnly = process.argv[2] === "--static";
const [file, option, ...selected] = process.argv.slice(staticOnly ? 3 : 2);
if (!file || (option !== undefined && (option !== "--only" || !selected.length))) {
  throw new Error("Usage: node --import tsx tests/historical-run.ts [--static] journey.json [--only SCENARIO ...]");
}
const evidence: unknown = JSON.parse(await readFile(file, "utf8"));
const review = staticOnly ? undefined : reviewJourney(evidence, selected);
const results = review?.audit ?? auditJourney(evidence, selected, undefined, "static");
let failed = 0;
for (const [route, issues] of results) {
  if (!issues.length) continue;
  failed++;
  console.error(route + "\n  " + issues.join("\n  "));
}
if (review) console.log(coverageReport(review));
console.log((selected.length ? "Focused" : "Full") + " simulator check: " +
  (results.size - failed) + "/" + results.size + " scenarios passed.");
const missing = review?.required.filter(s => !s.observations.length) ?? [];
if (missing.length) console.log(missing.length + " comparison sites remain untested.");
if (failed || (!selected.length && missing.length)) process.exitCode = 1;
