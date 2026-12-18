import type { SiteStatusDispatch } from "../application/site-status-task.js";
import { HTTPRefreshSignal, type LiveRefreshSignaling } from "../application/candidate-availability.js";
import type { DeploymentRuntime, RuntimeEnvironment } from "./deployment-runtime.js";

export async function liveRefreshTransport(runtime: DeploymentRuntime, environment: RuntimeEnvironment = process.env): Promise<{
  readonly signal: LiveRefreshSignaling;
  readonly sites?: SiteStatusDispatch;
  readonly close: () => Promise<void>;
}> {
  const expected = runtime === "cloud-run" ? "cloud-tasks" : "vm-http";
  if ((environment.LIVE_REFRESH_TRANSPORT ?? expected) !== expected) {
    throw new Error("LIVE_REFRESH_TRANSPORT must match the selected deployment runtime.");
  }
  if (runtime === "vm") return {
    signal: new HTTPRefreshSignal(environment.LIVE_REFRESH_URL ?? "http://worker:8091/refresh", environment.LIVE_REFRESH_TOKEN ?? ""),
    close: () => Promise.resolve(),
  };
  // Keep the cloud SDK out of the default VM startup path.
  const { CloudTasksRefreshSignal, cloudLiveRefreshConfiguration } = await import("../application/cloud-tasks-refresh-signal.js");
  const configuration = cloudLiveRefreshConfiguration(environment);
  if (environment.NEXTSTOP_ENVIRONMENT === "staging" && !configuration.sites) {
    throw new Error("Staging live availability requires a separate private site queue.");
  }
  const signal = new CloudTasksRefreshSignal(configuration);
  return { signal, ...(configuration.sites ? { sites: signal } : {}), close: () => signal.close() };
}
