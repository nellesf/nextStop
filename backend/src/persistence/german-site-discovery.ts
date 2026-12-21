import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { SingleSiteTask } from "../application/site-status-task.js";
import { germanLiveSiteMatchRadiusMeters as radius, type GermanSiteInventory, type NormalizedAvailabilityObservation } from "../domain/live-provider.js";
import { isolatedLocalSite, maximumLocalSiteOutlets, provenPowerFloor, provesLocalSite, uniqueLocalSite, type RegisterOutlet } from "../domain/local-site-proof.js";
import { correctedLocalRegister, selectedCCSPower, type PowerRegisterOutlet, type PowerSelection } from "../domain/local-site-power.js";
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
  return (await pool.query<PowerRegisterOutlet>(`
    SELECT l.operator_name AS operator,l.name,l.location_id AS location,
      ST_Y(l.coordinate::geometry) AS latitude,ST_X(l.coordinate::geometry) AS longitude,
      l.address->>'postalCode' AS postal,l.address->>'city' AS city,l.address->>'street' AS street,
      l.address->>'houseNumber' AS number,p.charging_point_id AS id,p.maximum_power_kw AS power,p.connectors,
      p.canonical_evse_identity AS key,p.native_identity AS native,p.identity_decision AS decision,
      p.provider_evse_key AS "providerKey",p.source_reference AS "sourceReference",l.source_reference AS "locationReference",
      EXISTS (SELECT FROM nextstop.charging_park_location_memberships membership
        JOIN nextstop.charging_park_projection park USING(projection_id,park_id)
        WHERE membership.projection_id=l.projection_id AND membership.location_id=l.location_id
          AND park.motorway_side IS NOT NULL) AS directional
    FROM nextstop.normalized_charging_locations a
    JOIN nextstop.normalized_charging_locations l ON l.projection_id=a.projection_id AND l.operator_name=a.operator_name
      AND ST_DWithin(a.coordinate,l.coordinate,$3)
    JOIN nextstop.normalized_charging_points p ON p.projection_id=l.projection_id AND p.location_id=l.location_id
    WHERE a.projection_id=$1 AND a.location_id=$2 AND a.active AND l.active AND p.provider_id=$4
    ORDER BY p.charging_point_id LIMIT ${maximumLocalSiteOutlets+1}`,
  [task.projectionId,task.anchorLocationId,2*radius,bundesnetzagenturDescriptor.id])).rows;
}

