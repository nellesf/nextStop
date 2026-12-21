import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";
import { availabilityLimits, InvalidAvailabilityContextError, type AvailabilityContext } from "../application/candidate-availability.js";
import { powerProofKey, siteStatusLimits, type SiteStatusDispatch } from "../application/site-status-task.js";
import { maximumLocalSiteOutlets } from "../domain/local-site-proof.js";
import { registerCCS } from "../domain/ccs-accessory.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { normalizedSiteOperator, sameSiteOperator } from "./german-site-matching.js";
import { germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { replyKey } from "./site-status-demand.js";
import { viaFreiOperatorSQL } from "./viafrei-targets.js";

export interface PowerReview {
  anchor: string;
  members: string[];
}

// Reuse the route, food, preferred operator and motorway predicates. The coarse
// pass uses the lowest indexed rating, so an incomplete group can pass the
// size check. A mixed CCS bank or a retained conflicting rating is a reason
// to ask the site, never evidence for changing a single point by itself.
export function powerReviewQuery(scope: string) {
  return `${scope}, eround_directory AS (SELECT $15::jsonb AS evidence),
  banks AS MATERIALIZED (
    SELECT min(l.location_id::text)::uuid AS anchor, l.operator_name,
      array_agg(p.charging_point_id ORDER BY p.charging_point_id) AS members,
      array_agg(p.maximum_power_kw ORDER BY p.maximum_power_kw) AS powers,
      array_agg(p.canonical_evse_identity) AS keys,
      (array_agg(l.coordinate ORDER BY l.location_id))[1] AS pin,
      min(l.address->>'postalCode') AS postal,
      min(c.straight_line_lower_bound_meters) AS distance,
      min(p.maximum_power_kw)<$14 AND max(p.maximum_power_kw)>=$14 AS crosses
    FROM selected_candidate_locations m JOIN selected_candidates c USING(projection_id,candidate_id)
    JOIN nextstop.normalized_charging_locations l USING(projection_id,location_id)
    JOIN nextstop.normalized_charging_points p USING(projection_id,location_id)
    WHERE c.motorway_side IS NULL AND l.active AND (${viaFreiOperatorSQL("l.operator_name")}) IS NULL
    GROUP BY m.candidate_id,l.operator_name
    HAVING count(*)<=${maximumLocalSiteOutlets}
      AND bool_and(p.provider_id='${bundesnetzagenturDescriptor.id}' AND p.identity_decision IN ('exact','unresolved')
        AND NOT p.source_reference ?| ARRAY['confirmedOperatorInventory','confirmedAlternateCableKey','eroundMeteredPair','plenitudeCableKeys']
        AND NOT l.source_reference ? 'motorwayServiceArea'
        AND p.connectors @> '[{"sourceValue":"${registerCCS}"}]'::jsonb)
  )
  SELECT anchor,members FROM banks b
  LEFT JOIN LATERAL (
    SELECT bool_or(v.ratings <> b.powers AND (b.crosses OR
      (s.provider_id='ionity_ecomovement' AND b.operator_name IN ('Allego GmbH','BP Europa SE')
        AND v.ratings[cardinality(v.ratings)] >= $14) OR
      (v.ratings[1]<$14)<>(b.powers[1]<$14) OR
      (v.ratings[cardinality(v.ratings)]<$14)<>(b.powers[cardinality(b.powers)]<$14))) AS mismatch
    FROM nextstop.german_site_inventories s
    -- A retained publication only schedules the local proof. For Allego
    -- compare the identified subset. Aral may list slower CHAdeMO cables.
    CROSS JOIN LATERAL (SELECT ARRAY(SELECT (o->>'powerKW')::int FROM jsonb_array_elements(s.points) o
      WHERE CASE
        WHEN b.operator_name='Allego GmbH' AND s.provider_id='ionity_ecomovement' AND s.operator_name='Allego'
          AND array_position(b.keys,NULL) IS NULL
          THEN o->>'evseKey'=ANY(b.keys)
        WHEN b.operator_name='BP Europa SE' AND s.provider_id='ionity_ecomovement' AND s.operator_name=b.operator_name
          AND jsonb_array_length(s.points)>cardinality(b.members)
          THEN o->>'connector'='${registerCCS}'
        ELSE true END ORDER BY 1) AS ratings OFFSET 0) v
    WHERE s.postal_code=b.postal AND cardinality(v.ratings)=cardinality(b.members)
      AND ST_DWithin(ST_SetSRID(ST_MakePoint(s.longitude,s.latitude),4326)::geography,b.pin,${germanLiveSiteMatchRadiusMeters})
      AND (${sameSiteOperator(normalizedSiteOperator("s.operator_name"),normalizedSiteOperator("b.operator_name"))}
        OR EXISTS (SELECT FROM jsonb_array_elements(s.points) outlet WHERE outlet->>'evseKey'=ANY(b.keys)))
  ) previous ON true
  -- A matching structural publication already has the normal direct read.
  -- No local proposal can itself revise the signed selection.
  WHERE previous.mismatch OR (previous.mismatch IS NULL AND crosses)
  ORDER BY crosses DESC,abs(b.distance-$11::integer),anchor
  LIMIT $16`;
}

export interface PowerEdit { id:string; power:number; originalPower:number; anchor:string }
interface Proof { key:string; slots:unknown }
const target = (context: AvailabilityContext, anchorLocationId:string) =>
  ({providerId:"german_nearby",projectionId:context.projectionId,anchorLocationId} as const);

function editsFor(anchor:string, data:unknown, members?:readonly string[]): PowerEdit[] {
  if (!Array.isArray(data) || !data.length || data.length>maximumLocalSiteOutlets ||
      (members && members.length!==data.length)) return [];
  const edits:PowerEdit[] = [];
  const ids = new Set<string>();
  for (const slot of data as unknown[]) {
    if (!slot || typeof slot!=="object" || !("id" in slot) || typeof slot.id!=="string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(slot.id) ||
        ids.has(slot.id) || (members && !members.includes(slot.id)) ||
        !("power" in slot) || typeof slot.power!=="number" || !Number.isSafeInteger(slot.power) ||
        slot.power<=0 || slot.power>10_000 || !("originalPower" in slot) || typeof slot.originalPower!=="number" ||
        !Number.isSafeInteger(slot.originalPower) || slot.originalPower<=0 || slot.originalPower>10_000) return [];
    ids.add(slot.id);
    edits.push({anchor,id:slot.id,power:slot.power,originalPower:slot.originalPower});
  }
  return edits.some(e=>e.power!==e.originalPower) ? edits : [];
}

async function receipts(pool:Pool, keys:string[], now:Date) {
  return (await pool.query<Proof>(`SELECT receipt_key AS key,
    CASE WHEN payload#>'{localSite,powerCorrected}'='true'::jsonb THEN payload#>'{localSite,register}' END AS slots
    FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[]) AND expires_at>$2
      AND NOT payload ? 'pending'`,[keys,now])).rows;
}

// A site worker owns all outbound I/O. Use the same reply address as the
// subsequent availability call, including on cold starts and repeated polls.
// Leave room in the candidate transport deadline for the actual spatial query.
const reviewWindowMilliseconds = 12_000;
export async function reviewPower(pool:Pool, queue:SiteStatusDispatch, context:AvailabilityContext,
  banks:PowerReview[], now:()=>Date): Promise<PowerEdit[]> {
  const end = performance.now()+reviewWindowMilliseconds;
  const deadline = Math.min(+now()+siteStatusLimits.queueSeconds*1000,context.expiresAt);
  const waiting = new Map<string,PowerReview>();
  for (const bank of banks.slice(0,availabilityLimits.maximumSiteRefreshesPerRead)) {
    waiting.set(replyKey(context,target(context,bank.anchor)),bank);
  }
  const edits:PowerEdit[]=[];
  await Promise.all([...waiting].map(async ([receiptKey,bank])=>{
    try {
      if (!await queue.enqueueSite({...target(context,bank.anchor),receiptKey,deadline})) waiting.delete(receiptKey);
    } catch {
      // An acknowledgement timeout can still mean the worker received
      // the task. Keep watching that key without sending another request.
    }
  }));
  while (waiting.size) {
    for (const {key,slots} of await receipts(pool,[...waiting.keys()],now())) {
      const bank = waiting.get(key);
      if (bank) edits.push(...editsFor(bank.anchor,slots,bank.members));
      waiting.delete(key);
    }
    const remaining = end-performance.now();
    if (!waiting.size || remaining<=0) break;
    await pause(Math.min(300,remaining));
  }
  return edits;
}

// Resolve only the signed anchors. Never substitute a later site's proof if
// a receipt expired, even when the static projection is still the active one.
export async function pinnedPower(pool:Pool,context:AvailabilityContext,now:Date):Promise<PowerEdit[]> {
  const anchors=context.powerAnchors;
  if (!anchors?.length) return [];
  const wanted=new Map(anchors.map(a=>[powerProofKey(replyKey(context,target(context,a))),a]));
  const {rows}=await pool.query<Proof>(`SELECT receipt_key AS key,payload->'register' AS slots
    FROM nextstop.site_status_receipts WHERE receipt_key=ANY($1::text[]) AND expires_at>$2`,[[...wanted.keys()],now]);
  if (rows.length!==anchors.length) throw new InvalidAvailabilityContextError();
  return rows.flatMap(row=>{
    const edits=editsFor(wanted.get(row.key)!,row.slots);
    if (!edits.length) throw new InvalidAvailabilityContextError();
    return edits;
  });
}
