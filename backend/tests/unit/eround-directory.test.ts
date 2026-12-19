import assert from "node:assert/strict";
import test from "node:test";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import { eroundDirectoryTarget } from "../../src/providers/viafrei/eround-directory.js";
import type { ViaFreiSite } from "../../src/providers/viafrei/observation.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";

// Physical records from the BNetzA publication dated 2026-11-12 (two CCS EVSEs per listed installation).
function installation(installationId: string, latitude: number, longitude: number, powerKW: number, prefix?: string) {
  return ["01", "02"].map(suffix => ({ installationId, latitude, longitude, powerKW, evseKey: prefix ? prefix + suffix : null,
    connectors: [{sourceValue: registerCCS, maximumPowerKW: powerKW}] }));
}
const ingolstadt: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Ingolstadt", postalCode: "85051",
  address: "Am Hochfeldweg 4", latitude: 48.704131, longitude: 11.421758, total: 8, registerPoints: [
    ...installation("1129447",48.704131,11.421758,400,"DEPWAEALP22541X01605"),
    ...installation("1129448",48.704128,11.421689,400,"DEPWAEALP22541X01606"),
    ...installation("1129449",48.704125,11.421611,400,"DEPWAEALP22541X01607"),
    ...installation("1129450",48.704128,11.421831,50,"DEPWAEALP22537X01608"),
  ] };
const goettingen: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Göttingen", postalCode: "37075",
  address: "Lutteranger 7", latitude: 51.555644, longitude: 9.928108, total: 4, registerPoints: [
    ...installation("1050901",51.555644,9.928108,300), ...installation("1050902",51.555661,9.928193,300),
  ] };
const baesweiler: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Baesweiler", postalCode: "52499",
  address: "Zum Carl-Alexander-Park 0", latitude: 50.912367, longitude: 6.167667, total: 8, registerPoints: [
    ...installation("1127493",50.912367,6.167667,400,"DEPDNEALP22541X01456"),
    ...installation("1127494",50.912336,6.167565,400,"DEPDNEALP22541X01694"),
    ...installation("1127495",50.912325,6.167639,400,"DEPDNEALP22541X01695"),
    ...installation("1127496",50.912355,6.167747,400,"DEPDNEALP22541X01696"),
  ] };
const lookup = (site: ViaFreiSite) => eroundDirectoryTarget(site, new AbortController().signal);

void test("the complete licensed eRound directory binds three real register inventories to their anonymous site identifier", async () => {
  for (const [site, id, power] of [[ingolstadt,"135a9e9ab5f52644b95535832cab16ee",400],
    [goettingen,"d501937ec23733f4f08fb34766984a97",300],[baesweiler,"ecc95c730f1713ece882081c860e7fa1",400]] as const) {
    const target = await lookup(site);
    assert.equal(target?.siteId,id);
    assert.equal(target?.matchesEquipment({ maxPowerKw: power, connectors: [{type: "CCS2", powerKw: power, count: site.total}] }),true);
    assert.equal(target?.matchesEquipment({ maxPowerKw: power, connectors: [{type: "CCS2", powerKw: power, count: site.total - 1}] }),false);
    assert.equal(target?.matchesEquipment({ maxPowerKw: power, connectors: [{type: "MCS", powerKw: power, count: site.total}] }),false);
  }
  assert.equal((await lookup(baesweiler))?.address,"Parkplatz Zum Carl-Alexander-Park 13");
});

void test("contradictory register equipment, duplicate EVSE identities, owner, installation and location never identify an eRound site", async () => {
  const points = ingolstadt.registerPoints!, first = points[0]!;
  for (const invalid of [
    { ...ingolstadt,registerOperator: "Pfalzwerke Netz AG" }, { ...ingolstadt, operator: "edri" as const },
    { ...ingolstadt, city: "Neuburg" }, { ...ingolstadt, address: "Am Hochfeldweg 2" }, { ...ingolstadt,postalCode: "85053" },
    { ...ingolstadt,latitude: 48.8 }, { ...ingolstadt,registerPoints: points.slice(0,6),total:6 },
    { ...ingolstadt, registerPoints: points.map(p => ({ ...p, powerKW: 400,connectors: [{sourceValue:registerCCS,maximumPowerKW:400}] })) },
    { ...ingolstadt,registerPoints: [...points.slice(1),{...first,evseKey:points[1]!.evseKey!}] },
    { ...ingolstadt,registerPoints: [...points.slice(1),{...first,installationId:"1050901"}] },
    { ...ingolstadt,registerPoints: [...points.slice(1),{...first,latitude:48.8}] },
    { ...ingolstadt,registerPoints: [...points.slice(1),{...first,connectors:[...first.connectors,...first.connectors]}] },
    { ...baesweiler,address: "Andere Straße 0" }, { ...baesweiler,address: "Zum Carl-Alexander-Park 12" },
    { ...baesweiler,registerPoints: baesweiler.registerPoints!.map(p=>({...p,evseKey:null})) },
  ]) assert.equal(await lookup(invalid),null);
  assert.throws(() => eroundDirectoryTarget(ingolstadt, AbortSignal.abort()), /abort/iu);
});

