import assert from "node:assert/strict";
import test from "node:test";
import scenarios from "../../../scripts/historical-simulator/scenarios.json" with { type: "json" };
import { auditJourney, auditRoute } from "../historical-availability.js";
import { coverageReport, reviewJourney, totals } from "../historical-coverage.js";
import { comparisonSites } from "../historical-operators.js";
import { alwaysRun, expectations, type Scenario } from "../historical-sites.js";

// Synthetic statuses on public register addresses. Live checks run separately
// against the app's recorded terminal responses, never against these numbers.
function operator(name: string, address: string, raw: number, free: number, unknown = 0) {
  const blocked = raw - free - unknown;
  const text = free + " frei gemeldet" + (unknown === raw ? ", " + unknown + " unbekannt" : "");
  return { name, address, free, blocked, unknown, raw, shown: raw - unknown || raw, text,
    api: { required: raw, total: raw, free, blocked, unknown, complete: true } };
}

function ride(id: Scenario, ...groups: ReturnType<typeof operator>[][]) {
  const spec = scenarios[id];
  const food = spec.food ?? "off", preferred = spec.preferred;
  const parks = groups.map((ops, i) => ({
    rank: i + 1, m: Number(spec.range.split("_")[0]) * 1000 + (i + 1) * 1000, ops,
    raw: ops.reduce((sum, op) => sum + op.raw, 0), shown: ops.reduce((sum, op) => sum + op.shown, 0),
    food, preferred,
  }));
  return { minKW: spec.power, points: spec.points, free: spec.available ?? 0, range: spec.range,
    food, preferred, timeout: false, stable: true, httpOK: true, rows: parks.length, parks };
}

function examples() {
  return {
    A8Preferred: ride("A8Preferred",
      [operator("JET Tankstellen Deutschland GmbH", "89312 Günzburg Lochfelbenstr. 39", 8, 6)],
      [operator("EnBW mobility+ AG und Co.KG", "89129 Langenau/Seligweiler Flurstück 313", 4, 0),
        operator("Tesla Germany GmbH", "89081 Ulm Seligweiler 1", 36, 7)]),
    A8McDonalds: ride("A8McDonalds",
      [operator("EnBW mobility+ AG und Co.KG", "86316 Friedberg Winterbruckenweg 51", 2, 1),
        operator("Fastned Deutschland GmbH & Co. KG", "86316 Friedberg Winterbruckenweg 53", 4, 3)]),
  };
}

void test("both Munich West profiles are pinned and required even in focused simulator checks", () => {
  const common = { from: [48.147, 11.48], to: [51.1947, 6.4354] };
  assert.deepEqual(scenarios.A8Preferred, { ...common, power: 250, points: 4, available: null,
    range: "100_150_km", food: null, preferred: true });
  assert.deepEqual(scenarios.A8McDonalds, { ...common, power: 300, points: 2, available: 4,
    range: "50_100_km", food: "mcdonalds", preferred: false });
  const result = auditJourney(examples(), ["A8Preferred"]);
  assert.deepEqual([...result.keys()], alwaysRun);
  assert.deepEqual([...result.values()], [[], []]);
  assert.match(auditJourney({}, ["A8Preferred"]).get("A8McDonalds")!.join(), /missing/u);
  assert.match(auditJourney(examples()).get("Merklingen250")!.join(), /missing/u);
  assert.deepEqual(Object.keys(scenarios).sort(), Object.keys(expectations).sort());
});

void test("Seligweiler must include the complete 36-point site even if all 20 older high-power entries report", () => {
  const { A8Preferred } = examples();
  const [jet, seligweiler] = A8Preferred.parks;
  const legacy = operator("Tesla Germany GmbH", "89081 Ulm Seligweiler 1", 20, 7);
  const old = ride("A8Preferred", jet!.ops, [seligweiler!.ops[0]!, legacy]);
  assert.match(auditRoute("A8Preferred", old).join(), /expected 36 EVSEs/u);
});

