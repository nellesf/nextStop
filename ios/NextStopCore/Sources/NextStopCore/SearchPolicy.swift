import Foundation

public struct ChargingParkSearchPolicy: Sendable {
  public init() {}

  public func selectResults(
    from candidates: [EnrichedChargingParkCandidate],
    criteria: RideCriteria,
    now: Date = Date()
  ) -> [RouteSearchResult] {
    let ranked = rankedResults(from: candidates, criteria: criteria)
    guard criteria.minimumAvailableChargingPoints != nil else {
      return Array(ranked.prefix(SearchConfiguration.maximumResultCount))
    }
    if criteria.nearPreferredOperators {
      return Array(
        ranked.filter {
          meetsPreferredStopMinimum($0, criteria: criteria, availability: nil, now: now)
        }.prefix(SearchConfiguration.maximumResultCount))
    }
    let checked = ranked.compactMap { result in
      restrictToOperators(
        result, operatorNames: Set(result.operatorChargingPoints.map(\.name)),
        criteria: criteria, now: now)
    }
    return Array(checked.sorted(by: Self.precedes).prefix(SearchConfiguration.maximumResultCount))
  }

  public static func precedes(_ lhs: RouteSearchResult, _ rhs: RouteSearchResult) -> Bool {
    if lhs.candidate.actualDrivingDistance == rhs.candidate.actualDrivingDistance {
      return lhs.id.uuidString < rhs.id.uuidString
    }
    return lhs.candidate.actualDrivingDistance < rhs.candidate.actualDrivingDistance
  }

  /// All qualified results, before application-level place confirmation and the final limit.
  public func rankedResults(
    from candidates: [EnrichedChargingParkCandidate],
    criteria: RideCriteria, deferCountMinimum: Bool = false
  ) -> [RouteSearchResult] {
    if criteria.nearPreferredOperators {
      return preferredStops(
        from: candidates, criteria: criteria, deferCountMinimum: deferCountMinimum)
    }
    let matchingResults = candidates.compactMap { candidate in
      evaluate(candidate, criteria: criteria, deferCountMinimum: deferCountMinimum)
    }

    return groupByRestaurant(matchingResults, criteria: criteria).sorted(by: Self.precedes)
  }

  /// Restricts an already qualified result without changing its park boundaries or route evidence.
  /// For campuses and restaurant results the minimum applies to each original member.
  /// Use confirmedPreferredStops for provider groups, which may split on confirmation.
  public func restrictToOperators(
    _ result: RouteSearchResult,
    operatorNames: Set<String>,
    criteria: RideCriteria,
    availability: [UUID: ParkAvailability]? = nil,
    candidateIDs: Set<UUID>? = nil,
    deferCountMinimum: Bool = false,
    now: Date = Date()
  ) -> RouteSearchResult? {
    // Preserve the original operator set as the request key, including a verified zero.
    let confirmedNames = operatorNames.intersection(
      result.eligibleOperatorNames ?? Set(result.operatorChargingPoints.map(\.name)))
    let retainedCandidates = result.candidates.filter { candidate in
      guard candidateIDs?.contains(candidate.id) ?? true else { return false }
      let confirmedCount = candidate.park.operatorChargingPoints
        .filter { confirmedNames.contains($0.name) }
        .reduce(0) { $0 + result.chargingPointCount(for: $1, in: candidate.id) }
      if deferCountMinimum { return confirmedCount > 0 }
      guard confirmedCount >= criteria.minimumChargingPoints.rawValue else { return false }
      guard let minimum = criteria.minimumAvailableChargingPoints else { return true }
      // A demand response covers the selected operators. On older servers the park-wide
      // count only bounds how many of the confirmed EVSEs could still be available.
      let reading = availability == nil ? candidate.park.availability : availability?[candidate.id]
      let possible: Int
      if let reading, reading.isCurrent(at: now),
        availability == nil || reading.totalCount == confirmedCount
      {
        possible = min(confirmedCount, reading.knownAvailableCount + reading.unknownCount)
      } else {
        possible = confirmedCount
      }
      return possible >= minimum.rawValue
    }.sorted { lhs, rhs in
      if lhs.actualDrivingDistance == rhs.actualDrivingDistance {
        return lhs.id.uuidString < rhs.id.uuidString
      }
      return lhs.actualDrivingDistance < rhs.actualDrivingDistance
    }
    guard let primary = retainedCandidates.first else {
      return nil
    }

    let matchingFoodPOI: FoodPOI?
    if let originalFoodPOI = result.matchingFoodPOI {
      // The restaurant stays the same; its distance belongs to the new representative park.
      guard
        let primaryFoodPOI = primary.foodPOIs.first(where: {
          $0.id == originalFoodPOI.id
            && $0.chain == originalFoodPOI.chain
            && $0.distanceFromPark <= SearchConfiguration.maximumFoodDistance
        })
      else {
        return nil
      }
      matchingFoodPOI = primaryFoodPOI
    } else {
      matchingFoodPOI = nil
    }
    let retainedNames = confirmedNames.intersection(
      retainedCandidates.flatMap(\.park.operatorChargingPoints).map(\.name)
    )
    return RouteSearchResult(
      candidate: primary,
      relatedCandidates: Array(retainedCandidates.dropFirst()),
      matchingFoodPOI: matchingFoodPOI,
      eligibleOperatorNames: retainedNames,
      placeLookupCandidates: result.placeLookupCandidates
    ).applyingVerifiedTotals(result.verifiedTotals ?? [:])
  }

