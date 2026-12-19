import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec, CandidateAvailability } from "../../src/application/candidate-availability.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

// Public inventory shapes from the A8 search on 19 December 2026. Occupancy is synthetic.
const timestamp = "2026-12-19T17:21:00.000Z", now = new Date(timestamp);
const register = bundesnetzagenturDescriptor.id;
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)", cha = "DC CHAdeMO", ac = "AC Typ 2 Steckdose";
const cable = (sourceValue: string, maximumPowerKW: number) => ({ sourceValue, maximumPowerKW });
const fastned: GermanSiteInventory = {
  providerId: "ionity_ecomovement", locationId: "323094", nativeSiteId: "Fastned-49041", operatorName: "Fastned",
  postalCode: "89278", city: "Nersingen", address: "An der Leibi 1", latitude: 48.41572, longitude: 10.09919,
  observedAt: timestamp, fetchedAt: timestamp, contentHash: "a".repeat(64), sourceUrl: "https://example.test/locations/323094",
  points: [1,2,3,4].map(n => ({ evseKey: "DEFASE490410" + n, powerKW: 300,
    connectors: n % 2 ? [cable(ccs,300)] : [cable(cha,50),cable(ccs,300)] })),
};
const enbwPoint = (id: number, powerKW = 300, connector = ccs) => ({ evseKey: "DEEBWE" + id, powerKW, connector });
const enbw: GermanSiteInventory = {
  providerId: "enbw", locationId: "310972", nativeSiteId: "800000272", operatorName: "ENBW",
  postalCode: "89081", city: "Ulm", address: "Seligweiler 1", latitude: 48.456818, longitude: 10.029649,
  observedAt: timestamp, fetchedAt: timestamp, contentHash: "b".repeat(64), sourceUrl: "https://example.test/locations/310972",
  points: [enbwPoint(9041761),enbwPoint(9041762),enbwPoint(9041811),enbwPoint(9041812),
    enbwPoint(9041821,150),enbwPoint(9041822,50,cha),enbwPoint(9041823,22,ac),
    enbwPoint(9041831,150),enbwPoint(9041832,50,cha),enbwPoint(9041833,22,ac)],
};

function cabinet(site: GermanSiteInventory, index: number, slower = false): NormalizedLocationObservation {
  const operatorName = site === fastned ? "Fastned Deutschland GmbH & Co. KG" : "EnBW mobility+ AG und Co.KG";
  const sourceReference = { providerId: register, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
    observedAt: timestamp, fetchedAt: timestamp, contentHash: "c".repeat(64) };
  const ports = slower ? [[cable(ccs,150),cable(cha,150)],[cable(ac,22)]] : [[cable(ccs,300)],[cable(ccs,300)]];
  return { rawPayload: {}, location: {
    // Both filters must select the same minimum location UUID for the binding reuse check.
    id: `aa420000-0000-4000-8000-00000000000${index}`, name: operatorName, operatorName, active: true, sourceReference,
    coordinate: { latitude: site === fastned ? fastned.latitude : 48.456817, longitude: site.longitude },
    address: site === fastned ? { postalCode: "89278", city: "Nersingen", street: "An der Leibi", houseNumber: "1" }
      : { postalCode: "89129", city: "Langenau/Seligweiler", street: "Flurstück", houseNumber: "313" },
    chargingPoints: ports.map(connectors => ({ id: randomUUID(), identityDecision: "unresolved", connectors,
      maximumPowerKW: connectors[0]!.maximumPowerKW, sourceReference, availability: { state: "unknown", isLive: false } })),
  } };
}

