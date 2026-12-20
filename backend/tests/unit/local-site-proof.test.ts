import assert from "node:assert/strict";
import test from "node:test";
import type { GermanGeographicClaim, GermanSiteInventory } from "../../src/domain/live-provider.js";
import { maximumLocalSiteOutlets, provenPowerFloor, provesLocalSite, uniqueLocalSite, type RegisterOutlet } from "../../src/domain/local-site-proof.js";

type Claim = GermanGeographicClaim & { readonly providerId: string };

const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const chademo = "DC CHAdeMO";
const cable = (sourceValue: string, maximumPowerKW: number) => ({ sourceValue, maximumPowerKW });
const pin = { latitude: 48.38284, longitude: 10.93847 };
const timestamp = "2026-12-19T07:33:00.000Z";
const augsburg: GermanSiteInventory = {
  providerId: "enbw", locationId: "309434", nativeSiteId: "800004939", operatorName: "ENBW",
  latitude: 48.382057, longitude: 10.938308, address: "Südtiroler Straße 1", city: "Augsburg", postalCode: "86165",
  geographicUnique: false, observedAt: timestamp, fetchedAt: timestamp,
  sourceUrl: "https://example.test/locations/309434", contentHash: "a".repeat(64),
  points: [
    { evseKey: "DEEBWE9054841", powerKW: 300, connector: ccs },
    { evseKey: "DEEBWE9054842", powerKW: 300, connector: ccs },
    { evseKey: "DEEBWE9054851", powerKW: 150, connector: ccs },
    { evseKey: "DEEBWE9054852", powerKW: 150, connector: ccs },
  ],
};

function outlet(id: string, power: number, patch: Partial<RegisterOutlet> = {}): RegisterOutlet {
  return {
    id, power, ...pin, location: "station-" + power, operator: "EnBW mobility+ AG und Co.KG", name: "EnBW",
    postal: "86165", city: "Augsburg", street: "Südtiroler Straße", number: "1",
    connectors: [cable(ccs, power)], key: null, native: null, decision: "unresolved", ...patch,
  };
}
const anchor = outlet("second", 300);
const identified = outlet("first", 300, { key: "DEEBWE9054841", native: "DE*EBW*E905484*1", decision: "exact" });
const rows = [anchor, outlet("third", 150), identified, outlet("fourth", 150)];
const candidate = (sites: GermanSiteInventory[], claims: Claim[] = []) =>
  uniqueLocalSite(anchor, rows, sites, claims);

void test("only a lower-rated accessory on the same outlet can be disregarded above its own rating", () => {
  const withPlug = (kw: number) => ({...augsburg, points: augsburg.points.map((p,i) => i !== 0 ? p :
    {evseKey:p.evseKey,powerKW:300,connectors:[cable(ccs,300),cable(chademo,kw)]})});
  assert.equal(provenPowerFloor(rows,withPlug(50)),50);
  assert.equal(provenPowerFloor(rows,withPlug(200)),200);
  for (const kw of [0,300,350]) assert.equal(provenPowerFloor(rows,withPlug(kw)),undefined);
  const extra = rows.map(r => r === identified ? {...r,connectors:[cable(chademo,75),cable(ccs,300)]} : r);
  assert.equal(provenPowerFloor(extra,augsburg),75);
  assert.equal(provenPowerFloor(extra,{...augsburg,points:[
    ...augsburg.points,{evseKey:"DEEBWE9901011",connector:chademo,powerKW:50}]}),undefined);
});

void test("a postcode boundary needs one register address, all pins within ten metres and an isolated operator", () => {
  const across = {...augsburg,...pin,postalCode:"86166",address:"Different 4",city:"Nearby"};
  assert.equal(candidate([across]),across);
  assert.equal(candidate([{...across,repairedPostcode:true}]),undefined);
  assert.equal(candidate([{...across,postalCode:""}]),undefined);
  assert.equal(candidate([{...augsburg,postalCode:across.postalCode}]),undefined);
  assert.equal(candidate([across, {...across,locationId:"other",latitude:pin.latitude+0.001}]),undefined);
  for (const change of [{latitude:pin.latitude+0.0001},{number:"2"},{postal:across.postalCode}]) {
    assert.equal(provenPowerFloor([...rows.slice(0,3),outlet("fourth",150,change)],across),undefined);
  }
});

