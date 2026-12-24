import Foundation
import XCTest

@testable import NextStopCore

final class SearchPolicyTests: XCTestCase {
  private let policy = ChargingParkSearchPolicy()

  func testRouteCorridorUsesInclusiveFiveKilometerBoundary() throws {
    let inside = try makeCandidate(name: "inside", drivingKilometers: 60, routeMeters: 5_000)
    let outside = try makeCandidate(name: "outside", drivingKilometers: 61, routeMeters: 5_001)

    let results = policy.selectResults(
      from: [outside, inside],
      criteria: SearchConfiguration.defaultCriteria
    )

    XCTAssertEqual(results.map(\.candidate.park.name), ["inside"])
  }

  func testDistanceRangeRankingAndMaximumFiveMatchSpecification() throws {
    let distances = [78, 112, 124, 139, 145, 147]
    let candidates = try distances.map {
      try makeCandidate(name: "\($0)", drivingKilometers: $0)
    }
    let criteria = RideCriteria(
      distanceRange: .kilometers100To150,
      minimumChargingPoints: .four,
      minimumPower: .oneHundred,
      foodChain: nil
    )

    let results = policy.selectResults(from: Array(candidates.reversed()), criteria: criteria)

    XCTAssertEqual(
      results.map(\.candidate.actualDrivingDistance.value),
      [112_000, 124_000, 139_000, 145_000, 147_000]
    )
  }

  func testAvailabilityIsInformationalAndNeverExcludesPark() throws {
    let availability = try ParkAvailability(
      knownAvailableCount: 0,
      knownUnavailableCount: 8,
      unknownCount: 0,
      totalCount: 8
    )
    let candidate = try makeCandidate(
      name: "unknown",
      drivingKilometers: 60,
      chargingPoints: 8,
      availability: availability
    )
    let results = policy.selectResults(
      from: [candidate],
      criteria: SearchConfiguration.defaultCriteria
    )

    XCTAssertEqual(results.count, 1)
  }

  func testChargingPointAndPowerFilters() throws {
    let tooSmall = try makeCandidate(
      name: "small",
      drivingKilometers: 60,
      chargingPoints: 2,
      maximumPower: 350
    )
    let tooSlow = try makeCandidate(
      name: "slow",
      drivingKilometers: 61,
      chargingPoints: 8,
      maximumPower: 50
    )
    let matching = try makeCandidate(
      name: "matching",
      drivingKilometers: 62,
      chargingPoints: 8,
      maximumPower: 150
    )
    let criteria = RideCriteria(
      distanceRange: .kilometers50To100,
      minimumChargingPoints: .eight,
      minimumPower: .oneHundredFifty,
      foodChain: nil
    )

    let results = policy.selectResults(
      from: [tooSmall, tooSlow, matching],
      criteria: criteria
    )

    XCTAssertEqual(results.map(\.candidate.park.name), ["matching"])
  }

  func testFoodFilterUsesInclusiveRadiusAndIgnoresOpeningStatus() throws {
    let atBoundary = try makeFoodPOI(
      id: "boundary",
      chain: .mcdonalds,
      meters: 500,
      openingStatus: .closed
    )
    let outside = try makeFoodPOI(
      id: "outside",
      chain: .mcdonalds,
      meters: 501,
      openingStatus: .open
    )
    let matching = try makeCandidate(
      name: "matching",
      drivingKilometers: 60,
      foodPOIs: [outside, atBoundary]
    )
    let noMatch = try makeCandidate(
      name: "no-match",
      drivingKilometers: 61,
      foodPOIs: [outside]
    )
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds

    let results = policy.selectResults(from: [noMatch, matching], criteria: criteria)

    XCTAssertEqual(results.map(\.candidate.park.name), ["matching"])
    XCTAssertEqual(results.first?.matchingFoodPOI?.id, "boundary")
    XCTAssertEqual(results.first?.matchingFoodPOI?.openingStatus, .closed)
  }

