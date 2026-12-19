import assert from "node:assert/strict";
import test from "node:test";
import type { GermanLiveProviderId } from "../../src/domain/live-provider.js";
import { downloadGermanLiveFeed } from "../../src/providers/mobilithek/live-provider.js";
import { GermanSiteCatalogue, germanStaticCatalogueReader } from "../../src/providers/mobilithek/site-inventories.js";
import { providers, relayBase } from "../../src/providers/mobilithek/sources.js";

const staticTime = "2026-12-08T01:00:00.000Z";
const fetchedAt = "2026-12-08T08:00:00.000Z";
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";

function location(provider: GermanLiveProviderId, cpo = "EBW") {
  const plug = (power: number) => ({ standard: "IEC_62196_T2_COMBO", format: "CABLE", power_type: "DC", max_electric_power: power * 1000 });
  const point = (name: string, power: number, status: string) => ({
    uid: name, evse_id: ["DE", cpo, name].join("*"), status, presence: "PRESENT",
    status_last_updated: staticTime, last_updated: staticTime, connectors: [plug(power)],
  });
  return { id: "309618", original_id: "800006972", source: providers[provider].relay, publish: true, country: "DEU",
    operator: { name: provider === "ionity_ecomovement" ? "IONITY" : cpo },
    address: "Eriagstraße 13", postal_code: "85053", city: "Ingolstadt", coordinates: { latitude: 48.74866, longitude: 11.47034 },
    charging_pool: [{ evses: [point("E906627*1", 150, "AVAILABLE"), point("E906627*2", 150, "CHARGING")] },
      { evses: [point("E906628*1", 300, "AVAILABLE"), point("E906628*2", 300, "CHARGING")] }] };
}

void test("monthly catalogue reads only German locations and ignores changing embedded occupancy", async () => {
  for (const [provider, cpo] of [["chargecloud", "XYZ"], ["tesla_de", "TSL"], ["ewe_go", "EWE"],
    ["enbw", "EBW"], ["ionity_ecomovement", "IOY"]] as const) {
    const operator = providers[provider], site = location(provider, cpo);
    const requests: string[] = [];
    const reader = germanStaticCatalogueReader(() => new Date(fetchedAt), target => {
      const request = new URL(target instanceof Request ? target.url : target);
      requests.push(request.pathname);
      if (request.href === relayBase + "/v1/sources") return Promise.resolve(Response.json({items: [{
        uid: operator.relay, attribution_license: operator.license, attribution_contributor: operator.contributor,
        static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
        realtime_status: "FAILED", realtime_error_count: 99,
      }]}));
      assert.equal(request.origin + request.pathname, relayBase + "/ocpi/3.0/locations");
      assert.equal(request.searchParams.get("source_uid"), operator.relay);
      assert.equal(request.searchParams.get("country"), "DEU");
      assert.equal(request.searchParams.has("last_updated_since"), false);
      if (provider === "ionity_ecomovement") assert.equal(request.searchParams.get("limit"), "1000");
      return Promise.resolve(Response.json({ items: [site], total_count: 1, next_offset: null }));
    });
    const before = await reader(provider, () => {});
    assert.equal(before?.siteInventories[0]?.points.length, 4);
    assert.equal(requests.length, 3);
    site.charging_pool[0]!.evses[0]!.status = "CHARGING";
    assert.deepEqual(await reader(provider, () => {}), before);
    assert.doesNotMatch(JSON.stringify(before), /AVAILABLE|CHARGING|status_last_updated/u);
  }
});

void test("monthly catalogue rejects unhealthy, unlicensed, incomplete or changing static sources", async () => {
  for (const scenario of ["unhealthy", "license", "partial", "drift"]) {
    const source = providers.enbw;
    let checks = 0;
    const reader = germanStaticCatalogueReader(() => new Date(fetchedAt), url => {
      if (url === relayBase + "/v1/sources") {
        checks++;
        return Promise.resolve(Response.json({items: [{
          uid: source.relay, attribution_license: scenario === "license" ? "" : source.license, attribution_contributor: source.contributor,
          static_status: "ACTIVE", static_error_count: scenario === "unhealthy" ? 1 : 0,
          static_data_updated_at: scenario === "drift" && checks > 1 ? fetchedAt : staticTime,
        }]}));
      }
      return Promise.resolve(Response.json({ items: [location("enbw")], total_count: scenario === "partial" ? 2 : 1 }));
    });
    const outcomes: string[] = [];
    assert.equal(await reader("enbw", diagnostic => outcomes.push(diagnostic.outcome)), undefined);
    assert.deepEqual(outcomes, ["failure"]);
  }
});

