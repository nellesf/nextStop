import { siteTaskSchemas, type SiteStatusTask } from "../application/site-status-task.js";
import type { FastifyInstance } from "fastify";
import { OAuth2Client } from "google-auth-library";
import type { LiveProviderId } from "../domain/live-provider.js";
import { liveRefreshRequestSchema, type LiveRefreshRequest, type SiteRefreshHandler } from "../application/live-refresh-request.js";
import type { SearchAuthenticating } from "../api/bearer-authentication.js";
import type { CloudLiveRefreshConfiguration } from "../application/cloud-tasks-refresh-signal.js";
import type { LiveRefreshLease, LiveRefreshLeasing } from "../persistence/live-refresh-control.js";
import { createRefreshWorkerApp } from "./demand-live-refresh.js";

/** No background promise: Cloud Tasks receives success only after publication and lease completion. */
export class CloudLiveRefresh {
  private active = 0;

  constructor(private readonly control: LiveRefreshLeasing,
    private readonly refresh: (lease: LiveRefreshLease, swissEVSEKeys?: readonly string[]) => Promise<unknown>,
    private readonly concurrency: 1 | 2 = 1) {}

  async run(providerId: LiveProviderId, swissEVSEKeys?: readonly string[]): Promise<"completed" | "retry"> {
    if (swissEVSEKeys !== undefined && providerId !== "ich_tanke_strom") throw new Error("Non-Swiss EVSE scope.");
    // A timed-out Cloud Run request can still be unwinding. Count it until lease cleanup completes.
    if (this.active >= this.concurrency) return "retry";
    this.active++;
    try { return await this.runWithLease(providerId, swissEVSEKeys); }
    finally { this.active--; }
  }

  private async runWithLease(providerId: LiveProviderId, swissEVSEKeys?: readonly string[]): Promise<"completed" | "retry"> {
    const claim = await this.control.acquire(providerId, swissEVSEKeys);
    if (claim.lease === undefined) return claim.pending || claim.retryable === true ? "retry" : "completed";
    let success = false;
    try {
      await this.refresh(claim.lease, swissEVSEKeys);
      success = true;
    } finally { await this.control.finish(claim.lease, success); }
    return "completed";
  }
}

interface TaskTokenVerifying {
  verifyIdToken(options: { readonly idToken: string; readonly audience: string }): Promise<{
    getPayload(): { readonly email?: string; readonly email_verified?: boolean } | undefined;
  }>;
}

/** Cloud Run IAM is mandatory; this also verifies the fixed task identity and audience in the application. */
export class GoogleTaskAuthenticator implements SearchAuthenticating {
  constructor(private readonly configuration: Pick<CloudLiveRefreshConfiguration, "audience" | "serviceAccount">,
    private readonly verifier: TaskTokenVerifying = new OAuth2Client({ transporterOptions: {
      timeout: 2_000, retry: false, retryConfig: { retry: 0, noResponseRetries: 0, totalTimeout: 2_000 },
    } })) {}
  async isAuthorized(authorization: string | undefined): Promise<boolean> {
    if (authorization === undefined || authorization.length > 8_192 || !authorization.startsWith("Bearer ")) return false;
    try {
      const ticket = await this.verifier.verifyIdToken({ idToken: authorization.slice(7), audience: this.configuration.audience });
      const payload = ticket.getPayload();
      return payload?.email_verified === true && payload.email === this.configuration.serviceAccount;
    } catch { return false; }
  }
}

// Acknowledge valid deliveries left over from an older revision without opening a
// database connection, scheduling follow-up work or contacting a provider.
export function createDisabledRefreshApp(authenticator: SearchAuthenticating, sitesOnly: boolean): FastifyInstance {
  const app = createRefreshWorkerApp(5_000, !sitesOnly, sitesOnly);
  app.get("/health", () => ({ status: "ok" }));
  app.post("/refresh", {
    onRequest: async (request, reply) => {
      if (!await authenticator.isAuthorized(request.headers.authorization)) return reply.status(401).send({ status: "rejected" });
    },
    schema: { body: sitesOnly ? { oneOf: [...liveRefreshRequestSchema.oneOf, ...siteTaskSchemas] } : liveRefreshRequestSchema },
  }, (_request, reply) => reply.status(204).send());
  return app;
}

export function createCloudLiveRefreshApp(controller: CloudLiveRefresh | undefined, authenticator: SearchAuthenticating,
  failure: (provider: LiveRefreshRequest["providerId"] | SiteStatusTask["providerId"], error: unknown) => void = () => {}, refreshSite?: SiteRefreshHandler,
  targeted?: (task: SiteStatusTask) => Promise<void>): FastifyInstance {
  const app = createRefreshWorkerApp(5_000, controller !== undefined, targeted !== undefined);
  app.get("/health", () => ({ status: "ok" }));
  app.post<{ Body: LiveRefreshRequest | SiteStatusTask }>("/refresh", {
    onRequest: async (request, reply) => {
      if (!await authenticator.isAuthorized(request.headers.authorization)) return reply.status(401).send({ status: "rejected" });
    },
    schema: { body: targeted ? { oneOf: [...liveRefreshRequestSchema.oneOf,...siteTaskSchemas] } : liveRefreshRequestSchema },
  }, async (request, reply) => {
    try {
      if ("receiptKey" in request.body) {
        if (!targeted) return reply.status(400).send({ status: "rejected" });
        await targeted(request.body);
        return reply.status(204).send();
      }
      if (request.body.providerId === "viafrei") {
        if (refreshSite === undefined) return reply.status(503).send({ status: "unavailable" });
        await refreshSite(request.body);
        return reply.status(204).send();
      }
      if (!controller) return reply.status(400).send({ status: "rejected" });
      const keys = "evseKeys" in request.body ? request.body.evseKeys : undefined;
      if (await controller.run(request.body.providerId, keys) === "completed") return reply.status(204).send();
    } catch (error) { failure(request.body.providerId, error); }
    // Never acknowledge busy leases, failed fetches, fencing failures or failed
    // lease cleanup as success. The queue's bounded backoff controls retries.
    return reply.status(503).header("Retry-After", "60").send({ status: "retry" });
  });
  return app;
}
