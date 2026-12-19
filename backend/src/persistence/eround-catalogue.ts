import { meteredPairInventoriesAgree } from "./eround-metered-pair-availability.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { eroundInventoryHash, nearERoundCompetitor, type ERoundClaim } from "../providers/viafrei/eround-directory.js";
import { autostromOperator, eroundCatalogueSeedHash } from "../providers/viafrei/eround-seeds.js";
import { registerCCS } from "../providers/viafrei/reviewed-site-addresses.js";
import { eroundCatalogueTransferMilliseconds, eroundFile, eroundRegisterCheckMilliseconds, readERoundPublication } from "../providers/viafrei/eround-publication.js";
import type { ViaFreiSite } from "../providers/viafrei/observation.js";
import type { GeographicCoordinate } from "../domain/geodesy.js";
import { normalizedSiteOperator as operator, sameSiteOperator } from "./german-site-matching.js";

const radius = germanLiveSiteMatchRadiusMeters;
const inRange = (other: string) => `EXISTS (SELECT FROM pins WHERE ST_DWithin(${other},pins.coordinate,${radius}))`;
const nameMatches = (other: string) => `(${sameSiteOperator(operator("$3::text"),operator(other))}
  OR ($9::text IS NOT NULL AND ${sameSiteOperator(operator("$9::text"),operator(other))}))`;
// A different publisher can corroborate exactly the same EVSEs. A nearby unnamed
// or incomplete claim, an inactive duplicate, or a disputed installation number blocks the aggregate.
const registerCheck = `WITH pins AS MATERIALIZED (SELECT DISTINCT ST_SetSRID(ST_MakePoint(p.longitude,p.latitude),4326)::geography AS coordinate
    FROM jsonb_to_recordset($5::jsonb) p(longitude double precision,latitude double precision)),
  -- Bound the expensive name checks to GiST lookups around the actual pins.
  -- Conflicting installation numbers and claims without a pin remain nationwide checks.
  nearby_register AS MATERIALIZED (
    SELECT l.operator_name FROM pins JOIN nextstop.normalized_charging_locations l
      ON ST_DWithin(l.coordinate,pins.coordinate,${radius})
    WHERE l.projection_id=$1 AND l.source_reference->>'providerId'='${bundesnetzagenturDescriptor.id}'
      AND NOT (l.source_reference->>'sourceRecordId'=ANY($2::text[]))),
  nearby_inventory AS MATERIALIZED (
    SELECT s.provider_id,s.location_id,s.operator_name FROM pins JOIN nextstop.german_site_inventories s
      ON ST_DWithin(ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,pins.coordinate,${radius})),
  possible_claims AS MATERIALIZED (
    SELECT s.provider_id,s.location_id,s.operator_names FROM pins JOIN nextstop.german_site_claims s
      ON ST_DWithin(s.coordinate,pins.coordinate,${radius})
    UNION ALL SELECT provider_id,location_id,operator_names FROM nextstop.german_site_claims WHERE coordinate IS NULL),
  corroboration AS MATERIALIZED (SELECT s.provider_id,s.location_id FROM nextstop.german_site_inventories s
    WHERE s.geographic_unique AND ${nameMatches("s.operator_name")} AND s.postal_code=$8 AND EXISTS (SELECT FROM pins WHERE
      ST_DWithin(ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,pins.coordinate,50))
      AND (SELECT jsonb_agg(jsonb_build_array(v->>'evseKey',v->'powerKW') ORDER BY (v->>'evseKey') COLLATE "C")
        FROM jsonb_array_elements(s.points) v)=$7::jsonb AND NOT EXISTS (SELECT FROM jsonb_array_elements(s.points) v
        WHERE v->>'connector' IS DISTINCT FROM '${registerCCS}'))
  SELECT NOT EXISTS (SELECT FROM nearby_register l WHERE ${nameMatches("l.operator_name")})
  AND (cardinality($6::text[])=0 OR NOT EXISTS (SELECT FROM nextstop.normalized_charging_locations l WHERE l.projection_id=$1
    AND l.source_reference->>'providerId'='${bundesnetzagenturDescriptor.id}' AND l.source_reference->>'sourceRecordId'=ANY($6::text[])))
  AND NOT EXISTS (SELECT FROM nextstop.provider_quarantine q WHERE q.projection_id=$1 AND q.provider_id='${bundesnetzagenturDescriptor.id}'
    AND (q.source_record_id=ANY($6::text[]) OR q.raw_payload->>'Ladeeinrichtungs-ID'=ANY($6::text[])))
  AND NOT nextstop.register_quarantine_key_conflict($1,$4)
  AND NOT EXISTS (SELECT FROM nextstop.register_quarantine_locations($1) q WHERE
    (coalesce(${operator("q.operator_name")},'') IN ('','unknown','unbekannt') OR ${nameMatches("q.operator_name")}) AND
    (q.latitude IS NULL OR q.longitude IS NULL OR ${inRange("ST_SetSRID(ST_MakePoint(q.longitude,q.latitude),4326)::geography")}))
  AND NOT EXISTS (SELECT FROM nearby_inventory s WHERE ${nameMatches("s.operator_name")} AND NOT EXISTS
    (SELECT FROM corroboration c WHERE (c.provider_id,c.location_id)=(s.provider_id,s.location_id)))
  AND NOT EXISTS (SELECT FROM possible_claims s WHERE
    (cardinality(s.operator_names)=0 OR EXISTS (SELECT FROM unnest(s.operator_names) n WHERE ${nameMatches("n")}))
    AND NOT EXISTS (SELECT FROM corroboration c WHERE (c.provider_id,c.location_id)=(s.provider_id,s.location_id))) AS eligible`;

