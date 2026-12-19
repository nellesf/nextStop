export const liveLookupTimeoutMs = 10_000;

/** Each transfer gets its own timer, including the body. A retry rejoins the
 * queue. Waiting for admission never consumes the provider's response time. */
export async function withLiveLookupTimeout<T>(
  signal: AbortSignal,
  read: (attempt: AbortSignal) => Promise<T>,
  shouldRetry: (error: unknown, timedOut: boolean) => boolean = (_, timedOut) => timedOut,
  admit: (begin: () => Promise<T>) => Promise<T> = begin => begin(),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let started = false;
    let timedOut = false;
    try {
      return await admit(async () => {
        signal.throwIfAborted();
        started = true;
        const timer = new AbortController();
        const active = AbortSignal.any([signal, timer.signal]);
        const timeout = setTimeout(() => {
          timedOut = true;
          timer.abort(new DOMException("Live transfer timed out.", "TimeoutError"));
        }, liveLookupTimeoutMs);
        try {
          const value = await read(active);
          active.throwIfAborted();
          return value;
        } catch (error) {
          active.throwIfAborted();
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!started || attempt > 0 || !shouldRetry(error, timedOut)) throw error;
    }
  }
}
