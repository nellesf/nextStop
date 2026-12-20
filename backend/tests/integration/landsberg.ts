import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import { registerCCS } from "../../src/domain/ccs-accessory.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { digest } from "../../src/providers/mobilithek/observations.js";

// Public equipment from the BNetzA register and EnBW via MobiData BW
// (CC BY 4.0), regrouped for the test. The status reports are synthetic.
const register = bundesnetzagenturDescriptor.id;
const operator = "EnBW mobility+ AG und Co.KG";
const time = "2026-12-20T18:11:18.886Z";
const address = { street: "Breslauer Str.", houseNumber: "27", postalCode: "86899", city: "Landsberg am Lech" };
const plug = (kw: number) => kw === 22 ? "AC Typ 2 Steckdose" : registerCCS;
const records: NormalizedLocationObservation[] = [[150,150],[150,150],[150,150,22],[300,300]].map((powers,i) => {
  const sourceRecordId = String(1081123+i);
  const sourceReference = { providerId: register, sourceRecordId, qualityTier: "authority" as const,
    observedAt: time, fetchedAt: time, contentHash: digest({sourceRecordId,powers}) };
  return { rawPayload: {}, location: {
    id: randomUUID(), active: true, sourceReference, name: operator, operatorName: operator, address,
    coordinate: {latitude:48.0497, longitude:10.8565},
    chargingPoints: powers.map(maximumPowerKW => ({
      id: randomUUID(), sourceReference, identityDecision: "unresolved", maximumPowerKW,
      connectors: [{sourceValue:plug(maximumPowerKW),maximumPowerKW}], availability:{state:"unknown",isLive:false},
    })),
  }};
});
const site: GermanSiteInventory = {
  providerId:"enbw", locationId:"310249", nativeSiteId:"800020119", operatorName:"ENBW",
  latitude:48.049095, longitude:10.857009, city:address.city, postalCode:address.postalCode, address:"Breslauer Str 27",
  observedAt:time, fetchedAt:time, geographicUnique:false, contentHash:"f".repeat(64), sourceUrl:"https://example.test/310249",
  points: [[9094411,150],[9094412,150],[9094413,22],[9094681,150],[9094682,150],
    [9094951,300],[9094952,300],[9166421,150],[9166422,150]].map(([id,kw]) => ({
      evseKey:"DEEBWE"+id, powerKW:kw!, connector:plug(kw!),
    })),
};

export async function verifyLandsberg(pool: Pool): Promise<void> {
  const now = new Date(time), jobs: SiteStatusTask[] = [];
  const {projectionId} = await importStaticProjection(pool, [{
    providerId:register, datasetHash:digest(records), observedAt:time,
    records:records.map(observation => ({kind:"observation" as const,observation})),
  }],[],()=>now);
  const api = new PostgresCandidateAvailability(pool, {
    enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
  });
  try {
    const client = await pool.connect();
    try { await replaceGermanSiteInventories(client,site.providerId,[site],[],now); }
    finally { client.release(); }
    const result = await pool.query<{id:string}>(
      "SELECT campus_id AS id FROM nextstop.charging_campus_projection WHERE projection_id=$1",[projectionId]);
    assert.equal(result.rows.length,1);
    const selection = [{id:result.rows[0]!.id,operatorNames:[operator]}];
    const context = {projectionId,candidateKind:"campus",germanStatusPolicy:"lastReported",
      minimumPowerKW:300,expiresAt:+now+3_600_000,nonce:randomUUID()} as const;
    await api.read(context,selection,now);
    const job=jobs[0]!;
    assert.equal(job.providerId,"enbw","the address proof links the site even at 77 m separation");
    const readings: NormalizedAvailabilityObservation[] = site.points.map(({evseKey,powerKW}) => ({
      providerEVSEKey:evseKey,nativeIdentity:evseKey,observedAt:time,state:powerKW===300 ? "available" : "occupied",
      sourceReference:{providerId:site.providerId,sourceRecordId:evseKey,qualityTier:"operator",
        observedAt:time,fetchedAt:time,contentHash:site.contentHash},
    }));
    await publishSiteStatus(pool,job,{
      german:{read:(provider,id)=>{
        assert.deepEqual([provider,id],[site.providerId,site.locationId]);
        return Promise.resolve(readings);
      }}, swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
    },error=>{throw error;},()=>now);
    const counts=(await api.read(context,selection,now)).candidates[0]!.availability;
    assert.deepEqual([counts.total,counts.knownAvailable,counts.unknown],[2,2,0]);
    assert.equal(jobs.length,1);
    await pool.query("UPDATE nextstop.german_site_inventories SET address='Breslauer Str 27a' WHERE provider_id='enbw' AND location_id='310249'");
    const different=(await api.read(context,selection,now)).candidates[0]!.availability;
    assert.equal(different.unknown,2,"a different house number suffix cannot reuse that receipt");
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[jobs.map(job=>job.receiptKey)]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id='enbw'");
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='enbw'");
  }
}
