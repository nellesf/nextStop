// Tank & Rast register installations in Anzing and Magstadt publish an MBY issuer. That
// issuer is also used by other operators. Check the entire native outlet suffix,
// equipment and ownership set at the verified mblty site before accepting MBT.
const formerNativePattern = "^(DE[*]MBY[*]E(AH|SO)[0-9]{4}DC[0-9]{3}[*]?[1-9]|DE-MBY-E(AH|SO)[0-9]{4}DC[0-9]{3}-[1-9]|DEMBYE(AH|SO)[0-9]{4}DC[0-9]{3}[1-9])$";
export const formerMbltyIdSQL = (point: string) => `(${point}.identity_decision='exact'
  AND ${point}.canonical_evse_identity=${point}.provider_evse_key AND ${point}.native_identity ~ '${formerNativePattern}'
  AND translate(${point}.native_identity,'*-','')=${point}.canonical_evse_identity)`;

export const formerMbltyInventorySQL = `former_mblty_ids AS MATERIALIZED (
  SELECT count(*)>0 AND count(*)=count(DISTINCT r.canonical_evse_identity) AND bool_and((
    ${formerMbltyIdSQL("r")}
    AND EXISTS (SELECT FROM upstream u WHERE u."evseKey"='DEMBTE'||substr(r.canonical_evse_identity,7)
      AND u."powerKW"=r.maximum_power_kw AND u.standards=r.standards AND u.strongest && r.strongest)
    AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points other
      WHERE other.projection_id=$1 AND other.charging_point_id<>r.charging_point_id
        AND other.canonical_evse_identity IN (r.canonical_evse_identity,'DEMBTE'||substr(r.canonical_evse_identity,7)))
    AND NOT EXISTS (SELECT FROM nextstop.german_site_inventories owner
      WHERE owner.points @> jsonb_build_array(jsonb_build_object('evseKey',r.canonical_evse_identity)))
    AND NOT EXISTS (SELECT FROM nextstop.availability_snapshots snap JOIN nextstop.availability_observations claim
      ON claim.snapshot_id=snap.id AND claim.provider_evse_key=r.canonical_evse_identity WHERE snap.status='active')
  ) IS TRUE) AS verified FROM registry r
  WHERE s.provider_id='ionity_ecomovement' AND s.operator_name='Tank & Rast Entwicklungsgesellschaft mbH'
    AND s.native_site_id LIKE 'mblty charging-_%'
)`;
