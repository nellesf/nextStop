import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { liveProviderIds, type LiveProviderId } from "../domain/live-provider.js";
import type { LiveRefreshLease, LiveRefreshLeasing } from "../persistence/live-refresh-control.js";

export class DemandLiveRefresh {
  private readonly active = new Map<LiveProviderId, Promise<void>>();
  private stopping = false;
  constructor(private readonly control: LiveRefreshLeasing, private readonly refresh: (lease: LiveRefreshLease) => Promise<unknown>,
    private readonly failure: () => void = () => {}) {}
  async request(providerId: LiveProviderId): Promise<boolean> {
    if (this.stopping) return false;
    if (this.active.has(providerId)) return true;
    const claim = await this.control.acquire(providerId);
    if (claim.lease !== undefined) {
      const lease = claim.lease;
      this.active.set(providerId, this.run(lease).finally(() => { this.active.delete(providerId); }));
    }
    return claim.pending;
  }
  async stop(): Promise<void> { this.stopping = true; await Promise.all(this.active.values()); }
  private async run(lease: LiveRefreshLease): Promise<void> {
    let success = false;
    try { await this.refresh(lease); success = true; } catch { this.failure(); }
    finally { await this.control.finish(lease, success).catch(() => this.failure()); }
  }
}

/** Docker-internal only. Only the public identifiers of supported feeds enter this endpoint. */
export function createLiveRefreshApp(controller: DemandLiveRefresh, token: string): FastifyInstance {
  if (Buffer.byteLength(token) < 32) throw new Error("LIVE_REFRESH_TOKEN must have at least 32 bytes.");
  const expected = Buffer.from(`Bearer ${token}`);
  const app = Fastify({ logger: false, bodyLimit: 128, requestTimeout: 2_000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler((_error, _request, reply) => reply.status(400).send({ status: "rejected" }));
  app.post<{ Body: { providerId: LiveProviderId } }>("/refresh", {
    onRequest: (request, reply, done) => {
      const actual = Buffer.from(request.headers.authorization ?? "");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) void reply.status(401).send({ status: "rejected" });
      done();
    },
    schema: { body: { type: "object", additionalProperties: false, required: ["providerId"],
      properties: { providerId: { enum: liveProviderIds, type: "string" } } } },
  }, async (request, reply) => {
    try { return reply.status(await controller.request(request.body.providerId) ? 202 : 204).send(); }
    catch { return reply.status(503).send({ status: "unavailable" }); }
  });
  return app;
}
