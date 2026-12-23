import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumChargingPoints, MinimumPowerKW, SearchRequest } from "../../src/domain/candidate-search.js";
import type { GermanSiteInventory, NormalizedAvailabilityObservation } from "../../src/domain/live-provider.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { refreshLiveProvider } from "../../src/jobs/refresh-providers.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { relayBase } from "../../src/providers/mobilithek/sources.js";
import { friedbergAssessment, friedbergInventory, friedbergNeighborObservations, friedbergRegisterObservations } from "./friedberg-capacity-fixture.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const extraSite: GermanSiteInventory = {
  ...friedbergInventory, providerId: "enbw", nativeSiteId: "800001", locationId: "400001",
  sourceUrl: relayBase + "/ocpi/3.0/locations/400001", operatorName: "ENBW", latitude: 49, longitude: 11,
  city: "Teststadt", postalCode: "99999", address: "Teststraße 1", contentHash: digest("enbw expanded"),
  points: [350, 150, 400].map((powerKW, i) => ({ evseKey: "DEEBWE123" + (i + 1), powerKW, connector: ccs })),
};

function station(sourceRecordId: string, longitude: number, latitude: number, operatorName: string,
  points: GermanSiteInventory["points"]): NormalizedLocationObservation {
  const example = friedbergRegisterObservations[0]!.location;
  const sourceReference = { ...example.sourceReference, sourceRecordId, contentHash: digest(sourceRecordId) };
  return {
    rawPayload: { sourceRecordId }, location: {
      ...example, id: randomUUID(), operatorName, name: operatorName,
      coordinate: { longitude, latitude }, address: { city: "Teststadt", postalCode: "99999", street: "Teststraße", houseNumber: "1" },
      sourceReference, chargingPoints: points.map(point => ({
        ...example.chargingPoints[0]!, id: randomUUID(),
        maximumPowerKW: point.powerKW, connectors: [{ sourceValue: ccs, maximumPowerKW: point.powerKW }],
        nativeIdentity: point.evseKey, canonicalEVSEIdentity: point.evseKey, providerEVSEKey: point.evseKey,
        identityDecision: "exact", sourceReference
      }))
    }
  };
}