void test("Augsburg matches the complete 300/150 kW inventory, reserving exact IDs before anonymous outlets", () => {
  assert.equal(candidate([augsburg]), augsburg);
  assert.equal(provesLocalSite(rows.toReversed(), { ...augsburg, points: augsburg.points.toReversed() }), true);
  assert.equal(provesLocalSite(rows.map(row => outlet(row.id, row.power)), augsburg), true);
  assert.equal(provesLocalSite(rows, { ...augsburg, address: "1   SÜDTIROLER STR.", city: " augsburg " }), true);
  assert.equal(augsburg.geographicUnique, false);
  assert.equal(provesLocalSite(rows.filter(row => row.power >= 300), augsburg), false);
  assert.equal(provesLocalSite(rows, { ...augsburg, points: augsburg.points.slice(0, 3) }), false);
  assert.equal(provesLocalSite([], { ...augsburg, points: [] }), false);
});

void test("ordinary German inventories accept a standalone final Str in either source", () => {
  for (const [street,address] of [
    ["Südtiroler Str", "Südtiroler Straße 1"],
    ["Südtiroler Str.", "Südtiroler Str 1"],
    ["Südtiroler Straße", "1 Südtiroler Str"],
  ] as const) {
    assert.ok(provesLocalSite(rows.map(row => ({...row,street})),{...augsburg,address}));
  }
  for (const address of ["Südtirolerstr 1", "Südtiroler Str 1a", "Südtiroler Str 1-3",
    "Südtiroler Str Nord 1", "Südtiroler Str 2", "Südtiroler Str 1 / 2"]) {
    assert.equal(provesLocalSite(rows,{...augsburg,address}),false,address);
  }
});

void test("the complete register must agree on address, operator, distance and lower-power equipment", () => {
  for (const change of [
    { postal: "86166" }, { city: "Gersthofen" }, { street: "Andere Straße" }, { number: "2" }, { number: "0" },
    { street: "" }, { number: "" }, { city: "" }, { operator: "Unknown" }, { operator: "EnBW Partner GmbH" },
    { latitude: pin.latitude + 0.002 }, { power: 300 }, { connectors: [cable(chademo, 150)] },
    { connectors: [cable(ccs, 100)] },
  ]) {
    assert.equal(provesLocalSite([...rows.slice(0, 3), outlet("fourth", 150, change)], augsburg), false,
      JSON.stringify(change));
  }
  assert.equal(provesLocalSite(rows, { ...augsburg, latitude: pin.latitude + 0.00179 }), true);
  assert.equal(provesLocalSite(rows, { ...augsburg, latitude: pin.latitude + 0.00181 }), false);
});

void test("short operator labels require their dedicated publication and the issuer of every outlet", () => {
  assert.equal(provesLocalSite(rows, { ...augsburg, providerId: "chargecloud" }), false);
  assert.equal(provesLocalSite(rows, { ...augsburg, points: [
    ...augsburg.points.slice(0, 3), { evseKey: "DEEWEE1234", powerKW: 150, connector: ccs },
  ] }), false);
  const ewe = { ...augsburg, providerId: "ewe_go" as const, operatorName: "DE*EWE",
    points: [{ evseKey: "DEEWEE1234", powerKW: 300, connector: ccs }] };
  assert.equal(provesLocalSite([{ ...anchor, operator: "EWE Go GmbH" }], ewe), true);
  assert.equal(provesLocalSite([{ ...anchor, operator: "EWE Go GmbH" }], { ...ewe, providerId: "enbw" }), false);
  assert.equal(provesLocalSite([{ ...anchor, operator: "unbekannt" }], { ...ewe, operatorName: "Unbekannt" }), false);
});

