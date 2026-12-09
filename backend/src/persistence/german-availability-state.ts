import type { PoolClient } from "pg";
import type { GermanGeographicClaim, GermanSiteInventory } from "../domain/live-provider.js";
import { exactGermanPointSQL, germanPointProvidersSQL } from "./point-live-providers.js";
import { reviewedGermanSites } from "../providers/mobilithek/reviewed-sites.js";

export const reviewedGermanKeys = reviewedGermanSites.flatMap(site => site.sourceKeys);

// The input CTE supplies a batch of normalized rows. Resolve the entire key set before looking up
// locations; a correlated lookup can build a bitmap of the whole projection for each individual EVSE.
export function eligibleGermanInputsSQL(projection: string, reviewed: string, usePublishedInventory = true): string {
  return `matches AS MATERIALIZED (
    SELECT p.location_id, p.provider_id, p.identity_decision, p.native_identity, p.provider_evse_key, p.canonical_evse_identity, p.source_reference,
      count(*) OVER (PARTITION BY p.canonical_evse_identity) AS copies
    FROM nextstop.normalized_charging_points p WHERE p.projection_id = ${projection}
      AND p.canonical_evse_identity = ANY(ARRAY(
        SELECT i.provider_evse_key FROM input i WHERE NOT (i.provider_evse_key = ANY(${reviewed}::text[]))))
  ), active_locations AS MATERIALIZED (
    SELECT l.location_id FROM nextstop.normalized_charging_locations l WHERE l.projection_id = ${projection} AND l.active
      AND l.location_id = ANY(ARRAY(SELECT m.location_id FROM matches m WHERE m.copies = 1))
  ), eligible AS (
    SELECT i.* FROM input i
    LEFT JOIN matches point ON point.canonical_evse_identity = i.provider_evse_key AND point.copies = 1
    LEFT JOIN active_locations l ON l.location_id = point.location_id
    WHERE i.provider_evse_key = ANY(${reviewed}::text[]) ${usePublishedInventory ? `OR EXISTS (
      -- Keep the selective GIN lookup inside the subquery. OFFSET 0 prevents the
      -- planner from pulling the provider filter into a per-EVSE catalogue scan.
      SELECT FROM (
        SELECT s.provider_id FROM nextstop.german_site_inventories s
        WHERE s.points @> jsonb_build_array(jsonb_build_object('evseKey', i.provider_evse_key))
        UNION ALL
        SELECT s.provider_id FROM nextstop.german_site_inventories s
        WHERE i.provider_id='ionity_ecomovement' AND left(i.provider_evse_key,6)='DECKEE'
          AND s.points @> jsonb_build_array(jsonb_build_object('circleKCabinet',
            jsonb_build_object('alternate',jsonb_build_object('evseKey',i.provider_evse_key))))
        OFFSET 0
      ) hit WHERE hit.provider_id = i.provider_id)` : ""} OR (l.location_id IS NOT NULL AND ${exactGermanPointSQL}
      AND i.provider_id = ANY(${germanPointProvidersSQL}))
  )`;
}

export interface GermanPublication {
  readonly kind: "snapshot" | "delta";
  readonly projectionId: string | null;
  readonly relayCursorAt?: string;
  readonly retainedRelayFullAt?: string;
  readonly inventoryScope?: "published_DEU_locations";
  readonly withdrawnSiteInventoryIds?: readonly string[];
  readonly siteInventories?: readonly GermanSiteInventory[];
  readonly geographicClaims?: readonly GermanGeographicClaim[];
}

export interface GermanActiveSnapshot {
  id: string;
  sourceHash: string;
  observedAt: Date;
  fetchedAt: Date;
  projectionId: string | null;
  fullAt: Date | null;
  cursorAt: Date | null;
  catalogAt: Date | null;
}

export async function activeGermanState(client: PoolClient, provider: string, publication: GermanPublication) {
  // Lock the pointer for the short publication transaction. Downloads and bulk writes happen beforehand.
  const current = await client.query<{ id: string }>("SELECT id FROM nextstop.projection_versions WHERE status = 'active' FOR SHARE");
  if ((current.rows[0]?.id ?? null) !== publication.projectionId) throw new Error("Availability projection changed during refresh.");
  const { rows } = await client.query<GermanActiveSnapshot>(`SELECT id, source_hash AS "sourceHash", observed_at AS "observedAt",
    fetched_at AS "fetchedAt", german_projection_id AS "projectionId", german_relay_full_at AS "fullAt", german_site_catalog_at AS "catalogAt",
    german_relay_cursor_at AS "cursorAt" FROM nextstop.availability_snapshots
    WHERE provider_id = $1 AND status = 'active' FOR UPDATE`, [provider]);
  return rows[0];
}

