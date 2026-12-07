import type { Pool, PoolClient } from "pg";
import { assertLiveRefreshLease, type LiveRefreshLease } from "./live-refresh-control.js";
import { availabilityLimits } from "../application/candidate-availability.js";
import { germanLiveProviderIds, type NormalizedAvailabilityObservation } from "../domain/live-provider.js";

export interface AvailabilitySnapshotMetadata {
  readonly id: string;
  readonly providerId: string;
  readonly sourceHash: string;
  readonly observedAt: string;
  readonly fetchedAt: string;
}

export interface AvailabilitySnapshotRow {
  readonly id: string;
  readonly providerId: string;
  readonly observedAt: Date;
  readonly publishedAt: Date;
}

export class AvailabilitySnapshotWriter {
  constructor(private readonly pool: Pool) {}

  async activeSnapshotIdForHash(
    providerId: string,
    sourceHash: string,
  ): Promise<string | undefined> {
    const result = await this.pool.query<{ readonly id: string }>(
      `SELECT id
       FROM nextstop.availability_snapshots
       WHERE provider_id = $1 AND source_hash = $2 AND status = 'active'`,
      [providerId, sourceHash],
    );
    return result.rows[0]?.id;
  }

  async create(metadata: AvailabilitySnapshotMetadata): Promise<void> {
    await this.pool.query(
      `INSERT INTO nextstop.availability_snapshots (
         id, provider_id, source_hash, observed_at, fetched_at, status
       ) VALUES ($1, $2, $3, $4, $5, 'building')`,
      [
        metadata.id,
        metadata.providerId,
        metadata.sourceHash,
        metadata.observedAt,
        metadata.fetchedAt,
      ],
    );
  }

  async write(
    snapshotId: string,
    observations: readonly NormalizedAvailabilityObservation[],
  ): Promise<void> {
    if (observations.length === 0) {
      return;
    }
    await this.pool.query(
      `INSERT INTO nextstop.availability_observations (
         snapshot_id, provider_id, provider_evse_key, native_identity,
         availability_state, observed_at, source_reference
       )
       SELECT $1,
              provider_id,
              provider_evse_key,
              native_identity,
              availability_state,
              observed_at,
              source_reference
       FROM jsonb_to_recordset($2::jsonb) AS item(
         provider_id text,
         provider_evse_key text,
         native_identity text,
         availability_state text,
         observed_at timestamptz,
         source_reference jsonb
       )`,
      [
        snapshotId,
        JSON.stringify(
          observations.map((observation) => ({
            provider_id: observation.sourceReference.providerId,
            provider_evse_key: observation.providerEVSEKey,
            native_identity: observation.nativeIdentity,
            availability_state: observation.state,
            observed_at: observation.observedAt,
            source_reference: observation.sourceReference,
          })),
        ),
      ],
    );
  }