void test("a neighbouring postcode needs all eRound outlet IDs, pins within ten metres and a current competitor check", async () => {
  const points = ingolstadt.registerPoints!;
  const site: ViaFreiSite = { ...ingolstadt, postalCode: "85053", eroundProof: claim => {
    assert.equal(claim.differentAddress, true);
    return Promise.resolve({catalogueHash: "9".repeat(64)});
  }};
  const first = points[0]!;
  const multi = {...first,latitude:first.latitude+.000089,
    connectors:[...first.connectors,{sourceValue:"DC CHAdeMO",maximumPowerKW:50}]};
  const reading = await lookup({...site,registerPoints:[multi,...points.slice(1)]});
  assert.equal(reading?.postalCode,ingolstadt.postalCode);
  assert.equal(reading?.catalogueHash,"9".repeat(64));
  assert.equal(reading?.accessoryPowerKW,50);
  for (const invalid of [
    {...site,postalCode:"8505"}, {...site,eroundProof:()=>Promise.resolve(null)},
    {...site,eroundProof:()=>Promise.resolve({})}, {...site,latitude:site.latitude+.000091},
    {...site,registerPoints:[{...multi,latitude:first.latitude+.000091},...points.slice(1)]},
    {...site,registerPoints:[{...first,evseKey:null},...points.slice(1)]},
    {...site,registerPoints:[{...first,evseKey:points[1]!.evseKey!},...points.slice(1)]},
    {...site,registerPoints:[{...multi,connectors:[...first.connectors,{sourceValue:"DC CHAdeMO",maximumPowerKW:400}]},...points.slice(1)]},
  ]) assert.equal(await lookup(invalid),null);
});

void test("a municipality qualifier needs matching civic address, every exact EVSE ID and the same installation pins", async () => {
  const site: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Rüsselsheim am Main", postalCode: "65428",
    address: "Am Steinmarkt 5", latitude: 49.968602, longitude: 8.390217, total: 4, registerPoints: [
      ...installation("1120889",49.968602,8.390217,300,"DEPWAEALP22270X01413"),
      ...installation("1120892",49.968629,8.390245,300,"DEPWAEALP22270X01414"),
    ] };
  assert.equal((await lookup(site))?.siteId,"46c59b9ada06a9c559887ca8e9a3115d");
  assert.equal(await lookup({ ...site, registerPoints: site.registerPoints!.map(p=>({...p,evseKey:null})) }),null);
  assert.equal(await lookup({ ...site, registerPoints: site.registerPoints!.map(p=>({...p,latitude:p.latitude+0.00006})) }),null);
  assert.equal(await lookup({ ...site, city: "Raunheim" }),null);
  assert.equal(await lookup({ ...site, address: "Am Steinmarkt 6" }),null);
});

void test("an undotted final Str needs the full house number, individually identified EVSEs and coincident pins", async () => {
  const fixtures = [
    ["Marktredwitz","95615","Fritz-Thomas-Str. 1","1011567",50.00578,12.08632,"DECC2ECC22200014DLT","0e796cf19439de031db822e2f41577e8"],
    ["Rüsselsheim am Main","65428","Silberstr. 23","1011577",49.97588,8.43626,"DECC2ECC22200023DLT","0d0c6fd5c5b1e4724e71d97830db1ff4"],
  ] as const;
  for (const [city,postalCode,address,id,latitude,longitude,prefix,sourceId] of fixtures) {
    const points = installation(id,latitude,longitude,200,prefix);
    const site: ViaFreiSite = {operator:"eround",registerOperator:"Comfortcharge GmbH",city,postalCode,address,
      latitude,longitude,total:points.length,registerPoints:points};
    assert.equal((await lookup(site))?.siteId,sourceId);
    for (const invalid of [
      {...site,address:address+"a"}, {...site,address:address.replace(/str\./iu,"Str.-West")},
      {...site,registerPoints:[points[0]!,{...points[1]!,evseKey:null}]},
      {...site,registerPoints:points.map(p=>({...p,latitude:p.latitude+0.00002}))},
    ]) assert.equal(await lookup(invalid),null);
  }
  // The actual eRound address for the same Rottweil installation is Steig 27.
  const rottweil: ViaFreiSite = {operator:"eround", registerOperator:"Comfortcharge GmbH", city:"Rottweil", postalCode:"78628",
    address:"Breslauer Str. 3", latitude:48.15678, longitude:8.63446, total:2,
    registerPoints:installation("1011473",48.15678,8.63446,200,"DECC2ECC22400044CMP")};
  assert.equal(await lookup(rottweil),null);
});

void test("a real register site absent from the complete eRound publication initiates no live request", async () => {
  const marl: ViaFreiSite = { operator: "eround", registerOperator: "Pfalzwerke AG", city: "Marl", postalCode: "45770",
    address: "Karl-Breuing-Str. 15", latitude: 51.63913, longitude: 7.102568, total: 4, registerPoints: [
      ...installation("1126723",51.63913,7.102568,300,"DEPWAEALP22270X01403"),
      ...installation("1126725",51.639098,7.102628,300,"DEPWAEALP22270X01404"),
    ] };
  let requests = 0;
  const client = new ViaFreiClient(() => { requests++; return Promise.reject(new Error("unexpected lookup")); });
  assert.equal(await client.read(marl),null);
  assert.equal(requests,0);
});
