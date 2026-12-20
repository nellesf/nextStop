import { createHash, randomUUID } from "node:crypto";

import type { Pool } from "pg";

import { assignMotorwayServiceAreas } from "../domain/motorway-service-areas.js";
import {
  buildPassengerCarChargingProjection,
} from "../domain/passenger-car-charging-projection.js";
import { passengerCarAccessPolicyVersion } from "../domain/passenger-car-access.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { blockUnresolvedKeys } from "../providers/bundesnetzagentur/unresolved-keys.js";
import { reviewedMotorwaySites } from "../providers/mobilithek/reviewed-sites.js";
import { distinguishMeteredPairs, meteredPairInventoryFingerprint } from "../providers/viafrei/eround-metered-pairs.js";
import { applyConfirmedOperatorInventories } from "../persistence/apply-confirmed-operator-inventories.js";
import { applyOperatorPower } from "../persistence/apply-operator-power.js";
import { readStaticMotorwayInput, staticSiteInventoryFingerprint } from "../persistence/static-site-inventory-input.js";
import type {
  NormalizedChargingLocation,
  NormalizedLocationObservation,
  QuarantinedProviderRecord,
} from "../domain/normalized-charging.js";
import {
  ProjectionWriter,
  type ProjectionBuildObserver,
  type ProjectionCounts,
  type QuarantineInput,
} from "../persistence/projection-writer.js";
import { staticInputFingerprint, type ParsedStaticProviderDataset } from "./static-input-fingerprint.js";

const writeBatchSize = 250;
const reviewedRoadsHash = createHash("sha256").update(JSON.stringify(reviewedMotorwaySites)).digest("hex");
const projectionPolicyVersion =
  `conditional-charging-campus-v1-${passengerCarAccessPolicyVersion}-operator-inventory-v1-plenitude-cables-v1-motorway-sides-v6-operator-power-v3-${reviewedRoadsHash}`;

export type StaticProviderRecordResult =
  | Readonly<{ kind: "observation"; observation: NormalizedLocationObservation }>
  | Readonly<{
      kind: "quarantine";
      quarantine: QuarantinedProviderRecord;
      rawPayload: Readonly<Record<string, unknown>>;
    }>;

export interface StaticProviderDataset {
  readonly providerId: string;
  readonly datasetHash: string;
  readonly observedAt: string;
  readonly records:
    | Iterable<StaticProviderRecordResult>
    | AsyncIterable<StaticProviderRecordResult>;
}

export type StaticProjectionImportResult =
  | Readonly<{ kind: "unchanged"; projectionId: string }>
  | Readonly<{ kind: "published"; projectionId: string; counts: ProjectionCounts }>;

