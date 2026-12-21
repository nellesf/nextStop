import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { createCallBudget, type BudgetDenial } from "../../src/providers/preferred-sources/budget.js";

const settings = {
  NEXTSTOP_RUNTIME: "cloud-run", NEXTSTOP_ENVIRONMENT: "staging", LIVE_REFRESH_SCOPE: "sites",
  NEXTSTOP_OPENAI_RESEARCH: "true", NEXTSTOP_OPENAI_BUDGET_BUCKET: "nextstop-tech-testing-download-cache",
  NEXTSTOP_OPENAI_BUDGET_ID: "test-2026-12", NEXTSTOP_OPENAI_CALL_LIMIT: "2",
};
const signal = new AbortController().signal;
type SlotWriter = NonNullable<Parameters<typeof createCallBudget>[1]>;

void test("only opted-in Staging device reviews work after all 500 automation slots are spent", async () => {
  const enabled = { ...settings, NEXTSTOP_STAGING_DEVICE_REVIEWS: "true",
    NEXTSTOP_OPENAI_CALL_LIMIT: "500", NEXTSTOP_OPENAI_RESERVED_THROUGH: "500" };
  let writes = 0;
  const write: SlotWriter = () => { writes++; throw new Error("unexpected reservation"); };
  const budget = createCallBudget(enabled, write);
  assert.equal(await budget(signal), false);
  assert.equal(await budget(signal, true), true);
  assert.equal(await budget(AbortSignal.abort(), true), false);
  assert.equal(await budget(signal), false);
  assert.equal(await createCallBudget({ ...enabled, NEXTSTOP_OPENAI_RESERVED_THROUGH: "0" }, write)(signal, true), true);
  for (const change of [{ NEXTSTOP_ENVIRONMENT: "production" }, { LIVE_REFRESH_SCOPE: "live" },
    { NEXTSTOP_OPENAI_RESEARCH: "false" }, { NEXTSTOP_OPENAI_BUDGET_BUCKET: "other" },
    { NEXTSTOP_STAGING_DEVICE_REVIEWS: "false" }, { NEXTSTOP_STAGING_DEVICE_REVIEWS: "1" }]) {
    assert.equal(await createCallBudget({ ...enabled, ...change }, write)(signal, true), false);
  }
  assert.equal(await createCallBudget(settings, write)(signal, true), false);
  assert.equal(writes, 0);
});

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

void test("raising the shared limit through 500 preserves earlier reservations and the last slot is exclusive", async () => {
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
  for (const [previous, limit] of [[20, 100], [100, 150], [150, 151], [151, 200], [200, 500]] as const) {
    const workers = [budget(limit), createCallBudget({ ...settings,
      NEXTSTOP_OPENAI_CALL_LIMIT: String(limit), NEXTSTOP_OPENAI_RESERVED_THROUGH: String(previous),
    }, write)];
    for (let used = previous; used < limit; used += workers.length) {
      const attempts = await Promise.all(workers.map(reserve => reserve(signal)));
      assert.equal(attempts.filter(Boolean).length, Math.min(workers.length, limit - used));
    }
    assert.equal(await budget(limit)(signal), false);
    assert.equal(await budget(previous)(signal), false);
    assert.deepEqual([...slots], Array.from({ length: limit }, (_, i) => `openai-research-budget/test-2026-12/${i + 1}.json`));
  }
});

void test("160 prior reservations leave 340 automation slots across workers after raising the cap to 500", async () => {
  const config = { ...settings, NEXTSTOP_OPENAI_CALL_LIMIT: "500", NEXTSTOP_OPENAI_RESERVED_THROUGH: "160" };
  const path = (n: number) => `openai-research-budget/test-2026-12/${n}.json`;
  const slots = new Set(Array.from({ length: 160 }, (_,i) => path(i+1)));
  const attempts: string[] = [];
  const denials: BudgetDenial[] = [];
  const write: SlotWriter = (name, options) => {
    attempts.push(name);
    assert.deepEqual(options.preconditionOpts, { ifGenerationMatch: 0 });
    return new Writable({ write(_chunk, _encoding, done) {
      if (slots.has(name)) return done(Object.assign(new Error("exists"), { code: 412 }));
      slots.add(name);
      done();
    } });
  };
  const worker = () => createCallBudget(config, write, event => denials.push(event));
  const first = worker();
  assert.equal(await first(signal), true);
  assert.deepEqual(attempts, [path(161)]);
  // Another instance starts from the same rollout hint after slot 161 was taken.
  const second = worker();
  assert.deepEqual(await Promise.all([first(signal), second(signal)]), [true, true]);
  assert.equal(slots.size, 163);
  assert.equal(attempts.filter(name => name === path(161)).length, 2);
  for (let n = 164; n < 500; n++) assert.equal(await first(signal), true);
  const last = await Promise.all([first(signal), second(signal)]);
  assert.equal(last.filter(Boolean).length, 1);
  assert.deepEqual([...slots], Array.from({ length: 500 }, (_,i) => path(i+1)));
  const allowed = new Set(Array.from({ length: 340 }, (_,i) => path(i+161)));
  assert.deepEqual(new Set(attempts), allowed);
  assert.equal(denials.length, 1);
  assert.equal(denials[0]?.reason, "exhausted");
  assert.ok(denials[0].attempts > 0);
  assert.equal(denials[0]?.attempts, denials[0]?.collisions);
});

