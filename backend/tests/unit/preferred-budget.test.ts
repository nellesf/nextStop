import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { createCallBudget } from "../../src/providers/preferred-sources/budget.js";

const settings = {
  NEXTSTOP_RUNTIME: "cloud-run", NEXTSTOP_ENVIRONMENT: "staging", LIVE_REFRESH_SCOPE: "sites",
  NEXTSTOP_OPENAI_RESEARCH: "true", NEXTSTOP_OPENAI_BUDGET_BUCKET: "nextstop-tech-testing-download-cache",
  NEXTSTOP_OPENAI_BUDGET_ID: "test-2026-12", NEXTSTOP_OPENAI_CALL_LIMIT: "2",
};
const signal = new AbortController().signal;
type SlotWriter = NonNullable<Parameters<typeof createCallBudget>[1]>;

void test("pilot slots are conditional immutable JSON writes shared across workers and restarts", async () => {
  const slots = new Set<string>();
  const attempts: string[] = [];
  const write: SlotWriter = (name, options) => {
    attempts.push(name);
    assert.deepEqual(options.preconditionOpts, { ifGenerationMatch: 0 });
    assert.equal(options.resumable, false);
    assert.equal(options.validation, "crc32c");
    assert.equal(options.metadata?.contentType, "application/json");
    assert.equal(options.metadata?.cacheControl, "no-store");
    assert.ok(options.timeout && options.timeout <= 3_000);
    return new Writable({ write(chunk: Buffer, _encoding, done) {
      assert.equal(chunk.toString(), "{}");
      if (slots.has(name)) return done(Object.assign(new Error("exists"), { code: 412 }));
      slots.add(name);
      done();
    } });
  };
  const one = createCallBudget(settings, write), two = createCallBudget(settings, write);
  const grants = await Promise.all([one(signal), two(signal), one(signal), two(signal)]);
  assert.equal(grants.filter(Boolean).length, 2);
  assert.deepEqual([...slots], ["openai-research-budget/test-2026-12/1.json", "openai-research-budget/test-2026-12/2.json"]);
  const before = attempts.length;
  assert.equal(await one(signal), false);
  assert.equal(attempts.length, before);
  assert.equal(await createCallBudget(settings, write)(signal), false);
  assert.deepEqual(attempts.slice(before), [...slots]);
});

void test("raising the shared limit from 20 to 100 grants exactly 80 more calls across workers", async () => {
  const slots = new Set<string>();
  const write: SlotWriter = name => {
    if (slots.has(name)) throw Object.assign(new Error("exists"), { code: 412 });
    slots.add(name);
    return new Writable({ write(_chunk, _encoding, done) { done(); } });
  };
  const budget = (limit: number) => createCallBudget({ ...settings, NEXTSTOP_OPENAI_CALL_LIMIT: String(limit) }, write);
  const first = budget(20);
  for (let slot = 1; slot <= 20; slot++) assert.equal(await first(signal), true);
  assert.equal(await first(signal), false);
  const workers = [budget(100), budget(100)];
  for (let pair = 0; pair < 40; pair++) {
    assert.deepEqual(await Promise.all(workers.map(reserve => reserve(signal))), [true, true]);
  }
  assert.equal(await budget(100)(signal), false);
  assert.equal(await budget(20)(signal), false);
  assert.deepEqual([...slots], Array.from({ length: 100 }, (_, i) => `openai-research-budget/test-2026-12/${i + 1}.json`));
});

void test("the pilot rejects invalid configuration and any runtime outside the opted-in staging sites worker", async () => {
  let attempts = 0;
  const write = () => { attempts++; throw new Error("unexpected storage access"); };
  const invalid = {
    NEXTSTOP_RUNTIME: ["local"], NEXTSTOP_ENVIRONMENT: ["production"], LIVE_REFRESH_SCOPE: ["live"],
    NEXTSTOP_OPENAI_RESEARCH: ["false", "1"],
    NEXTSTOP_OPENAI_BUDGET_BUCKET: ["nextstop-tech-staging-download-cache", "nextstop-tech-testing-database-backups"],
    NEXTSTOP_OPENAI_BUDGET_ID: ["", "-abc", "A", "two words", "a/b", "a".repeat(49)],
    NEXTSTOP_OPENAI_CALL_LIMIT: ["", "0", "101", "1000", "-1", "3.0", "01", "1e1", " 1", "1\n"],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of [...values, undefined]) {
      assert.equal(await createCallBudget({ ...settings, [field]: value }, write)(signal), false);
    }
  }
  assert.equal(attempts, 0);
});

void test("only a numeric GCS 412 advances to another slot, and only up to the configured cap", async () => {
  for (const code of [403, 429, 500, "412", "ETIMEDOUT", undefined, 412]) {
    const attempts: string[] = [];
    const reserve = createCallBudget({ ...settings, NEXTSTOP_OPENAI_CALL_LIMIT: "11" }, name => {
      attempts.push(name);
      throw Object.assign(new Error("sensitive storage error"), { code });
    });
    assert.equal(await reserve(signal), false);
    assert.equal(attempts.length, code === 412 ? 11 : 1);
  }
});

void test("cancellation prevents new writes and interrupts an outstanding reservation", async () => {
  const controller = new AbortController();
  const stream = new Writable({ write() { controller.abort(); } });
  let attempts = 0;
  const reserve = createCallBudget(settings, () => { attempts++; return stream; });
  assert.equal(await reserve(AbortSignal.abort()), false);
  assert.equal(attempts, 0);
  assert.equal(await reserve(controller.signal), false);
  assert.equal(attempts, 1);
  assert.equal(stream.destroyed, true);
});