void test("duplicate, missing or contradictory identity evidence cannot turn into anonymous capacity", () => {
  for (const change of [
    { decision: "unresolved" }, { key: null }, { native: null }, { native: "DE-EBW-E905484-1" },
    { native: "DE*EBW*E905484*2" }, { native: "DE*EBW*E000001", key: "DEEBWE000001" },
    { native: "DE*EBW*E905485*1", key: "DEEBWE9054851" },
  ]) {
    assert.equal(provesLocalSite(rows.map(row => row === identified ? { ...identified, ...change } : row), augsburg),
      false, JSON.stringify(change));
  }
  assert.equal(provesLocalSite([{ ...identified, id: "duplicate" }, ...rows.slice(1)], augsburg), false);
  assert.equal(provesLocalSite([anchor, anchor, rows[1]!, rows[3]!], augsburg), false);
  assert.equal(provesLocalSite(rows, { ...augsburg, points: [augsburg.points[1]!, ...augsburg.points.slice(1)] }), false);
});

void test("a secondary cable may differ in power when the same maximum is supported on a shared connector", () => {
  const register = [{ ...anchor, operator: "Fastned Deutschland GmbH & Co. KG",
    connectors: [cable(ccs, 300), cable(chademo, 300)] }];
  const site: GermanSiteInventory = { ...augsburg, providerId: "ionity_ecomovement", operatorName: "Fastned Deutschland",
    points: [{ evseKey: "DEFASE123", powerKW: 300, connectors: [cable(chademo, 50), cable(ccs, 300)] }] };
  assert.equal(provesLocalSite(register, site), true);
  assert.equal(provesLocalSite([{ ...register[0]!, connectors: [cable(ccs, 300)] }], site), false);
  assert.equal(provesLocalSite([{ ...register[0]!, connectors: [cable(ccs, 50), cable(chademo, 300)] }], site), false);
});

void test("anonymous mixed outlets require a complete matching independent of source and register order", () => {
  const flexible = { ...anchor, connectors: [cable(ccs, 300), cable(chademo, 300)] };
  const restricted = { ...flexible, id: "restricted", connectors: [cable(ccs, 300), cable(chademo, 50)] };
  const points = [
    { evseKey: "DEEBWE9054841", powerKW: 300, connectors: [cable(ccs, 300), cable(chademo, 50)] },
    { evseKey: "DEEBWE9054842", powerKW: 300, connectors: [cable(ccs, 50), cable(chademo, 300)] },
  ];
  for (const inventory of [points, points.toReversed()]) {
    const site = { ...augsburg, points: inventory };
    assert.equal(provesLocalSite([flexible, restricted], site), true);
    assert.equal(provesLocalSite([restricted, flexible], site), true);
    assert.equal(provesLocalSite([{ ...restricted, id: "another" }, restricted], site), false);
    // An identified point cannot be reassigned to free a compatible outlet.
    assert.equal(provesLocalSite([{ ...identified, connectors: flexible.connectors }, restricted], site), false);
  }
});

void test("large groups of interchangeable outlets stay within the local proof bound", () => {
  const register = Array.from({ length: maximumLocalSiteOutlets + 1 }, (_, idx) => outlet(String(idx), 300));
  const points = register.map(({ id }) => ({ evseKey: "DEEBWE" + id, powerKW: 300, connector: ccs }));
  assert.equal(provesLocalSite(register, { ...augsburg, points }), false);
  assert.equal(provesLocalSite(register.slice(1), { ...augsburg, points: points.slice(1) }), true);
});