void test("an old 16-unknown Merklingen run fails on coverage and size, a full 24-EVSE report passes", () => {
  const address = "89188 Merklingen Nellingerstr. 25";
  const old = ride("Merklingen250", [operator("IONITY GmbH", address, 16, 0, 16)]);
  const reason = auditRoute("Merklingen250", old).join();
  assert.match(reason, /16\/16 unknown/u);
  assert.match(reason, /expected 24 EVSEs/u);
  for (const id of ["Merklingen250", "Merklingen300", "Merklingen350", "Merklingen400"] as const) {
    const row = operator("IONITY GmbH", "89188 Merklingen Nellinger Straße 25", id === "Merklingen400" ? 8 : 24, 0);
    assert.deepEqual(auditRoute(id, ride(id, [row])), [], id + " full occupancy is still known");
  }
});

void test("incorrect app numbers fail independently of status coverage, grouping and case selection", () => {
  const { A8Preferred, A8McDonalds } = examples();
  const jet = A8Preferred.parks[0]!.ops[0]!;
  jet.api.free--;
  jet.api.blocked++;
  const park = A8McDonalds.parks[0]!;
  park.ops[0]!.text = "0 frei gemeldet";
  park.shown++;
  A8McDonalds.timeout = true;
  A8McDonalds.free = 0;
  assert.match(auditRoute("A8Preferred", A8Preferred).join(), /final API/u);
  const errors = auditRoute("A8McDonalds", A8McDonalds).join();
  for (const failure of ["display text", "park totals", "timeout", "filters"]) assert.ok(errors.includes(failure));
});

void test("free count is park-wide and hidden gaps cannot masquerade as full live coverage", () => {
  const row = operator("EnBW", "86316 Friedberg Winterbruckenweg 51", 2, 1);
  const other = operator("Fastned", "86316 Friedberg Winterbruckenweg 53", 4, 2);
  assert.match(auditRoute("A8McDonalds", ride("A8McDonalds", [row, other])).join(), /park-wide minimum/u);
  const partial = { ...other, unknown: 1, shown: 3, blocked: 1, api: { ...other.api, unknown: 1, blocked: 1 } };
  const errors = auditRoute("A8McDonalds", ride("A8McDonalds", [row, partial]));
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /1\/4 unknown \(hidden/u);
  const { A8Preferred } = examples();
  const seligweiler = A8Preferred.parks[1]!;
  seligweiler.ops.reverse();
  assert.match(auditRoute("A8Preferred", A8Preferred).join(), /preferred anchor/u);
});

void test("opposite carriageways cannot substitute for or be merged with the requested side", () => {
  const stop = operator("Autostrom plus GmbH", "86497 Horgau Herpfenried 0", 6, 5);
  for (const [id, latitude] of [["A8East6", 48.409611], ["A8West6", 48.412545]] as const) {
    const route = ride(id, [Object.assign({}, stop, { latitude })]);
    assert.deepEqual(auditRoute(id, route), []);
    assert.match(auditRoute(id === "A8East6" ? "A8West6" : "A8East6", route).join(), /carriageway/u);
  }
  const both = operator("IONITY GmbH", "44289 Dortmund Lichtendorf Nord 0 · 58239 Schwerte Lichtendorf Süd 0", 6, 5);
  assert.match(auditRoute("LichtendorfEast300", ride("LichtendorfEast300", [both])).join(), /unexpected stop/u);
});

void test("a nearby business or another house number cannot satisfy a missing expected operator", () => {
  const { A8Preferred } = examples();
  A8Preferred.parks[0]!.ops[0]!.address = "89312 Günzburg Lochfelbenstr. 39a";
  assert.match(auditRoute("A8Preferred", A8Preferred).join(), /JET .*expected once/u);
  const aral = operator("BP Europa SE", "85051 Ingolstadt Fauststraße 3", 4, 2);
  assert.match(auditRoute("FaustWest300", ride("FaustWest300", [aral])).join(), /unexpected stop/u);
});