  func testFoodSearchReturnsOneAggregatedResultPerRestaurant() throws {
    let firstRestaurant = try makeFoodPOI(
      id: "restaurant-a",
      chain: .mcdonalds,
      meters: 100,
      openingStatus: .unknown
    )
    let sameRestaurantFromAnotherPark = try makeFoodPOI(
      id: "restaurant-a",
      chain: .mcdonalds,
      meters: 200,
      openingStatus: .unknown
    )
    let secondRestaurant = try makeFoodPOI(
      id: "restaurant-b",
      chain: .mcdonalds,
      meters: 150,
      openingStatus: .unknown
    )
    let firstPark = try makeCandidate(
      name: "first-park",
      drivingKilometers: 60,
      operatorName: "HomE of Mobility GmbH",
      foodPOIs: [firstRestaurant]
    )
    let secondPark = try makeCandidate(
      name: "second-park",
      drivingKilometers: 61,
      operatorName: "HomE of Mobility GmbH",
      foodPOIs: [sameRestaurantFromAnotherPark]
    )
    let thirdPark = try makeCandidate(
      name: "third-park",
      drivingKilometers: 70,
      foodPOIs: [secondRestaurant]
    )
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds

    let results = policy.selectResults(
      from: [thirdPark, secondPark, firstPark],
      criteria: criteria
    )

    XCTAssertEqual(results.count, 2)
    XCTAssertEqual(results.map(\.matchingFoodPOI?.id), ["restaurant-a", "restaurant-b"])
    XCTAssertEqual(results[0].candidates.map(\.park.name), ["first-park", "second-park"])
    XCTAssertEqual(results[0].chargingPointCount, 8)
    XCTAssertEqual(results[0].operatorChargingPoints.count, 1)
    XCTAssertEqual(results[0].operatorChargingPoints.first?.name, "HomE of Mobility GmbH")
    XCTAssertEqual(results[0].operatorChargingPoints.first?.chargingPointCount, 8)
  }

  func testRankingUsesOnlyActualDrivingDistance() throws {
    let closer = try makeCandidate(
      name: "closer",
      drivingKilometers: 60,
      chargingPoints: 4,
      maximumPower: 100
    )
    let fartherWithSurplus = try makeCandidate(
      name: "farther",
      drivingKilometers: 70,
      chargingPoints: 20,
      maximumPower: 400
    )

    let results = policy.selectResults(
      from: [fartherWithSurplus, closer],
      criteria: SearchConfiguration.defaultCriteria
    )

    XCTAssertEqual(results.map(\.candidate.park.name), ["closer", "farther"])
  }

