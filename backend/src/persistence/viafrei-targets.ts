import { meteredPairCacheSQL, pairMarker } from "./eround-metered-pair-availability.js";
import { germanCrossPostcodeMatchRadiusMeters, germanGeographicMatchRadiusMeters, germanLiveSiteMatchRadiusMeters } from "../domain/live-provider.js";
import { availabilityLimits } from "../application/candidate-availability.js";
import { viaFreiCachedPin, viaFreiGeographicSiteSQL } from "./viafrei-geographic-site.js";
import { eroundInstallationIds, eroundInventoryHash, eroundOperatorNames, eroundOutletIds } from "../providers/viafrei/eround-directory.js";
import { autostromInventoryHash, autostromOperator, autostromSites, eroundCatalogueSeedHash } from "../providers/viafrei/eround-seeds.js";
import { normalizedSiteAddress, normalizedSiteText } from "./german-site-matching.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { registerCCS } from "../providers/viafrei/reviewed-site-addresses.js";
import { eroundGroupHash, eroundGroupInstallations, eroundGroupOutlets } from "../providers/viafrei/eround-power-groups.js";

const register = bundesnetzagenturDescriptor.id;
// The compact source index is bound as a parameter. Missing register installations cannot enqueue work.
// Avoid scheduling a site lookup for a subset, a mixed installation or a mismatched rating.
// Normalized EVSE keys are alphanumeric. Sort by ID before appending integer kW.
const autostromInventories = Object.fromEntries(autostromSites.map(site => [
  site.stations.flatMap(station => station.points).sort((a,b) => a.evse < b.evse ? -1 : a.evse > b.evse ? 1 : 0)
    .map(p => p.evse + ":" + p.kw).join(","), site.id,
]));
export const eroundDirectoryParameter = JSON.stringify({
  operators: eroundOperatorNames, installations: eroundInstallationIds, outlets:Object.fromEntries(eroundOutletIds.map(id => [id, true])),
  inventoryHash: eroundInventoryHash, catalogueSeed: eroundCatalogueSeedHash, autostromInventories, autostromInventoryHash,
  groupInstallations: eroundGroupInstallations, groupOutlets: Object.fromEntries(eroundGroupOutlets.map(id=>[id,true])),
  groupHash: eroundGroupHash,
});
const autostrom = `a.operator_name='${autostromOperator}'`;
const inventoryHash = `(SELECT evidence->>(CASE WHEN ${autostrom} THEN 'autostromInventoryHash' ELSE 'inventoryHash' END) FROM eround_directory)`;
const sourceDirectory = (parameter: string) => `eround_directory AS MATERIALIZED (SELECT ${parameter}::jsonb AS evidence)`;
const inDirectory = (field: string, value: string) => `(SELECT evidence->'${field}' FROM eround_directory) ? (${value})`;
const groupMember = `(${inDirectory("groupInstallations","l.source_reference->>'sourceRecordId'")} OR
  ${inDirectory("groupOutlets","p.canonical_evse_identity")})`;
export const viaFreiOperatorSQL = (name: string) => `CASE
  WHEN lower(trim(${name}))='jet tankstellen deutschland gmbh' THEN 'jet'
  WHEN lower(trim(${name}))='e.on drive infrastructure gmbh' THEN 'edri'
  WHEN lower(trim(${name}))='lew natur gmbh' THEN 'vaylens'
  WHEN ${inDirectory("operators",name)} THEN 'eround' END`;

const directoryOperator = (alias: string) => `${viaFreiOperatorSQL(`${alias}.operator_name`)} IN ('vaylens','eround')`;
const siteAddress = (alias: string) => `CASE WHEN ${directoryOperator(alias)} THEN jsonb_build_array(
  ${alias}.address->>'postalCode',${normalizedSiteText(`${alias}.address->>'city'`)},
  ${normalizedSiteAddress(`concat_ws(' ',${alias}.address->>'street',${alias}.address->>'houseNumber')`)})
  ELSE ${alias}.address END`;
