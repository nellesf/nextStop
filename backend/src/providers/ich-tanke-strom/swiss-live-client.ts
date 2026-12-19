import { createHash } from "node:crypto";
import { withLiveLookupTimeout } from "../../domain/live-lookup.js";
import type { NormalizedAvailabilityObservation } from "../../domain/live-provider.js";
import { maximumSwissRefreshEVSEs } from "../../application/live-refresh-request.js";
import { downloadOcpiLocations, importedStatusIndex, ocpiLocationIndex } from "./ocpi-locations.js";
import { locationsURL } from "./ocpi-location-client.js";
import { ichTankeStromDescriptor as provider } from "./descriptor.js";
import { downloadOcpiStatus, downloadOcpiStatusChanges, normalizeOcpiStatus, ocpiStatusKey,
  OcpiStatusRateLimitError, type OcpiStatusKey } from "./ocpi-status.js";

type Directory = { index: ReturnType<typeof ocpiLocationIndex>; hash: string };
type Options = {
  readonly now?: () => Date;
  readonly locations?: typeof downloadOcpiLocations;
  readonly status?: typeof downloadOcpiStatus;
  readonly changes?: typeof downloadOcpiStatusChanges;
};

const directoryLifetime = 60 * 60_000;
const workerDeadline = 32_000;
const concurrentRequests = 2;
const changesWindow = 30 * 60_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Only public identity mappings survive a request. The Locations module's
 * infrequently updated status field is never a live reading. */
export class SwissLiveClient {
  private directory?: Directory & { validUntil: number };
  private loading: Promise<Directory> | undefined;
  private retryAt = 0;
  private readonly now: () => Date;

