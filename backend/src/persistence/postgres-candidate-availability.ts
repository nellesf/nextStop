import { dispatchPreferred } from "./preferred-availability.js";
import { uncertainCableSQL } from "./qualified-inventory.js";
import { localRequestsSQL, scopedReadingsSQL, sitePlanSQL, withSiteCatalogues } from "./targeted-sources.js";
import type { SiteStatusDispatch, SiteStatusTarget } from "../application/site-status-task.js";
import { pinnedPower } from "./search-power.js";
import { dispatchSiteLookups } from "./site-status-demand.js";
import type { Pool } from "pg";
import type { ParkAvailability } from "../domain/candidate-search.js";
import type { LiveProviderId } from "../domain/live-provider.js";
import { germanReadingKeySQL } from "./chargepoint-outlet-identity.js";
import { pointLiveProvidersSQL } from "./point-live-providers.js";
import { confirmedAlternateQualifiesSQL, sharedCableStateSQL } from "./shared-cable-availability.js";
import { reviewedSiteMembershipsSQL, reviewedSiteParameter } from "./reviewed-site-availability.js";
import { siteInventoryMembershipsSQL, legacyCatalogueDemandSQL } from "./site-inventory-availability.js";
import { eroundDirectoryParameter, viaFreiTargetsSQL, viaFreiOperatorSQL } from "./viafrei-targets.js";
import { autostromOperator } from "../providers/viafrei/eround-seeds.js";
import { availabilityLimits, InvalidAvailabilityContextError, type AvailabilityContext,
  type AvailabilityReading, type AvailabilityResponse, type AvailabilitySelection,
  type OperatorRefreshScope } from "../application/candidate-availability.js";

export interface AvailabilityRow {
  readonly researchURL?: string;
  readonly researchURLs?: readonly string[];
  readonly verifiedTotal?: number;
  readonly researchStates?: readonly {evseId:string|null; state:string}[];
  readonly researchAnchor?: string;
  readonly researchPoints?: string[];
  readonly targets?: SiteStatusTarget[];
  readonly id: string; readonly operatorName: string; readonly total: number;
  readonly knownAvailable: number; readonly knownUnavailable: number; readonly observedAt: Date | null;
  readonly voltage800: number; readonly reported800: number;
  readonly swissObservedAt: Date | null;
  readonly swissEVSEKey: string[] | null;
  readonly staleReportAt: Date | null;
  readonly refreshSiteIds: string[];
  readonly powerGroupSiteIds: string[];
  readonly siteRefreshPending: boolean;
  readonly siteRetryAt: Date | null;
  readonly missingStatusSiteIds: string[];
  readonly refreshProviders: LiveProviderId[];
  readonly unresolvedProviders: LiveProviderId[];
  readonly unresolvedSwissEVSEKeys: string[];
  readonly unresolvedSiteIds: string[];
  readonly unresolvedSitePending: boolean;
}

function availability(rows: readonly AvailabilityRow[], context: AvailabilityContext): ParkAvailability {
  let total = 0, knownAvailable = 0, knownUnavailable = 0;
  let voltage800 = 0, reported800 = 0;
  let observed = Infinity, staleReport = Infinity, validUntil = context.expiresAt;
  for (const row of rows) {
    if (row.total < 0 || (row.total===0 && row.verifiedTotal!==0) || row.knownAvailable + row.knownUnavailable > row.total) throw new InvalidAvailabilityContextError();
    total += row.total;
    knownAvailable += row.knownAvailable;
    knownUnavailable += row.knownUnavailable;
    if (row.voltage800 > 0) {
      voltage800 += row.voltage800;
      reported800 += row.reported800;
    }
    if (row.observedAt) observed = Math.min(observed, +row.observedAt);
    if (row.staleReportAt) staleReport = Math.min(staleReport, +row.staleReportAt);
    if (row.swissObservedAt) validUntil = Math.min(validUntil, +row.swissObservedAt + availabilityLimits.maximumAgeSeconds * 1_000);
  }
  const unknown = total - knownAvailable - knownUnavailable;
  return { knownAvailable, knownUnavailable, unknown, total, complete: unknown === 0,
    ...(rows.length===1 && rows[0]?.researchURL && {researchURL:rows[0].researchURL,
      ...(rows[0].researchURLs && {researchURLs:rows[0].researchURLs}),
      ...(rows[0].verifiedTotal!==undefined && {verifiedTotal:rows[0].verifiedTotal})}),
    ...(voltage800 > 0 && { voltage800: { total: voltage800, reported: reported800 } }),
    ...(Number.isFinite(staleReport) ? { staleReportAt: new Date(staleReport).toISOString() } : {}),
    ...(context.germanStatusPolicy === "lastReported" && Number.isFinite(observed) ? { validUntil: new Date(validUntil).toISOString() } : {}),
    ...(Number.isFinite(observed) ? { observedAt: new Date(observed).toISOString() } : {}) };
}

