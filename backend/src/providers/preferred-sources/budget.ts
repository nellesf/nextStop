import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Storage, type CreateWriteStreamOptions } from "@google-cloud/storage";

const stagingBucket = "nextstop-tech-testing-download-cache";
const reservationTimeoutMs = 3_000;
const maximumPilotCalls = 151;

type SlotWriter = (name: string, options: CreateWriteStreamOptions) => Writable;

export interface BudgetDenial {
  readonly reason: "invalid_config" | "exhausted" | "timeout" | "aborted" | "permission" | "throttled" | "storage";
  readonly attempts: number;
  readonly collisions: number;
  readonly elapsedMs: number;
}

function storageFailure(code: unknown): BudgetDenial["reason"] {
  if (code === 401 || code === 403) return "permission";
  if (code === 429) return "throttled";
  if (code === 408 || code === "ETIMEDOUT") return "timeout";
  return "storage";
}

function storageWriter(): SlotWriter {
  const bucket = new Storage({ retryOptions: { autoRetry: false, maxRetries: 0 } }).bucket(stagingBucket);
  return (name, options) => bucket.file(name).createWriteStream(options);
}

/** Automated calls reserve before contacting OpenAI. Slots stay spent across
 * retries, releases and worker restarts, including failed requests. */
export function createCallBudget(env: NodeJS.ProcessEnv, writer?: SlotWriter,
  report?: (denial: BudgetDenial) => void): (signal: AbortSignal, deviceReview?: true) => Promise<boolean> {
  const id = env.NEXTSTOP_OPENAI_BUDGET_ID, limit = env.NEXTSTOP_OPENAI_CALL_LIMIT;
  const reservedThrough = env.NEXTSTOP_OPENAI_RESERVED_THROUGH ?? "0";
  if (env.NEXTSTOP_RUNTIME !== "cloud-run" || env.NEXTSTOP_ENVIRONMENT !== "staging" ||
      env.LIVE_REFRESH_SCOPE !== "sites" || env.NEXTSTOP_OPENAI_RESEARCH !== "true" ||
      env.NEXTSTOP_OPENAI_BUDGET_BUCKET !== stagingBucket ||
      !id || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(id) || !limit || !/^[1-9][0-9]*$/u.test(limit) ||
      Number(limit) > maximumPilotCalls || !/^(?:0|[1-9][0-9]{0,2})$/u.test(reservedThrough) ||
      Number(reservedThrough) > Number(limit)) {
    return () => {
      report?.({ reason: "invalid_config", attempts: 0, collisions: 0, elapsedMs: 0 });
      return Promise.resolve(false);
    };
  }

  const maximum = Number(limit);
  const allowDeviceReviews = env.NEXTSTOP_STAGING_DEVICE_REVIEWS === "true";
  // Deployment verifies the contiguous prefix for this budget. A stale
  // prefix can cost extra probes but only GCS can grant a slot.
  let firstCandidate = Number(reservedThrough) + 1;
  return async (signal, deviceReview) => {
    // Only the private, authenticated site task carries this classification.
    // A rollout mismatch must never spend a slot from the other budget.
    if (deviceReview === true) {
      if (!allowDeviceReviews || signal.aborted) {
        report?.({ reason: signal.aborted ? "aborted" : "invalid_config", attempts: 0, collisions: 0, elapsedMs: 0 });
        return false;
      }
      return true;
    }
    const started = performance.now();
    let attempts = 0, collisions = 0;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(reservationTimeoutMs)]);
    const deny = (reason: BudgetDenial["reason"]) => {
      report?.({ reason: signal.aborted ? "aborted" : deadline.aborted ? "timeout" : reason,
        attempts, collisions, elapsedMs: Math.round(performance.now() - started) });
      return false;
    };
    for (let slot = firstCandidate; slot <= maximum && !deadline.aborted; slot++) {
      try {
        writer ??= storageWriter();
        attempts++;
        const stream = writer(`openai-research-budget/${id}/${slot}.json`, {
          preconditionOpts: { ifGenerationMatch: 0 }, resumable: false, validation: "crc32c",
          timeout: reservationTimeoutMs, metadata: { contentType: "application/json", cacheControl: "no-store" },
        });
        await pipeline(Readable.from(["{}"]), stream, { signal: deadline });
      } catch (error) {
        // A precondition failure proves the slot already exists. Ambiguous
        // writes, unavailable storage and authorization errors deny this call.
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code !== 412) return deny(storageFailure(code));
        collisions++;
        firstCandidate = Math.max(firstCandidate, slot + 1);
        continue;
      }
      firstCandidate = Math.max(firstCandidate, slot + 1);
      return deadline.aborted ? deny("timeout") : true;
    }
    return deny("exhausted");
  };
}
