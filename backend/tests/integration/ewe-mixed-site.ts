import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

// Fürstenwalde: the November register has two anonymous 300 kW slots and two
// retired 400 kW IDs. EWE Go location 393043, retrieved on 18 December 2026,
// publishes only current IDs. The per-outlet readings below are synthetic.
export async function verifyEweMixedSite(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-19T07:00:00Z");
  const time = now.toISOString(), registerId = bundesnetzagenturDescriptor.id;
  const provider = "ewe_go", locationId = "393043";
  const hash = "3112104f8e8d81dc92466c4913a6bfeb5d02362cda7043de4c4b516103c61766";
  const records: NormalizedLocationObservation[] = [];
  for await (const parsed of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/ewe-fuerstenwalde.csv", import.meta.url)),
    observedAt: "2026-11-12T00:00:00Z", fetchedAt: time,
  })) {
    assert.equal(parsed.kind, "observation");
    records.push(parsed.observation);
  }
  const locations = records.map(record => record.location);
  const register = locations.flatMap(l => l.chargingPoints);
  assert.deepEqual(register.map(p => [p.maximumPowerKW, p.nativeIdentity]), [
    [300, undefined], [300, undefined], [400, "DE*2GO*EMCD1193*1C*5"], [400, "DE*2GO*EMCD1193*1C*6"],
  ]);
  const parks = buildChargingParkProjection(locations), campuses = buildChargingCampusProjection(locations, parks);
  const writer = new ProjectionWriter(pool), jobs: SiteStatusTask[] = [];
  const reader = new PostgresCandidateAvailability(pool, {
    enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
  });
  const points = ["0101", "0102", "0201", "0202"].map((suffix, index) => ({
    evseKey: "DEEWEE012909S" + suffix, powerKW: index < 2 ? 300 : 400, connector: "DC Fahrzeugkupplung Typ Combo 2 (CCS)",
  }));
  const nonce = randomUUID();
  const read = async (minimumPowerKW: 300 | 400 = 300) => {
    const result = await reader.read({
      projectionId, candidateKind: "campus", minimumPowerKW, nonce, expiresAt: +now + 3_600_000,
      germanStatusPolicy: "lastReported",
    }, [{ id: campuses[0]!.id, operatorNames: ["EWE Go GmbH"] }], now);
    const counts = result.candidates[0]!.availability;
    return [counts.knownAvailable, counts.knownUnavailable, counts.unknown];
  };
  const catalogue = [provider, "chargecloud", "ionity_ecomovement"];
  const otherSite = randomUUID();
  try {
    await writer.create({ id: projectionId, sourceDatasetHash: "e".repeat(64), sourceObservedAt: time,
      builtAt: time, activeSources: [registerId], unavailableSources: [], coverageStatus: "complete" });
    await writer.writeObservations(projectionId, records);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, { locationCount: 2, chargingPointCount: 4, parkCount: 1, campusCount: 1,
      conflictCount: 0, quarantineCount: 0 }, time);
    for (const id of catalogue) await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)", [id,time]);
    await pool.query(`INSERT INTO nextstop.german_site_inventories
      (provider_id,location_id,native_site_id,operator_name,postal_code,city,address,latitude,longitude,
       points,observed_at,fetched_at,source_url,content_hash,geographic_unique)
      VALUES ($1,$2,'5622078f-a97e-4d92-aefa-01e8ac5b78d8','DE*EWE','15517','Fürstenwalde/Spree',
        'Alte Langewahler Chaussee 3',52.33732,14.07622,$3,$4,$4,$5,$6,true)`,
    [provider,locationId,JSON.stringify(points),time,
      "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/" + locationId,hash]);

    assert.deepEqual(await read(), [0,0,4]);
    assert.equal(jobs.length, 1);
    const task = jobs[0]!;
    assert.ok(task.providerId === provider && task.locationId === locationId && task.inventoryHash === hash);
    await pool.query("INSERT INTO nextstop.site_status_receipts VALUES ($1,$2,$3)", [task.receiptKey, new Date(+now + 60_000),
      { points: points.map(({evseKey}, i) => ({
        providerEVSEKey: evseKey, nativeIdentity: evseKey, state: i === 1 ? "occupied" : "available",
        observedAt: time, sourceReference: {providerId: provider},
      })) }]);
    assert.deepEqual(await read(), [3,1,0]);
    assert.deepEqual(await read(400), [0,0,2], "a subset cannot inherit a site aggregate");
    const setCity = (city: string) => pool.query(
      "UPDATE nextstop.german_site_inventories SET city=$3 WHERE provider_id=$1 AND location_id=$2", [provider,locationId,city]);
    await setCity("Fürstenwalde/Spree-Nord");
    assert.deepEqual(await read(), [0,0,4], "retain the complete municipality");
    await setCity("Fürstenwalde /Spree");
    assert.deepEqual(await read(), [3,1,0], "check anonymous installations even at identical civic addresses");
    // A direct EVSE lookup from an incomplete publication still contradicts
    // retirement, even if the disputed site is far outside this neighbourhood.
    for (const field of ["exactEVSEKeys", "evseKeys"]) {
      await pool.query(`INSERT INTO nextstop.german_site_claims
        (provider_id,location_id,operator_names,coordinate,issuer_evidence)
        VALUES ('chargecloud',$1,ARRAY['EWE Go'],ST_SetSRID(ST_MakePoint(11,48),4326)::geography,$2)`,
      [otherSite, { [field]: [register[2]!.canonicalEVSEIdentity] }]);
      assert.deepEqual(await read(), [0,0,4], "a publisher still claims a retired ID via " + field);
      await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='chargecloud' AND location_id=$1", [otherSite]);
    }
    assert.deepEqual(await read(), [3,1,0]);
    const setIdentity = (native: string | null, canonical: string | null, key: string | null) => pool.query(
      `UPDATE nextstop.normalized_charging_points SET native_identity=$3,canonical_evse_identity=$4,provider_evse_key=$5
       WHERE projection_id=$1 AND charging_point_id=$2`, [projectionId,register[0]!.id,native,canonical,key]);
    await setIdentity("unrecognized",null,null);
    assert.deepEqual(await read(), [0,0,4], "an unrecognized ID is not an anonymous slot");
    await setIdentity(null,null,"DEOTHE1234");
    assert.deepEqual(await read(), [0,0,4], "a residual provider key blocks the aggregate");
    await setIdentity(null,null,null);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity='DE*2GO*EMCD1193*1C*9'
      WHERE projection_id=$1 AND charging_point_id=$2`, [projectionId,register[2]!.id]);
    assert.deepEqual(await read(), [0,0,4], "a conflicting retired ID blocks all four slots");
    assert.equal(jobs.length, 1);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='chargecloud' AND location_id=$1", [otherSite]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2", [provider,locationId]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [catalogue]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
