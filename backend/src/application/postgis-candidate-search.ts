import { createHash, randomUUID } from "node:crypto";
import { withLivePowerProjection } from "../persistence/live-power-projection.js";
import { reviewPower, pinnedPower, powerReviewQuery, type PowerReview } from "../persistence/search-power.js";
import { eroundOperatorNames } from "../providers/viafrei/eround-directory.js";
import type { SiteStatusDispatch } from "./site-status-task.js";
import { minimumPowerOptions } from "../domain/candidate-search.js";
import { availabilityLimits, InvalidAvailabilityContextError, type AvailabilityContext, type AvailabilityContextCodec } from "./candidate-availability.js";

import type { Pool } from "pg";

import type { CandidateSearching } from "./candidate-search.js";
import {
  FoodPOIDataUnavailableError,
  NoProjectionAvailableError,
} from "./candidate-search.js";
import {
  InvalidPaginationTokenError,
  type CursorPayload,
  type SignedPaginationCodec,
  type SnapshotPayload,
} from "./signed-pagination.js";
import type {
  ChargingLocationLookup,
  ChargingParkCandidate,
  Coverage,
  SearchRequest,
  SearchResponse,
  SourceSummary,
} from "../domain/candidate-search.js";
import { preferredOperatorKeys, preferredOperatorRadiusMeters } from "../domain/candidate-search.js";
import {
  AvailabilitySnapshotWriter,
  type AvailabilitySnapshotRow,
} from "../persistence/availability-snapshot-writer.js";
import { ichTankeStromDescriptor } from "../providers/ich-tanke-strom/descriptor.js";
import { bundesnetzagenturDescriptor } from "../providers/bundesnetzagentur/descriptor.js";
import { germanLiveAttributions } from "../providers/mobilithek/sources.js";
import { viaFreiAttributions } from "../providers/viafrei/attributions.js";
import { germanLiveProviderIds } from "../domain/live-provider.js";
import { germanReadingKeySQL } from "../persistence/chargepoint-outlet-identity.js";
import { pointLiveProvidersSQL } from "../persistence/point-live-providers.js";
import { confirmedAlternateQualifiesSQL, sharedCableStateSQL } from "../persistence/shared-cable-availability.js";
import { openStreetMapFoodPOIDescriptor } from "../providers/openstreetmap/descriptor.js";

const pageSize = 50;

const openStreetMapAttribution = {
  id: openStreetMapFoodPOIDescriptor.id,
  name: openStreetMapFoodPOIDescriptor.name,
  notice: openStreetMapFoodPOIDescriptor.attributionNotice,
  licenseName: openStreetMapFoodPOIDescriptor.licenseName,
  licenseURL: openStreetMapFoodPOIDescriptor.licenseURL,
  transportName: openStreetMapFoodPOIDescriptor.transportName,
  transportURL: openStreetMapFoodPOIDescriptor.transportURL,
};

interface ProjectionRow {
  readonly id: string;
  readonly campusCount: number;
  readonly publishedAt: Date;
  readonly coverageStatus: Coverage["status"];
  readonly activeSources: string[];
  readonly unavailableSources: string[];
}

interface CandidateRow {
  readonly id: string;
  readonly name: string;
  readonly centroidLatitude: number;
  readonly centroidLongitude: number;
  readonly navigationLatitude: number;
  readonly navigationLongitude: number;
  readonly oppositeServiceAreaCoordinate: ChargingParkCandidate["oppositeServiceAreaCoordinate"] | null;
  readonly isMotorwayServiceArea: boolean;
  readonly distanceFromRouteMeters: number;
  readonly straightLineLowerBoundMeters: number;
  readonly chargingPoints: number;
  readonly knownAvailable: number;
  readonly knownUnavailable: number;
  readonly unknown: number;
  readonly availabilityComplete: boolean;
  readonly lastLiveObservationAt: Date | null;
  readonly hasReportedGermanState: boolean | null;
  readonly swissObservedAt: Date | null;
  readonly maximumPowerKW: number;
  readonly operators: string[];
  readonly operatorChargingPoints: {
    readonly name: string;
    readonly chargingPoints: number;
  }[];
  readonly locationLookups: ChargingLocationLookup[];
  readonly sources: SourceSummary[];
  readonly dataUpdatedAt: Date;
  readonly foodOSMType: "node" | "way" | "relation" | null;
  readonly foodOSMId: string | null;
  readonly foodChain: "mcdonalds" | "burger_king" | "kfc" | "subway" | null;
  readonly foodName: string | null;
  readonly foodLatitude: number | null;
  readonly foodLongitude: number | null;
  readonly foodDistanceMeters: number | null;
  readonly foodOpeningHours: string | null;
  readonly foodSourceRecordURL: string | null;
}

export class PostGISCandidateSearch implements CandidateSearching {
  private readonly availabilitySnapshots: AvailabilitySnapshotWriter;

  constructor(
    private readonly pool: Pool,
    private readonly pagination: SignedPaginationCodec,
    private readonly now: () => Date = () => new Date(),
    private readonly availabilityContext?: AvailabilityContextCodec,
    private readonly mode: "static" | "inline" | "demand" = availabilityContext ? "demand" : "static",
    private readonly nextAvailabilityNonce: () => string = randomUUID,
    private readonly sites?: SiteStatusDispatch,
  ) {
    if (mode === "demand" && availabilityContext === undefined) {
      throw new Error("Demand availability requires a context codec.");
    }
    this.availabilitySnapshots = new AvailabilitySnapshotWriter(pool);
  }

