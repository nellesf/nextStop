import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { SingleSiteTask } from "../application/site-status-task.js";
import { germanLiveSiteMatchRadiusMeters as radius, type GermanSiteInventory, type NormalizedAvailabilityObservation } from "../domain/live-provider.js";
import { maximumLocalSiteOutlets, provenPowerFloor, provesLocalSite, uniqueLocalSite, type RegisterOutlet } from "../domain/local-site-proof.js";
import { partialOutlets, siteReadingKeys } from "../domain/partial-inventory.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { germanRetailBrands } from "../providers/mobilithek/german-retail-brands.js";
import { RelayError } from "../providers/mobilithek/relay-diagnostics.js";
import { RemovedRelaySite, type GermanSiteStatusClient } from "../providers/mobilithek/site-status.js";
import { normalizedSiteOperator, sameSiteOperator } from "./german-site-matching.js";

export type GermanSiteReader = Pick<GermanSiteStatusClient,"read"> & Partial<Pick<GermanSiteStatusClient,"discover">>;
interface Anchor { projectionId: string; anchorLocationId: string }
type GermanTask = Exclude<SingleSiteTask,{providerId:"viafrei"|"ich_tanke_strom"}>;
interface Removal { locationId: string; status: 404 | 410 }

function needsRediscovery(error: unknown) {
  return error instanceof RelayError && (error.reason==="catalogue_changed" || error.reason==="invalid_row" ||
    (error.reason==="http" && (error.httpStatus===404 || error.httpStatus===410)));
}

// Read all the operator's register points, including lower-powered installations.
// Never forward a user coordinate, candidate ID, power threshold or route.
export async function registerSiteOutlets(pool: Pool, task: Anchor) {
  return (await pool.query<RegisterOutlet>(`
    SELECT l.operator_name AS operator,l.name,l.location_id AS location,
      ST_Y(l.coordinate::geometry) AS latitude,ST_X(l.coordinate::geometry) AS longitude,
      l.address->>'postalCode' AS postal,l.address->>'city' AS city,l.address->>'street' AS street,
      l.address->>'houseNumber' AS number,p.charging_point_id AS id,p.maximum_power_kw AS power,p.connectors,
      p.canonical_evse_identity AS key,p.native_identity AS native,p.identity_decision AS decision
    FROM nextstop.normalized_charging_locations a
    JOIN nextstop.normalized_charging_locations l ON l.projection_id=a.projection_id AND l.operator_name=a.operator_name
      AND ST_DWithin(a.coordinate,l.coordinate,$3)
    JOIN nextstop.normalized_charging_points p ON p.projection_id=l.projection_id AND p.location_id=l.location_id
    WHERE a.projection_id=$1 AND a.location_id=$2 AND a.active AND l.active AND p.provider_id=$4
    ORDER BY p.charging_point_id LIMIT ${maximumLocalSiteOutlets+1}`,
  [task.projectionId,task.anchorLocationId,2*radius,bundesnetzagenturDescriptor.id])).rows;
}

