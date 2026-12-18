import { randomUUID } from "node:crypto";
import type { LiveRefreshLease } from "../persistence/live-refresh-control.js";
import { fileURLToPath } from "node:url";

import type { Pool } from "pg";
import { germanLiveProviderIds, liveProviderIds, type GermanLiveProviderId, type LiveProviderId, type NormalizedAvailabilityObservation } from "../domain/live-provider.js";
import { downloadGermanLiveFeed } from "../providers/mobilithek/live-provider.js";
import type { GermanSiteInventoryDiagnostic } from "../providers/mobilithek/relay-diagnostics.js";
import type { germanStaticCatalogueReader } from "../providers/mobilithek/site-inventories.js";
import { publishGermanSiteCatalogue } from "../persistence/german-site-inventory-writer.js";

import {
  importStaticProjection,
  type StaticProjectionImportResult,
  type StaticProviderDataset,
} from "../application/static-projection-importer.js";
import { AvailabilitySnapshotWriter } from "../persistence/availability-snapshot-writer.js";
import { createDatabasePool } from "../persistence/database.js";
import { readBundesnetzagenturCSV } from "../providers/bundesnetzagentur/csv-provider.js";
import {
  downloadLatestBundesnetzagenturDataset,
  type BundesnetzagenturDatasetArtifact,
} from "../providers/bundesnetzagentur/dataset-downloader.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { ichTankeStromDescriptor } from "../providers/ich-tanke-strom/descriptor.js";
import type { IchTankeStromFeed } from "../providers/ich-tanke-strom/feed-client.js";
import { downloadOcpiLocations, readOcpiLocations } from "../providers/ich-tanke-strom/ocpi-locations.js";
import { SwissLiveClient } from "../providers/ich-tanke-strom/swiss-live-client.js";
import { readIchTankeStromLiveFeed } from "../providers/ich-tanke-strom/live-provider.js";
import { readIchTankeStromStaticFeed } from "../providers/ich-tanke-strom/static-provider.js";
import { ProjectionWriter, type ProjectionBuildObserver } from "../persistence/projection-writer.js";

const writeBatchSize = 1_000;

export type StaticRefreshResult =
  | StaticProjectionImportResult
  | Readonly<{
      kind: "retained";
      projectionId: string;
      unavailableSources: readonly string[];
    }>;

export type LiveRefreshResult =
  | Readonly<{ kind: "unchanged"; snapshotId: string }>
  | Readonly<{
      kind: "published";
      snapshotId: string;
      recordCount: number;
      quarantineCount: number;
    }>;

export interface ProviderRefreshDependencies {
  readonly reportInventory?: (provider: GermanLiveProviderId, diagnostic: GermanSiteInventoryDiagnostic) => void;
  readonly downloadBundesnetzagentur?: () => Promise<BundesnetzagenturDatasetArtifact>;
  readonly downloadGermanFeed?: typeof downloadGermanLiveFeed;
  readonly readGermanCatalogue?: ReturnType<typeof germanStaticCatalogueReader>;
  readonly downloadSwissFeed?: (kind: "static" | "live") => Promise<IchTankeStromFeed>;
  readonly downloadSwissLocations?: typeof downloadOcpiLocations;
  readonly swissEVSEKeys?: readonly string[];
  readonly swissLiveClient?: SwissLiveClient;
  readonly now?: () => Date;
  readonly onProgress?: ProjectionBuildObserver;
  readonly liveRefreshLease?: LiveRefreshLease;
  readonly inlineLiveRetention?: boolean;
}