// The anchor is an immutable register installation, never a driver's coordinate.
// Include every power class. A source that proves its physical site independently
// may separate two complete civic addresses even when both share one campus.
const workerInventoryColumn = `, jsonb_agg(jsonb_build_object(
    'installationId', l.source_reference->>'sourceRecordId', 'latitude', ST_Y(l.coordinate::geometry),
    'longitude', ST_X(l.coordinate::geometry), 'evseKey', p.canonical_evse_identity, 'powerKW', p.maximum_power_kw, 'connectors', p.connectors
  )) AS register_points`;
const simpleCCS = `p.maximum_power_kw > 0 AND jsonb_array_length(p.connectors)=1
  AND p.connectors->0->>'sourceValue'='${registerCCS}'
  AND (p.connectors->0->>'maximumPowerKW')::numeric=p.maximum_power_kw`;
const registerSite = (extraColumns = "") => `SELECT count(*)::int AS total, min(p.maximum_power_kw) AS min_power,
    CASE WHEN ${autostrom} THEN (SELECT evidence->'autostromInventories' FROM eround_directory)->>
      string_agg(p.canonical_evse_identity||':'||p.maximum_power_kw,',' ORDER BY p.canonical_evse_identity COLLATE "C")
        FILTER (WHERE ${autostrom}) END AS autostrom_id,
    array_agg(DISTINCT l.location_id ORDER BY l.location_id) AS location_ids,
    (array_agg(${pairMarker}) FILTER (WHERE ${pairMarker} IS NOT NULL))[1] AS metered_pair${extraColumns}
  FROM nextstop.normalized_charging_locations l
  LEFT JOIN nextstop.normalized_charging_points p ON p.projection_id=l.projection_id AND p.location_id=l.location_id
  WHERE l.projection_id=a.projection_id AND l.active AND l.operator_name=a.operator_name
    AND ST_DWithin(l.coordinate,a.coordinate,100)
    AND (NOT (${directoryOperator("a")}) OR ${siteAddress("l")}=${siteAddress("a")}
      OR coalesce(l.address->>'houseNumber','') IN ('','0') OR coalesce(l.address->>'street','')='')
  HAVING count(*) BETWEEN 1 AND 256 AND bool_and((
    l.source_reference->>'providerId'='${register}' AND p.provider_id='${register}' AND ${siteAddress("l")}=${siteAddress("a")}
    AND p.source_reference->>'sourceRecordId'=l.source_reference->>'sourceRecordId'
    AND CASE WHEN ${autostrom} THEN p.identity_decision='exact' AND p.canonical_evse_identity IS NOT NULL AND ${simpleCCS}
      ELSE ${viaFreiOperatorSQL("a.operator_name")} <> 'eround' OR ${inDirectory("installations","l.source_reference->>'sourceRecordId'")}
        OR ${inDirectory("outlets","p.canonical_evse_identity")} OR ${groupMember} END
    AND ((p.identity_decision='unresolved' AND (p.native_identity IS NULL OR
        (${pairMarker} IS NOT NULL AND upper(replace(p.native_identity,'*',''))=${pairMarker}->>'registerEVSEKey'
          AND ${pairMarker}->>'inventoryHash'=(SELECT evidence->>'inventoryHash' FROM eround_directory)
          AND ${inDirectory("installations","l.source_reference->>'sourceRecordId'")})) AND p.provider_evse_key IS NULL
        AND p.canonical_evse_identity IS NULL) OR
      (p.identity_decision='exact' AND p.canonical_evse_identity=p.provider_evse_key
        AND p.provider_evse_key=upper(replace(p.native_identity,'*',''))
        AND NOT EXISTS (SELECT FROM nextstop.normalized_charging_points duplicate WHERE duplicate.projection_id=l.projection_id
          AND duplicate.canonical_evse_identity=p.canonical_evse_identity AND duplicate.charging_point_id<>p.charging_point_id)))
  ) IS TRUE)
    AND (count(${pairMarker})=0 OR (count(*)=2 AND count(${pairMarker})=2 AND count(DISTINCT ${pairMarker})=1
      AND count(DISTINCT l.location_id)=1 AND count(DISTINCT p.maximum_power_kw)=1
      AND bool_and((${simpleCCS}) AND p.identity_decision='unresolved' AND p.native_identity IS NOT NULL AND p.provider_evse_key IS NULL
        AND p.canonical_evse_identity IS NULL)))
    AND (${viaFreiOperatorSQL("a.operator_name")} <> 'vaylens' OR
      (bool_and((${simpleCCS}) IS TRUE) AND (count(DISTINCT p.maximum_power_kw)=1 OR
        (count(DISTINCT p.maximum_power_kw)=2 AND count(*) IN (4,6)
         AND count(*)=2*count(DISTINCT l.location_id) AND count(DISTINCT p.canonical_evse_identity)=count(*)
         AND bool_and(ST_Equals(l.coordinate::geometry,a.coordinate::geometry))))))`;