void test("monthly import keeps only unique exact EVSE addresses for sites lacking a complete inventory", async () => {
  const complete = location("enbw");
  const rejected = { ...location("enbw"), id: "300001", original_id: "bad", address: "" };
  const duplicate = { ...location("enbw"), id: "300002", original_id: "bad2", address: "" };
  const a = rejected.charging_pool.flatMap(pool => pool.evses);
  const b = duplicate.charging_pool.flatMap(pool => pool.evses);
  a.forEach((point, index) => { point.evse_id = "DE*EBW*EA*" + index; point.uid = "A" + index; });
  b.forEach((point, index) => { point.evse_id = "DE*EBW*EB*" + index; point.uid = "B" + index; });
  b[0]!.evse_id = a[1]!.evse_id;
  b[0]!.presence = "REMOVED";
  a[2]!.presence = "PLANNED";
  b[1]!.evse_id = b[2]!.evse_id;
  b[3]!.uid = "";
  const source = providers.enbw;
  const items = [complete, rejected, duplicate];
  const read = germanStaticCatalogueReader(() => new Date(fetchedAt), url => Promise.resolve(Response.json(
    url === relayBase + "/v1/sources" ? { items: [{
      uid: source.relay, attribution_license: source.license, attribution_contributor: source.contributor,
      static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
    }] } : { items, total_count: items.length }
  )));
  const result = await read("enbw", () => {});
  assert.deepEqual(result?.siteInventories.map(site => site.locationId), [complete.id]);
  const proof = result?.geographicClaims.find(claim => claim.locationId === rejected.id)?.exactIdentity;
  assert.deepEqual(proof?.exactEVSEKeys, ["DEEBWEA0", "DEEBWEA3"]);
  assert.equal(proof?.exactObservedAt, staticTime);
  assert.match(proof.exactSourceHash, /^[a-f0-9]{64}$/u);
  assert.equal(result?.geographicClaims.find(claim => claim.locationId === duplicate.id)?.exactIdentity, undefined);
  items.reverse();
  a[0]!.status = "CHARGING";
  assert.deepEqual(await read("enbw", () => {}), result);
});

void test("mixed complete inventories from every licensed German operator source retain connector/power per EVSE", () => {
  for (const [provider, cpo] of [["chargecloud", "XYZ"], ["tesla_de", "TSL"], ["ewe_go", "EWE"],
    ["enbw", "EBW"], ["ionity_ecomovement", "IOY"]] as const) {
    const sample = location(provider, cpo);
    const catalogue = new GermanSiteCatalogue(provider, staticTime);
    catalogue.add(sample, fetchedAt);
    const [site] = catalogue.result();
    assert.equal(site?.providerId, provider);
    assert.equal(site?.geographicUnique, true);
    assert.equal(site?.sourceUrl, relayBase + "/ocpi/3.0/locations/309618");
    assert.equal(site?.observedAt, staticTime);
    assert.equal(site?.fetchedAt, fetchedAt);
    assert.deepEqual(site?.points.map(p => [p.evseKey, p.powerKW, p.connector]),
      [["E9066271", 150], ["E9066272", 150], ["E9066281", 300], ["E9066282", 300]].map(([key, kW]) => ["DE" + cpo + key, kW, ccs]));
    sample.charging_pool.reverse();
    sample.charging_pool[0]!.evses.reverse();
    const reordered = new GermanSiteCatalogue(provider, staticTime);
    reordered.add(sample, fetchedAt);
    assert.deepEqual(reordered.result(), catalogue.result());
  }
});

