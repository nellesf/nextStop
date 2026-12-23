import { cloudLiveRefreshConfiguration } from "./application/cloud-tasks-refresh-signal.js";
import { createDisabledRefreshApp, GoogleTaskAuthenticator } from "./jobs/cloud-live-refresh.js";
import { deploymentRuntime, httpShutdownGraceMilliseconds } from "./runtime/deployment-runtime.js";
import { installHTTPShutdown } from "./runtime/graceful-shutdown.js";

// Deployed as a separate IAM-private service, never as a public-origin sidecar.
const runtime = deploymentRuntime();
if (runtime !== "cloud-run") throw new Error("The task live worker requires the staging Cloud Run runtime.");
const configuration = cloudLiveRefreshConfiguration(process.env);
const sitesOnly = process.env.LIVE_REFRESH_SCOPE === "sites";
if (process.env.LIVE_REFRESH_SCOPE !== undefined && (!sitesOnly || process.env.NEXTSTOP_ENVIRONMENT !== "staging")) {
  throw new Error("Unexpected refresh worker scope.");
}
const port = Number(process.env.PORT ?? "8080");
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("PORT is invalid.");
const app = createDisabledRefreshApp(new GoogleTaskAuthenticator(configuration), sitesOnly);
installHTTPShutdown(app, { graceMilliseconds: httpShutdownGraceMilliseconds(runtime) });
await app.listen({ host: "0.0.0.0", port });
