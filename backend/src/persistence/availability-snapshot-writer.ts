import type { Pool, PoolClient } from "pg";
import { assertLiveRefreshLease, type LiveRefreshLease } from "./live-refresh-control.js";
import { replaceGermanSiteInventories } from "./german-site-inventory-writer.js";
import { germanLiveProviderIds, type GermanLiveCursor, type GermanLiveProviderId, type NormalizedAvailabilityObservation } from "../domain/live-provider.js";
import { activeGermanState, confirmGermanState, cursorValues, eligibleGermanInputsSQL, mergeGermanState, requireMonotonePublication,
  reviewedGermanKeys, withdrawGermanInventories, type GermanPublication } from "./german-availability-state.js";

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

  async germanRefreshScope(providerId: GermanLiveProviderId): Promise<{
    projectionId: string | null; cursor?: GermanLiveCursor; unconfirmedCatalogAt?: string;
  }> {
    const result = await this.pool.query<{ id: string | null; snapshot: string | null; full: Date | null; cursor: Date | null;
      inventory: Date | null; unconfirmed: Date | null }>(
      `WITH projection AS (SELECT (SELECT id FROM nextstop.projection_versions WHERE status = 'active') AS id)
      SELECT projection.id, s.id AS snapshot, s.german_relay_full_at AS full, s.german_relay_cursor_at AS cursor,
        CASE WHEN NOT EXISTS (SELECT FROM nextstop.german_geographic_catalogues receipt
          WHERE receipt.provider_id=s.provider_id AND receipt.fetched_at=s.german_site_catalog_at)
          THEN s.german_site_catalog_at END AS unconfirmed,
        (SELECT observed_at FROM nextstop.german_site_inventories WHERE provider_id = s.provider_id LIMIT 1) AS inventory
      FROM projection LEFT JOIN nextstop.availability_snapshots s ON s.provider_id = $1 AND s.status = 'active'
        AND s.german_projection_id IS NOT DISTINCT FROM projection.id AND s.german_site_catalog_at IS NOT NULL`, [providerId]);
    const row = result.rows[0]!;
    const attempt = !row.inventory && row.unconfirmed ? { unconfirmedCatalogAt: row.unconfirmed.toISOString() } : {};
    if (!row.full || !row.cursor) return { projectionId: row.id };
    const cursor = { fullFetchedAt: row.full.toISOString(), lastFetchedAt: row.cursor.toISOString(),
      ...(row.inventory ? { siteInventoryObservedAt: row.inventory.toISOString() } : {}) };
    if (providerId !== "ionity_ecomovement") return { projectionId: row.id, cursor, ...attempt };
    // Older IONITY-only snapshots have no country-scoped relay row IDs. A full
    // national reconciliation is required before accepting any flat relay deltas.
    const { rows } = await this.pool.query<{ uid: string; key: string }>(`SELECT source_reference->>'relayEVSEUid' AS uid,
      min(provider_evse_key) AS key FROM nextstop.availability_observations
      WHERE snapshot_id=$1 AND provider_id=$2 AND source_reference ? 'relayEVSEUid'
        AND source_reference->>'relayEVSEUid' <> '' AND source_reference->'removed' IS DISTINCT FROM 'true'::jsonb
      GROUP BY source_reference->>'relayEVSEUid' HAVING count(*)=1`, [row.snapshot, providerId]);
    if (!rows.length) return { projectionId: row.id };
    return { projectionId: row.id, cursor: { ...cursor, ecoMovementEVSEKeys: new Map(rows.map(({ uid, key }) => [uid, key])) }, ...attempt };
  }

  async confirmGermanSourceHash(providerId: GermanLiveProviderId, hash: string, sourceTime: string, fetchTime: string,
    publication: GermanPublication, lease?: LiveRefreshLease): Promise<string | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (lease) {
        if (lease.providerId !== providerId) throw new Error("Availability lease provider mismatch.");
        await assertLiveRefreshLease(client, lease);
      }
      const active = await activeGermanState(client, providerId, publication);
      const observedAt = new Date(sourceTime), fetchedAt = new Date(fetchTime);
      requireMonotonePublication(active, observedAt, fetchedAt);
      const matched = active && active.sourceHash === hash && active.projectionId === publication.projectionId &&
        (!publication.relayCursorAt || active.fullAt !== null);
      if (matched) {
        if (publication.siteInventories !== undefined) await replaceGermanSiteInventories(client, providerId, publication.siteInventories, publication.geographicClaims, fetchedAt);
        await confirmGermanState(client, active, publication, hash, observedAt, fetchedAt);
      }
      await client.query("COMMIT");
      return matched ? active.id : undefined;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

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
    scope?: Pick<GermanPublication, "projectionId">,
    catalogKeys?: ReadonlySet<string>,
  ): Promise<number> {
    if (observations.length === 0) {
      return 0;
    }
    const inserted = await this.pool.query(
      `WITH input AS (
         SELECT * FROM jsonb_to_recordset($2::jsonb) AS item(
           provider_id text, provider_evse_key text, native_identity text, availability_state text,
           observed_at timestamptz, source_reference jsonb))
       ${scope ? ", " + eligibleGermanInputsSQL("$3", "$4", catalogKeys === undefined) : ""}
       INSERT INTO nextstop.availability_observations (
         snapshot_id, provider_id, provider_evse_key, native_identity, availability_state, observed_at, source_reference)
       SELECT $1, provider_id, provider_evse_key, native_identity, availability_state, observed_at, source_reference
       FROM ${scope ? "eligible" : "input"}`,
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
        ...(scope ? [scope.projectionId, catalogKeys === undefined ? reviewedGermanKeys : [
          ...reviewedGermanKeys, ...observations.map(row => row.providerEVSEKey).filter(key => catalogKeys.has(key)),
        ]] : []),
      ],
    );
    return inserted.rowCount ?? 0;
  }

  async publish(
    snapshotId: string,
    recordCount: number,
    quarantineCount: number,
    publishedAt: string,
    lease?: LiveRefreshLease,
    publication?: GermanPublication,
    partialSwiss = false,
  ): Promise<string> {
    if (recordCount < 0 || (recordCount === 0 && !publication)) {
      throw new Error("An availability snapshot must contain observations.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (lease !== undefined) await assertLiveRefreshLease(client, lease);
      await client.query("SELECT pg_advisory_xact_lock(684237155161395696)");
      const snapshot = await client.query<{ readonly providerId: string; readonly observedAt: Date; readonly sourceHash: string; readonly fetchedAt: Date }>(
        `SELECT provider_id AS "providerId", observed_at AS "observedAt", source_hash AS "sourceHash", fetched_at AS "fetchedAt"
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
      const actual = await client.query<{ readonly count: number; readonly foreign: boolean | null }>(
        `SELECT count(*)::integer AS count, bool_or(provider_id <> $2) AS foreign
         FROM nextstop.availability_observations
         WHERE snapshot_id = $1`,
        [snapshotId, providerId],
      );
      if (actual.rows[0]?.count !== recordCount || actual.rows[0].foreign) {
        throw new Error("Availability snapshot row count does not match the import.");
      }
      let total = recordCount;
      let fullAt: Date | null = null, cursorAt: Date | null = null, catalogAt: Date | null = null;
      let reused: string | undefined;
      if (publication) {
        if (!germanLiveProviderIds.some(id => id === providerId)) throw new Error("German publication metadata on a foreign provider.");
        const active = await activeGermanState(client, providerId, publication);
        requireMonotonePublication(active, building.observedAt, building.fetchedAt);
        [fullAt, cursorAt] = cursorValues(publication, building.fetchedAt, active);
        if (publication.siteInventories !== undefined) {
          await replaceGermanSiteInventories(client, providerId, publication.siteInventories, publication.geographicClaims, building.fetchedAt);
          catalogAt = building.fetchedAt;
        } else if (active?.projectionId === publication.projectionId) {
          catalogAt = active.catalogAt;
        }
        if (active) {
          const merge = await mergeGermanState(client, snapshotId, active, publication, building.observedAt, building.fetchedAt, building.sourceHash);
          if (merge.unchanged) {
            await confirmGermanState(client, active, publication, building.sourceHash, building.observedAt, building.fetchedAt);
            reused = active.id;
          }
          total += merge.added;
        }
        if (!reused && publication.withdrawnSiteInventoryIds) {
          await withdrawGermanInventories(client, snapshotId, publication.withdrawnSiteInventoryIds);
        }
      } else {
        if (germanLiveProviderIds.some(id => id === providerId)) throw new Error("Missing German publication metadata.");
        const duplicate = await client.query<{id: string}>(`SELECT id FROM nextstop.availability_snapshots
          WHERE provider_id = $1 AND source_hash = $2 AND status = 'active'`, [providerId, building.sourceHash]);
        reused = duplicate.rows[0]?.id;
      }
      if (reused) {
        await client.query("DELETE FROM nextstop.availability_snapshots WHERE id = $1", [snapshotId]);
        await client.query("COMMIT");
        return reused;
      }
      if (partialSwiss) {
        if (providerId !== "ich_tanke_strom") throw new Error("Partial Swiss update for a foreign provider.");
        // A targeted response covers only the requested EVSEs. Preserve other
        // fresh points and their original observation times under the same lock.
        await client.query(`INSERT INTO nextstop.availability_observations AS target
          (snapshot_id, provider_id, provider_evse_key, native_identity, availability_state, observed_at, source_reference)
          SELECT $1, a.provider_id, a.provider_evse_key, a.native_identity, a.availability_state, a.observed_at, a.source_reference
          FROM nextstop.availability_snapshots s
          JOIN nextstop.availability_observations a ON a.snapshot_id=s.id AND a.provider_id=s.provider_id
          WHERE s.status='active' AND s.provider_id='ich_tanke_strom'
            AND a.observed_at > $2::timestamptz - interval '5 minutes'
          ON CONFLICT (snapshot_id,provider_evse_key) DO UPDATE SET
            native_identity=excluded.native_identity, availability_state=excluded.availability_state,
            observed_at=excluded.observed_at, source_reference=excluded.source_reference
          WHERE excluded.observed_at > target.observed_at`, [snapshotId, publishedAt]);
        const merged = await client.query<{ count: number }>(`
          UPDATE nextstop.availability_snapshots SET observed_at=summary.latest
          FROM (SELECT count(*)::int AS count, max(observed_at) AS latest
                FROM nextstop.availability_observations WHERE snapshot_id=$1) summary
          WHERE id=$1 RETURNING summary.count`, [snapshotId]);
        total = merged.rows[0]!.count;
      }
      await retireActiveSnapshot(client, providerId);
      const published = await client.query(
        `UPDATE nextstop.availability_snapshots
         SET status = 'active',
             published_at = $2,
             record_count = $3,
             quarantine_count = $4, german_projection_id = $5, german_relay_full_at = $6,
             german_relay_cursor_at = $7, german_site_catalog_at = $8
         WHERE id = $1 AND status = 'building'`,
        [snapshotId, publishedAt, total, quarantineCount, publication?.projectionId ?? null, fullAt, cursorAt, catalogAt],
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
    retainGermanStatuses = false,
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
         AND observed_at <= $3 AND (observed_at >= $2 OR provider_id = ANY($4::text[]))
       ORDER BY provider_id`,
      [providerIds, notBefore, notAfter, retainGermanStatuses ? germanLiveProviderIds : []],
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
