import { list, record } from "./observations.js";
import { readJSON } from "./read-json.js";

const maximumPages = 40;
const maximumPageBytes = 3 * 1_024 * 1_024;
const concurrentPages = 2;

/** OCPI publishes next_offset and total_count. Only follow offsets under our own fixed source URL. */
export async function readRelayPages(url: URL, pageSize: number, fetcher: typeof fetch, signal: AbortSignal,
  countBytes: (size: number) => void, consume: (row: unknown) => void): Promise<number> {
  const load = async (offset: number) => {
    const request = new URL(url);
    request.searchParams.set("sorted_by", "id");
    request.searchParams.set("limit", String(pageSize));
    request.searchParams.set("offset", String(offset));
    const data = record(await readJSON(request.href, fetcher, signal, maximumPageBytes, countBytes));
    const items = list(data.items);
    const total = data.total_count;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || total > maximumPages * pageSize ||
      items.length !== Math.min(pageSize, total - offset) ||
      (offset + items.length === total ? data.next_offset != null : data.next_offset !== offset + items.length)) {
      throw new Error("Invalid or incomplete charging feed pagination.");
    }
    return { items, total };
  };
  const first = await load(0);
  const seen = new Set<string>();
  const consumePage = (page: typeof first) => {
    if (page.total !== first.total) throw new Error("Charging feed changed during pagination.");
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
  for (let offset = pageSize; offset < first.total; offset += concurrentPages * pageSize) {
    const pages = [load(offset)];
    if (offset + pageSize < first.total) pages.push(load(offset + pageSize));
    for (const page of await Promise.all(pages)) consumePage(page);
  }
  return first.total;
}