export function requireMonotonePublication(active: GermanActiveSnapshot | undefined, observedAt: Date, fetchedAt: Date) {
  if (active && (+active.observedAt > +observedAt || (+active.observedAt === +observedAt && +active.fetchedAt > +fetchedAt))) {
    throw new Error("Out-of-order availability publication.");
  }
}

export function cursorValues(publication: GermanPublication, fetchedAt: Date, active?: GermanActiveSnapshot) {
  if (publication.retainedRelayFullAt) {
    if (active?.projectionId !== publication.projectionId || !active.catalogAt || !active.cursorAt ||
      active.fullAt?.toISOString() !== publication.retainedRelayFullAt ||
      publication.relayCursorAt !== undefined || publication.siteInventories !== undefined) {
      throw new Error("Relay baseline changed during direct status refresh.");
    }
    return [active.fullAt, active.cursorAt] as const;
  }
  if (!publication.relayCursorAt) return [null, null] as const;
  const cursor = new Date(publication.relayCursorAt);
  if (!Number.isFinite(+cursor) || +cursor > +fetchedAt) throw new Error("Invalid relay refresh cursor.");
  const sameProjection = active && active.projectionId === publication.projectionId;
  if (sameProjection && active.cursorAt && +cursor < +active.cursorAt) throw new Error("Out-of-order relay refresh cursor.");
  const fullAt = publication.kind === "snapshot" ? cursor : sameProjection ? active.fullAt : null;
  return fullAt ? [fullAt, cursor] as const : [null, null] as const;
}

export async function confirmGermanState(client: PoolClient, active: GermanActiveSnapshot, publication: GermanPublication,
  hash: string, observedAt: Date, fetchedAt: Date): Promise<void> {
  const [fullAt, cursorAt] = cursorValues(publication, fetchedAt, active);
  await client.query(`UPDATE nextstop.availability_snapshots SET fetched_at = greatest(fetched_at,$2), observed_at = $3,
    source_hash = $4, german_relay_full_at = $5, german_relay_cursor_at = $6, german_site_catalog_at = $7 WHERE id = $1 AND status = 'active'`,
  [active.id, fetchedAt, observedAt, hash, fullAt, cursorAt, publication.siteInventories === undefined ? active.catalogAt : fetchedAt]);
}

// A complete German location scan can confirm an unchanged physical EVSE after an older
// worker marked it absent. Compare with the last real report, never with the synthetic
// marker's clock. Older markers only kept its content hash; recover that exact provenance
// from retained publications. Missing or conflicting evidence keeps the ordinary time rule.
const reconfirmedEcoPointsSQL = `WITH candidates AS MATERIALIZED (
  SELECT i.provider_evse_key, i.native_identity, i.availability_state, i.observed_at, i.source_reference,
    p.source_reference AS removal FROM nextstop.availability_observations i
  JOIN nextstop.availability_observations p USING (provider_id, provider_evse_key, native_identity)
  WHERE i.snapshot_id=$1 AND p.snapshot_id=$2 AND i.provider_id='ionity_ecomovement'
    AND p.availability_state='unknown' AND p.source_reference->'removed'='true'::jsonb
    AND p.source_reference->>'removal'='absent_from_complete_inventory'
    AND p.observed_at >= i.observed_at AND (p.source_reference->>'fetchedAt')::timestamptz < $4::timestamptz
    AND i.source_reference->>'providerId'=i.provider_id AND i.source_reference->>'sourceRecordId'=i.native_identity
    AND length(i.source_reference->>'relayEVSEUid') BETWEEN 1 AND 128
    AND NOT (i.source_reference ?| ARRAY['removed','conflict','conflictingObservations'])
), legacy_captures AS MATERIALIZED (
  SELECT (removal->>'fetchedAt')::timestamptz AS captured_at, removal->>'contentHash' AS removal_hash,
    min(provider_evse_key) AS sample_key FROM candidates WHERE NOT (removal ? 'previousReport') GROUP BY 1,2
), predecessors AS MATERIALIZED (
  SELECT c.captured_at, c.removal_hash, prior.id FROM legacy_captures c CROSS JOIN LATERAL (
    SELECT s.id, count(*) OVER (PARTITION BY s.published_at) AS contemporaries
    FROM nextstop.availability_snapshots s WHERE s.provider_id='ionity_ecomovement' AND s.status='retired'
      AND s.published_at <= c.captured_at AND (s.published_at < c.captured_at OR NOT EXISTS (
        SELECT FROM nextstop.availability_observations marker WHERE marker.snapshot_id=s.id AND marker.provider_evse_key=c.sample_key
          AND marker.source_reference->>'removal'='absent_from_complete_inventory'
          AND marker.source_reference->>'contentHash'=c.removal_hash))
    ORDER BY s.published_at DESC LIMIT 1
  ) prior WHERE prior.contemporaries=1
), reconfirmed AS MATERIALIZED (
  SELECT c.provider_evse_key FROM candidates c
  LEFT JOIN predecessors p ON NOT (c.removal ? 'previousReport') AND p.captured_at=(c.removal->>'fetchedAt')::timestamptz
    AND p.removal_hash=c.removal->>'contentHash'
  LEFT JOIN nextstop.availability_observations h ON h.snapshot_id=p.id AND h.provider_evse_key=c.provider_evse_key
    AND h.source_reference->>'contentHash'=c.removal->>'previousContentHash'
  CROSS JOIN LATERAL (SELECT coalesce(c.removal->'previousReport',
    h.source_reference || jsonb_build_object('state',h.availability_state)) AS report) previous
  WHERE previous.report->>'relayEVSEUid'=c.source_reference->>'relayEVSEUid' AND previous.report->>'sourceRecordId'=c.native_identity
    AND previous.report->>'providerId'=c.source_reference->>'providerId' AND previous.report->>'sourceUrl'=c.source_reference->>'sourceUrl'
    AND NOT (previous.report ?| ARRAY['removed','conflict','conflictingObservations'])
    AND ((previous.report->>'observedAt')::timestamptz < c.observed_at OR
      ((previous.report->>'observedAt')::timestamptz = c.observed_at AND previous.report->>'state'=c.availability_state))
)`;

