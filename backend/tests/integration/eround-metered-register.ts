import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";

export async function verifyERoundMeteredRegister(pool: Pool): Promise<void> {
  const csv = fileURLToPath(new URL("../fixtures/bundesnetzagentur/eround-metered-pairs.csv", import.meta.url));
  const now = new Date("2026-12-10T09:00:00Z");
  const observedAt = "2026-11-12T00:00:00Z";
  const datasetHash = createHash("sha256").update(await readFile(csv)).digest("hex");
  const rebuild = () => importStaticProjection(pool, [{
    providerId: bundesnetzagenturDescriptor.id, datasetHash, observedAt,
    records: readBundesnetzagenturCSV({ filePath: csv, observedAt, fetchedAt: now.toISOString() }),
  }], [], () => now);
  const result = await rebuild();
  try {
    assert.equal(result.kind, "published");
    assert.equal(result.counts.parkCount, 3);
    assert.equal(result.counts.campusCount, 3);
    assert.equal(result.counts.chargingPointCount, 6);
    assert.deepEqual(await rebuild(), { kind: "unchanged", projectionId: result.projectionId });
    const { rows } = await pool.query<{ city: string; latitude: number; longitude: number; proven: boolean; count: number }>(
      `SELECT l.address->>'city' AS city,ST_Y(l.coordinate::geometry) AS latitude,ST_X(l.coordinate::geometry) AS longitude,
            count(*)::int AS count, count(DISTINCT p.charging_point_id)=2 AND count(DISTINCT p.native_identity)=1
            AND count(DISTINCT p.source_reference->'eroundMeteredPair')=1
            AND bool_and(p.provider_evse_key IS NULL AND p.canonical_evse_identity IS NULL AND p.identity_decision='unresolved') AS proven
       FROM nextstop.normalized_charging_locations l JOIN nextstop.normalized_charging_points p
         USING(projection_id,location_id) WHERE l.projection_id=$1 GROUP BY l.projection_id,l.location_id`, [result.projectionId]);
    assert.deepEqual(rows.map(r => r.city).sort(), ["Hamburg", "Offenburg", "Stadthagen"]);
    const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec("integration-test-signing-key-with-at-least-32-bytes"), () => now);
    for (const row of rows) {
      assert.equal(row.count, 2);
      assert.equal(row.proven, true);
      for (const kw of [150, 300] as const) {
        const response = await search.search({
          requestId: randomUUID(), route: { type: "LineString", coordinates: [[row.longitude - 0.3, row.latitude], [row.longitude + 0.1, row.latitude]] },
          criteria: { minimumChargingPoints: 2, minimumPowerKW: kw, distanceRangeMeters: { minimum: 15000, maximum: 50000 } },
        });
        assert.deepEqual(response.candidates.map(c => c.operatorChargingPoints),
          kw === 150 ? [[{ name: "Comfortcharge GmbH", chargingPoints: 2 }]] : [], row.city);
      }
    }
  } finally {
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [result.projectionId]);
  }
}