void test("incomplete or conflicting source evidence cannot certify a partial inventory", () => {
  const mutations: ((s: ReturnType<typeof location>) => void)[] = [
    s => { s.charging_pool[0]!.evses[0]!.connectors = []; },
    s => { s.charging_pool[0]!.evses[0]!.connectors.push(s.charging_pool[1]!.evses[0]!.connectors[0]!); },
    s => { s.charging_pool[0]!.evses[0]!.connectors[0]!.max_electric_power = 150_009; },
    s => { s.charging_pool[0]!.evses[0]!.connectors[0]!.standard = "unknown"; },
    s => { s.charging_pool[0]!.evses[0]!.presence = "REMOVED"; },
    s => { s.charging_pool[0]!.evses[0]!.evse_id = s.charging_pool[1]!.evses[0]!.evse_id; },
    s => { s.charging_pool[0]!.evses[0]!.evse_id = "DE*FOO*E9"; },
    s => { s.coordinates.longitude = NaN; },
    s => { s.postal_code = ""; },
    s => { s.charging_pool[0]!.evses = []; },
  ];
  for (const mutate of mutations) {
    const sample = location("enbw");
    mutate(sample);
    const catalogue = new GermanSiteCatalogue("enbw", staticTime);
    catalogue.add(sample, fetchedAt);
    assert.deepEqual(catalogue.result(), []);
  }
  for (const reverse of [false, true]) {
    const first = location("enbw"), second = location("enbw");
    second.id = "309619";
    second.original_id = "800006973";
    second.address = "Elsewhere 5";
    second.charging_pool[1]!.evses[0]!.connectors = [];
    const catalogue = new GermanSiteCatalogue("enbw", staticTime);
    for (const site of reverse ? [second, first] : [first, second]) catalogue.add(site, fetchedAt);
    assert.deepEqual(catalogue.result(), []);
  }
});

void test("a German Eco-Movement postcode missing one leading zero still requires address or exact identity evidence", () => {
  const base = location("ionity_ecomovement","VAT");
  const read = (sample: unknown, provider: "ionity_ecomovement" | "enbw" = "ionity_ecomovement") => {
    const catalogue = new GermanSiteCatalogue(provider,staticTime);
    catalogue.add(sample,fetchedAt);
    return catalogue.result();
  };
  const [corrected] = read({...base,postal_code:"1587"});
  assert.equal(corrected?.repairedPostcode,true);
  assert.equal(corrected?.postalCode,"01587");
  assert.equal(corrected?.geographicUnique,false);
  assert.equal(read({...base,postal_code:"01587"})[0]?.geographicUnique,true);
  for (const postal_code of [1587,"158","15870A","0158"," 1587","15 7","0000"]) {
    assert.deepEqual(read({...base,postal_code}),[]);
  }
  assert.deepEqual(read({...base,postal_code:"1587",country:"AUT"}),[]);
  assert.deepEqual(read({...location("enbw"),postal_code:"1587"},"enbw"),[]);
});

void test("mixed outlets preserve connector ratings and count and hash each physical EVSE once", () => {
  const sample = location("ionity_ecomovement", "FAS");
  const mixed = sample.charging_pool[1]!.evses[0]!;
  const secondary = { ...mixed.connectors[0]!, standard: "CHADEMO", max_electric_power: 50_000 };
  mixed.connectors.push(secondary);
  const read = () => {
    const catalogue = new GermanSiteCatalogue("ionity_ecomovement", staticTime);
    catalogue.add(sample,fetchedAt);
    return catalogue.result()[0];
  };
  const complete = read();
  assert.equal(complete?.points.length,4);
  assert.deepEqual(complete.points[2],{evseKey:"DEFASE9066281", powerKW:300, connectors:[
    { sourceValue:"DC CHAdeMO", maximumPowerKW:50 },{ sourceValue:ccs, maximumPowerKW:300 },
  ]});
  assert.ok(complete.points.every(p => p.connector === undefined));
  mixed.connectors.reverse();
  assert.deepEqual(read(),complete);
  secondary.standard = "unrecognized";
  assert.equal(read(),undefined);
});

void test("Circle K needs Eco-Movement owner, platform and homogeneous CCS EVSE identities", () => {
  const source = { ...location("ionity_ecomovement", "CKE"), operator: { name: "Spirii" }, owner: { name: "Circle K" } };
  const read = (sample: typeof source) => {
    const catalogue = new GermanSiteCatalogue("ionity_ecomovement", staticTime);
    catalogue.add(sample, fetchedAt);
    return catalogue.result()[0]?.operatorName;
  };
  assert.equal(read(source), "Circle K");
  assert.equal(read({ ...source, owner: { name: "Another owner" } }), "Spirii");
  assert.equal(read({ ...source, operator: { name: "Another operator" } }), "Another operator");
  const mixed = structuredClone(source);
  mixed.charging_pool[0]!.evses[0]!.evse_id = "DE*XYZ*E1";
  assert.equal(read(mixed), undefined);
  source.charging_pool[0]!.evses[0]!.connectors[0]!.standard = "CHADEMO";
  assert.equal(read(source), undefined);
});