export async function refreshStaticProviders(
  pool: Pool,
  dependencies: ProviderRefreshDependencies = {},
): Promise<StaticRefreshResult> {
  const now = dependencies.now ?? (() => new Date());
  const downloadBundesnetzagentur =
    dependencies.downloadBundesnetzagentur ?? downloadLatestBundesnetzagenturDataset;
  let bundesnetzagentur: BundesnetzagenturDatasetArtifact | undefined;
  let swiss: IchTankeStromFeed | undefined;
  const unavailableSources: string[] = [];

  try {
    try {
      bundesnetzagentur = await downloadBundesnetzagentur();
    } catch {
      unavailableSources.push(bundesnetzagenturDescriptor.id);
    }
    try {
      swiss = dependencies.downloadSwissFeed
        ? await dependencies.downloadSwissFeed("static")
        : await (dependencies.downloadSwissLocations ?? downloadOcpiLocations)({ now });
    } catch {
      unavailableSources.push(ichTankeStromDescriptor.id);
    }

    const projectionWriter = new ProjectionWriter(pool);
    if (unavailableSources.length > 0) {
      const activeProjectionId = await projectionWriter.activeProjectionId();
      if (activeProjectionId !== undefined) {
        return {
          kind: "retained",
          projectionId: activeProjectionId,
          unavailableSources: unavailableSources.toSorted(),
        };
      }
    }

    const datasets: StaticProviderDataset[] = [];
    if (bundesnetzagentur !== undefined) {
      datasets.push({
        providerId: bundesnetzagenturDescriptor.id,
        datasetHash: bundesnetzagentur.sha256,
        observedAt: bundesnetzagentur.observedAt,
        records: readBundesnetzagenturCSV({
          filePath: bundesnetzagentur.filePath,
          observedAt: bundesnetzagentur.observedAt,
          fetchedAt: bundesnetzagentur.fetchedAt,
        }),
      });
    }
    if (swiss !== undefined) {
      const records = (dependencies.downloadSwissFeed ? readIchTankeStromStaticFeed : readOcpiLocations)(
        swiss.payload, swiss.observedAt, swiss.fetchedAt,
      );
      if (!records.some(row => row.kind === "observation")) {
        throw new Error("No usable Swiss charging locations; keeping the active projection.");
      }
      datasets.push({
        providerId: ichTankeStromDescriptor.id,
        datasetHash: swiss.sha256,
        observedAt: swiss.observedAt,
        records,
      });
    }
    if (datasets.length === 0) {
      throw new Error("No static charging provider could be refreshed.");
    }
    // Only the scheduled static job supplies this reader, after validating
    // the authority feeds and before pinning site proofs for the new projection.
    if (bundesnetzagentur && dependencies.readGermanCatalogue) {
      for (const provider of germanLiveProviderIds) {
        const catalogue = await dependencies.readGermanCatalogue(provider, diagnostic => {
          try { dependencies.reportInventory?.(provider, diagnostic); } catch { /* No effect on publication. */ }
        });
        // A provider outage cannot replace a complete directory with an empty
        // catalogue or advance the timestamp of its last successful check.
        if (catalogue?.siteInventories.length) await publishGermanSiteCatalogue(pool, provider, catalogue, now());
      }
    }
    return await importStaticProjection(pool, datasets, unavailableSources, now, dependencies.onProgress);
  } finally {
    await bundesnetzagentur?.cleanup();
  }
}

export async function refreshSwissLiveAvailability(
  pool: Pool,
  dependencies: ProviderRefreshDependencies = {},
): Promise<LiveRefreshResult> {
  const now = dependencies.now ?? (() => new Date());
  if (!dependencies.downloadSwissFeed) {
    const client = dependencies.swissLiveClient ?? new SwissLiveClient({ now });
    const result = await client.read(dependencies.swissEVSEKeys);
    return publishLiveObservations(new AvailabilitySnapshotWriter(pool), ichTankeStromDescriptor.id,
      result, result.observations, 0, now, dependencies);
  }
  const feed = await dependencies.downloadSwissFeed("live");
  if (
    now().getTime() - Date.parse(feed.observedAt) >
    ichTankeStromDescriptor.maximumLiveAgeSeconds * 1_000
  ) {
    throw new Error("ich-tanke-strom live feed is stale.");
  }
  const writer = new AvailabilitySnapshotWriter(pool);
  const activeSnapshotId = await writer.activeSnapshotIdForHash(
    ichTankeStromDescriptor.id,
    feed.sha256,
  );
  if (activeSnapshotId !== undefined) {
    return { kind: "unchanged", snapshotId: activeSnapshotId };
  }
  const parsed = readIchTankeStromLiveFeed(
    feed.payload,
    feed.observedAt,
    feed.fetchedAt,
  );
  return publishLiveObservations(writer, ichTankeStromDescriptor.id, feed, parsed.observations, parsed.quarantines.length, now, dependencies);
}

