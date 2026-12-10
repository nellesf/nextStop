import { proveERoundClaim } from "./eround-catalogue.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { availabilityLimits } from "../application/candidate-availability.js";
import type { ViaFreiRefresh } from "../application/live-refresh-request.js";
import type { ViaFreiClient, ViaFreiObservation, ViaFreiPowerGroup, ViaFreiSite } from "../providers/viafrei/client.js";
import { eroundDirectoryParameter, viaFreiRefreshDueSQL, viaFreiWorkerSiteSQL } from "./viafrei-targets.js";

// A lease outlives the provider timeout; delayed responses are fenced by token.
const leaseSeconds = 45;
const backoffSeconds = 300;
const keepInactiveCacheDays = 7;

type StoredObservation = ViaFreiObservation & {
  readonly powerGroupsCheckedAt?: string;
  readonly powerGroupsConflictAt?: string;
  /** Same-instant evidence retained for conflict detection only. The signed query never reads it. */
  readonly withheldPowerGroups?: readonly ViaFreiPowerGroup[];
};

interface CachedSite {
  observation: StoredObservation | null;
  conflict_at: Date | null;
}

function equalReportedCounts(a: ViaFreiObservation, b: ViaFreiObservation): boolean {
  return a.sourceRecordId === b.sourceRecordId && a.minimumReportedPowerKW === b.minimumReportedPowerKW &&
    a.knownAvailable === b.knownAvailable && a.knownUnavailable === b.knownUnavailable && a.unknown === b.unknown;
}

function mergeGroupsAtSameInstant(previous: StoredObservation, received: ViaFreiObservation, checkedAt: string | undefined): StoredObservation {
  const evidence = [...(previous.powerGroups ?? []), ...(previous.withheldPowerGroups ?? [])];
  const contradiction = received.powerGroups?.some(group => evidence.some(other =>
    other.minimumPowerKW === group.minimumPowerKW && (other.total !== group.total ||
    other.knownAvailable !== group.knownAvailable || other.knownUnavailable !== group.knownUnavailable || other.unknown !== group.unknown ||
    (other.qualifiedOutlets && group.qualifiedOutlets && JSON.stringify(other.qualifiedOutlets) !== JSON.stringify(group.qualifiedOutlets)))));
  const lastCheckedAt = checkedAt ?? previous.powerGroupsCheckedAt;
  if (previous.powerGroupsConflictAt || contradiction) {
    return { ...received, powerGroups: [], powerGroupsConflictAt: received.observedAt,
      ...(lastCheckedAt ? { powerGroupsCheckedAt: lastCheckedAt } : {}) };
  }
  // At an unchanged source instant, an unavailable transfer contributes no evidence against
  // a previously visible group. Keep its original proof and mark that group stale.
  const sameFull = received.inventoryHash === previous.inventoryHash && received.catalogueHash === previous.catalogueHash && received.contentHash === previous.contentHash;
  const previousVisible = sameFull ? previous.powerGroups : undefined;
  let visible = received.powerGroups;
  if (received.powerGroupsTransportFailed) visible = previousVisible?.map(group => ({ ...group, stale: true }));
  else if (checkedAt === undefined) visible ??= previousVisible;
  const failedGroupTransfer = received.powerGroupsTransportFailed || (checkedAt === undefined && sameFull && previous.powerGroupsTransportFailed);
  const withheld = evidence.filter(prior => !visible?.some(group => group.minimumPowerKW === prior.minimumPowerKW));
  return { ...received, ...(visible?.length ? { powerGroups: visible } : {}),
    ...(failedGroupTransfer ? { powerGroupsTransportFailed: true as const } : {}),
    ...(lastCheckedAt ? { powerGroupsCheckedAt: lastCheckedAt } : {}),
    ...(withheld.length ? { withheldPowerGroups: withheld } : {}) };
}