void test("German retail brands require agreeing Eco-Movement parties, native namespace and every EVSE issuer", () => {
  for (const [brand, issuer, legal] of [
    ["Aral pulse","BPE","BP Europa SE"], ["Shell Recharge","TNM","Shell Deutschland GmbH"],
    ["Vattenfall InCharge","VAT","Vattenfall Smarter Living GmbH"], ["CutPower","CPW","Chargeforce GmbH & CO. KG"],
    ["mblty charging","MBT","Tank & Rast Entwicklungsgesellschaft mbH"], ["mblty charging","MBL","mblty GmbH"],
  ] as const) {
    const source = { ...location("ionity_ecomovement",issuer), operator: {name:brand as string}, owner:{name:brand as string},
      original_id: brand + "-unique-site" };
    const read = (...sites: typeof source[]) => {
      const catalogue = new GermanSiteCatalogue("ionity_ecomovement", staticTime);
      sites.forEach(site => catalogue.add(site, fetchedAt));
      return catalogue.result();
    };
    assert.equal(read(source)[0]?.operatorName,legal);
    assert.equal(read({...source,owner:{name:"Other network"}})[0]?.operatorName,brand);
    assert.equal(read({...source,original_id:"Other-123"})[0]?.operatorName,brand);
    assert.equal(read({...source,operator:{name:legal}}).length,0);
    const conflicting = structuredClone(source);
    conflicting.charging_pool[0]!.evses[0]!.evse_id = "DE*XYZ*EXTRA";
    assert.equal(read(conflicting)[0]?.operatorName,brand);
    // Both the raw brand and the reviewed legal name must be unique at the published address.
    for (const operator of [brand, legal]) {
      const competitor = { ...conflicting, id:"309619", original_id:"Other-123", operator:{name:operator} };
      competitor.charging_pool = [{evses:[{...competitor.charging_pool[0]!.evses[0]!,evse_id:"DE*XYZ*E2"}]}];
      assert.deepEqual(read(source,competitor),[]);
    }
  }
});

void test("mixed Circle K cabinets preserve their individual CCS outlets and the bounded alternate cable group", () => {
  const raw = location("ionity_ecomovement","CKE");
  const template = raw.charging_pool[0]!.evses[0]!;
  const cable = (evse_id: string, original_uid: string, standard: string, watts: number) => ({
    ...template, evse_id, original_uid,
    connectors: [{ ...template.connectors[0]!, standard, max_electric_power: watts }],
  });
  const evses = [cable("DE*CKE*E111","54357*1","IEC_62196_T2_COMBO",300000),
    cable("DE*CKE*E112","54357*2","IEC_62196_T2_COMBO",300000),cable("DE*CKE*E211","54358*3","IEC_62196_T2_COMBO",300000),
    cable("DE*CKE*E212","54358*4","CHADEMO",100000),cable("DE*CKE*E213","54358*5","IEC_62196_T2_COMBO",300000)];
  const source = {...raw, operator:{name:"Spirii"}, owner:{name:"Circle K"}, original_id:"Spirii-1234", charging_pool:[{evses}]};
  type Sample = typeof source;
  const read = (...sites: Sample[]) => {
    const catalogue = new GermanSiteCatalogue("ionity_ecomovement",staticTime);
    sites.forEach(site => catalogue.add(site,fetchedAt));
    return catalogue.result();
  };
  const [inventory] = read(source);
  assert.deepEqual(inventory?.points, ["DECKEE111","DECKEE112","DECKEE211","DECKEE213"].map((evseKey,index) => ({
    evseKey,powerKW:300,circleKCabinet:index < 2 ? {id:"54357",connector:ccs} :
      {id:"54358",connector:ccs,alternate:{evseKey:"DECKEE212",powerKW:100}},
  })));
  const pure = structuredClone(source);
  pure.charging_pool[0]!.evses.splice(3,1);
  assert.deepEqual(read(pure)[0]?.points, ["DECKEE111","DECKEE112","DECKEE211","DECKEE213"].map((evseKey,index) => ({
    evseKey,powerKW:300,connector:ccs,circleKCabinet:{id:index < 2 ? "54357" : "54358",connector:ccs},
  })));
  pure.charging_pool[0]!.evses[0]!.original_uid = "";
  assert.ok(read(pure)[0]?.points.every(p => p.connector === ccs && !p.circleKCabinet));
  const malformed: ((s: Sample) => void)[] = [
    s => { s.original_id = "Another platform"; }, s => { s.charging_pool[0]!.evses[1]!.original_uid = ""; },
    s => { s.charging_pool[0]!.evses[2]!.original_uid = "54357*3"; },
    s => { s.charging_pool[0]!.evses[3]!.original_uid = "54359*4"; },
    s => { s.charging_pool[0]!.evses[4]!.original_uid = "54358*4"; },
    s => { s.charging_pool[0]!.evses[2]!.connectors[0]!.max_electric_power = 400000; },
    s => { s.charging_pool[0]!.evses[3]!.connectors[0]!.max_electric_power = 100280; },
    s => { s.charging_pool[0]!.evses[4]!.connectors[0]!.standard = "CHADEMO"; },
  ];
  for (const change of malformed) {
    const changed = structuredClone(source); change(changed);
    assert.deepEqual(read(changed),[]);
  }
  const competitor = structuredClone(source);
  competitor.id="309619"; competitor.original_id="Spirii-9876"; competitor.address="Other address 3";
  competitor.charging_pool=[{evses:[cable("DE*CKE*E3","54358*7","IEC_62196_T2_COMBO",300000)]}];
  assert.deepEqual(read(source,competitor),[]);
});

