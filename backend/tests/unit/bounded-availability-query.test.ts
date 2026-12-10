import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { PostgresCandidateAvailability, availabilityQuery } from "../../src/persistence/postgres-candidate-availability.js";

void test("a failed bounded availability read rolls back on its own client and discards a broken session", async t => {
  const projectionId = "00000000-0000-4000-8000-000000000001";
  const selection = [{id:"00000000-0000-4000-8000-000000000002", operatorNames:["Operator"]}];
  const now = new Date("2026-12-10T00:00:00Z");
  for (const failure of ["select", "commit", "rollback"]) {
    const pool = new Pool({max:1});
    const calls: string[] = [];
    const original = new Error("database read failed");
    t.mock.method(pool, "query", () => Promise.resolve({rowCount:1}));
    const client = {
      query(sql: string, values?: readonly unknown[]) {
        if (sql === availabilityQuery) {
          calls.push("bound select");
          assert.equal(values?.[0], projectionId);
          assert.equal(values?.[3], JSON.stringify(selection));
          if (failure !== "commit") return Promise.reject(original);
          return Promise.resolve({rows:[]});
        }
        calls.push(sql);
        if (sql === "COMMIT" && failure === "commit") return Promise.reject(original);
        if (sql === "ROLLBACK" && failure === "rollback") return Promise.reject(new Error("connection lost"));
        return Promise.resolve({rows:[]});
      },
      release(discard: boolean) { calls.push(discard ? "discard" : "release"); },
    };
    t.mock.method(pool, "connect", () => Promise.resolve(client));
    try {
      await assert.rejects(new PostgresCandidateAvailability(pool).read({projectionId, candidateKind:"campus",
        minimumPowerKW:150,expiresAt:+now+60_000}, selection, now), e => e === original);
      assert.deepEqual(calls, ["BEGIN READ ONLY; SET LOCAL jit = off", "bound select",
        ...(failure === "commit" ? ["COMMIT"] : []), "ROLLBACK", failure === "rollback" ? "discard" : "release"]);
    } finally { await pool.end(); }
  }
});
