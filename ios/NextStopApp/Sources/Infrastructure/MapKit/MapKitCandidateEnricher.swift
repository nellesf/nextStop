import Foundation
import NextStopCore

extension RouteSearchResult {
  var applePlaceGroupID: String {
    matchingFoodPOI.map { "restaurant:\($0.id)" } ?? "park:\(id.uuidString)"
  }
}

extension AppleChargingPlaceResultGroup {
  init(result: RouteSearchResult) {
    let parks = result.placeLookupCandidates.map(\.park)
    var seenOperators = Set<String>()
    var operatorsInMultipleParks = Set<String>()
    for park in parks {
      for summary in park.operatorChargingPoints {
        if !seenOperators.insert(summary.name).inserted {
          operatorsInMultipleParks.insert(summary.name)
        }
      }
    }

    self.init(
      id: result.applePlaceGroupID,
      kind: result.matchingFoodPOI == nil ? .noFoodCampus : .restaurant,
      evidenceLocations: result.locationLookups,
      searchCoordinates: parks.map(\.navigationCoordinate),
      restaurantCoordinate: result.matchingFoodPOI?.coordinate,
      operatorsInMultipleParks: operatorsInMultipleParks
    )
  }
}

@MainActor
final class AppleChargingResultChecker: ChargingResultChecking {
  private let placeChecker: any AppleChargingPlaceChecking

  init(placeChecker: any AppleChargingPlaceChecking) {
    self.placeChecker = placeChecker
  }

  func beginSearch() {
    placeChecker.resetChargingPlaceChecks()
  }

  func confirmedOperatorNames(in result: RouteSearchResult) async throws -> Set<String> {
    let group = AppleChargingPlaceResultGroup(result: result)
    var confirmed = Set<String>()
    var placeIDs: [String: String] = [:]
    // Bound Apple request concurrency to one; do not fan out across operators.
    for summary in result.operatorChargingPoints {
      try Task.checkCancellation()
      guard let park = result.representativePark(for: summary.name) else { continue }
      let relatedLocations =
        result.matchingFoodPOI != nil
        ? AppleChargingPlaceLookupScope.restaurantGroupLocations(
          candidateLocations: result.locationLookups,
          operatorName: summary.name
        )
        : AppleChargingPlaceLookupScope.relatedLocations(
          primaryLocations: park.locationLookups,
          candidateLocations: result.locationLookups,
          operatorName: summary.name
        )
      let item = try await placeChecker.checkChargingPlace(
        park: park,
        operatorName: summary.name,
        relatedLocations: relatedLocations,
        resultGroup: group
      )
      try Task.checkCancellation()
      if let item {
        confirmed.insert(summary.name)
        placeIDs[summary.name] = item.identifier?.rawValue
      }
    }
    if let disputed = AppleChargingSiteNavigationPolicy.conflictingReviewedOperator(
      sitePlaceIDsByOperator: placeIDs, confirmedOperators: confirmed, group: group
    ) {
      confirmed.remove(disputed)
    }
    return confirmed
  }
}

@MainActor
final class MapKitCandidateEnricher: CandidateEnriching {
  private let distanceProvider: any DrivingDistanceProviding
  private var cache: [CacheKey: Meters] = [:]

  init(distanceProvider: any DrivingDistanceProviding) {
    self.distanceProvider = distanceProvider
  }

  func enrich(
    candidate: BackendCandidate,
    origin: Coordinate,
    criteria: RideCriteria
  ) async throws -> EnrichedChargingParkCandidate {
    let cacheKey = CacheKey(
      candidateID: candidate.id,
      origin: origin,
      navigationCoordinate: candidate.park.navigationCoordinate
    )
    let actualDrivingDistance: Meters
    if let cached = cache[cacheKey] {
      actualDrivingDistance = cached
    } else {
      do {
        actualDrivingDistance = try await distanceProvider.automobileDrivingDistance(
          from: origin,
          to: candidate.park.navigationCoordinate
        )
      } catch is CancellationError {
        throw CancellationError()
      } catch let error as DirectionsThrottled {
        throw error
      } catch {
        throw CandidateEnrichmentError.drivingRouteUnavailable
      }
      cache[cacheKey] = actualDrivingDistance
    }
    return EnrichedChargingParkCandidate(
      park: candidate.park,
      distanceFromRoute: candidate.distanceFromRoute,
      actualDrivingDistance: actualDrivingDistance,
      foodPOIs: criteria.foodChain == nil ? [] : candidate.foodPOIs
    )
  }

  private struct CacheKey: Hashable {
    let candidateID: UUID
    let origin: Coordinate
    let navigationCoordinate: Coordinate
  }
}