/** Read-only, bounded by selected public candidates. Canonical EVSE ownership matches the power projections. */
export class PostgresCandidateAvailability implements AvailabilityReading {
  constructor(private readonly pool: Pool, private readonly sites?: SiteStatusDispatch,
    private readonly research: boolean | "webOnly" = false) {}
  async read(context: AvailabilityContext, candidates: readonly AvailabilitySelection[], now: Date): ReturnType<AvailabilityReading["read"]> {
    const projection = await this.pool.query(`SELECT id FROM nextstop.projection_versions
      WHERE id = $1 AND status IN ('active','retired') AND search_pruned_at IS NULL`, [context.projectionId]);
    if (projection.rowCount !== 1) throw new InvalidAvailabilityContextError();
    const valuesForQuery = [context.projectionId, context.candidateKind,
      context.minimumPowerKW, JSON.stringify(candidates), new Date(now.getTime() - availabilityLimits.maximumAgeSeconds * 1_000),
      new Date(now.getTime() - availabilityLimits.refreshAfterSeconds * 1_000), now, reviewedSiteParameter,
      context.germanStatusPolicy === "lastReported",eroundDirectoryParameter];
    if (context.powerAnchors && !this.sites) throw new InvalidAvailabilityContextError();
    const power = JSON.stringify(await pinnedPower(this.pool,context,now));
    const result = await this.readBoundedInventory(valuesForQuery, power, this.sites ? [] : undefined);
    if (result.rows.length !== candidates.reduce((n, candidate) => n + candidate.operatorNames.length, 0)) {
      throw new InvalidAvailabilityContextError();
    }
    const grouped = new Map<string, Map<string, AvailabilityRow>>();
    for (const row of result.rows) {
      const byOperator = grouped.get(row.id) ?? new Map<string, AvailabilityRow>();
      if (byOperator.has(row.operatorName)) throw new InvalidAvailabilityContextError();
      byOperator.set(row.operatorName, row);
      grouped.set(row.id, byOperator);
    }
    // Check candidate IDs and exact operator names before scheduling external work.
    if (candidates.some(item => item.operatorNames.some(name => !grouped.get(item.id)?.has(name)))) {
      throw new InvalidAvailabilityContextError();
    }
    if (this.sites) {
      const baseline = this.research === "webOnly" ? result.rows : await dispatchSiteLookups(this.pool, this.sites, context, now, result.rows,
        tasks => this.readBoundedInventory(valuesForQuery, power, tasks).then(data => data.rows));
      const current = this.research
        ? await dispatchPreferred(this.pool, this.sites, context, now, baseline, this.research === "webOnly") : baseline;
      for (const row of current) {
        const operators = grouped.get(row.id);
        if (!operators?.has(row.operatorName)) throw new InvalidAvailabilityContextError();
        operators.set(row.operatorName, row);
      }
      result.rows = current;
    }
    // Retention can begin between validation and aggregation; never return partially pruned counts.
    const retained = await this.pool.query(`SELECT id FROM nextstop.projection_versions
      WHERE id = $1 AND status IN ('active','retired') AND search_pruned_at IS NULL`, [context.projectionId]);
    if (retained.rowCount !== 1) throw new InvalidAvailabilityContextError();
    const refreshScopes = new Map<string, Map<string, OperatorRefreshScope>>();
    const values: AvailabilityResponse["candidates"] = candidates.map((selection) => {
      const scopes = new Map<string, OperatorRefreshScope>();
      const rows = selection.operatorNames.map(name => {
        const row = grouped.get(selection.id)?.get(name);
        if (!row) throw new InvalidAvailabilityContextError();
        scopes.set(name, { providers: row.unresolvedProviders, swissEVSEKeys: row.unresolvedSwissEVSEKeys,
          siteIds: row.unresolvedSiteIds, siteRefreshPending: row.unresolvedSitePending, siteRetryAt: row.siteRetryAt });
        return row;
      });
      refreshScopes.set(selection.id, scopes);
      return { ...selection, availability: availability(rows, context),
        ...(rows.length > 1 ? { operators: rows.map(row => ({ operatorName: row.operatorName, availability: availability([row], context) })) } : {}) };
    });
    const refreshSiteIds = [...new Set(result.rows.flatMap((row) => row.refreshSiteIds))];
    const swissEVSEKeys = [...new Set(result.rows.flatMap(row => row.swissEVSEKey ?? []))];
    const powerGroupSiteIds = [...new Set(result.rows.flatMap((row) => row.powerGroupSiteIds))];
    const missingStatusSiteIds = result.rows.flatMap((row) => row.missingStatusSiteIds);
    const retryAt = Math.min(...result.rows.flatMap((row) => row.siteRetryAt ? [row.siteRetryAt.getTime()] : []));
    return { candidates: values, refreshScopes, refreshProviders: [...new Set(result.rows.flatMap((row) => row.refreshProviders))].sort(),
      ...(swissEVSEKeys.length ? { swissEVSEKeys } : {}),
      ...(refreshSiteIds.length ? { refreshSiteIds } : {}),
      ...(powerGroupSiteIds.length ? { powerGroupSiteIds } : {}),
      ...(missingStatusSiteIds.length ? { missingStatusSiteIds } : {}),
      ...(Number.isFinite(retryAt) ? { siteRetryAt: new Date(retryAt) } : {}),
      ...(result.rows.some((row) => row.siteRefreshPending) ? { siteRefreshPending: true } : {}) };
  }

