import { createHash } from "node:crypto";
import type { NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import { maximumSwissRefreshEVSEs } from "../../application/live-refresh-request.js";
import { downloadOcpiLocations, ocpiLocationIndex } from "./ocpi-locations.js";
import { locationsURL } from "./ocpi-location-client.js";
import { ichTankeStromDescriptor as provider } from "./descriptor.js";
import { downloadOcpiStatus, downloadOcpiStatusChanges, normalizeOcpiStatus, ocpiStatusKey,
  OcpiStatusOverflowError, OcpiStatusRateLimitError, type OcpiStatusRecord } from "./ocpi-status.js";

type Directory = { index: ReturnType<typeof ocpiLocationIndex>; hash: string; validUntil: number };
type Options = {
  readonly now?: () => Date;
  readonly locations?: typeof downloadOcpiLocations;
  readonly status?: typeof downloadOcpiStatus;
  readonly changes?: typeof downloadOcpiStatusChanges;
};

const directoryLifetime = 60 * 60_000;
const workerDeadline = 32_000;
const concurrentRequests = 2;
const bulkThreshold = 8;
const changesWindow = 30 * 60_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** One cache per injected worker. Only public identity mappings survive a request.
 * The Locations module's infrequently updated status field is never a live reading. */
export class SwissLiveClient {
  private directory?: Directory;
  private retryAt = 0;
  private readonly now: () => Date;

  constructor(private readonly options: Options = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private async identities(signal: AbortSignal): Promise<Directory> {
    if (this.directory && this.directory.validUntil > +this.now()) return this.directory;
    const data = await (this.options.locations ?? downloadOcpiLocations)({ signal, now: this.now });
    const index = ocpiLocationIndex(data.payload);
    if (!index.size) throw new Error("No usable Swiss OCPI identities.");
    this.directory = { index, hash: data.sha256, validUntil: +this.now() + directoryLifetime };
    return this.directory;
  }

  async read(keys?: readonly string[]) {
    if (keys && (!keys.length || keys.length > maximumSwissRefreshEVSEs ||
        keys.some(key => !/^[A-Z0-9]{4,64}$/u.test(key)))) throw new Error("Invalid Swiss demand.");
    if (+this.now() < this.retryAt) throw new OcpiStatusRateLimitError();
    const signal = AbortSignal.timeout(workerDeadline);
    const options = { signal, now: this.now };
    const observations: NormalizedAvailabilityObservation[] = [];
    const matched = new Map<string, OcpiStatusRecord>();
    try {
      const directory = await this.identities(signal);
      const requested = keys ? [...new Set(keys)].sort() : [...directory.index.keys()];
      // Older jobs carry only a provider name. They can safely apply a bounded
      // delta, but must never trigger one request per EVSE across Switzerland.
      if (!keys || requested.filter(key => directory.index.has(key)).length >= bulkThreshold) {
        const from = new Date(+this.now() - changesWindow).toISOString();
        try {
          const batch = await (this.options.changes ?? downloadOcpiStatusChanges)(from, options);
          for (const row of batch.records) matched.set(ocpiStatusKey(row), row);
        } catch (error) {
          if (!keys || !(error instanceof OcpiStatusOverflowError)) throw error;
        }
      }

      const missing: string[] = [];
      for (const key of requested) {
        const id = directory.index.get(key);
        if (!id) {
          observations.push(this.unknown(key, directory, "unmapped"));
          continue;
        }
        const record = matched.get(ocpiStatusKey(id));
        if (record) observations.push(normalizeOcpiStatus(record, id.nativeIdentity));
        else if (keys) missing.push(key);
      }

      // A quiet charger may have last changed days ago. Query its current
      // state directly. Absence from the change list never implies availability.
      for (let i = 0; i < missing.length; i += concurrentRequests) {
        signal.throwIfAborted();
        const chunk = missing.slice(i, i + concurrentRequests);
        const responses = await Promise.allSettled(chunk.map(async key => {
          const id = directory.index.get(key)!;
          const record = await (this.options.status ?? downloadOcpiStatus)(id, options);
          if (!record) return this.unknown(key, directory, "not_found");
          if (ocpiStatusKey(record) !== ocpiStatusKey(id)) throw new Error("Swiss status identity changed.");
          return normalizeOcpiStatus(record, id.nativeIdentity);
        }));
        const failed = responses.filter(r => r.status === "rejected");
        for (const response of responses) if (response.status === "fulfilled") observations.push(response.value);
        if (failed.some(r => r.reason instanceof OcpiStatusRateLimitError)) throw new OcpiStatusRateLimitError();
        if (failed.length) {
          if (!observations.length) throw new Error("Swiss status request failed.");
          break;
        }
      }
    } catch (error) {
      if (error instanceof OcpiStatusRateLimitError) this.retryAt = +this.now() + error.retryAfterSeconds * 1_000;
      throw error;
    }
    if (!observations.length) throw new Error("No Swiss status observations to publish.");
    observations.sort((a, b) => a.providerEVSEKey.localeCompare(b.providerEVSEKey));
    const observedAt = new Date(Math.max(...observations.map(row => Date.parse(row.observedAt)))).toISOString();
    const fetchedAt = this.now().toISOString();
    return { observations, observedAt, fetchedAt, sha256: hash(observations) };
  }

  // A local, short-lived negative result suppresses repeat work for old
  // register IDs. It carries no available count and is never a BFE status.
  private unknown(key: string, directory: Directory, reason: "unmapped" | "not_found"): NormalizedAvailabilityObservation {
    const checked = this.now().toISOString();
    return { providerEVSEKey: key, nativeIdentity: key, state: "unknown", observedAt: checked,
      sourceReference: { providerId: provider.id, sourceRecordId: key, qualityTier: provider.qualityTier,
        sourceUrl: locationsURL, observedAt: checked, fetchedAt: checked, lookupFailure: reason,
        contentHash: hash([directory.hash, key, reason]) } };
  }
}
