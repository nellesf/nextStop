import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import type { ProjectionWriter } from "../../src/persistence/projection-writer.js";

export async function insertRejectedRegisterRows(writer: ProjectionWriter, projectionId: string, timestamp: string): Promise<void> {
  const filePath = fileURLToPath(new URL("../fixtures/bundesnetzagentur/quarantined-claims.csv", import.meta.url));
  let count = 0;
  for await (const row of readBundesnetzagenturCSV({ filePath, observedAt: timestamp, fetchedAt: timestamp })) {
    assert.equal(row.kind, "quarantine");
    assert.ok(row.quarantine.issueCodes.includes("invalid_charging_point_1"));
    await writer.writeQuarantines(projectionId, [{ providerId: bundesnetzagenturDescriptor.id,
      summary: row.quarantine, rawPayload: row.rawPayload }]);
    count++;
  }
  assert.equal(count, 2);
}
