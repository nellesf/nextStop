import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { LiveProviderId } from "../domain/live-provider.js";

export interface LiveRefreshLease { readonly providerId: LiveProviderId; readonly owner: string }
export interface LiveRefreshLeasing {
  acquire(providerId: LiveProviderId, swissEVSEKeys?: readonly string[]): Promise<{ readonly lease?: LiveRefreshLease; readonly pending: boolean; readonly retryable?: boolean }>;
  finish(lease: LiveRefreshLease, success: boolean): Promise<void>;
}

export class PostgresLiveRefreshControl implements LiveRefreshLeasing {
  constructor(private readonly pool: Pool) {}
  async acquire(providerId: LiveProviderId = "ich_tanke_strom", swissEVSEKeys?: readonly string[]): ReturnType<LiveRefreshLeasing["acquire"]> {
    const owner = randomUUID();
    const table = controlTable(providerId);
    // Keep a single Swiss writer and its failure backoff. After success, a
    // different set of public EVSEs may still need its own first observation.
    const scoped = providerId === "ich_tanke_strom" && Boolean(swissEVSEKeys?.length);
    const due = scoped ? ` OR (control.last_success_at >= control.last_attempt_at AND EXISTS (
      SELECT FROM unnest($3::text[]) requested(key) WHERE NOT EXISTS (
        SELECT FROM nextstop.availability_snapshots s
        JOIN nextstop.availability_observations a ON a.snapshot_id=s.id AND a.provider_id=s.provider_id
        WHERE s.status='active' AND s.provider_id=$2 AND a.provider_evse_key=requested.key
          AND a.observed_at>clock_timestamp()-interval '60 seconds')))` : "";
    const result = await this.pool.query<{ owner: string }>(`INSERT INTO ${table} AS control
      (provider_id, lease_owner, lease_until, next_allowed_at, last_attempt_at)
      VALUES ($2, $1, clock_timestamp() + interval '10 minutes', clock_timestamp() + interval '60 seconds', clock_timestamp())
      ON CONFLICT (provider_id) DO UPDATE SET lease_owner = EXCLUDED.lease_owner, lease_until = EXCLUDED.lease_until,
        next_allowed_at = EXCLUDED.next_allowed_at, last_attempt_at = EXCLUDED.last_attempt_at
      WHERE (control.lease_until IS NULL OR control.lease_until <= clock_timestamp())
        AND (control.next_allowed_at <= clock_timestamp()${due})
      RETURNING lease_owner AS owner`, scoped ? [owner, providerId, swissEVSEKeys] : [owner, providerId]);
    if (result.rows[0]?.owner === owner) return { lease: { providerId, owner }, pending: true };
    const current = await this.pool.query<{ pending: boolean; retryable: boolean }>(`SELECT lease_until > clock_timestamp() AS pending,
        (COALESCE(lease_until > clock_timestamp(), false)
          OR last_success_at IS NULL OR last_success_at < last_attempt_at) AS retryable
      FROM ${table} WHERE provider_id = $1`, [providerId]);
    return { pending: current.rows[0]?.pending === true, retryable: current.rows[0]?.retryable === true };
  }
  async finish(lease: LiveRefreshLease, success: boolean): Promise<void> {
    await this.pool.query(`UPDATE ${controlTable(lease.providerId)} SET lease_owner = NULL, lease_until = NULL,
      next_allowed_at = clock_timestamp() + interval '60 seconds',
      last_success_at = CASE WHEN $3 THEN clock_timestamp() ELSE last_success_at END
      WHERE provider_id = $1 AND lease_owner = $2`, [lease.providerId, lease.owner, success]);
  }
}

/** Checked in the publication transaction: an expired/crashed worker can never publish over its successor. */
export async function assertLiveRefreshLease(client: PoolClient, lease: LiveRefreshLease): Promise<void> {
  const current = await client.query(`SELECT provider_id FROM ${controlTable(lease.providerId)}
    WHERE provider_id = $1 AND lease_owner = $2 AND lease_until > clock_timestamp() FOR UPDATE`,
  [lease.providerId, lease.owner]);
  if (current.rowCount !== 1) throw new Error("LiveRefreshLeaseLost");
}

// Keep old and new workers on the same lease for every previously deployed provider.
function controlTable(providerId: LiveProviderId): string {
  if (providerId === "ich_tanke_strom") return "nextstop.live_refresh_control";
  if (providerId === "chargecloud" || providerId === "tesla_de") return "nextstop.german_live_refresh_control";
  return "nextstop.additional_live_refresh_control";
}
