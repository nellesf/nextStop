import { siteCataloguesSQL, withSiteCatalogues } from "./targeted-sources.js";
import { viaFreiGeographicSiteSQL } from "./viafrei-geographic-site.js";
import type { GeographicCoordinate } from "../domain/geodesy.js";
import { proveERoundClaim } from "./eround-catalogue.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { availabilityLimits } from "../application/candidate-availability.js";
import type { ViaFreiRefresh } from "../application/live-refresh-request.js";
import type { ViaFreiClient, ViaFreiObservation, ViaFreiPowerGroup, ViaFreiSite } from "../providers/viafrei/client.js";
import { eroundDirectoryParameter, viaFreiRefreshDueSQL, viaFreiWorkerSiteSQL } from "./viafrei-targets.js";
import { eroundCatalogueTransferMilliseconds } from "../providers/viafrei/eround-publication.js";
import { viaFreiTransportUnavailable } from "../providers/viafrei/transport.js";
import type { ERoundProof } from "../providers/viafrei/eround-directory.js";

// A lease outlives the provider timeout; delayed responses are fenced by token.
const leaseSeconds = 45;
const backoffSeconds = 300;
const keepInactiveCacheDays = 7;

type StoredObservation = ViaFreiObservation & {
  /** An inconclusive latest check retains this previous report for display only. */
  readonly terminalFailure?: true;
  readonly distantRegisterPinIds?: readonly string[];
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
  return a.geographicSite?.latitude === b.geographicSite?.latitude && a.geographicSite?.longitude === b.geographicSite?.longitude &&
    a.geographicPostcode === b.geographicPostcode && a.accessoryPowerKW === b.accessoryPowerKW &&
    a.sourceRecordId === b.sourceRecordId && a.minimumReportedPowerKW === b.minimumReportedPowerKW &&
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

const geographicProof = `SELECT ${viaFreiGeographicSiteSQL('$1::uuid','$2::uuid[]','$3::text','$4::text',
  'ST_SetSRID(ST_MakePoint($5::double precision,$6::double precision),4326)::geography','$7','$8::jsonb')} AS verified`;

/** Private worker invocation. No cloud task request contains a route, coordinate or provider payload. */
export async function refreshViaFreiSite(pool: Pool, target: Pick<ViaFreiRefresh, "projectionId" | "anchorLocationId" | "includePowerGroups">,
  client: Pick<ViaFreiClient, "read">, now: () => Date = () => new Date(), catalogueFetcher: typeof fetch = fetch): Promise<void> {
  const { projectionId, anchorLocationId, includePowerGroups } = target;
  const row = (await pool.query<ViaFreiSite & {registerLocationIds: string[]}>(viaFreiWorkerSiteSQL,
    [projectionId, anchorLocationId, eroundDirectoryParameter, now()])).rows[0];
  if (!row) return;
  const {registerLocationIds, ...site} = row;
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
  let received: StoredObservation | null;
  try {
    received = await verifiedReading(pool, target, client, now, catalogueFetcher, site, registerLocationIds, token);
  }
  catch (error) {
    // Keep an earlier reading stale after any failed attempt. Only a transport loss
    // asks a waiting client to come back. Inconclusive evidence cannot justify that hint.
    const retryable = viaFreiTransportUnavailable(error);
    await pool.query(`UPDATE nextstop.viafrei_site_cache SET next_attempt_at=$4,lease_token=NULL,
      last_attempt_failed=observation IS NOT NULL OR $5,
      observation=CASE WHEN $5 THEN observation-'terminalFailure'
        WHEN observation IS NOT NULL THEN observation || '{"terminalFailure":true}'::jsonb END
      WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
    [projectionId,anchorLocationId,token,new Date(+now()+backoffSeconds*1000),retryable]);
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
  await pool.query(`UPDATE nextstop.viafrei_site_cache SET observation=$4::jsonb-'terminalFailure',conflict_at=$5,
      next_attempt_at=$6,lease_token=NULL,last_attempt_failed=false
    WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`,
  [projectionId,anchorLocationId,token,observation ? JSON.stringify(observation) : null,conflict,new Date(+now()+cooldown*1000)]);
}

type DemandSite = Pick<ViaFreiRefresh, "projectionId" | "anchorLocationId" | "includePowerGroups">;
const scopedGeographicProof = `WITH ${siteCataloguesSQL("$7")} ${withSiteCatalogues(geographicProof)}`;
const scopedWorkerSite = viaFreiWorkerSiteSQL.replace("WITH ", `WITH ${siteCataloguesSQL("$4")}, `);
/** Search-scoped requests share static eRound evidence only. */
export async function readViaFreiSite(pool: Pool, target: DemandSite, client: Pick<ViaFreiClient, "read">,
  now: () => Date = () => new Date(), catalogueFetcher: typeof fetch = fetch) {
  const row = (await pool.query<ViaFreiSite & {registerLocationIds: string[]}>(withSiteCatalogues(scopedWorkerSite, "$4"),
    [target.projectionId, target.anchorLocationId, eroundDirectoryParameter, now()])).rows[0];
  if (!row) return null;
  const {registerLocationIds, ...site} = row;
  return verifiedReading(pool, target, client, now, catalogueFetcher, site, registerLocationIds);
}

async function verifiedReading(pool: Pool, target: DemandSite, client: Pick<ViaFreiClient, "read">, now: () => Date,
  catalogueFetcher: typeof fetch, site: ViaFreiSite, registerLocationIds: string[], token?: string) {
  const { projectionId, anchorLocationId, includePowerGroups } = target;
  let received: StoredObservation | null;
  const missingNumber = !site.registerHouseNumber?.trim() || site.registerHouseNumber.trim() === '0';
  let verifiedPin: GeographicCoordinate | undefined;
  let distantRegisterPinIds: readonly string[] | undefined;
  const verifyGeographicSite = async (source: GeographicCoordinate, signal: AbortSignal, ids?: readonly string[]): Promise<boolean> => {
    if (signal.aborted || !Number.isFinite(source.latitude) || !Number.isFinite(source.longitude) ||
      source.latitude < 47 || source.latitude > 56 || source.longitude < 5 || source.longitude > 16) return false;
    const check = await pool.query<{ verified: boolean }>(token ? geographicProof : scopedGeographicProof,
      [projectionId,registerLocationIds,site.registerOperator,site.operator,source.longitude,source.latitude,now(),ids ? JSON.stringify(ids) : null]);
    if (signal.aborted || !check.rows[0]?.verified) return false;
    distantRegisterPinIds = ids;
    verifiedPin = {latitude: source.latitude, longitude: source.longitude};
    return true;
  };
  const eroundProof: ERoundProof = async (claim, signal) => {
    if (token && (claim.differentAddress || claim.meteredPair)) {
      // Only a site requiring the shared catalogue can outlive an ordinary site lease.
      const leaseExpiresAt = new Date(+now() + leaseSeconds * 1000 + eroundCatalogueTransferMilliseconds);
      const extended = await pool.query(`UPDATE nextstop.viafrei_site_cache SET next_attempt_at=$4
        WHERE projection_id=$1 AND anchor_id=$2 AND lease_token=$3`, [projectionId, anchorLocationId, token, leaseExpiresAt]);
      if (!extended.rowCount) return null;
    }
    return proveERoundClaim(pool, projectionId, site, claim, signal, now, catalogueFetcher);
  };
  const canCheckPin = site.operator === "jet" || site.operator === "edri";
  const input: ViaFreiSite = { ...site, ...(canCheckPin ? {verifyGeographicSite} : {}), ...(includePowerGroups ? {includePowerGroups} : {}),
    ...(site.operator === "eround" ? {eroundProof} : {}) };
  received = await client.read(input);
  if (received?.geographicSite && (!verifiedPin || received.geographicSite.latitude !== verifiedPin.latitude ||
      received.geographicSite.longitude !== verifiedPin.longitude)) received = null;
  if (received && missingNumber && !received.geographicSite && !(site.operator === 'eround' && received.inventoryHash)) received = null;
  if (received?.geographicSite && distantRegisterPinIds) received = {...received, distantRegisterPinIds};
  return received;
}
