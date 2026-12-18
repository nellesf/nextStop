import { siteStatusLimits, type SiteStatusTask } from "./site-status-task.js";
import { createHash } from "node:crypto";
import { CloudTasksClient, type protos } from "@google-cloud/tasks";
import type { LiveRefreshSignaling } from "./candidate-availability.js";
import { refreshRequest, type LiveRefreshRequest, type LiveRefreshTarget } from "./live-refresh-request.js";
import type { RuntimeEnvironment } from "../runtime/deployment-runtime.js";

export const cloudLiveRefreshLimits = {
  enqueueMilliseconds: 1_000,
  taskWindowMilliseconds: 60_000,
  maximumCachedAcknowledgements: 512,
  dispatchSeconds: 300,
  ecoMovementDispatchSeconds: 540,
} as const;

export interface CloudLiveRefreshConfiguration {
  readonly queue: string;
  readonly target: string;
  readonly serviceAccount: string;
  readonly audience: string;
  readonly sites?: CloudLiveRefreshConfiguration;
}

export function cloudLiveRefreshConfiguration(environment: RuntimeEnvironment): CloudLiveRefreshConfiguration {
  const queue = environment.LIVE_REFRESH_TASK_QUEUE ?? "";
  const serviceAccount = environment.LIVE_REFRESH_TASK_SERVICE_ACCOUNT ?? "";
  const match = /^projects\/([a-z][a-z0-9-]{4,61}[a-z0-9])\/locations\/[a-z]+-[a-z]+[0-9]\/queues\/[A-Za-z0-9_-]{1,100}$/u.exec(queue);
  const account = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@([a-z][a-z0-9-]{4,61}[a-z0-9])\.iam\.gserviceaccount\.com$/u.exec(serviceAccount);
  if (match === null || account === null || match[1] !== account[1]) {
    throw new Error("Live task queue and invoker service account must be configured in the same project.");
  }
  let url: URL;
  try { url = new URL(environment.LIVE_REFRESH_TASK_TARGET ?? ""); }
  catch { throw new Error("LIVE_REFRESH_TASK_TARGET must be the fixed HTTPS Cloud Run refresh endpoint."); }
  if (url.protocol !== "https:" || !/^[a-z0-9][a-z0-9.-]*\.run\.app$/u.test(url.hostname) ||
      url.username !== "" || url.password !== "" || url.port !== "" ||
      url.pathname !== "/refresh" || url.search !== "" || url.hash !== "") {
    throw new Error("LIVE_REFRESH_TASK_TARGET must be the fixed HTTPS Cloud Run refresh endpoint.");
  }
  const primary = { queue, target: url.toString(), serviceAccount, audience: url.origin };
  if (environment.SITE_REFRESH_TASK_QUEUE === undefined && environment.SITE_REFRESH_TASK_TARGET === undefined) return primary;
  if (environment.NEXTSTOP_ENVIRONMENT !== "staging") throw new Error("Separate site dispatch requires staging.");
  const sites = cloudLiveRefreshConfiguration({
    LIVE_REFRESH_TASK_QUEUE: environment.SITE_REFRESH_TASK_QUEUE,
    LIVE_REFRESH_TASK_TARGET: environment.SITE_REFRESH_TASK_TARGET,
    LIVE_REFRESH_TASK_SERVICE_ACCOUNT: serviceAccount,
  });
  if (sites.queue === queue || sites.audience === primary.audience ||
      sites.queue.split("/queues/")[0] !== queue.split("/queues/")[0]) {
    throw new Error("Site refresh requires a distinct worker and queue in the same region.");
  }
  return { ...primary, sites };
}

type TaskCreation = Promise<unknown> & { cancel?: () => void };
export interface LiveTaskCreating {
  createTask(request: protos.google.cloud.tasks.v2.ICreateTaskRequest,
    options: { readonly timeout: number; readonly retry: null }): TaskCreation;
  close(): Promise<void>;
}

/** The queue carries public data identifiers only. ADC supplies short-lived credentials. */
export class CloudTasksRefreshSignal implements LiveRefreshSignaling {
  private readonly acknowledgements = new Map<string, Promise<boolean>>();