  func testAvailableMinimumCountsUnknownAndExpiresOldInlineStatuses() throws {
    let now = Date(timeIntervalSince1970: 1_000)
    let full = try makeCandidate(
      name: "full", drivingKilometers: 51,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 3, unknownCount: 1, totalCount: 4,
        lastLiveObservationAt: now))
    let partial = try makeCandidate(
      name: "partial", drivingKilometers: 52,
      availability: ParkAvailability(
        knownAvailableCount: 1, knownUnavailableCount: 2, unknownCount: 1, totalCount: 4,
        lastLiveObservationAt: now))
    var criteria = SearchConfiguration.defaultCriteria
    criteria.minimumAvailableChargingPoints = .two
    XCTAssertEqual(
      policy.selectResults(from: [full, partial], criteria: criteria, now: now).map(\.id),
      [partial.id])
    XCTAssertEqual(
      policy.selectResults(
        from: [full, partial], criteria: criteria,
        now: now.addingTimeInterval(301)
      ).map(\.id), [full.id, partial.id])
  }

  func testReportedStateFiltersOnlyFromObservationUntilExplicitDeadline() throws {
    let now = Date(timeIntervalSince1970: 1_000_000)
    let observed = now.addingTimeInterval(-86_400)
    let deadline = now.addingTimeInterval(2_000)
    let park = try makeCandidate(
      name: "full", drivingKilometers: 51,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 3, unknownCount: 1, totalCount: 4,
        lastLiveObservationAt: observed, validUntil: deadline))
    var criteria = SearchConfiguration.defaultCriteria
    criteria.minimumAvailableChargingPoints = .two
    XCTAssertTrue(policy.selectResults(from: [park], criteria: criteria, now: now).isEmpty)
    for outside in [observed.addingTimeInterval(-1), deadline] {
      let results = policy.selectResults(from: [park], criteria: criteria, now: outside)
      XCTAssertEqual(results.map(\.id), [park.id])
    }
  }

  func testRankedResultsKeepSixthCandidateBeforeFinalPlaceConfirmation() throws {
    let candidates = try (60...65).map {
      try makeCandidate(name: "park-\($0)", drivingKilometers: $0)
    }
    let criteria = SearchConfiguration.defaultCriteria

    let ranked = policy.rankedResults(from: candidates.reversed(), criteria: criteria)

    XCTAssertEqual(
      ranked.map(\.candidate.actualDrivingDistance.value),
      [60, 61, 62, 63, 64, 65].map { $0 * 1_000 })
    XCTAssertEqual(
      policy.selectResults(from: candidates, criteria: criteria), Array(ranked.prefix(5)))
    // An unmatched early candidate must not hide the sixth qualified result.
    let confirmed = ranked.enumerated().compactMap { index, result in
      policy.restrictToOperators(
        result, operatorNames: index == 0 ? [] : ["Operator"], criteria: criteria)
    }
    XCTAssertEqual(confirmed.count, 5)
    XCTAssertEqual(confirmed.last?.candidate.actualDrivingDistance, Meters(65_000))
  }

  func testNumbatFourAndEnBWTwoCannotMeetSixAfterEitherOperatorIsRemoved() throws {
    let candidate = try makeCandidate(
      name: "mixed-campus", drivingKilometers: 79, maximumPower: 300,
      operatorCounts: ["numbat gmbh": 4, "EnBW": 2]
    )
    let criteria = RideCriteria(
      distanceRange: .kilometers50To100, minimumChargingPoints: .six,
      minimumPower: .threeHundred, foodChain: nil
    )
    let result = try XCTUnwrap(policy.rankedResults(from: [candidate], criteria: criteria).first)

    XCTAssertNil(
      policy.restrictToOperators(result, operatorNames: ["numbat gmbh"], criteria: criteria))
    XCTAssertNil(policy.restrictToOperators(result, operatorNames: ["EnBW"], criteria: criteria))
    XCTAssertEqual(
      policy.restrictToOperators(
        result, operatorNames: ["numbat gmbh", "EnBW"], criteria: criteria)?.chargingPointCount,
      6
    )
  }

  func testEnoughConfirmedEVSEsRetainOriginalParkAndActualDistance() throws {
    let candidate = try makeCandidate(
      name: "old mixed title", drivingKilometers: 79, maximumPower: 300,
      operatorCounts: ["Confirmed": 6, "Missing": 4]
    )
    let criteria = RideCriteria(
      distanceRange: .kilometers50To100, minimumChargingPoints: .six,
      minimumPower: .threeHundred, foodChain: nil
    )
    let result = try XCTUnwrap(policy.rankedResults(from: [candidate], criteria: criteria).first)
    let restricted = try XCTUnwrap(
      policy.restrictToOperators(
        result, operatorNames: ["Confirmed", "Not in this park"], criteria: criteria
      ))

    XCTAssertEqual(restricted.candidate, candidate)
    XCTAssertEqual(restricted.candidate.park.chargingPointCount, 10)
    XCTAssertEqual(restricted.candidate.actualDrivingDistance, Meters(79_000))
    XCTAssertEqual(restricted.chargingPointCount, 6)
    XCTAssertEqual(restricted.eligibleOperatorNames, ["Confirmed"])
    XCTAssertEqual(restricted.operatorChargingPoints.map(\.name), ["Confirmed"])
    XCTAssertEqual(restricted.displayName, "Confirmed")
  }

  func testRestaurantMembersMustMeetMinimumSeparatelyAfterOperatorRestriction() throws {
    let food = try makeFoodPOI(
      id: "restaurant", chain: .mcdonalds, meters: 100, openingStatus: .unknown)
    let candidates = try [60, 61].map {
      try makeCandidate(
        name: "park-\($0)", drivingKilometers: $0,
        operatorCounts: ["Confirmed": 2, "Missing": 2], foodPOIs: [food]
      )
    }
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds
    let result = try XCTUnwrap(policy.rankedResults(from: candidates, criteria: criteria).first)

    XCTAssertEqual(result.chargingPointCount, 8)
    // Four retained EVSEs across two undersized fine parks must not rescue the restaurant.
    XCTAssertNil(
      policy.restrictToOperators(result, operatorNames: ["Confirmed"], criteria: criteria))
  }

  func testRestaurantReplacesRemovedRepresentativeWithActualNearestRetainedMember() throws {
    let nearFood = try makeFoodPOI(
      id: "restaurant", chain: .mcdonalds, meters: 100, openingStatus: .unknown)
    let farFood = try makeFoodPOI(
      id: "restaurant", chain: .mcdonalds, meters: 400, openingStatus: .unknown)
    let near = try makeCandidate(
      name: "near", drivingKilometers: 60,
      operatorCounts: ["Confirmed": 2, "Missing": 4], foodPOIs: [nearFood]
    )
    let far = try makeCandidate(
      name: "far", drivingKilometers: 70, operatorName: "Confirmed", foodPOIs: [farFood]
    )
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds
    let result = try XCTUnwrap(policy.rankedResults(from: [far, near], criteria: criteria).first)
    let restricted = try XCTUnwrap(
      policy.restrictToOperators(result, operatorNames: ["Confirmed"], criteria: criteria))

    XCTAssertEqual(restricted.candidates, [far])
    XCTAssertEqual(restricted.candidate.actualDrivingDistance, Meters(70_000))
    XCTAssertEqual(restricted.matchingFoodPOI, farFood)
    XCTAssertEqual(restricted.chargingPointCount, 4)
    XCTAssertEqual(restricted.placeLookupCandidates, [near, far])
    XCTAssertEqual(restricted.representativePark(for: "Confirmed"), near.park)
  }

  func testPartiallyRetainedAvailabilityIsUnknownWhileWholeMemberAvailabilitySurvives() throws {
    let food = try makeFoodPOI(
      id: "restaurant", chain: .mcdonalds, meters: 100, openingStatus: .unknown)
    let partial = try makeCandidate(
      name: "partial", drivingKilometers: 60,
      availability: ParkAvailability(
        knownAvailableCount: 4, knownUnavailableCount: 2, unknownCount: 0, totalCount: 6,
        lastLiveObservationAt: Date(timeIntervalSince1970: 200)
      ),
      operatorCounts: ["Confirmed": 4, "Missing": 2], foodPOIs: [food]
    )
    let complete = try makeCandidate(
      name: "complete", drivingKilometers: 70,
      availability: ParkAvailability(
        knownAvailableCount: 1, knownUnavailableCount: 2, unknownCount: 1, totalCount: 4,
        lastLiveObservationAt: Date(timeIntervalSince1970: 100)
      ),
      operatorName: "Confirmed", foodPOIs: [food]
    )
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds
    let result = try XCTUnwrap(
      policy.rankedResults(from: [complete, partial], criteria: criteria).first)
    let restricted = try XCTUnwrap(
      policy.restrictToOperators(result, operatorNames: ["Confirmed"], criteria: criteria))

    XCTAssertEqual(
      restricted.availability,
      try ParkAvailability(
        knownAvailableCount: 1, knownUnavailableCount: 2, unknownCount: 5, totalCount: 8,
        lastLiveObservationAt: Date(timeIntervalSince1970: 100)
      ))
    XCTAssertEqual(restricted.chargingPointCount, restricted.availability.totalCount)
    XCTAssertFalse(restricted.availability.isComplete)
    let partialOnly = try XCTUnwrap(
      policy.restrictToOperators(
        RouteSearchResult(candidate: partial, matchingFoodPOI: food),
        operatorNames: ["Confirmed"], criteria: criteria
      ))
    XCTAssertEqual(partialOnly.availability.unknownCount, 4)
    XCTAssertNil(partialOnly.availability.lastLiveObservationAt)
  }

  func testRestrictionRetainsOriginalLookupEvidenceWithoutResurrectingOperators() throws {
    let coordinate = try Coordinate(latitude: 52, longitude: 10)
    let lookups = try ["Confirmed", "Missing"].map {
      try ChargingLocationLookup(
        id: UUID(), operatorName: $0, coordinate: coordinate, address: ChargingLocationAddress())
    }
    let candidate = try makeCandidate(
      name: "mixed", drivingKilometers: 60, operatorCounts: ["Confirmed": 4, "Missing": 4],
      locationLookups: lookups
    )
    let criteria = SearchConfiguration.defaultCriteria
    let original = RouteSearchResult(candidate: candidate, matchingFoodPOI: nil)
    let restricted = try XCTUnwrap(
      policy.restrictToOperators(original, operatorNames: ["Confirmed"], criteria: criteria))
    let repeated = try XCTUnwrap(
      policy.restrictToOperators(
        restricted, operatorNames: ["Confirmed", "Missing"], criteria: criteria
      ))

    XCTAssertEqual(repeated, restricted)
    XCTAssertEqual(repeated.placeLookupCandidates, original.candidates)
    XCTAssertEqual(repeated.locationLookups, lookups)
    XCTAssertEqual(repeated.operatorChargingPoints.map(\.name), ["Confirmed"])
    XCTAssertNil(
      policy.restrictToOperators(restricted, operatorNames: ["Missing"], criteria: criteria))
    XCTAssertEqual(
      try JSONDecoder().decode(RouteSearchResult.self, from: JSONEncoder().encode(restricted)),
      restricted)
  }

  func testUnrestrictedResultPreservesExistingDisplayAndCodableDefaults() throws {
    let candidate = try makeCandidate(name: "existing title", drivingKilometers: 60)
    let result = RouteSearchResult(candidate: candidate, matchingFoodPOI: nil)
    let decoded = try JSONDecoder().decode(
      RouteSearchResult.self, from: JSONEncoder().encode(result))

    XCTAssertNil(decoded.eligibleOperatorNames)
    XCTAssertEqual(decoded.displayName, candidate.park.name)
    XCTAssertEqual(decoded.placeLookupCandidates, [candidate])
    XCTAssertEqual(decoded.availability, candidate.park.availability)
  }

  func testPreferredStopsCountEachEligiblePointAcrossOverlappingCirclesOnlyOnce() throws {
    let now = Date()
    let occupied = try ParkAvailability(
      knownAvailableCount: 0, knownUnavailableCount: 2, unknownCount: 0, totalCount: 2,
      lastLiveObservationAt: now)
    let free = try ParkAvailability(
      knownAvailableCount: 4, knownUnavailableCount: 0, unknownCount: 0, totalCount: 4,
      lastLiveObservationAt: now)
    let west = try makeCandidate(
      name: "west", drivingKilometers: 63, chargingPoints: 2, availability: occupied,
      operatorName: "EnBW mobility+ AG und Co.KG", offsetMeters: -450)
    let east = try makeCandidate(
      name: "east", drivingKilometers: 62, chargingPoints: 2, availability: occupied,
      operatorName: "JET Tankstellen Deutschland GmbH", offsetMeters: 450)
    let shared = try makeCandidate(
      name: "shared", drivingKilometers: 60, availability: free, operatorName: "Allego")
    let criteria = RideCriteria(
      distanceRange: .kilometers50To100, minimumChargingPoints: .eight,
      minimumAvailableChargingPoints: .four, minimumPower: .oneHundred, foodChain: nil,
      nearPreferredOperators: true)
    let results = policy.selectResults(
      from: [east, shared, west, shared], criteria: criteria, now: now)
    let result = try XCTUnwrap(results.first)
    XCTAssertEqual(results.count, 1)
    XCTAssertEqual(result.candidate.id, shared.id)
    XCTAssertEqual(result.chargingPointCount, 8)
    XCTAssertEqual(result.availability.knownAvailableCount, 4)
    XCTAssertEqual(
      result.operatorChargingPoints.map(\.name),
      [
        "EnBW mobility+ AG und Co.KG", "JET Tankstellen Deutschland GmbH", "Allego",
      ])
    XCTAssertEqual(
      results, policy.selectResults(from: [west, shared, east], criteria: criteria, now: now))
    var tooMany = criteria
    tooMany.minimumAvailableChargingPoints = .six
    XCTAssertTrue(
      policy.selectResults(from: [west, shared, east], criteria: tooMany, now: now).isEmpty)
    XCTAssertTrue(
      policy.confirmedPreferredStops(
        in: result, operatorNames: ["Allego", "JET Tankstellen Deutschland GmbH"],
        criteria: criteria
      ).isEmpty)
  }

  func testAralPulseAnchorsPreferredStopsAcrossTheInclusive50To150KilometerRange() throws {
    var criteria = SearchConfiguration.defaultCriteria
    criteria.distanceRange = .kilometers50To150
    criteria.nearPreferredOperators = true
    let start = try makeCandidate(
      name: "start", drivingKilometers: 50, operatorName: "Aral Pulse")
    let end = try makeCandidate(
      name: "end", drivingKilometers: 150, operatorName: "BP Europa SE", offsetMeters: 2_000)
    let nearby = try makeCandidate(
      name: "nearby", drivingKilometers: 115, operatorName: "Allego", offsetMeters: 1_600)
    let candidates = [
      end, nearby, start,
      try makeCandidate(name: "before", drivingKilometers: 49, operatorName: "Aral pulse"),
      try makeCandidate(name: "after", drivingKilometers: 151, operatorName: "Aral pulse"),
      try makeCandidate(
        name: "partner", drivingKilometers: 75, operatorName: "Aral pulse Partner",
        offsetMeters: 4_000),
    ]

    let results = policy.selectResults(from: candidates, criteria: criteria)
    XCTAssertEqual(results.map { $0.candidates.map(\.id) }, [[start.id], [nearby.id, end.id]])
    let second = try XCTUnwrap(results.last)
    XCTAssertEqual(second.operatorChargingPoints.map(\.name), ["BP Europa SE", "Allego"])
    XCTAssertTrue(
      policy.confirmedPreferredStops(
        in: second, operatorNames: ["Allego"], criteria: criteria
      ).isEmpty)
  }

  func testOnlyExactVattenfallNamesAnchorPreferredStops() throws {
    var criteria = SearchConfiguration.defaultCriteria
    criteria.nearPreferredOperators = true
    let nearby = try makeCandidate(
      name: "nearby", drivingKilometers: 60, operatorName: "Allego", offsetMeters: 400)
    for name in ["Vattenfall", "Vattenfall InCharge", "Vattenfall Smarter Living GmbH"] {
      let anchor = try makeCandidate(name: "anchor", drivingKilometers: 62, operatorName: name)
      let results = policy.selectResults(from: [nearby, anchor], criteria: criteria)
      let stop = try XCTUnwrap(results.first)
      XCTAssertEqual(stop.candidates.map(\.id), [nearby.id, anchor.id])
      XCTAssertEqual(stop.operatorChargingPoints.map(\.name), [name, "Allego"])
      XCTAssertTrue(
        policy.confirmedPreferredStops(
          in: stop, operatorNames: ["Allego"], criteria: criteria
        ).isEmpty)
    }
    for name in ["InCharge", "Vattenfall Partner", "Other Vattenfall InCharge"] {
      let other = try makeCandidate(name: "other", drivingKilometers: 62, operatorName: name)
      XCTAssertTrue(policy.selectResults(from: [other], criteria: criteria).isEmpty, name)
    }
  }

  func testPreferredStopsEnforceDirectDistanceAndExcludeUnqualifiedAnchors() throws {
    var criteria = SearchConfiguration.defaultCriteria
    criteria.nearPreferredOperators = true
    let anchor = try makeCandidate(
      name: "anchor", drivingKilometers: 60, operatorName: "EWE Go GmbH")
    let inside = try makeCandidate(
      name: "inside", drivingKilometers: 62, operatorName: "Allego", offsetMeters: 499)
    let outside = try makeCandidate(
      name: "outside", drivingKilometers: 55, operatorName: "JET Partner", offsetMeters: 501)
    let slow = try makeCandidate(
      name: "slow", drivingKilometers: 59, maximumPower: 50, operatorName: "EnBW",
      offsetMeters: 780)
    let far = try makeCandidate(
      name: "far", drivingKilometers: 101, operatorName: "JET", offsetMeters: 700)
    let offRoute = try makeCandidate(
      name: "off", drivingKilometers: 59, routeMeters: 5_001, operatorName: "JET",
      offsetMeters: 690)
    let others = [inside, outside, slow, far, offRoute]
    XCTAssertTrue(policy.selectResults(from: others, criteria: criteria).isEmpty)
    let result = try XCTUnwrap(
      policy.selectResults(from: others + [anchor], criteria: criteria).first)
    XCTAssertEqual(result.candidates.map(\.id), [anchor.id, inside.id])
    XCTAssertEqual(result.operatorChargingPoints.map(\.name), ["EWE Go GmbH", "Allego"])
  }

  func testFailedAppleMatchSplitsTheGroupAndRemovesItsUnreachableAlternatives() throws {
    var criteria = SearchConfiguration.defaultCriteria
    criteria.nearPreferredOperators = true
    let west = try makeCandidate(
      name: "west", drivingKilometers: 64, operatorName: "EnBW", offsetMeters: -450)
    let east = try makeCandidate(
      name: "east", drivingKilometers: 61, operatorName: "JET", offsetMeters: 450)
    let center = try makeCandidate(
      name: "center", drivingKilometers: 52, operatorName: "EWE Go")
    let original = try XCTUnwrap(
      policy.rankedResults(from: [center, west, east], criteria: criteria).first)
    let split = policy.confirmedPreferredStops(
      in: original, operatorNames: ["EnBW", "JET"], criteria: criteria)
    XCTAssertEqual(split.map(\.id), [east.id, west.id])
    XCTAssertEqual(split.map(\.placeLookupCandidates), [[east], [west]])
  }

  func testOverlapsDoNotChainPreferredStopsDownAnEntireRoad() throws {
    let candidates = try (0..<9).map { index in
      try makeCandidate(
        name: "station-\(index)", drivingKilometers: 51 + index, chargingPoints: 1,
        operatorName: "JET", offsetMeters: index * 300)
    }
    var criteria = SearchConfiguration.defaultCriteria
    criteria.nearPreferredOperators = true
    XCTAssertTrue(policy.selectResults(from: candidates, criteria: criteria).isEmpty)
    criteria.minimumChargingPoints = .two
    let results = policy.selectResults(from: candidates.reversed(), criteria: criteria)
    XCTAssertEqual(results.map(\.chargingPointCount), [3, 3, 3])
    XCTAssertEqual(results.flatMap(\.candidates).map(\.id), candidates.map(\.id))
  }

  private func makeCandidate(
    name: String,
    drivingKilometers: Int,
    routeMeters: Int = 1_000,
    chargingPoints: Int = 4,
    availability: ParkAvailability? = nil,
    maximumPower: Int = 100,
    operatorName: String = "Operator",
    operatorCounts: [String: Int]? = nil,
    locationLookups: [ChargingLocationLookup] = [],
    foodPOIs: [FoodPOI] = [],
    offsetMeters: Int = 0
  ) throws -> EnrichedChargingParkCandidate {
    let operators = operatorCounts ?? [operatorName: chargingPoints]
    let chargingPoints = operators.values.reduce(0, +)
    let coordinate = try Coordinate(
      latitude: 52.0 + Double(offsetMeters) / 111_267, longitude: 10.0)
    let resolvedAvailability: ParkAvailability
    if let availability {
      resolvedAvailability = availability
    } else {
      resolvedAvailability = try ParkAvailability(
        knownAvailableCount: 0,
        knownUnavailableCount: 0,
        unknownCount: chargingPoints,
        totalCount: chargingPoints
      )
    }
    let source = try DataSourceReference(
      sourceID: "fixture",
      sourceRecordID: name,
      qualityTier: .authority,
      observedAt: nil,
      fetchedAt: Date(timeIntervalSince1970: 0)
    )
    let id = UUID(uuidString: deterministicUUID(for: name)) ?? UUID()
    let park = try ChargingPark(
      id: id,
      name: name,
      coordinate: coordinate,
      navigationCoordinate: coordinate,
      operatorChargingPoints: try operators.map {
        try OperatorChargingPointSummary(name: $0.key, chargingPointCount: $0.value)
      },
      chargingPointCount: chargingPoints,
      availability: resolvedAvailability,
      maximumPower: Kilowatts(maximumPower),
      sourceReferences: [source],
      locationLookups: locationLookups
    )
    return EnrichedChargingParkCandidate(
      park: park,
      distanceFromRoute: Meters(routeMeters),
      actualDrivingDistance: Meters(drivingKilometers * 1_000),
      foodPOIs: foodPOIs
    )
  }

  private func makeFoodPOI(
    id: String,
    chain: FoodChain,
    meters: Int,
    openingStatus: OpeningStatus
  ) throws -> FoodPOI {
    try FoodPOI(
      id: id,
      chain: chain,
      name: id,
      coordinate: Coordinate(latitude: 52.0, longitude: 10.0),
      distanceFromPark: Meters(meters),
      openingStatus: openingStatus
    )
  }

  private func deterministicUUID(for value: String) -> String {
    let scalarSum = value.unicodeScalars.reduce(0) { ($0 + Int($1.value)) % 65_535 }
    return String(format: "00000000-0000-0000-0000-%012d", scalarSum)
  }
}
