import type { Pool } from "pg";
import type { LiveProviderId } from "../domain/live-provider.js";
import { germanReadingKeySQL } from "./chargepoint-outlet-identity.js";
import { pointLiveProvidersSQL } from "./point-live-providers.js";
import { reviewedSiteMembershipsSQL, reviewedSiteParameter } from "./reviewed-site-availability.js";
import { siteInventoryMembershipsSQL } from "./site-inventory-availability.js";
import { eroundDirectoryParameter, viaFreiTargetsSQL, viaFreiOperatorSQL } from "./viafrei-targets.js";
import { availabilityLimits, InvalidAvailabilityContextError, type AvailabilityContext,
  type AvailabilityReading, type AvailabilityResponse, type AvailabilitySelection } from "../application/candidate-availability.js";

interface Row {
  readonly id: string; readonly operatorNames: string[]; readonly total: number;
  readonly knownAvailable: number; readonly knownUnavailable: number; readonly observedAt: Date | null;
  readonly swissObservedAt: Date | null;
  readonly swissEVSEKey: string[] | null;
  readonly staleReportAt: Date | null;
  readonly refreshSiteIds: string[];
  readonly powerGroupSiteIds: string[];
  readonly siteRefreshPending: boolean;
  readonly siteRetryAt: Date | null;
  readonly missingStatusSiteIds: string[];
  readonly refreshProviders: LiveProviderId[];
}

/** Read-only, bounded by selected public candidates. Canonical EVSE ownership matches the power projections. */
export class PostgresCandidateAvailability implements AvailabilityReading {
  constructor(private readonly pool: Pool) {}
  async read(context: AvailabilityContext, candidates: readonly AvailabilitySelection[], now: Date): ReturnType<AvailabilityReading["read"]> {
    const projection = await this.pool.query(`SELECT id FROM nextstop.projection_versions
      WHERE id = $1 AND status IN ('active','retired') AND search_pruned_at IS NULL`, [context.projectionId]);
    if (projection.rowCount !== 1) throw new InvalidAvailabilityContextError();
    const result = await this.readBoundedInventory([context.projectionId, context.candidateKind,
      context.minimumPowerKW, JSON.stringify(candidates), new Date(now.getTime() - availabilityLimits.maximumAgeSeconds * 1_000),
      new Date(now.getTime() - availabilityLimits.refreshAfterSeconds * 1_000), now, reviewedSiteParameter,
      context.germanStatusPolicy === "lastReported",eroundDirectoryParameter]);
    if (result.rows.length !== candidates.length || result.rows.some((row) => {
      const requested = candidates.find(({ id }) => id === row.id);
      return requested === undefined || row.operatorNames.length !== requested.operatorNames.length ||
        !requested.operatorNames.every((name) => row.operatorNames.includes(name));
    })) throw new InvalidAvailabilityContextError();
    // Retention can begin between validation and aggregation; never return partially pruned counts.
    const retained = await this.pool.query(`SELECT id FROM nextstop.projection_versions
      WHERE id = $1 AND status IN ('active','retired') AND search_pruned_at IS NULL`, [context.projectionId]);
    if (retained.rowCount !== 1) throw new InvalidAvailabilityContextError();
    const values: AvailabilityResponse["candidates"] = candidates.map((selection) => {
      const row = result.rows.find(({ id }) => id === selection.id);
      if (row === undefined) throw new InvalidAvailabilityContextError();
      const unknown = row.total - row.knownAvailable - row.knownUnavailable;
      const validUntil = row.swissObservedAt === null ? context.expiresAt : Math.min(context.expiresAt,
        row.swissObservedAt.getTime() + availabilityLimits.maximumAgeSeconds * 1_000);
      return { ...selection, availability: { knownAvailable: row.knownAvailable, knownUnavailable: row.knownUnavailable,
        unknown, total: row.total, complete: unknown === 0,
        ...(row.staleReportAt == null ? {} : { staleReportAt: row.staleReportAt.toISOString() }),
        ...(context.germanStatusPolicy === "lastReported" && row.observedAt !== null ? { validUntil: new Date(validUntil).toISOString() } : {}),
        ...(row.observedAt === null ? {} : { observedAt: row.observedAt.toISOString() }) } };
    });
    const refreshSiteIds = [...new Set(result.rows.flatMap((row) => row.refreshSiteIds))];
    const swissEVSEKeys = [...new Set(result.rows.flatMap(row => row.swissEVSEKey ?? []))];
    const powerGroupSiteIds = [...new Set(result.rows.flatMap((row) => row.powerGroupSiteIds))];
    const missingStatusSiteIds = result.rows.flatMap((row) => row.missingStatusSiteIds);
    const retryAt = Math.min(...result.rows.flatMap((row) => row.siteRetryAt ? [row.siteRetryAt.getTime()] : []));
    return { candidates: values, refreshProviders: [...new Set(result.rows.flatMap((row) => row.refreshProviders))].sort(),
      ...(swissEVSEKeys.length ? { swissEVSEKeys } : {}),
      ...(refreshSiteIds.length ? { refreshSiteIds } : {}),
      ...(powerGroupSiteIds.length ? { powerGroupSiteIds } : {}),
      ...(missingStatusSiteIds.length ? { missingStatusSiteIds } : {}),
      ...(Number.isFinite(retryAt) ? { siteRetryAt: new Date(retryAt) } : {}),
      ...(result.rows.some((row) => row.siteRefreshPending) ? { siteRefreshPending: true } : {}) };
  }

