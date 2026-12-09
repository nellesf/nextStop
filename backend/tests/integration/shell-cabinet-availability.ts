import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";

export async function verifyShellCabinets(pool: Pool, readPool: Pool = pool): Promise<void> {
  const projectionId = randomUUID(), now = new Date("2026-12-09T15:00:00Z"), time = now.toISOString();
  const registerId = bundesnetzagenturDescriptor.id, eco = "ionity_ecomovement", peer = "chargecloud", operator = "Shell Deutschland GmbH";
  const hash = "c".repeat(64), snapshot = randomUUID(), peerSnapshot = randomUUID();
  const register: NormalizedLocationObservation[] = [];
  for await (const parsed of readBundesnetzagenturCSV({
    filePath:fileURLToPath(new URL("../fixtures/bundesnetzagentur/shell-dortmund.csv",import.meta.url)), observedAt:time,fetchedAt:time,
  })) {
    assert.equal(parsed.kind,"observation"); register.push(parsed.observation);
  }
  const catalogue = new GermanSiteCatalogue(eco,time);
  catalogue.add(JSON.parse(await readFile(new URL("../fixtures/mobilithek/shell-dortmund.json",import.meta.url),"utf8")),time);
  const {siteInventories,geographicClaims} = catalogue.reconciliation();
  const [site] = siteInventories; assert.ok(site); assert.equal(site.points.length,8);
  const locations = register.map(row=>row.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks), writer = new ProjectionWriter(pool), repo = new PostgresCandidateAvailability(readPool);
  assert.equal(campuses.length,1);
  const read = async (minimumPowerKW: 150|300,expected: readonly number[], reason: string, candidateKind: "campus"|"park" = "campus") => {
    const id = candidateKind === "campus" ? campuses[0]!.id : parks[0]!.id;
    const result = await repo.read({ projectionId,candidateKind,minimumPowerKW,expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported" },
      [{id,operatorNames:[operator]}],now);
    const a=result.candidates[0]?.availability;assert.ok(a,reason);
    assert.deepEqual([a.knownAvailable,a.knownUnavailable,a.unknown],expected,reason);
  };
  const setPoints = (points: unknown) => pool.query("UPDATE nextstop.german_site_inventories SET points=$3 WHERE provider_id=$1 AND location_id=$2",
    [eco,site.locationId,JSON.stringify(points)]);
  try {
    await writer.create({ id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,
      activeSources:[registerId],unavailableSources:[],coverageStatus:"complete" });
    await writer.writeObservations(projectionId,register);await writer.writeParks(projectionId,parks);await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount:4,chargingPointCount:8,parkCount:parks.length,campusCount:campuses.length,
      conflictCount:0,quarantineCount:0 },time);
    for (const [source,sid] of [[eco,snapshot],[peer,peerSnapshot]]) {
      await pool.query(`INSERT INTO nextstop.availability_snapshots
        (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at)
        VALUES ($1,$2,$3,$4,$4,$4,'active',$4)`,[sid,source,hash,time]);
    }
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ($1,$2)",[peer,time]);
    const client=await pool.connect();
    try { await replaceGermanSiteInventories(client,eco,siteInventories,geographicClaims,now); } finally { client.release(); }
    for (const [i,p] of site.points.entries()) {
      await pool.query(`INSERT INTO nextstop.availability_observations
        (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
        VALUES ($1,$2,$3,$3,$4,$5,$6)`,[snapshot,eco,p.evseKey,i<5?"available":"occupied",time,
        JSON.stringify({providerId:eco,sourceRecordId:p.evseKey,observedAt:time,fetchedAt:time,contentHash:hash,qualityTier:"open_data"})]);
    }
    await read(150,[5,3,0],"both distinct source outlets of each registered cabinet count once");
    await read(300,[1,3,0],"only the two whole 300 kW cabinets qualify");
    if (parks.length===1) await read(300,[1,3,0],"park availability uses the same inventory","park");
    const {id:locationId,chargingPoints:[point]}=locations[0]!;assert.ok(point);
    const changePower = (kw: number) => pool.query(`UPDATE nextstop.normalized_charging_points
      SET maximum_power_kw=$3,connectors=$4 WHERE projection_id=$1 AND charging_point_id=$2`,
      [projectionId,point.id,kw,JSON.stringify([{sourceValue:"DC Fahrzeugkupplung Typ Combo 2 (CCS)",maximumPowerKW:kw}])]);
    await changePower(300);
    await read(300,[0,0,5],"selecting one indeterminate member of a mixed-power cabinet is impossible");
    await changePower(150);
    const withoutHardware=site.points.map(p=>({evseKey:p.evseKey,powerKW:p.powerKW,connector:p.connector}));
    await setPoints(withoutHardware);await read(300,[0,0,4],"a pre-upgrade inventory carries no cabinet evidence");
    await setPoints(site.points);
    await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2::timestamptz-interval '49 hours' WHERE provider_id=$1",[peer,now]);
    await read(300,[0,0,4],"a missing current second-source receipt blocks the match");
    await pool.query("UPDATE nextstop.german_geographic_catalogues SET fetched_at=$2 WHERE provider_id=$1",[peer,now]);
    await pool.query("INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate) SELECT $1,'competing-shell',$2,coordinate FROM nextstop.normalized_charging_locations WHERE projection_id=$3 AND location_id=$4",
      [peer,[operator],projectionId,locationId]);
    await read(150,[0,0,8],"a nearby incomplete Shell location prevents a site aggregate");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='competing-shell'",[peer]);
    const duplicate=randomUUID(), record={...locations[0]!.sourceReference,sourceRecordId:"1999999",contentHash:"e".repeat(64)};
    await writer.writeObservations(projectionId,[{rawPayload:{},location:{...locations[0]!,id:duplicate,sourceReference:record,
      coordinate:{latitude:51,longitude:10},chargingPoints:[{...point,id:randomUUID(),sourceReference:record}]}}]);
    await read(300,[0,0,4],"a different register installation claims the same cabinet");
    await pool.query("DELETE FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2",[projectionId,duplicate]);
    const quarantine = (key: string) => writer.writeQuarantines(projectionId,[{providerId:registerId,
      summary:{rowNumber:1,sourceRecordId:"1999997",issueCodes:["invalid_charging_point_1"]},
      rawPayload:{Betreiber:operator,Breitengrad:"52,4",Längengrad:"12,7","EVSE-ID1":key}}]);
    const clearQuarantine = () => pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1",[projectionId]);
    await quarantine("ID: 49-02-9999-04");
    await read(300,[1,3,0],"unrelated distant Shell quarantines do not block the matched site");
    await clearQuarantine();
    await quarantine("ID: 49-02-9999-04 / ID:49-02-3140-01");
    await read(300,[0,0,4],"a rejected row mentions one of this site's cabinets outside the search area");
    await clearQuarantine();
    await setPoints(site.points.map(p=>({...p,powerKW:p.powerKW===150?300:150})));
    await read(300,[0,0,4],"the national site's unchanged power histogram cannot mask ratings swapped between physical cabinets");
    await setPoints(site.points);
    await read(300,[1,3,0],"a restored full matching inventory is usable again");
    const identity=await pool.query<{count: number}>("SELECT count(canonical_evse_identity)::int AS count FROM nextstop.normalized_charging_points WHERE projection_id=$1",[projectionId]);
    assert.equal(identity.rows[0]?.count,0,"no individual register-slot pairing was stored");
  } finally {
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE (provider_id=$1 AND location_id='competing-shell') OR (provider_id=$2 AND location_id=$3)",[peer,eco,site.locationId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2",[eco,site.locationId]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[[eco,peer]]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1::uuid[])",[[snapshot,peerSnapshot]]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