interface Receipt { body_hash:string; neighbours:GeographicCoordinate[] | null; checked_at:Date; unique_installation:boolean }
const hours = 3_600_000;

async function checkedReceipt(pool: Pool, siteId: string, fetcher: typeof fetch, signal: AbortSignal, now: () => Date,
  requirePartnerIndex: boolean): Promise<Receipt | undefined> {
  const start = now();
  const read = async () => (await pool.query<Receipt>(`SELECT body_hash,neighbours->$1 AS neighbours,checked_at,
      (body_hash=seed_hash OR neighbours->('metered-pair:'||$1)='[]'::jsonb) AS unique_installation
    FROM nextstop.eround_catalogue WHERE singleton AND (seed_hash=$2 OR seed_hash=$4) AND known_version=verified_version
      AND checked_at <= $3 AND published_at BETWEEN $3::timestamptz-interval '48 hours' AND $3`,
    [siteId,eroundCatalogueSeedHash,now(),requirePartnerIndex ? null : eroundInventoryHash])).rows[0];
  const previous = await read();
  if (previous && +previous.checked_at > +start-24*hours) return previous;
  const token = randomUUID();
  const leaseExpiresAt = new Date(+start + eroundCatalogueTransferMilliseconds + 15_000);
  const prior = (await pool.query<{seed_hash:string|null;verified_version:Date|null;known_version:Date|null}>(`INSERT INTO nextstop.eround_catalogue AS c
    (singleton,next_attempt_at,lease_token,attempt_seed_hash) VALUES (true,$1,$2,$4) ON CONFLICT(singleton) DO UPDATE SET lease_token=$2,next_attempt_at=$1,attempt_seed_hash=$4
    WHERE c.next_attempt_at <= $3 OR (c.attempt_seed_hash IS DISTINCT FROM $4 AND c.lease_token IS NULL)
    RETURNING seed_hash,verified_version,known_version`,[leaseExpiresAt,token,start,eroundCatalogueSeedHash])).rows[0];
  if (!prior) {
    // Two site workers can start on a cold catalogue. Let the second consume
    // the first publication instead of recording a failed site for five minutes.
    // Never start a second transfer or wait for a cooldown or abandoned lease.
    if (requirePartnerIndex) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(eroundCatalogueTransferMilliseconds)]);
      for (let attempt = 0; attempt < 12; attempt++) {
        const active = await pool.query(`SELECT 1 FROM nextstop.eround_catalogue WHERE singleton
          AND lease_token IS NOT NULL AND next_attempt_at > $1 AND attempt_seed_hash=$2`, [now(), eroundCatalogueSeedHash]);
        if (!active.rowCount) break;
        await delay(Math.min(250 * 2 ** attempt, 2_000), undefined, {signal:deadline});
      }
    }
    return read();
  }
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(eroundCatalogueTransferMilliseconds)]);
    const {version} = await eroundFile("HEAD",fetcher,deadline);
    deadline.throwIfAborted();
    const timestamp = Date.parse(version);
    if (!Number.isFinite(timestamp) || timestamp > +now() || (prior.known_version && timestamp < +prior.known_version)) throw new Error("Invalid eRound publication version.");
    // Retire replaced evidence before attempting a new transfer. Other workers may only use the current version.
    const found = await pool.query(`UPDATE nextstop.eround_catalogue SET known_version=$1 WHERE singleton AND lease_token=$2`,[version,token]);
    if (!found.rowCount) return read();
    if (timestamp < +now()-48*hours) {
      await pool.query(`UPDATE nextstop.eround_catalogue SET next_attempt_at=$1,lease_token=NULL WHERE singleton AND lease_token=$2`,
        [new Date(+now()+24*hours),token]);
      return undefined;
    }
    if (prior.seed_hash === eroundCatalogueSeedHash && prior.verified_version && +prior.verified_version === timestamp) {
      await pool.query(`UPDATE nextstop.eround_catalogue SET checked_at=$1,next_attempt_at=$2,lease_token=NULL WHERE singleton AND lease_token=$3`,
        [now(),new Date(+now()+24*hours),token]);
    } else {
      const file = await eroundFile("GET",fetcher,deadline);
      if (file.version !== version || !file.response.body) { await file.response.body?.cancel(); throw new Error("eRound publication changed during transfer."); }
      const published = await readERoundPublication(file.response.body as AsyncIterable<Uint8Array>,now(),deadline);
      if (Date.parse(published.publishedAt) < +now()-48*hours || Math.abs(Date.parse(published.publishedAt)-timestamp) > hours) throw new Error("eRound publication time disagrees with its version.");
      await pool.query(`UPDATE nextstop.eround_catalogue SET verified_version=known_version,checked_at=$1,next_attempt_at=$2,lease_token=NULL,
        seed_hash=$4,published_at=$5,body_hash=$6,neighbours=$7::jsonb WHERE singleton AND lease_token=$3 AND known_version=$8`,
        [now(),new Date(+now()+24*hours),token,eroundCatalogueSeedHash,published.publishedAt,published.hash,JSON.stringify(published.neighbours),version]);
    }
  } catch (error) {
    await pool.query(`UPDATE nextstop.eround_catalogue SET lease_token=NULL,next_attempt_at=$1 WHERE singleton AND lease_token=$2`,
      [new Date(+now()+300_000),token]);
    throw error;
  }
  return read();
}