  constructor(private readonly configuration: CloudLiveRefreshConfiguration,
    private readonly client: LiveTaskCreating = new CloudTasksClient(), private readonly now: () => number = Date.now) {}

  async signal(target: LiveRefreshTarget, demandStartedAt?: number): Promise<boolean> {
    const body = refreshRequest(target);
    const destination = body.providerId === "viafrei" && this.configuration.sites
      ? this.configuration.sites : this.configuration;
    // A cold national import may span many wall-clock minutes. A poll must never
    // become a new German refresh just because one of those minutes elapsed.
    // Swiss readings can expire within a search and keep their rolling window.
    const time = body.providerId === "ich_tanke_strom" ? this.now() : demandStartedAt ?? this.now();
    const window = Math.floor(time / cloudLiveRefreshLimits.taskWindowMilliseconds);
    const key = body.providerId === "viafrei"
      ? `viafrei:${body.projectionId}:${body.anchorLocationId}${body.includePowerGroups ? ":groups" : ""}`
      : "evseKeys" in body ? `ich_tanke_strom:${body.evseKeys.join(",")}` : body.providerId;
    const id = createHash("sha256").update(`${key}\0${destination.queue}\0${window}`).digest("hex");
    return this.once(id, body, destination);
  }

  async enqueueSite(task: SiteStatusTask): Promise<boolean> {
    if (!this.configuration.sites) throw new Error("Missing private site queue.");
    return this.once(task.receiptKey, task, this.configuration.sites);
  }

  private async once(id: string, body: LiveRefreshRequest | SiteStatusTask, destination: CloudLiveRefreshConfiguration) {
    // Coalesce the RPC itself, too. After eviction or replica changes the same
    // Cloud Tasks name still deduplicates delivery. Never cache a failed enqueue.
    const previous = this.acknowledgements.get(id);
    if (previous) return previous;
    const pending = this.enqueue(id, body, destination);
    if (this.acknowledgements.size >= cloudLiveRefreshLimits.maximumCachedAcknowledgements) {
      const oldest = this.acknowledgements.keys().next();
      if (!oldest.done) this.acknowledgements.delete(oldest.value);
    }
    this.acknowledgements.set(id, pending);
    let acknowledged = false;
    try {
      acknowledged = await pending;
      return acknowledged;
    } finally {
      if (!acknowledged && this.acknowledgements.get(id) === pending) this.acknowledgements.delete(id);
    }
  }

  private async enqueue(id: string, body: LiveRefreshRequest | SiteStatusTask, destination: CloudLiveRefreshConfiguration): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = this.client.createTask({
        parent: destination.queue,
        responseView: "BASIC",
        task: {
          name: `${destination.queue}/tasks/${id}`,
          dispatchDeadline: { seconds: "receiptKey" in body ? siteStatusLimits.taskSeconds : body.providerId === "ionity_ecomovement"
            ? cloudLiveRefreshLimits.ecoMovementDispatchSeconds : cloudLiveRefreshLimits.dispatchSeconds },
          httpRequest: {
            httpMethod: "POST", url: destination.target,
            headers: { "Content-Type": "application/json" },
            body: Buffer.from(JSON.stringify(body)),
            oidcToken: { serviceAccountEmail: destination.serviceAccount, audience: destination.audience },
          },
        },
      }, { timeout: cloudLiveRefreshLimits.enqueueMilliseconds, retry: null });
      // The outer deadline also covers lazy ADC/client initialization. A late,
      // ambiguous enqueue is safe because its deterministic task name is reused.
      await Promise.race([operation, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { operation.cancel?.(); } catch { /* Cancellation is best effort. */ }
          reject(Object.assign(new Error("Live task enqueue timed out."), { code: 4 }));
        }, cloudLiveRefreshLimits.enqueueMilliseconds);
      })]);
      return true;
    } catch (error) {
      // gRPC ALREADY_EXISTS includes tasks completed recently. Repeated calls
      // must neither create another job nor reveal task metadata to the app.
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (("receiptKey" in body || body.providerId === "viafrei") && typeof code === "number" && [1, 2, 4, 8, 10, 13, 14].includes(code)) {
        throw new Error("Site task acknowledgement temporarily unavailable.", { cause: error });
      }
      return code === 6;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  async close(): Promise<void> { await this.client.close(); }
}