  constructor(private readonly options: Options = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private async identities(signal: AbortSignal, stored?: readonly unknown[]): Promise<Directory> {
    if (stored?.some(id => id != null)) {
      return { index: importedStatusIndex(stored), hash: hash(stored) };
    }
    // Projections imported before the OCPI switch lack the four-part address.
    if (this.directory && this.directory.validUntil > +this.now()) return this.directory;
    if (this.loading) {
      // Parallel site tasks may share a cold public identity download. A waiter
      // can leave without cancelling another task's directory or sharing status.
      const current = this.loading;
      return new Promise<Directory>((resolve, reject) => {
        const cancel = () => reject(new DOMException("Swiss lookup cancelled.", "AbortError"));
        signal.addEventListener("abort", cancel, { once: true });
        void current.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
      });
    }
    this.loading = this.downloadDirectory(signal);
    try { return await this.loading; }
    finally { this.loading = undefined; }
  }

  private async downloadDirectory(signal: AbortSignal): Promise<Directory> {
    const data = await (this.options.locations ?? downloadOcpiLocations)({ signal, now: this.now });
    const index = ocpiLocationIndex(data.payload);
    if (!index.size) throw new Error("No usable Swiss OCPI identities.");
    this.directory = { index, hash: data.sha256, validUntil: +this.now() + directoryLifetime };
    return this.directory;
  }

  // Only retry this EVSE. A throttled peer must be able to veto the retry
  // before the current pair finishes, without cancelling a completed status.
  private status(id: OcpiStatusKey, signal: AbortSignal) {
    return withLiveLookupTimeout(signal, async attempt => {
      if (+this.now() < this.retryAt) throw new OcpiStatusRateLimitError();
      try {
        return await (this.options.status ?? downloadOcpiStatus)(id, { signal: attempt, now: this.now });
      } catch (error) {
        if (error instanceof OcpiStatusRateLimitError) this.retryAt = +this.now() + error.retryAfterSeconds * 1_000;
        throw error;
      }
    }, (_, timedOut) => timedOut && +this.now() >= this.retryAt);
  }

  /** Each selected EVSE gets a fresh status request, even after a previous miss. */
  async readTargeted(
    keys: readonly string[], signal: AbortSignal, staticIdentities?: readonly unknown[],
  ): Promise<readonly NormalizedAvailabilityObservation[]> {
    if (!Array.isArray(keys) || !keys.length || keys.length > maximumSwissRefreshEVSEs ||
        keys.some(key => typeof key !== "string" || !/^[A-Z0-9]{4,64}$/u.test(key))) {
      throw new Error("Invalid Swiss demand.");
    }
    signal.throwIfAborted();
    if (+this.now() < this.retryAt) throw new OcpiStatusRateLimitError();
    const observations: NormalizedAvailabilityObservation[] = [];
    try {
      const directory = await this.identities(AbortSignal.any([signal, AbortSignal.timeout(workerDeadline)]), staticIdentities);
      const requested = [...new Set<string>(keys)].sort();
      for (let i = 0; i < requested.length; i += concurrentRequests) {
        signal.throwIfAborted();
        const chunk = requested.slice(i, i + concurrentRequests);
        const responses = await Promise.allSettled(chunk.map(async key => {
          const id = directory.index.get(key);
          if (!id) return this.unknown(key, directory, "unmapped");
          const record = await this.status(id, signal);
          if (!record) return this.unknown(key, directory, "not_found");
          if (ocpiStatusKey(record) !== ocpiStatusKey(id)) throw new Error("Swiss status identity changed.");
          return normalizeOcpiStatus(record, id.nativeIdentity);
        }));
        for (const response of responses) if (response.status === "fulfilled") observations.push(response.value);
        if (responses.some(r => r.status === "rejected" && r.reason instanceof OcpiStatusRateLimitError)) {
          throw new OcpiStatusRateLimitError();
        }
      }
      signal.throwIfAborted();
    } catch (error) {
      if (error instanceof OcpiStatusRateLimitError && +this.now() >= this.retryAt) {
        this.retryAt = +this.now() + error.retryAfterSeconds * 1_000;
      }
      // Preserve already confirmed unavailable points if the remaining requests time out.
      if (!observations.length) throw error;
    }
    if (!observations.length) throw new Error("Swiss status request failed.");
    return observations;
  }

  // Only legacy jobs without a selection use the bounded change feed. They
  // must never trigger one individual request per EVSE across Switzerland.
  private async unscopedChanges(signal: AbortSignal) {
    if (+this.now() < this.retryAt) throw new OcpiStatusRateLimitError();
    try {
      const directory = await this.identities(signal);
      const from = new Date(+this.now() - changesWindow).toISOString();
      const batch = await (this.options.changes ?? downloadOcpiStatusChanges)(from, { signal, now: this.now });
      const matched = new Map(batch.records.map(record => [ocpiStatusKey(record), record]));
      const observations: NormalizedAvailabilityObservation[] = [];
      for (const id of directory.index.values()) {
        const record = matched.get(ocpiStatusKey(id));
        if (record) observations.push(normalizeOcpiStatus(record, id.nativeIdentity));
      }
      return observations.sort((a, b) => a.providerEVSEKey.localeCompare(b.providerEVSEKey));
    } catch (error) {
      if (error instanceof OcpiStatusRateLimitError) this.retryAt = +this.now() + error.retryAfterSeconds * 1_000;
      throw error;
    }
  }

  async read(keys?: readonly string[]) {
    const signal = AbortSignal.timeout(workerDeadline);
    const observations = keys ? await this.readTargeted(keys, signal) : await this.unscopedChanges(signal);
    if (!observations.length) throw new Error("No Swiss status observations to publish.");
    const observedAt = new Date(Math.max(...observations.map(row => Date.parse(row.observedAt)))).toISOString();
    const fetchedAt = this.now().toISOString();
    return { observations, observedAt, fetchedAt, sha256: hash(observations) };
  }

  private unknown(key: string, directory: Directory, reason: "unmapped" | "not_found"): NormalizedAvailabilityObservation {
    const checked = this.now().toISOString();
    return { providerEVSEKey: key, nativeIdentity: key, state: "unknown", observedAt: checked,
      sourceReference: { providerId: provider.id, sourceRecordId: key, qualityTier: provider.qualityTier,
        sourceUrl: locationsURL, observedAt: checked, fetchedAt: checked, lookupFailure: reason,
        contentHash: hash([directory.hash, key, reason]) } };
  }
}