/** Private worker invocation. No cloud task request contains a route, coordinate or provider payload. */
export async function refreshViaFreiSite(pool: Pool, target: Pick<ViaFreiRefresh, "projectionId" | "anchorLocationId" | "includePowerGroups">,
  client: Pick<ViaFreiClient, "read">, now: () => Date = () => new Date(), catalogueFetcher: typeof fetch = fetch): Promise<void> {
  const { projectionId, anchorLocationId, includePowerGroups } = target;
  const site = (await pool.query<ViaFreiSite>(viaFreiWorkerSiteSQL, [projectionId, anchorLocationId, eroundDirectoryParameter])).rows[0];
  if (!site) return;
  const token = randomUUID(), start = now();
  const lease = await pool.query<CachedSite>(`INSERT INTO nextstop.viafrei_site_cache AS cache
      (projection_id,anchor_id,next_attempt_at,lease_token) VALUES ($1,$2,$3,$4)
    ON CONFLICT (projection_id,anchor_id) DO UPDATE SET lease_token=excluded.lease_token,
      next_attempt_at=excluded.next_attempt_at WHERE ${viaFreiRefreshDueSQL("$6::boolean", "$5::timestamptz")}
    RETURNING observation,conflict_at`, [projectionId,anchorLocationId,new Date(+start+leaseSeconds*1000),token,start,includePowerGroups ?? false]);
  const previous = lease.rows[0];
  if (!previous) return;

  // Bound cleanup work to requested sites; no task ever polls an idle provider.
  await pool.query(`DELETE FROM nextstop.viafrei_site_cache WHERE (projection_id,anchor_id) IN (
    SELECT cache.projection_id,cache.anchor_id FROM nextstop.viafrei_site_cache cache
    LEFT JOIN nextstop.projection_versions v ON v.id=cache.projection_id
    WHERE cache.next_attempt_at<$1 AND (v.id IS NULL OR v.search_pruned_at IS NOT NULL)
    ORDER BY cache.next_attempt_at LIMIT 64 FOR UPDATE OF cache SKIP LOCKED)`,
  [new Date(+start-keepInactiveCacheDays*86_400_000)]);
  let received: ViaFreiObservation | null;
  const input: ViaFreiSite = { ...site, ...(includePowerGroups ? {includePowerGroups} : {}),
    ...(site.operator === "eround" ? {eroundProof:(claim,signal) => proveERoundClaim(pool,projectionId,site,claim,signal,now,catalogueFetcher)} : {}) };
  try { received = await client.read(input); }
  catch {
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET next_attempt_at=$4,lease_token=NULL,last_attempt_failed=true
      WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
    [projectionId,anchorLocationId,token,new Date(+now()+backoffSeconds*1000)]);
    return;
  }
  const checkedAt = includePowerGroups ? now().toISOString() : undefined;
  let observation: StoredObservation | null = received && checkedAt ? { ...received, powerGroupsCheckedAt: checkedAt } : received;
  let conflict = previous.conflict_at;
  // An older response cannot resurrect a conflicting report or undo a newer state.
  if (!received) conflict = null;
  else if (previous.observation) {
    const prior = previous.observation;
    const previousAt = Date.parse(prior.observedAt), incomingAt = Date.parse(received.observedAt);
    if (incomingAt < previousAt) {
      observation = checkedAt ? { ...prior, powerGroupsCheckedAt: checkedAt } : prior;
    } else if (incomingAt > previousAt) {
      conflict = null;
      if (!checkedAt && prior.powerGroupsCheckedAt && !prior.powerGroups?.length) {
        observation = { ...received, powerGroupsCheckedAt: prior.powerGroupsCheckedAt };
      }
    } else if (!equalReportedCounts(received, prior)) {
      conflict = new Date(incomingAt);
    } else {
      observation = mergeGroupsAtSameInstant(prior, received, checkedAt);
    }
  }
  const cooldown = received ? availabilityLimits.refreshAfterSeconds : backoffSeconds;
  await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=$4::jsonb,conflict_at=$5,
      next_attempt_at=$6,lease_token=NULL,last_attempt_failed=false
    WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
  [projectionId,anchorLocationId,token,observation ? JSON.stringify(observation) : null,conflict,new Date(+now()+cooldown*1000)]);
}