  // PostgreSQL otherwise compiles hundreds of expressions for a handful of signed candidates.
  // The setting must be in effect when PostgreSQL plans this parameterized statement.
  private async readBoundedInventory(values: unknown[]) {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN READ ONLY; SET LOCAL jit = off");
      const result = await client.query<Row>(availabilityQuery, values);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}

export const availabilityQuery = `
WITH requested AS (
  SELECT id::uuid, "operatorNames" FROM jsonb_to_recordset($4::jsonb) AS r(id text, "operatorNames" text[])
  -- jsonb_to_recordset otherwise estimates 100 candidates even for a single park.
  LIMIT jsonb_array_length($4::jsonb)
), locations AS (
  SELECT r.id, membership.location_id
  FROM requested r JOIN nextstop.charging_park_location_memberships membership
    ON $2 = 'park' AND membership.projection_id = $1 AND membership.park_id = r.id
  UNION ALL
  SELECT r.id, membership.location_id
  FROM requested r JOIN nextstop.charging_campus_park_memberships campus
    ON $2 = 'campus' AND campus.projection_id = $1 AND campus.campus_id = r.id
  JOIN nextstop.charging_park_location_memberships membership
    ON membership.projection_id = campus.projection_id AND membership.park_id = campus.park_id
), register_memberships AS (
  SELECT locations.id, point.charging_point_id, location.operator_name, ${germanReadingKeySQL} AS provider_evse_key,
    ${pointLiveProvidersSQL("$7","snap.status='active'")} AS live_provider_ids,
    CASE WHEN point.canonical_evse_identity IS NULL THEN 'source:' || COALESCE(point.provider_id, 'legacy') || ':' || point.charging_point_id::text
      WHEN EXISTS (SELECT 1 FROM nextstop.projection_conflicts conflict WHERE conflict.projection_id = point.projection_id
        AND conflict.canonical_evse_identity = point.canonical_evse_identity AND conflict.resolution = 'kept_distinct')
        THEN 'point:' || point.charging_point_id::text
      ELSE 'canonical:' || point.canonical_evse_identity END AS evse_key
  FROM locations JOIN nextstop.normalized_charging_points point
    ON point.projection_id = $1 AND point.location_id = locations.location_id AND point.maximum_power_kw >= $3
  JOIN nextstop.normalized_charging_locations location
    ON location.projection_id = point.projection_id AND location.location_id = point.location_id
), ${reviewedSiteMembershipsSQL}, ${siteInventoryMembershipsSQL}, evses AS (
  SELECT membership.id, membership.evse_key,
    (array_agg(membership.operator_name ORDER BY membership.charging_point_id, membership.operator_name))[1] AS operator_name,
    min(membership.possible_shared_site) AS possible_shared_site,
    min(observation.availability_state) FILTER (WHERE membership.possible_shared_site IS NOT NULL) AS ccs_state,
    CASE WHEN bool_or(membership.shared_connectors AND observation.availability_state IN ('occupied','reserved')) THEN 'occupied'
      WHEN bool_or(membership.shared_connectors AND observation.availability_state IS NULL) THEN 'unknown'
      WHEN bool_or(observation.availability_state = 'unknown') OR count(DISTINCT observation.availability_state) <> 1
      THEN 'unknown' ELSE min(observation.availability_state) END AS state,
    min(observation.observed_at) FILTER (WHERE observation.availability_state <> 'unknown') AS observed_at,
    count(observation.source_reference) > 0 AS has_observation,
    min(LEAST(observation.observed_at, snapshot.observed_at)) FILTER (
      WHERE source.provider_id = 'ich_tanke_strom' AND observation.availability_state <> 'unknown') AS swiss_observed_at,
    min(membership.provider_evse_key) FILTER (WHERE source.provider_id = 'ich_tanke_strom'
      AND (observation.observed_at IS NULL OR observation.observed_at < $6)
      AND membership.provider_evse_key ~ '^[A-Z0-9]{4,64}$') AS swiss_refresh_key,
    array_agg(DISTINCT source.provider_id) FILTER (WHERE source.provider_id IS NOT NULL AND
      CASE WHEN source.provider_id = 'ich_tanke_strom' THEN
        (observation.observed_at IS NULL OR observation.observed_at < $6)
        AND membership.provider_evse_key ~ '^[A-Z0-9]{4,64}$'
      ELSE snapshot.id IS NULL OR snapshot.fetched_at < $6 END) AS refresh_providers
  FROM memberships membership
  LEFT JOIN LATERAL unnest(membership.live_provider_ids) AS source(provider_id) ON true
  LEFT JOIN nextstop.availability_snapshots snapshot ON snapshot.provider_id = source.provider_id
    AND snapshot.status = 'active' AND snapshot.observed_at <= $7
    AND (snapshot.observed_at > $5 OR (NOT $9::boolean AND snapshot.observed_at = $5)
      OR ($9 AND source.provider_id <> 'ich_tanke_strom'))
  -- The primary key guarantees at most one observation here. Keep this a bounded
  -- lookup even when the planner estimates many more requested EVSEs than exist.
  LEFT JOIN LATERAL (
    -- Keep the receipt even when a contradictory report disqualifies its state.
    -- An operator-wide fallback must never replace such an unresolved conflict.
    SELECT CASE WHEN ((membership.site_id IS NULL AND NOT membership.catalog_match) OR (
      (membership.catalog_match OR reading.source_reference ->> 'verifiedSiteInventory' = membership.site_id)
      AND NOT EXISTS (
        SELECT FROM nextstop.availability_snapshots other_snapshot
        JOIN nextstop.availability_observations other ON other.snapshot_id = other_snapshot.id
        WHERE other_snapshot.provider_id <> source.provider_id AND other_snapshot.status = 'active'
          AND (other_snapshot.provider_id IN ('chargecloud','ionity_ecomovement') OR
            (membership.catalog_match AND other_snapshot.provider_id <> 'ich_tanke_strom'))
          AND other_snapshot.observed_at <= $7 AND ($9 OR other_snapshot.observed_at >= $5)
          AND other.provider_id = other_snapshot.provider_id AND other.provider_evse_key = membership.provider_evse_key
          AND other.observed_at <= $7 AND ($9 OR other.observed_at >= $5)
          AND other.availability_state <> reading.availability_state))) THEN reading.availability_state END AS availability_state,
      reading.observed_at, reading.source_reference
    FROM nextstop.availability_observations reading
    WHERE reading.snapshot_id = snapshot.id AND reading.provider_evse_key = membership.provider_evse_key
      AND reading.provider_id = source.provider_id AND reading.observed_at <= $7
      AND (reading.observed_at > $5 OR (NOT $9 AND reading.observed_at = $5)
        OR ($9 AND source.provider_id <> 'ich_tanke_strom'))
    LIMIT 1
  ) observation ON true
  GROUP BY membership.id, membership.evse_key
), selected_evses AS (
  SELECT evses.* FROM evses JOIN requested ON requested.id = evses.id
    AND evses.operator_name = ANY(requested."operatorNames")
), possible_shared_totals AS (
  -- The reviewed cabinet has two CCS outlets and one alternate cable. Exactly one
  -- CCS state must be replaced with its combined state. Across the two possible
  -- wirings, count the lowest supported free and unavailable totals independently.
  SELECT id, sum(available)::int AS available, sum(unavailable)::int AS unavailable,
    min(observed_at) FILTER (WHERE available + unavailable > 0) AS observed_at FROM (
    SELECT id, possible_shared_site,
      sum(ccs_free) + min(shared_free - ccs_free) AS available,
      sum(ccs_unavailable) + min(shared_unavailable - ccs_unavailable) AS unavailable,
      min(observed_at) AS observed_at
    FROM selected_evses CROSS JOIN LATERAL (SELECT
      (ccs_state IS NOT DISTINCT FROM 'available')::int AS ccs_free,
      (state IS NOT DISTINCT FROM 'available')::int AS shared_free,
      ((ccs_state IN ('occupied','reserved','out_of_service')) IS TRUE)::int AS ccs_unavailable,
      ((state IN ('occupied','reserved','out_of_service')) IS TRUE)::int AS shared_unavailable
    ) states WHERE possible_shared_site IS NOT NULL GROUP BY id, possible_shared_site
  ) reviewed_cabinets GROUP BY id
), ${viaFreiTargetsSQL}, site_totals AS (
  SELECT id, sum(known_available)::int AS available, sum(known_unavailable)::int AS unavailable,
    min(observed_at) AS observed_at,
    min(observed_at) FILTER (WHERE reported_stale AND known_available + known_unavailable > 0) AS stale_report_at,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh) AS refresh_sites,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh AND requires_group) AS group_sites,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh AND missing_status) AS missing_sites,
    min(retry_at) AS retry_at,
    bool_or(refresh_pending) AS refresh_pending
  FROM viafrei_targets GROUP BY id
), candidate_totals AS (
SELECT selected.id, array_agg(DISTINCT operator_name ORDER BY operator_name) AS "operatorNames", count(*)::int AS total,
  count(*) FILTER (WHERE possible_shared_site IS NULL AND state = 'available')::int AS available,
  count(*) FILTER (WHERE possible_shared_site IS NULL AND state IN ('occupied','reserved','out_of_service'))::int AS unavailable,
  min(observed_at) FILTER (WHERE possible_shared_site IS NULL AND state <> 'unknown') AS observed_at,
  min(swiss_observed_at) FILTER (WHERE state <> 'unknown') AS "swissObservedAt",
  array_agg(DISTINCT swiss_refresh_key) FILTER (WHERE swiss_refresh_key IS NOT NULL) AS "swissEVSEKey",
  ARRAY(SELECT unnest(evse.refresh_providers) FROM selected_evses evse WHERE evse.id = selected.id
      AND (NOT $9 OR evse.has_observation OR (coalesce(${viaFreiOperatorSQL("evse.operator_name")},'') NOT IN ('jet','edri')
        AND NOT EXISTS (SELECT FROM viafrei_targets t WHERE t.id=evse.id AND t.operator_name=evse.operator_name
          AND evse.evse_key=ANY(t.evse_keys))))
    UNION SELECT catalog.provider FROM catalog_refresh catalog WHERE catalog.id=selected.id
      AND coalesce(${viaFreiOperatorSQL("catalog.operator_name")},'') NOT IN ('jet','edri')
      AND NOT EXISTS (SELECT FROM viafrei_targets t WHERE t.id=catalog.id AND t.operator_name=catalog.operator_name
        AND catalog.location_id=ANY(t.member_ids)) ORDER BY 1) AS "refreshProviders"
FROM selected_evses selected GROUP BY selected.id
)
SELECT candidate.id, candidate."operatorNames", candidate.total, candidate."swissObservedAt", candidate."swissEVSEKey", candidate."refreshProviders",
  candidate.available + coalesce(site.available,0) + coalesce(cabinet.available,0) AS "knownAvailable",
  candidate.unavailable + coalesce(site.unavailable,0) + coalesce(cabinet.unavailable,0) AS "knownUnavailable",
  least(candidate.observed_at, site.observed_at, cabinet.observed_at) AS "observedAt", site.stale_report_at AS "staleReportAt",
  coalesce(site.refresh_sites, '{}'::uuid[]) AS "refreshSiteIds", coalesce(site.group_sites, '{}'::uuid[]) AS "powerGroupSiteIds",
  coalesce(site.missing_sites, '{}'::uuid[]) AS "missingStatusSiteIds", site.retry_at AS "siteRetryAt",
  coalesce(site.refresh_pending,false) AS "siteRefreshPending"
FROM candidate_totals candidate LEFT JOIN site_totals site USING (id) LEFT JOIN possible_shared_totals cabinet USING (id)`;