export async function refreshLiveProvider(
  pool: Pool, providerId: LiveProviderId, dependencies: ProviderRefreshDependencies = {},
): Promise<LiveRefreshResult> {
  if (providerId === "ich_tanke_strom") return refreshSwissLiveAvailability(pool, dependencies);
  const now = dependencies.now ?? (() => new Date());
  const writer = new AvailabilitySnapshotWriter(pool);
  const scope = await writer.germanRefreshScope(providerId);
  const feed = await (dependencies.downloadGermanFeed ?? downloadGermanLiveFeed)(providerId, {
    now, ...(scope.cursor ? { cursor: scope.cursor } : {}),
    ...(scope.unconfirmedCatalogAt ? { unconfirmedCatalogAt: scope.unconfirmedCatalogAt } : {}),
    reportInventory: diagnostic => {
      try { dependencies.reportInventory?.(providerId, diagnostic); } catch { /* No effect on publication. */ }
    },
  });
  const current = now().getTime();
  if (![feed.observedAt, feed.fetchedAt].every(time => Number.isFinite(Date.parse(time)) && Date.parse(time) <= current)) {
    throw new Error("German availability has an invalid or future timestamp.");
  }
  const publication = { kind: feed.kind, projectionId: scope.projectionId,
    ...(feed.inventoryScope ? { inventoryScope: feed.inventoryScope } : {}),
    ...(feed.siteInventories !== undefined ? { siteInventories: feed.siteInventories } : {}),
    ...(feed.geographicClaims !== undefined ? { geographicClaims: feed.geographicClaims } : {}),
    ...(feed.relayCursorAt ? { relayCursorAt: feed.relayCursorAt } : {}),
    ...(feed.retainedRelayFullAt ? { retainedRelayFullAt: feed.retainedRelayFullAt } : {}),
    ...(feed.withdrawnSiteInventoryIds ? { withdrawnSiteInventoryIds: feed.withdrawnSiteInventoryIds } : {}) };
  const active = await writer.confirmGermanSourceHash(providerId, feed.sha256, feed.observedAt, feed.fetchedAt,
    publication, dependencies.liveRefreshLease);
  if (active !== undefined) return { kind: "unchanged", snapshotId: active };
  return publishLiveObservations(writer, providerId, feed, feed.observations, feed.quarantineCount, now, dependencies, publication);
}

async function publishLiveObservations(
  writer: AvailabilitySnapshotWriter, providerId: LiveProviderId,
  feed: { readonly sha256: string; readonly observedAt: string; readonly fetchedAt: string },
  observations: readonly NormalizedAvailabilityObservation[], quarantineCount: number,
  now: () => Date, dependencies: ProviderRefreshDependencies,
  germanPublication?: Parameters<AvailabilitySnapshotWriter["publish"]>[5],
): Promise<LiveRefreshResult> {
  const snapshotId = randomUUID();
  await writer.create({
    id: snapshotId,
    providerId,
    sourceHash: feed.sha256,
    observedAt: feed.observedAt,
    fetchedAt: feed.fetchedAt,
  });
  try {
    let recordCount = 0;
    const catalogKeys = germanPublication?.siteInventories === undefined ? undefined
      : new Set(germanPublication.siteInventories.flatMap(site => site.points.flatMap(point => {
        const alternate = point.circleKCabinet?.alternate?.evseKey;
        return alternate ? [point.evseKey, alternate] : [point.evseKey];
      })));
    for (let offset = 0; offset < observations.length; offset += writeBatchSize) {
      recordCount += await writer.write(
        snapshotId,
        observations.slice(offset, offset + writeBatchSize),
        germanPublication,
        catalogKeys,
      );
    }
    const publishedId = await writer.publish(
      snapshotId,
      recordCount,
      quarantineCount,
      now().toISOString(),
      dependencies.liveRefreshLease,
      germanPublication,
      providerId === ichTankeStromDescriptor.id && !dependencies.downloadSwissFeed,
    );
    if (publishedId !== snapshotId) return { kind: "unchanged", snapshotId: publishedId };
    if (dependencies.inlineLiveRetention !== false) {
      await writer.pruneBefore(
        new Date(
          now().getTime() -
            ichTankeStromDescriptor.liveSnapshotRetentionHours * 60 * 60 * 1_000,
        ).toISOString(),
      );
    }
    return {
      kind: "published",
      snapshotId,
      recordCount,
      quarantineCount,
    };
  } catch (error) {
    await writer.fail(snapshotId, failureCode(error));
    throw error;
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined) {
    throw new Error("DATABASE_URL is required.");
  }
  const pool = createDatabasePool(connectionString);
  try {
    const staticResult = await refreshStaticProviders(pool);
    const live = await Promise.all(liveProviderIds.map(async (providerId) => {
      try { return { providerId, ...await refreshLiveProvider(pool, providerId) }; }
      catch (error) { process.exitCode = 1; return { providerId, kind: "failed", failure: failureCode(error) }; }
    }));
    process.stdout.write(`${JSON.stringify({ static: staticResult, live })}\n`);
  } finally {
    await pool.end();
  }
}

function failureCode(error: unknown): string {
  return error instanceof Error ? error.name.slice(0, 100) : "UnknownImportFailure";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
