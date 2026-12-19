import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { insertRejectedRegisterRows } from "./register-quarantine-claims.js";

export async function verifyGeographicSiteAvailability(pool: Pool, api: Pool = pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-09T14:00:00Z");
  const timestamp = now.toISOString(), hash = "b".repeat(64), register = bundesnetzagenturDescriptor.id;
  const eco = "ionity_ecomovement", relay = "chargecloud";
  const operator = "Fastned Deutschland GmbH & Co. KG", postalCode = "86316", city = "Friedberg";
  const connector = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
  const keys = ["DEFSTE123001", "DEFSTE123002"];
  const points = keys.map(evseKey => ({ evseKey, powerKW: 300, connector }));
  const locationId = randomUUID(), firstPoint = randomUUID(), competitor = randomUUID();
  const snapshots = new Map([[eco, randomUUID()], [relay, randomUUID()]]);
  const sites = new Map([[eco, randomUUID()], [relay, randomUUID()]]);
  const reference = { providerId: register, sourceRecordId: "1093881", contentHash: hash,
    observedAt: timestamp, fetchedAt: timestamp, qualityTier: "authority" as const };
  const record: NormalizedLocationObservation = { rawPayload: {}, location: {
    id: locationId, name: operator, operatorName: operator, active: true,
    address: { postalCode, city, street: "Nordring", houseNumber: "4" },
    coordinate: { latitude: 48.383, longitude: 10.994 }, sourceReference: reference,
    chargingPoints: [firstPoint, randomUUID()].map(id => ({
      id, identityDecision: "unresolved", maximumPowerKW: 300,
      connectors: [{ sourceValue: connector, maximumPowerKW: 300 }],
      availability: { state: "unknown", isLive: false }, sourceReference: reference,
    })),
  } };
  const parks = buildChargingParkProjection([record.location]);
  const park = parks[0]; assert.ok(park);
  const parkId = park.id, campuses = buildChargingCampusProjection([record.location],parks);
  const writer = new ProjectionWriter(pool), repository = new PostgresCandidateAvailability(api);
  // Use PostGIS geodesics for the fixture as well as the implementation. A longitude
  // offset expressed in degrees would make the boundary assertion latitude-dependent.
  async function coordinates(metersNorth: number) {
    const result = await pool.query<{ latitude: number; longitude: number }>(`
      SELECT ST_Y(p::geometry) AS latitude, ST_X(p::geometry) AS longitude
      FROM (SELECT ST_Project(coordinate,$3::double precision,0) AS p
        FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2) moved`,
    [projectionId, locationId, metersNorth]);
    const coordinate = result.rows[0]; assert.ok(coordinate);
    return coordinate;
  }
  async function addInventory(provider: string) {
    const { latitude, longitude } = await coordinates(49);
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash,geographic_unique)
      VALUES ($1,$2,$2,$3,$4,$5,'Mühlenweg 9',$6,$7,$8,$9,$9,$10,$11,true)`,
    [provider,sites.get(provider),operator,postalCode,city,latitude,longitude,JSON.stringify(points),now,
      "https://example.test/locations/" + sites.get(provider),hash]);
    await pool.query(`INSERT INTO nextstop.availability_observations
      (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
      SELECT $1,$2,key,key,CASE WHEN n=1 THEN 'available' ELSE 'occupied' END,$4,'{}'
      FROM unnest($3::text[]) WITH ORDINALITY AS evse(key,n)`,[snapshots.get(provider),provider,keys,now]);
  }
  async function expectCounts(available: number, unavailable: number, unknown: number, reason: string, selectedOperator = operator) {
    const result = await repository.read({ projectionId, candidateKind: "park", minimumPowerKW: 300,
      expiresAt: +now+3_600_000, germanStatusPolicy: "lastReported" }, [{ id: parkId, operatorNames: [selectedOperator] }], now);
    const counts = result.candidates[0]?.availability; assert.ok(counts,reason);
    assert.deepEqual([counts.knownAvailable,counts.knownUnavailable,counts.unknown],[available,unavailable,unknown],reason);
  }
  try {
    await writer.create({ id: projectionId, sourceDatasetHash: hash, sourceObservedAt: timestamp, builtAt: timestamp,
      coverageStatus: "complete", activeSources: [register], unavailableSources: [] });
    await writer.writeObservations(projectionId,[record]);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount: 1, chargingPointCount: 2, parkCount: 1,
      campusCount: 1, quarantineCount: 0, conflictCount: 0 },timestamp);
    for (const [provider,id] of snapshots) {
      await pool.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[id,provider,hash,now]);
      await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)",[provider,now]);
    }
    await addInventory(eco);
    const ecoSite = sites.get(eco);
    await expectCounts(1,1,0,"different street names and one proven site at 49 m");
    await insertRejectedRegisterRows(writer,projectionId,timestamp);
    await expectCounts(0,0,2,"a quarantined authority site with incomplete equipment competes ten metres away");
    const replaceQuarantine = async (operator: string, longitude: string, evse = "") => {
      await pool.query(`UPDATE nextstop.provider_quarantine SET raw_payload=raw_payload ||
        jsonb_build_object('Betreiber',$2::text,'Längengrad',$3::text,'EVSE-ID2',$4::text)
        WHERE projection_id=$1 AND source_record_id='7900009'`,[projectionId,operator,longitude,evse]);
    };
    await replaceQuarantine(operator,"4");
    await expectCounts(0,0,2,"an implausible coordinate cannot exclude the same authority operator");
    await replaceQuarantine("","invalid");
    await expectCounts(0,0,2,"an unlocatable unnamed authority claim remains ambiguous");
    await replaceQuarantine("Wirelane GmbH","4");
    await expectCounts(1,1,0,"an identified different operator with no coordinate cannot block unrelated sites");
    await replaceQuarantine(operator,"12");
    await expectCounts(1,1,0,"a distant authority site does not compete");
    await replaceQuarantine("Wirelane GmbH","12","DE*FST*E123001");
    await expectCounts(0,0,2,"a geographically distant explicit claim still contradicts outlet identity");
    await pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1",[projectionId]);
    const farther = await coordinates(50.5), nearby = await coordinates(49);
    await pool.query("UPDATE nextstop.german_site_inventories SET latitude=$2 WHERE location_id=$1",[ecoSite,farther.latitude]);
    await expectCounts(0,0,2,"a site outside 50 m cannot replace the register address");
    await pool.query("UPDATE nextstop.german_site_inventories SET latitude=$2 WHERE location_id=$1",[ecoSite,nearby.latitude]);
    await pool.query("UPDATE nextstop.german_site_inventories SET geographic_unique=false WHERE location_id=$1",[ecoSite]);
    await expectCounts(0,0,2,"provider could not exclude an incomplete neighbouring site");
    await pool.query("UPDATE nextstop.german_site_inventories SET geographic_unique=true,postal_code='86165' WHERE location_id=$1",[ecoSite]);
    await expectCounts(0,0,2,"a different postal code cannot use the 50 m address exception");
    for (const [meters,known] of [[9.99,1],[10.01,0]] as const) {
      const pin = await coordinates(meters);
      await pool.query("UPDATE nextstop.german_site_inventories SET latitude=$2,longitude=$3 WHERE location_id=$1",
        [ecoSite,pin.latitude,pin.longitude]);
      await expectCounts(known,known,2-2*known,`postcode mismatch at ${meters} metres`);
    }
    await pool.query("UPDATE nextstop.german_site_inventories SET latitude=$2,longitude=$3 WHERE location_id=$1",
      [ecoSite,nearby.latitude,nearby.longitude]);
    await pool.query("UPDATE nextstop.german_site_inventories SET postal_code=$2,operator_name='Roadside Charging' WHERE location_id=$1",[ecoSite,postalCode]);
    await expectCounts(0,0,2,"similar coordinates cannot substitute for operator identity");
    await pool.query(`UPDATE nextstop.german_site_inventories SET operator_name=$2,
      points=jsonb_set(points,'{1,powerKW}','150') WHERE location_id=$1`,[ecoSite,operator]);
    await expectCounts(0,0,2,"every point must have the same maximum power");
    await pool.query(`UPDATE nextstop.german_site_inventories SET points=jsonb_set($2::jsonb,
      '{1,connector}','"CHAdeMO"') WHERE location_id=$1`,[ecoSite,JSON.stringify(points)]);
    await expectCounts(0,0,2,"the complete equipment must agree at the qualifying power");
    await pool.query("UPDATE nextstop.german_site_inventories SET points=$2 WHERE location_id=$1",[ecoSite,JSON.stringify(points)]);
    // The competing public site has no validated equipment and cannot appear in the searchable inventory.
    // Its source claim must still suppress the geographical fallback across the other provider.
    // At 225 m from the register pin it is still 176 m from the upstream pin.
    const side = await coordinates(225);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography)`,[relay,competitor,[operator],side.longitude,side.latitude]);
    await expectCounts(0,0,2,"unusable opposite-side equipment in a second feed");
    await pool.query("UPDATE nextstop.german_site_claims SET coordinate=NULL WHERE provider_id=$1 AND location_id=$2",[relay,competitor]);
    await expectCounts(0,0,2,"an unlocatable competing raw site cannot prove its distance");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=$2",[relay,competitor]);
    await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2::timestamptz-interval '3 days' WHERE provider_id=$1",[relay,now]);
    await expectCounts(0,0,2,"a stale neighbouring source is insufficient evidence of geographic uniqueness");
    await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2 WHERE provider_id=$1",[relay,now]);
    // The second register site is 190 m south of the register pin and 239 m from the upstream pin.
    // This neighbouring postcode is outside this candidate's published membership.
    await pool.query(`INSERT INTO nextstop.normalized_charging_locations
      (projection_id,location_id,name,operator_name,coordinate,address,active,source_reference)
      SELECT projection_id,$3,name,operator_name,ST_Project(coordinate,190,pi()),
        '{"city":"Augsburg","street":"Südring","houseNumber":"8","postalCode":"86165"}',active,source_reference
      FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2`,[projectionId,locationId,competitor]);
    await expectCounts(0,0,2,"same operator across a postcode boundary and outside the park");
    await pool.query("DELETE FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2",[projectionId,competitor]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET identity_decision='exact',
      native_identity=$3,provider_evse_key=$3,canonical_evse_identity=$3 WHERE projection_id=$1 AND charging_point_id=$2`,
    [projectionId,firstPoint,"DEFSTE999999"]);
    await expectCounts(0,0,2,"a contradictory exact identity prevents assigning all other anonymous statuses");
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=$3,provider_evse_key=$3,
      canonical_evse_identity=$3 WHERE projection_id=$1 AND charging_point_id=$2`,[projectionId,firstPoint,keys[0]]);
    await expectCounts(1,1,0,"matching exact register identity remains consistent with the whole site");
    await addInventory(relay);
    await expectCounts(1,1,0,"two complete identical inventories describe two physical EVSEs exactly once");
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=ANY($1)",[[...sites.values()]]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=NULL,identity_decision='unresolved',
      canonical_evse_identity=NULL,provider_evse_key=NULL WHERE projection_id=$1`,[projectionId]);
    for (const [source,registered,label,issuer] of [
      ["ewe_go","EWE Go GmbH","DE*EWE","DEEWEE"], ["enbw","EnBW mobility+ AG und Co.KG","ENBW","DEEBWE"]
    ] as const) {
      snapshots.set(source,randomUUID()); sites.set(source,randomUUID());
      await pool.query("UPDATE nextstop.normalized_charging_locations SET operator_name=$2 WHERE location_id=$1",[locationId,registered]);
      await pool.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES($1,$2,$3,$4,$4,$4,'active',$4)`,[snapshots.get(source),source,hash,now]);
      await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)",[source,now]);
      await addInventory(source);
      await pool.query("UPDATE nextstop.german_site_inventories SET operator_name=$2 WHERE location_id=$1",[sites.get(source),label]);
      await expectCounts(0,0,2,"every point must have the verified issuer in its dedicated publication",registered);
      const dedicated = ["100101","100102"].map(id=>({evseKey:issuer+id,powerKW:300,connector}));
      await pool.query("UPDATE nextstop.german_site_inventories SET points=$2 WHERE location_id=$1",[sites.get(source),JSON.stringify(dedicated)]);
      await pool.query(`UPDATE nextstop.availability_observations SET provider_evse_key=$3||right(provider_evse_key,1),
        native_identity=$3||right(native_identity,1) WHERE provider_id=$1 AND snapshot_id=$2`,[source,snapshots.get(source),issuer+"10010"]);
      await expectCounts(1,1,0,"the licensed dedicated publisher verifies the register party at both pins",registered);
      await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=$1",[sites.get(source)]);
    }

  } finally {
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE location_id=ANY($1)",[[...sites.values()]]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[[...snapshots.keys()]]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)",[[...snapshots.values()]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
