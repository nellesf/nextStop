import { createCallBudget } from "./providers/preferred-sources/budget.js";
import { researchSites } from "./providers/preferred-sources/openai.js";
import { alternatives, identityEvidence } from "./providers/preferred-sources/alternatives.js";
import type { ResearchSources } from "./jobs/preferred-sites.js";
import { GermanSiteStatusClient } from "./providers/mobilithek/site-status.js";
import { publishSiteStatus } from "./jobs/site-status.js";
import { cloudLiveRefreshConfiguration } from "./application/cloud-tasks-refresh-signal.js";
import { CloudLiveRefresh, createCloudLiveRefreshApp, GoogleTaskAuthenticator } from "./jobs/cloud-live-refresh.js";
import { refreshLiveProvider } from "./jobs/refresh-providers.js";
import { createDatabasePool } from "./persistence/database.js";
import { PostgresLiveRefreshControl } from "./persistence/live-refresh-control.js";
import { deploymentRuntime, httpShutdownGraceMilliseconds } from "./runtime/deployment-runtime.js";
import { installHTTPShutdown } from "./runtime/graceful-shutdown.js";
import { ViaFreiClient } from "./providers/viafrei/client.js";
import { SwissLiveClient } from "./providers/ich-tanke-strom/swiss-live-client.js";
import { relayFailure } from "./providers/mobilithek/relay-diagnostics.js";
import { downloadGermanLiveFeed, sharedGermanDownloader } from "./providers/mobilithek/live-provider.js";
import { refreshViaFreiSite } from "./persistence/viafrei-cache.js";

// Deployed as a separate IAM-private service, never as a public-origin sidecar.
const runtime = deploymentRuntime();
if (runtime !== "cloud-run") throw new Error("The task live worker requires the staging Cloud Run runtime.");
const configuration = cloudLiveRefreshConfiguration(process.env);
const sitesOnly = process.env.LIVE_REFRESH_SCOPE === "sites";
if (process.env.LIVE_REFRESH_SCOPE !== undefined && (!sitesOnly || process.env.NEXTSTOP_ENVIRONMENT !== "staging")) {
  throw new Error("Unexpected refresh worker scope.");
}
const databaseURL = process.env.DATABASE_URL;
if (databaseURL === undefined) throw new Error("DATABASE_URL is required.");
const port = Number(process.env.PORT ?? "8080");
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("PORT is invalid.");
const pool = createDatabasePool(databaseURL, {
  applicationName: sitesOnly ? "nextstop-sites-task" : "nextstop-live-task", maxConnections: 2,
  queryTimeoutMilliseconds: 35_000, statementTimeoutMilliseconds: 30_000,
});
const controlPool = sitesOnly ? undefined : createDatabasePool(databaseURL, {
  applicationName: "nextstop-live-task-control", maxConnections: 1,
  queryTimeoutMilliseconds: 5_000, statementTimeoutMilliseconds: 3_000,
});
const swissLiveClient = new SwissLiveClient();
const parallel = !sitesOnly && process.env.NEXTSTOP_ENVIRONMENT === "staging";
const downloadGermanFeed = parallel ? sharedGermanDownloader() : downloadGermanLiveFeed;
const controller = !controlPool ? undefined : new CloudLiveRefresh(new PostgresLiveRefreshControl(controlPool),
  (lease, swissEVSEKeys) => refreshLiveProvider(pool, lease.providerId, {
    liveRefreshLease: lease, inlineLiveRetention: false, swissLiveClient, downloadGermanFeed,
    reportInventory(provider, diagnostic) {
      process.stdout.write(JSON.stringify({ event: "german_site_inventory", provider, ...diagnostic }) + "\n");
    },
    ...(swissEVSEKeys === undefined ? {} : { swissEVSEKeys }),
  }), parallel ? 2 : 1);
const viaFrei = new ViaFreiClient();
const german = new GermanSiteStatusClient({
  reportExpired(provider, ageSeconds) {
    process.stdout.write(JSON.stringify({ event: "station_feed_expired", provider, ageSeconds }) + "\n");
  },
});
function researchSources(): ResearchSources | undefined {
  if (!sitesOnly || process.env.NEXTSTOP_OPENAI_RESEARCH !== "true") return;
  const key = process.env.OPENAI_API_KEY;
  if (!key || /\s/u.test(key)) throw new Error("Missing or invalid site research configuration.");
  return {
    reserve: createCallBudget(process.env, undefined, summary => {
      process.stdout.write(JSON.stringify({event:"station_reservation_denied", ...summary}) + "\n");
    }),
    research: (sites,signal,deviceReview) => {
      const started = performance.now();
      return researchSites(sites,signal,key,fetch, summary => {
        process.stdout.write(JSON.stringify({event:"station_model_call",budget:deviceReview ? "device" : "automation",
          elapsedMs:Math.round(performance.now()-started),...summary}) + "\n");
      });
    },
    alternatives: async (rows,brand,signal) => {
      const center = rows[0];
      if (!center) return [];
      try {
        signal.throwIfAborted();
        const nearby = await german.discover(center, signal);
        const options = await alternatives(rows, brand, nearby);
        const evidence = options.length ? [] : await identityEvidence(rows, brand, nearby);
        if (!options.length) {
          process.stdout.write(JSON.stringify({event:"station_inventory_lookup", reason:"no_match",
            identities:evidence.reduce((sum, item) => sum + item.outlets.length, 0)}) + "\n");
        }
        return { options, evidence };
      } catch (error) {
        process.stdout.write(JSON.stringify({event:"station_inventory_lookup", reason:relayFailure(error).reason}) + "\n");
        return [];
      }
    },
    report: counts => process.stdout.write(JSON.stringify({event:"station_research",...counts}) + "\n"),
  };
}
const preferred = researchSources();
const sources = { ...(preferred && {preferred}), viaFrei, swiss: swissLiveClient, german };
const app = createCloudLiveRefreshApp(controller, new GoogleTaskAuthenticator(configuration), (provider, error) => {
  process.stderr.write(JSON.stringify({ event: "live_task_refresh_failed", provider, ...relayFailure(error) }) + "\n");
}, (site) => refreshViaFreiSite(pool, site, viaFrei),
sitesOnly ? task => publishSiteStatus(pool,task,sources, error => {
  process.stderr.write(JSON.stringify({ event: "site_lookup_failed", provider: task.providerId, ...relayFailure(error) }) + "\n");
}) : undefined);
app.addHook("onClose", async () => { await controlPool?.end(); await pool.end(); });
installHTTPShutdown(app, { graceMilliseconds: httpShutdownGraceMilliseconds(runtime) });
await app.listen({ host: "0.0.0.0", port });
