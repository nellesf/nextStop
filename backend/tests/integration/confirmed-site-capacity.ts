import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { readConfirmedSiteCapacities } from "../../src/persistence/confirmed-site-capacity.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { confirmedSiteReviewParameter } from "../../src/providers/mobilithek/confirmed-site-reviews.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import { friedbergAssessment, friedbergInventory as friedberg, friedbergRegisterObservations } from "./friedberg-capacity-fixture.js";

export async function verifyConfirmedSiteCapacity(pool: Pool): Promise<void> {
  const projection = randomUUID();
  const now = friedbergAssessment;
  const register = bundesnetzagenturDescriptor.id;
  const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const point = (evseKey: string, powerKW=350) => ({ evseKey, powerKW, connector: ccs });
  const direct: GermanSiteInventory = {
    ...friedberg, operatorName: "ENBW", providerId: "enbw", nativeSiteId: "800001", locationId: "400001",
    address: "Teststraße 1", latitude: 49, longitude: 11,
    points: [point("DEEBWE1231"),point("DEEBWE1232",150)], sourceUrl: relayBase + "/ocpi/3.0/locations/400001",
  };

  const read = async (sites: readonly GermanSiteInventory[], reviews=confirmedSiteReviewParameter(now)) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      return await readConfirmedSiteCapacities(client,projection,now,reviews,sites);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  const addStation = async (site: GermanSiteInventory, record: string, key: string|null, street: string,
    houseNumber: string, legalOperator: string, rating=350) => {
    const location = randomUUID(), id = randomUUID();
    const reference = { providerId: register, sourceRecordId: record, observedAt: "2026-11-12T00:00:00Z" };
    await pool.query(`INSERT INTO nextstop.normalized_charging_locations
      (projection_id, location_id, name, operator_name, coordinate, address, active, source_reference)
      VALUES ($1,$2,'test',$3,ST_Point($4,$5,4326)::geography,$6,true,$7)`,
      [projection,location,legalOperator,site.longitude,site.latitude,
        {postalCode:site.postalCode,city:site.city,street,houseNumber},reference]);
    await pool.query(`INSERT INTO nextstop.normalized_charging_points
      (projection_id,charging_point_id,location_id,provider_id,native_identity,canonical_evse_identity,identity_decision,
      provider_evse_key,connectors,maximum_power_kw,availability_state,availability_is_live,source_reference)
      VALUES ($1,$2,$3,$4,$5,$5,$6,$5,$7,$8,'unknown',false,$9)`,[projection,id,location,register,
      key,key ? "exact" : "unresolved",JSON.stringify([{sourceValue:ccs,maximumPowerKW:rating}]),rating,reference]);
    return id;
  };
  await pool.query(`INSERT INTO nextstop.projection_versions
    (id,source_dataset_hash,source_observed_at,built_at,status,coverage_status,active_sources,unavailable_sources)
    VALUES ($1, repeat('a',64), $2, $2, 'building','complete','{}','{}')`,[projection,now]);
  try {
    await new ProjectionWriter(pool).writeObservations(projection,friedbergRegisterObservations);
    const anonymous = friedbergRegisterObservations.flatMap(r =>
      r.location.chargingPoints.filter(p => p.identityDecision==="unresolved").map(p => p.id));
    await addStation(friedberg,"99",null,"Winterbruckenweg","66","Another operator");
    assert.deepEqual(await read([]),[]);
    assert.deepEqual(await read([friedberg],"[]"),[]);
    assert.deepEqual(await read([friedberg],confirmedSiteReviewParameter(new Date("2026-12-08"))),[]);
    assert.notEqual(confirmedSiteReviewParameter(now),confirmedSiteReviewParameter(new Date("2027-01-10")));
    const [ionity] = await read([friedberg]);
    assert.ok(ionity);
    assert.deepEqual(ionity.register_charging_point_ids_to_suppress,anonymous.toSorted());
    assert.deepEqual(ionity.additional_points,[]);
    assert.equal(ionity.authority_url,"https://wf-assets.com/ionity/mapdata.json");
    // Keep every foreign claim in a large catalogue, even if its location
    // qualifies for no corrections in this projection.
    const distantSites: GermanSiteInventory[] = Array.from({ length: 4096 },(_,i) => {
      const locationId = String(500000+i);
      return { ...direct, locationId, nativeSiteId: locationId, latitude: 50, longitude: 10,
        address: "Teststraße " + i, postalCode: "99999", points: [point("DEEBWE" + locationId)],
        sourceUrl: relayBase + "/ocpi/3.0/locations/" + locationId };
    });
    assert.deepEqual(await read([friedberg,...distantSites]),[ionity]);
    const last = distantSites.at(-1)!;
    distantSites[distantSites.length-1] = { ...last, points: [friedberg.points[0]!] };
    assert.deepEqual(await read([friedberg,...distantSites]),[]);
    assert.deepEqual(await read([{...friedberg, points: friedberg.points.slice(0,5)}]),[]);
    assert.deepEqual(await read([{...friedberg, observedAt:"2026-12-05T00:00:00Z"}]),[]);
    // A later official edition asserting all twelve installations supersedes
    // the dated operator review, even when the relay itself is freshly read.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET source_reference=jsonb_set(
      source_reference,'{observedAt}','"2026-12-09T06:00:00Z"') WHERE projection_id=$1 AND charging_point_id=$2`,
      [projection,anonymous[0]]);
    assert.deepEqual(await read([{...friedberg,observedAt:"2026-12-09T07:00:00Z",fetchedAt:"2026-12-09T07:30:00Z"}]),[]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET source_reference=jsonb_set(
      source_reference,'{observedAt}','"2026-11-12T00:00:00Z"') WHERE projection_id=$1 AND charging_point_id=$2`,
      [projection,anonymous[0]]);

    await addStation(direct,"200",direct.points[0]!.evseKey,"Teststraße","1","EnBW mobility+ AG und Co.KG");
    const [increment] = await read([direct]);
    assert.ok(increment);
    // Both sides use this address for the identity and competing-site checks.
    // A real suffix still distinguishes neighboring properties.
    assert.deepEqual(await read([{...direct,address:"1 Teststr."}]),[increment]);
    assert.deepEqual(await read([{...direct,address:"Teststr. 1a"}]),[]);
    assert.deepEqual(increment.register_charging_point_ids_to_suppress,[]);
    assert.deepEqual(increment.additional_points,[direct.points[1]]);
    // Expanded outlets support live occupancy only. They are never used to
    // add physical capacity, even if a separate legacy point is an exact anchor.
    const multi = { evseKey:direct.points[1]!.evseKey, powerKW:150, connectors:[
      {sourceValue:ccs, maximumPowerKW:150}, {sourceValue:"DC CHAdeMO", maximumPowerKW:50}] };
    assert.deepEqual(await read([{...direct, points:[direct.points[0]!,multi]}]),[]);
    const corroborator = {...direct, providerId:"ionity_ecomovement" as const, operatorName:"EnBW mobility+ AG und Co.KG",
      locationId:"400002",sourceUrl:relayBase+"/ocpi/3.0/locations/400002",latitude:direct.latitude+0.00055};
    assert.deepEqual(await read([direct,corroborator]),[increment]);
    assert.deepEqual(await read([direct,{...corroborator,providerId:"enbw"}]),[]);
    assert.deepEqual(await read([direct,{...corroborator,city:"Other city"}]),[]);
    assert.deepEqual(await read([direct,{...corroborator,operatorName:"Other owner"}]),[]);
    assert.deepEqual(await read([direct,{...corroborator,latitude:direct.latitude+0.001}]),[]);
    // Both corroborators are 61 m from the official CPO, but 122 m apart.
    // The conflict between them must also block the central CPO's correction.
    assert.deepEqual(await read([direct,corroborator,{...corroborator,providerId:"chargecloud",locationId:"400003",
      sourceUrl:relayBase+"/ocpi/3.0/locations/400003",latitude:direct.latitude-0.00055}]),[]);
    // Neither an aggregator's own complete-looking record nor a contradictory
    // other site using a shared EVSE key can certify a changed physical count.
    assert.deepEqual(await read([{...direct,providerId:"chargecloud"}]),[]);
    const competing = {...direct, providerId:"ionity_ecomovement" as const, points: [direct.points[1]!],
      locationId:"400002",sourceUrl:relayBase+"/ocpi/3.0/locations/400002",address:"Different road 42"};
    assert.deepEqual(await read([direct,competing]),[]);
    // The register also has DE*EBW keys operated by a municipality. A CPO
    // code and a publication from EnBW alone cannot establish its inventory.
    const municipal = {...direct,operatorName:"Stadt Korntal-Münchingen",points:[point("DEEBWE9981"),point("DEEBWE9982")]};
    await addStation(municipal,"202",municipal.points[0]!.evseKey,"Teststraße","1",municipal.operatorName);
    assert.deepEqual(await read([municipal]),[]);
    // Operator spelling, prefix, ratings and sample keys from the two public
    // MobiData locations (2026-12-09). The one-point register sets are test
    // inputs, not assertions about missing installations at these addresses.
    for (const sample of [
      { providerId:"ewe_go", operatorName:"DE*EWE", legal:"EWE Go GmbH", id:"392715",
        street:"Margarete-Steiff-Allee",number:"1",postalCode:"28832",city:"Achim",latitude:53.01971,longitude:9.06756,
        keys:["DEEWEE007674S0302","DEEWEE007674S0301"],power:400 },
      { providerId:"tesla_de", operatorName:"Tesla, Inc.",legal:"Tesla Germany GmbH",id:"315318",
        street:"Robert-Bosch Straße",number:"10",postalCode:"89343",city:"Jettingen-Scheppach",latitude:48.411111,longitude:10.440637,
        keys:["DETSLE0P16X9","DETSLE0P169N"],power:250 },
    ] as const) {
      const source = {...direct, providerId:sample.providerId,operatorName:sample.operatorName,locationId:sample.id,
        sourceUrl:relayBase+"/ocpi/3.0/locations/"+sample.id, nativeSiteId:sample.id, address:sample.street+" "+sample.number,
        postalCode:sample.postalCode,city:sample.city,latitude:sample.latitude,longitude:sample.longitude,
        points:sample.keys.map(k => point(k,sample.power))};
      await addStation(source,sample.id,sample.keys[0],sample.street,sample.number,sample.legal,sample.power);
      const [match] = await read([source]);
      assert.equal(match?.provider_id,sample.providerId);
      assert.deepEqual(match.additional_points,[source.points[1]]);
    }
    const unbound = await addStation(direct,"201",null,"Teststraße","1","EnBW mobility+ AG und Co.KG");
    assert.deepEqual(await read([direct]),[]);
    const [reduction] = await read([{...direct,points:direct.points.slice(0,1)}]);
    assert.ok(reduction);
    assert.deepEqual(reduction.register_charging_point_ids_to_suppress,[unbound]);
    assert.deepEqual(reduction.additional_points,[]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET source_reference=jsonb_set(
      source_reference,'{observedAt}','"2026-12-09T06:00:00Z"') WHERE projection_id=$1 AND charging_point_id=$2`,
      [projection,unbound]);
    assert.deepEqual(await read([{...direct,points:direct.points.slice(0,1)}]),[]);
    await addStation(friedberg,"1039759",null,"Friedberg","0","IONITY GmbH");
    assert.deepEqual(await read([friedberg]),[]);
  } finally {
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projection]);
  }
}