async function conflicts(pool: Pool, task: GermanTask, rows: RegisterOutlet[], site: GermanSiteInventory,
  corrected: boolean, removed?: Removal) {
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
  // A corrected inventory can span several adjacent register installations.
  // Recheck claims around each of their pins, not just the chosen anchor.
  const pins = corrected ? `(SELECT ST_Collect(l.coordinate::geometry)::geography
      FROM nextstop.normalized_charging_points p JOIN nextstop.normalized_charging_locations l
        USING(projection_id,location_id) WHERE p.projection_id=$1 AND p.charging_point_id=ANY($4::uuid[]))`
    : "a.coordinate";
  const nearby = (pin:string)=>`(ST_DWithin(${pin},${pins},$8) OR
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
      -- A corrected, replacement, partial or cross-postcode binding cannot override a new competing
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
    rows[0]!.operator,radius,site.longitude,site.latitude,site.postalCode,corrected || site.points.length<rows.length,site.operatorName,
    removed?.locationId,task.providerId==="german_nearby" ? null : task.inventoryHash,site.city,site.address,
    removed ? JSON.stringify(site.points) : null,site.fetchedAt,site.observedAt]);
  return result.rowCount!==1;
}

function allowed(rows: RegisterOutlet[], site: GermanSiteInventory) {
  const brand = germanRetailBrands.find(b=>b.legalOperator===site.operatorName && b.registerDisplayName);
  return !brand || rows.every(row=>row.name.toLowerCase()===brand.registerDisplayName?.toLowerCase());
}

function response(site: GermanSiteInventory, rows: RegisterOutlet[], readings: readonly NormalizedAvailabilityObservation[],
  at: Date, corrected?: readonly RegisterOutlet[], selection?: PowerSelection) {
  const byKey = new Map(readings.map(observation=>[observation.providerEVSEKey,observation]));
  if (byKey.size!==readings.length) return {};
  if (selection || corrected) {
    const keys = siteReadingKeys(site);
    if (readings.some(o=>o.sourceReference.providerId!==site.providerId || !keys.has(o.providerEVSEKey))) return {};
  }
  if (selection) {
    for (const point of selection.points) {
      const observation = byKey.get(point.evseKey);
      if (site.operatorName==="Allego" && (!observation || observation.nativeIdentity!==point.evseKey ||
          observation.sourceReference.sourceRecordId!==point.evseKey || observation.sourceReference.removed ||
          observation.sourceReference.conflictingObservations?.length)) return {};
    }
    // Unknown or busy auxiliary outlets may share a CCS parking position.
    const uncertain = site.points.some(p=>p.connector==="DC CHAdeMO" &&
      !["available","out_of_service"].includes(byKey.get(p.evseKey)?.state ?? "unknown"));
    if (uncertain) for (const [key,observation] of byKey) if (observation.state==="available") byKey.delete(key);
    site = {...site,points:selection.points};
    rows = [...selection.rows];
    corrected = selection.corrected;
  }
  const floor = corrected ? 0 : provenPowerFloor(rows,site);
  if (floor===undefined) return {};
  const proof = {providerId:site.providerId,locationId:site.locationId,contentHash:site.contentHash,
    fetchedAt:at.toISOString(),...(corrected && {powerCorrected:true as const}),
    register:rows.map((r,i)=>({id:r.id,power:corrected?.[i]?.power ?? r.power,...(corrected && {originalPower:r.power})}))};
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
  const cached = await pool.query<{inventory:GermanSiteInventory & { removed?: Removal; powerCorrected?: true }; register_hash:string}>(`
    SELECT inventory, register_hash FROM nextstop.verified_site_bindings WHERE anchor_id=$1
      AND inventory->>'supersedes' IS NOT DISTINCT FROM $2::text AND verified_at<=$3`,
  [anchorLocationId,planned,now()]);
  const prior = cached.rows[0];
  const rows = prior || task.providerId==="german_nearby" ? await registerSiteOutlets(pool,scope) : undefined;
  // Preserve ordinary bindings made before the additional power evidence
  // was available. Corrected sites also pin register provenance and side.
  const digest = (data:PowerRegisterOutlet[],power=false)=>createHash("sha256").update(JSON.stringify(
    power ? data : data.map(({id,operator,name,location,latitude,longitude,postal,city,street,number,power,connectors,key,native,decision})=>
      ({operator,name,location,latitude,longitude,postal,city,street,number,id,power,connectors,key,native,decision}))
  )).digest("hex");
  let changed = false;
  let removed: Removal | undefined;
  if (prior && rows && prior.register_hash===digest(rows,prior.inventory.powerCorrected)) {
    const site = prior.inventory;
    const at = now();
    const corrected = site.powerCorrected && correctedLocalRegister(rows,site,bundesnetzagenturDescriptor.id,at);
    const selection = site.powerCorrected && !corrected
      ? selectedCCSPower(rows,anchorLocationId,site,bundesnetzagenturDescriptor.id,at) : undefined;
    if ((site.powerCorrected ? !corrected && !selection : provenPowerFloor(rows,site)===undefined) ||
        !allowed(rows,site) || await conflicts(pool,task,selection ? [...selection.rows] : rows,site,
          !!site.powerCorrected,site.removed)) return {};
    try {
      const current = await client.read(site.providerId,site.locationId,signal,site.contentHash);
      return response(site,rows,current,now(),corrected,selection);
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
  const corrections = new Map<GermanSiteInventory,readonly RegisterOutlet[]>();
  const at = now();
  for (const candidate of nearby.siteInventories) {
    const effective = correctedLocalRegister(currentRows,candidate,bundesnetzagenturDescriptor.id,at);
    if (effective) corrections.set(candidate,effective);
  }
  let site = uniqueLocalSite(anchor,currentRows,nearby.siteInventories,nearby.geographicClaims,corrections);
  let selection: PowerSelection | undefined;
  if (!site && !corrections.size && !removed) {
    for (const candidate of nearby.siteInventories) {
      const proof = selectedCCSPower(currentRows,anchorLocationId,candidate,bundesnetzagenturDescriptor.id,at);
      if (!proof || !isolatedLocalSite(anchor,proof.rows,candidate,nearby.siteInventories,nearby.geographicClaims,true)) continue;
      if (selection) return {};
      site = candidate;
      selection = proof;
    }
  }
  if (!site || !allowed(currentRows,site) || await conflicts(pool,task,selection ? [...selection.rows] : currentRows,
      site,corrections.has(site) || !!selection,removed)) return {};
  const corrected = corrections.get(site);
  const readings = await nearby.observations(site.providerId,site.locationId,site.contentHash);
  signal.throwIfAborted();
  const result = response(site,currentRows,readings,now(),corrected,selection);
  if (selection && !("localSite" in result)) return {};
  // Only public structural evidence survives this search. Never promote a
  // neighbourhood to the national claims or to the static capacity projection.
  await pool.query(`INSERT INTO nextstop.verified_site_bindings(anchor_id,register_hash,inventory,verified_at)
    VALUES ($1,$2,$3,$4) ON CONFLICT(anchor_id) DO UPDATE SET
      register_hash=excluded.register_hash,inventory=excluded.inventory,verified_at=excluded.verified_at
    WHERE nextstop.verified_site_bindings.verified_at<=excluded.verified_at`,
  [anchorLocationId,digest(currentRows,!!corrected || !!selection),
    JSON.stringify({...site,supersedes:planned,removed,...((corrected || selection) && {powerCorrected:true})}),nearby.fetchedAt]);
  return result;
}