void test("complete national read can certify a group; an incomplete or shifted catalogue keeps ordinary statuses and clears proofs", async () => {
  const sample = location("enbw");
  const metadata = { uid: sample.source, attribution_license: "cc-by/4.0", attribution_contributor: "EnBW AG",
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: staticTime };
  for (const mode of ["complete", "incomplete", "shifted"] as const) {
    const requests: URL[] = [];
    const feed = await downloadGermanLiveFeed("enbw", { now: () => new Date(fetchedAt), fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      if (url.pathname.endsWith("/sources")) return Promise.resolve(Response.json({items: [{ ...metadata,
        static_data_updated_at: mode === "shifted" && requests.length > 1 ? fetchedAt : staticTime }] }));
      if (url.pathname.endsWith("/evses")) return Promise.resolve(Response.json({ total_count: 4, items: sample.charging_pool.flatMap(s => s.evses) }));
      assert.equal(url.pathname, "/ocpdb/api/public/ocpi/3.0/locations");
      assert.equal(url.searchParams.get("country"), "DEU");
      assert.equal(url.searchParams.get("source_uid"), "datex2_enbw");
      assert.ok(!url.searchParams.has("lat") && !url.searchParams.has("lon"));
      return Promise.resolve(Response.json({ total_count: mode === "incomplete" ? 2 : 1, items: [sample] }));
    } });
    assert.equal(feed.observations.length, 4);
    assert.equal(feed.siteInventories?.length, mode === "complete" ? 1 : 0);
    assert.deepEqual(feed.geographicClaims,mode === "complete" ? [] : undefined);
  }
});

void test("one public station with absent connectors does not suppress other complete locations", () => {
  const valid = location("enbw");
  const incomplete = { ...valid, id: "393280", original_id: "another", address: "Hauptstraße 15",
    charging_pool: [{ evses: [{ evse_id: "DE*EBW*E123", presence: "PRESENT" }] }] };
  const catalogue = new GermanSiteCatalogue("enbw", staticTime);
  catalogue.add(incomplete, fetchedAt);
  catalogue.add(valid, fetchedAt);
  assert.deepEqual(catalogue.result().map(site => site.locationId), ["309618"]);
  assert.notEqual(catalogue.result()[0]?.geographicUnique,true);
});