  async search(request: SearchRequest): Promise<SearchResponse> {
    // Do not resume a live search against a different inventory or issue a
    // context from an old cursor after switching to static search.
    const staticOnly = this.mode === "static";
    const requestFingerprint = fingerprintRequest(request, staticOnly);
    const usesCampus = request.criteria.foodChain == null && !request.criteria.nearPreferredOperators;
    const page = resolvePage(request, requestFingerprint, this.pagination);
    const projection =
      page.snapshot === undefined
        ? await this.activeProjection()
        : await this.projection(page.snapshot.projectionId);
    if (
      projection === undefined ||
      (usesCampus && projection.campusCount === 0)
    ) {
      if (page.snapshot !== undefined) throw new InvalidPaginationTokenError();
      throw new NoProjectionAvailableError();
    }
    const foodProjectionId = await this.resolveFoodProjectionId(request, page.snapshot);
    // Pin mode on the initial signed snapshot. A feature switch must never
    // replace an in-flight search's live IDs or introduce/remove its context.
    const demandLiveAvailability = page.snapshot === undefined
      ? this.mode === "demand"
      : page.snapshot.availabilityExpiresAt !== undefined;
    if (demandLiveAvailability && this.availabilityContext === undefined) {
      throw new InvalidPaginationTokenError();
    }
    const queryTime = this.now();
    const includeLiveSnapshots = !staticOnly && !demandLiveAvailability;
    const availabilitySnapshots = includeLiveSnapshots ? await this.resolveAvailabilitySnapshots(
      projection,
      page.snapshot,
      queryTime,
    ) : [];
    const availabilitySnapshotIds = availabilitySnapshots
      .map(({ id }) => id)
      .toSorted();
    const snapshot: SnapshotPayload = page.snapshot ?? {
      kind: "snapshot",
      version: 3,
      projectionId: projection.id,
      foodProjectionId,
      availabilitySnapshotIds,
      requestFingerprint,
      ...(availabilitySnapshotIds.length > 0 ? { availabilityAsOf: queryTime.getTime(), germanStatusPolicy: "lastReported" } : {}),
      ...(!demandLiveAvailability ? {} : { availabilityNonce: this.nextAvailabilityNonce(), availabilityExpiresAt: this.now().getTime() + availabilityLimits.contextLifetimeSeconds * 1_000 }),
    };
    const context:AvailabilityContext|undefined = snapshot.availabilityExpiresAt === undefined ? undefined : {
      projectionId: projection.id, candidateKind: usesCampus ? "campus" : "park",
      minimumPowerKW: request.criteria.minimumPowerKW, expiresAt: snapshot.availabilityExpiresAt,
      ...(snapshot.availabilityNonce ? {nonce:snapshot.availabilityNonce} : {}),
      ...(snapshot.powerAnchors ? {powerAnchors:snapshot.powerAnchors} : {}),
    };
    const {rows,anchors} = await this.candidates(
      projection.id,
      availabilitySnapshotIds,
      request,
      page.cursor,
      foodProjectionId,
      snapshot.availabilityAsOf,
      snapshot.germanStatusPolicy === "lastReported",
      context,
    );
    const power = anchors.length ? {powerAnchors:anchors} : {};
    // A retention batch may start between token validation and the candidate
    // statement. Recheck after reading so a partially removed retired projection
    // never becomes a successful but incomplete/empty search response.
    if (page.snapshot !== undefined && await this.projection(projection.id) === undefined) {
      throw new InvalidPaginationTokenError();
    }
    const hasNextPage = rows.length > pageSize;
    const visibleRows = rows.slice(0, pageSize);
    const last = visibleRows.at(-1);
    const nextCursor =
      hasNextPage && last !== undefined
        ? this.pagination.encode({
            kind: "cursor",
            version: 3,
            projectionId: projection.id,
            foodProjectionId,
            availabilitySnapshotIds,
            requestFingerprint:cursorFingerprint({...snapshot,...power}),
            lowerBoundMeters: last.straightLineLowerBoundMeters,
            parkId: last.id,
          })
        : null;

    return {
      snapshotToken: this.pagination.encode({...snapshot,...power}),
      ...(context === undefined || this.availabilityContext === undefined ? {} : {
        availabilityContext: this.availabilityContext.encode({...context,...power}),
        reportedAvailabilityContext: this.availabilityContext.encode({ ...context, ...power, germanStatusPolicy: "lastReported" }),
      }),
      nextCursor,
      generatedAt: this.now().toISOString(),
      candidates: visibleRows.map((row) => mapCandidate(row, availabilitySnapshots, snapshot)),
      coverage: mapCoverage(projection, availabilitySnapshots, includeLiveSnapshots),
      attributions: [
        ...(request.criteria.foodChain == null ? [] : [openStreetMapAttribution]),
        ...(projection.activeSources.includes(bundesnetzagenturDescriptor.id) ? germanLiveAttributions : []),
        ...(demandLiveAvailability && projection.activeSources.includes(bundesnetzagenturDescriptor.id) ? viaFreiAttributions : []),
      ],
    };
  }

