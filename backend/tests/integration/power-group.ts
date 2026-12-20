import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import type { SiteStatusTask } from "../../src/application/site-status-task.js";
import { importStaticProjection, type StaticProviderRecordResult } from "../../src/application/static-projection-importer.js";
import type { SearchRequest } from "../../src/domain/candidate-search.js";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { stableId } from "../../src/domain/stable-id.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

const register = bundesnetzagenturDescriptor.id;
const operator = "EnBW mobility+ AG und Co.KG";
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)", chademo = "DC CHAdeMO", ac = "AC Typ 2 Steckdose";
const asOf = "2026-12-18T15:20:40.435Z", now = new Date("2026-12-19T07:00:00Z");
const base = { observedAt: "2026-12-17T23:00:53Z", fetchedAt: asOf };
const url = "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/";
const point = (key: number, powerKW = 300, connector = ccs) => ({ evseKey: "DEEBWE" + key, powerKW, connector });

// EnBW and Eco-Movement inventories captured on 18 December 2026. Neither
// EnBW site at Eifel is geographically unique without the paired-site proof.
function eifel(enbw: boolean, east: boolean): GermanSiteInventory {
  const town = { postalCode: "54533", city: "Niederöfflingen" };
  if (enbw) {
    const locationId = east ? "310890" : "310900", prefix = east ? 9050580 : 9050600;
    return {
      ...base, ...town, providerId: "enbw", locationId, nativeSiteId: east ? "800000417" : "800000101",
      operatorName: "ENBW", sourceUrl: url + locationId,
      address: east ? "A1, Raststätte Eifel Ost 1" : "BAB1, Autobahnraststätte Eifel West",
      latitude: east ? 50.07014 : 50.068478, longitude: east ? 6.880988 : 6.880325,
      contentHash: east ? "752bac86f30ac2dadc81de62274b029119741596a961a8160ce03935a2a02242"
        : "53d9c2b0277967bc877a4307d1380d8feed0bc04500d1789576e46ec56586b66",
      points: [point(prefix+1,43,ac),point(prefix+2,50,chademo),point(prefix+3,50),
        point(prefix+11),point(prefix+12),point(prefix+13,50,chademo)],
    };
  }
  const locationId = east ? "321028" : "321535";
  return {
    ...base, ...town, providerId: "ionity_ecomovement", locationId, nativeSiteId: east ? "IONITY-118" : "IONITY-119",
    operatorName: "IONITY", sourceUrl: url + locationId, address: east ? "A1 BAB A48 Eifel" : "An der BAB A1",
    latitude: east ? 50.070186 : 50.068492, longitude: east ? 6.880905 : 6.880212,
    contentHash: east ? "a1816765f149ad1613bdc44999e929158bf29912f7b73544a784bbf148a68d96"
      : "c2b8a5579f9e463122b3ba255517bdb4e4d2924078683791b34a8da3ba23dc2a",
    points: Array.from({ length: 6 }, (_, index) => ({
      evseKey: "DEIOYE" + ((east ? 211601 : 211701) + index), powerKW: 350, connector: ccs,
    })),
  };
}
const eastSite = eifel(true, true), westSite = eifel(true, false);
const hildesheim: GermanSiteInventory = {
  ...base, providerId: "enbw", locationId: "309683", nativeSiteId: "800006786", operatorName: "ENBW",
  postalCode: "31135", city: "Hildesheim", address: "Albert-Einstein-Straße 12",
  latitude: 52.15948, longitude: 9.99422, geographicUnique: true, sourceUrl: url + "309683",
  contentHash: "01e38c248553510096cda6e2fdf1ba59714dbd2a92cc533f5537c17dff850a94",
  points: Array.from({ length: 8 }, (_, index) => {
    const prefix = 9065710 + index * 10;
    return index === 0 || index === 7
      ? [point(prefix+1),point(prefix+2,50,chademo),point(prefix+3),point(prefix+4,22,ac)]
      : [point(prefix+1),point(prefix+2)];
  }).flat(),
};

// The register has house number 14 at the same pin. Two of its 16 CCS points
// have an additional CHAdeMO connector, and two separate AC points sit below 50.
function hildesheimRecords(): StaticProviderRecordResult[] {
  return Array.from({ length: 8 }, (_, index) => {
    const sourceRecordId = String(1027633 + index);
    const address = { street: "Albert-Einstein-Straße", houseNumber: "14", city: "Hildesheim", postalCode: "31135" };
    const ports = [[ccs], [ccs]];
    if (index >= 6) {
      ports[index - 6]!.push(chademo);
      ports.push([ac]);
    }
    const sourceReference = { providerId: register, sourceRecordId, qualityTier: "authority" as const,
      observedAt: asOf, fetchedAt: asOf,
      contentHash: createHash("sha256").update(JSON.stringify([sourceRecordId,address,ports])).digest("hex") };
    return { kind: "observation", observation: { rawPayload: {}, location: {
      id: stableId("charging-location", [register,sourceRecordId]), name: operator, operatorName: operator, active: true,
      coordinate: { latitude: 52.15948, longitude: 9.99422 }, address, sourceReference,
      chargingPoints: ports.map((standards, i) => {
        const maximumPowerKW = standards.includes(ac) ? 22 : 300;
        return { id: stableId("charging-point", [register,sourceRecordId,String(i + 1)]),
          identityDecision: "unresolved", maximumPowerKW, sourceReference,
          connectors: standards.map(sourceValue => ({ sourceValue, maximumPowerKW })),
          availability: { state: "unknown", isLive: false },
        };
      }),
    } } };
  });
}

