import { setTimeout as sleep } from "node:timers/promises";
import { list, record } from "./observations.js";
import { readJSON, type DownloadByteBudget } from "./read-json.js";
import { RelayError } from "./relay-diagnostics.js";
import { relayDownloadTimeoutMs, type TransferSlot } from "./transfer-slot.js";
export { relayDownloadTimeoutMs };

const maximumPages = 40;
const defaultMaximumPageBytes = 3 * 1_024 * 1_024;
/** An individually well-formed page disagrees with an earlier page of the same collection. */
export class InventoryDrift extends RelayError {
  constructor(readonly collection: string) { super("inventory_drift", "Charging feed changed during pagination."); }
}

const retryObserver = Symbol("relayRetryObserver");
type RetryObserver = (milliseconds: number) => void;

/** Reuse the same backoff policy with a request-local counter, without adding another retry loop. */
export function observeRelayRetries(fetcher: typeof fetch, observe: RetryObserver): typeof fetch {
  const scoped = fetcher as typeof fetch & { [retryObserver]?: (observer: RetryObserver) => typeof fetch };
  return scoped[retryObserver]?.(observe) ?? fetcher;
}

/** Reuse the same URL after a bulk limit. The enclosing download deadline also bounds these waits. */
export function withRelayBackoff(fetcher: typeof fetch,
  wait: (ms: number, signal?: AbortSignal) => Promise<void> = (ms, signal) => sleep(ms, undefined, { signal }),
  maximumRetries = 2, transferSlot?: TransferSlot): typeof fetch {
  const attemptRequest = (observe?: RetryObserver): typeof fetch => async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, init);
      if (response.status !== 429 && !(response.status === 503 && transferSlot)) return response;
      const header = response.headers.get("retry-after")?.trim() ?? "";
      const requested = /^\d+$/u.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
      if (response.status === 503) {
        if (requested > 0) transferSlot?.defer(requested);
        return response;
      }
      const pause = Math.max(10_000 * 2 ** attempt, Number.isNaN(requested) ? 0 : requested);
      // Remember the cooldown even when this request exhausts its retries or its deadline interrupts the wait.
      transferSlot?.defer(pause);
      if (attempt >= maximumRetries || pause > relayDownloadTimeoutMs) return response;
      await response.body?.cancel();
      observe?.(pause);
      await wait(pause, init?.signal ?? undefined);
    }
  };
  const send = (observe?: RetryObserver) => Object.assign(attemptRequest(observe), { transferSlot });
  return Object.assign(send(), { [retryObserver]: send });
}

export interface RelayPageProgress {
  page: number;
  offset: number;
  rows: number;
  total?: number;
}

/** OCPI publishes next_offset and total_count. Only follow offsets under our own fixed source URL. */
export async function readRelayPages(url: URL, pageSize: number, fetcher: typeof fetch, signal: AbortSignal,
  countBytes: (size: number) => void, consume: (row: unknown) => void, maximumPageBytes = defaultMaximumPageBytes,
  budget?: DownloadByteBudget, progress?: RelayPageProgress): Promise<number> {
  const load = async (offset: number) => {
    if (progress) {
      progress.page = 1 + offset / pageSize;
      progress.offset = offset;
    }
    const request = new URL(url);
    request.searchParams.set("sorted_by", "id");
    request.searchParams.set("limit", String(pageSize));
    request.searchParams.set("offset", String(offset));
    const raw = await readJSON(request.href, fetcher, signal, maximumPageBytes, countBytes, budget);
    let data: ReturnType<typeof record>, items: ReturnType<typeof list>;
    try { data = record(raw); items = list(data.items); }
    catch { throw new RelayError("pagination", "Invalid charging feed page."); }
    const total = data.total_count;
    if (progress && typeof total === "number" && Number.isSafeInteger(total) && total >= 0) progress.total = total;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || total > maximumPages * pageSize ||
      items.length !== Math.max(0, Math.min(pageSize, total - offset)) ||
      (offset + items.length >= total ? data.next_offset != null : data.next_offset !== offset + items.length)) {
      throw new RelayError(typeof total === "number" && total > maximumPages * pageSize ? "page_limit" : "pagination",
        "Invalid or incomplete charging feed pagination.");
    }
    return { items, total };
  };
  const first = await load(0);
  const seen = new Set<string>();
  const consumePage = (page: typeof first) => {
    if (page.total !== first.total) throw new InventoryDrift(url.pathname);
    for (const raw of page.items) {
      // Distinct relay rows may legitimately refer to the same operator EVSE. A repeated relay row means rows shifted between pages.
      let item: ReturnType<typeof record>;
      try { item = record(raw); }
      catch { throw new RelayError("invalid_row", "Invalid charging feed row."); }
      const id = item.uid ?? item.id;
      if (typeof id !== "string" || !id || id.length > 128 || seen.has(id)) {
        throw new RelayError(typeof id === "string" && seen.has(id) ? "duplicate_row" : "invalid_row",
          "Invalid or repeated charging feed row ID.");
      }
      seen.add(id);
      consume(raw);
      if (progress) progress.rows++;
    }
  };
  consumePage(first);
  for (let offset = pageSize; offset < first.total; offset += pageSize) consumePage(await load(offset));
  return first.total;
}
