import assert from "node:assert/strict";
import test from "node:test";
import scenarios from "../../../scripts/historical-simulator/scenarios.json" with { type: "json" };
import { auditJourney, auditRoute } from "../historical-availability.js";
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