  private async resolveFoodProjectionId(
    request: SearchRequest,
    snapshot: SnapshotPayload | undefined,
  ): Promise<string | null> {
    if (request.criteria.foodChain == null) return null;
    const expectedId = snapshot?.foodProjectionId;
    const result = await this.pool.query<{ readonly id: string }>(
      expectedId === undefined
        ? "SELECT id FROM nextstop.food_poi_projection_versions WHERE status = 'active'"
        : `SELECT id FROM nextstop.food_poi_projection_versions
           WHERE id = $1 AND status IN ('active', 'retired')`,
      expectedId === undefined ? [] : [expectedId],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new FoodPOIDataUnavailableError();
    return id;
  }

  private async resolveAvailabilitySnapshots(
    projection: ProjectionRow,
    snapshot: SnapshotPayload | undefined,
    queryTime: Date,
  ): Promise<readonly AvailabilitySnapshotRow[]> {
    if (snapshot !== undefined) {
      const retained = await this.availabilitySnapshots.retained(
        snapshot.availabilitySnapshotIds,
      );
      if (
        retained.length !== snapshot.availabilitySnapshotIds.length ||
        !snapshot.availabilitySnapshotIds.every((id) =>
          retained.some((candidate) => candidate.id === id),
        )
      ) {
        throw new InvalidPaginationTokenError();
      }
      return retained;
    }
    return this.availabilitySnapshots.activeFresh(
      expectedLiveProviders(projection),
      new Date(queryTime.getTime() - availabilityLimits.maximumAgeSeconds * 1_000).toISOString(),
      queryTime.toISOString(),
      true,
    );
  }

  private async activeProjection(): Promise<ProjectionRow | undefined> {
    const result = await this.pool.query<ProjectionRow>(
      `SELECT id,
              campus_count AS "campusCount",
              published_at AS "publishedAt",
              coverage_status AS "coverageStatus",
              active_sources AS "activeSources",
              unavailable_sources AS "unavailableSources"
       FROM nextstop.projection_versions
       WHERE status = 'active' AND search_pruned_at IS NULL`,
    );
    return result.rows[0];
  }

  private async projection(id: string): Promise<ProjectionRow | undefined> {
    const result = await this.pool.query<ProjectionRow>(
      `SELECT id,
              campus_count AS "campusCount",
              published_at AS "publishedAt",
              coverage_status AS "coverageStatus",
              active_sources AS "activeSources",
              unavailable_sources AS "unavailableSources"
       FROM nextstop.projection_versions
       WHERE id = $1 AND status IN ('active', 'retired')
         AND search_pruned_at IS NULL`,
      [id],
    );
    return result.rows[0];
  }

  private async candidates(
    projectionId: string,
    availabilitySnapshotIds: readonly string[],
    request: SearchRequest,
    cursor: CursorPayload | undefined,
    foodProjectionId: string | null,
    availabilityAsOf: number | undefined,
    useReportedGermanStatus: boolean,
    context:AvailabilityContext|undefined,
  ) {
    const origin = request.route.coordinates[0];
    if (origin === undefined) {
      throw new Error("Validated route did not contain an origin.");
    }
    const values = [
        projectionId,
        JSON.stringify(request.route),
        origin[0],
        origin[1],
        // Even a single EVSE can anchor a group or contribute to its joint minimum.
        request.criteria.nearPreferredOperators ? 1 : request.criteria.minimumChargingPoints,
        request.criteria.minimumPowerKW,
        request.criteria.distanceRangeMeters.maximum,
        cursor?.lowerBoundMeters ?? null,
        cursor?.parkId ?? null,
        pageSize + 1,
        availabilitySnapshotIds,
        foodProjectionId,
        request.criteria.foodChain ?? null,
        availabilityAsOf === undefined ? null : new Date(availabilityAsOf - availabilityLimits.maximumAgeSeconds * 1_000),
        availabilityAsOf === undefined ? null : new Date(availabilityAsOf),
        useReportedGermanStatus,
        request.criteria.nearPreferredOperators ? preferredOperatorKeys : null,
      ];
    if (this.mode === "static") {
      const result = await this.pool.query<CandidateRow>(staticCandidateQuery, values);
      return { rows: result.rows, anchors: [] };
    }
    const edits = context && await this.powerCorrections(context, values, request, cursor);
    if (!edits?.length) return {rows:(await this.pool.query<CandidateRow>(candidateQuery,values)).rows,anchors:[]};
    const result = await this.pool.query<CandidateRow>(adjustedQuery,[...values,JSON.stringify(edits)]);
    return {rows:result.rows,anchors:[...new Set(edits.map(e=>e.anchor))].sort()};
  }

  private async powerCorrections(context:AvailabilityContext, values:unknown[], request:SearchRequest, cursor?:CursorPayload) {
    if (cursor) {
      try { return await pinnedPower(this.pool,context,this.now()); }
      catch (error) {
        if (error instanceof InvalidAvailabilityContextError) throw new InvalidPaginationTokenError();
        throw error;
      }
    }
    if (!this.sites || !context.nonce) return [];
    const scope = values.slice(0,5);
    const banks = await this.pool.query<PowerReview>(reviewQuery,[
      ...scope,minimumPowerOptions[0],request.criteria.distanceRangeMeters.maximum,null,null,null,
      request.criteria.distanceRangeMeters.minimum,values[11],values[12],context.minimumPowerKW,
      JSON.stringify({operators:eroundOperatorNames}),availabilityLimits.maximumSiteRefreshesPerRead,values[16],
    ]);
    return reviewPower(this.pool,this.sites,context,banks.rows,this.now);
  }
}

// The segment from the opposite installation to this installation must cross the actual
// forward route exactly once, ending on its right (right-hand traffic in Germany).
// Parallel local roads, touch points and routes visiting both directions cannot prove a side.
function motorwayPin(side: string, label: "own" | "opposite"): string {
  return `ST_SetSRID(ST_MakePoint((${side}#>>'{${label},longitude}')::float8,
    (${side}#>>'{${label},latitude}')::float8),4326)`;
}

function motorwaySideOnRoute(side: string, route: string, target = motorwayPin(side,"own")): string {
  return `(${side} IS NULL OR EXISTS (SELECT FROM
    (SELECT ST_MakeLine(${motorwayPin(side,"opposite")},${target}) AS divider) axis
    WHERE ST_LineCrossingDirection(${route}::geometry,axis.divider)=1
      AND ST_GeometryType(ST_Intersection(${route}::geometry,axis.divider))='ST_Point'))`;
}

const candidateScope = `
WITH parameters AS (
  SELECT ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)::geography AS route,
         ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography AS origin
), eligible_base AS MATERIALIZED (
  SELECT 'park'::text AS candidate_kind,
         power.projection_id,
         power.park_id AS candidate_id,
         power.centroid,
         power.navigation_coordinate,
         power.charging_point_count,
         power.known_available_count,
         power.known_unavailable_count,
         power.unknown_count,
         power.last_live_observation_at,
         power.maximum_power_kw,
         power.operators,
         power.operator_charging_point_counts,
         park.motorway_side,
         park.motorway_side#>>'{own,name}' AS service_area_name,
         CASE WHEN park.motorway_side IS NOT NULL THEN jsonb_build_object(
           'latitude', park.motorway_side#>'{opposite,latitude}', 'longitude', park.motorway_side#>'{opposite,longitude}'
         ) END AS opposite_pin,
         park.source_summaries,
         park.data_updated_at,
         round(ST_Distance(
           power.navigation_coordinate,
           parameters.route
         ))::integer AS distance_from_route_meters,
         ceil(ST_Distance(
           power.navigation_coordinate,
           parameters.origin
         ))::integer AS straight_line_lower_bound_meters
  FROM nextstop.charging_park_power_projection AS power
  JOIN nextstop.charging_park_projection AS park
    ON park.projection_id = power.projection_id
   AND park.park_id = power.park_id
  CROSS JOIN parameters
  WHERE ($13::text IS NOT NULL OR $17::text[] IS NOT NULL)
    AND ${motorwaySideOnRoute("park.motorway_side", "parameters.route")}
    AND power.projection_id = $1
    AND power.minimum_power_kw = $6
    AND power.charging_point_count >= $5
    AND ST_DWithin(power.navigation_coordinate, parameters.route, 5000)
    AND ST_DWithin(power.navigation_coordinate, parameters.origin, $7)
  UNION ALL
  SELECT 'campus'::text AS candidate_kind,
         power.projection_id,
         power.campus_id AS candidate_id,
         power.centroid,
         power.navigation_coordinate,
         power.charging_point_count,
         power.known_available_count,
         power.known_unavailable_count,
         power.unknown_count,
         power.last_live_observation_at,
         power.maximum_power_kw,
         power.operators,
         power.operator_charging_point_counts,
         campus.motorway_side,
         campus.motorway_side#>>'{own,name}' AS service_area_name,
         CASE WHEN campus.motorway_side IS NOT NULL THEN jsonb_build_object(
           'latitude', campus.motorway_side#>'{opposite,latitude}', 'longitude', campus.motorway_side#>'{opposite,longitude}'
         ) END AS opposite_pin,
         campus.source_summaries,
         campus.data_updated_at,
         round(ST_Distance(
           power.navigation_coordinate,
           parameters.route
         ))::integer AS distance_from_route_meters,
         ceil(ST_Distance(
           power.navigation_coordinate,
           parameters.origin
         ))::integer AS straight_line_lower_bound_meters
  FROM nextstop.charging_campus_power_projection AS power
  JOIN nextstop.charging_campus_projection AS campus
    ON campus.projection_id = power.projection_id
   AND campus.campus_id = power.campus_id
  CROSS JOIN parameters
  WHERE $13::text IS NULL AND $17::text[] IS NULL
    AND ${motorwaySideOnRoute("campus.motorway_side", "parameters.route")}
    AND power.projection_id = $1
    AND power.minimum_power_kw = $6
    AND power.charging_point_count >= $5
    AND ST_DWithin(power.navigation_coordinate, parameters.route, 5000)
    AND ST_DWithin(power.navigation_coordinate, parameters.origin, $7)
), preferred_locations AS MATERIALIZED (
  -- Match the same power-qualified operator locations that the client will
  -- receive in locationLookups. An unrelated high-power neighbour or a second
  -- low-power address of this operator cannot supply the centre of a search.
  SELECT location.coordinate
  FROM eligible_base AS base
  JOIN nextstop.charging_park_location_memberships AS membership
    ON membership.projection_id = $1 AND membership.park_id = base.candidate_id
  JOIN nextstop.normalized_charging_locations AS location
    ON location.projection_id = $1 AND location.location_id = membership.location_id
   AND location.operator_name = ANY(base.operators)
  WHERE $17::text[] IS NOT NULL
    AND lower(regexp_replace(location.operator_name COLLATE "C", '[^A-Za-z0-9]', '', 'g')) = ANY($17)
    AND EXISTS (
      SELECT FROM nextstop.normalized_charging_points AS point
      WHERE point.projection_id = $1 AND point.location_id = location.location_id
        AND point.maximum_power_kw >= $6
    )
), nearby_parks AS (
  -- Probe the power projection's geography index from each qualifying pin.
  -- The semi-join below retains each eligible park once, even in overlapping
  -- radii and when its preferred neighbour is on a different results page.
  SELECT power.park_id
  FROM preferred_locations AS location
  JOIN nextstop.charging_park_power_projection AS power
    ON power.projection_id = $1 AND power.minimum_power_kw = $6
   AND ST_DWithin(power.navigation_coordinate, location.coordinate, ${preferredOperatorRadiusMeters})
), selected_candidates AS MATERIALIZED (
  SELECT base.*,
         food.osm_type AS food_osm_type,
         food.osm_id AS food_osm_id,
         food.chain AS food_chain,
         food.name AS food_name,
         food.coordinate AS food_coordinate,
         food.distance_meters AS food_distance_meters,
         food.opening_hours AS food_opening_hours,
         food.source_record_url AS food_source_record_url
  FROM eligible_base AS base
  LEFT JOIN LATERAL (
    SELECT poi.osm_type, poi.osm_id, poi.chain, poi.name, poi.coordinate,
           poi.opening_hours, poi.source_record_url,
           round(ST_Distance(
             poi.coordinate,
             base.navigation_coordinate
           ))::integer AS distance_meters
    FROM nextstop.charging_park_food_poi_matches AS match
    JOIN nextstop.food_poi_projection AS poi
      ON poi.projection_id = match.food_projection_id
     AND poi.osm_type = match.osm_type
     AND poi.osm_id = match.osm_id
    WHERE match.charging_projection_id = base.projection_id
      AND match.food_projection_id = $12::uuid
      AND match.park_id = base.candidate_id
      AND poi.chain = $13::text
      AND ${motorwaySideOnRoute("base.motorway_side", "(SELECT route FROM parameters)", "poi.coordinate::geometry")}
      AND ST_DWithin(
        poi.coordinate,
        base.navigation_coordinate,
        500
      )
    ORDER BY ST_Distance(poi.coordinate, base.navigation_coordinate),
             poi.osm_type, poi.osm_id
    LIMIT 1
  ) AS food ON base.candidate_kind = 'park' AND $13::text IS NOT NULL
  WHERE (base.candidate_kind = 'campus' OR food.osm_id IS NOT NULL
         OR ($17::text[] IS NOT NULL AND base.candidate_id IN (SELECT park_id FROM nearby_parks)))
    AND (
      $8::integer IS NULL
      OR (base.straight_line_lower_bound_meters, base.candidate_id) > ($8, $9::uuid)
    )
  ORDER BY base.straight_line_lower_bound_meters, base.candidate_id
  LIMIT $10
), selected_candidate_locations AS (
  SELECT candidate.projection_id,
         candidate.candidate_id,
         membership.location_id
  FROM selected_candidates AS candidate
  JOIN nextstop.charging_park_location_memberships AS membership
    ON candidate.candidate_kind = 'park'
   AND membership.projection_id = candidate.projection_id
   AND membership.park_id = candidate.candidate_id
  UNION ALL
  SELECT candidate.projection_id,
         candidate.candidate_id,
         park_location.location_id
  FROM selected_candidates AS candidate
  JOIN nextstop.charging_campus_park_memberships AS campus
    ON candidate.candidate_kind = 'campus'
   AND campus.projection_id = candidate.projection_id
   AND campus.campus_id = candidate.candidate_id
  JOIN nextstop.charging_park_location_memberships AS park_location
    ON park_location.projection_id = campus.projection_id
   AND park_location.park_id = campus.park_id
)`;
const reviewQuery = powerReviewQuery(candidateScope);
const liveMemberships = `eligible_point_memberships AS (
  SELECT candidate.projection_id,
         candidate.candidate_id,
         point.location_id,
         point.charging_point_id,
         ${germanReadingKeySQL} AS provider_evse_key,
         point.source_reference->>'confirmedAlternateCableKey' AS alternate_cable_key,
         ${confirmedAlternateQualifiesSQL("$6")} AS alternate_qualifies,
         CASE WHEN cardinality($11::uuid[]) > 0 THEN ${pointLiveProvidersSQL("$15","snap.id=ANY($11::uuid[])")}
           ELSE ARRAY[]::text[] END AS live_provider_ids,
         CASE
           WHEN point.canonical_evse_identity IS NULL
             THEN 'source:' || COALESCE(point.provider_id, 'legacy') || ':'
               || point.charging_point_id::text
           WHEN EXISTS (
             SELECT 1
             FROM nextstop.projection_conflicts AS conflict
             WHERE conflict.projection_id = point.projection_id
               AND conflict.canonical_evse_identity = point.canonical_evse_identity
               AND conflict.resolution = 'kept_distinct'
           )
             THEN 'point:' || point.charging_point_id::text
           ELSE 'canonical:' || point.canonical_evse_identity
         END AS evse_key
  FROM selected_candidate_locations AS candidate
  JOIN nextstop.normalized_charging_points AS point
    ON point.projection_id = candidate.projection_id
   AND point.location_id = candidate.location_id
  WHERE point.maximum_power_kw >= $6
)`;

const locationLookups = `location_lookup_aggregates AS (
  SELECT eligible.candidate_id,
         -- Restrict the check to the same power-qualified locations as the Apple lookups.
         -- An unmarked neighbour must never inherit a motorway restriction from a mixed group.
         bool_and(location.source_reference @> '{"providerId":"${bundesnetzagenturDescriptor.id}","motorwayServiceArea":true}'::jsonb)
           AS motorway_service_area,
         jsonb_agg(
           jsonb_build_object(
             'id', location.location_id,
             'operatorName', location.operator_name,
             'coordinate', jsonb_build_object(
               'latitude', ST_Y(location.coordinate::geometry),
               'longitude', ST_X(location.coordinate::geometry)
             ),
             'address', jsonb_strip_nulls(jsonb_build_object(
               'street', location.address->>'street',
               'houseNumber', location.address->>'houseNumber',
               'postalCode', location.address->>'postalCode',
               'city', location.address->>'city'
             ))
           )
           ORDER BY location.operator_name, location.location_id
         ) AS location_lookups
  FROM (
    SELECT DISTINCT projection_id, candidate_id, location_id
    FROM eligible_point_memberships
  ) AS eligible
  JOIN selected_candidates AS candidate
    ON candidate.projection_id = eligible.projection_id
   AND candidate.candidate_id = eligible.candidate_id
  JOIN nextstop.normalized_charging_locations AS location
    ON location.projection_id = eligible.projection_id
   AND location.location_id = eligible.location_id
   AND location.operator_name = ANY(candidate.operators)
  GROUP BY eligible.candidate_id
)`;

const liveAvailability = `live_point_states AS (
  SELECT candidate.candidate_id,
         membership.evse_key,
         CASE
           ${sharedCableStateSQL("membership.alternate_cable_key IS NOT NULL","cable.key",
             "cable.key=membership.provider_evse_key OR membership.alternate_qualifies")}
           WHEN bool_or(observation.availability_state = 'unknown')
             OR count(DISTINCT observation.availability_state) > 1
             THEN 'unknown'
           ELSE min(observation.availability_state)
         END AS availability_state,
         min(observation.observed_at) FILTER (
           WHERE observation.availability_state <> 'unknown'
         ) AS observed_at,
         bool_or(observation.provider_id <> 'ich_tanke_strom') AS has_german_state,
         min(observation.observed_at) FILTER (WHERE observation.provider_id = 'ich_tanke_strom') AS swiss_observed_at
  FROM selected_candidates AS candidate
  JOIN eligible_point_memberships AS membership USING (candidate_id)
  CROSS JOIN LATERAL (VALUES (membership.provider_evse_key), (membership.alternate_cable_key)) cable(key)
  JOIN nextstop.availability_observations AS observation
    ON observation.snapshot_id = ANY($11::uuid[])
   AND observation.provider_id = ANY(membership.live_provider_ids)
   AND observation.provider_evse_key = cable.key
   AND ($14::timestamptz IS NULL OR (observation.observed_at <= $15::timestamptz
     AND (observation.observed_at >= $14 OR ($16::boolean AND observation.provider_id <> 'ich_tanke_strom'))))
  WHERE cardinality($11::uuid[]) > 0
  GROUP BY candidate.candidate_id, membership.evse_key
), live_aggregates AS (
  SELECT candidate_id,
         count(*) FILTER (WHERE availability_state = 'available')::integer
           AS known_available_count,
         count(*) FILTER (
           WHERE availability_state IN ('occupied', 'out_of_service', 'reserved')
         )::integer AS known_unavailable_count,
         min(observed_at) FILTER (WHERE availability_state <> 'unknown') AS last_live_observation_at,
         bool_or(has_german_state) FILTER (WHERE availability_state <> 'unknown') AS has_german_state,
         min(swiss_observed_at) FILTER (WHERE availability_state <> 'unknown') AS swiss_observed_at
  FROM live_point_states
  GROUP BY candidate_id
), availability AS (
  SELECT candidate.*, live.has_german_state, live.swiss_observed_at,
         CASE WHEN cardinality($11::uuid[]) = 0
           THEN candidate.known_available_count
           ELSE coalesce(live.known_available_count, 0)
         END AS resolved_known_available_count,
         CASE WHEN cardinality($11::uuid[]) = 0
           THEN candidate.known_unavailable_count
           ELSE coalesce(live.known_unavailable_count, 0)
         END AS resolved_known_unavailable_count,
         CASE WHEN cardinality($11::uuid[]) = 0
           THEN candidate.unknown_count
           ELSE candidate.charging_point_count
             - coalesce(live.known_available_count, 0)
             - coalesce(live.known_unavailable_count, 0)
         END AS resolved_unknown_count,
         CASE WHEN cardinality($11::uuid[]) = 0
           THEN candidate.last_live_observation_at
           ELSE live.last_live_observation_at
         END AS resolved_last_live_observation_at
  FROM selected_candidates AS candidate
  LEFT JOIN live_aggregates AS live USING (candidate_id)
)`;

const candidateColumns = `
SELECT candidate_id AS id,
       coalesce(service_area_name, CASE cardinality(operators)
         WHEN 1 THEN operators[1]
         WHEN 2 THEN operators[1] || ' & ' || operators[2]
         ELSE operators[1] || ' + ' || (cardinality(operators) - 1)::text
       END) AS name,
       opposite_pin AS "oppositeServiceAreaCoordinate",
       (motorway_side IS NULL AND lookup.motorway_service_area) AS "isMotorwayServiceArea",
       ST_Y(centroid::geometry) AS "centroidLatitude",
       ST_X(centroid::geometry) AS "centroidLongitude",
       ST_Y(navigation_coordinate::geometry) AS "navigationLatitude",
       ST_X(navigation_coordinate::geometry) AS "navigationLongitude",
       distance_from_route_meters AS "distanceFromRouteMeters",
       straight_line_lower_bound_meters AS "straightLineLowerBoundMeters",
       charging_point_count AS "chargingPoints",
       resolved_known_available_count AS "knownAvailable",
       resolved_known_unavailable_count AS "knownUnavailable",
       resolved_unknown_count AS unknown,
       resolved_unknown_count = 0 AS "availabilityComplete",
       resolved_last_live_observation_at AS "lastLiveObservationAt",
       has_german_state AS "hasReportedGermanState", swiss_observed_at AS "swissObservedAt",
       maximum_power_kw AS "maximumPowerKW",
       operators,
       operator_charging_point_counts AS "operatorChargingPoints",
       lookup.location_lookups AS "locationLookups",
       source_summaries AS sources,
       data_updated_at AS "dataUpdatedAt",
       food_osm_type AS "foodOSMType",
       food_osm_id::text AS "foodOSMId",
       food_chain AS "foodChain",
       food_name AS "foodName",
       ST_Y(food_coordinate::geometry) AS "foodLatitude",
       ST_X(food_coordinate::geometry) AS "foodLongitude",
       food_distance_meters AS "foodDistanceMeters",
       food_opening_hours AS "foodOpeningHours",
       food_source_record_url AS "foodSourceRecordURL"
FROM availability
JOIN location_lookup_aggregates AS lookup USING (candidate_id)
ORDER BY straight_line_lower_bound_meters ASC, candidate_id ASC
`;

// Reuse the corridor, park, food and Apple lookup predicates. The static
// query never reads live observations, even if a prior deployment left fresh
// reports or the power projection includes historical counts. Bind the same
// parameters as legacy searches and require empty snapshot inputs.
const staticCandidateQuery = `${candidateScope}, eligible_point_memberships AS (
  SELECT candidate.projection_id, candidate.candidate_id, candidate.location_id
  FROM selected_candidate_locations AS candidate
  JOIN nextstop.normalized_charging_points AS point
    ON point.projection_id = candidate.projection_id
   AND point.location_id = candidate.location_id
  WHERE point.maximum_power_kw >= $6
), ${locationLookups}, availability AS (
  SELECT candidate.*, false AS has_german_state, NULL::timestamptz AS swiss_observed_at,
         0 AS resolved_known_available_count, 0 AS resolved_known_unavailable_count,
         candidate.charging_point_count AS resolved_unknown_count,
         NULL::timestamptz AS resolved_last_live_observation_at
  FROM selected_candidates AS candidate
  WHERE cardinality($11::uuid[]) = 0 AND $14::timestamptz IS NULL
    AND $15::timestamptz IS NULL AND NOT $16::boolean
)
${candidateColumns}`;

const candidateQuery = `${candidateScope}, ${liveMemberships}, ${locationLookups}, ${liveAvailability}
${candidateColumns}`;
const adjustedQuery = withLivePowerProjection(candidateQuery);

// Do not accept a cursor from another search that qualified different
// outlets for the same route. Keep legacy cursors byte-compatible.
function cursorFingerprint(snapshot:SnapshotPayload) {
  return snapshot.powerAnchors ? createHash("sha256").update(JSON.stringify([
    snapshot.requestFingerprint,snapshot.availabilityNonce,snapshot.powerAnchors,
  ])).digest("hex") : snapshot.requestFingerprint;
}

function resolvePage(
  request: SearchRequest,
  requestFingerprint: string,
  pagination: SignedPaginationCodec,
): Readonly<{ snapshot?: SnapshotPayload; cursor?: CursorPayload }> {
  const snapshotToken = request.page?.snapshotToken;
  const cursorToken = request.page?.cursor;
  if (snapshotToken === undefined && cursorToken === undefined) {
    return {};
  }
  if (snapshotToken === undefined || cursorToken === undefined) {
    throw new InvalidPaginationTokenError();
  }
  const snapshot = pagination.decodeSnapshot(snapshotToken);
  const cursor = pagination.decodeCursor(cursorToken);
  if (
    snapshot.requestFingerprint !== requestFingerprint ||
    cursor.requestFingerprint !== cursorFingerprint(snapshot) ||
    snapshot.projectionId !== cursor.projectionId ||
    snapshot.foodProjectionId !== cursor.foodProjectionId ||
    !sameStrings(
      snapshot.availabilitySnapshotIds,
      cursor.availabilitySnapshotIds,
    )
  ) {
    throw new InvalidPaginationTokenError();
  }
  return { snapshot, cursor };
}

function fingerprintRequest(request: SearchRequest, staticOnly: boolean): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...(staticOnly ? { inventory: "static" } : {}),
        route: {
          type: "LineString",
          coordinates: request.route.coordinates,
        },
        criteria: {
          distanceRangeMeters: {
            minimum: request.criteria.distanceRangeMeters.minimum,
            maximum: request.criteria.distanceRangeMeters.maximum,
          },
          minimumChargingPoints: request.criteria.minimumChargingPoints,
          minimumPowerKW: request.criteria.minimumPowerKW,
          foodChain: request.criteria.foodChain ?? null,
          // Keep the existing fingerprint for legacy and explicitly disabled searches.
          ...(request.criteria.nearPreferredOperators ? { nearPreferredOperators: true } : {}),
        },
      }),
    )
    .digest("hex");
}

