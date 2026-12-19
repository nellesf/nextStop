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
import { circleKCCS, circleKCHAdeMO } from "../../src/providers/mobilithek/circle-k-cabinets.js";

// An der Leibi 1, Nersingen. Public equipment from 19 December 2026, synthetic statuses.
const timestamp = "2026-12-19T17:21:00.000Z", now = new Date(timestamp);
const register = bundesnetzagenturDescriptor.id, operator = "Circle K Deutschland GmbH";
const key = (suffix: string) => "DECKEEXD040352" + suffix;
const cabinets = [
  { id: "42288", ccs: ["011", "012"] },
  { id: "42289", ccs: ["021", "022"] },
  { id: "42290", ccs: ["031", "033"], alternate: "032" },
  { id: "42291", ccs: ["041", "043"], alternate: "042" },
  { id: "42292", ccs: ["052"] },
];
const site: GermanSiteInventory = {
  providerId: "ionity_ecomovement", locationId: "317218", nativeSiteId: "Spirii-32590", operatorName: "Circle K",
  postalCode: "89278", city: "Nersingen", address: "An Der Leibi 1", latitude: 48.416099, longitude: 10.100131,
  observedAt: timestamp, fetchedAt: timestamp, contentHash: "a".repeat(64), sourceUrl: "https://example.test/locations/317218",
  points: cabinets.flatMap(({ id, ccs, alternate }) => ccs.map(suffix => ({
    evseKey: key(suffix), powerKW: 300, circleKCabinet: { id, connector: circleKCCS,
      ...(alternate ? { alternate: { evseKey: key(alternate), powerKW: 100 } } : {}) },
  }))),
};

function registerCabinet(index: number): NormalizedLocationObservation {
  const sourceReference = { providerId: register, sourceRecordId: randomUUID(), qualityTier: "authority" as const,
    observedAt: timestamp, fetchedAt: timestamp, contentHash: "b".repeat(64) };
  return { rawPayload: {}, location: {
    id: randomUUID(), name: operator, operatorName: operator, active: true, sourceReference,
    coordinate: { latitude: 48.416585, longitude: 10.100805 },
    address: { postalCode: "89278", city: "Nersingen", street: "An der Leibi", houseNumber: "1" },
    chargingPoints: [1, 2].map(port => ({
      id: randomUUID(), identityDecision: "unresolved", maximumPowerKW: 300, sourceReference,
      availability: { state: "unknown", isLive: false },
      connectors: [
        ...((index === 3 || index === 4) && port === 1 ? [{ sourceValue: circleKCHAdeMO, maximumPowerKW: 300 }] : []),
        { sourceValue: circleKCCS, maximumPowerKW: 300 },
      ],
    })),
  } };
}