void test("local matching does not replace dedicated shared-cable or cabinet proofs", () => {
  const outlet = { evseKey: "DEEBWE9054841", powerKW: 300, connector: ccs };
  for (const point of [
    { ...outlet, circleKCabinet: { id: "42", connector: ccs } },
    { ...outlet, plenitudeCable: true as const },
    { ...outlet, shellCabinet: { registerKey: "123", hardwareId: "456" } },
  ]) assert.equal(provesLocalSite([identified], { ...augsburg, points: [point] }), false);
});

void test("competitors near either pin and duplicate keys anywhere in the response disqualify a match", () => {
  const neighbour: GermanSiteInventory = { ...augsburg, locationId: "1111", nativeSiteId: "123",
    address: "Other road 1", points: [{ evseKey: "DEEBWE9999999", powerKW: 50, connector: ccs }] };
  assert.equal(candidate([]), undefined);
  assert.equal(candidate([augsburg, { ...augsburg, locationId: "1111" }]), undefined);
  for (const latitude of [pin.latitude + 0.0016, augsburg.latitude - 0.0016]) {
    assert.equal(candidate([augsburg, { ...neighbour, latitude }]), undefined);
  }
  const distant = { ...neighbour, latitude: pin.latitude + 0.0025 };
  assert.equal(candidate([distant, augsburg]), augsburg);
  const unrelated = { ...neighbour, operatorName: "Other GmbH", providerId: "chargecloud" as const };
  assert.equal(candidate([unrelated, augsburg]), augsburg);
  assert.equal(candidate([augsburg, { ...unrelated, latitude: distant.latitude, points: [augsburg.points[0]!] }]), undefined);
});

void test("incomplete competing claims veto by name or missing identity, preserving the selected site's own aliases", () => {
  const claim: Claim = { ...pin, providerId: "enbw", locationId: "2222", operatorNames: ["ENBW"] };
  for (const change of [
    {}, { operatorNames: [] }, { operatorNames: ["Other", "EnBW Mobility"] }, { operatorNames: ["unknown"] },
    { latitude: null, longitude: null }, { latitude: augsburg.latitude - 0.0016 },
    { providerId: "chargecloud", locationId: augsburg.locationId },
  ]) assert.equal(candidate([augsburg], [{ ...claim, ...change }]), undefined);
  assert.equal(candidate([augsburg], [{ ...claim, locationId: augsburg.locationId }]), augsburg);
  assert.equal(candidate([augsburg], [{ ...claim, operatorNames: ["Other"] }]), augsburg);
  assert.equal(candidate([augsburg], [{ ...claim, latitude: pin.latitude + 0.0025 }]), augsburg);
});

void test("an EVSE claimed in partial evidence still blocks an unrelated name outside the inner radius", () => {
  const claim: Claim = { ...pin, latitude: pin.latitude + 0.0025, providerId: "chargecloud",
    locationId: "2222", operatorNames: ["Other"] };
  const key = augsburg.points[0]!.evseKey;
  const exactIdentity = { exactEVSEKeys: [key], exactObservedAt: timestamp, exactSourceHash: "a".repeat(64) };
  const issuerEvidence = { code: "EBW", legalName: "Other", evseKeys: [key], sourceHash: "b".repeat(64),
    directoryHash: "c".repeat(64) };
  assert.equal(candidate([augsburg], [{ ...claim, exactIdentity }]), undefined);
  assert.equal(candidate([augsburg], [{ ...claim, issuerEvidence }]), undefined);
  assert.equal(candidate([augsburg], [{ ...claim, exactIdentity: { ...exactIdentity, exactEVSEKeys: ["DEOTHER1"] } }]), augsburg);
});