function mapCandidate(
  row: CandidateRow,
  availabilitySnapshots: readonly AvailabilitySnapshotRow[],
  snapshot: SnapshotPayload,
): ChargingParkCandidate {
  const liveObservedByProvider = new Map(
    availabilitySnapshots.map(({ providerId, observedAt }) => [
      providerId,
      observedAt.toISOString(),
    ]),
  );
  let validUntil: string | undefined;
  if (row.hasReportedGermanState && snapshot.germanStatusPolicy === "lastReported" && snapshot.availabilityAsOf !== undefined) {
    let expiry = snapshot.availabilityAsOf + availabilityLimits.contextLifetimeSeconds * 1_000;
    if (row.swissObservedAt) {
      const swissSnapshot = availabilitySnapshots.find(source => source.providerId === "ich_tanke_strom");
      const swissTime = Math.min(row.swissObservedAt.getTime(), swissSnapshot?.observedAt.getTime() ?? Infinity);
      expiry = Math.min(expiry, swissTime + availabilityLimits.maximumAgeSeconds * 1_000);
    }
    validUntil = new Date(expiry).toISOString();
  }
  return {
    id: row.id,
    name: row.name,
    coordinate: {
      latitude: row.centroidLatitude,
      longitude: row.centroidLongitude,
    },
    navigationCoordinate: {
      latitude: row.navigationLatitude,
      longitude: row.navigationLongitude,
    },
    ...(row.oppositeServiceAreaCoordinate && { oppositeServiceAreaCoordinate: row.oppositeServiceAreaCoordinate }),
    ...(row.isMotorwayServiceArea && { isMotorwayServiceArea: true as const }),
    distanceFromRouteMeters: row.distanceFromRouteMeters,
    straightLineLowerBoundMeters: row.straightLineLowerBoundMeters,
    chargingPoints: row.chargingPoints,
    availability: {
      knownAvailable: row.knownAvailable,
      knownUnavailable: row.knownUnavailable,
      unknown: row.unknown,
      total: row.chargingPoints,
      complete: row.availabilityComplete,
      observedAt: row.lastLiveObservationAt?.toISOString() ?? null,
      ...(validUntil === undefined ? {} : { validUntil }),
    },
    maximumPowerKW: row.maximumPowerKW,
    operators: row.operators,
    operatorChargingPoints: row.operatorChargingPoints,
    locationLookups: row.locationLookups,
    sources: row.sources.map((source) => {
      const liveObservedAt = liveObservedByProvider.get(source.id);
      return liveObservedAt === undefined ? source : { ...source, liveObservedAt };
    }),
    dataUpdatedAt: row.dataUpdatedAt.toISOString(),
    foodPOI:
      row.foodOSMType === null ||
      row.foodOSMId === null ||
      row.foodChain === null ||
      row.foodName === null ||
      row.foodLatitude === null ||
      row.foodLongitude === null ||
      row.foodDistanceMeters === null ||
      row.foodSourceRecordURL === null
        ? null
        : {
            id: `osm:${row.foodOSMType}:${row.foodOSMId}`,
            chain: row.foodChain,
            name: row.foodName,
            coordinate: {
              latitude: row.foodLatitude,
              longitude: row.foodLongitude,
            },
            distanceFromChargingParkMeters: row.foodDistanceMeters,
            openingHours: row.foodOpeningHours,
            sourceRecordURL: row.foodSourceRecordURL,
          },
  };
}

