import { readFile } from "node:fs/promises";
import { auditJourney } from "./historical-availability.js";

const [file, option, ...selected] = process.argv.slice(2);
if (!file || (option !== undefined && (option !== "--only" || !selected.length))) {
  throw new Error("Usage: node --import tsx tests/historical-run.ts journey.json [--only SCENARIO ...]");
}
const evidence: unknown = JSON.parse(await readFile(file, "utf8"));
const results = auditJourney(evidence, selected);
let failed = 0;
for (const [route, issues] of results) {
  if (!issues.length) continue;
  failed++;
  console.error(route + "\n  " + issues.join("\n  "));
}
console.log((selected.length ? "Focused" : "Full") + " simulator check: " +
  (results.size - failed) + "/" + results.size + " scenarios passed.");
if (failed) process.exitCode = 1;