  async publish(
    snapshotId: string,
    recordCount: number,
    quarantineCount: number,
    publishedAt: string,
    lease?: LiveRefreshLease,
  ): Promise<string> {
    if (recordCount <= 0) {
      throw new Error("An availability snapshot must contain observations.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (lease !== undefined) await assertLiveRefreshLease(client, lease);
      await client.query("SELECT pg_advisory_xact_lock(684237155161395696)");
      const snapshot = await client.query<{ readonly providerId: string; readonly observedAt: Date; readonly sourceHash: string }>(
        `SELECT provider_id AS "providerId", observed_at AS "observedAt", source_hash AS "sourceHash"
         FROM nextstop.availability_snapshots
         WHERE id = $1 AND status = 'building'
         FOR UPDATE`,
        [snapshotId],
      );
      const building = snapshot.rows[0];
      if (building === undefined) {
        throw new Error("Availability snapshot is not in the building state.");
      }
      const { providerId } = building;
      if (lease !== undefined && providerId !== lease.providerId) throw new Error("Availability lease provider mismatch.");
      const previous = await client.query<{ readonly id: string; readonly newer: boolean; readonly duplicate: boolean }>(
        `SELECT id, observed_at > $2 AS newer, source_hash = $3 AS duplicate
         FROM nextstop.availability_snapshots WHERE provider_id = $1 AND status = 'active'`,
        [providerId, building.observedAt, building.sourceHash],
      );
      const active = previous.rows[0];
      if (active?.duplicate === true) {
        await client.query("DELETE FROM nextstop.availability_snapshots WHERE id = $1", [snapshotId]);
        await client.query("COMMIT");
        return active.id;
      }
      if (active !== undefined && germanLiveProviderIds.some(id => id === providerId)) {
        if (active.newer) throw new Error("Out-of-order availability publication.");
        await suppressRegressiveStatuses(client, snapshotId, providerId, building.observedAt);
      }
      const actual = await client.query<{ readonly count: number }>(
        `SELECT count(*)::integer AS count
         FROM nextstop.availability_observations
         WHERE snapshot_id = $1`,
        [snapshotId],
      );
      if (actual.rows[0]?.count !== recordCount) {
        throw new Error("Availability snapshot row count does not match the import.");
      }
      await retireActiveSnapshot(client, providerId);
      const published = await client.query(
        `UPDATE nextstop.availability_snapshots
         SET status = 'active',
             published_at = $2,
             record_count = $3,
             quarantine_count = $4
         WHERE id = $1 AND status = 'building'`,
        [snapshotId, publishedAt, recordCount, quarantineCount],
      );
      if (published.rowCount !== 1) {
        throw new Error("Availability snapshot could not be published.");
      }
      await client.query("COMMIT");
      return snapshotId;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async fail(snapshotId: string, failureCode: string): Promise<void> {
    await this.pool.query(
      `UPDATE nextstop.availability_snapshots
       SET status = 'failed', failure_code = $2
       WHERE id = $1 AND status = 'building'`,
      [snapshotId, failureCode],
    );
  }

  async activeFresh(
    providerIds: readonly string[],
    notBefore: string,
    notAfter: string,
  ): Promise<readonly AvailabilitySnapshotRow[]> {
    if (providerIds.length === 0) {
      return [];
    }
    const result = await this.pool.query<AvailabilitySnapshotRow>(
      `SELECT id,
              provider_id AS "providerId",
              observed_at AS "observedAt",
              published_at AS "publishedAt"
       FROM nextstop.availability_snapshots
       WHERE status = 'active'
         AND provider_id = ANY($1::text[])
         AND observed_at BETWEEN $2 AND $3
       ORDER BY provider_id`,
      [providerIds, notBefore, notAfter],
    );
    return result.rows;
  }

  async retained(ids: readonly string[]): Promise<readonly AvailabilitySnapshotRow[]> {
    if (ids.length === 0) {
      return [];
    }
    const result = await this.pool.query<AvailabilitySnapshotRow>(
      `SELECT id,
              provider_id AS "providerId",
              observed_at AS "observedAt",
              published_at AS "publishedAt"
       FROM nextstop.availability_snapshots
       WHERE id = ANY($1::uuid[])
         AND status IN ('active', 'retired')
       ORDER BY provider_id`,
      [ids],
    );
    return result.rows;
  }

  async pruneBefore(before: string): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM nextstop.availability_snapshots
       WHERE (
           status = 'retired'
           AND published_at < $1
         ) OR (
           status = 'failed'
           AND fetched_at < $1
         )`,
      [before],
    );
    return result.rowCount ?? 0;
  }
}

async function retireActiveSnapshot(client: PoolClient, providerId: string): Promise<void> {
  await client.query(
    `UPDATE nextstop.availability_snapshots
     SET status = 'retired'
     WHERE provider_id = $1 AND status = 'active'`,
    [providerId],
  );
}

// Both the source heartbeat and the EVSE time may lag a fetch by one live window.
// Compare all potentially overlapping publications, including sparse intervening deltas.
async function suppressRegressiveStatuses(client: PoolClient, incomingId: string, providerId: string, observedAt: Date): Promise<void> {
  const earliest = new Date(observedAt.getTime() - 2 * availabilityLimits.maximumAgeSeconds * 1_000);
  await client.query(`WITH regressions AS (
    SELECT DISTINCT ON (reported.provider_evse_key) reported.provider_evse_key, previous.observed_at,
      previous.availability_state, previous.source_reference ->> 'contentHash' AS content_hash
    FROM nextstop.availability_snapshots prior
    JOIN nextstop.availability_observations previous ON previous.snapshot_id = prior.id
    JOIN nextstop.availability_observations reported ON reported.snapshot_id = $1 AND
      reported.provider_evse_key = previous.provider_evse_key
    WHERE prior.provider_id = $2 AND prior.status IN ('active', 'retired') AND prior.observed_at >= $3 AND
      (previous.observed_at > reported.observed_at OR
        (previous.observed_at = reported.observed_at AND previous.availability_state <> reported.availability_state))
    ORDER BY reported.provider_evse_key, previous.observed_at DESC, prior.published_at DESC, prior.id
  ) UPDATE nextstop.availability_observations incoming SET
      availability_state = 'unknown', observed_at = greatest(previous.observed_at, incoming.observed_at),
      source_reference = incoming.source_reference || jsonb_build_object('conflict', jsonb_build_object(
        'previousState', previous.availability_state, 'previousObservedAt', previous.observed_at,
        'previousContentHash', previous.content_hash, 'reportedState', incoming.availability_state))
    FROM regressions previous WHERE incoming.snapshot_id = $1 AND incoming.provider_evse_key = previous.provider_evse_key`,
  [incomingId, providerId, earliest]);
}