async function conflicts(pool: Pool, task: GermanTask, rows: RegisterOutlet[], site: GermanSiteInventory, removed?: Removal) {
  // Only an explicitly withdrawn direct target can surrender its own keys.
  // Recheck the retained proposal and the entire register on every reuse.
  if (removed && (task.providerId !== site.providerId || !task.inventoryHash ||
      task.locationId !== removed.locationId || task.locationId === site.locationId ||
      (removed.status !== 404 && removed.status !== 410) || site.repairedPostcode ||
      rows.some(row => row.postal !== site.postalCode) || !provesLocalSite(rows,site))) return true;
  const keys = [...siteReadingKeys(site)];
  const same = (name:string)=>sameSiteOperator(normalizedSiteOperator(name),normalizedSiteOperator("$7::text"));
  const competing = (name:string)=>`(${same(name)} OR
    ${sameSiteOperator(normalizedSiteOperator(name),normalizedSiteOperator("$13::text"))})`;
  const nearby = (pin:string)=>`(ST_DWithin(${pin},a.coordinate,$8) OR
      ST_DWithin(${pin},ST_SetSRID(ST_MakePoint($9,$10),4326)::geography,$8))`;
  const result = await pool.query(`
    SELECT 1 FROM nextstop.normalized_charging_locations a
    WHERE a.projection_id=$1 AND a.location_id=$2
      AND ($14::text IS NULL OR EXISTS (
        SELECT FROM nextstop.german_site_inventories old
        JOIN nextstop.german_geographic_catalogues cat USING(provider_id)
        WHERE old.provider_id=$5 AND old.location_id=$14 AND old.content_hash=$15
          AND old.geographic_unique AND old.operator_name=$13 AND old.postal_code=$11
          AND old.longitude=$9 AND old.latitude=$10 AND old.city=$16 AND old.address=$17
          AND old.points=$18::jsonb AND old.observed_at>=old.fetched_at-interval '48 hours'
          AND old.fetched_at<=cat.fetched_at AND cat.fetched_at<$19 AND old.observed_at<$20
          AND NOT EXISTS (SELECT FROM nextstop.german_site_inventories rival
            WHERE rival.provider_id=$5 AND rival.location_id=$6)
          AND NOT EXISTS (SELECT FROM nextstop.german_site_claims rival
            WHERE rival.provider_id=$5 AND rival.location_id IN ($6,$14))))
      AND NOT nextstop.register_quarantine_key_conflict($1,$3::text[])
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points p WHERE p.projection_id=$1
        AND p.canonical_evse_identity=ANY($3) AND NOT p.charging_point_id=ANY($4::uuid[]))
      AND NOT EXISTS (SELECT FROM nextstop.projection_conflicts c WHERE c.projection_id=$1
        AND c.canonical_evse_identity=ANY($3))
      -- A replacement, partial or cross-postcode binding cannot override a new competing
      -- location in the retained catalogue, even if its keys are different.
      AND ((a.address->>'postalCode'=$11 AND NOT $12::boolean AND $14 IS NULL) OR (
        NOT EXISTS (SELECT FROM nextstop.german_site_inventories other
          WHERE (other.provider_id,other.location_id)<>($5,$6)
            AND (other.provider_id,other.location_id) IS DISTINCT FROM ($5,$14)
            AND ${nearby("ST_SetSRID(ST_MakePoint(other.longitude,other.latitude),4326)::geography")}
            AND ${competing("other.operator_name")})
        AND NOT EXISTS (SELECT FROM nextstop.german_site_claims claim
          WHERE (claim.provider_id,claim.location_id)<>($5,$6)
            AND (claim.coordinate IS NULL OR ${nearby("claim.coordinate")})
            AND (cardinality(claim.operator_names)=0 OR EXISTS (
              SELECT FROM unnest(claim.operator_names) raw(name) WHERE ${competing("raw.name")})))))
      AND NOT EXISTS (SELECT FROM unnest($3::text[]) k CROSS JOIN LATERAL (
        SELECT provider_id,location_id FROM nextstop.german_site_inventories
          WHERE (provider_id,location_id) IS DISTINCT FROM ($5,$14)
            AND (points @> jsonb_build_array(jsonb_build_object('evseKey',k))
            OR points @> jsonb_build_array(jsonb_build_object('circleKCabinet',
              jsonb_build_object('alternate',jsonb_build_object('evseKey',k)))))
        UNION ALL
        SELECT inventory->>'providerId',inventory->>'locationId' FROM nextstop.verified_site_bindings
          WHERE anchor_id<>$2 AND (inventory->'points' @> jsonb_build_array(jsonb_build_object('evseKey',k))
            OR inventory->'points' @> jsonb_build_array(jsonb_build_object('circleKCabinet',
              jsonb_build_object('alternate',jsonb_build_object('evseKey',k)))))
        UNION ALL
        SELECT provider_id,location_id FROM nextstop.german_site_claims
          WHERE issuer_evidence @> jsonb_build_object('exactEVSEKeys',jsonb_build_array(k))
            OR issuer_evidence @> jsonb_build_object('evseKeys',jsonb_build_array(k))
        OFFSET 0
      ) other WHERE (other.provider_id,other.location_id)<>($5,$6))
      AND NOT EXISTS (SELECT FROM nextstop.register_quarantine_locations($1) q
        WHERE (q.operator_name IS NULL OR ${normalizedSiteOperator("q.operator_name")} IN ('','unknown','unbekannt')
          OR ${competing("q.operator_name")})
        AND (q.latitude IS NULL OR q.longitude IS NULL OR
          ${nearby("ST_SetSRID(ST_MakePoint(q.longitude,q.latitude),4326)::geography")}))
      AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_locations other
        WHERE other.projection_id=$1 AND other.active AND other.operator_name<>a.operator_name
        AND ${nearby("other.coordinate")} AND ${competing("other.operator_name")})`,
  [task.projectionId,task.anchorLocationId,keys,rows.map(r=>r.id),site.providerId,site.locationId,
    rows[0]!.operator,radius,site.longitude,site.latitude,site.postalCode,site.points.length<rows.length,site.operatorName,
    removed?.locationId,task.providerId==="german_nearby" ? null : task.inventoryHash,site.city,site.address,
    removed ? JSON.stringify(site.points) : null,site.fetchedAt,site.observedAt]);
  return result.rowCount!==1;
}

function allowed(rows: RegisterOutlet[], site: GermanSiteInventory) {
  const brand = germanRetailBrands.find(b=>b.legalOperator===site.operatorName && b.registerDisplayName);
  return !brand || rows.every(row=>row.name.toLowerCase()===brand.registerDisplayName?.toLowerCase());
}