void test("published raw neighbours disqualify only the area's possible operators, independent of address, power and order", () => {
  const valid = {...location("enbw"),operator:{name:"DE*EBW"}};
  const competitor = { ...valid, id:"393280", original_id:"other", operator:{name:"EBW GmbH"}, postal_code:"99999",
    city:"Another town", address:"Another road 3", charging_pool:[], coordinates:{...valid.coordinates} };
  const check = (raw: unknown, unique: boolean, missingCoordinate = false) => {
    for (const pair of [[raw, valid],[valid,raw]]) {
      const catalogue = new GermanSiteCatalogue("enbw",staticTime);
      pair.forEach(s => catalogue.add(s,fetchedAt));
      const {siteInventories,geographicClaims} = catalogue.reconciliation();
      assert.equal(siteInventories.length,1);
      assert.equal(siteInventories[0]?.geographicUnique === true,unique);
      assert.equal(geographicClaims.length,1);
      assert.equal(geographicClaims[0]?.locationId,competitor.id);
      assert.equal(geographicClaims[0]?.longitude === null,missingCoordinate);
    }
  };
  const longitudeOffset = (longitude: number) => ({...competitor.coordinates,longitude:valid.coordinates.longitude + longitude});
  check({...competitor,coordinates:longitudeOffset(0.00265)},false); // 195 m, possibly across a spatial cell boundary.
  check({...competitor,coordinates:longitudeOffset(0.00280)},true);  // 206 m.
  check({...competitor,operator:{name:"Another operator"}},true);
  check({...competitor,operator:{name:"EBW Energie"}},false);
  check({...competitor,operator:null},false);
  check({...competitor,coordinates:{}},false,true);
  check({...competitor,coordinates:{latitude:0,longitude:0}},false,true);
  check({...competitor,operator:{name:"Another operator"},coordinates:{}},true,true);
  check({...competitor,operator:null,coordinates:null},false,true);
  const unpublished = new GermanSiteCatalogue("enbw",staticTime);
  unpublished.add({...competitor,publish:false},fetchedAt);
  unpublished.add({...competitor,country:"AUT"},fetchedAt);
  unpublished.add(valid,fetchedAt);
  assert.equal(unpublished.result()[0]?.geographicUnique,true);
  assert.deepEqual(unpublished.reconciliation().geographicClaims,[]);
});

void test("retain reviewed, raw and owning parties as exclusion evidence for other source catalogues", () => {
  const valid = {...location("ionity_ecomovement","BPE"), original_id:"Aral pulse-ABC",operator:{name:"Aral pulse"},owner:{name:"Aral pulse"}};
  const catalogue = new GermanSiteCatalogue("ionity_ecomovement",staticTime);
  catalogue.add(valid,fetchedAt);
  assert.deepEqual(catalogue.reconciliation().geographicClaims, [{ locationId:valid.id,operatorNames:["Aral pulse"],...valid.coordinates }]);
  // An unrelated platform cannot certify the legal operator, but the owner name is enough to prevent a false unique match.
  const rival = {...valid,id:"393280",original_id:"other",address:"Different road 42",operator:{name:"Roaming service"},
    owner:{name:"BP Europa SE"},charging_pool:[]};
  catalogue.add(rival,fetchedAt);
  const proof = catalogue.reconciliation();
  assert.notEqual(proof.siteInventories[0]?.geographicUnique,true);
  assert.deepEqual(proof.geographicClaims[1]?.operatorNames,["Aral pulse","BP Europa SE","Roaming service"]);
});