export async function verifyConfirmedOperatorInventoryProjection(pool: Pool): Promise<void> {
  const time = new Date(friedbergAssessment);
  const now = () => time;
  const key = "test-capacity-versioning-signature-key";
  const codec = new AvailabilityContextCodec(key), pagination = new SignedPaginationCodec(key);
  const demand = new PostGISCandidateSearch(pool, pagination, now, codec);
  const inline = new PostGISCandidateSearch(pool, pagination, now, undefined, "inline");
  const reader = new PostgresCandidateAvailability(pool);
  const others = Array.from({ length: 51 }, (_, i) => station("paging-" + i, 10.64 + i * .006, 48.406, "Paging " + i,
    [0, 1].map(n => ({ evseKey: "DEAAAE" + String(i * 2 + n + 1), powerKW: 350, connector: ccs }))));
  const records = [...friedbergRegisterObservations, ...friedbergNeighborObservations, ...others,
  station("proof-of-additional-capacity", extraSite.longitude, extraSite.latitude, "EnBW mobility+ AG und Co.KG", extraSite.points.slice(0, 2))];
  const dataset = {    
providerId: bundesnetzagenturDescriptor.id, datasetHash: digest("fixed test register: Friedberg, addition and paging"),
    observedAt: records[0]!.location.sourceReference.observedAt, records: records.map(observation => ({ kind: "observation" as const, observation }))  
};
  const build = () => importStaticProjection(pool, [dataset], [], now);
  const send = async (site: GermanSiteInventory, selected: GermanSiteInventory["points"], version: number, withdrawn = false) => {
    const at = now().toISOString();
    const observations: NormalizedAvailabilityObservation[] = selected.map((point, i) => ({
      providerEVSEKey: point.evseKey, nativeIdentity: point.evseKey, state: i === 3 ? "occupied" : "available", observedAt: at,
      sourceReference: {        
providerId: site.providerId, sourceRecordId: point.evseKey, qualityTier: "operator", observedAt: at, fetchedAt: at,
        contentHash: digest([site.providerId, point.evseKey, i, version].join("-"))      
}
    }));
    return refreshLiveProvider(pool, site.providerId, {      
now, inlineLiveRetention: false, downloadGermanFeed: () => Promise.resolve({
        observations, observedAt: at, fetchedAt: at, sha256: digest(site.providerId + "-test-generation-" + version), quarantineCount: 0,
        kind: "snapshot", relayCursorAt: at, siteInventories: withdrawn ? [] : [site],
        ...(site.providerId === "ionity_ecomovement" ? { inventoryScope: "published_DEU_locations" as const } : {})
      })    
});
  };
  const request = (minimumChargingPoints: MinimumChargingPoints = 2, minimumPowerKW: MinimumPowerKW = 300,
    route: "friedberg" | "extra" | "pagination" = "friedberg", food = false): SearchRequest => ({
      requestId: randomUUID(), route: {        
type: "LineString", coordinates: route === "extra" ? [[10.99, 49], [11.01, 49]] :
          route === "pagination" ? [[10.6, 48.406], [10.98, 48.406]] : [[10.951, 48.405], [10.96, 48.408]]      
},
      criteria: { distanceRangeMeters: { minimum: 15000, maximum: 50000 }, minimumChargingPoints, minimumPowerKW, ...(food ? { foodChain: "mcdonalds" } : {}) }
    });
  const food = new FoodPOIProjectionWriter(pool), foodId = randomUUID(), at = now().toISOString();
  await food.create({ id: foodId, sourceDatasetHash: digest(foodId), builtAt: at, fetchedAt: at, sourceObservedAt: at, sourceURLs: ["https://www.openstreetmap.org"] });
  await food.writeRecords(foodId, [{    
osmType: "node", osmId: 12345, chain: "mcdonalds", name: "McDonald's", sourceObservedAt: at, fetchedAt: at,
    geometry: { type: "Point", coordinates: [friedbergInventory.longitude, friedbergInventory.latitude] }, address: {}, matchMethod: "name",
    sourceRecordURL: "https://www.openstreetmap.org/node/12345"  
}]);
  await food.publish(foodId, 1, 0, at);
  const projection = await build();
  assert.equal(projection.kind, "published");
  const baseline = (await demand.search(request(20))).candidates.find(x => x.operators.includes("IONITY GmbH"));
  assert.equal(baseline?.chargingPoints, 20);
  assert.equal(baseline?.operatorChargingPoints.find(o => o.name === "IONITY GmbH")?.chargingPoints, 12);
  assert.equal((await demand.search(request(2, 350, "extra"))).candidates.length, 0);
  await send(friedbergInventory, friedbergInventory.points.slice(0, 4), 1);
  await send(extraSite, extraSite.points, 1);
  const updated = await build();
  assert.equal(updated.kind, "published");
  assert.notEqual(updated.projectionId, projection.projectionId);
  assert.deepEqual(await build(), { kind: "unchanged", projectionId: updated.projectionId });

  const campusRequest = request(12), campusPage = await demand.search(campusRequest);
  const campus = campusPage.candidates.find(x => x.operators.includes("IONITY GmbH"));
  assert.ok(campus && campusPage.reportedAvailabilityContext);
  assert.equal(campus.chargingPoints, 14);
  assert.deepEqual(campus.operatorChargingPoints.map(o => o.chargingPoints).toSorted((a, b) => a - b), [2, 2, 4, 6]);
  assert.equal((await demand.search(request(16))).candidates.some(x => x.operators.includes("IONITY GmbH")), false);
  const readOperator = async (token: string, id: string, names: readonly string[]) =>
    (await reader.read(codec.decode(token, now()), [{ id, operatorNames: names }], now())).candidates[0]!.availability;
  const counts = (a: { total: number; knownAvailable: number; knownUnavailable: number; unknown: number }) =>
    [a.total, a.knownAvailable, a.knownUnavailable, a.unknown];
  assert.deepEqual(counts(await readOperator(campusPage.reportedAvailabilityContext, campus.id, ["IONITY GmbH"])), [6, 3, 1, 2]);
  assert.deepEqual(counts(await readOperator(campusPage.reportedAvailabilityContext, campus.id, campus.operators)), [14, 3, 1, 10]);
  assert.deepEqual(counts((await inline.search(campusRequest)).candidates.find(x => x.id === campus.id)!.availability), [14, 3, 1, 10]);
  const fine = await demand.search(request(6, 300, "friedberg", true));
  const finePark = fine.candidates.find(x => x.operators.includes("IONITY GmbH"));
  assert.ok(finePark && fine.reportedAvailabilityContext);
  assert.equal(finePark.operatorChargingPoints.find(x => x.name === "IONITY GmbH")!.chargingPoints, 6);
  assert.deepEqual(counts(await readOperator(fine.reportedAvailabilityContext, finePark.id, ["IONITY GmbH"])), [6, 3, 1, 2]);

  const plus = await demand.search(request(2, 350, "extra"));
  assert.ok(plus.reportedAvailabilityContext);
  assert.equal(plus.candidates.length, 1);
  assert.equal(plus.candidates[0]!.chargingPoints, 2);
  assert.equal(plus.candidates[0]!.maximumPowerKW, 400);
  assert.deepEqual(counts(await readOperator(plus.reportedAvailabilityContext, plus.candidates[0]!.id, plus.candidates[0]!.operators)), [2, 2, 0, 0]);
  assert.deepEqual(counts((await inline.search(request(2, 350, "extra"))).candidates[0]!.availability), [2, 2, 0, 0]);
  const provenance = await pool.query<{ source: string; authority: string; power: number }>(`SELECT provider_id AS source,
    source_reference->'confirmedOperatorInventory'->>'authorityUrl' AS authority, maximum_power_kw AS power
    FROM nextstop.normalized_charging_points WHERE projection_id=$1 AND provider_evse_key=$2`, [updated.projectionId, extraSite.points[2]!.evseKey]);
  assert.equal(provenance.rows.length, 1); assert.equal(provenance.rows[0]!.source, "enbw");
  assert.match(provenance.rows[0]!.authority, /^https:/u); assert.equal(Number(provenance.rows[0]!.power), 400);

  const paged = request(2, 300, "pagination"), first = await demand.search(paged);
  assert.equal(first.candidates.length, 50); assert.ok(first.nextCursor);
  assert.ok(!first.candidates.some(x => x.id === campus.id));
  const pinnedPage = { ...paged, page: { snapshotToken: first.snapshotToken, cursor: first.nextCursor } };
  assert.equal((await demand.search(pinnedPage)).candidates.find(x => x.id === campus.id)?.chargingPoints, 14);
  time.setSeconds(time.getSeconds() + 30);
  await send(friedbergInventory, [], 2, true);
  const fallback = await build();
  assert.equal(fallback.kind, "published");
  assert.notEqual(fallback.projectionId, updated.projectionId);
  const noProof = (await demand.search(request(20))).candidates.find(x => x.operators.includes("IONITY GmbH"));
  assert.equal(noProof?.chargingPoints, 20);
  assert.equal(noProof?.operatorChargingPoints.find(o => o.name === "IONITY GmbH")?.chargingPoints, 12);
  assert.equal((await demand.search(pinnedPage)).candidates.find(x => x.id === campus.id)?.chargingPoints, 14);
  assert.equal((await readOperator(campusPage.reportedAvailabilityContext, campus.id, ["IONITY GmbH"])).total, 6);

  // Keep the published direct-operator expansion across a register issue
  // only when the complete original evidence and its exact rows survive.
  await pool.query(`INSERT INTO nextstop.german_geographic_catalogues VALUES ('enbw',$1)
    ON CONFLICT (provider_id) DO UPDATE SET fetched_at=excluded.fetched_at`, [time]);
  try {
    time.setTime(Date.parse("2027-01-01T02:00:00Z"));
    const observedAt = "2026-12-29T00:00:00Z";
    const repeat = (changed: boolean) => importStaticProjection(pool, [{
      ...dataset, observedAt, datasetHash: digest("later register " + String(changed)),
      records: dataset.records.map(record => {
        const { location } = record.observation;
        const edited = changed && location.sourceReference.sourceRecordId === "proof-of-additional-capacity";
        const sourceReference = { ...location.sourceReference, observedAt, fetchedAt: now().toISOString(),
          ...(edited && { contentHash: digest("changed installation") }) };
        return { kind: "observation" as const, observation: {
          rawPayload: { ...record.observation.rawPayload, edited },
          location: { ...location, sourceReference, chargingPoints: location.chargingPoints.map(p => ({ ...p, sourceReference })) },
        } };
      }),
    }], [], now);
    await repeat(false);
    assert.equal((await demand.search(request(2, 350, "extra"))).candidates[0]?.chargingPoints, 2);
    await repeat(true);
    assert.equal((await demand.search(request(2, 350, "extra"))).candidates.length, 0);
  } finally {
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='enbw'");
  }
}