function expectedLiveProviders(projection: ProjectionRow): string[] {
  const providers: string[] = [];
  if (projection.activeSources.includes(ichTankeStromDescriptor.id)) providers.push(ichTankeStromDescriptor.id);
  if (projection.activeSources.includes(bundesnetzagenturDescriptor.id)) providers.push(...germanLiveProviderIds);
  return providers;
}

function mapCoverage(
  projection: ProjectionRow,
  availabilitySnapshots: readonly AvailabilitySnapshotRow[],
  includeLiveCoverage = true,
): Coverage {
  const missingLiveProviders = includeLiveCoverage
    ? expectedLiveProviders(projection).filter((provider) => !availabilitySnapshots.some(({ providerId }) => providerId === provider))
    : [];
  const status =
    projection.coverageStatus === "stale"
      ? "stale"
      : missingLiveProviders.length > 0
        ? "degraded"
        : projection.coverageStatus;
  return {
    status,
    activeSources: projection.activeSources,
    unavailableSources: [
      ...new Set([
        ...projection.unavailableSources,
        ...missingLiveProviders.map((provider) => `${provider}:live`),
      ]),
    ].toSorted(),
    projectionUpdatedAt: projection.publishedAt.toISOString(),
  };
}

function sameStrings(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((value, index) => value === second[index]);
}
