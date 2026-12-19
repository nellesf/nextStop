import { gunzipSync } from "node:zlib";
import { withLiveLookupTimeout } from "../../domain/live-lookup.js";
import { RelayError } from "./relay-diagnostics.js";
import type { TransferSlot } from "./transfer-slot.js";

/** A worker can discard a partial generation, but its transfer still consumes the task's budget. */
export interface DownloadByteBudget {
  remainingBytes: number;
}

/** Search-time requests only. Bulk imports keep their own budgets and retry policy. */
export function readLiveJSON(url: string, fetcher: typeof fetch & { readonly transferSlot?: TransferSlot },
  signal: AbortSignal, limit: number): Promise<unknown> {
  const slot = fetcher.transferSlot;
  return withLiveLookupTimeout(signal, attempt => readResponse(url, fetcher, attempt, limit),
    undefined, slot && (begin => slot.run(signal, begin)));
}

export function readJSON(url: string, fetcher: typeof fetch & { readonly transferSlot?: TransferSlot },
  signal: AbortSignal, limit: number, countBytes?: (size: number) => void, budget?: DownloadByteBudget): Promise<unknown> {
  const read = () => readResponse(url, fetcher, signal, limit, countBytes, budget);
  return fetcher.transferSlot ? fetcher.transferSlot.run(signal, read) : read();
}

async function readResponse(url: string, fetcher: typeof fetch, signal: AbortSignal, limit: number,
  countBytes?: (size: number) => void, budget?: DownloadByteBudget): Promise<unknown> {
  const maximum = Math.min(limit, budget?.remainingBytes ?? limit);
  const tooLarge = () => maximum < limit || maximum <= 0
    ? new RelayError("total_bytes", "Charging feed exceeds its total byte budget.")
    : new RelayError("page_bytes", "Charging feed exceeds its byte limit.");
  if (maximum <= 0) throw tooLarge();
  let response: Response;
  try {
    response = await fetcher(url, { signal, redirect: "error", headers: { accept: "application/json, application/octet-stream" } });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) throw error;
    throw new RelayError("network", "Charging feed network request failed.");
  }
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.status !== 200 || (response.url !== "" && response.url !== url) ||
      (type !== "application/json" && type !== "application/octet-stream") || Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    if (response.status !== 200) {
      throw new RelayError(response.status === 429 ? "rate_limited" : "http", "Charging feed HTTP response rejected.", response.status);
    }
    if (Number(response.headers.get("content-length")) > maximum) throw tooLarge();
    throw new RelayError("invalid_response", "Charging feed HTTP response rejected.");
  }
  if (!response.body) throw new RelayError("invalid_response", "Charging feed response is empty.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maximum) throw tooLarge();
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks, size);
  // Fetch decodes HTTP gzip. The same publications may also be delivered as gzip files.
  let json: Buffer;
  try {
    json = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: maximum }) : bytes;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
    throw new RelayError("invalid_response", "Invalid compressed charging feed.");
  }
  if (budget) budget.remainingBytes -= json.byteLength;
  countBytes?.(json.byteLength);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)) as unknown; }
  catch { throw new RelayError("invalid_json", "Invalid charging feed JSON."); }
}
