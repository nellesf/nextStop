import { record } from "../mobilithek/observations.js";
import type { GeographicCoordinate } from "../../domain/geodesy.js";
import { withLiveLookupTimeout } from "../../domain/live-lookup.js";
import { viaFreiRadiusKm } from "./sources.js";

const endpoint = "https://mcp.viafrei.de/mcp";
const protocol = "2025-03-26";
const maximumResponseBytes = 192 * 1024;
const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };

function rpcResult(message: unknown, id: number): unknown {
  const envelope = record(message);
  if (envelope.jsonrpc !== "2.0" || envelope.id !== id || "error" in envelope || !("result" in envelope)) {
    throw new Error("Unrecognized ViaFrei RPC response.");
  }
  return envelope.result;
}

// A stream may remain open after its JSON-RPC result. Stop reading at that event.
async function responseResult(response: Response, id: number): Promise<unknown> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  if (!response.body || (type !== "application/json" && type !== "text/event-stream") ||
      Number(response.headers.get("content-length")) > maximumResponseBytes) {
    await response.body?.cancel();
    throw new Error("Invalid ViaFrei response headers.");
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > maximumResponseBytes) throw new Error("ViaFrei response exceeds its byte limit.");
      buffer += decoder.decode(value, { stream: !done });
      if (type === "text/event-stream") {
        let frame: RegExpExecArray | null;
        while ((frame = /\r?\n\r?\n/u.exec(buffer))) {
          const event = buffer.slice(0, frame.index);
          buffer = buffer.slice(frame.index + frame[0].length);
          const payload = event.split(/\r?\n/u).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          if (!payload) continue;
          const message = record(JSON.parse(payload));
          if (!("id" in message) && "method" in message) continue;
          return rpcResult(message, id);
        }
      }
      if (done) break;
    }
    if (type === "application/json") return rpcResult(JSON.parse(buffer), id);
    throw new Error("ViaFrei stream ended before its response.");
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

// Node fetch reports a prematurely closed HTTP body as TypeError("terminated") with
// an Undici/socket cause. Invalid JSON, UTF-8, MIME types and source responses are not transport retries.
function interruptedSocket(error: unknown): boolean {
  if (!(error instanceof TypeError) || !error.cause || typeof error.cause !== "object" || !("code" in error.cause)) return false;
  return ["UND_ERR_SOCKET", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "ECONNRESET", "EPIPE"].includes(String(error.cause.code));
}

export class TemporaryViaFreiFailure extends Error {}

/** A missing source response and a delivered, contradictory response require different cache treatment. */
export function viaFreiTransportUnavailable(error: unknown, deadline?: AbortSignal): boolean {
  if (error instanceof TemporaryViaFreiFailure || (deadline?.aborted && error === deadline.reason) ||
      (error instanceof DOMException && error.name === "TimeoutError") || interruptedSocket(error)) return true;
  if (!(error instanceof TypeError) || !error.cause || typeof error.cause !== "object" || !("code" in error.cause)) return false;
  return ["ECONNREFUSED","ETIMEDOUT","ENETUNREACH","EHOSTUNREACH","ENOTFOUND","EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT","UND_ERR_BODY_TIMEOUT"].includes(String(error.cause.code));
}

export class ViaFreiTransport {
  private session: Promise<string> | undefined;
  // All transfers for one public site share a single retry, including socket loss.
  private readonly retriedSites = new WeakSet<AbortSignal>();
  private nextId = 0;
  private retryAt = 0;
  constructor(private readonly fetcher: typeof fetch, private readonly now: () => Date) {}

  private async post(message: object, signal: AbortSignal, session?: string): Promise<Response> {
    signal.throwIfAborted();
    if (this.now().getTime() < this.retryAt) throw new TemporaryViaFreiFailure("ViaFrei requested backoff.");
    const response = await this.fetcher(endpoint, { method: "POST", redirect: "error", signal,
      headers: session ? { ...headers, "mcp-session-id": session, "mcp-protocol-version": protocol } : headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...message }) });
    if (!response.ok || (response.url !== "" && response.url !== endpoint)) {
      if (response.status === 404 && session) this.session = undefined;
      if (response.status === 429) {
        const now = this.now().getTime();
        const delay = response.headers.get("retry-after");
        const until = delay && /^\d+$/u.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay ?? "");
        this.retryAt = Number.isFinite(until) && until > now ? until : now + 60_000;
      }
      await response.body?.cancel();
      if (response.status === 408 || response.status === 429 || (response.status >= 500 && response.status <= 599)) {
        throw new TemporaryViaFreiFailure("ViaFrei is temporarily unavailable.");
      }
      throw new Error("ViaFrei request was unsuccessful.");
    }
    return response;
  }

  private async initialize(signal: AbortSignal): Promise<string> {
    const id = ++this.nextId;
    const response = await this.post({ method: "initialize", id, params: { protocolVersion: protocol,
      clientInfo: { name: "nextStop", version: "1" }, capabilities: {} } }, signal);
    const session = response.headers.get("mcp-session-id");
    const result = record(await responseResult(response, id));
    if (result.protocolVersion !== protocol || !session || !/^[!-~]{1,256}$/u.test(session)) {
      throw new Error("Unsupported ViaFrei MCP session.");
    }
    const notification = await this.post({ method: "notifications/initialized" }, signal, session);
    await notification.body?.cancel();
    if (notification.status !== 202) throw new Error("ViaFrei initialization was not acknowledged.");
    return session;
  }

  async search(site: GeographicCoordinate, limit: number, signal: AbortSignal, operator?: "JET" | "LEW", minimumPowerKW?: number): Promise<Readonly<Record<string, unknown>>> {
    signal.throwIfAborted();
    const retry = (error: unknown, timedOut: boolean) => {
      if (this.retriedSites.has(signal) || this.now().getTime() < this.retryAt ||
          error instanceof TemporaryViaFreiFailure || (!timedOut && !interruptedSocket(error))) return false;
      this.retriedSites.add(signal);
      return true;
    };
    // The shared session is established before timing a location request.
    // A slow follow-up must not repeat a successful directory or group call.
    this.session ??= withLiveLookupTimeout(signal, attempt => this.initialize(attempt),
      (error, timedOut) => timedOut && retry(error, timedOut))
      .catch((error: unknown) => { this.session = undefined; throw error; });
    const session = await this.session;
    return withLiveLookupTimeout(signal,
      attempt => this.searchOnce(site, limit, attempt, session, operator, minimumPowerKW), retry);
  }

  private async searchOnce(site: GeographicCoordinate, limit: number, signal: AbortSignal, session: string, operator?: "JET" | "LEW", minimumPowerKW?: number):
    Promise<Readonly<Record<string, unknown>>> {
    const id = ++this.nextId;
    // Only public infrastructure coordinates leave nextStop. Use the documented minimum radius.
    const response = await this.post({ id, method: "tools/call", params: { name: "find_charging_station",
      arguments: { lat: site.latitude, lon: site.longitude, radius_km: viaFreiRadiusKm, limit, language: "de", ...(operator && {operator}),
        ...(minimumPowerKW !== undefined && { min_power_kw: minimumPowerKW }) } } }, signal, session);
    const call = record(await responseResult(response, id));
    if (call.isError === true) throw new Error("ViaFrei could not complete its search.");
    return { ...record(call.structuredContent), metadata: call._meta };
  }
}