  // Keep the plan on the physical pool connection. Only the plan is shared:
  // every read binds its own projection, selections, power and observation times.
  // Both planner settings revert at the end of the read-only transaction.
  private async readBoundedInventory(values: unknown[], power: string, tasks?: readonly SiteStatusTarget[]) {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN READ ONLY; SET LOCAL jit = off; SET LOCAL plan_cache_mode = force_generic_plan");
      const result = await client.query<AvailabilityRow>(this.research === "webOnly" ?
        { name: "nextstop_web_inventory_v1", text: webInventoryQuery, values: [...values.slice(0,4), power] } : tasks ?
        { name: this.research ? "nextstop_site_research_v2" : "nextstop_site_status_v2",
          text: this.research ? researchQuery : siteAvailabilityQuery, values: [...values,JSON.stringify(tasks),power] } :
        { name: "nextstop_park_availability_v2", text: availabilityQuery, values });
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

const legacyProviderDemandSQL = `provider_demand AS (
  -- A stale feed for a known point does not make a different point resolvable.
  -- When reports conflict, only a contributor can change that conflict.
  SELECT evse.id, evse.operator_name, source.provider,
    coalesce(cabinet.available + cabinet.unavailable < cabinet.total, evse.state = 'unknown')
      AND (NOT evse.has_observation OR source.provider = ANY(evse.reporting_providers)) AS can_resolve
  FROM selected_evses evse CROSS JOIN LATERAL unnest(evse.refresh_providers) source(provider)
  LEFT JOIN reviewed_cabinets cabinet USING (id,operator_name,possible_shared_site)
  -- Autostrom uses its targeted site proof. Only refresh a nationwide feed
  -- when it has actually supplied a reading for this particular EVSE.
  WHERE NOT $9 OR CASE WHEN evse.operator_name='${autostromOperator}'
    THEN evse.has_observation AND source.provider = ANY(evse.reporting_providers)
    ELSE evse.has_observation OR (coalesce(${viaFreiOperatorSQL("evse.operator_name")},'') NOT IN ('jet','edri')
      AND NOT EXISTS (SELECT FROM viafrei_targets t WHERE t.id=evse.id AND t.operator_name=evse.operator_name
        AND evse.evse_key=ANY(t.evse_keys))) END
  UNION ALL
  SELECT catalog.id, catalog.operator_name, catalog.provider, EXISTS (
    SELECT FROM register_memberships reg JOIN selected_evses evse USING (id,operator_name,evse_key)
    WHERE reg.id=catalog.id AND reg.operator_name=catalog.operator_name AND evse.state='unknown' AND NOT evse.has_observation
      AND (reg.location_id=catalog.location_id OR (catalog.location_id IS NULL AND EXISTS (
        SELECT FROM plenitude_points p WHERE p.id=reg.id AND p.charging_point_id=reg.charging_point_id))))
  FROM catalog_refresh catalog
  WHERE catalog.operator_name<>'${autostromOperator}' AND coalesce(${viaFreiOperatorSQL("catalog.operator_name")},'') NOT IN ('jet','edri')
    AND NOT EXISTS (SELECT FROM viafrei_targets t WHERE t.id=catalog.id AND t.operator_name=catalog.operator_name
      AND catalog.location_id=ANY(t.member_ids))
), provider_totals AS (
  SELECT id, operator_name, array_agg(DISTINCT provider) AS providers,
    array_agg(DISTINCT provider) FILTER (WHERE can_resolve) AS unresolved_providers
  FROM provider_demand GROUP BY id, operator_name
)`;

const selectedLocationsSQL = `requested AS (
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
)`;

const evseIdentitySQL = `CASE WHEN point.canonical_evse_identity IS NULL THEN 'source:' || COALESCE(point.provider_id, 'legacy') || ':' || point.charging_point_id::text
      WHEN EXISTS (SELECT 1 FROM nextstop.projection_conflicts conflict WHERE conflict.projection_id = point.projection_id
        AND conflict.canonical_evse_identity = point.canonical_evse_identity AND conflict.resolution = 'kept_distinct')
        THEN 'point:' || point.charging_point_id::text
      ELSE 'canonical:' || point.canonical_evse_identity END`;

// Preserve canonical ownership across operators before applying the selection.
// Only include the static register and any structural edits pinned before rollout.
// Never join a previous availability snapshot or plan a provider lookup here.
const webInventoryQuery = `
WITH ${selectedLocationsSQL}, power_edits AS MATERIALIZED (
  SELECT * FROM jsonb_to_recordset($5::jsonb) AS e(id uuid,power int,"originalPower" int)
), identities AS (
  SELECT locations.id, locations.location_id, point.charging_point_id, location.operator_name,
    ${evseIdentitySQL} AS evse_key
  FROM locations JOIN nextstop.normalized_charging_points point
    ON point.projection_id=$1 AND point.location_id=locations.location_id
  JOIN nextstop.normalized_charging_locations location
    ON location.projection_id=point.projection_id AND location.location_id=point.location_id
  WHERE COALESCE((SELECT e.power FROM power_edits e WHERE e.id=point.charging_point_id
    AND e."originalPower"=point.maximum_power_kw),point.maximum_power_kw)>=$3
), owned AS (
  SELECT DISTINCT ON (id,evse_key) * FROM identities
  ORDER BY id,evse_key,charging_point_id,operator_name
)
SELECT id,operator_name AS "operatorName",count(*)::int AS total,
  min(location_id::text) AS "researchAnchor",
  array_agg(charging_point_id ORDER BY charging_point_id) AS "researchPoints",
  jsonb_agg(jsonb_build_object('evseId', CASE WHEN evse_key LIKE 'canonical:%' THEN substr(evse_key,11) END,
    'state','unknown') ORDER BY charging_point_id) AS "researchStates",
  0 AS "knownAvailable",0 AS "knownUnavailable",NULL AS "observedAt",NULL AS "staleReportAt",
  0 AS "voltage800",0 AS "reported800",NULL AS "swissObservedAt",NULL AS "swissEVSEKey",
  '{}'::text[] AS "refreshSiteIds",'{}'::text[] AS "powerGroupSiteIds",'{}'::text[] AS "missingStatusSiteIds",
  '{}'::text[] AS "refreshProviders",'{}'::text[] AS "unresolvedProviders",'{}'::text[] AS "unresolvedSwissEVSEKeys",
  '{}'::text[] AS "unresolvedSiteIds",false AS "unresolvedSitePending",false AS "siteRefreshPending",NULL AS "siteRetryAt"
FROM owned JOIN requested USING(id)
WHERE operator_name=ANY(requested."operatorNames")
GROUP BY id,operator_name`;

function buildAvailabilityQuery(scoped: boolean, research = false) {
  const match = (sql: string) => scoped ? withSiteCatalogues(sql) : sql;
  const snapshots = scoped ? "site_sources" : "nextstop.availability_snapshots";
  const readings = scoped ? "site_readings" : "nextstop.availability_observations";
  const viaFrei = scoped ? match(viaFreiTargetsSQL).replaceAll("nextstop.viafrei_site_cache","viafrei_readings") : viaFreiTargetsSQL;
  return `
WITH ${scoped ? `${scopedReadingsSQL}, power_edits AS MATERIALIZED (
  SELECT * FROM jsonb_to_recordset($12::jsonb) AS e(id uuid,anchor uuid,power int,"originalPower" int)
),` : ""} ${selectedLocationsSQL}, register_memberships AS (
  SELECT locations.id, locations.location_id, point.charging_point_id, location.operator_name, ${germanReadingKeySQL} AS provider_evse_key,
    point.source_reference->>'confirmedAlternateCableKey' AS alternate_cable_key,
    ${confirmedAlternateQualifiesSQL("$3")} AS alternate_qualifies,
    ${match(pointLiveProvidersSQL("$7","snap.status='active'"))} AS live_provider_ids,
    ${evseIdentitySQL} AS evse_key
  FROM locations JOIN nextstop.normalized_charging_points point
    ON point.projection_id = $1 AND point.location_id = locations.location_id AND
      ${scoped ? `COALESCE((SELECT e.power FROM power_edits e WHERE e.id=point.charging_point_id
        AND e."originalPower"=point.maximum_power_kw),point.maximum_power_kw)` : "point.maximum_power_kw"} >= $3
  JOIN nextstop.normalized_charging_locations location
    ON location.projection_id = point.projection_id AND location.location_id = point.location_id
), ${reviewedSiteMembershipsSQL}, ${match(siteInventoryMembershipsSQL)}, ${scoped ? sitePlanSQL : legacyCatalogueDemandSQL}, evses AS (
  SELECT membership.id, membership.evse_key,
    (array_agg(membership.operator_name ORDER BY membership.charging_point_id, membership.operator_name))[1] AS operator_name,
    min(membership.possible_shared_site) AS possible_shared_site,
    -- Bind equipment to the same deduplicated, power-qualified EVSE as its
    -- status. An explicit unknown state still carries valid equipment data.
    ${scoped ? "bool_or(source.provider_id='tesla_de' AND observation.voltage800)" : "false"} AS voltage800,
    min(observation.availability_state) FILTER (WHERE membership.possible_shared_site IS NOT NULL) AS ccs_state,
    CASE ${sharedCableStateSQL("membership.shared_connectors","membership.provider_evse_key","membership.qualifying_cable")}
      WHEN bool_or(observation.availability_state = 'unknown') OR count(DISTINCT observation.availability_state) <> 1
      THEN 'unknown' ELSE min(observation.availability_state) END AS state,
    min(observation.observed_at) FILTER (WHERE observation.availability_state <> 'unknown') AS observed_at,
    count(observation.source_reference) > 0 AS has_observation,
    array_agg(DISTINCT source.provider_id) FILTER (WHERE observation.source_reference IS NOT NULL) AS reporting_providers,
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
  LEFT JOIN ${snapshots} snapshot ON snapshot.provider_id = source.provider_id
    AND snapshot.status = 'active' AND snapshot.observed_at <= $7
    AND (snapshot.observed_at > $5 OR (NOT $9::boolean AND snapshot.observed_at = $5)
      OR ($9 AND source.provider_id <> 'ich_tanke_strom'))
  -- The primary key guarantees at most one observation here. Keep this a bounded
  -- lookup even when the planner estimates many more requested EVSEs than exist.
  LEFT JOIN LATERAL (
    -- Keep the receipt even when a contradictory report disqualifies its state.
    -- An operator-wide fallback must never replace such an unresolved conflict.
    SELECT CASE WHEN membership.catalog_match AND reading.availability_state='available' AND ${match(uncertainCableSQL)}
      THEN 'unknown' WHEN ((membership.site_id IS NULL AND NOT membership.catalog_match) OR (
      (membership.catalog_match OR reading.source_reference ->> 'verifiedSiteInventory' = membership.site_id)
      AND NOT EXISTS (
        SELECT FROM ${snapshots} other_snapshot
        JOIN ${readings} other ON other.snapshot_id = other_snapshot.id
        WHERE other_snapshot.provider_id <> source.provider_id AND other_snapshot.status = 'active'
          AND (other_snapshot.provider_id IN ('chargecloud','ionity_ecomovement') OR
            (membership.catalog_match AND other_snapshot.provider_id <> 'ich_tanke_strom'))
          AND other_snapshot.observed_at <= $7 AND ($9 OR other_snapshot.observed_at >= $5)
          AND other.provider_id = other_snapshot.provider_id AND other.provider_evse_key = membership.provider_evse_key
          AND other.observed_at <= $7 AND ($9 OR other.observed_at >= $5)
          AND other.availability_state <> reading.availability_state))) THEN reading.availability_state END AS availability_state,
      reading.observed_at, reading.source_reference${scoped ? ", reading.voltage800" : ""}
    FROM ${readings} reading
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
), reviewed_cabinets AS (
  -- The reviewed cabinet has two CCS outlets and one alternate cable. Exactly one
  -- CCS state must be replaced with its combined state. Across the two possible
  -- wirings, count the lowest supported free and unavailable totals independently.
  SELECT id, operator_name, possible_shared_site, count(*) AS total,
    sum(ccs_free) + min(shared_free - ccs_free) AS available,
    sum(ccs_unavailable) + min(shared_unavailable - ccs_unavailable) AS unavailable,
    min(observed_at) AS observed_at
  FROM selected_evses CROSS JOIN LATERAL (SELECT
    (ccs_state IS NOT DISTINCT FROM 'available')::int AS ccs_free,
    (state IS NOT DISTINCT FROM 'available')::int AS shared_free,
    ((ccs_state IN ('occupied','reserved','out_of_service')) IS TRUE)::int AS ccs_unavailable,
    ((state IN ('occupied','reserved','out_of_service')) IS TRUE)::int AS shared_unavailable
  ) states WHERE possible_shared_site IS NOT NULL GROUP BY id, operator_name, possible_shared_site
), possible_shared_totals AS (
  SELECT id, operator_name, sum(available)::int AS available, sum(unavailable)::int AS unavailable,
    min(observed_at) FILTER (WHERE available + unavailable > 0) AS observed_at
  FROM reviewed_cabinets GROUP BY id, operator_name
), ${viaFrei}, site_totals AS (
  SELECT id, operator_name, sum(known_available)::int AS available, sum(known_unavailable)::int AS unavailable,
    min(observed_at) AS observed_at,
    min(observed_at) FILTER (WHERE reported_stale AND known_available + known_unavailable > 0) AS stale_report_at,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh) AS refresh_sites,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh AND requires_group) AS group_sites,
    array_agg(DISTINCT anchor_id ORDER BY anchor_id) FILTER (WHERE needs_refresh AND missing_status) AS missing_sites,
    array_agg(DISTINCT anchor_id) FILTER (WHERE needs_refresh AND known_available + known_unavailable < cardinality(evse_keys)) AS unresolved_sites,
    min(retry_at) AS retry_at,
    bool_or(refresh_pending AND known_available + known_unavailable < cardinality(evse_keys)) AS unresolved_pending,
    bool_or(refresh_pending) AS refresh_pending
  FROM viafrei_targets GROUP BY id, operator_name
), ${scoped ? localRequestsSQL : legacyProviderDemandSQL}, candidate_totals AS (
SELECT selected.id, selected.operator_name, count(*)::int AS total,
  count(*) FILTER (WHERE voltage800)::int AS voltage800,
  count(*) FILTER (WHERE voltage800 AND state<>'unknown')::int AS reported800,
  count(*) FILTER (WHERE possible_shared_site IS NULL AND state = 'available')::int AS available,
  count(*) FILTER (WHERE possible_shared_site IS NULL AND state IN ('occupied','reserved','out_of_service'))::int AS unavailable,
  min(observed_at) FILTER (WHERE possible_shared_site IS NULL AND state <> 'unknown') AS observed_at,
  min(swiss_observed_at) FILTER (WHERE state <> 'unknown') AS "swissObservedAt",
  array_agg(DISTINCT swiss_refresh_key) FILTER (WHERE swiss_refresh_key IS NOT NULL) AS "swissEVSEKey",
  array_agg(DISTINCT swiss_refresh_key) FILTER (WHERE swiss_refresh_key IS NOT NULL AND state='unknown') AS unresolved_swiss
FROM selected_evses selected GROUP BY selected.id, selected.operator_name
)
SELECT ${scoped ? `coalesce((SELECT jsonb_agg(q.target ORDER BY q.target) FROM site_requests q
    WHERE q.id=candidate.id AND q.operator_name=candidate.operator_name),'[]'::jsonb) AS targets,` : ""}
  ${research ? `(SELECT min(r.location_id::text) FROM register_memberships r
      WHERE r.id=candidate.id AND r.operator_name=candidate.operator_name) AS "researchAnchor",
    (SELECT jsonb_agg(jsonb_build_object('evseId',
        CASE WHEN r.evse_key LIKE 'canonical:%' THEN substr(r.evse_key,11) END,
        'state',CASE WHEN s.possible_shared_site IS NULL THEN coalesce(s.state,'unknown') ELSE 'unknown' END)
        ORDER BY r.charging_point_id)
      FROM register_memberships r JOIN selected_evses s USING (id,evse_key,operator_name)
      WHERE r.id=candidate.id AND r.operator_name=candidate.operator_name) AS "researchStates",
    ARRAY(SELECT DISTINCT r.charging_point_id FROM register_memberships r
      WHERE r.id=candidate.id AND r.operator_name=candidate.operator_name ORDER BY r.charging_point_id) AS "researchPoints",` : ""}
  candidate.id, candidate.operator_name AS "operatorName", candidate.total, candidate."swissObservedAt", candidate."swissEVSEKey",
  candidate.voltage800 ${scoped ? "+ coalesce(discovered.voltage800,0)" : ""} AS "voltage800",
  candidate.reported800 ${scoped ? "+ coalesce(discovered.reported800,0)" : ""} AS "reported800",
  ${scoped ? `'{}'::text[] AS "refreshProviders", '{}'::text[] AS "unresolvedProviders"` :
    `coalesce(demand.providers, '{}'::text[]) AS "refreshProviders", coalesce(demand.unresolved_providers, '{}'::text[]) AS "unresolvedProviders"`},
  coalesce(candidate.unresolved_swiss, '{}'::text[]) AS "unresolvedSwissEVSEKeys",
  coalesce(site.unresolved_sites, '{}'::uuid[]) AS "unresolvedSiteIds", coalesce(site.unresolved_pending,false) AS "unresolvedSitePending",
  candidate.available + coalesce(site.available,0) + coalesce(cabinet.available,0) ${scoped ? "+ coalesce(discovered.available,0)" : ""} AS "knownAvailable",
  candidate.unavailable + coalesce(site.unavailable,0) + coalesce(cabinet.unavailable,0) ${scoped ? "+ coalesce(discovered.unavailable,0)" : ""} AS "knownUnavailable",
  least(candidate.observed_at, site.observed_at, cabinet.observed_at${scoped ? ",discovered.observed_at" : ""}) AS "observedAt", site.stale_report_at AS "staleReportAt",
  coalesce(site.refresh_sites, '{}'::uuid[]) AS "refreshSiteIds", coalesce(site.group_sites, '{}'::uuid[]) AS "powerGroupSiteIds",
  coalesce(site.missing_sites, '{}'::uuid[]) AS "missingStatusSiteIds", site.retry_at AS "siteRetryAt",
  coalesce(site.refresh_pending,false) AS "siteRefreshPending"
FROM candidate_totals candidate LEFT JOIN site_totals site USING (id,operator_name)
  LEFT JOIN possible_shared_totals cabinet USING (id,operator_name)
  ${scoped ? "LEFT JOIN local_totals discovered USING (id,operator_name)" : "LEFT JOIN provider_totals demand USING (id,operator_name)"}`;
}

export const availabilityQuery = buildAvailabilityQuery(false);
export const siteAvailabilityQuery = buildAvailabilityQuery(true);
const researchQuery = buildAvailabilityQuery(true, true);
