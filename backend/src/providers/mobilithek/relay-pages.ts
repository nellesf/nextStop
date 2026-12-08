import { setTimeout as sleep } from "node:timers/promises";
import { list, record } from "./observations.js";
import { readJSON, type DownloadByteBudget } from "./read-json.js";

const maximumPages = 40;
const defaultMaximumPageBytes = 3 * 1_024 * 1_024;
/** An individually well-formed page disagrees with an earlier page of the same collection. */
export class InventoryDrift extends Error {
  constructor(readonly collection: string) { super("Charging feed changed during pagination."); }
}

export const relayDownloadTimeoutMs = 180_000;

/** Reuse the same URL after a bulk limit. The enclosing download deadline also bounds these waits. */
export function withRelayBackoff(fetcher: typeof fetch,
  wait: (ms: number, signal?: AbortSignal) => Promise<void> = (ms, signal) => sleep(ms, undefined, { signal }),
  maximumRetries = 2): typeof fetch {
  return async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, init);
      if (response.status !== 429 || attempt >= maximumRetries) return response;
      const header = response.headers.get("retry-after")?.trim() ?? "";
      const requested = /^\d+$/u.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
      const pause = Math.max(10_000 * 2 ** attempt, Number.isNaN(requested) ? 0 : requested);
      if (pause > relayDownloadTimeoutMs) return response;
      await response.body?.cancel();
      await wait(pause, init?.signal ?? undefined);
    }
  };
}

/** OCPI publishes next_offset and total_count. Only follow offsets under our own fixed source URL. */
export async function readRelayPages(url: URL, pageSize: number, fetcher: typeof fetch, signal: AbortSignal,
  countBytes: (size: number) => void, consume: (row: unknown) => void, maximumPageBytes = defaultMaximumPageBytes,
  budget?: DownloadByteBudget): Promise<number> {
  const load = async (offset: number) => {
    const request = new URL(url);
    request.searchParams.set("sorted_by", "id");
    request.searchParams.set("limit", String(pageSize));
    request.searchParams.set("offset", String(offset));
    const data = record(await readJSON(request.href, fetcher, signal, maximumPageBytes, countBytes, budget));
    const items = list(data.items);
    const total = data.total_count;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || total > maximumPages * pageSize ||
      items.length !== Math.max(0, Math.min(pageSize, total - offset)) ||
      (offset + items.length >= total ? data.next_offset != null : data.next_offset !== offset + items.length)) {
      throw new Error("Invalid or incomplete charging feed pagination.");
    }
    return { items, total };
  };
  const first = await load(0);
  const seen = new Set<string>();
  const consumePage = (page: typeof first) => {
    if (page.total !== first.total) throw new InventoryDrift(url.pathname);
    for (const raw of page.items) {
      // Distinct relay rows may legitimately refer to the same operator EVSE. A repeated relay row means rows shifted between pages.
      const item = record(raw);
      const id = item.uid ?? item.id;
      if (typeof id !== "string" || !id || id.length > 128 || seen.has(id)) throw new Error("Invalid or repeated charging feed row ID.");
      seen.add(id);
      consume(raw);
    }
  };
  consumePage(first);
  for (let offset = pageSize; offset < first.total; offset += pageSize) consumePage(await load(offset));
  return first.total;
}
