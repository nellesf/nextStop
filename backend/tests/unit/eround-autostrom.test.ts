import assert from "node:assert/strict";
import test from "node:test";
import { eroundDirectoryTarget } from "../../src/providers/viafrei/eround-directory.js";
import { autostromBackend, autostromOperator } from "../../src/providers/viafrei/eround-seeds.js";
import { singleCandidate, type ViaFreiSite } from "../../src/providers/viafrei/observation.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";
import response from "../fixtures/viafrei/eround-autostrom-viafrei.json" with { type: "json" };

const row = response.sites.find(s => s.siteId === "61124e6d2221a60bc674853393305554")!;
const points = [[48.409596,10.641012],[48.409611,10.641103],[48.409624,10.641193]].flatMap(
  ([latitude, longitude], index) => ["01","02"].map(suffix => ({
    installationId: String(1165296 + index), latitude: latitude!, longitude: longitude!, powerKW: 400,
    evseKey: "DE*AUP*E1270" + (index+1) + "*" + suffix, connectors: [{sourceValue: registerCCS,maximumPowerKW: 400}],
  })));
const site: ViaFreiSite = {
  operator: "eround", registerOperator: autostromOperator, total: 6, registerPoints: points,
  latitude: 48.409611, longitude: 10.641103, address: "Herpfenried 0", postalCode: "86497", city: "Horgau",
};
const lookup = (input: ViaFreiSite) => eroundDirectoryTarget(input, new AbortController().signal);

void test("the autostrom partner is eligible only with a complete verified inventory and a current catalogue", async () => {
  assert.equal(await lookup(site), null);
  assert.equal(await lookup({...site, eroundProof: () => Promise.resolve({})}), null);
  let checks = 0;
  const verified = {...site, eroundProof: () => { checks++; return Promise.resolve({catalogueHash: "a".repeat(64)}); }};
  const target = await lookup(verified);
  assert.equal(target?.siteId, row.siteId);
  assert.equal(target?.publisherOperator, autostromBackend);
  assert.equal(target?.numberless, true);
  const first = points[0]!;
  for (const invalid of [
    {registerOperator: "Another operator"}, {registerOperator: autostromBackend}, {postalCode: "86495"},
    {total: 4, registerPoints: points.slice(0,4)}, {latitude: site.latitude + 0.001},
    ...[{evseKey: null}, {evseKey: points[1]!.evseKey}, {evseKey: "DE*ZZZ*E12701*01"},
      {installationId: "1165297"}, {latitude: first.latitude + 0.001}, {powerKW: 300},
      {connectors: [{sourceValue: registerCCS, maximumPowerKW: 300}]}].map(mutation => ({
        registerPoints: [{...first,...mutation}, ...points.slice(1)],
      })),
  ]) assert.equal(await lookup({...verified, ...invalid}), null);
  assert.equal(checks,1);
});

void test("a verified numberless motorway address cannot match a different side, number, owner or grouped site", () => {
  const verified: ViaFreiSite = {...site, address: row.address.street,
    verifiedERound: {siteId: row.siteId, operator: autostromBackend, numberless: true}};
  const match = (fields: Record<string, unknown>) => singleCandidate([{...row,...fields}], verified, row.siteId);
  for (const operator of [null,autostromBackend,autostromOperator]) assert.equal(match({operator})?.siteId,row.siteId);
  for (const fields of [
    {operator:"Other GmbH"}, {siteId:"wrong",siteIds:["wrong"]}, {siteIds:[row.siteId,"other"]},
    {address:{...row.address,street:"A8 - Streitheimer Forst Nord"}}, {address:{...row.address,number:"1"}},
    {address:{...row.address,city:"Other"}}, {fromRegister:true},
  ]) assert.equal(match(fields),null);
  assert.equal(singleCandidate([row],{...site,address:row.address.street},row.siteId),null);
});