export async function importStaticProjection(
  pool: Pool,
  datasets: readonly StaticProviderDataset[],
  unavailableSources: readonly string[],
  now: () => Date = () => new Date(),
  observe: ProjectionBuildObserver = () => undefined,
): Promise<StaticProjectionImportResult> {
  validateDatasets(datasets);
  const activeSources = datasets.map(({ providerId }) => providerId).toSorted();
  const sortedUnavailableSources = [...new Set(unavailableSources)].toSorted();
  const asOf = now();
  const register = datasets.find(dataset => dataset.providerId === bundesnetzagenturDescriptor.id);
  const input = register ? await readStaticMotorwayInput(pool, asOf) : undefined;
  const sites = input?.sites ?? [], claims = input?.claims ?? [], meteredSites = input?.meteredSites;
  const siteHash = staticSiteInventoryFingerprint(sites, asOf, register?.observedAt, claims);
  const eround = input?.eround ?? [];
  const blockedKeys = new Set(input?.blockedKeys);
  const powerHash = createHash("sha256").update(JSON.stringify([input?.blockedKeys,
    eround.map(site => [site.contentHash,site.installationId,site.locationId,
      register && Date.parse(site.observedAt) >= Date.parse(register.observedAt)])])).digest("hex");
  const inventoryHash = powerHash + ":" + (meteredSites ? siteHash + ":" + meteredPairInventoryFingerprint(meteredSites) : siteHash);
  const sourceDatasetHash = combinedDatasetHash(datasets, sortedUnavailableSources, inventoryHash);
  const writer = new ProjectionWriter(pool, observe);
  const activeProjectionId = await writer.activeProjectionIdForHash(sourceDatasetHash);
  if (activeProjectionId !== undefined) {
    return { kind: "unchanged", projectionId: activeProjectionId };
  }

  const parsedDatasets: ParsedStaticProviderDataset[] = [];
  for (const dataset of datasets) {
    const records: StaticProviderRecordResult[] = [];
    for await (const record of dataset.records) records.push(record);
    const reconciled = dataset === register && meteredSites?.size
      ? distinguishMeteredPairs(records, meteredSites, sites, claims)
      : records;
    parsedDatasets.push({ ...dataset, records: reconciled });
  }
  const inputContentHash = staticInputFingerprint(
    parsedDatasets, sortedUnavailableSources, `${projectionPolicyVersion}:${inventoryHash}`,
  );
  const equivalentProjectionId = await writer.reuseEquivalentInput(
    inputContentHash, sourceDatasetHash, now().toISOString(),
  );
  if (equivalentProjectionId !== undefined) {
    return { kind: "unchanged", projectionId: equivalentProjectionId };
  }

  const projectionId = randomUUID();
  const builtAt = now().toISOString();
  await writer.create({
    id: projectionId,
    sourceDatasetHash,
    inputContentHash,
    sourceObservedAt: datasets.map(({ observedAt }) => observedAt).toSorted().at(-1) as string,
    builtAt,
    coverageStatus: sortedUnavailableSources.length === 0 ? "complete" : "degraded",
    activeSources,
    unavailableSources: sortedUnavailableSources,
  });
  try {
    const locations: NormalizedChargingLocation[] = [];
    const observations: NormalizedLocationObservation[] = [];
    const quarantines: QuarantineInput[] = [];
    let quarantineCount = 0;

    for (const dataset of parsedDatasets) {
      for (const result of dataset.records) {
        if (result.kind === "observation") {
          if (dataset.providerId === register?.providerId) {
            blockUnresolvedKeys(result.observation.rawPayload, blockedKeys, result.observation.location.chargingPoints);
          }
          observations.push(result.observation);
          locations.push(result.observation.location);
          if (observations.length >= writeBatchSize) {
            await writer.writeObservations(projectionId, observations.splice(0));
          }
        } else {
          if (dataset.providerId === register?.providerId) blockUnresolvedKeys(result.rawPayload, blockedKeys);
          quarantineCount += 1;
          quarantines.push({
            providerId: dataset.providerId,
            summary: result.quarantine,
            rawPayload: result.rawPayload,
          });
          if (quarantines.length >= writeBatchSize) {
            await writer.writeQuarantines(projectionId, quarantines.splice(0));
          }
        }
      }
    }
    await writer.writeObservations(projectionId, observations);
    await writer.writeQuarantines(projectionId, quarantines);

    const reconciledLocations = sites.length > 0
      ? await applyConfirmedOperatorInventories(pool, projectionId, locations, sites, asOf)
      : locations;
    // Superseded installations must still veto a duplicate ID in the original register.
    for (const [index, location] of reconciledLocations.entries()) {
      if (location === locations[index]) continue;
      for (const point of locations[index]!.chargingPoints) {
        if (point.canonicalEVSEIdentity) blockedKeys.add(point.canonicalEVSEIdentity);
      }
    }
    if (register && quarantineCount > 0) {
      const { rows } = await pool.query<{ operator_name: string | null; latitude: number | null; longitude: number | null }>(
        "SELECT operator_name, latitude, longitude FROM nextstop.register_quarantine_locations($1)", [projectionId],
      );
      for (const row of rows) {
        claims.push({
          providerId: register.providerId,
          locationId: "",
          operatorNames: row.operator_name ? [row.operator_name] : [],
          latitude: row.latitude,
          longitude: row.longitude,
        });
      }
    }
    const effectiveLocations = sites.length || eround.length
      ? await applyOperatorPower(pool, projectionId, reconciledLocations, [...sites,...eround], blockedKeys, asOf, claims)
      : reconciledLocations;
    const { parks, campuses, conflicts } = buildPassengerCarChargingProjection(
      assignMotorwayServiceAreas(effectiveLocations, sites, bundesnetzagenturDescriptor.id, claims, reviewedMotorwaySites),
    );
    for (let offset = 0; offset < parks.length; offset += writeBatchSize) {
      await writer.writeParks(projectionId, parks.slice(offset, offset + writeBatchSize));
    }
    for (let offset = 0; offset < campuses.length; offset += writeBatchSize) {
      await writer.writeCampuses(
        projectionId,
        campuses.slice(offset, offset + writeBatchSize),
      );
    }
    for (let offset = 0; offset < conflicts.length; offset += writeBatchSize) {
      await writer.writeConflicts(
        projectionId,
        conflicts.slice(offset, offset + writeBatchSize),
      );
    }
    const counts: ProjectionCounts = {
      locationCount: effectiveLocations.length,
      chargingPointCount: effectiveLocations.reduce((sum, location) => sum + location.chargingPoints.length, 0),
      parkCount: parks.length,
      campusCount: campuses.length,
      quarantineCount,
      conflictCount: conflicts.length,
    };
    await writer.publish(projectionId, counts, now().toISOString());
    return { kind: "published", projectionId, counts };
  } catch (error) {
    await writer.fail(projectionId, failureCode(error));
    throw error;
  }
}

function combinedDatasetHash(
  datasets: readonly StaticProviderDataset[],
  unavailableSources: readonly string[],
  inventoryHash: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectionPolicyVersion,
        inventoryHash,
        datasets: datasets
          .map(({ providerId, datasetHash }) => ({ providerId, datasetHash }))
          .toSorted((first, second) => first.providerId.localeCompare(second.providerId)),
        unavailableSources,
      }),
    )
    .digest("hex");
}

function validateDatasets(datasets: readonly StaticProviderDataset[]): void {
  if (datasets.length === 0) {
    throw new Error("At least one static provider dataset is required.");
  }
  const providerIds = new Set<string>();
  for (const dataset of datasets) {
    if (dataset.providerId.length === 0 || providerIds.has(dataset.providerId)) {
      throw new Error("Static provider IDs must be non-empty and unique.");
    }
    providerIds.add(dataset.providerId);
    if (!/^[0-9a-f]{64}$/u.test(dataset.datasetHash)) {
      throw new Error(`Static provider ${dataset.providerId} has an invalid dataset hash.`);
    }
    if (!Number.isFinite(Date.parse(dataset.observedAt))) {
      throw new Error(`Static provider ${dataset.providerId} has an invalid observation time.`);
    }
  }
}

function failureCode(error: unknown): string {
  return error instanceof Error ? error.name.slice(0, 100) : "UnknownImportFailure";
}