void test("the comparison denominator stays fixed on a focused run, even for sites absent after a power correction", () => {
  const review = reviewJourney(examples(), alwaysRun);
  assert.deepEqual(Object.fromEntries(Object.entries(comparisonSites).map(([k, sites]) => [k, sites.length])), {
    Allego: 10, "Aral pulse": 5, "EWE Go": 12, EnBW: 32, IONITY: 18, JET: 3, "Shell Recharge": 15,
  });
  assert.deepEqual(totals(review.required), { sites: 95, seen: 3, complete: 3, gaps: 0, hidden: 0, invalid: 0 });
  assert.equal(totals(review.others).seen, 2);
  assert.match(coverageReport(review), /Not seen \| Aral pulse \| 85051 Ingolstadt Fauststraße 3/u);
  const aral = operator("BP Europa SE", "85051 Ingolstadt Fauststraße 3", 1, 0);
  const partner = operator("EWE Go GmbH", "85051 Ingolstadt Münchener Str. 134", 3, 0);
  const lower = reviewJourney({ ...examples(), FaustWest50x4: ride("FaustWest50x4", [aral, partner]) }, alwaysRun);
  assert.equal(totals(lower.required).complete, 5);
  assert.doesNotMatch(coverageReport(lower), /Not seen \| Aral pulse \| 85051 Ingolstadt/u);
});

void test("a later complete report cannot hide an earlier unknown for the same operator and address", () => {
  const first = operator("EWE Go GmbH", "86368 Gersthofen Dieselstr. 38", 6, 4, 1);
  const second = operator("EWE Go", "86368 Gersthofen Dieselstraße 38", 6, 6);
  const unrelated = operator("EWE Go HOCHTIEF Ladepartner GmbH & Co. KG", "86368 Gersthofen Dieselstr. 38", 2, 0, 2);
  const extra = operator("JET Tankstellen Deutschland GmbH", "89312 Günzburg Lochfelbenstr. 39a", 3, 2);
  const evidence = { A8McDonalds: ride("A8McDonalds", [first, unrelated, extra]),
    Gersthofen: ride("Gersthofen", [second], [operator("Plenitude", "86368 Gersthofen Mercedesring 2", 8, 8)]) };
  const review = reviewJourney(evidence, alwaysRun);
  assert.deepEqual(totals(review.required), { sites: 95, seen: 1, complete: 0, gaps: 1, hidden: 1, invalid: 0 });
  assert.equal(totals(review.others).gaps, 1);
  assert.equal(totals(review.additional).seen, 1);
  assert.deepEqual(review.audit, auditJourney(evidence, alwaysRun));
  assert.match(coverageReport(review), /EWE Go \| 12 \| 1 \| 0 \| 1 \| 1 \| 0/u);
});

void test("invalid snapshots and incomplete API evidence cannot be counted as always complete", () => {
  const evidence = examples();
  evidence.A8Preferred.parks[0]!.ops[0]!.api.complete = false;
  evidence.A8McDonalds.timeout = true;
  const review = reviewJourney(evidence, alwaysRun);
  assert.equal(totals(review.required).invalid, 2);
  assert.equal(totals(review.required).complete, 1);
  const old = operator("IONITY", "89188 Merklingen Nellingerstr. 25", 16, 16);
  const stale = reviewJourney({ Merklingen250: ride("Merklingen250", [old]) }, alwaysRun);
  assert.equal(totals(stale.required).invalid, 1);
  assert.equal(totals(stale.required).complete, 0);
});

void test("combined installations count once without matching a different set of addresses", () => {
  const a = "44289 Dortmund Lichtendorf Nord 0", b = "44289 Dortmund Römerstr. 28";
  const site = (address: string) => operator("IONITY", address, 6, 1);
  const review = reviewJourney({ LichtendorfWest300: ride("LichtendorfWest300", [site(b + " | " + a)]),
    LichtendorfEast300: ride("LichtendorfEast300", [site(a)]) }, alwaysRun);
  assert.equal(totals(review.required).seen, 1);
  assert.equal(totals(review.additional).seen, 1);
});

void test("additional profiles preserve the separate preferred selection and route checkpoints", () => {
  assert.equal(Object.keys(scenarios).length, 50);
  assert.deepEqual(scenarios.A8PreferredWide, { ...scenarios.A8Preferred, range: "50_150_km" });
  assert.deepEqual(scenarios.FaustPreferred50x4, { ...scenarios.FaustWest50x4, preferred: true });
  for (const [name, km] of [["TripBurgau", 95], ["TripKM240", 240], ["TripKM400", 400], ["TripKM528", 528]] as const) {
    assert.deepEqual(scenarios[name], { ...scenarios.TripAugsburg, progressKM: km, available: 2 });
  }
});