export async function verifyPowerGroup(pool: Pool): Promise<void> {
  const records = hildesheimRecords();
  for await (const record of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/eifel.csv", import.meta.url)),
    observedAt: asOf, fetchedAt: asOf,
  })) records.push(record);
  const supplies = ["enbw", "ionity_ecomovement", "chargecloud"] as const;
  const sites = [eastSite, westSite, eifel(false,true), eifel(false,false), hildesheim];
  const jobs: SiteStatusTask[] = [];
  let projectionId: string | undefined;
  try {
    const client = await pool.connect();
    try {
      for (const provider of supplies) {
        const selected = sites.filter(s => s.providerId === provider);
        await replaceGermanSiteInventories(client, provider, selected, selected.map(s => ({
          locationId: s.locationId, operatorNames: [s.operatorName], latitude: s.latitude, longitude: s.longitude,
        })), new Date(asOf));
      }
    } finally { client.release(); }
    const result = await importStaticProjection(pool, [
      { providerId: register, datasetHash: "4".repeat(64), observedAt: asOf, records },
    ], [], () => now);
    projectionId = result.projectionId;
    assert.equal(result.kind, "published");
    assert.equal(result.counts.campusCount, 3);
    const search = new PostGISCandidateSearch(pool,
      new SignedPaginationCodec("integration-test-signing-key-with-at-least-32-bytes"), () => now);
    const availability = new PostgresCandidateAvailability(pool, {
      enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
    });
    const north: SearchRequest["route"]["coordinates"] = [[6.88057, 49.85], [6.88057, 50.3]];
    const city: SearchRequest["route"]["coordinates"] = [[9.65, 52.15948], [10.33, 52.15948]];
    for (const [coordinates, expected, name, total, free] of [
      [north, eastSite, "Eifel Ost", 2, 1], [north.toReversed(), westSite, "Eifel West", 2, 0],
      [city, hildesheim, operator, 16, 13],
    ] as const) {
      const find = (minimumPowerKW: 300 | 50, nearPreferredOperators = false) => search.search({
        requestId: randomUUID(), route: { type: "LineString", coordinates },
        criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 }, minimumChargingPoints: 2,
          minimumPowerKW, nearPreferredOperators },
      });
      const { candidates } = await find(300);
      const preferred = (await find(300, true)).candidates;
      assert.deepEqual(preferred.map(c => c.name), [name]);
      assert.equal(candidates.length, 1);
      const candidate = candidates[0]!;
      assert.equal(candidate.name, name);
      assert.equal(candidate.operatorChargingPoints.find(o => o.name === operator)?.chargingPoints, total);
      const nonce = randomUUID();
      const poll = (minimumPowerKW: 50 | 300, candidateKind: "campus" | "park" = "campus"):
        ReturnType<typeof availability.read> => availability.read({
        projectionId: result.projectionId, candidateKind, minimumPowerKW, nonce,
        germanStatusPolicy: "lastReported", expiresAt: +now + 3_600_000,
      }, [{ id: candidateKind === "park" ? preferred[0]!.id : candidate.id, operatorNames: [operator] }], now);
      const before = jobs.length;
      await poll(300);
      assert.equal(jobs.length, before + 1, name);
      const task = jobs.at(-1)!;
      assert.ok(task.providerId === "enbw", name + " received " + task.providerId);
      assert.equal(task.locationId, expected.locationId, name);
      assert.equal(task.inventoryHash, expected.contentHash, name);
      // Make every low-power cable available. Accidentally including even one
      // of those observations must fail the exact result below.
      let high = 0;
      const points = expected.points.map(({ evseKey, powerKW }) => ({
        providerEVSEKey: evseKey, nativeIdentity: evseKey,
        state: powerKW < 300 || high++ < free ? "available" : "occupied",
        observedAt: now.toISOString(), sourceReference: { providerId: "enbw" },
      }));
      assert.equal(high, total);
      await pool.query("INSERT INTO nextstop.site_status_receipts VALUES ($1,$2,$3)",
        [task.receiptKey, new Date(+now + 60_000), { points }]);
      const counts = (await poll(300)).candidates[0]!.availability;
      assert.deepEqual([counts.total, counts.knownAvailable, counts.knownUnavailable, counts.unknown], [total, free, total - free, 0], name);
      assert.deepEqual((await poll(300, "park")).candidates[0]!.availability, counts, name);
      if (expected === eastSite) {
        // The extra 50 kW cable may share either 300 kW outlet. Neither
        // occupancy nor silence can clear the other outlet's blocked status.
        const sharedKey = "DEEBWE9050593";
        for (const state of ["occupied", undefined]) {
          const changed = points.flatMap(p => p.providerEVSEKey !== sharedKey ? [p] : state ? [{ ...p, state }] : []);
          await pool.query("UPDATE nextstop.site_status_receipts SET payload=$2 WHERE receipt_key=$1",
            [task.receiptKey, { points: changed }]);
          const partial = (await poll(300)).candidates[0]!.availability;
          assert.deepEqual([partial.total, partial.knownAvailable, partial.knownUnavailable, partial.unknown],
            [2,0,1,1], "CHAdeMO " + (state ?? "unreported"));
        }
        await pool.query("UPDATE nextstop.site_status_receipts SET payload=$2 WHERE receipt_key=$1", [task.receiptKey, { points }]);
      }
      assert.equal(jobs.length, before + 1, name);
      if (expected !== hildesheim) {
        const low = (await find(50)).candidates[0]!;
        assert.equal(low.id, candidate.id);
        assert.equal(low.operatorChargingPoints.find(o => o.name === operator)?.chargingPoints, 3);
        const unverified = (await poll(50)).candidates[0]!.availability;
        assert.deepEqual([unverified.total,unverified.unknown], [3,3], name + " has no complete 50 kW group");
      }
    }
  } finally {
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    if (projectionId) await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=ANY($1)", [supplies]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)", [supplies]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [supplies]);
  }
}
