import { gunzipSync } from "node:zlib";

export async function readJSON(url: string, fetcher: typeof fetch, signal: AbortSignal, limit: number, countBytes?: (size: number) => void): Promise<unknown> {
  const response = await fetcher(url, { signal, redirect: "error", headers: { accept: "application/json, application/octet-stream" } });
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.status !== 200 || (response.url !== "" && response.url !== url) ||
      (type !== "application/json" && type !== "application/octet-stream") || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Charging feed HTTP response rejected.");
  }
  if (!response.body) throw new Error("Charging feed response is empty.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error("Charging feed exceeds its byte limit.");
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks, size);
  // Fetch decodes HTTP gzip. The same publications may also be delivered as gzip files.
  const json = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes;
  countBytes?.(json.byteLength);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)) as unknown;
}