function staticRide(id: Scenario, ...groups: ReturnType<typeof operator>[][]) {
  const saved = ride(id, ...groups);
  const parks = saved.parks.map(park => ({
    ...park, ops: park.ops.map(({ name, address, raw, shown }) =>
      ({ name, address, raw, shown, registered: raw, text: "", voltageHint: "", citations: 0 })),
  }));
  return { ...saved, parks, effectiveFree: 0, staticOnly: true, searchRequests: 1 };
}

void test("only static searches accept the exact Vattenfall names as preferred anchors", () => {
  const archived = examples().A8Preferred.parks.map(park => park.ops);
  for (const name of ["Vattenfall", "VATTENFALL In-Charge", "Vattenfall Smarter Living GmbH"]) {
    const stop = [operator(name, "Test site", 4, 2)];
    assert.deepEqual(auditRoute("A8PreferredWide", staticRide("A8PreferredWide", stop), undefined, "static"), []);
    assert.match(auditRoute("A8Preferred", ride("A8Preferred", ...archived, stop)).join(), /missing a preferred anchor/u);
  }
  for (const name of ["InCharge", "Vattenfall Partner GmbH"]) {
    const report = staticRide("A8PreferredWide", [operator(name, "Test site", 4, 2)]);
    assert.match(auditRoute("A8PreferredWide", report, undefined, "static").join(), /missing a preferred anchor/u);
  }
});

void test("static snapshots require both profiles, retained legacy input and static evidence for every count", () => {
  const original = examples().A8Preferred.parks;
  const preferred = staticRide("A8Preferred", original[0]!.ops, [original[1]!.ops[0]!,
    operator("Tesla Germany GmbH", "89081 Ulm Seligweiler 1", 20, 0)]);
  const food = staticRide("A8McDonalds", [operator("EnBW", "86316 Friedberg Winterbruckenweg 51", 2, 0)]);
  const wide = staticRide("A8PreferredWide",
    [operator("Aral Pulse", "Test site A", 4, 0)],
    [operator("BP Europa SE", "Test site B", 4, 0)]);
  wide.parks[0]!.m = 50_000;
  wide.parks[1]!.m = 150_000;
  const evidence = { A8Preferred: preferred, A8McDonalds: food, A8PreferredWide: wide };
  const audit = () => auditJourney(evidence, ["A8PreferredWide"], undefined, "static");
  assert.deepEqual([...audit().values()], [[], [], []]);
  assert.equal(food.free, 4);
  assert.equal(auditJourney({}).size, 49);
  assert.equal(auditJourney({}, [], undefined, "static").size, 50);
  assert.match(auditRoute("A8McDonalds", food).join(), /cannot establish live coverage/u);
  assert.match(auditRoute("A8McDonalds", examples().A8McDonalds, undefined, "static").join(), /static candidate/u);

  preferred.parks[0]!.ops[0]!.registered--;
  food.effectiveFree = 4;
  wide.parks[0]!.ops[0]!.text = "0 frei gemeldet";
  wide.parks[1]!.m++;
  const failed = audit();
  assert.match(failed.get("A8Preferred")!.join(), /static candidate evidence/u);
  assert.match(failed.get("A8McDonalds")!.join(), /free minimum/u);
  assert.match(failed.get("A8PreferredWide")!.join(), /status text/u);
  assert.match(failed.get("A8PreferredWide")!.join(), /driving distance/u);
});

void test("excluded stops and wrong carriageways cannot earn complete coverage", () => {
  const aral = operator("BP Europa SE", "85051 Ingolstadt Fauststraße 3", 4, 2);
  const enbw = operator("EnBW", "85053 Ingolstadt Eriagstraße 13", 2, 0);
  const wrong = { ...operator("Autostrom plus GmbH", "86497 Horgau Herpfenried 0", 6, 5), latitude: 48.409611 };
  const report = reviewJourney({
    FaustWest300: ride("FaustWest300", [enbw], [aral]),
    A8West6: ride("A8West6", [wrong]),
  }, alwaysRun);
  assert.match(report.audit.get("FaustWest300")!.join(), /unexpected stop/u);
  assert.match(report.audit.get("A8West6")!.join(), /carriageway/u);
  assert.equal(totals(report.required).invalid, 1);
  assert.equal(totals(report.required.filter(s => s.operator === "EnBW")).complete, 1);
  assert.equal(totals(report.others).invalid, 1);
  assert.equal(totals(report.others).complete, 0);
});

