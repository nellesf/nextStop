import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { publishSiteStatus } from "../../src/jobs/site-status.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { eroundDirectoryParameter, viaFreiWorkerSiteSQL } from "../../src/persistence/viafrei-targets.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import {
  replaceGermanSiteInventories,
  reconcileUnlocatedIssuer,
} from "../../src/persistence/german-site-inventory-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import publicSites from "../fixtures/viafrei/edri-geographic-sites.json" with { type: "json" };
import unlocated from "../fixtures/mobilithek/unlocated-eon-drive.json" with { type: "json" };

const operator = "E.ON Drive Infrastructure GmbH";
const eco = "ionity_ecomovement";
const point = "ST_SetSRID(ST_MakePoint(13.277195,52.501791),4326)::geography";
const fixtures = publicSites.observations;
function provider(city: keyof typeof fixtures, now: Date, smallerBerlinReport = false): ViaFreiClient {
  const rows = fixtures[city].map(row => smallerBerlinReport && row.siteId === "1929" && row.status
    ? {...row, connectors:[{type:"CCS2",powerKw:300,count:1}],status:{...row.status,total:1,free:0,occupied:1}}
    : row);
  return new ViaFreiClient(
    (_url, options) => {
      assert.ok(typeof options?.body === "string");
      const rpc = JSON.parse(options.body) as {
        id: number;
        method: string;
        params?: { arguments: { limit: number; lat: number; lon: number } };
      };
      if (rpc.method === "initialize")
        return Promise.resolve(
          Response.json(
            { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } },
            { headers: { "mcp-session-id": "geo-test" } },
          ),
        );
      if (rpc.method === "notifications/initialized")
        return Promise.resolve(new Response(null, { status: 202 }));
      const selected =
        rpc.params?.arguments.limit === 1 ? rows.filter(r => !r.fromRegister &&
          r.lat === rpc.params!.arguments.lat && r.lon === rpc.params!.arguments.lon) : rows;
      const result = {
        attribution: publicSites.attribution,
        license: "CC0 1.0, LICENSE_FREE_USE_OPEN_DATA",
        radiusKm: 1,
        sites: selected,
      };
      const metadata = {
        attribution: result.attribution,
        license: result.license,
        sources: ["afir_edri_dyn", "afir_edri_stat"],
        registerSources: ["afir_edri_dyn", "afir_edri_stat"],
        licenses: { afir_edri_dyn: "LICENSE_FREE_USE_OPEN_DATA", afir_edri_stat: "CC0 1.0" },
      };
      return Promise.resolve(
        Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: result, _meta: metadata } }),
      );
    },
    () => now,
  );
}

async function verifyAvusReceipt(pool: Pool, projectionId: string, campusId: string, now: Date) {
  const jobs: SiteStatusTask[] = [];
  const api = new PostgresCandidateAvailability(pool, {
    enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
  });
  const context = { projectionId, candidateKind: "campus", minimumPowerKW: 300, nonce: randomUUID(),
    expiresAt: +now + 3_600_000, germanStatusPolicy: "lastReported" } as const;
  const selection = [{ id: campusId, operatorNames: [operator] }];
  const counts = async (reader = api) => {
    const result = await reader.read(context, selection, now);
    const value = result.candidates[0]!.availability;
    return [value.knownAvailable, value.knownUnavailable, value.unknown];
  };
  assert.deepEqual(await counts(), [0, 0, 2]);
  assert.deepEqual(jobs.map(job => job.providerId), ["viafrei"]);
  const job = jobs[0]!;
  try {
    await publishSiteStatus(pool, job, {
      viaFrei: provider("Berlin", now),
      german: { read: () => assert.fail() }, swiss: { readTargeted: () => assert.fail() },
    }, error => { throw error; }, () => now);
    assert.deepEqual(await counts(), [2, 0, 0], "AVUS can use a fresh site report with retained neighbourhood evidence");
    assert.deepEqual(await counts(new PostgresCandidateAvailability(pool)), [0, 0, 2],
      "the legacy snapshot reader still requires current catalogues");
    await pool.query(`UPDATE nextstop.site_status_receipts
      SET payload=jsonb_set(payload,'{observation,stale}','true') WHERE receipt_key=$1`, [job.receiptKey]);
    assert.deepEqual(await counts(), [0, 0, 2], "a stale publisher report cannot count");
    await pool.query(`UPDATE nextstop.site_status_receipts
      SET payload=jsonb_set(jsonb_set(payload,'{observation,stale}','false'),'{observation,geographicSite,latitude}','52.51')
      WHERE receipt_key=$1`, [job.receiptKey]);
    assert.deepEqual(await counts(), [0, 0, 2], "an unflagged report still needs the correct pin");
    assert.equal(jobs.length, 1);
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=$1", [job.receiptKey]);
  }
}

