import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";

// Public Eco-Movement/MobiData BW record 325617, CC BY 4.0, equipment fields only.
export type ShellFixture = { id: string; original_id: string; name: string; address: string;
  owner: { name: string }; operator: { name: string }; coordinates: { latitude: number; longitude: number };
  charging_pool: { evses: { evse_id: string; original_uid: string; status: string;
    connectors: { standard: string; max_electric_power: number }[] }[] }[] };
function fixture(): ShellFixture {
  return JSON.parse(readFileSync(new URL("../fixtures/mobilithek/shell-dortmund.json", import.meta.url), "utf8")) as ShellFixture;
}
const time = "2026-12-09T14:00:00Z";
const read = (...locations: ShellFixture[]) => {
  const catalogue = new GermanSiteCatalogue("ionity_ecomovement", time);
  locations.forEach(location => catalogue.add(location, time));
  return catalogue.result().find(site => site.locationId === "325617");
};
void test("Shell cabinet evidence binds both published outlet namespaces, OBN and the entire equipment inventory", () => {
  const source = fixture(), verified = read(source);
  assert.equal(verified?.operatorName,"Shell Deutschland GmbH");
  assert.equal(verified.points.length,8);
  assert.ok(verified.points.every(p => "shellCabinet" in p && p.shellCabinet?.registerKey.startsWith("49-02-3140-")));
  source.charging_pool[0]!.evses.reverse();
  assert.deepEqual(read(source),verified);
  const changes: ((site: ShellFixture) => void)[] = [
    site => { site.name = "Shell Recharge OBN 9999 - Another site"; },
    site => { site.owner.name = "Another network"; },
    site => { site.original_id = "Shell Recharge-unverified"; },
    site => { site.charging_pool[0]!.evses[0]!.original_uid = "f".repeat(32)+"-1"; },
    site => { site.charging_pool[0]!.evses[0]!.original_uid = site.charging_pool[0]!.evses[0]!.original_uid.replace(/-1$/u,"-2"); },
    site => { site.charging_pool[0]!.evses.pop(); },
    site => { site.charging_pool[0]!.evses[0]!.connectors[0]!.max_electric_power = 400000; },
  ];
  for (const change of changes) {
    const altered = fixture(); change(altered);
    const site = read(altered);
    assert.ok(site && !site.points.some(p => "shellCabinet" in p), "ordinary inventory survives withdrawal of the cabinet proof");
    assert.notEqual(site.contentHash,verified.contentHash);
  }
  const neighbour = fixture();
  neighbour.id = "999999"; neighbour.original_id="Other-1"; neighbour.name="Other";neighbour.address="Straße 99";
  const other = neighbour.charging_pool[0]!.evses[0]!;
  neighbour.charging_pool = [{evses:[{...other,evse_id:"DE*TNM*EGL49*02*3140*04*3",connectors:[]}]}];
  assert.ok(read(fixture(),neighbour)?.points.every(p=>!("shellCabinet" in p)), "a cabinet owner at a rejected second site still counts");
  other.evse_id="DE*XYZ*E42";other.connectors=[];neighbour.charging_pool=[{evses:[other]}];
  assert.ok(read(neighbour,fixture())?.points.every(p=>!("shellCabinet" in p)), "a manufacturer identity claimed at a second site still counts");
});