function response(site: GermanSiteInventory, rows: RegisterOutlet[], readings: readonly NormalizedAvailabilityObservation[], at: Date) {
  const byKey = new Map(readings.map(observation=>[observation.providerEVSEKey,observation]));
  if (byKey.size!==readings.length) return {};
  const floor = provenPowerFloor(rows,site);
  if (floor===undefined) return {};
  const proof = {providerId:site.providerId,locationId:site.locationId,contentHash:site.contentHash,
    fetchedAt:at.toISOString(),register:rows.map(r=>({id:r.id,power:r.power}))};
  if (floor===0 && site.points.length<rows.length) {
    const keys = siteReadingKeys(site);
    if (readings.some(o => o.sourceReference.providerId!==site.providerId || !keys.has(o.providerEVSEKey))) return {};
    return {localSite:{...proof,outlets:partialOutlets(rows,site,byKey),partialReadings:readings}};
  }
  const result = {...proof,outlets:site.points.map(point=>{
    const reading = byKey.get(point.evseKey);
    return {power:point.powerKW,...(reading?.sourceReference.providerId===site.providerId ? reading : {state:"unknown"})};
  })};
  return floor===0 ? {localSite:result} : {powerGroup:{...result,excludedMaximumPowerKW:floor}};
}

export async function readGermanSite(pool: Pool, task: GermanTask, client: GermanSiteReader,
  signal: AbortSignal, now: ()=>Date, report: (error: unknown)=>void) {
  const {anchorLocationId,projectionId} = task;
  if (!anchorLocationId || !projectionId) {
    if (task.providerId==="german_nearby") return {};
    return {points:await client.read(task.providerId,task.locationId,signal,task.inventoryHash)};
  }
  const scope = {anchorLocationId,projectionId};
  const planned = task.providerId==="german_nearby" ? null : task.inventoryHash;
  // A corrected location takes precedence only over the exact structural
  // proposal it replaced. Do not retry an obsolete relay ID on each search.
  const cached = await pool.query<{inventory:GermanSiteInventory & { removed?: Removal }; register_hash:string}>(`
    SELECT inventory, register_hash FROM nextstop.verified_site_bindings WHERE anchor_id=$1
      AND inventory->>'supersedes' IS NOT DISTINCT FROM $2::text AND verified_at<=$3`,
  [anchorLocationId,planned,now()]);
  const prior = cached.rows[0];
  const rows = prior || task.providerId==="german_nearby" ? await registerSiteOutlets(pool,scope) : undefined;
  const digest = (data:RegisterOutlet[])=>createHash("sha256").update(JSON.stringify(data)).digest("hex");
  let changed = false;
  let removed: Removal | undefined;
  if (prior && rows && prior.register_hash===digest(rows)) {
    const site = prior.inventory;
    if (provenPowerFloor(rows,site)===undefined || !allowed(rows,site) || await conflicts(pool,task,rows,site,site.removed)) return {};
    try {
      const current = await client.read(site.providerId,site.locationId,signal,site.contentHash);
      return response(site,rows,current,now());
    } catch (error) {
      if (!needsRediscovery(error)) throw error;
      report(error);
      changed = true;
      await pool.query(`DELETE FROM nextstop.verified_site_bindings
        WHERE anchor_id=$1 AND register_hash=$2 AND inventory->>'contentHash'=$3`,[anchorLocationId,prior.register_hash,site.contentHash]);
    }
  }
  if (!changed && task.providerId!=="german_nearby") {
    try {
      return {points:await client.read(task.providerId,task.locationId,signal,task.inventoryHash)};
    } catch (error) {
      if (!needsRediscovery(error)) throw error;
      report(error);
      if (task.inventoryHash && error instanceof RemovedRelaySite) removed = {locationId:error.locationId,status:error.status};
    }
  }
  signal.throwIfAborted();
  if (!client.discover) return {};
  const currentRows = rows ?? await registerSiteOutlets(pool,scope);
  const anchor = currentRows.find(row=>row.location===anchorLocationId);
  if (!anchor || currentRows.length>maximumLocalSiteOutlets) return {};
  const nearby = await client.discover({latitude:anchor.latitude,longitude:anchor.longitude},signal);
  const site = uniqueLocalSite(anchor,currentRows,nearby.siteInventories,nearby.geographicClaims);
  if (!site || !allowed(currentRows,site) || await conflicts(pool,task,currentRows,site,removed)) return {};
  const readings = await nearby.observations(site.providerId,site.locationId,site.contentHash);
  signal.throwIfAborted();
  // Only public structural evidence survives this search. Never promote a
  // neighbourhood to the national claims or to the static capacity projection.
  await pool.query(`INSERT INTO nextstop.verified_site_bindings(anchor_id,register_hash,inventory,verified_at)
    VALUES ($1,$2,$3,$4) ON CONFLICT(anchor_id) DO UPDATE SET
      register_hash=excluded.register_hash,inventory=excluded.inventory,verified_at=excluded.verified_at
    WHERE nextstop.verified_site_bindings.verified_at<=excluded.verified_at`,
  [anchorLocationId,digest(currentRows),JSON.stringify({...site,supersedes:planned,removed}),nearby.fetchedAt]);
  return response(site,currentRows,readings,now());
}
