import { siteStatusLimits } from "../application/site-status-task.js";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { LiveProviderId } from "../domain/live-provider.js";
import { liveRefreshRequestSchema, type LiveRefreshRequest, type ViaFreiRefresh, type SiteRefreshHandler } from "../application/live-refresh-request.js";
import type { LiveRefreshLease, LiveRefreshLeasing } from "../persistence/live-refresh-control.js";

export class DemandLiveRefresh {
  private readonly active = new Map<string, Promise<void>>();
  private stopping = false;
  constructor(private readonly control: LiveRefreshLeasing,
    private readonly refresh: (lease: LiveRefreshLease, swissEVSEKeys?: readonly string[]) => Promise<unknown>,
    private readonly failure: () => void = () => {}, private readonly refreshSite?: SiteRefreshHandler) {}
  requestSite(site: ViaFreiRefresh): boolean {
    if (this.stopping || this.refreshSite === undefined) return false;
    const key = `${site.projectionId}:${site.anchorLocationId}`;
    if (this.active.has(key)) return true;
    // Busy VM callers can retry through the same bounded client polling path.
    if (this.active.size >= 8) return true;
    this.active.set(key, this.refreshSite(site).catch(() => this.failure()).finally(() => this.active.delete(key)));
    return true;
  }
  async request(providerId: LiveProviderId, swissEVSEKeys?: readonly string[]): Promise<boolean> {
    if (this.stopping) return false;
    if (swissEVSEKeys !== undefined && providerId !== "ich_tanke_strom") throw new Error("Non-Swiss EVSE scope.");
    const key = swissEVSEKeys === undefined ? providerId : `ich_tanke_strom:${swissEVSEKeys.join(",")}`;
    if (this.active.has(key)) return true;
    const claim = await this.control.acquire(providerId, swissEVSEKeys);
    if (claim.lease !== undefined) {
      const lease = claim.lease;
      this.active.set(key, this.run(lease, swissEVSEKeys).finally(() => { this.active.delete(key); }));
    }
    return claim.pending;
  }
  async stop(): Promise<void> { this.stopping = true; await Promise.all(this.active.values()); }
  private async run(lease: LiveRefreshLease, swissEVSEKeys?: readonly string[]): Promise<void> {
    let success = false;
    try { await this.refresh(lease, swissEVSEKeys); success = true; } catch { this.failure(); }
    finally { await this.control.finish(lease, success).catch(() => this.failure()); }
  }
}

/** Shared by the VM and Cloud Tasks workers. Only scoped Swiss requests need more than 256 bytes. */
export function createRefreshWorkerApp(requestTimeout: number, allowSwiss: boolean, allowSiteTask = false): FastifyInstance {
  const defaultLimit = 256;
  const app = Fastify({ logger: false, bodyLimit: allowSiteTask ? siteStatusLimits.bodyBytes : defaultLimit, requestTimeout,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler((_error, _request, reply) => reply.status(400).send({ status: "rejected" }));
  if (!allowSwiss && !allowSiteTask) return app;
  // 64 keys of up to 64 ASCII bytes plus the JSON envelope. Measure the actual
  // body, including whitespace, even if the caller used chunked transfer.
  const parse = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser<string>("application/json", { parseAs: "string", bodyLimit: allowSwiss ? 4_352 : siteStatusLimits.bodyBytes }, (request, raw, done) => {
    void parse(request, raw, (error, body: unknown) => {
      if (error) return done(error);
      if (allowSiteTask && typeof body === "object" && body !== null && "receiptKey" in body && Buffer.byteLength(raw) <= siteStatusLimits.bodyBytes) return done(null, body);
      if (allowSwiss && typeof body === "object" && body !== null && "providerId" in body && body.providerId === "ich_tanke_strom" &&
          "evseKeys" in body && Array.isArray(body.evseKeys)) {
        let previous = "";
        for (const key of body.evseKeys as unknown[]) {
          if (typeof key !== "string" || key <= previous) return done(new Error("Noncanonical Swiss EVSE scope."));
          previous = key;
        }
      } else if (Buffer.byteLength(raw) > defaultLimit) {
        return done(new Error("Oversized refresh request."));
      }
      done(null, body);
    });
  });
  return app;
}

/** Docker-internal only. Accepts public provider or register identifiers. */
export function createLiveRefreshApp(controller: DemandLiveRefresh, token: string): FastifyInstance {
  if (Buffer.byteLength(token) < 32) throw new Error("LIVE_REFRESH_TOKEN must have at least 32 bytes.");
  const expected = Buffer.from(`Bearer ${token}`);
  const app = createRefreshWorkerApp(2_000, true);
  app.post<{ Body: LiveRefreshRequest }>("/refresh", {
    onRequest: (request, reply, done) => {
      const actual = Buffer.from(request.headers.authorization ?? "");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) void reply.status(401).send({ status: "rejected" });
      done();
    },
    schema: { body: liveRefreshRequestSchema },
  }, async (request, reply) => {
    try {
      const pending = request.body.providerId === "viafrei" ? controller.requestSite(request.body)
        : await controller.request(request.body.providerId, "evseKeys" in request.body ? request.body.evseKeys : undefined);
      return reply.status(pending ? 202 : 204).send();
    }
    catch { return reply.status(503).send({ status: "unavailable" }); }
  });
  return app;
}