void test("split and merged stops invalidate the affected parks, including the first merged site", () => {
  const east = operator("IONITY",
    "54533 Niederöfflingen Autobahntankstelle Eifel-Ost 0 · 54533 Niederöfflingen Eifel Ost 0", 6, 2);
  const neighbour = operator("EnBW", "54533 Niederöffingen Autobahnraststätte Eifel Ost 0", 2, 1);
  const north = operator("IONITY",
    "86899 Landsberg am Lech Lechwiesen Nord 0 · 86899 Landsberg am Lech Stadtwaldstr. 1", 6, 0);
  const landsberg = operator("EnBW", "86899 Landsberg am Lech Breslauer Str. 27", 2, 2);
  const report = reviewJourney({
    A1North: ride("A1North", [east], [neighbour]),
    A96West: ride("A96West", [north, landsberg]),
  }, alwaysRun);
  assert.match(report.audit.get("A1North")!.join(), /split park/u);
  assert.match(report.audit.get("A96West")!.join(), /merged/u);
  assert.equal(totals(report.required).invalid, 4);
  assert.equal(totals(report.required).complete, 0);
});

void test("park totals, minimums and preferred anchors affect only the offending park", () => {
  const enbw = operator("EnBW", "86316 Friedberg Winterbruckenweg 51", 2, 1);
  const ionity = operator("IONITY", "86316 Friedberg Winterbruckenweg 66", 16, 2);
  const jet = operator("JET", "89312 Günzburg Lochfelbenstr. 39", 8, 6);
  const food = ride("A8McDonalds", [jet], [enbw, ionity]);
  const wrongTotal = ride("A8McDonalds", [jet], [enbw, operator("IONITY", ionity.address, 16, 8)]);
  wrongTotal.parks[1]!.shown--;
  const preferred = (ops: typeof enbw[]) => ride("A8Preferred", [jet], ops);
  for (const [id, evidence, reason, affected] of [
    ["A8McDonalds", food, /park-wide minimum/u, 2],
    ["A8McDonalds", wrongTotal, /park totals/u, 2],
    ["A8Preferred", preferred([ionity]), /missing a preferred anchor/u, 1],
    ["A8Preferred", preferred([ionity, enbw]), /preferred anchor placed after/u, 2],
    ["A8Preferred", preferred([enbw]), /park-wide minimum/u, 1],
  ] as const) {
    const report = reviewJourney({ [id]: evidence }, alwaysRun);
    assert.match(report.audit.get(id)!.join(), reason);
    assert.equal(totals(report.required).invalid, affected);
    assert.equal(totals(report.required).complete, 1);
    assert.equal(totals(report.required.filter(s => s.operator === "JET")).complete, 1);
  }
});

void test("another provider's unknowns still fail the strict audit without invalidating the seven", () => {
  const enbw = operator("EnBW", "86316 Friedberg Winterbruckenweg 51", 2, 1);
  const other = operator("Fastned", "86316 Friedberg Winterbruckenweg 53", 4, 2, 1);
  for (const rows of [[other, enbw], [enbw, other]]) {
    const report = reviewJourney({ A8McDonalds: ride("A8McDonalds", rows) }, alwaysRun);
    assert.match(report.audit.get("A8McDonalds")!.join(), /hidden in the app/u);
    assert.equal(totals(report.others).hidden, 1);
    assert.equal(totals(report.required).complete, 1);
    assert.equal(totals(report.required).invalid, 0);
  }
});

void test("impossible operator counts invalidate that row even if the park sums match", () => {
  const { A8McDonalds } = examples();
  const enbw = A8McDonalds.parks[0]!.ops[0]!;
  enbw.blocked++;
  enbw.api.blocked++;
  const report = reviewJourney({ A8McDonalds }, alwaysRun);
  assert.match(report.audit.get("A8McDonalds")!.join(), /invalid operator total/u);
  assert.equal(totals(report.required).invalid, 1);
  assert.equal(totals(report.required).complete, 0);
  assert.equal(totals(report.others).complete, 1);
});
