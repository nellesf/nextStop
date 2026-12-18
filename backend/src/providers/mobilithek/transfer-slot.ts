import { setTimeout as sleep } from "node:timers/promises";
import { RelayError } from "./relay-diagnostics.js";

export const relayDownloadTimeoutMs = 180_000;

/** One FIFO per upstream in the staging worker. Release after reading or cancelling the body. */
export class TransferSlot {
  private busy = false;
  private readonly waiting = new Set<() => void>();
  private blockedUntil = 0;

  constructor(private readonly now = Date.now,
    private readonly wait: (ms: number, signal: AbortSignal) => Promise<void> =
      (ms, signal) => sleep(ms, undefined, { signal })) {}

  defer(milliseconds: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + milliseconds);
  }

  async run<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.busy) {
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(admit);
          reject(signal.reason instanceof Error ? signal.reason : new DOMException("Request aborted.", "AbortError"));
        };
        this.waiting.add(admit);
        signal.addEventListener("abort", cancel, { once: true });
      });
    } else this.busy = true;
    try {
      signal.throwIfAborted();
      const delay = this.blockedUntil - this.now();
      if (delay > relayDownloadTimeoutMs) throw new RelayError("rate_limited", "Shared feed cooldown exceeds deadline.", 429);
      if (delay > 0) await this.wait(delay, signal);
      signal.throwIfAborted();
      return await read();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.busy = false;
    }
  }
}