/** Production register rows and neutral ViaFrei site replies captured 10 December 2026. */
export async function verifyViaFreiGeographicSite(pool: Pool): Promise<void> {
  const now = new Date("2026-12-10T07:15:00Z"),
    time = now.toISOString(),
    hash = "8".repeat(64),
    register = bundesnetzagenturDescriptor.id;
  const snapshots = [randomUUID(), randomUUID()];
  const client = await pool.connect();
  let projectionId: string | undefined;
  try {
    for (const [i, supply] of [eco, "chargecloud"].entries())
      await pool.query(
        `INSERT INTO nextstop.availability_snapshots
    (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at) VALUES($1,$2,$3,$4,$4,$4,'active',$4)`,
        [snapshots[i], supply, hash, now],
      );
    const catalogue = new GermanSiteCatalogue(eco, time);
    catalogue.add(unlocated, time);
    const claim = catalogue.reconciliation().geographicClaims[0]!;
    assert.equal(claim.issuerEvidence?.legalName, "E.ON Drive GmbH");
    await replaceGermanSiteInventories(client, eco, [], [claim], now);
    await replaceGermanSiteInventories(client, "chargecloud", [], [], now);
    const records = readBundesnetzagenturCSV({
      filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/edri-geographic.csv", import.meta.url)),
      fetchedAt: time,
      observedAt: time,
    });
    const published = await importStaticProjection(
      pool,
      [{ providerId: register, datasetHash: hash, observedAt: time, records }],
      [],
      () => now,
    );
    projectionId = published.projectionId;
    const api = new PostgresCandidateAvailability(pool);
    async function getCity(city: keyof typeof fixtures, installation: string, smallerBerlinReport = false) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT c.campus_id AS id FROM nextstop.charging_campus_projection c
      JOIN nextstop.normalized_charging_locations l ON l.projection_id=c.projection_id AND l.location_id=ANY(c.member_location_ids)
      WHERE c.projection_id=$1 AND l.source_reference->>'sourceRecordId'=$2`,
        [projectionId, installation],
      );
      assert.equal(rows.length, 1);
      const read = () =>
        api.read(
          {
            projectionId: published.projectionId,
            candidateKind: "campus",
            minimumPowerKW: 150,
            germanStatusPolicy: "lastReported",
            expiresAt: +now + 3_600_000,
          },
          [{ id: rows[0]!.id, operatorNames: [operator] }],
          now,
        );
      for (const anchor of (await read()).refreshSiteIds ?? [])
        await refreshViaFreiSite(
          pool,
          { projectionId: published.projectionId, anchorLocationId: anchor },
          provider(city, now, smallerBerlinReport),
          () => now,
        );
      return read;
    }
    const subset = await getCity("Berlin", "1134814", true);
    const partial = (await subset()).candidates[0]!.availability;
    assert.deepEqual([partial.total,partial.knownAvailable,partial.knownUnavailable,partial.unknown], [2,0,1,1],
      "one occupied publisher EVSE leaves the other registered outlet unknown");
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=observation-'partialRegister' WHERE projection_id=$1`,[projectionId]);
    assert.equal((await subset()).candidates[0]!.availability.unknown,2,"a smaller count alone is not a subset proof");
    await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1", [projectionId]);
    const berlin = await getCity("Berlin", "1134814");
    const counts = async () => {
      const v = (await berlin()).candidates[0]!.availability;
      return [v.knownAvailable, v.knownUnavailable, v.unknown];
    };
    assert.deepEqual(await counts(), [2, 0, 0]);
    await verifyAvusReceipt(pool, projectionId, (await berlin()).candidates[0]!.id,
      new Date(+now + 72 * 3_600_000));
    // A site with a different postcode needs an explicit proof and a tighter pin check on every read.
    const mapped = await pool.query<{address: Record<string,string>}>(
      `SELECT address FROM nextstop.normalized_charging_locations WHERE projection_id=$1
        AND source_reference->>'sourceRecordId'='1134814'`, [projectionId]);
    const address = mapped.rows[0]!.address;
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET address=$2
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'='1134814'`,
      [projectionId, {...address,houseNumber:"2",postalCode:"14050"}]);
    assert.deepEqual(await counts(), [0,0,2], "a previous numberless match cannot identify a numbered site");
    const setEvidence = async (meters:number, extra:number) => {
      await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=observation || jsonb_build_object(
        'geographicSite',jsonb_build_object('longitude',ST_X(pin::geometry),'latitude',ST_Y(pin::geometry)),
        'geographicPostcode','14055','accessoryPowerKW',$3::int)
        FROM (SELECT ST_Project(${point},$2::float8,radians(90)) AS pin) source
        WHERE projection_id=$1 AND observation ? 'geographicSite'`, [projectionId,meters,extra]);
    };
    await setEvidence(9,50);
    assert.deepEqual(await counts(), [2,0,0]);
    await setEvidence(9,150);
    assert.deepEqual(await counts(), [0,0,2], "the additional connector reaches this threshold");
    await setEvidence(11,50);
    assert.deepEqual(await counts(), [0,0,2], "a source 11 m away cannot bridge a different postcode");
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET address=$2
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'='1134814'`, [projectionId,address]);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=observation-'geographicPostcode'-'accessoryPowerKW'
      WHERE projection_id=$1`, [projectionId]);
    assert.deepEqual(await counts(), [2,0,0]);
    for (const [city, id] of [
      ["Bremen", "1152181"],
      ["Hamburg", "1132581"],
      ["Münster", "1049528"],
    ] as const) {
      const read = await getCity(city, id);
      const v = (await read()).candidates[0]!.availability;
      assert.ok(v.total >= 2);
      assert.equal(v.unknown, v.total, city);
    }
    const east = await getCity("Hamburg", "1132577");
    const eastAvailability = async () => (await east()).candidates[0]!.availability;
    assert.equal((await eastAvailability()).knownAvailable, 4, "the two westbound register pins are 221 and 233 m away");
    const westId = "1049522";
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET active=false
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`, [projectionId, westId]);
    assert.equal((await eastAvailability()).unknown, 4, "every grouped register pin must still exist in the active inventory");
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET active=true,operator_name='Unrelated test operator'
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`, [projectionId, westId]);
    assert.equal((await eastAvailability()).unknown, 4, "coordinates alone do not identify the registered operator");
    await pool.query(`UPDATE nextstop.normalized_charging_locations SET operator_name=$3
      WHERE projection_id=$1 AND source_reference->>'sourceRecordId'=$2`, [projectionId, westId, operator]);
    await pool.query(`INSERT INTO nextstop.provider_quarantine(projection_id,provider_id,row_number,source_record_id,issue_codes,raw_payload)
      VALUES ($1,$2,998,'disputed-west',ARRAY['fixture'],$3::jsonb)`, [projectionId, register, JSON.stringify({
        Betreiber:operator,Breitengrad:"53,423998",Längengrad:"9,962849","Ladeeinrichtungs-ID":"disputed-west"
      })]);
    assert.equal((await eastAvailability()).unknown, 4, "an unresolved register claim at a grouped pin blocks its use");
    await pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1 AND row_number=998", [projectionId]);
    assert.equal((await eastAvailability()).knownAvailable, 4);
    await pool.query(
      "UPDATE nextstop.german_site_claims SET issuer_evidence=NULL WHERE provider_id=$1 AND location_id=$2",
      [eco, claim.locationId],
    );
    assert.deepEqual(await counts(), [0, 0, 2], "an ambiguous E.ON Drive name alone remains unresolved");
    const input = {
      locationId: claim.locationId,
      record: unlocated,
      expectedCatalogueFetchedAt: now,
      fetchedAt: new Date(+now + 30_000),
    };
    assert.equal(
      await reconcileUnlocatedIssuer(client, { ...input, expectedCatalogueFetchedAt: new Date(+now - 1000) }),
      false,
    );
    assert.equal(await reconcileUnlocatedIssuer(client, { ...input, locationId: "12345" }), false);
    assert.equal(
      await reconcileUnlocatedIssuer(client, {
        ...input,
        record: { ...unlocated, last_updated: input.fetchedAt.toISOString() },
      }),
      false,
    );
    assert.equal(await reconcileUnlocatedIssuer(client, input), true);
    assert.equal(await reconcileUnlocatedIssuer(client, input), true);
    assert.deepEqual(await counts(), [2, 0, 0]);
    await pool.query(
      "UPDATE nextstop.german_site_claims SET issuer_evidence=jsonb_set(issuer_evidence,'{sourceHash}',to_jsonb('different'::text)) WHERE provider_id=$1 AND location_id=$2",
      [eco, claim.locationId],
    );
    assert.equal(
      await reconcileUnlocatedIssuer(client, input),
      false,
      "another proof cannot overwrite this receipt",
    );
    await replaceGermanSiteInventories(client, eco, [], [claim], now);
    await pool.query(
      "UPDATE nextstop.german_geographic_catalogues SET fetched_at=fetched_at-interval '1 second' WHERE provider_id=$1",
      [eco],
    );
    assert.deepEqual(
      await counts(),
      [0, 0, 2],
      "an outdated receipt invalidates the previously verified operator",
    );
    await replaceGermanSiteInventories(client, eco, [], [claim], now);
    await pool.query(
      `INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
    VALUES($1,'rival',ARRAY['E.ON Drive'],ST_Project(${point},190,radians(90)))`,
      [eco],
    );
    assert.deepEqual(
      await counts(),
      [0, 0, 2],
      "another nearby plausible source owner withdraws the cached reading",
    );
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='rival'", [
      eco,
    ]);
    await pool.query(
      `UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{geographicSite}',
      jsonb_build_object('longitude',ST_X(pin::geometry),'latitude',ST_Y(pin::geometry)))
      FROM (SELECT ST_Project(${point},45,radians(90)) AS pin) source
      WHERE projection_id=$1 AND observation ? 'geographicSite'`,
      [projectionId],
    );
    assert.deepEqual(await counts(), [2, 0, 0]);
    await pool.query(
      `INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES($1,'rival',ARRAY['E.ON Drive'],ST_Project(${point},230,radians(90)))`,
      [eco],
    );
    assert.deepEqual(
      await counts(),
      [0, 0, 2],
      "a rival 230 m from the official pin but 185 m from the source pin revokes the count",
    );
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='rival'", [
      eco,
    ]);
    await pool.query(
      `UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{geographicSite}',
      jsonb_build_object('longitude',ST_X(pin::geometry),'latitude',ST_Y(pin::geometry)))
      FROM (SELECT ST_Project(${point},51,radians(90)) AS pin) source
      WHERE projection_id=$1 AND observation ? 'geographicSite'`,
      [projectionId],
    );
    assert.deepEqual(await counts(), [0, 0, 2], "a 51 m separation cannot support a cached match");
    await pool.query(
      `UPDATE nextstop.viafrei_site_cache SET observation=jsonb_set(observation,'{geographicSite}',
      '{"longitude":13.277195,"latitude":52.501791}'::jsonb) WHERE projection_id=$1 AND observation ? 'geographicSite'`,
      [projectionId],
    );
    assert.deepEqual(await counts(), [2, 0, 0]);
    const other = randomUUID();
    await pool.query(
      `INSERT INTO nextstop.normalized_charging_locations(projection_id,location_id,name,operator_name,coordinate,address,active,source_reference)
    SELECT projection_id,$2,'another site',operator_name,ST_Project(coordinate,190,radians(0)),address,true,source_reference
    FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND source_reference->>'sourceRecordId'='1134814'`,
      [projectionId, other],
    );
    assert.deepEqual(
      await counts(),
      [0, 0, 2],
      "another register site within 200 m revokes the existing observation",
    );
    await pool.query(
      "DELETE FROM nextstop.normalized_charging_locations WHERE projection_id=$1 AND location_id=$2",
      [projectionId, other],
    );
    await pool.query(
      `INSERT INTO nextstop.provider_quarantine(projection_id,row_number,source_record_id,issue_codes,raw_payload,provider_id)
    VALUES($1,999,'claimed',ARRAY['invalid'], $2,$3)`,
      [projectionId, { Betreiber: operator, Breitengrad: "52,50180", Längengrad: "13,27719" }, register],
    );
    assert.deepEqual(await counts(), [0, 0, 2], "an unparsed local register site rules out this match");
    await pool.query("DELETE FROM nextstop.provider_quarantine WHERE projection_id=$1 AND row_number=999", [
      projectionId,
    ]);
    assert.deepEqual(await counts(), [2, 0, 0]);
    await pool.query(
      `UPDATE nextstop.viafrei_site_cache SET observation=observation-'geographicSite' WHERE projection_id=$1`,
      [projectionId],
    );
    assert.deepEqual(await counts(), [0, 0, 2], "older cache entries lack the source coordinate");
    const { rows: lew } = await pool.query<{ id: string }>(
      `UPDATE nextstop.normalized_charging_locations
      SET operator_name='LEW Natur GmbH' WHERE projection_id=$1 AND source_reference->>'sourceRecordId'='1134814'
      RETURNING location_id AS id`,
      [projectionId],
    );
    const work = await pool.query(viaFreiWorkerSiteSQL, [
      projectionId,
      lew[0]!.id,
      eroundDirectoryParameter,
      now,
    ]);
    assert.equal(
      work.rowCount,
      0,
      "a directory that requires the full street address never triggers a useless live fetch",
    );
  } finally {
    client.release();
    if (projectionId) {
      await pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1", [projectionId]);
      await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
    }
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)", [
      [eco, "chargecloud"],
    ]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [
      [eco, "chargecloud"],
    ]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)", [snapshots]);
  }
}