void test("each reviewed SWI park identifies its registered owner only with its own complete four-outlet inventory", () => {
  const template = location("chargecloud", "333");
  const keys = ["DE*333*E00151*001", "DE*333*E00152*001", "DE*333*E00153*001", "DE*333*E00154*001"];
  const evse = template.charging_pool[1]!.evses[0]!;
  const sample = { ...template, id: "352613", original_id: "d263de9f-e1f1-4240-9522-cdda5f7373ae",
    operator: { name: "Stadtwerke Ingolstadt Beteiligungen GmbH", emobility_uid: "333" },
    owner: { name: "Stadtwerke Ingolstadt Energie GmbH" },
    postal_code: "85053", city: "Ingolstadt", address: "Am Auwaldsee 6", coordinates: { latitude: 48.75225, longitude: 11.4606 },
    charging_pool: keys.map(evse_id => ({evses: [{...evse,evse_id}]})) };
  const read = (source: typeof sample) => {
    const catalogue = new GermanSiteCatalogue("chargecloud", staticTime);
    catalogue.add(source,fetchedAt);
    return catalogue.reconciliation();
  };
  assert.equal(read(sample).siteInventories[0]?.operatorName, sample.owner.name);
  assert.deepEqual(read(sample).geographicClaims[0]?.operatorNames, [sample.operator.name]);
  const second = { ...sample, id: "332649", original_id: "36d07b2d-c370-41e5-90c8-5fad9411c550",
    postal_code: "85049", address: "Friedrichshofener Str. 2a", coordinates: { latitude: 48.772944, longitude: 11.386 },
    charging_pool: ["DE*333*E00047*001", "DE*333*E00048*001", "DE*333*E00049*001", "DE*333*E00050*001"]
      .map(evse_id => ({evses: [{...evse,evse_id}]})) };
  assert.equal(read(second).siteInventories[0]?.operatorName, second.owner.name);
  assert.equal(read({...second, charging_pool: sample.charging_pool}).siteInventories[0]?.operatorName, second.operator.name);
  assert.equal(read({...second, id: sample.id}).siteInventories[0]?.operatorName, second.operator.name);
  const mutations: ((source: typeof sample) => void)[] = [
    source => {source.owner.name = "Other company";}, source => {source.operator.emobility_uid = "OTHER";},
    source => {source.address = "Am Auwaldsee 8";}, source => {source.coordinates.longitude += 0.0001;},
    source => {source.charging_pool.pop();}, source => {source.original_id = "another-site";},
    source => {source.charging_pool[0]!.evses[0]!.evse_id = "DE*333*E00199*001";},
    source => {source.charging_pool[0]!.evses[0]!.connectors[0]!.max_electric_power = 150_000;},
  ];
  for (const change of mutations) {
    const source = structuredClone(sample);
    change(source);
    assert.equal(read(source).siteInventories[0]?.operatorName, sample.operator.name);
  }
});

void test("chargecloud baseline counts distinct nested relay UIDs before status deduplication and publishes only a complete view", async () => {
  const sample = location("chargecloud", "XYZ");
  const points = sample.charging_pool.flatMap(s => s.evses);
  const metadata = { uid: sample.source, attribution_license: "cc-zero",
    static_status: "ACTIVE", static_error_count: 0, static_data_updated_at: staticTime,
    realtime_status: "ACTIVE", realtime_error_count: 0, realtime_data_updated_at: staticTime };
  for (const mode of ["complete", "same-key", "missing", "duplicate", "changed", "wrong-anchor"] as const) {
    let countReads = 0, flatFallbacks = 0;
    const feed = await downloadGermanLiveFeed("chargecloud", { now: () => new Date(fetchedAt), fetchImplementation: input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/sources")) return Promise.resolve(Response.json({items: [metadata]}));
      assert.equal(url.searchParams.get("source_uid"), "datex2_chargecloud");
      assert.equal(url.searchParams.has("country"), false);
      if (url.pathname.endsWith("/locations")) {
        const reported = structuredClone(sample);
        if (mode === "same-key") reported.charging_pool[0]!.evses[1]!.evse_id = reported.charging_pool[0]!.evses[0]!.evse_id;
        if (mode === "missing") reported.charging_pool[1]!.evses.pop();
        if (mode === "duplicate") reported.charging_pool[0]!.evses[1]!.uid = reported.charging_pool[0]!.evses[0]!.uid;
        return Promise.resolve(Response.json({ total_count: 1, items: [reported] }));
      }
      assert.ok(url.pathname.endsWith("/evses"));
      if (url.searchParams.get("limit") === "1") {
        const count = mode === "changed" && ++countReads > 1 ? 5 : 4;
        const id = mode === "wrong-anchor" ? "unseen" : points[0]!.uid;
        return Promise.resolve(Response.json({ total_count: count, items: [{uid: id}], next_offset: 1 }));
      }
      flatFallbacks++;
      // Distinct fallback status also detects an incomplete location payload leaking into the final result.
      return Promise.resolve(Response.json({ total_count: 4, items: points.map(p => ({ ...p, status: "RESERVED" })) }));
    } });
    assert.equal(feed.kind, "snapshot");
    assert.equal(feed.observations.length, mode === "same-key" ? 3 : 4);
    assert.deepEqual(feed.siteInventories?.map(s => s.locationId), mode === "complete" ? ["309618"] : []);
    assert.equal(Array.isArray(feed.geographicClaims),mode === "complete" || mode === "same-key");
    assert.equal(flatFallbacks, mode === "complete" || mode === "same-key" ? 0 : 1);
    if (flatFallbacks) assert.ok(feed.observations.every(r => r.state === "reserved"));
  }
});
