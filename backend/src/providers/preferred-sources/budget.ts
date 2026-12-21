import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Storage, type CreateWriteStreamOptions } from "@google-cloud/storage";

const stagingBucket = "nextstop-tech-testing-download-cache";
const reservationTimeoutMs = 3_000;
const maximumPilotCalls = 100;

type SlotWriter = (name: string, options: CreateWriteStreamOptions) => Writable;

function storageWriter(): SlotWriter {
  const bucket = new Storage({ retryOptions: { autoRetry: false, maxRetries: 0 } }).bucket(stagingBucket);
  return (name, options) => bucket.file(name).createWriteStream(options);
}

/** Reserve before contacting OpenAI. Slots stay spent across retries, releases
 * and worker restarts, including when a request fails after the reservation. */
export function createCallBudget(env: NodeJS.ProcessEnv, writer?: SlotWriter): (signal: AbortSignal) => Promise<boolean> {
  const id = env.NEXTSTOP_OPENAI_BUDGET_ID, limit = env.NEXTSTOP_OPENAI_CALL_LIMIT;
  if (env.NEXTSTOP_RUNTIME !== "cloud-run" || env.NEXTSTOP_ENVIRONMENT !== "staging" ||
      env.LIVE_REFRESH_SCOPE !== "sites" || env.NEXTSTOP_OPENAI_RESEARCH !== "true" ||
      env.NEXTSTOP_OPENAI_BUDGET_BUCKET !== stagingBucket ||
      !id || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(id) || !limit || !/^[1-9][0-9]*$/u.test(limit) ||
      Number(limit) > maximumPilotCalls) {
    return () => Promise.resolve(false);
  }

  const maximum = Number(limit);
  // Skip proven reservations on a warm worker. Only GCS can grant a slot.
  let firstCandidate = 1;
  return async signal => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(reservationTimeoutMs)]);
    for (let slot = firstCandidate; slot <= maximum && !deadline.aborted; slot++) {
      try {
        writer ??= storageWriter();
        const stream = writer(`openai-research-budget/${id}/${slot}.json`, {
          preconditionOpts: { ifGenerationMatch: 0 }, resumable: false, validation: "crc32c",
          timeout: reservationTimeoutMs, metadata: { contentType: "application/json", cacheControl: "no-store" },
        });
        await pipeline(Readable.from(["{}"]), stream, { signal: deadline });
        firstCandidate = Math.max(firstCandidate, slot + 1);
        return !deadline.aborted;
      } catch (error) {
        // A precondition failure proves the slot already exists. Ambiguous
        // writes, unavailable storage and authorization errors deny this call.
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== 412) return false;
        firstCandidate = Math.max(firstCandidate, slot + 1);
      }
    }
    return false;
  };
}