export async function proveERoundClaim(pool: Pool, projection: string, site: ViaFreiSite, claim: ERoundClaim,
  signal: AbortSignal, now: () => Date, fetcher: typeof fetch = fetch): Promise<{catalogueHash?:string} | null> {
  const points = site.registerPoints!;
  const pins = [...claim.source.stations,...points].map(({latitude,longitude}) => ({latitude,longitude}));
  const ratings = claim.source.stations.flatMap(station => station.points.map(p => [p.evse,p.kw] as const))
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  const keys = ratings.map(([id]) => id);
  const registerDeadline = AbortSignal.any([signal, AbortSignal.timeout(eroundRegisterCheckMilliseconds)]);
  const partner = site.registerOperator === autostromOperator;
  const checked = await pool.query<{eligible:boolean}>(registerCheck,[projection,[...new Set(points.map(p => p.installationId))],
    site.registerOperator,keys,JSON.stringify(pins),claim.sourceOnlyInstallationIds,JSON.stringify(ratings),claim.source.postalCode,
    partner ? claim.source.operator : null]);
  registerDeadline.throwIfAborted();
  if (checked.rows[0]?.eligible !== true) return null;
  if (claim.selectedHardware) {
    // A register installation can confirm anonymous EVSEs. A native ID
    // published for one of them must not already belong to another station,
    // including unresolved claims outside the 200 m neighbourhood.
    const conflict = await pool.query(`SELECT 1 FROM nextstop.normalized_charging_points p
      WHERE p.projection_id=$1 AND p.provider_id=$2
        AND upper(replace(p.native_identity,'*',''))=ANY($3::text[])
        AND NOT (p.source_reference->>'sourceRecordId'=ANY($4::text[])) LIMIT 1`,
      [projection,bundesnetzagenturDescriptor.id,keys,[...new Set(points.map(p=>p.installationId))]]);
    registerDeadline.throwIfAborted();
    return conflict.rowCount ? null : {};
  }
  if (claim.meteredPair) {
    // The static projection binds both slots to one installation. Check other register
    // locations even where a conflicting native identifier was retained as unresolved.
    const rival = await pool.query(`SELECT 1 WHERE EXISTS (SELECT FROM nextstop.normalized_charging_points p
      WHERE p.projection_id=$1 AND p.provider_id=$2 AND p.source_reference->>'sourceRecordId'<>$3
        AND upper(replace(p.native_identity,'*',''))=ANY($4::text[])) OR NOT
      ${meteredPairInventoriesAgree("ST_SetSRID(ST_MakePoint($5,$6),4326)::geography","$7::text","$8::text","$9::jsonb","$10::int")}`,
    [projection,bundesnetzagenturDescriptor.id,points[0]!.installationId,keys,site.longitude,site.latitude,
      site.registerOperator,site.postalCode,JSON.stringify(keys),points[0]!.powerKW]);
    registerDeadline.throwIfAborted();
    if (rival.rowCount) return null;
  } else if (!claim.differentAddress) return {};
  const receipt = await checkedReceipt(pool,claim.source.id,fetcher,signal,now,partner);
  if (claim.meteredPair && (!receipt?.unique_installation || +receipt.checked_at <= +now()-24*hours)) return null;
  return receipt?.neighbours && !nearERoundCompetitor(claim.source,points,receipt.neighbours) ? {catalogueHash:receipt.body_hash} : null;
}