void test("the prefix is optional, canonical and bounded by the current call limit", async () => {
  const attempts: string[] = [];
  const denials: BudgetDenial[] = [];
  const reserve = (prefix: string) => createCallBudget({ ...settings, NEXTSTOP_OPENAI_RESERVED_THROUGH: prefix },
    name => {
      attempts.push(name);
      return new Writable({ write(_chunk, _encoding, done) { done(); } });
    }, event => denials.push(event))(signal);
  for (const prefix of ["", "3", "100", "-1", "00", "01", " 1", "1\n", "1e0", "1.0", "NaN", "Infinity"]) {
    assert.equal(await reserve(prefix), false);
    assert.deepEqual(denials.pop(), { reason:"invalid_config", attempts:0, collisions:0, elapsedMs:0 });
  }
  assert.equal(await reserve("2"), false);
  assert.equal(denials.pop()?.reason, "exhausted");
  assert.deepEqual(attempts, []);
  assert.equal(await reserve("0"), true);
  assert.deepEqual(attempts, ["openai-research-budget/test-2026-12/1.json"]);
  assert.deepEqual(denials, []);
});

void test("the pilot rejects invalid configuration and any runtime outside the opted-in staging sites worker", async () => {
  let attempts = 0;
  const write = () => { attempts++; throw new Error("unexpected storage access"); };
  const invalid = {
    NEXTSTOP_RUNTIME: ["local"], NEXTSTOP_ENVIRONMENT: ["production"], LIVE_REFRESH_SCOPE: ["live"],
    NEXTSTOP_OPENAI_RESEARCH: ["false", "1"],
    NEXTSTOP_OPENAI_BUDGET_BUCKET: ["nextstop-tech-staging-download-cache", "nextstop-tech-testing-database-backups"],
    NEXTSTOP_OPENAI_BUDGET_ID: ["", "-abc", "A", "two words", "a/b", "a".repeat(49)],
    NEXTSTOP_OPENAI_CALL_LIMIT: ["", "0", "501", "1000", "-1", "3.0", "01", "1e1", " 1", "1\n"],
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

void test("denials report only fixed reason codes, attempt counts, collisions and elapsed time", async () => {
  for (const [code,reason] of [[403,"permission"],[429,"throttled"],["ETIMEDOUT","timeout"],
    [500,"storage"],["secret","storage"]] as const) {
    const reports: BudgetDenial[] = [];
    const reserve = createCallBudget(settings, name => {
      throw Object.assign(new Error("sensitive storage error"), { code:name.endsWith("/1.json") ? 412 : code });
    }, event => reports.push(event));
    assert.equal(await reserve(signal), false);
    const elapsedMs = reports[0]!.elapsedMs;
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
    assert.deepEqual(reports, [{reason, attempts:2, collisions:1, elapsedMs}]);
  }
});

void test("cancellation prevents new writes and interrupts an outstanding reservation", async () => {
  const controller = new AbortController();
  const stream = new Writable({ write() { controller.abort(); } });
  let attempts = 0;
  const reports: BudgetDenial[] = [];
  const reserve = createCallBudget(settings, () => { attempts++; return stream; }, event => reports.push(event));
  assert.equal(await reserve(AbortSignal.abort()), false);
  assert.equal(attempts, 0);
  assert.equal(await reserve(controller.signal), false);
  assert.equal(attempts, 1);
  assert.equal(stream.destroyed, true);
  assert.deepEqual(reports.map(r=>[r.reason,r.attempts]), [["aborted",0],["aborted",1]]);
});
