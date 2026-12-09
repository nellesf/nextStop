import type { Pool } from "pg";
import type { GermanLiveProviderId, GermanSiteInventory } from "../domain/live-provider.js";
import type { ConfirmedOperatorInventory, NormalizedChargingLocation, NormalizedChargingPoint } from "../domain/normalized-charging.js";
import { stableId } from "../domain/stable-id.js";
import { confirmedSiteReviewParameter } from "../providers/mobilithek/confirmed-site-reviews.js";
import { germanInventoryDescriptors } from "../providers/mobilithek/sources.js";
import { confirmedSiteCapacitySQL } from "./confirmed-site-capacity.js";
import { insertNormalizedChargingPoints } from "./normalized-charging-points-writer.js";

interface CapacityMatch {
  readonly register_location_ids: string[];
  readonly register_charging_point_ids_to_suppress: string[];
  readonly anchor_location_id: string;
  readonly provider_id: GermanLiveProviderId;
  readonly source_location_id: string;
  readonly source_native_site_id: string;
  readonly source_url: string;
  readonly authority_url: string;
  readonly authority_reviewed_at: Date | null;
  readonly source_observed_at: Date;
  readonly source_fetched_at: Date;
  readonly content_hash: string;
  readonly additional_points: GermanSiteInventory["points"];
}

/** Apply complete inventories to one unpublished projection. Original provider records stay available by content hash. */
export async function applyConfirmedOperatorInventories(pool: Pool, projectionId: string,
  locations: readonly NormalizedChargingLocation[], evidence: readonly GermanSiteInventory[], asOf: Date,
): Promise<readonly NormalizedChargingLocation[]> {
  if (!evidence.length) return locations;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const building = await client.query("SELECT id FROM nextstop.projection_versions WHERE id=$1 AND status='building' FOR UPDATE", [projectionId]);
    if (building.rowCount !== 1) throw new Error("Inventory reconciliation requires an unpublished projection.");
    const { rows } = await client.query<CapacityMatch>(confirmedSiteCapacitySQL,
      [projectionId, asOf, confirmedSiteReviewParameter(asOf), JSON.stringify(evidence)]);
    // Two accepted matches must never remove or introduce the same physical capacity twice.
    const claims = new Map<string, number>();
    for (const row of rows) for (const key of [...row.register_location_ids, ...row.additional_points.map(p => p.evseKey)]) {
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
    const edits = new Map<string, {
      anchor: boolean; superseded: ReadonlySet<string>; proof: ConfirmedOperatorInventory;
      additional: readonly NormalizedChargingPoint[]
    }>();
    const removed: string[] = [];
    for (const row of rows) {
      if (row.register_location_ids.some(id => claims.get(id) !== 1) || row.additional_points.some(p => claims.get(p.evseKey) !== 1)) continue;
      const proof: ConfirmedOperatorInventory = {
        providerId: row.provider_id, sourceRecordId: row.source_location_id,
        nativeSiteId: row.source_native_site_id, sourceUrl: row.source_url, authorityUrl: row.authority_url,
        ...(row.authority_reviewed_at ? { authorityReviewedAt: row.authority_reviewed_at.toISOString() } : {}),
        observedAt: row.source_observed_at.toISOString(), fetchedAt: row.source_fetched_at.toISOString(), contentHash: row.content_hash,
        registerLocationIds: row.register_location_ids, supersededPointIds: row.register_charging_point_ids_to_suppress
      };
      const descriptor = germanInventoryDescriptors.find(source => source.id === row.provider_id);
      if (!descriptor || !row.register_location_ids.includes(row.anchor_location_id)) throw new Error("Invalid confirmed inventory attribution or anchor.");
      const additional: NormalizedChargingPoint[] = row.additional_points.map(point => ({
        id: stableId("confirmed-operator-evse-v1", [point.evseKey]), nativeIdentity: point.evseKey,
        providerEVSEKey: point.evseKey, canonicalEVSEIdentity: point.evseKey, identityDecision: "exact",
        maximumPowerKW: point.powerKW, connectors: [{ sourceValue: point.connector, maximumPowerKW: point.powerKW }],
        availability: { state: "unknown", isLive: false }, sourceReference: {
          providerId: descriptor.id, sourceRecordId: point.evseKey,
          qualityTier: descriptor.qualityTier, sourceUrl: proof.sourceUrl, observedAt: proof.observedAt, fetchedAt: proof.fetchedAt,
          contentHash: proof.contentHash, confirmedOperatorInventory: proof
        },
      }));
      const superseded = new Set(proof.supersededPointIds);
      removed.push(...superseded);
      for (const id of row.register_location_ids) edits.set(id, { anchor: id === row.anchor_location_id, superseded, proof, additional });
    }
    const added: Pick<NormalizedChargingLocation, "id" | "chargingPoints">[] = [];
    const changes: { id: string; active: boolean; proof: ConfirmedOperatorInventory }[] = [];
    const effective = edits.size ? locations.map(location => {
      const edit = edits.get(location.id);
      if (!edit) return location;
      const chargingPoints = location.chargingPoints.filter(point => !edit.superseded.has(point.id));
      if (edit.anchor && edit.additional.length) {
        chargingPoints.push(...edit.additional);
        added.push({ id: location.id, chargingPoints: edit.additional });
      }
      const active = location.active && chargingPoints.length > 0;
      changes.push({ id: location.id, active, proof: edit.proof });
      return { ...location, active, chargingPoints, sourceReference: { ...location.sourceReference, confirmedOperatorInventory: edit.proof } };
    }) : locations;
    if (changes.length !== edits.size) throw new Error("Unmatched inventory location during static projection.");
    if (removed.length) {
      const deleted = await client.query("DELETE FROM nextstop.normalized_charging_points WHERE projection_id=$1 AND charging_point_id=ANY($2::uuid[])", [projectionId, removed]);
      if (deleted.rowCount !== removed.length) throw new Error("Unmatched inventory correction during static projection.");
    }
    if (changes.length) await client.query(`UPDATE nextstop.normalized_charging_locations l SET active=x.active,
      source_reference=l.source_reference || jsonb_build_object('confirmedOperatorInventory',x.proof)
      FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, active boolean, proof jsonb) WHERE l.projection_id=$1 AND l.location_id=x.id`,
      [projectionId, JSON.stringify(changes)]);
    if (added.length) await insertNormalizedChargingPoints(client, projectionId, added);
    await client.query("COMMIT");
    return effective;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