export async function verifyPartialSiteAvailability(pool: Pool): Promise<void> {
  const projectionId = randomUUID(), writer = new ProjectionWriter(pool);
  const records = [1, 2, 3, 4, 5].map(registerCabinet);
  const locations = records.map(row => row.location), parks = buildChargingParkProjection(locations);
  const campuses = buildChargingCampusProjection(locations, parks);
  const jobs: SiteStatusTask[] = [];
  const repository = new PostgresCandidateAvailability(pool, {
    enqueueSite: task => { jobs.push(task); return Promise.resolve(true); },
  });
  const codec = new AvailabilityContextCodec("test-partial-site-availability-key");
  const service = new CandidateAvailability(codec, repository, { signal: () => assert.fail("unexpected bulk request") }, () => now);
  const forget = () => pool.query("DELETE FROM nextstop.verified_site_bindings WHERE anchor_id=ANY($1::uuid[])",
    [locations.map(location => location.id)]);
  const rival = { providerId: site.providerId, locationId: "999999", operatorNames: [site.operatorName],
    latitude: site.latitude + 0.001, longitude: site.longitude };

  async function check(reason: string, path: "discover" | "reuse" | "cold rival" | "warm rival",
    occupied: string[], expected: [number, number, number], missing?: string, offline?: string, minimumPowerKW: 300 | 50 = 300) {
    const request = { context: codec.encode({ nonce: randomUUID(), projectionId, candidateKind: "campus",
      minimumPowerKW, germanStatusPolicy: "lastReported", expiresAt: +now + 3_600_000 }),
    candidates: [{ id: campuses[0]!.id, operatorNames: [operator] }] };
    const before = jobs.length;
    assert.equal((await service.read(request)).refreshPending, true, reason);
    assert.equal(jobs.length, before + 1, reason);
    const task = jobs[before]!;
    assert.equal(task.providerId, "german_nearby", reason);
    // One observation per cable. Both CCS keys on a mixed cabinet refer to the same alternate.
    const readings: NormalizedAvailabilityObservation[] = cabinets
      .flatMap(({ ccs, alternate }) => alternate ? [...ccs, alternate] : ccs)
      .filter(suffix => suffix !== missing)
      .map(suffix => ({
        providerEVSEKey: key(suffix), nativeIdentity: key(suffix), observedAt: timestamp,
        state: occupied.includes(suffix) ? "occupied" : suffix === offline ? "out_of_service" : "available",
        sourceReference: { providerId: site.providerId, sourceRecordId: key(suffix), contentHash: site.contentHash,
          qualityTier: "operator", observedAt: timestamp, fetchedAt: timestamp },
      }));
    await publishSiteStatus(pool, task, {
      german: {
        discover() {
          assert.ok(path === "discover" || path === "cold rival", reason);
          return Promise.resolve({ siteInventories: [site], fetchedAt: timestamp,
            geographicClaims: path === "cold rival" ? [rival] : [],
            sourceRevisions: { enbw: timestamp, ionity_ecomovement: timestamp, chargecloud: timestamp,
              tesla_de: timestamp, ewe_go: timestamp },
            observations(provider, id, digest) {
              assert.equal(path, "discover", reason);
              assert.deepEqual([provider, id, digest], [site.providerId, site.locationId, site.contentHash], reason);
              return Promise.resolve(readings);
            },
          });
        },
        read(provider, id, _signal, digest) {
          assert.equal(path, "reuse", reason);
          assert.deepEqual([provider, id, digest], [site.providerId, site.locationId, site.contentHash], reason);
          return Promise.resolve(readings);
        },
      },
      swiss: { readTargeted: () => assert.fail() }, viaFrei: { read: () => assert.fail() },
    }, error => { throw error; }, () => now);
    const reply = await service.read(request), counts = reply.candidates[0]!.availability;
    assert.equal(reply.refreshPending, false, reason);
    assert.equal(jobs.length, before + 1, reason);
    assert.deepEqual([counts.knownAvailable, counts.knownUnavailable, counts.unknown, counts.total], [...expected, 10], reason);
  }
  try {
    await writer.create({ id: projectionId, sourceDatasetHash: "d".repeat(64), sourceObservedAt: timestamp, builtAt: timestamp,
      coverageStatus: "complete", activeSources: [register], unavailableSources: [] });
    await writer.writeObservations(projectionId, records);
    await writer.writeParks(projectionId, parks);
    await writer.writeCampuses(projectionId, campuses);
    await writer.publish(projectionId, { locationCount: 5, chargingPointCount: 10, parkCount: 1,
      campusCount: 1, quarantineCount: 0, conflictCount: 0 }, timestamp);
    await check("a competing nearby claim blocks discovery", "cold rival", [], [0, 0, 10]);
    await check("the ninth CCS is counted and the unreported tenth stays unknown", "discover", ["011", "021"], [7, 2, 1]);
    await check("the binding reuses equipment but reads new occupancy", "reuse", [], [9, 0, 1]);
    await check("a busy alternate blocks exactly one CCS", "reuse", ["032"], [8, 1, 1]);
    await check("an absent alternate leaves one additional unknown CCS", "reuse", [], [8, 0, 2], "032");
    const client = await pool.connect();
    try {
      await replaceGermanSiteInventories(client, site.providerId, [{ ...site, geographicUnique: true }], [{
        locationId: site.locationId, operatorNames: [site.operatorName], latitude: site.latitude, longitude: site.longitude,
      }], now);
    } finally { client.release(); }
    await check("a disabled 100 kW alternate does not disable a 300 kW CCS outlet", "reuse", [], [9, 0, 1], undefined, "032");
    await check("at 50 kW the contradictory shared outlet is unknown", "reuse", [], [8, 0, 2], undefined, "032", 50);
    await forget();
    await check("a partial retained inventory still needs nearby proof", "discover", ["011", "021"], [7, 2, 1]);
    await check("the partial binding remains reusable with a retained inventory", "reuse", ["052"], [8, 1, 1]);
    await pool.query(`INSERT INTO nextstop.german_site_claims(provider_id,location_id,operator_names,coordinate)
      VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography)`,
    [rival.providerId, rival.locationId, rival.operatorNames, rival.longitude, rival.latitude]);
    await check("a new retained rival blocks the existing binding", "warm rival", [], [0, 0, 10]);
  } finally {
    await forget();
    await pool.query("DELETE FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1)", [jobs.map(job => job.receiptKey)]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id=ANY($2)",
      [site.providerId, [site.locationId, rival.locationId]]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=$1", [site.providerId]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2",
      [site.providerId, site.locationId]);
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projectionId]);
  }
}