  private func groupByRestaurant(
    _ results: [RouteSearchResult],
    criteria: RideCriteria
  ) -> [RouteSearchResult] {
    guard criteria.foodChain != nil else {
      return results
    }

    let groupedResults = Dictionary(grouping: results) { result in
      result.matchingFoodPOI?.id ?? "park:\(result.id.uuidString)"
    }
    return groupedResults.values.compactMap { group in
      let sortedGroup = group.sorted { lhs, rhs in
        if lhs.candidate.actualDrivingDistance == rhs.candidate.actualDrivingDistance {
          return lhs.id.uuidString < rhs.id.uuidString
        }
        return lhs.candidate.actualDrivingDistance < rhs.candidate.actualDrivingDistance
      }
      guard let primary = sortedGroup.first else {
        return nil
      }
      return RouteSearchResult(
        candidate: primary.candidate,
        relatedCandidates: sortedGroup.dropFirst().map(\.candidate),
        matchingFoodPOI: primary.matchingFoodPOI
      )
    }
  }

  private func evaluate(
    _ candidate: EnrichedChargingParkCandidate,
    criteria: RideCriteria, deferCountMinimum: Bool
  ) -> RouteSearchResult? {
    guard candidate.distanceFromRoute <= SearchConfiguration.maximumDistanceFromRoute,
      criteria.distanceRange.range.contains(candidate.actualDrivingDistance),
      deferCountMinimum
        || candidate.park.chargingPointCount >= criteria.minimumChargingPoints.rawValue,
      candidate.park.maximumPower.value >= criteria.minimumPower.rawValue
    else {
      return nil
    }

    let matchingFoodPOI: FoodPOI?
    if let requiredFoodChain = criteria.foodChain {
      matchingFoodPOI = candidate.foodPOIs
        .filter {
          $0.chain == requiredFoodChain
            && $0.distanceFromPark <= SearchConfiguration.maximumFoodDistance
        }
        .min { lhs, rhs in
          if lhs.distanceFromPark == rhs.distanceFromPark {
            return lhs.id < rhs.id
          }
          return lhs.distanceFromPark < rhs.distanceFromPark
        }

      guard matchingFoodPOI != nil else {
        return nil
      }
    } else {
      matchingFoodPOI = nil
    }

    return RouteSearchResult(
      candidate: candidate,
      matchingFoodPOI: matchingFoodPOI
    )
  }
}
