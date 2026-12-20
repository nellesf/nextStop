import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { digest } from "../../src/providers/mobilithek/observations.js";
import { records, register, registerTime, operator, site, fetchedAt } from "../fixtures/merklingen.js";

export async function verifyMerklingen(pool: Pool): Promise<void> {
  const now = new Date("2026-12-20T17:23:00Z");
  const jobs: SiteStatusTask[] = [];
  const client = await pool.connect();
  try {
    await replaceGermanSiteInventories(client,site.providerId,[site],[],new Date(fetchedAt));
  } finally { client.release(); }
  const {projectionId} = await importStaticProjection(pool, [{
    providerId:register,datasetHash:digest(records),observedAt:registerTime,
    records:records.map(observation=>({kind:"observation" as const,observation})),
  }],[],()=>now);
  try {
    const {rows} = await pool.query(`SELECT maximum_power_kw AS kw,count(*)::int AS n,
      count(source_reference->'operatorSitePower')::int AS corrected,count(provider_evse_key)::int AS mapped
      FROM nextstop.normalized_charging_points WHERE projection_id=$1 GROUP BY 1 ORDER BY 1`,[projectionId]);
    assert.deepEqual(rows,[{kw:350,n:16,corrected:0,mapped:0},{kw:400,n:8,corrected:8,mapped:0}]);
    const secret = "merklingen-integration-test-key-32-bytes";
    const codec = new AvailabilityContextCodec(secret);
    const search = new PostGISCandidateSearch(pool,new SignedPaginationCodec(secret),()=>now,codec);
    const availability = new PostgresCandidateAvailability(pool, {
      enqueueSite: task=>{ jobs.push(task); return Promise.resolve(true); },
    });
    // Deliberately unequal fractions of free points in the two groups.
    const readings: NormalizedAvailabilityObservation[] = site.points.map(({evseKey},i)=>({
      providerEVSEKey:evseKey,nativeIdentity:evseKey,observedAt:now.toISOString(),
      state:i<4 || (i>=16 && i<21) ? "available":"occupied",
      sourceReference:{providerId:site.providerId,sourceRecordId:evseKey,contentHash:site.contentHash,
        qualityTier:"operator",observedAt:now.toISOString(),fetchedAt:now.toISOString()},
    }));
    for (const [minimumPowerKW,total,free] of [[250,24,9],[300,24,9],[400,8,5]] as const) {
      const result = await search.search({requestId:randomUUID(),
        route:{type:"LineString",coordinates:[[10.095,48.462],[9.757,48.512],[9.645,48.552]]},
        criteria:{distanceRangeMeters:{minimum:15000,maximum:50000},minimumChargingPoints:4,minimumPowerKW,foodChain:null}});
      assert.equal(result.candidates.length,1);
      const candidate = result.candidates[0]!;
      assert.equal(candidate.chargingPoints,total);
      assert.ok(result.reportedAvailabilityContext);
      const context=codec.decode(result.reportedAvailabilityContext,now);
      const poll=()=>availability.read(context,[{id:candidate.id,operatorNames:[operator]}],now);
      const before=jobs.length;
      await poll();
      assert.equal(jobs.length,before+1);
      const task=jobs.at(-1)!;
      await publishSiteStatus(pool,task,{
        german:{
          discover:()=>Promise.resolve({
            siteInventories:[site],geographicClaims:[],fetchedAt:now.toISOString(),
            sourceRevisions:{enbw:fetchedAt,chargecloud:fetchedAt,ionity_ecomovement:fetchedAt,ewe_go:fetchedAt,tesla_de:fetchedAt},
            observations:()=>Promise.resolve(readings),
          }),
          read:(provider,id)=>{
            assert.deepEqual([provider,id],[site.providerId,site.locationId]);
            return Promise.resolve(readings);
          },
        },
        swiss:{readTargeted:()=>assert.fail()},viaFrei:{read:()=>assert.fail()},
      },error=>{throw error;},()=>now);
      const counts=(await poll()).candidates[0]!.availability;
      assert.deepEqual([counts.total,counts.knownAvailable,counts.knownUnavailable,counts.unknown],[total,free,total-free,0]);
      assert.equal(jobs.length,before+1);
    }
  } finally {
    await pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",[records.map(r=>r.location.id)]);
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)",[jobs.map(j=>j.receiptKey)]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1",[site.providerId]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1",[site.providerId]);
  }
}