const missingNumber = `coalesce(trim(a.address->>'houseNumber'),'') IN ('','0')`;
const operatorForAnchor = `CASE WHEN inv.metered_pair IS NOT NULL THEN 'eround' ELSE ${viaFreiOperatorSQL('a.operator_name')} END`;
const geography = (pin: string, at: string, distantRegisterIds?: string, radius?: string) =>
  viaFreiGeographicSiteSQL('a.projection_id','inv.location_ids','a.operator_name',operatorForAnchor,pin,at,distantRegisterIds,radius);
const anchorValid = (at: string) => `a.active AND a.source_reference->>'providerId'='${register}'
  AND (NOT (${autostrom}) OR inv.autostrom_id IS NOT NULL)
  AND a.address->>'postalCode' ~ '^[0-9]{5}$' AND length(trim(a.address->>'city')) > 0
  AND length(trim(a.address->>'street')) > 0 AND CASE
    WHEN NOT (${missingNumber}) OR ${operatorForAnchor}='eround' THEN TRUE
    -- The LEW directory requires a house number to bind a particular publisher inventory.
    WHEN ${operatorForAnchor}='vaylens' THEN FALSE
    ELSE ${geography('NULL::geography',at)} END`;
const storedPin = viaFreiCachedPin("(cache.observation->'geographicSite')");
const crossPostcode = "cache.observation ? 'geographicPostcode'";
const pinRadius = `CASE WHEN ${crossPostcode} THEN ${germanCrossPostcodeMatchRadiusMeters} ELSE ${germanGeographicMatchRadiusMeters} END`;
const cacheIdentity = `CASE WHEN cache.observation ? 'geographicSite' THEN
    (CASE WHEN ${crossPostcode} THEN cache.observation->>'geographicPostcode' ~ '^[0-9]{5}$'
      AND cache.observation->>'geographicPostcode' <> a.address->>'postalCode'
      ELSE ${missingNumber} OR cache.observation ? 'partialRegister' END)
    AND ${storedPin} IS NOT NULL AND ${geography(storedPin,'receipt.proof_at',"(cache.observation->'distantRegisterPinIds')",pinRadius)}
  WHEN ${crossPostcode} THEN FALSE
  WHEN ${missingNumber} THEN ${operatorForAnchor}='eround' AND cache.observation->>'inventoryHash'=${inventoryHash}
  ELSE TRUE END`;

const selectionInventory = `, count(*) FILTER (WHERE p.maximum_power_kw >= $3)::int AS qualified_total,
    (count(DISTINCT p.maximum_power_kw)=1 AND bool_and((p.canonical_evse_identity IS NULL AND ${simpleCCS}) IS TRUE)) AS anonymous_ccs,
    jsonb_agg(jsonb_build_array(l.source_reference->>'sourceRecordId',p.canonical_evse_identity,p.maximum_power_kw)
      ORDER BY (l.source_reference->>'sourceRecordId') COLLATE "C",p.canonical_evse_identity COLLATE "C" NULLS FIRST)
      FILTER (WHERE p.maximum_power_kw >= $3) AS selected_installations,
    (bool_and((${groupMember} AND (p.maximum_power_kw<$3 OR ${simpleCCS})) IS TRUE)
      AND min(p.maximum_power_kw)<$3
      AND count(DISTINCT p.maximum_power_kw) FILTER (WHERE p.maximum_power_kw>=$3)=1) AS split_hardware,
    bool_or(p.maximum_power_kw = $3) AS has_threshold,
    bool_and(p.canonical_evse_identity IS NOT NULL) AS fully_identified,
    jsonb_agg(jsonb_build_array(p.canonical_evse_identity,p.maximum_power_kw)
      ORDER BY p.canonical_evse_identity COLLATE "C") FILTER (WHERE p.maximum_power_kw >= $3) AS qualified_outlets,
    count(DISTINCT p.maximum_power_kw) BETWEEN 2 AND 3 AND bool_and((${simpleCCS}) IS TRUE) AS single_outlet_groups`;