/** A building version receives only validated eligible EVSEs. A newer event beats a delayed report even after days. */
export async function mergeGermanState(client: PoolClient, incoming: string, active: GermanActiveSnapshot,
  publication: GermanPublication, observedAt: Date, fetchedAt: Date, sourceHash: string): Promise<{ added: number; unchanged: boolean }> {
  const nationalFull = publication.inventoryScope === "published_DEU_locations" && publication.kind === "snapshot" &&
    publication.relayCursorAt !== undefined && (publication.siteInventories?.length ?? 0) > 0;
  // A freshly loaded snapshot has no per-ID planner statistics. Probe the composite primary key
  // for each incoming row to avoid comparing two large snapshots by a nested sequential loop.
  const overlaps = `overlapping_points AS MATERIALIZED (
    SELECT i.ctid AS incoming_row, p.availability_state, p.observed_at, p.native_identity, p.source_reference
    FROM nextstop.availability_observations i CROSS JOIN LATERAL (
      SELECT p.availability_state, p.observed_at, p.native_identity, p.source_reference
      FROM nextstop.availability_observations p WHERE p.snapshot_id=$2
        AND p.provider_id=i.provider_id AND p.provider_evse_key=i.provider_evse_key LIMIT 1
    ) p WHERE i.snapshot_id=$1 AND (p.observed_at > i.observed_at
      OR (p.observed_at = i.observed_at AND p.availability_state <> i.availability_state))
      ${nationalFull ? "AND i.provider_evse_key NOT IN (SELECT provider_evse_key FROM reconfirmed)" : ""}
  )`;
  await client.query(`${nationalFull ? reconfirmedEcoPointsSQL + "," : "WITH"} ${overlaps}
    UPDATE nextstop.availability_observations incoming SET
      availability_state = CASE WHEN prior.observed_at > incoming.observed_at THEN prior.availability_state ELSE 'unknown' END,
      observed_at = prior.observed_at, native_identity = prior.native_identity,
      source_reference = CASE WHEN prior.observed_at > incoming.observed_at OR
        (prior.availability_state = 'unknown' AND prior.source_reference ?| ARRAY['conflict','conflictingObservations']) OR
        (incoming.provider_id='ionity_ecomovement' AND prior.source_reference->'removed'='true'::jsonb)
        THEN CASE WHEN $3 AND prior.source_reference->>'relayEVSEUid' IS DISTINCT FROM incoming.source_reference->>'relayEVSEUid'
          THEN prior.source_reference - 'relayEVSEUid' ELSE prior.source_reference END
        ELSE incoming.source_reference || jsonb_build_object('conflict', jsonb_build_object('previousState', prior.availability_state,
          'previousObservedAt', prior.observed_at, 'previousContentHash', prior.source_reference ->> 'contentHash',
          'reportedState', incoming.availability_state)) END
    FROM overlapping_points prior WHERE incoming.ctid=prior.incoming_row`,
    [incoming, active.id, publication.kind === "snapshot", ...(nationalFull ? [publication.relayCursorAt] : [])]);
  const sameProjection = active.projectionId === publication.projectionId;
  const withdrawn = publication.withdrawnSiteInventoryIds ?? [];
  if (sameProjection) {
    // Replayed overlap, empty deltas and complete polls with identical eligible rows need only advance metadata.
    // New snapshot IDs have no useful planner statistics yet. Keep each lookup
    // correlated on the complete index key, even when both inputs are estimated at one row.
    const delta = await client.query<{ changed: boolean }>(`SELECT EXISTS (
      SELECT FROM nextstop.availability_observations i LEFT JOIN LATERAL (
        SELECT p.* FROM nextstop.availability_observations p WHERE p.snapshot_id=$2
          AND p.provider_id=i.provider_id AND p.provider_evse_key=i.provider_evse_key LIMIT 1
      ) p ON true WHERE i.snapshot_id = $1 AND (
          p.snapshot_id IS NULL OR (i.availability_state,i.observed_at,i.native_identity,
            (i.source_reference - 'fetchedAt') #- '{siteInventoryEvidence,fetchedAt}')
            IS DISTINCT FROM (p.availability_state,p.observed_at,p.native_identity,
            (p.source_reference - 'fetchedAt') #- '{siteInventoryEvidence,fetchedAt}')))
      OR (cardinality($3::text[]) > 0 AND EXISTS (SELECT FROM nextstop.availability_observations p
        WHERE p.snapshot_id = $2 AND p.source_reference ->> 'verifiedSiteInventory' = ANY($3)))
      OR ($4::boolean AND EXISTS (SELECT FROM nextstop.availability_observations p
        WHERE p.snapshot_id = $2 AND ((p.observed_at <= $5 AND p.source_reference -> 'removed' IS DISTINCT FROM 'true'::jsonb)
          OR p.source_reference ? 'relayEVSEUid')
          AND NOT EXISTS (SELECT FROM nextstop.availability_observations i
            WHERE i.snapshot_id=$1 AND i.provider_id=p.provider_id AND i.provider_evse_key=p.provider_evse_key OFFSET 0))) AS changed`,
    [incoming, active.id, withdrawn, publication.kind === "snapshot", observedAt]);
    if (!delta.rows[0]?.changed) return { added: 0, unchanged: true };
  }

  // On registry changes, retain only keys that also identify an eligible point in the new projection.
  const appended = await client.query(`WITH input AS (
    SELECT p.* FROM nextstop.availability_observations p WHERE p.snapshot_id = $2 AND NOT EXISTS (
      SELECT FROM nextstop.availability_observations i WHERE i.snapshot_id=$1 AND i.provider_id=p.provider_id AND i.provider_evse_key=p.provider_evse_key OFFSET 0))
    ${sameProjection ? "" : ", " + eligibleGermanInputsSQL("$7", "$8")}
    INSERT INTO nextstop.availability_observations
    (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
    SELECT $1,p.provider_id,p.provider_evse_key,p.native_identity,
      CASE WHEN absent THEN 'unknown' ELSE p.availability_state END,
      CASE WHEN absent THEN $4::timestamptz ELSE p.observed_at END,
      CASE WHEN absent THEN jsonb_build_object('providerId',p.provider_id,'sourceRecordId',p.native_identity,
        'qualityTier',p.source_reference -> 'qualityTier','observedAt',$4::timestamptz,'fetchedAt',$5::timestamptz,
        'contentHash',$6::text,'removed',true,'removal','absent_from_complete_inventory',
        'previousContentHash',p.source_reference -> 'contentHash')
        || CASE WHEN p.provider_id='ionity_ecomovement' THEN jsonb_build_object('previousReport',
          CASE WHEN p.source_reference ? 'relayEVSEUid' AND NOT (p.source_reference ?| ARRAY['conflict','conflictingObservations'])
          THEN jsonb_build_object('relayEVSEUid',p.source_reference->'relayEVSEUid','state',p.availability_state,
            'observedAt',p.observed_at,'providerId',p.provider_id,'sourceUrl',p.source_reference->'sourceUrl',
            'sourceRecordId',p.source_reference->'sourceRecordId') ELSE '{}'::jsonb END)
          ELSE '{}'::jsonb END
        WHEN $3::boolean THEN p.source_reference - 'relayEVSEUid' ELSE p.source_reference END
    FROM ${sameProjection ? "input" : "eligible"} p CROSS JOIN LATERAL (SELECT $3::boolean AND p.observed_at <= $4
      AND p.source_reference -> 'removed' IS DISTINCT FROM 'true'::jsonb AS absent) removal`,
  [incoming, active.id, publication.kind === "snapshot", observedAt, fetchedAt, sourceHash,
    ...(sameProjection ? [] : [publication.projectionId, reviewedGermanKeys])]);
  return { added: appended.rowCount ?? 0, unchanged: false };
}

export async function withdrawGermanInventories(client: PoolClient, incoming: string, withdrawn: readonly string[]): Promise<void> {
  if (!withdrawn.length) return;
  await client.query(`UPDATE nextstop.availability_observations SET source_reference =
      source_reference - 'verifiedSiteInventory' - 'siteInventoryEvidence'
      WHERE snapshot_id = $1 AND source_reference ->> 'verifiedSiteInventory' = ANY($2::text[])`, [incoming, withdrawn]);
}