export async function verifyQualifiedSiteAccessories(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), writer = new ProjectionWriter(pool);
  const slow = cabinet(enbw,5,true);
  const records = [cabinet(fastned,1),cabinet(fastned,2),cabinet(enbw,3),cabinet(enbw,4),slow,cabinet(enbw,6,true)];
  const locations = records.map(r => r.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations,parks);
  const suppliers = ["enbw","ionity_ecomovement","chargecloud"] as const;
  const jobs: SiteStatusTask[] = [];
  const repository = new PostgresCandidateAvailability(pool, { enqueueSite: task => { jobs.push(task); return Promise.resolve(true); } });
  const codec = new AvailabilityContextCodec("test-qualified-site-accessories-key");
  const service = new CandidateAvailability(codec,repository,{ signal: () => assert.fail("unexpected bulk request") },()=>now);
  const forget = () => pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",
    [locations.map(l => l.id)]);
  async function check(site: GermanSiteInventory, reason: string, expected: [number,number,number],
    path: "discover" | "reuse" | "catalogue" = "discover", minimumPowerKW: 300 | 50 = 300, competitor = false) {
    const operator = site.providerId === "enbw" ? slow.location.operatorName : locations[0]!.operatorName;
    const campus = campuses.find(c => c.operators.includes(operator));
    assert.ok(campus);
    const request = { context: codec.encode({ nonce: randomUUID(), projectionId, candidateKind: "campus", minimumPowerKW,
      germanStatusPolicy: "lastReported", expiresAt: +now+3_600_000 }), candidates: [{ id: campus.id, operatorNames: [operator] }] };
    const before = jobs.length;
    assert.equal((await service.read(request)).refreshPending,true,reason);
    const task = jobs.at(-1)!;
    assert.equal(task.providerId,path === "catalogue" ? site.providerId : "german_nearby",reason);
    // Every slow outlet is available. Counting even one would change the expected result.
    const readings = (): Promise<NormalizedAvailabilityObservation[]> => Promise.resolve(site.points.map((p,i) => ({
      providerEVSEKey: p.evseKey, nativeIdentity: p.evseKey,
      state: i === 1 || (path === "reuse" && i === 0) ? "occupied" : "available", observedAt: timestamp,
      sourceReference: { providerId: site.providerId, sourceRecordId: p.evseKey, contentHash: site.contentHash,
        qualityTier: "operator", observedAt: timestamp, fetchedAt: timestamp },
    })));
    await publishSiteStatus(pool,task,{
      german: {
        discover() {
          assert.equal(path,"discover",reason);
          return Promise.resolve({ siteInventories: [site], fetchedAt: timestamp, observations: readings,
            geographicClaims: competitor ? [{ providerId: site.providerId, locationId: "999999",
              operatorNames: [site.operatorName], latitude: site.latitude + 0.001, longitude: site.longitude }] : [],
            sourceRevisions: { enbw: timestamp, ionity_ecomovement: timestamp, chargecloud: timestamp, tesla_de: timestamp, ewe_go: timestamp } });
        },
        read(provider,id,_signal,digest) {
          assert.notEqual(path,"discover",reason);
          assert.deepEqual([provider,id,digest],[site.providerId,site.locationId,site.contentHash],reason);
          return readings();
        },
      },
      swiss: { readTargeted: () => assert.fail() }, viaFrei: { read: () => assert.fail() },
    },error => { throw error; },()=>now);
    const reply = await service.read(request), counts = reply.candidates[0]!.availability;
    assert.equal(reply.refreshPending,false,reason);
    assert.equal(jobs.length,before+1,reason);
    assert.deepEqual([counts.knownAvailable,counts.knownUnavailable,counts.unknown],expected,reason);
  }
  try {
    await writer.create({ id: projectionId, sourceDatasetHash: "d".repeat(64), sourceObservedAt: timestamp, builtAt: timestamp,
      coverageStatus: "complete", activeSources: [register], unavailableSources: [] });
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks);
    await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{ locationCount: 6, chargingPointCount: 12, parkCount: 2,
      campusCount: 2, quarantineCount: 0, conflictCount: 0 },timestamp);
    await check(fastned,"Nersingen counts four CCS EVSEs despite two additional 50 kW cables",[3,1,0]);
    await check(fastned,"a repeated search reuses verified equipment and reads fresh statuses",[2,2,0],"reuse");
    await check(fastned,"an unconfirmed 50 kW plug is relevant at the inclusive 50 kW threshold",[0,0,4],"reuse",50);
    await forget();
    const smaller = { ...fastned, points: [fastned.points[0]!,fastned.points[2]!] };
    await check(smaller,"two ordinary CCS points contribute without assigning either to a specific slot",[1,1,2]);
    await check(smaller,"the next search refreshes only the two actual source points",[0,2,2],"reuse");
    await forget();
    await check(enbw,"Seligweiler crosses the postcode boundary at 0.11 m",[3,1,0]);
    await check(enbw,"the same binding cannot certify the inconsistent 50 kW inventory",[0,0,6],"reuse",50);
    await pool.query("INSERT INTO nextstop.german_geographic_catalogues VALUES ('enbw',$1) ON CONFLICT DO NOTHING",[now]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ('enbw','999999',ARRAY['ENBW'],ST_SetSRID(ST_MakePoint($1,$2),4326)::geography)`,
      [enbw.longitude,enbw.latitude + 0.001]);
    await check(enbw,"a new rival claim invalidates a previously isolated binding",[0,0,4],"reuse");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id='enbw' AND location_id='999999'");
    await forget();
    await check({ ...enbw, latitude: 48.456910 },"a different postcode over 10 m away is insufficient",[0,0,4]);
    await check(enbw,"a competing raw site blocks the postcode exception",[0,0,4],"discover",300,true);
    for (const [powerKW,connector] of [[350,ccs],[300,cha]] as const) {
      const points = [{ evseKey: fastned.points[0]!.evseKey, powerKW, connectors: [cable(connector,powerKW)] },...fastned.points.slice(1)];
      await check({ ...fastned, points },"a different maximum or incompatible main plug blocks anonymous assignment",[0,0,4]);
    }
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity='DEEBWE9999999',identity_decision='exact',
      provider_evse_key='DEEBWE9999999',canonical_evse_identity='DEEBWE9999999' WHERE projection_id=$1 AND charging_point_id=$2`,
    [projectionId,slow.location.chargingPoints[0]!.id]);
    await check(enbw,"a conflicting official ID even below 300 kW defeats the match",[0,0,4]);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET native_identity=NULL,identity_decision='unresolved',
      provider_evse_key=NULL,canonical_evse_identity=NULL WHERE projection_id=$1 AND charging_point_id=$2`,
    [projectionId,slow.location.chargingPoints[0]!.id]);
    // The retained structural catalogue must reach the same decision as local discovery.
    const client = await pool.connect();
    try {
      for (const supplier of suppliers) {
        const sites = [fastned,enbw].filter(s => s.providerId === supplier).map(s => ({ ...s, geographicUnique: true }));
        await replaceGermanSiteInventories(client,supplier,sites,sites.map(s => ({
          locationId: s.locationId, operatorNames: [s.operatorName], latitude: s.latitude, longitude: s.longitude,
        })),now);
      }
    } finally { client.release(); }
    await check(fastned,"Nersingen via the retained equipment catalogue",[3,1,0],"catalogue");
    await check(enbw,"Seligweiler via the retained equipment catalogue",[3,1,0],"catalogue");
  } finally {
    await forget();
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[jobs.map(j => j.receiptKey)]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)",[suppliers]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)",[suppliers]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=ANY($1)",[suppliers]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