// An existing whole-site observation can be upgraded on first demand. An unsuccessful group
// check keeps its cooldown even when another caller refreshes the usable whole-site reading.
export const viaFreiRefreshDueSQL = (group: string, now: string) => `(CASE WHEN ${group} AND cache.observation IS NOT NULL
  AND cache.lease_token IS NULL AND cache.conflict_at IS NULL AND NOT cache.last_attempt_failed THEN
    CASE WHEN cache.observation->>'powerGroupsCheckedAt' IS NULL THEN true
      WHEN coalesce(jsonb_array_length(cache.observation->'powerGroups'),0)=0 OR cache.observation->>'powerGroupsTransportFailed'='true' THEN
        (cache.observation->>'powerGroupsCheckedAt')::timestamptz <= ${now} - interval '5 minutes'
      ELSE cache.next_attempt_at <= ${now} END
  ELSE cache.next_attempt_at IS NULL OR cache.next_attempt_at <= ${now} END)`;

// The signed selection must cover this operator's entire site or an independently
// reported group for exactly the selected physical outlets. Individual readings take precedence.
export const viaFreiTargetsSQL = `${sourceDirectory("$10")}, viafrei_operators AS MATERIALIZED (
  SELECT DISTINCT id, operator_name FROM selected_evses
  WHERE $9 AND ${viaFreiOperatorSQL("operator_name")} IS NOT NULL
), viafrei_addresses AS MATERIALIZED (
  SELECT scope.id,scope.operator_name,${siteAddress("l")} AS address,
    array_agg(DISTINCT l.location_id ORDER BY l.location_id) AS member_ids
  FROM viafrei_operators scope JOIN locations loc ON loc.id=scope.id
  JOIN nextstop.normalized_charging_locations l ON l.projection_id=$1 AND l.location_id=loc.location_id
    AND l.operator_name=scope.operator_name AND l.active
  -- A slower LEW installation can share the civic address but lie outside
  -- the 100 m directory site. Use the same radius as the worker and keep
  -- every installation near a qualifying member, including slower pairs.
  WHERE ${viaFreiOperatorSQL("scope.operator_name")} <> 'vaylens' OR EXISTS (
    SELECT FROM register_memberships selected JOIN nextstop.normalized_charging_locations target
      ON target.projection_id=$1 AND target.location_id=selected.location_id
    WHERE selected.id=scope.id AND selected.operator_name=scope.operator_name
      AND ${siteAddress("target")}=${siteAddress("l")} AND ST_DWithin(target.coordinate,l.coordinate,100))
  GROUP BY scope.id,scope.operator_name,${siteAddress("l")}
), viafrei_anchors AS (
  -- Each source aggregate must cover independently selected register EVSEs at this exact address.
  -- A campus can contain two sites of one operator. Keep their source reports disjoint.
  SELECT a.id,a.operator_name,a.member_ids,array_agg(reg.evse_key) AS evse_keys,count(*)::int AS total
  FROM viafrei_addresses a JOIN nextstop.normalized_charging_points p ON p.projection_id=$1
    AND p.location_id=ANY(a.member_ids) AND p.maximum_power_kw >= $3
  JOIN register_memberships reg ON reg.id=a.id AND reg.charging_point_id=p.charging_point_id
  LEFT JOIN selected_evses selected ON selected.id=reg.id AND selected.operator_name=a.operator_name
    AND selected.evse_key=reg.evse_key
  GROUP BY a.id,a.operator_name,a.member_ids
  HAVING count(*)=count(DISTINCT reg.evse_key) AND bool_and((selected.state='unknown' AND NOT selected.has_observation) IS TRUE)
), viafrei_targets AS MATERIALIZED (
  SELECT scope.id,scope.operator_name,scope.evse_keys,scope.member_ids,a.location_id AS anchor_id,
    coalesce((report.value->>'knownAvailable')::int,0) AS known_available,
    coalesce((report.value->>'knownUnavailable')::int,0) AS known_unavailable,
    (report.value->>'observedAt')::timestamptz AS observed_at,
    (report.value IS NOT NULL AND cache.last_attempt_failed) AS reported_stale,
    ((cache.lease_token IS NOT NULL AND cache.next_attempt_at > $7) OR report.ready_for_reread) AS refresh_pending,
    CASE WHEN recovery.missing_status AND cache.lease_token IS NULL THEN
      CASE WHEN cache.last_attempt_failed AND cache.next_attempt_at > $7 THEN cache.next_attempt_at
        WHEN recovery.group_retry_at > $7 THEN recovery.group_retry_at END END AS retry_at,
    recovery.missing_status AS missing_status,
    inv.total > scope.total AS requires_group,
    (NOT report.ready_for_reread AND ${viaFreiRefreshDueSQL("inv.total > scope.total", "$7::timestamptz")}) AS needs_refresh
  FROM viafrei_anchors scope JOIN nextstop.normalized_charging_locations a
    ON a.projection_id=$1 AND a.location_id=scope.member_ids[1]
  CROSS JOIN LATERAL (${registerSite(selectionInventory)}) inv
  LEFT JOIN nextstop.viafrei_site_cache cache ON cache.projection_id=a.projection_id AND cache.anchor_id=a.location_id
  -- generatedAt is captured before PostgreSQL acquires this statement's snapshot. A worker
  -- may finish in between. Check its evidence at the snapshot, bounded by one refresh cycle.
  CROSS JOIN LATERAL (SELECT (cache.observation->>'fetchedAt')::timestamptz AS fetched_at) received
  CROSS JOIN LATERAL (SELECT CASE WHEN received.fetched_at > $7 THEN
    least(statement_timestamp(), $7::timestamptz + interval '${availabilityLimits.refreshAfterSeconds} seconds')
    ELSE $7 END AS proof_at) receipt
  LEFT JOIN LATERAL (
    SELECT (array_agg(g))[1] AS value FROM jsonb_array_elements(cache.observation->'powerGroups') g
    WHERE ((g->>'minimumPowerKW')::numeric=$3 OR ((g->>'minimumPowerKW')::numeric>$3
      AND inv.fully_identified AND g->'qualifiedOutlets'=inv.qualified_outlets))
      AND (g->>'total')::integer=scope.total
      AND g->>'observedAt'=cache.observation->>'observedAt'
    HAVING count(*)=1
  ) subgroup ON inv.total>scope.total
  CROSS JOIN LATERAL (SELECT CASE WHEN (CASE WHEN cache.observation ? 'partialRegister' THEN
      -- Keep the response total separate. Only its explicit free and unavailable
      -- counts contribute. The remainder stays unknown against the full selection.
      inv.total=scope.total AND inv.anonymous_ccs
      AND cache.observation->>'operator' IN ('jet','edri') AND cache.observation ? 'geographicSite'
      AND NOT (cache.observation ?| array['geographicPostcode','selectedHardware','accessoryPowerKW'])
      AND cache.observation->'partialRegister'->'total'=to_jsonb(inv.total)
      AND cache.observation->'partialRegister'->>'address'=concat_ws(' ',a.address->>'street',a.address->>'houseNumber')
      AND cache.observation->'partialRegister'->>'postalCode'=a.address->>'postalCode'
      AND (cache.observation->>'minimumReportedPowerKW')::numeric=inv.min_power
      AND (cache.observation->>'total')::integer BETWEEN 1 AND inv.total-1
      AND (cache.observation->>'total')::integer=(cache.observation->>'knownAvailable')::integer
        +(cache.observation->>'knownUnavailable')::integer+(cache.observation->>'unknown')::integer
    WHEN cache.observation ? 'selectedHardware' THEN
      inv.total>scope.total
      AND (cache.observation->>'total')::integer=scope.total
      AND (cache.observation->'selectedHardware'->>'excludedMaximumPowerKW')::numeric < $3
      AND (cache.observation->>'minimumReportedPowerKW')::numeric >= $3
      AND ((cache.observation->>'operator'='vaylens' AND cache.observation->'selectedHardware'->'outlets'=inv.qualified_outlets)
        OR (cache.observation->>'operator'='eround' AND inv.split_hardware
          AND cache.observation->'selectedHardware'->'installations'=inv.selected_installations))
    ELSE (cache.observation->>'total')::integer=inv.total END)
    -- Keep the receipt and register inventory even when ViaFrei disclaims freshness.
    -- Exclude both free and blocked counts before combining sites or operators.
    -- An old status-change timestamp alone does not invalidate a report.
    AND cache.observation->'stale'='false'::jsonb
    AND cache.observation->>'operator'=${operatorForAnchor}
    AND (NOT cache.observation ? 'accessoryPowerKW' OR (cache.observation->>'accessoryPowerKW')::numeric < $3)
    AND (${meteredPairCacheSQL})
    AND (cache.observation->>'operator'<>'eround' OR cache.observation->>'inventoryHash'=CASE
      WHEN cache.observation ? 'selectedHardware' THEN (SELECT evidence->>'groupHash' FROM eround_directory)
      ELSE ${inventoryHash} END)
    AND (NOT (${autostrom}) OR (cache.observation->>'sourceRecordId'=inv.autostrom_id AND cache.observation->>'catalogueHash' IS NOT NULL))
    AND (cache.observation->>'catalogueHash' IS NULL OR EXISTS (SELECT FROM nextstop.eround_catalogue c
      WHERE (c.seed_hash=(SELECT evidence->>'catalogueSeed' FROM eround_directory) OR
        (NOT (${autostrom}) AND c.seed_hash=(SELECT evidence->>'inventoryHash' FROM eround_directory)))
        AND c.body_hash=cache.observation->>'catalogueHash'
        AND (NOT (${autostrom}) OR jsonb_typeof(c.neighbours->inv.autostrom_id)='array')
        AND c.verified_version=c.known_version AND c.checked_at <= receipt.proof_at
        AND (inv.metered_pair IS NULL OR (c.checked_at > receipt.proof_at-interval '24 hours'
          AND CASE WHEN jsonb_typeof(c.neighbours->(inv.metered_pair->>'siteId'))='array' THEN NOT EXISTS (
            SELECT FROM jsonb_array_elements(c.neighbours->(inv.metered_pair->>'siteId')) n(pin)
            CROSS JOIN LATERAL (SELECT ${viaFreiCachedPin("n.pin")} AS coordinate) rival
            WHERE rival.coordinate IS NULL OR ST_DWithin(a.coordinate,rival.coordinate,${germanLiveSiteMatchRadiusMeters})) ELSE false END
          AND (c.body_hash=c.seed_hash OR c.neighbours->('metered-pair:'||(inv.metered_pair->>'siteId'))='[]'::jsonb))) AND c.published_at BETWEEN receipt.proof_at-interval '48 hours' AND receipt.proof_at))
    AND cache.conflict_at IS NULL AND ${cacheIdentity}
    AND received.fetched_at <= receipt.proof_at
    AND NOT EXISTS (SELECT FROM nextstop.viafrei_site_cache rival
      WHERE rival.projection_id=cache.projection_id AND rival.anchor_id<>cache.anchor_id
        AND rival.observation->>'operator'=cache.observation->>'operator'
        AND (rival.observation->>'sourceRecordId'=cache.observation->>'sourceRecordId' OR
          (cache.observation->>'operator'='vaylens' AND string_to_array(rival.observation->>'sourceRecordId','+')
             && string_to_array(cache.observation->>'sourceRecordId','+')))
        AND (rival.observation->>'fetchedAt')::timestamptz <= receipt.proof_at
        AND (rival.observation->>'operator'<>'eround' OR rival.observation->>'inventoryHash'=cache.observation->>'inventoryHash'
          OR rival.observation ? 'selectedHardware' OR cache.observation ? 'selectedHardware'))
    THEN cache.observation END AS value
    -- Keep the proof in one lateral row. Inlining duplicates all correlated
    -- checks for each downstream use of a field in the same report.
    OFFSET 0) verified
  CROSS JOIN LATERAL (SELECT CASE WHEN verified.value IS NOT NULL THEN
      CASE WHEN verified.value ? 'selectedHardware' OR (inv.total=scope.total AND (verified.value->>'minimumReportedPowerKW')::numeric >= $3)
        THEN verified.value
        WHEN subgroup.value->'stale'='false'::jsonb THEN subgroup.value END END AS value) eligible
  CROSS JOIN LATERAL (SELECT CASE WHEN received.fetched_at <= $7 THEN eligible.value END AS value,
    (received.fetched_at > $7 AND cache.lease_token IS NULL AND NOT cache.last_attempt_failed
      AND cache.next_attempt_at > receipt.proof_at AND
      ((eligible.value->>'knownAvailable')::int + (eligible.value->>'knownUnavailable')::int) > 0) IS TRUE AS ready_for_reread) report
  CROSS JOIN LATERAL (SELECT cache.conflict_at IS NULL AND (cache.observation->>'terminalFailure') IS DISTINCT FROM 'true'
      AND ((cache.observation IS NULL AND (cache.anchor_id IS NULL OR cache.last_attempt_failed OR cache.lease_token IS NOT NULL))
        OR (report.value->>'unknown')::int > 0
        OR (inv.total>scope.total AND verified.value->>'powerGroupsTransportFailed'='true'
          AND NOT (verified.value ? 'powerGroupsConflictAt') AND report.value IS NULL))
      AS missing_status,
    CASE WHEN inv.total>scope.total AND verified.value->>'powerGroupsTransportFailed'='true'
      AND NOT (verified.value ? 'powerGroupsConflictAt') THEN
      (verified.value->>'powerGroupsCheckedAt')::timestamptz + interval '5 minutes' END AS group_retry_at) recovery
  WHERE ${anchorValid('$7')} AND inv.qualified_total=scope.total AND inv.location_ids=scope.member_ids
    AND (inv.total=scope.total OR (inv.split_hardware AND ${operatorForAnchor}='eround')
      OR (inv.single_outlet_groups AND (inv.has_threshold OR
      (inv.fully_identified AND (${operatorForAnchor}='vaylens' OR ${inDirectory("operators","a.operator_name")})))))
)`;

export const viaFreiWorkerSiteSQL = `WITH ${sourceDirectory("$3")} SELECT ${operatorForAnchor} AS operator,inv.metered_pair AS "meteredPair",a.operator_name AS "registerOperator",
    ST_Y(a.coordinate::geometry) AS latitude, ST_X(a.coordinate::geometry) AS longitude,
    a.address->>'postalCode' AS "postalCode",a.address->>'city' AS city,a.address->>'houseNumber' AS "registerHouseNumber",
    inv.location_ids AS "registerLocationIds",
    concat_ws(' ',a.address->>'street',a.address->>'houseNumber') AS address,inv.total,inv.register_points AS "registerPoints"
  FROM nextstop.normalized_charging_locations a JOIN nextstop.projection_versions v ON v.id=a.projection_id
  CROSS JOIN LATERAL (${registerSite(workerInventoryColumn)}) inv
  WHERE a.projection_id=$1 AND a.location_id=$2 AND v.status IN ('active','retired') AND v.search_pruned_at IS NULL
    AND ${anchorValid('$4')} AND ${viaFreiOperatorSQL("a.operator_name")} IS NOT NULL AND a.location_id=inv.location_ids[1]`;