void test("local discovery proves a contiguous upper group without disclosing the filter or dropping identity conflicts", () => {
  const lower = {...augsburg, points: augsburg.points.map(p => p.powerKW===150 ? {...p,powerKW:175} : p)};
  assert.equal(provenPowerFloor(rows, augsburg), 0);
  assert.equal(provenPowerFloor(rows, lower), 175);
  assert.equal(provenPowerFloor(rows, {...lower, points:lower.points.slice(1)}), undefined);
  assert.equal(provenPowerFloor(rows, {...lower, points:[...lower.points, lower.points[2]!]}), undefined);
  assert.equal(provenPowerFloor(rows, {...lower, points:lower.points.map(({evseKey,powerKW}) => ({evseKey,powerKW,connector:chademo}))}), undefined);
  assert.equal(provenPowerFloor(rows.map(r => r.power===150 ? {...r, city:"Other"} : r), lower), undefined);
  assert.equal(provenPowerFloor(rows.map(r => r.power===150 ? {...r, decision:"exact",
    native:"DE*EBW*E905485*1", key:"DEEBWE9054851"} : r), lower), undefined);
  assert.equal(candidate([lower]), lower);
  assert.equal(candidate([lower, {...lower, locationId:"other"}]), undefined);
});

void test("a smaller isolated publication reserves every identified outlet and fits distinct slots by rating", () => {
  const part = { ...augsburg, points: [augsburg.points[0]!, augsburg.points[2]!] };
  assert.equal(candidate([part]), part);
  assert.equal(provesLocalSite(rows,part), false, "still not a complete physical inventory");
  assert.equal(provenPowerFloor(rows,part), 0);
  assert.equal(provenPowerFloor(rows.toReversed(), {...part,points:part.points.toReversed()}), 0);
  const extra = { ...augsburg.points[1]!, evseKey: "DEEBWE9054843" };
  for (const bad of [
    { ...part, points: part.points.slice(1) },
    { ...part, points: [augsburg.points[0]!, augsburg.points[1]!, extra] },
    { ...part, points: [part.points[0]!, part.points[0]!] },
    { ...part, points: [part.points[0]!, { evseKey: part.points[1]!.evseKey, powerKW: 150, connector: chademo }] },
    { ...part, points: [part.points[0]!, { ...part.points[1]!, powerKW: 200 }] },
    { ...part, operatorName: "Other" }, { ...part, address: "Südtiroler Straße 2" },
    { ...part, postalCode: "86166", ...pin }, { ...part, points: [] },
  ]) assert.equal(candidate([bad]), undefined);
  assert.equal(candidate([part], [{ ...pin, locationId:"555", providerId:"enbw", operatorNames:["ENBW"] }]), undefined);
});

void test("a partial mixed cabinet needs an intact alternate, compatible register and unclaimed cable IDs", () => {
  const connector = ccs;
  const reg = [0,1,2].map(i => outlet("port"+i,300,{operator:"Circle K Deutschland GmbH",location:i<2?"1":"2",
    connectors:i===0?[cable(ccs,300),cable(chademo,300)]:[cable(ccs,300)]}));
  const alternate = { evseKey:"DECKEE1213", powerKW:100 };
  const circleKCabinet = { id:"123", connector, alternate };
  const site: GermanSiteInventory = {...augsburg,operatorName:"Circle K",providerId:"ionity_ecomovement",nativeSiteId:"Spirii-1",
    points:[1,2].map(n=>({evseKey:"DECKEE121"+n,powerKW:300,circleKCabinet}))};
  const match = (value: GermanSiteInventory, claims: Claim[]=[]) => uniqueLocalSite(reg[0]!,reg,[value],claims);
  assert.equal(match(site),site);
  assert.equal(match({...site,points:site.points.slice(0,1)}),undefined);
  assert.equal(match({...site,nativeSiteId:"Other-123"}),undefined);
  assert.equal(match({...site,points:site.points.map(p=>({...p,evseKey:alternate.evseKey}))}),undefined);
  const claim = { ...pin, providerId:"chargecloud",locationId:"555",operatorNames:["Other"],
    exactIdentity:{exactEVSEKeys:[alternate.evseKey],exactObservedAt:timestamp,exactSourceHash:"b".repeat(64)} };
  assert.equal(match(site,[claim]),undefined);
  assert.equal(provenPowerFloor(reg.map(r=>({...r, connectors:[cable(ccs,300)]})),site),undefined);
});
