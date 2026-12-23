import Foundation
import MapKit
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class RideCandidateSearchCoordinatorTests: XCTestCase {
  @available(iOS 26.0, *)
  func testConfirmedServiceAreaRejectsAnApplePlaceOnTheOppositeCarriageway() async throws {
    let north = try Coordinate(latitude: 48.059266, longitude: 10.846791)
    let south = try Coordinate(latitude: 48.058328, longitude: 10.847694)
    for (own, opposite) in [(north, south), (south, north)] {
      let lookup = try ChargingLocationLookup(
        id: UUID(), operatorName: "IONITY", coordinate: own,
        address: ChargingLocationAddress(
          street: "Stadtwaldstraße", houseNumber: "1", postalCode: "86899", city: "Landsberg am Lech"))
      let park = try ChargingPark(
        id: UUID(), name: "IONITY", coordinate: own, navigationCoordinate: own,
        oppositeServiceAreaCoordinate: opposite,
        operatorChargingPoints: [OperatorChargingPointSummary(name: "IONITY", chargingPointCount: 6)],
        chargingPointCount: 6,
        availability: ParkAvailability(knownAvailableCount: 6, knownUnavailableCount: 0, unknownCount: 0, totalCount: 6),
        maximumPower: Kilowatts(350), sourceReferences: [], locationLookups: [lookup])
      let group = AppleChargingPlaceResultGroup(
        id: park.id.uuidString, kind: .noFoodCampus, evidenceLocations: [lookup],
        searchCoordinates: [own], restaurantCoordinate: nil)
      func item(_ coordinate: Coordinate) -> MKMapItem {
        let item = MKMapItem(
          location: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude),
          address: MKAddress(fullAddress: "Stadtwaldstraße 1, 86899 Landsberg am Lech", shortAddress: nil))
        item.name = "IONITY"
        item.pointOfInterestCategory = .evCharger
        return item
      }
      let wrong = item(opposite), right = item(own)
      let wrongSideOnly = MapKitApplePlaceResolver(performSearch: { _ in [wrong] })
      let rejected = try await wrongSideOnly.checkChargingPlace(
        park: park, operatorName: "IONITY", relatedLocations: [lookup], resultGroup: group)
      XCTAssertNil(rejected, "Even the same operator and full civic address cannot move the navigation target across the motorway")
      let resolver = MapKitApplePlaceResolver(performSearch: { _ in [wrong, right] })
      let confirmed = try await resolver.checkChargingPlace(
        park: park, operatorName: "IONITY", relatedLocations: [lookup], resultGroup: group)
      XCTAssertTrue(confirmed === right)
      let navigation = await resolver.resolveChargingPlace(
        park: park, operatorName: "IONITY", relatedLocations: [lookup], resultGroup: group)
      XCTAssertTrue(navigation === confirmed)
    }
  }

  func testIngolstadtSearchCountsTheTwoRegisterOperatorsAndKeepsUnknownAvailability() async throws {
    try await assertIngolstadtSearch(minimumPower: .threeHundred, hasDirectCUBOSPlace: false)
  }

  func testLowerPowerIngolstadtSearchCountsOneInventoryWithOrWithoutADirectCUBOSPlace() async throws {
    try await assertIngolstadtSearch(minimumPower: .twoHundred, hasDirectCUBOSPlace: false)
    try await assertIngolstadtSearch(minimumPower: .twoHundred, hasDirectCUBOSPlace: true)
  }

  private func assertIngolstadtSearch(
    minimumPower: MinimumPowerOption, hasDirectCUBOSPlace: Bool
  ) async throws {
    guard #available(iOS 26.0, *) else { throw XCTSkip("Fixture uses MKAddress") }
    let numbat = "Numbat GmbH"
    let enbw = "EnBW mobility+ AG und Co.KG"
    let cubos = "CUBOS Service GmbH"
    var registerEntries = [
      ("BA2764BC-1671-80D3-9D2C-33E28D64CA94", numbat, 48.748690, 11.469910, "11"),
      ("2C6B7EE1-85F3-8815-BDEC-056A3CDEF303", numbat, 48.748590, 11.469151, "11"),
      (UUID().uuidString, enbw, 48.748660, 11.470340, "13"),
    ]
    var operators = try [
      OperatorChargingPointSummary(name: numbat, chargingPointCount: 4),
      OperatorChargingPointSummary(name: enbw, chargingPointCount: 2),
    ]
    if minimumPower.rawValue <= 235 {
      registerEntries.append(contentsOf: [
        ("24E6EE0E-C97D-83B0-9B07-5E2278402A43", cubos, 48.748620, 11.468969, "11a"),
        ("E459D6DF-4ECD-8EF5-95AE-19C3B9CB3474", cubos, 48.748620, 11.468969, "11a"),
      ])
      operators.append(try OperatorChargingPointSummary(name: cubos, chargingPointCount: 4))
    }
    let lookups = try registerEntries.map { id, name, latitude, longitude, number in
      try ChargingLocationLookup(
        id: XCTUnwrap(UUID(uuidString: id)), operatorName: name,
        coordinate: Coordinate(latitude: latitude, longitude: longitude),
        address: ChargingLocationAddress(
          street: "Eriagstraße", houseNumber: number, postalCode: "85053", city: "Ingolstadt"))
    }
    let coordinate = lookups[0].coordinate
    let registerCount = operators.reduce(0) { $0 + $1.chargingPointCount }
    let park = try ChargingPark(
      id: UUID(), name: "Eriagstraße", coordinate: coordinate, navigationCoordinate: coordinate,
      operatorChargingPoints: operators, chargingPointCount: registerCount,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: registerCount, totalCount: registerCount),
      maximumPower: Kilowatts(300), sourceReferences: [], locationLookups: lookups)
    let food = try FoodPOI(
      id: "food", chain: .mcdonalds, name: "McDonald's",
      coordinate: coordinate, distanceFromPark: Meters(100), openingStatus: .unknown)
    let candidate = BackendCandidate(
      park: park, distanceFromRoute: Meters(1_000), straightLineLowerBound: Meters(60_000),
      foodPOIs: [food])
    var applePlaces = [
      ("EnBW Elektromobilität", "I7E598728CF9F41B5", 48.748660, 11.470340, "13"),
      ("LichtBlick eMobility", "I2FC306F736AB30C7", 48.748860, 11.469550, "11"),
      ("ChargeOne", "IAB58E064C8B3754", 48.748643, 11.469477, "11A"),
    ]
    if hasDirectCUBOSPlace {
      applePlaces.append((cubos, "I1000000000000003", 48.748620, 11.468969, "11a"))
    }
    let items = applePlaces.map { name, id, latitude, longitude, number in
      let item = IdentifiedChargingTestItem(
        location: CLLocation(latitude: latitude, longitude: longitude),
        address: MKAddress(fullAddress: "Eriagstraße \(number), 85053 Ingolstadt", shortAddress: nil))
      item.testIdentifier = MKMapItem.Identifier(rawValue: id)
      item.name = name
      item.pointOfInterestCategory = .evCharger
      return item
    }
    var appleRequests = 0
    let resolver = MapKitApplePlaceResolver(performSearch: { _ in
      appleRequests += 1
      return items
    })
    let now = Date()
    let live = FilterAvailabilityStub(now: now) { _, _ in (0, 0) }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(snapshotToken: "snapshot", nextCursor: nil, candidates: [candidate],
              coverage: coverage, availabilityContext: "live")
      ]), enricher: CandidateEnricherStub(distances: [park.id: Meters(76_000)]),
      resultChecker: AppleChargingResultChecker(placeChecker: resolver),
      availabilityFetcher: live, now: { now })

    let outcome = try await coordinator.search(preparedRide: preparedRide(
      distanceRange: .kilometers50To100, foodChain: .mcdonalds, minimumFree: .two,
      minimumPoints: .six, minimumPower: minimumPower))
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(outcome.results.count, 1)
    XCTAssertEqual(result.availability.unknownCount, 6)
    XCTAssertEqual(result.availability.knownAvailableCount, 0)
    let selectedOperator = hasDirectCUBOSPlace ? cubos : numbat
    XCTAssertEqual(result.eligibleOperatorNames, Set([selectedOperator, enbw]))
    XCTAssertEqual(live.requests.flatMap { $0 }, [
      ChargingAvailabilitySelection(
        id: park.id, operatorNames: [enbw, selectedOperator].sorted(), expectedChargingPoints: 6)
    ])
    let requestsBeforeHandoff = appleRequests
    let destination = await resolver.resolveChargingPlace(
      park: park, operatorName: selectedOperator,
      relatedLocations: lookups.filter { $0.operatorName == selectedOperator },
      resultGroup: AppleChargingPlaceResultGroup(result: result))
    let expectedPlaceID = hasDirectCUBOSPlace ? "I1000000000000003" : "IAB58E064C8B3754"
    XCTAssertEqual(destination?.identifier?.rawValue, expectedPlaceID)
    XCTAssertEqual(appleRequests, requestsBeforeHandoff)
  }

  func testStaticSearchIgnoresLegacyMinimumAndServerContextInEveryMode() async throws {
    for mode in [ChargingStopMode.allParks, .preferredOperators, .restaurant] {
      let candidate = try mode == .preferredOperators
        ? operatorPark(1, "BP Europa SE", meters: 0)
        : makeBackendCandidate(
          index: 1, lowerBoundKilometers: 30, foodPOIID: mode == .restaurant ? "food" : nil)
      let pages = CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: [candidate], coverage: coverage, availabilityContext: "live-context")
      ])
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: pages,
        enricher: CandidateEnricherStub(distances: [candidate.id: Meters(60_000)]),
        resultChecker: ChargingResultCheckerStub(),
        sleep: { _ in XCTFail("Static search must not poll for availability") }
      )
      let ride = try preparedRide(
        distanceRange: .kilometers50To150,
        foodChain: mode == .restaurant ? .mcdonalds : nil,
        minimumFree: .ten, nearPreferredOperators: mode == .preferredOperators)
      let outcome = try await coordinator.search(preparedRide: ride)
      XCTAssertEqual(pages.requests.map(\.criteria), [ride.request.criteria.staticSearchCriteria])
      XCTAssertNil(outcome.availabilityContext)
      XCTAssertTrue(outcome.initialAvailability.isEmpty)
      XCTAssertTrue(outcome.initialOperatorAvailability.isEmpty)
      XCTAssertFalse(outcome.liveCheckTimedOut)
      XCTAssertEqual(outcome.results.map(\.id), [candidate.id])
      let display = try XCTUnwrap(ChargingPointPresentation.results(outcome).first)
      XCTAssertEqual(display.chargingPointCount, candidate.park.chargingPointCount)
      XCTAssertTrue(display.operators.allSatisfy { $0.status == nil })
      XCTAssertTrue(display.citations.isEmpty)
    }
  }

  func testAvailabilityContextCannotChangeAcrossSnapshotPages() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 20)
    let second = try makeBackendCandidate(index: 2, lowerBoundKilometers: 30)
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot", nextCursor: "next",
          candidates: [first], coverage: coverage, availabilityContext: "first-context"),
        CandidateSearchPage(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: [second], coverage: coverage, availabilityContext: "changed-context"),
      ]),
      enricher: CandidateEnricherStub(distances: [
        first.id: Meters(60_000), second.id: Meters(70_000),
      ]),
      resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: FilterAvailabilityStub(now: Date()) { _, _ in (0, 0) }
    )
    await assertInvalidResponse(from: coordinator)
  }

  func testMissingAppleOperatorDoesNotConsumeAResultSlotOrStopPagination() async throws {
    let candidates = try (1...7).map {
      try makeBackendCandidate(index: $0, lowerBoundKilometers: $0 * 5)
    }
    let pages = CandidatePageSearcherStub(pages: [
      CandidateSearchPage(
        snapshotToken: "snapshot", nextCursor: "next",
        candidates: Array(candidates.prefix(5)), coverage: coverage),
      CandidateSearchPage(
        snapshotToken: "snapshot", nextCursor: nil,
        candidates: Array(candidates.suffix(2)), coverage: coverage),
    ])
    let checker = ChargingResultCheckerStub { result in
      result.id == candidates[0].id ? [] : Set(result.operatorChargingPoints.map(\.name))
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages,
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues:
            candidates.enumerated().map { ($0.element.id, Meters(51_000 + $0.offset * 1_000)) })),
      resultChecker: checker
    )
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100))
    XCTAssertEqual(outcome.results.map(\.id), Array(candidates[1...5]).map(\.id))
    XCTAssertEqual(pages.requests.count, 2)
    XCTAssertEqual(checker.checkedResults.filter { $0.id == candidates[0].id }.count, 1)
    XCTAssertFalse(checker.checkedResults.contains { $0.id == candidates[6].id })
  }

  func testAppleLookupFailureIsNotAnEmptyResultAndCancellationPropagates() async throws {
    let candidate = try makeBackendCandidate(index: 1, lowerBoundKilometers: 40)
    for error in [URLError(.notConnectedToInternet) as Error, CancellationError()] {
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: CandidatePageSearcherStub(pages: [
          CandidateSearchPage(
            snapshotToken: "snapshot", nextCursor: nil,
            candidates: [candidate], coverage: coverage)
        ]),
        enricher: CandidateEnricherStub(distances: [candidate.id: Meters(60_000)]),
        resultChecker: ChargingResultCheckerStub { _ in throw error }
      )
      do {
        _ = try await coordinator.search(
          preparedRide: preparedRide(distanceRange: .kilometers50To100))
        XCTFail("An incomplete Apple lookup must not become a no-match")
      } catch is CancellationError {
        XCTAssertTrue(error is CancellationError)
      } catch let actual as RideCandidateSearchError {
        XCTAssertFalse(error is CancellationError)
        XCTAssertEqual(actual, .applePlacesUnavailable)
      }
    }
  }

  func testRestaurantAppleCheckWaitsForGroupEvidenceFromLaterPages() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 20, foodPOIID: "food")
    let later = try makeBackendCandidate(index: 2, lowerBoundKilometers: 30, foodPOIID: "food")
    let checker = ChargingResultCheckerStub { result in
      result.candidates.count == 2 ? Set(result.operatorChargingPoints.map(\.name)) : []
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot", nextCursor: "next",
          candidates: [first], coverage: coverage),
        CandidateSearchPage(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: [later], coverage: coverage),
      ]),
      enricher: CandidateEnricherStub(distances: [
        first.id: Meters(60_000), later.id: Meters(70_000),
      ]),
      resultChecker: checker
    )
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(
        distanceRange: .kilometers50To100, foodChain: .mcdonalds))
    XCTAssertEqual(checker.checkedResults.count, 1)
    XCTAssertEqual(outcome.results.first?.chargingPointCount, 8)
  }

  func testFullPreferredOperatorsKeepNearbyAlternativesAcrossPages() async throws {
    let enbw = "EnBW mobility+ AG und Co.KG"
    let ewe = "EWE Go GmbH"
    let other = "Allego GmbH"
    let west = try operatorPark(1, ewe, meters: -340, count: 1)
    let middle = try operatorPark(2, enbw, meters: -80, count: 1, lookupMeters: 0)
    // The alternative is 480 m from EnBW's actual location but 560 m from its park entrance.
    let east = try operatorPark(3, other, meters: 480, count: 2)
    let outside = try operatorPark(4, "Neighbor", meters: 760)
    let pages = CandidatePageSearcherStub(pages: [
      .init(snapshotToken: "snapshot", nextCursor: "more", candidates: [west, middle],
        coverage: coverage, availabilityContext: "live"),
      .init(snapshotToken: "snapshot", nextCursor: nil, candidates: [east, outside],
        coverage: coverage, availabilityContext: "live"),
    ])
    let live = FilterAvailabilityStub(now: Date()) { _, selection in
      selection.id == east.id ? (1, 0) : (0, selection.expectedChargingPoints)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages,
      enricher: CandidateEnricherStub(distances: [
        west.id: Meters(58_000), middle.id: Meters(55_000),
        east.id: Meters(56_000), outside.id: Meters(54_000),
      ]),
      resultChecker: ChargingResultCheckerStub(), availabilityFetcher: live, now: { live.now })

    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100,
        minimumFree: .two, nearPreferredOperators: true))

    XCTAssertEqual(pages.requests.map(\.criteria.nearPreferredOperators), [true, true])
    XCTAssertEqual(outcome.results.count, 1)
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(result.candidate.actualDrivingDistance, Meters(55_000))
    XCTAssertEqual(result.chargingPointCount, 4)
    XCTAssertEqual(Set(result.operatorChargingPoints.prefix(2).map(\.name)), [enbw, ewe])
    XCTAssertEqual(result.operatorChargingPoints.last?.name, other)
    let requested = live.requests.flatMap { $0 }.map(\.id)
    XCTAssertEqual(requested.count, 3)
    XCTAssertEqual(Set(requested), [west.id, middle.id, east.id])
    let snapshot = RideAvailabilitySnapshot(outcome)
    for name in [enbw, ewe] {
      XCTAssertEqual(snapshot.availability(for: result, operatorName: name).knownUnavailableCount, 1)
    }
    let alternative = snapshot.availability(for: result, operatorName: other)
    XCTAssertEqual(alternative.knownAvailableCount, 1)
    XCTAssertEqual(alternative.unknownCount, 1)
  }

  func testUnconfirmedPreferredStopIsReplacedBeforeUnfilteredLiveReads() async throws {
    let name = "JET Tankstellen Deutschland GmbH"
    let jet = try operatorPark(1, name, meters: 0)
    let other = try operatorPark(2, "Allego GmbH", meters: 350)
    let next = try (1...6).map { try operatorPark($0 + 2, "EWE Go GmbH", meters: $0 * 1_000) }
    let live = FilterAvailabilityStub(now: Date()) { _, _ in (4, 0) }
    let checker = ChargingResultCheckerStub { result in
      Set(result.operatorChargingPoints.map(\.name)).subtracting([name])
    }
    let coordinator = liveCoordinator(parks: [jet, other] + next, live: live, checker: checker) {
      live.now.addTimeInterval($0)
    }

    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, nearPreferredOperators: true))
    // The independently large enough Allego park cannot remain after its only anchor is gone.
    XCTAssertEqual(outcome.results.map(\.id), next.prefix(5).map(\.id))
    XCTAssertEqual(live.requests.flatMap { $0 }.map(\.id), next.prefix(5).map(\.id))
  }

  func testLosingPreferredBridgeRechecksDistinctMapsDestinationsAndOrder() async throws {
    let bridge = try operatorPark(1, "JET", meters: 0)
    let other = try operatorPark(2, "EnBW", meters: 2_000)
    let west = try operatorPark(3, "EWE Go", meters: -450)
    let east = try operatorPark(4, "EnBW", meters: 450)
    let live = FilterAvailabilityStub(now: Date()) { _, _ in (4, 0) }
    let checker = ChargingResultCheckerStub { result in
      Set(result.operatorChargingPoints.map(\.name)).subtracting(["JET"])
    }
    let coordinator = liveCoordinator(
      parks: [bridge, other, west, east], live: live, checker: checker
    ) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100,
        minimumFree: .two, nearPreferredOperators: true))

    XCTAssertEqual(outcome.results.map(\.id), [other.id, west.id, east.id])
    XCTAssertEqual(Set(outcome.results.map(\.applePlaceGroupID)).count, 3)
    XCTAssertEqual(checker.checkedResults.map { $0.candidates.count }, [3, 1, 1, 1])
    XCTAssertEqual(live.requests.flatMap { $0 }.map(\.id), [other.id, west.id, east.id])
  }

  func testPreferredStopsWaitForOnePendingPointAndOnlyReadNeededReplacements() async throws {
    let jet = try operatorPark(1, "JET Tankstellen Deutschland GmbH", meters: 0, count: 1)
    let other = try operatorPark(2, "Allego GmbH", meters: 300, count: 3)
    let next = try (1...6).map { try operatorPark($0 + 2, "EWE Go GmbH", meters: $0 * 1_000) }
    for minimum in [nil, MinimumAvailableChargingPointsOption.two] {
      let live = FilterAvailabilityStub(now: Date()) { pass, selection in
        if selection.id == jet.id { return pass == 1 ? (0, 0) : (0, 1) }
        if selection.id == other.id { return (1, 2) }
        return (2, 2)
      }
      live.configureResponse = { pass, response in
        if pass == 1 {
          response.candidateRefresh[jet.id] = .init(pending: true, retryAfterSeconds: 2)
        }
      }
      let coordinator = liveCoordinator(parks: [jet, other] + next, live: live) {
        live.now.addTimeInterval($0)
      }
      let outcome = try await coordinator.search(
        preparedRide: preparedRide(distanceRange: .kilometers50To100,
          minimumFree: minimum, nearPreferredOperators: true))

      // One available alternative plus the pending JET point could still satisfy a minimum of two.
      // Once JET reports occupied, only a search with that minimum needs the next stop.
      let selected = Array(next.prefix(minimum == nil ? 4 : 5))
      let expected = (minimum == nil ? [jet] : []) + selected
      XCTAssertEqual(outcome.results.map(\.id), expected.map(\.id))
      let requested = live.requests.flatMap { $0 }.map(\.id)
      XCTAssertEqual(requested.filter { $0 == jet.id }.count, 2)
      XCTAssertEqual(requested.filter { $0 == other.id }.count, 1)
      XCTAssertEqual(requested.filter { $0 != jet.id && $0 != other.id }, selected.map(\.id))
    }
  }

  func testStopsEnrichmentAsSoonAsTheRemainingLowerBoundsCannotBeatTheTopFive() async throws {
    let lowerBounds = [10, 15, 20, 25, 30, 35, 40, 45] + Array(stride(from: 60, to: 84, by: 2))
    let candidates = try lowerBounds.enumerated().map { offset, lowerBound in
      try makeBackendCandidate(
        index: offset + 1,
        lowerBoundKilometers: lowerBound
      )
    }
    let enricher = CandidateEnricherStub(
      distances: Dictionary(
        uniqueKeysWithValues: zip(candidates, lowerBounds).enumerated().map {
          offset, pair in
          (pair.0.id, Meters(max(offset + 51, pair.1) * 1_000))
        }
      )
    )
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: "unused-next-page",
          candidates: candidates,
          coverage: coverage
        )
      ]),
      enricher: enricher,
      resultChecker: ChargingResultCheckerStub(),
      enrichmentBatchSize: 4
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(distanceRange: .kilometers50To100)
    )

    XCTAssertEqual(
      outcome.results.map(\.candidate.actualDrivingDistance.value),
      [51_000, 52_000, 53_000, 54_000, 55_000]
    )
    XCTAssertEqual(enricher.requestedIDs.count, 8)
  }

  func testUsesExactDrivingDistanceForFilteringRankingAndMaximumFive() async throws {
    let candidates = try (1...6).map { index in
      try makeBackendCandidate(index: index, lowerBoundKilometers: index * 10)
    }
    let distances = [78, 112, 124, 139, 145, 147]
    let enricher = CandidateEnricherStub(
      distances: Dictionary(
        uniqueKeysWithValues: zip(candidates.map(\.id), distances.map { Meters($0 * 1_000) })
      )
    )
    let pageSearcher = CandidatePageSearcherStub(pages: [
      CandidateSearchPage(
        snapshotToken: "snapshot",
        nextCursor: nil,
        candidates: candidates,
        coverage: coverage
      )
    ])
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pageSearcher,
      enricher: enricher,
      resultChecker: ChargingResultCheckerStub(),
      enrichmentBatchSize: 2
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(distanceRange: .kilometers100To150)
    )

    XCTAssertEqual(
      outcome.results.map(\.candidate.actualDrivingDistance.value),
      [112_000, 124_000, 139_000, 145_000, 147_000]
    )
  }

  func testFoodSearchScansRemainingCandidatesAndCompletesTopRestaurantGroups() async throws {
    let restaurantIDs = [
      "restaurant-a", "restaurant-b", "restaurant-c", "restaurant-d", "restaurant-e",
      "restaurant-f", "restaurant-g", "restaurant-h", "restaurant-a", "restaurant-i",
    ]
    let candidates = try restaurantIDs.enumerated().map { offset, restaurantID in
      try makeBackendCandidate(
        index: offset + 1,
        lowerBoundKilometers: (offset + 1) * 10,
        foodPOIID: restaurantID
      )
    }
    let enricher = CandidateEnricherStub(
      distances: Dictionary(
        uniqueKeysWithValues: candidates.enumerated().map { offset, candidate in
          (candidate.id, Meters((offset + 51) * 1_000))
        }
      )
    )
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: nil,
          candidates: candidates,
          coverage: coverage
        )
      ]),
      enricher: enricher,
      resultChecker: ChargingResultCheckerStub(),
      enrichmentBatchSize: 4
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(
        distanceRange: .kilometers50To100,
        foodChain: .mcdonalds
      )
    )

    XCTAssertEqual(enricher.requestedIDs.count, 10)
    XCTAssertTrue(enricher.requestedIDs.contains(candidates[9].id))
    XCTAssertEqual(outcome.results.count, 5)
    XCTAssertEqual(outcome.results.first?.matchingFoodPOI?.id, "restaurant-a")
    XCTAssertEqual(outcome.results.first?.candidates.count, 2)
    XCTAssertEqual(outcome.results.first?.chargingPointCount, 8)
  }

  func testContinuesWithTheSignedSnapshotUntilExhausted() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 40)
    let second = try makeBackendCandidate(index: 2, lowerBoundKilometers: 50)
    let pageSearcher = CandidatePageSearcherStub(pages: [
      CandidateSearchPage(
        snapshotToken: "snapshot",
        nextCursor: "cursor-1",
        candidates: [first],
        coverage: coverage
      ),
      CandidateSearchPage(
        snapshotToken: "snapshot",
        nextCursor: nil,
        candidates: [second],
        coverage: coverage
      ),
    ])
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pageSearcher,
      enricher: CandidateEnricherStub(
        distances: [first.id: Meters(60_000), second.id: Meters(70_000)]
      ),
      resultChecker: ChargingResultCheckerStub()
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(distanceRange: .kilometers50To100)
    )

    XCTAssertEqual(outcome.results.map(\.candidate.actualDrivingDistance.value), [60_000, 70_000])
    XCTAssertEqual(pageSearcher.requests.count, 2)
    XCTAssertEqual(pageSearcher.requests[1].snapshotToken, "snapshot")
    XCTAssertEqual(pageSearcher.requests[1].cursor, "cursor-1")
  }

  func testRestartsOnceFromTheFirstPageWhenSnapshotExpires() async throws {
    let staleCandidate = try makeBackendCandidate(index: 1, lowerBoundKilometers: 40)
    let freshCandidate = try makeBackendCandidate(index: 2, lowerBoundKilometers: 50)
    let pageSearcher = CandidatePageSearcherStub(responses: [
      .success(
        CandidateSearchPage(
          snapshotToken: "stale-snapshot",
          nextCursor: "stale-cursor",
          candidates: [staleCandidate],
          coverage: coverage
        )
      ),
      .failure(.snapshotExpired),
      .success(
        CandidateSearchPage(
          snapshotToken: "fresh-snapshot",
          nextCursor: nil,
          candidates: [freshCandidate],
          coverage: coverage
        )
      ),
    ])
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pageSearcher,
      enricher: CandidateEnricherStub(
        distances: [
          staleCandidate.id: Meters(60_000),
          freshCandidate.id: Meters(70_000),
        ]
      ),
      resultChecker: ChargingResultCheckerStub()
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(distanceRange: .kilometers50To100)
    )

    XCTAssertEqual(outcome.results.map(\.id), [freshCandidate.id])
    XCTAssertEqual(pageSearcher.requests.count, 3)
    XCTAssertEqual(pageSearcher.requests[1].snapshotToken, "stale-snapshot")
    XCTAssertEqual(pageSearcher.requests[1].cursor, "stale-cursor")
    XCTAssertNil(pageSearcher.requests[2].snapshotToken)
    XCTAssertNil(pageSearcher.requests[2].cursor)
  }

  func testDoesNotClaimNoMatchesWhenAnUnresolvedRouteCouldStillQualify() async throws {
    let candidate = try makeBackendCandidate(index: 1, lowerBoundKilometers: 50)
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: nil,
          candidates: [candidate],
          coverage: coverage
        )
      ]),
      enricher: CandidateEnricherStub(distances: [:], failedIDs: [candidate.id]),
      resultChecker: ChargingResultCheckerStub()
    )

    do {
      _ = try await coordinator.search(
        preparedRide: try preparedRide(distanceRange: .kilometers50To100)
      )
      XCTFail("Expected an unresolved driving-distance error")
    } catch let error as RideCandidateSearchError {
      XCTAssertEqual(error, .drivingDistancesUnavailable)
    }
  }

  func testCanIgnoreARouteFailureOnlyWhenItsLowerBoundIsPastTheFifthResult() async throws {
    let candidates = try (1...6).map { index in
      try makeBackendCandidate(
        index: index,
        lowerBoundKilometers: index == 6 ? 95 : index * 10
      )
    }
    let successful = Array(candidates.prefix(5))
    let distances = [50, 60, 70, 80, 90]
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: nil,
          candidates: candidates,
          coverage: coverage
        )
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: zip(
            successful.map(\.id),
            distances.map { Meters($0 * 1_000) }
          )
        ),
        failedIDs: [try XCTUnwrap(candidates.last).id]
      ),
      resultChecker: ChargingResultCheckerStub()
    )

    let outcome = try await coordinator.search(
      preparedRide: try preparedRide(distanceRange: .kilometers50To100)
    )

    XCTAssertEqual(
      outcome.results.map(\.candidate.actualDrivingDistance.value),
      distances.map { $0 * 1_000 }
    )
  }

  func testRejectsChangedSnapshotAcrossPages() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 40)
    let second = try makeBackendCandidate(index: 2, lowerBoundKilometers: 50)
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot-a",
          nextCursor: "cursor-1",
          candidates: [first],
          coverage: coverage
        ),
        CandidateSearchPage(
          snapshotToken: "snapshot-b",
          nextCursor: nil,
          candidates: [second],
          coverage: coverage
        ),
      ]),
      enricher: CandidateEnricherStub(
        distances: [first.id: Meters(60_000), second.id: Meters(70_000)]
      ),
      resultChecker: ChargingResultCheckerStub()
    )

    await assertInvalidResponse(from: coordinator)
  }

  func testRejectsSafeLowerBoundRegressionAcrossPages() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 50)
    let second = try makeBackendCandidate(index: 2, lowerBoundKilometers: 40)
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: "cursor-1",
          candidates: [first],
          coverage: coverage
        ),
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: nil,
          candidates: [second],
          coverage: coverage
        ),
      ]),
      enricher: CandidateEnricherStub(
        distances: [first.id: Meters(60_000), second.id: Meters(70_000)]
      ),
      resultChecker: ChargingResultCheckerStub()
    )

    await assertInvalidResponse(from: coordinator)
  }

  func testRejectsEmptyPageThatClaimsAnotherCursor() async throws {
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        CandidateSearchPage(
          snapshotToken: "snapshot",
          nextCursor: "cursor-1",
          candidates: [],
          coverage: coverage
        )
      ]),
      enricher: CandidateEnricherStub(distances: [:]),
      resultChecker: ChargingResultCheckerStub()
    )

    await assertInvalidResponse(from: coordinator)
  }

  func testLiveFilterChecksNearestUnitsAndRefillsOnlyRejectedSlots() async throws {
    let candidates = try (1...9).map {
      try makeBackendCandidate(index: $0, lowerBoundKilometers: 10)
    }
    let now = Date()
    let live = FilterAvailabilityStub(
      now: now, observedAt: now.addingTimeInterval(-86_400), validUntil: now.addingTimeInterval(3_600)
    ) { _, selection in
      if [candidates[1].id, candidates[4].id].contains(selection.id) { return (0, 3) }
      return (1, 2)  // One free and one unknown qualify for a minimum of two.
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: candidates, coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: candidates.enumerated().map {
            ($0.element.id, Meters(51_000 + $0.offset * 1_000))
          })), resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live, now: { now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(outcome.results.map(\.id), [0, 2, 3, 5, 6].map { candidates[$0].id })
    XCTAssertEqual(live.requests.map(\.count), [5, 2])
    XCTAssertEqual(Set(live.requests.flatMap { $0 }.map(\.id)), Set(candidates.prefix(7).map(\.id)))
    let snapshot = RideAvailabilitySnapshot(outcome)
    XCTAssertEqual(live.requests.count, 2)
    let first = try XCTUnwrap(outcome.results.first)
    let name = try XCTUnwrap(first.operatorChargingPoints.first?.name)
    XCTAssertEqual(snapshot.availability(for: first, operatorName: name).knownAvailableCount, 1)
  }

  func testLiveFilterUsesPageBoundsToSkipACloserLookingParkWithALongerDrive() async throws {
    let bounds = [10, 20, 50, 52, 53, 54, 55, 80, 89]
    let distances = [97, 51, 52, 53, 54, 55, 56, 81, 90]
    let parks = try bounds.enumerated().map {
      try makeBackendCandidate(index: $0.offset + 1, lowerBoundKilometers: $0.element)
    }
    let pages = CandidatePageSearcherStub(pages: [
      .init(
        snapshotToken: "snapshot", nextCursor: "second", candidates: Array(parks.prefix(5)),
        coverage: coverage, availabilityContext: "live"),
      .init(
        snapshotToken: "snapshot", nextCursor: "unused", candidates: Array(parks.dropFirst(5)),
        coverage: coverage, availabilityContext: "live"),
    ])
    let now = Date()
    let live = FilterAvailabilityStub(now: now) { _, selection in
      selection.id == parks[1].id ? (0, 4) : (2, 2)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages,
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: zip(parks.map(\.id), distances.map { Meters(1_000 * $0) }))),
      resultChecker: ChargingResultCheckerStub(), availabilityFetcher: live, now: { now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(outcome.results.map(\.id), parks[2...6].map(\.id))
    XCTAssertEqual(pages.requests.count, 2)
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks[1...5].map(\.id), [parks[6].id]])
  }

  func testLiveRoundsCrossEnrichmentAndPageBoundariesWithoutRepeatingWinners() async throws {
    let bounds = [10, 20, 30, 40, 53, 55, 57, 58, 59, 60]
    let distances = [51, 52, 53, 54, 55, 56, 58, 59, 60, 61]
    let parks = try bounds.enumerated().map {
      try makeBackendCandidate(index: $0.offset + 1, lowerBoundKilometers: $0.element)
    }
    let pages = CandidatePageSearcherStub(pages: [
      .init(snapshotToken: "snapshot", nextCursor: "more", candidates: Array(parks.prefix(7)),
        coverage: coverage, availabilityContext: "live"),
      .init(snapshotToken: "snapshot", nextCursor: nil, candidates: Array(parks.dropFirst(7)),
        coverage: coverage, availabilityContext: "live"),
    ])
    let live = FilterAvailabilityStub(now: Date()) { _, selection in
      [parks[1].id, parks[4].id].contains(selection.id) ? (0, 4) : (2, 2)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages,
      enricher: CandidateEnricherStub(distances: Dictionary(
        uniqueKeysWithValues: zip(parks.map(\.id), distances.map { Meters(1_000 * $0) }))),
      resultChecker: ChargingResultCheckerStub(), enrichmentBatchSize: 2,
      availabilityFetcher: live, now: { live.now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(outcome.results.map(\.id), [0, 2, 3, 5, 6].map { parks[$0].id })
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.prefix(5).map(\.id), parks[5...6].map(\.id)])
  }

  func testShortLiveRoundStillFiltersAtDistanceLimitBeforeEndOfPage() async throws {
    let parks = try [50, 80, 100, 101].enumerated().map {
      try makeBackendCandidate(index: $0.offset + 1, lowerBoundKilometers: $0.element)
    }
    let pages = CandidatePageSearcherStub(pages: [
      .init(snapshotToken: "snapshot", nextCursor: "unneeded", candidates: parks,
        coverage: coverage, availabilityContext: "live")
    ])
    let live = FilterAvailabilityStub(now: Date()) { _, selection in
      selection.id == parks[0].id ? (0, 4) : (2, 2)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages, enricher: CandidateEnricherStub(distances: [
        parks[0].id: Meters(55_000), parks[1].id: Meters(90_000), parks[2].id: Meters(100_000),
      ]), resultChecker: ChargingResultCheckerStub(), enrichmentBatchSize: 2,
      availabilityFetcher: live, now: { live.now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(outcome.results.map(\.id), parks[1...2].map(\.id))
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.prefix(3).map(\.id)])
    XCTAssertEqual(pages.requests.count, 1)
  }

  func testLiveRoundWaitsForDistanceTieAtFifthPlace() async throws {
    let parks = try [1, 2, 3, 4, 6, 5].map {
      try makeBackendCandidate(index: $0, lowerBoundKilometers: $0 == 5 ? 55 : 50)
    }
    let live = FilterAvailabilityStub(now: Date()) { _, _ in (2, 2) }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(snapshotToken: "snapshot", nextCursor: nil, candidates: parks,
          coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(distances: Dictionary(
        uniqueKeysWithValues: zip(parks.map(\.id), [51, 52, 53, 54, 55, 55].map { Meters(1_000 * $0) }))),
      resultChecker: ChargingResultCheckerStub(), enrichmentBatchSize: 1,
      availabilityFetcher: live, now: { live.now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    let expected = [0, 1, 2, 3, 5].map { parks[$0].id }
    XCTAssertEqual(outcome.results.map(\.id), expected)
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [expected])
  }

  func testRestaurantCannotPoolTwoParksBelowTheAvailabilityMinimum() async throws {
    let parks = try ["A", "B", "A", "B"].enumerated().map { index, restaurant in
      try makeBackendCandidate(index: index + 1, lowerBoundKilometers: 10, foodPOIID: restaurant)
    }
    let now = Date()
    let live = FilterAvailabilityStub(now: now) { _, selection in
      selection.id == parks[3].id ? (2, 2) : (1, 3)
    }
    let checker = ChargingResultCheckerStub()
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: parks, coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: parks.enumerated().map {
            ($0.element.id, Meters(51_000 + $0.offset * 1_000))
          })), resultChecker: checker,
      availabilityFetcher: live, now: { now })
    let result = try await coordinator.search(
      preparedRide: preparedRide(
        distanceRange: .kilometers50To100,
        foodChain: .mcdonalds, minimumFree: .two))
    XCTAssertEqual(result.results.map(\.id), [parks[3].id])
    XCTAssertEqual(result.results.first?.chargingPointCount, 4)
    XCTAssertEqual(result.results.first?.placeLookupCandidates.count, 2)
    XCTAssertEqual(checker.checkedResults.map { $0.candidates.count }, [2, 2])
  }

  func testRestaurantRankingStopsBeforeFarMemberOfLosingGroup() async throws {
    let restaurants = ["A", "B", "C", "D", "E", "F", "B", "A", "G"]
    let parks = try restaurants.enumerated().map { index, restaurant in
      try makeBackendCandidate(index: index + 1, lowerBoundKilometers: 10, foodPOIID: restaurant)
    }
    let now = Date()
    let live = FilterAvailabilityStub(now: now) { _, selection in
      selection.id == parks[0].id ? (0, 4) : (2, 2)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: parks, coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: parks.enumerated().map {
            ($0.element.id, Meters(51_000 + $0.offset * 1_000))
          })), resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live, now: { now })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(
        distanceRange: .kilometers50To100,
        foodChain: .mcdonalds, minimumFree: .two))
    XCTAssertEqual(outcome.results.map(\.id), Array(parks[1...5]).map(\.id))
    XCTAssertEqual(outcome.results.first?.candidates.map(\.id), [parks[1].id, parks[6].id])
    XCTAssertEqual(live.requests.flatMap { $0 }.map(\.id), Array(parks.prefix(7)).map(\.id))
  }

  func testFailedLiveEndpointLeavesUnknownPointsEligibleAndStopsRepeatedReads() async throws {
    let parks = try (1...6).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date()) { _, _ in throw URLError(.notConnectedToInternet)
    }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: parks, coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: parks.enumerated().map {
            ($0.element.id, Meters(51_000 + $0.offset * 1_000))
          })), resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live)
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .four))
    XCTAssertEqual(outcome.results.map(\.id), Array(parks.prefix(5)).map(\.id))
    XCTAssertEqual(live.requests.count, 1)
  }

  func testPendingUnknownIsRecheckedBeforeAcceptingAndResultRemainsOptional() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let now = Date()
    let live = FilterAvailabilityStub(now: now, pendingRequests: [1]) { attempt, _ in
      attempt == 1 ? (0, 0) : (0, 4)
    }
    var waits: [TimeInterval] = []
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: [park], coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(distances: [park.id: Meters(55_000)]),
      resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live, now: { now }, sleep: { waits.append($0) })
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(waits, [2])
    XCTAssertEqual(live.requests.map(\.count), [1, 1])
    XCTAssertTrue(outcome.results.isEmpty)
  }

  func testColdParkThatEventuallyReportsFullIsReplacedBeforeSearchReturns() async throws {
    let parks = try (1...7).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1, 2, 3, 4], retryAfterSeconds: 6) {
      attempt, selection in
      guard selection.id == parks[0].id else { return (2, 2) }
      return attempt <= 4 ? (0, 0) : (0, 4)
    }
    var waits: [TimeInterval] = []
    let coordinator = liveCoordinator(parks: parks, live: live) { delay in
      waits.append(delay)
      live.now.addTimeInterval(delay)
    }

    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

    XCTAssertEqual(outcome.results.map(\.id), parks[1...5].map(\.id))
    XCTAssertEqual(waits.count, 4)
    XCTAssertTrue(waits.allSatisfy { $0 >= 6 })
    XCTAssertFalse(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.requests.first?.map(\.id), parks.prefix(5).map(\.id))
    XCTAssertEqual(live.requests.dropFirst().map { $0.map(\.id) }, [
      [parks[0].id], [parks[0].id], [parks[0].id], [parks[0].id], [parks[5].id],
    ])
    XCTAssertEqual(Set(outcome.initialAvailability.keys.map(\.id)), Set(parks[1...5].map(\.id)))
  }

  func testReplacementParksGetTheirOwnPollWindowBeforeFiltering() async throws {
    let parks = try (1...7).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let start = Date()
    let live = FilterAvailabilityStub(
      now: start, pendingRequests: [1, 3, 4], retryAfterSeconds: 15
    ) { attempt, selection in
      if selection.id == parks[0].id { return attempt == 1 ? (0, 0) : (0, 4) }
      if selection.id == parks[5].id { return attempt < 5 ? (1, 2) : (0, 4) }
      return (2, 2)
    }
    live.requestDuration = 2
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertFalse(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 57, accuracy: 0.1)
    XCTAssertEqual(outcome.results.map(\.id), parks[1...4].map(\.id) + [parks[6].id])
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [
      parks.prefix(5).map(\.id), [parks[0].id], [parks[5].id], [parks[5].id],
      [parks[5].id], [parks[6].id],
    ])
    let final = try XCTUnwrap(outcome.initialAvailability.first { $0.key.id == parks[6].id }?.value)
    let last = try XCTUnwrap(outcome.results.last)
    let name = try XCTUnwrap(last.operatorChargingPoints.first?.name)
    let snapshot = RideAvailabilitySnapshot(outcome)
    XCTAssertEqual(snapshot.availability(for: last, operatorName: name), final.value)
    XCTAssertEqual(live.requests.count, 6, "Displaying results must not restart the check")
  }

  func testLateWorkerResultStillExcludesFullParkBeforeDisplay() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    // Admission may take 80 seconds before the worker gets its own 60 seconds.
    // The full result arrives only on the last scheduled status check.
    let live = FilterAvailabilityStub(now: start, pendingRequests: Set(1...20)) {
      attempt, _ in attempt == 21 ? (0, 4) : (0, 0)
    }
    var waits: [TimeInterval] = []
    let coordinator = liveCoordinator(parks: [park], live: live) {
      waits.append($0)
      live.now.addTimeInterval($0)
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(live.now.timeIntervalSince(start), 145, accuracy: 0.1)
    XCTAssertEqual(live.requests.count, 21)
    XCTAssertEqual(Array(waits.dropLast()), [2, 4] + Array(repeating: 8, count: 17))
    XCTAssertEqual(try XCTUnwrap(waits.last), 3, accuracy: 0.1)
    XCTAssertFalse(outcome.liveCheckTimedOut)
    XCTAssertTrue(outcome.results.isEmpty)
  }

  func testStuckSelectionDoesNotPreventReadingAReplacement() async throws {
    let parks = try (1...6).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1, 2, 3, 4], retryAfterSeconds: 45) {
      _, selection in
      if selection.id == parks[0].id { return (0, 4) }
      if selection.id == parks[1].id { return (1, 2) }
      return (3, 1)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 135, accuracy: 0.1)
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [
      parks.prefix(5).map(\.id), [parks[1].id], [parks[1].id], [parks[1].id], [parks[5].id],
    ])
    XCTAssertEqual(outcome.results.map(\.id), parks.dropFirst().map(\.id))
    let snapshot = RideAvailabilitySnapshot(outcome)
    let first = try XCTUnwrap(outcome.results.first)
    let last = try XCTUnwrap(outcome.results.last)
    XCTAssertEqual(snapshot.availability(for: first, operatorName: "Operator").knownUnavailableCount, 2)
    XCTAssertEqual(snapshot.availability(for: last, operatorName: "Operator").knownAvailableCount, 3)
  }

  func testMalformedStatusPollDoesNotCancelAnotherScheduledPark() async throws {
    let parks = try (1...3).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date()) { attempt, selection in
      if selection.id == parks[2].id { return (2, 2) }
      if attempt == 2 { throw ChargingAvailabilityError.invalidResponse }
      return attempt == 1 ? (0, 0) : (0, 4)
    }
    live.configureResponse = { pass, response in
      guard pass == 1 else { return }
      response.candidateRefresh[parks[0].id] = .init(pending: true, retryAfterSeconds: 2)
      response.candidateRefresh[parks[1].id] = .init(pending: true, retryAfterSeconds: 4)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.map(\.id), [parks[0].id], [parks[1].id]])
    XCTAssertEqual(outcome.results.map(\.id), [parks[0].id, parks[2].id])
    let snapshot = RideAvailabilitySnapshot(outcome)
    let first = try XCTUnwrap(outcome.results.first)
    let last = try XCTUnwrap(outcome.results.last)
    XCTAssertEqual(snapshot.availability(for: first, operatorName: "Operator").unknownCount, 4)
    XCTAssertEqual(snapshot.availability(for: last, operatorName: "Operator").knownAvailableCount, 2)
  }

  func testTransportTimeoutRetriesOnlyThePendingPollOnce() async throws {
    let parks = try (1...2).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1]) { attempt, selection in
      if attempt > 1 { throw URLError(.timedOut) }
      return selection.id == parks[0].id ? (1, 2) : (3, 1)
    }
    var waits: [TimeInterval] = []
    let coordinator = liveCoordinator(parks: parks, live: live) {
      waits.append($0)
      live.now.addTimeInterval($0)
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(waits, [2, 10])
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.map(\.id), [parks[0].id], [parks[0].id]])
    let snapshot = RideAvailabilitySnapshot(outcome)
    XCTAssertEqual(outcome.results.map { snapshot.availability(for: $0, operatorName: "Operator").knownUnavailableCount },
      [2, 1])
    XCTAssertEqual(outcome.results.map { snapshot.availability(for: $0, operatorName: "Operator").unknownCount },
      [1, 0])
  }

  func testContinuousPendingHintsNeverRenewTheWindow() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: Set(1...100)) { _, _ in (0, 0) }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    // At 145 s the last useful poll has returned. The five seconds reserved
    // for its transport do not permit another request.
    XCTAssertEqual(live.now.timeIntervalSince(start), 145, accuracy: 0.1)
    XCTAssertEqual(outcome.results.map(\.id), [park.id])
    XCTAssertEqual(live.requests.count, 21)
  }

  func testPendingParkWithEnoughReportedFreePointsCanStillLoseItsPlaceBeforeDisplay() async throws {
    let parks = try (1...7).map {
      try makeBackendCandidate(index: $0, lowerBoundKilometers: 10, mixed: $0 == 1)
    }
    let start = Date(timeIntervalSince1970: 1_800_000_059)
    let live = FilterAvailabilityStub(now: start) { pass, selection in
      if selection.id == parks[0].id { return pass == 1 ? (2, 0) : (0, 4) }
      if selection.id == parks[1].id { return pass == 1 ? (0, 0) : (3, 1) }
      if selection.id == parks[2].id { return pass == 1 ? (0, 0) : (1, 1) }
      return (2, 2)
    }
    live.configureResponse = { pass, response in
      guard pass == 1 else { return }
      for (index, seconds) in [8, 2, 4].enumerated() {
        response.candidateRefresh[parks[index].id] = .init(pending: true, retryAfterSeconds: Double(seconds))
      }
      response.operators[parks[0].id] = [
        "Operator": .init(
          value: try ParkAvailability(knownAvailableCount: 2, knownUnavailableCount: 0,
            unknownCount: 0, totalCount: 2, lastLiveObservationAt: start),
          refresh: .init(pending: false, retryAfterSeconds: nil)),
        "Other": .init(
          value: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0,
            unknownCount: 2, totalCount: 2),
          refresh: .init(pending: true, retryAfterSeconds: 8)),
      ]
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(outcome.availabilityEvaluatedAt.timeIntervalSince(start), 8, accuracy: 0.1)
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [
      parks.prefix(5).map(\.id), [parks[1].id], [parks[2].id], [parks[0].id], [parks[5].id],
    ])
    XCTAssertEqual(outcome.results.map(\.id), parks[1...5].map(\.id))
    let snapshot = RideAvailabilitySnapshot(outcome)
    live.now.addTimeInterval(3_601)
    XCTAssertEqual(outcome.results.map { snapshot.availability(for: $0, operatorName: "Operator").knownAvailableCount },
      [3, 1, 2, 2, 2])
    XCTAssertEqual(live.requests.count, 5)
  }

  func testMissingOperatorBreakdownIsResolvedBeforeFilteringAndCanExcludePark() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    for filled in [false, true] {
      let live = FilterAvailabilityStub(now: Date()) { _, selection in
        if selection.operatorNames.count == 2 { return (2, 1) }
        return filled || selection.operatorNames == ["Other"] ? (0, 2) : (2, 0)
      }
      let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
      let outcome = try await coordinator.search(
        preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
      XCTAssertEqual(live.requests.flatMap { $0.map(\.operatorNames) },
        [["Operator", "Other"], ["Operator"], ["Other"]])
      if filled {
        XCTAssertTrue(outcome.results.isEmpty)
        XCTAssertTrue(outcome.initialOperatorAvailability.isEmpty)
      } else {
        let result = try XCTUnwrap(outcome.results.first)
        let snapshot = RideAvailabilitySnapshot(outcome)
        XCTAssertEqual(outcome.initialAvailability.first?.value.value.knownUnavailableCount, 2)
        XCTAssertEqual(snapshot.availability(for: result, operatorName: "Operator").knownAvailableCount, 2)
        XCTAssertEqual(snapshot.availability(for: result, operatorName: "Other").knownUnavailableCount, 2)
      }
    }
  }

  func testSlowSourceCannotExtendFilterWithLongRetryAfter() async throws {
    let parks = try (1...3).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let start = Date()
    let live = FilterAvailabilityStub(now: start) { _, selection in
      selection.id == parks[0].id ? (0, 3) : (0, 0)
    }
    live.configureResponse = { pass, response in
      for id in response.candidates.keys {
        // A poll after 60 + 60 + 28 seconds would leave too little time for a response.
        response.candidateRefresh[id] = .init(pending: true, retryAfterSeconds: pass < 3 ? 60 : 28)
      }
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 120, accuracy: 0.1)
    XCTAssertEqual(live.requests.count, 3)
    XCTAssertEqual(outcome.results.map(\.id), parks.dropFirst().map(\.id))
  }

  func testEndpointBackoffCanStillFinishAtNinetySeconds() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    let live = FilterAvailabilityStub(now: start) { attempt, _ in
      if attempt == 1 { throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: 90) }
      return (0, 4)
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertFalse(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 90, accuracy: 0.1)
    XCTAssertTrue(outcome.results.isEmpty)
    XCTAssertEqual(live.requests.count, 2)
  }

  func testEndpointBackoffOutlivesTheBatchWindow() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    let live = FilterAvailabilityStub(now: start) { _, _ in
      throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: 180)
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 150, accuracy: 0.1)
    XCTAssertEqual(outcome.results.map(\.id), [park.id])
    XCTAssertEqual(live.requests.count, 1)
  }

  func testPendingPartialCountsFinishForAllPossibleResultsAndSkipCertainRejections() async throws {
    let parks = try (1...3).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1, 2]) { _, selection in
      if selection.id == parks[0].id { return (2, 0) }  // Two free already suffice.
      if selection.id == parks[1].id { return (0, 3) }  // At most one could be free.
      return (1, 2)  // One free and one unknown qualify only once the check has finished.
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }

    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

    XCTAssertEqual(outcome.results.map(\.id), [parks[0].id, parks[2].id])
    let possible = [parks[0].id, parks[2].id]
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.map(\.id), possible, [parks[0].id], [parks[2].id]])
    let terminal = try XCTUnwrap(outcome.initialAvailability.first { $0.key.id == parks[2].id }?.value)
    XCTAssertFalse(terminal.refreshPending)
    XCTAssertEqual(terminal.value.knownAvailableCount, 1)
    XCTAssertEqual(terminal.value.unknownCount, 1)
  }

  func testPendingParksHonorIndividualDeadlinesAndDoNotSplitIdenticalRetries() async throws {
    let parks = try (1...4).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1, 2]) { pass, selection in
      if selection.id == parks[0].id || pass == 1 { return (0, 0) }
      if selection.id == parks[3].id { return (0, 4) }
      return pass >= 3 ? (2, 2) : (0, 0)
    }
    live.configureResponse = { pass, response in
      for id in response.candidates.keys {
        let pending = pass < 3 && id != parks[0].id
        response.candidateRefresh[id] = .init(
          pending: pending, retryAfterSeconds: pending ? (id == parks[3].id ? 12 : 2) : nil)
      }
    }
    var waits: [TimeInterval] = []
    let coordinator = liveCoordinator(parks: parks, live: live) { delay in
      waits.append(delay)
      live.now.addTimeInterval(delay)
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [
      parks.map(\.id), [parks[1].id, parks[2].id], [parks[1].id, parks[2].id], [parks[3].id],
    ])
    XCTAssertEqual(waits, [2, 4, 6])
    XCTAssertEqual(outcome.results.map(\.id), parks.prefix(3).map(\.id))
    XCTAssertFalse(outcome.liveCheckTimedOut)
  }

  func testMixedParkShowsExactBreakdownOnFirstRenderAndNeverRereadsFinalRows() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1]) { _, _ in (1, 1) }
    live.configureResponse = { _, response in
      response.candidateRefresh[park.id] = .init(pending: true, retryAfterSeconds: 2)
      response.operators[park.id] = [
        "Operator": .init(
          value: try ParkAvailability(knownAvailableCount: 1, knownUnavailableCount: 1,
            unknownCount: 0, totalCount: 2, lastLiveObservationAt: start, staleReportAt: start),
          refresh: .init(pending: true, retryAfterSeconds: 2),
          researchURLs: [URL(string: "https://find.shell.com/operator")!]),
        "Other": .init(
          value: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0,
            unknownCount: 2, totalCount: 2),
          refresh: .init(pending: false, retryAfterSeconds: nil)),
      ]
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { _ in
      XCTFail("One free and two final unknowns already satisfy the minimum.")
      throw CancellationError()
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(outcome.initialOperatorAvailability.count, 2)
    let snapshot = RideAvailabilitySnapshot(outcome)
    let citations = ChargingPointPresentation.results(outcome).flatMap(\.citations)
    XCTAssertEqual(citations.map(\.operatorName), ["Operator"])
    XCTAssertEqual(citations.first?.url.absoluteString, "https://find.shell.com/operator")
    let first = snapshot.availability(for: result, operatorName: "Operator")
    XCTAssertEqual(first.knownAvailableCount, 1)
    XCTAssertEqual(first.knownUnavailableCount, 1)
    XCTAssertEqual(first.staleReportAt, start)
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Other").unknownCount, 2)
    XCTAssertEqual(live.requests.count, 1)
  }

  func testVoltageEvidenceSurvivesAllUnknownStatusOnlyForTheMatchingOperator() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    let live = FilterAvailabilityStub(now: Date()) { _, _ in (0, 0) }
    let hint = Voltage800Counts(total: 1, reported: 0)
    live.configureResponse = { _, response in
      response.operators[park.id] = [
        "Operator": .init(value: try ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0,
          unknownCount: 2, totalCount: 2, voltage800: hint), refresh: nil),
        "Other": .init(value: try ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0,
          unknownCount: 2, totalCount: 2), refresh: nil),
      ]
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { _ in
      XCTFail("Equipment information must not trigger additional requests")
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    let result = try XCTUnwrap(outcome.results.first)
    let snapshot = RideAvailabilitySnapshot(outcome)
    let first = snapshot.availability(for: result, operatorName: "Operator")
    XCTAssertEqual(first.voltage800, hint)
    XCTAssertEqual(first.unknownCount, 2)
    XCTAssertFalse(first.isCurrent(at: live.now))
    XCTAssertNil(snapshot.availability(for: result, operatorName: "Other").voltage800)
    XCTAssertEqual(live.requests.count, 1)
  }

  func testSwappedOperatorCapacitiesNeverDecideAMixedParkOrPopulateItsRows() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1]) { _, _ in (0, 0) }
    live.configureResponse = { _, response in
      response.operators[park.id] = try Dictionary(uniqueKeysWithValues: ["Operator", "Other"].enumerated().map {
        index, name in
        let count = index == 0 ? 3 : 1
        return (name, OperatorAvailabilityReading(
          value: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0,
            unknownCount: count, totalCount: count),
          refresh: .init(pending: false, retryAfterSeconds: nil)))
      })
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertEqual(live.requests.count, 2)
    XCTAssertTrue(outcome.initialOperatorAvailability.isEmpty)
  }

  func testMixedParkTimeoutReusesSuppliedPartialBreakdownWithoutRestartingTheCheck() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1]) { _, _ in (1, 1) }
    live.configureResponse = { _, response in
      response.candidateRefresh[park.id] = .init(pending: true, retryAfterSeconds: 60)
      response.operators[park.id] = [
        "Operator": .init(
          value: try ParkAvailability(knownAvailableCount: 1, knownUnavailableCount: 1,
            unknownCount: 0, totalCount: 2, lastLiveObservationAt: start), refresh: nil),
        "Other": .init(
          value: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0,
            unknownCount: 2, totalCount: 2), refresh: nil),
      ]
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(live.now.timeIntervalSince(start), 120, accuracy: 0.1)
    let snapshot = RideAvailabilitySnapshot(outcome)
    XCTAssertEqual(live.requests.count, 3)
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Operator").knownAvailableCount, 1)
  }

  func testTransientFailureDuringPendingFilterRespectsRetryAfterBeforeRejectingFullPark() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1]) { attempt, _ in
      if attempt == 1 { return (0, 0) }
      if attempt == 2 { throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: 27) }
      return (0, 4)
    }
    var waits: [TimeInterval] = []
    let coordinator = liveCoordinator(parks: [park], live: live) { delay in
      waits.append(delay)
      live.now.addTimeInterval(delay)
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    XCTAssertTrue(outcome.results.isEmpty)
    XCTAssertEqual(live.requests.count, 3)
    XCTAssertGreaterThanOrEqual(try XCTUnwrap(waits.last), 27)
  }

  func testRetryAfterBeyondPendingContextFailsWithoutAnEarlyRestart() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let page = CandidateSearchPage(
      snapshotToken: "snapshot", nextCursor: nil, candidates: [park],
      coverage: coverage, availabilityContext: "live")
    let pages = CandidatePageSearcherStub(pages: [page, page])
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1]) { attempt, _ in
      if attempt == 1 { return (0, 0) }
      if attempt == 2 { throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: 120) }
      XCTFail("The HTTP backoff outlasts the signed search context")
      return (0, 4)
    }
    live.contextExpirations["live"] = live.now.addingTimeInterval(60)
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages,
      enricher: CandidateEnricherStub(distances: [park.id: Meters(51_000)]),
      resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live, now: { live.now }, sleep: { live.now.addTimeInterval($0) })
    do {
      _ = try await coordinator.search(
        preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
      XCTFail("A pending park cannot be accepted during the server's backoff")
    } catch let error as RideCandidateSearchError {
      XCTAssertEqual(error, .candidateServiceUnavailable)
    }
    XCTAssertEqual(pages.requests.count, 1)
    XCTAssertEqual(live.requests.count, 2)
  }

  func testPendingBatchIsolatesTerminalUnknownBeforeOnlyRecheckingTheOutstandingPark() async throws {
    let parks = try (1...2).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let terminal = parks[0].id
    let outstanding = parks[1].id
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1, 2, 4]) { attempt, selection in
      selection.id == outstanding && attempt >= 5 ? (0, 4) : (0, 0)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [
      [terminal, outstanding], [terminal, outstanding], [terminal], [outstanding], [outstanding],
    ])
    XCTAssertEqual(outcome.results.map(\.id), [terminal])
    let reading = try XCTUnwrap(outcome.initialAvailability.first { $0.key.id == terminal }?.value)
    XCTAssertFalse(reading.refreshPending)
    XCTAssertEqual(reading.value.unknownCount, 4)
  }

  func testExpiredPendingContextRestartsWithFreshCandidatesAndAvailability() async throws {
    let first = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let replacement = try makeBackendCandidate(index: 2, lowerBoundKilometers: 10)
    for rejectedByService in [false, true] {
      let pages = CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "first", nextCursor: nil, candidates: [first],
          coverage: coverage, availabilityContext: "expiring"),
        .init(
          snapshotToken: "replacement", nextCursor: nil, candidates: [replacement],
          coverage: coverage, availabilityContext: "fresh"),
      ])
      let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1], retryAfterSeconds: 12) {
        attempt, selection in
        if attempt == 1 { return (0, 0) }
        if selection.id == first.id { throw ChargingAvailabilityError.contextUnavailable }
        return (2, 2)
      }
      if !rejectedByService {
        live.contextExpirations["expiring"] = live.now.addingTimeInterval(1)
      }
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: pages,
        enricher: CandidateEnricherStub(distances: [first.id: Meters(51_000), replacement.id: Meters(52_000)]),
        resultChecker: ChargingResultCheckerStub(),
        availabilityFetcher: live, now: { live.now }, sleep: { live.now.addTimeInterval($0) })
      let outcome = try await coordinator.search(
        preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

      XCTAssertEqual(pages.requests.count, 2)
      XCTAssertTrue(pages.requests.allSatisfy { $0.snapshotToken == nil && $0.cursor == nil })
      XCTAssertEqual(live.requests.count, rejectedByService ? 3 : 2)
      XCTAssertEqual(outcome.availabilityContext, "fresh")
      XCTAssertEqual(outcome.results.map(\.id), [replacement.id])
      XCTAssertEqual(outcome.initialAvailability.keys.map(\.id), [replacement.id])
    }
  }

  func testExpiredSwissRejectionIsRecheckedWhileAnotherParkWasPending() async throws {
    let parks = try (1...2).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let now = Date()
    let live = FilterAvailabilityStub(
      now: now, observedAt: now.addingTimeInterval(5 - ParkAvailability.maximumLiveAge),
      pendingRequests: [1], retryAfterSeconds: 12
    ) { attempt, selection in
      if selection.id == parks[0].id { return (0, 4) }
      return attempt == 1 ? (0, 0) : (2, 2)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { delay in
      live.now.addTimeInterval(delay)
      live.observedAt = live.now
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

    XCTAssertEqual(outcome.results.map(\.id), [parks[1].id])
    let reads = live.requests.flatMap { $0 }.map(\.id)
    XCTAssertEqual(reads.filter { $0 == parks[0].id }.count, 2)
    XCTAssertEqual(reads.filter { $0 == parks[1].id }.count, 2)
  }

  func testSwissReadingAlreadyExpiredOnArrivalIsUnknownWithoutDiscardingFreshPeers() async throws {
    let parks = try (1...3).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date()) { attempt, selection in
      guard attempt == 1 else {
        XCTFail("An already expired observation must not trigger an immediate read loop")
        throw CancellationError()
      }
      return selection.id == parks[1].id ? (2, 2) : (0, 4)
    }
    live.observationTimes[parks[0].id] = live.now.addingTimeInterval(-ParkAvailability.maximumLiveAge)
    let coordinator = liveCoordinator(parks: parks, live: live) { _ in
      XCTFail("There is no pending refresh")
      throw CancellationError()
    }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))

    XCTAssertEqual(live.requests.count, 1)
    XCTAssertEqual(outcome.results.map(\.id), [parks[0].id, parks[1].id])
    let current = try XCTUnwrap(outcome.initialAvailability.first { $0.key.id == parks[1].id }?.value)
    XCTAssertEqual(current.value.knownAvailableCount, 2)
    XCTAssertEqual(current.value.knownUnavailableCount, 2)
  }

  func testCancellingPendingFilterWaitStopsBeforePublishingOrReadingAnotherPark() async throws {
    let parks = try (1...6).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1, 2, 3]) { _, selection in
      selection.id == parks[0].id ? (0, 0) : (2, 2)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { delay in
      if live.requests.count == 2 { throw CancellationError() }
      live.now.addTimeInterval(delay)
    }
    do {
      _ = try await coordinator.search(
        preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
      XCTFail("Cancelled availability checks must not publish the pending park")
    } catch is CancellationError {}
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.prefix(5).map(\.id), [parks[0].id]])
  }

  private func liveCoordinator(
    parks: [BackendCandidate], live: FilterAvailabilityStub,
    checker: ChargingResultCheckerStub? = nil,
    sleep: @escaping @MainActor (TimeInterval) async throws -> Void
  ) -> RideCandidateSearchCoordinator {
    RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil, candidates: parks, coverage: coverage,
          availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(
        distances: Dictionary(
          uniqueKeysWithValues: parks.enumerated().map {
            ($0.element.id, Meters(51_000 + $0.offset * 1_000))
          })),
      resultChecker: checker ?? ChargingResultCheckerStub(),
      availabilityFetcher: live, now: { live.now }, sleep: sleep)
  }

  func testCancellationReturnsWhileSharedAuthenticationIsStillWaiting() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let (started, notify) = AsyncStream<Void>.makeStream()
    let (authentication, release) = AsyncStream<Void>.makeStream()
    let live = FilterAvailabilityStub(
      now: Date(),
      beforeResponse: {
        notify.finish()
        // The token provider shares this work between callers and awaits its own task.
        let sharedToken = Task { for await _ in authentication {} }
        await sharedToken.value
      },
      counts: { _, _ in (2, 2) })
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil, candidates: [park],
          coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(distances: [park.id: Meters(55_000)]),
      resultChecker: ChargingResultCheckerStub(), availabilityFetcher: live)
    let ride = try preparedRide(distanceRange: .kilometers50To100, minimumFree: .two)
    let search = Task { try await coordinator.search(preparedRide: ride) }
    for await _ in started {}
    var requiredRelease = false
    let watchdog = Task {
      try await Task.sleep(for: .seconds(2))
      requiredRelease = true
      release.finish()
    }
    defer {
      watchdog.cancel()
      release.finish()
    }
    search.cancel()
    do {
      _ = try await search.value
      XCTFail("Cancelled search should propagate cancellation")
    } catch is CancellationError {}
    XCTAssertFalse(requiredRelease)
  }

  private func reviewedLive(_ counts: [UUID: (total: Int, free: Int)]) -> FilterAvailabilityStub {
    let now = Date()
    let live = FilterAvailabilityStub(now: now) { _, selection in (selection.expectedChargingPoints, 0) }
    live.configureResponse = { _, batch in
      var values = batch.candidates
      for (id, count) in counts where values[id] != nil {
        values[id] = try ParkAvailability(
          knownAvailableCount: count.free, knownUnavailableCount: count.total - count.free,
          unknownCount: 0, totalCount: count.total, lastLiveObservationAt: count.total > 0 ? now : nil)
      }
      batch = ChargingAvailabilityBatch(
        generatedAt: now, contextExpiresAt: batch.contextExpiresAt,
        refreshPending: false, retryAfterSeconds: nil, candidates: values)
      for (id, count) in counts where values[id] != nil {
        batch.singleVerifiedTotals[id] = count.total
        batch.singleOperatorSources[id] = [
          URL(string: "https://ladestopp.de/station/42")!, URL(string: "https://pumpapp.co/station/42")!,
        ]
      }
    }
    return live
  }

  func testVerifiedCapacityRefillsRejectedSlotsEvenWithoutAFreeMinimum() async throws {
    let parks = try (1...8).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let live = reviewedLive([parks[0].id: (0, 0), parks[1].id: (3, 3), parks[2].id: (8, 1)])
    let coordinator = liveCoordinator(parks: parks, live: live) { _ in XCTFail("No pending readings") }
    let outcome = try await coordinator.search(preparedRide: preparedRide(distanceRange: .kilometers50To100))
    XCTAssertEqual(outcome.results.map(\.id), parks[2...6].map(\.id))
    XCTAssertEqual(live.requests.map(\.count), [5, 2])
    let first = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(first.chargingPointCount, 8)
    XCTAssertEqual(first.candidate.park.chargingPointCount, 4)
    XCTAssertEqual(ChargingAvailabilitySelection.from([first]).first?.expectedChargingPoints, 4)
    let presentation = try XCTUnwrap(ChargingPointPresentation.results(outcome).first)
    XCTAssertEqual(presentation.chargingPointCount, 8)
    XCTAssertEqual(presentation.citations.map(\.id), [1, 2])
    XCTAssertEqual(presentation.citations.map(\.rank), [1, 1])
    XCTAssertEqual(RideAvailabilitySnapshot(outcome).availability(for: first, operatorName: "Operator")
      .knownAvailableCount, 1)
  }

  func testPendingCapacityReviewCanQualifyAnInitiallyTooSmallPark() async throws {
    let park = try operatorPark(1, "JET", meters: 0, count: 2)
    let live = reviewedLive([park.id: (8, 6)])
    let review = live.configureResponse
    live.configureResponse = { pass, batch in
      if pass == 1 {
        batch = ChargingAvailabilityBatch(
          generatedAt: batch.generatedAt, contextExpiresAt: batch.contextExpiresAt,
          refreshPending: true, retryAfterSeconds: 2, candidates: [
            park.id: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0,
              unknownCount: 2, totalCount: 2)
          ], candidateRefresh: [park.id: .init(pending: true, retryAfterSeconds: 2)])
      } else {
        try review(pass, &batch)
      }
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .four))
    XCTAssertEqual(live.requests.map { $0.first?.expectedChargingPoints }, [2, 2])
    XCTAssertEqual(outcome.results.first?.chargingPointCount, 8)
    XCTAssertEqual(ChargingPointPresentation.results(outcome).first?.citations.count, 2)
  }

  func testVerifiedCountsApplyToEachRestaurantMemberBeforeGroupingAndRanking() async throws {
    let parks = try (1...3).map {
      try makeBackendCandidate(index: $0, lowerBoundKilometers: 10, foodPOIID: $0 == 2 ? "another" : "shared")
    }
    let live = reviewedLive([parks[0].id: (6, 1), parks[2].id: (7, 6)])
    let coordinator = liveCoordinator(parks: parks, live: live) { _ in XCTFail("No pending readings") }
    let outcome = try await coordinator.search(preparedRide: preparedRide(
      distanceRange: .kilometers50To100, foodChain: .mcdonalds, minimumFree: .four))
    XCTAssertEqual(outcome.results.map(\.id), [parks[1].id, parks[2].id])
    let grouped = try XCTUnwrap(outcome.results.last)
    XCTAssertEqual(grouped.applePlaceGroupID, "restaurant:shared")
    XCTAssertEqual(grouped.placeLookupCandidates.map(\.id), [parks[0].id, parks[2].id])
    XCTAssertEqual(grouped.chargingPointCount, 7)
    XCTAssertEqual(RideAvailabilitySnapshot(outcome).availability(for: grouped, operatorName: "Operator")
      .knownAvailableCount, 6)
  }

  func testPreferredGroupsRequireASurvivingAnchorAndUseCorrectedOperatorCounts() async throws {
    let jet = try operatorPark(1, "JET", meters: 0)
    let other = try operatorPark(2, "Allego", meters: 100)
    let ewe = try operatorPark(3, "EWE Go", meters: 2_000, count: 2)
    let live = reviewedLive([jet.id: (0, 0), ewe.id: (6, 4)])
    let coordinator = liveCoordinator(parks: [jet, other, ewe], live: live) { _ in XCTFail("No pending readings") }
    let outcome = try await coordinator.search(preparedRide: preparedRide(
      distanceRange: .kilometers50To100, minimumFree: .four, nearPreferredOperators: true))
    XCTAssertEqual(outcome.results.map(\.id), [ewe.id])
    XCTAssertEqual(outcome.results.first?.chargingPointCount, 6)
    XCTAssertEqual(outcome.results.first?.isPreferredOperatorGroup, true)
  }

  func testEqualAggregateCanHideOneZeroAndOneExpandedOperator() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10, mixed: true)
    let start = Date()
    let live = FilterAvailabilityStub(now: start) { _, _ in (3, 1) }
    live.configureResponse = { _, batch in
      batch.operators[park.id] = [
        "Operator": .init(
          value: try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 0, totalCount: 0),
          refresh: nil, researchURLs: [URL(string: "https://ladestopp.de/one")!], verifiedTotal: 0),
        "Other": .init(
          value: try ParkAvailability(knownAvailableCount: 3, knownUnavailableCount: 1,
            unknownCount: 0, totalCount: 4, lastLiveObservationAt: start),
          refresh: nil, researchURLs: [URL(string: "https://ladestopp.de/two")!], verifiedTotal: 4),
      ]
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { _ in XCTFail("No pending readings") }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(result.operatorChargingPoints.map(\.name), ["Other"])
    XCTAssertEqual(result.chargingPointCount, 4)
    XCTAssertEqual(ChargingAvailabilitySelection.from([result]).first?.operatorNames, ["Operator", "Other"])
    let presentation = try XCTUnwrap(ChargingPointPresentation.results(outcome).first)
    XCTAssertEqual(presentation.citations.map(\.operatorName), ["Other"])
    XCTAssertEqual(RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: "Other")
      .knownAvailableCount, 3)
    XCTAssertEqual(live.requests.count, 1)
  }

  func testDisabledFilterIncludesOccupiedResultWithFinalStatusBeforeDisplay() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let live = FilterAvailabilityStub(now: Date()) { _, _ in (0, 4) }
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: CandidatePageSearcherStub(pages: [
        .init(
          snapshotToken: "snapshot", nextCursor: nil,
          candidates: [park], coverage: coverage, availabilityContext: "live")
      ]),
      enricher: CandidateEnricherStub(distances: [park.id: Meters(55_000)]),
      resultChecker: ChargingResultCheckerStub(),
      availabilityFetcher: live)
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100))
    XCTAssertEqual(outcome.results.map(\.id), [park.id])
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [[park.id]])
    let result = try XCTUnwrap(outcome.results.first)
    let name = try XCTUnwrap(result.operatorChargingPoints.first?.name)
    XCTAssertEqual(RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: name)
      .knownUnavailableCount, 4)
  }

  func testDisabledFilterChecksOnlyFinalFiveAndWaitsForOutstandingReports() async throws {
    let parks = try (1...8).map { try makeBackendCandidate(index: $0, lowerBoundKilometers: 10) }
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1], retryAfterSeconds: 4) { pass, selection in
      if selection.id == parks[0].id { return pass == 1 ? (1, 0) : (3, 1) }
      return (0, 4)
    }
    let coordinator = liveCoordinator(parks: parks, live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(preparedRide: preparedRide(distanceRange: .kilometers50To100))
    XCTAssertEqual(outcome.results.map(\.id), parks.prefix(5).map(\.id))
    XCTAssertEqual(live.requests.map { $0.map(\.id) }, [parks.prefix(5).map(\.id), [parks[0].id]])
    XCTAssertEqual(outcome.availabilityEvaluatedAt.timeIntervalSince(start), 4, accuracy: 0.1)
    let result = try XCTUnwrap(outcome.results.first)
    XCTAssertEqual(RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: "Operator")
      .knownAvailableCount, 3)
  }

  func testDisabledFilterFinalizesPartialResultAtBatchDeadline() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1, 2, 3], retryAfterSeconds: 60) { _, _ in (1, 2) }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(preparedRide: preparedRide(distanceRange: .kilometers50To100))
    XCTAssertTrue(outcome.liveCheckTimedOut)
    XCTAssertEqual(outcome.availabilityEvaluatedAt.timeIntervalSince(start), 120, accuracy: 0.1)
    let result = try XCTUnwrap(outcome.results.first)
    let value = RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: "Operator")
    XCTAssertEqual(value.knownAvailableCount, 1)
    XCTAssertEqual(value.knownUnavailableCount, 2)
    XCTAssertEqual(value.unknownCount, 1)
    XCTAssertEqual(live.requests.count, 3)
  }

  func testFirstListWaitsForFinalStatusAndOnlyManualRefreshChangesIt() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let ride = try preparedRide(distanceRange: .kilometers50To100, minimumFree: .one)
    var draft = RideSearchDraft(destination: try SavedDestination(
      displayName: "Destination", coordinate: XCTUnwrap(ride.route.polyline.coordinates.last)))
    draft.criteria = ride.request.criteria
    let pages = CandidatePageSearcherStub(pages: ["first", "manual"].map { context in
      CandidateSearchPage(snapshotToken: context, nextCursor: nil, candidates: [park],
        coverage: coverage, availabilityContext: context)
    })
    let live = FilterAvailabilityStub(now: Date(), pendingRequests: [1]) { pass, _ in
      switch pass {
      case 1: (1, 0)
      case 2: (3, 1)
      default: (0, 4)
      }
    }
    weak var activeModel: RidePreparationViewModel?
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: pages, enricher: CandidateEnricherStub(distances: [park.id: Meters(55_000)]),
      resultChecker: ChargingResultCheckerStub(), availabilityFetcher: live, now: { live.now },
      sleep: { delay in
        XCTAssertEqual(activeModel?.candidateSearchState, .searching)
        live.now.addTimeInterval(delay)
      })
    let model = RidePreparationViewModel(
      draft: draft, locationProvider: LocationProviderStub(result: .success(ride.origin)),
      routePlanner: RoutePlannerStub(result: .success(ride.route)), candidateSearcher: coordinator)
    activeModel = model
    await model.prepareRouteAndSearch()
    guard case .results(let first) = model.candidateSearchState else { return XCTFail("Expected first list") }
    let result = try XCTUnwrap(first.results.first)
    XCTAssertEqual(live.requests.count, 2)
    live.now.addTimeInterval(3_601)
    await model.prepareRouteAndSearch() // SwiftUI task on return
    XCTAssertEqual(model.candidateSearchState, .results(first))
    XCTAssertEqual(RideAvailabilitySnapshot(first).availability(for: result, operatorName: "Operator")
      .knownAvailableCount, 3)
    XCTAssertEqual(live.requests.count, 2)
    live.observedAt = live.now
    await model.searchCandidates()
    guard case .noResults = model.candidateSearchState else { return XCTFail("The park is now full") }
    XCTAssertEqual(pages.requests.count, 2)
    XCTAssertEqual(live.requests.count, 3)
  }

  func testPendingPlaceholderKeepsKnownUnavailableAtTheDeadline() async throws {
    let park = try makeBackendCandidate(index: 1, lowerBoundKilometers: 10)
    let start = Date()
    let live = FilterAvailabilityStub(now: start, pendingRequests: [1, 2, 3, 4], retryAfterSeconds: 45) {
      pass, _ in pass == 1 ? (1, 2) : (0, 0)
    }
    live.configureResponse = { pass, response in
      if pass == 1 { response.singleOperatorSources[park.id] = [URL(string: "https://www.jet.de/first")!] }
    }
    let coordinator = liveCoordinator(parks: [park], live: live) { live.now.addTimeInterval($0) }
    let outcome = try await coordinator.search(
      preparedRide: preparedRide(distanceRange: .kilometers50To100, minimumFree: .two))
    let result = try XCTUnwrap(outcome.results.first)
    let status = RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: "Operator")
    XCTAssertEqual(status.knownAvailableCount, 1)
    XCTAssertEqual(status.knownUnavailableCount, 2)
    XCTAssertEqual(status.unknownCount, 1)
    XCTAssertEqual(ChargingPointPresentation.results(outcome).first?.citations.first?.url.absoluteString,
      "https://www.jet.de/first")
    XCTAssertEqual(live.requests.count, 4)
    XCTAssertTrue(outcome.liveCheckTimedOut)
  }

  private func assertInvalidResponse(from coordinator: RideCandidateSearchCoordinator) async {
    do {
      _ = try await coordinator.search(
        preparedRide: try preparedRide(distanceRange: .kilometers50To100)
      )
      XCTFail("Expected an invalid candidate response")
    } catch let error as RideCandidateSearchError {
      XCTAssertEqual(error, .candidateResponseInvalid)
    } catch {
      XCTFail("Expected an invalid candidate response, got \(error)")
    }
  }

  private var coverage: CandidateSearchCoverage {
    CandidateSearchCoverage(
      status: .complete,
      activeSourceIDs: ["bundesnetzagentur_ladesaeulenregister"],
      unavailableSourceIDs: [],
      projectionUpdatedAt: Date(timeIntervalSince1970: 0)
    )
  }

  private func preparedRide(
    distanceRange: DistanceRangeOption,
    foodChain: FoodChain? = nil,
    minimumFree: MinimumAvailableChargingPointsOption? = nil,
    minimumPoints: MinimumChargingPointsOption = .four,
    minimumPower: MinimumPowerOption = .oneHundred,
    nearPreferredOperators: Bool = false
  ) throws -> PreparedRideSearch {
    let origin = try Coordinate(latitude: 52, longitude: 10)
    let destination = try Coordinate(latitude: 53, longitude: 11)
    let criteria = RideCriteria(
      distanceRange: distanceRange,
      minimumChargingPoints: minimumPoints,
      minimumAvailableChargingPoints: minimumFree,
      minimumPower: minimumPower,
      foodChain: foodChain,
      nearPreferredOperators: nearPreferredOperators
    )
    let polyline = try RoutePolyline(coordinates: [origin, destination])
    return PreparedRideSearch(
      origin: origin,
      route: PlannedRoute(
        polyline: polyline,
        actualDrivingDistance: Meters(150_000),
        expectedTravelTimeSeconds: 7_200
      ),
      request: RouteSearchRequest(
        requestID: UUID(uuidString: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")!,
        route: polyline,
        criteria: criteria
      )
    )
  }

  private func operatorPark(
    _ index: Int, _ name: String, meters: Int, count: Int = 4, lookupMeters: Int? = nil
  ) throws -> BackendCandidate {
    // Approximate northward offsets. The nearest tested distance to the 500 m boundary is 480 m.
    func coordinate(_ offset: Int) throws -> Coordinate {
      try Coordinate(latitude: 52.32 + Double(offset) / 111_300, longitude: 10.32)
    }
    let pin = try coordinate(meters)
    let lookup = try ChargingLocationLookup(
      id: UUID(), operatorName: name, coordinate: coordinate(lookupMeters ?? meters),
      address: ChargingLocationAddress())
    let park = try ChargingPark(
      id: UUID(uuidString: String(format: "10000000-0000-4000-8000-%012d", index))!,
      name: name, coordinate: pin, navigationCoordinate: pin,
      operatorChargingPoints: [OperatorChargingPointSummary(name: name, chargingPointCount: count)],
      chargingPointCount: count,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: count, totalCount: count),
      maximumPower: Kilowatts(300), sourceReferences: [], locationLookups: [lookup])
    return BackendCandidate(
      park: park, distanceFromRoute: Meters(1_000), straightLineLowerBound: Meters(40_000))
  }

  private func makeBackendCandidate(
    index: Int,
    lowerBoundKilometers: Int,
    foodPOIID: String? = nil,
    mixed: Bool = false
  ) throws -> BackendCandidate {
    let id = UUID(uuidString: String(format: "10000000-0000-4000-8000-%012d", index))!
    let coordinate = try Coordinate(latitude: 52, longitude: 10 + Double(index) / 100)
    let source = try DataSourceReference(
      sourceID: "bundesnetzagentur",
      sourceRecordID: "\(index)",
      qualityTier: .authority,
      observedAt: Date(timeIntervalSince1970: 0),
      fetchedAt: Date(timeIntervalSince1970: 0)
    )
    let park = try ChargingPark(
      id: id,
      name: "Park \(index)",
      coordinate: coordinate,
      navigationCoordinate: coordinate,
      operatorChargingPoints: mixed ? [
        try OperatorChargingPointSummary(name: "Operator", chargingPointCount: 2),
        try OperatorChargingPointSummary(name: "Other", chargingPointCount: 2),
      ] : [
        try OperatorChargingPointSummary(name: "Operator", chargingPointCount: 4)
      ],
      chargingPointCount: 4,
      availability: ParkAvailability(
        knownAvailableCount: 0,
        knownUnavailableCount: 0,
        unknownCount: 4,
        totalCount: 4
      ),
      maximumPower: Kilowatts(150),
      sourceReferences: [source]
    )
    let foodPOIs: [FoodPOI]
    if let foodPOIID {
      foodPOIs = [
        try FoodPOI(
          id: foodPOIID,
          chain: .mcdonalds,
          name: "McDonald's",
          coordinate: coordinate,
          distanceFromPark: Meters(100),
          openingStatus: .unknown
        )
      ]
    } else {
      foodPOIs = []
    }
    return BackendCandidate(
      park: park,
      distanceFromRoute: Meters(1_000),
      straightLineLowerBound: Meters(lowerBoundKilometers * 1_000),
      foodPOIs: foodPOIs
    )
  }
}

@available(iOS 26.0, *)
extension RideCandidateSearchCoordinatorTests {
  func testPersistentChargerSkipsSearchAndResolvesOnceForNavigation() async throws {
    let site = try ChargingPlaceFixture()
    let store = try await site.confirmOnce()
    var lookups = 0
    let matched = try site.item()
    let resolver = MapKitApplePlaceResolver(
      placeIDs: store,
      lookupID: { identifier in
        lookups += 1
        XCTAssertEqual(identifier.rawValue, site.placeID)
        return matched
      },
      performSearch: { _ in
        XCTFail("The confirmed place does not need another search")
        return []
      })
    let checker = AppleChargingResultChecker(placeChecker: resolver)
    checker.beginSearch()
    let operators = try await checker.confirmedOperatorNames(in: site.result)
    XCTAssertEqual(operators, [site.name])
    XCTAssertEqual(lookups, 0)
    let first = try await site.resolve(resolver)
    let second = try await site.resolve(resolver)
    XCTAssertTrue(first === matched && second === matched)
    XCTAssertEqual(lookups, 1)
  }

  func testPersistentChargerRequiresUnchangedOperatorLocationAndCarriageway() async throws {
    let site = try ChargingPlaceFixture()
    let store = try await site.confirmOnce()
    let resolver = MapKitApplePlaceResolver(
      placeIDs: store,
      lookupID: { _ in
        XCTFail("A different site must not request the old Apple ID")
        return nil
      },
      performSearch: { _ in [] })
    XCTAssertEqual(site.confirmedID(resolver), site.placeID)
    for changed in try [
      ChargingPlaceFixture(name: "Fastned"),
      ChargingPlaceFixture(latitude: 48.0595),
      ChargingPlaceFixture(houseNumber: "2"),
      ChargingPlaceFixture(power: 300),
      ChargingPlaceFixture(opposite: Coordinate(latitude: 48.058328, longitude: 10.847694)),
    ] {
      XCTAssertNil(changed.confirmedID(resolver))
      let result = try await changed.resolve(resolver)
      XCTAssertNil(result)
    }
    XCTAssertEqual(site.confirmedID(resolver), site.placeID)
  }

  func testPersistentChargerRejectsAnUnrelatedReturnedPlaceBeforeHandoff() async throws {
    let site = try ChargingPlaceFixture()
    let wrongCategory = try site.item()
    wrongCategory.pointOfInterestCategory = .restaurant
    for unrelated in try [
      wrongCategory,
      site.item(identifier: "I2FC306F736AB30C7"),
      ChargingPlaceFixture(name: "Fastned").item(),
      ChargingPlaceFixture(latitude: 48.07).item(),
    ] {
      let store = try await site.confirmOnce()
      var searches = 0
      let resolver = MapKitApplePlaceResolver(
        placeIDs: store, lookupID: { _ in unrelated },
        performSearch: { _ in
          searches += 1
          return []
        })
      let result = try await site.resolve(resolver)
      XCTAssertNil(result)
      XCTAssertGreaterThan(searches, 0)
      XCTAssertNil(site.confirmedID(resolver))
    }
  }

  func testMissingApplePlaceIdentifierNeverConfirmsANewSearch() async throws {
    let site = try ChargingPlaceFixture()
    let store = TestChargingPlaceIDs()
    let item = try site.item()
    item.testIdentifier = nil
    var searches = 0
    let resolver = MapKitApplePlaceResolver(
      placeIDs: store,
      performSearch: { _ in
        searches += 1
        return [item]
      })
    let checker = AppleChargingResultChecker(placeChecker: resolver)
    for _ in 1...2 {
      checker.beginSearch()
      _ = try await checker.confirmedOperatorNames(in: site.result)
      XCTAssertTrue(store.values.isEmpty)
    }
    XCTAssertGreaterThanOrEqual(searches, 2)
  }

  func testInvalidPersistentChargerIsRemovedBeforeOrdinarySearchFindsItsReplacement() async throws {
    let site = try ChargingPlaceFixture()
    let replacement = try site.item(identifier: "I2FC306F736AB30C7")
    for throwsNotFound in [false, true] {
      let store = try await site.confirmOnce()
      var searches = 0
      let resolver = MapKitApplePlaceResolver(
        placeIDs: store,
        lookupID: { identifier in
          XCTAssertEqual(identifier.rawValue, site.placeID)
          if throwsNotFound {
            throw NSError(domain: MKErrorDomain, code: Int(MKError.Code.placemarkNotFound.rawValue))
          }
          return nil
        },
        performSearch: { _ in
          XCTAssertTrue(store.values.isEmpty)
          searches += 1
          return [replacement]
        })
      let result = try await site.resolve(resolver)
      XCTAssertTrue(result === replacement)
      XCTAssertEqual(searches, 1)
      resolver.resetChargingPlaceChecks()
      XCTAssertEqual(site.confirmedID(resolver), replacement.identifier?.rawValue)
    }
  }

  func testTemporaryAppleLookupFailurePreservesConfirmedPlaceWithoutSearchingAgain() async throws {
    let site = try ChargingPlaceFixture()
    let store = try await site.confirmOnce()
    let resolver = MapKitApplePlaceResolver(
      placeIDs: store,
      lookupID: { _ in throw URLError(.timedOut) },
      performSearch: { _ in
        XCTFail("A transient error does not invalidate a place")
        return []
      })
    do {
      _ = try await site.resolve(resolver)
      XCTFail("A failed lookup cannot confirm the navigation target")
    } catch {
      XCTAssertEqual((error as NSError).domain, NSURLErrorDomain)
      XCTAssertEqual((error as NSError).code, URLError.Code.timedOut.rawValue)
    }
    resolver.resetChargingPlaceChecks()
    XCTAssertEqual(site.confirmedID(resolver), site.placeID)
  }
}

@MainActor
private final class TestChargingPlaceIDs: ChargingPlaceIDStoring {
  private(set) var values = [String: String]()

  func value(for key: String) -> String? { values[key] }
  func set(_ identifier: String?, for key: String) { values[key] = identifier }
}

@available(iOS 26.0, *)
@MainActor
private struct ChargingPlaceFixture {
  let name: String
  let placeID = "I7E598728CF9F41B5"
  let result: RouteSearchResult
  private let park: ChargingPark

  // Keep the park and installation IDs stable when just one piece of evidence changes.
  init(
    name: String = "IONITY", latitude: Double = 48.059266,
    houseNumber: String = "1", power: Int = 350, opposite: Coordinate? = nil
  ) throws {
    self.name = name
    let coordinate = try Coordinate(latitude: latitude, longitude: 10.846791)
    let lookup = try ChargingLocationLookup(
      id: XCTUnwrap(UUID(uuidString: "61A92312-1028-45E2-8B1E-50143EC6211A")),
      operatorName: name, coordinate: coordinate,
      address: ChargingLocationAddress(
        street: "Stadtwaldstraße", houseNumber: houseNumber,
        postalCode: "86899", city: "Landsberg am Lech")
    )
    park = try ChargingPark(
      id: XCTUnwrap(UUID(uuidString: "C59805FE-293E-4547-8E9A-F89878937B19")), name: "Campus",
      coordinate: coordinate, navigationCoordinate: coordinate,
      oppositeServiceAreaCoordinate: opposite,
      operatorChargingPoints: [OperatorChargingPointSummary(name: name, chargingPointCount: 6)],
      chargingPointCount: 6,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 6, totalCount: 6),
      maximumPower: Kilowatts(power), sourceReferences: [], locationLookups: [lookup])
    result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: Meters(100), actualDrivingDistance: Meters(60_000),
        foodPOIs: []), matchingFoodPOI: nil)
  }

  func item(identifier: String? = nil) throws -> IdentifiedChargingTestItem {
    let item = IdentifiedChargingTestItem(
      location: CLLocation(
        latitude: park.coordinate.latitude, longitude: park.coordinate.longitude),
      address: MKAddress(
        fullAddress: "Stadtwaldstraße 1, 86899 Landsberg am Lech", shortAddress: nil))
    item.testIdentifier = try XCTUnwrap(MKMapItem.Identifier(rawValue: identifier ?? placeID))
    item.name = name
    item.pointOfInterestCategory = .evCharger
    return item
  }

  func confirmOnce() async throws -> TestChargingPlaceIDs {
    let store = TestChargingPlaceIDs()
    let place = try item()
    let resolver = MapKitApplePlaceResolver(
      placeIDs: store,
      lookupID: { _ in
        XCTFail("No identifier has been confirmed yet")
        return nil
      },
      performSearch: { _ in [place] })
    let first = try await resolve(resolver)
    XCTAssertTrue(first === place)
    XCTAssertEqual(Array(store.values.values), [placeID])
    return store
  }

  func resolve(_ resolver: MapKitApplePlaceResolver) async throws -> MKMapItem? {
    try await resolver.checkChargingPlace(
      park: park, operatorName: name, relatedLocations: park.locationLookups,
      resultGroup: AppleChargingPlaceResultGroup(result: result))
  }

  func confirmedID(_ resolver: MapKitApplePlaceResolver) -> String? {
    resolver.confirmedIdentifier(
      park: park, operatorName: name, relatedLocations: park.locationLookups,
      resultGroup: AppleChargingPlaceResultGroup(result: result))
  }
}

private final class IdentifiedChargingTestItem: MKMapItem {
  var testIdentifier: MKMapItem.Identifier?
  override var identifier: MKMapItem.Identifier? { testIdentifier }
}

@MainActor
final class ChargingResultCheckerStub: ChargingResultChecking {
  let check: (RouteSearchResult) throws -> Set<String>
  private(set) var checkedResults: [RouteSearchResult] = []

  init(
    check: @escaping (RouteSearchResult) throws -> Set<String> = {
      Set($0.operatorChargingPoints.map(\.name))
    }
  ) {
    self.check = check
  }

  func beginSearch() { checkedResults = [] }

  func confirmedOperatorNames(in result: RouteSearchResult) async throws -> Set<String> {
    checkedResults.append(result)
    return try check(result)
  }
}

@MainActor
private final class CandidatePageSearcherStub: CandidatePageSearching {
  private var responses: [Result<CandidateSearchPage, CandidateSearchServiceError>]
  private(set) var requests: [RouteSearchRequest] = []

  init(pages: [CandidateSearchPage]) {
    responses = pages.map { .success($0) }
  }

  init(responses: [Result<CandidateSearchPage, CandidateSearchServiceError>]) {
    self.responses = responses
  }

  func search(request: RouteSearchRequest) async throws -> CandidateSearchPage {
    requests.append(request)
    guard !responses.isEmpty else {
      throw CandidateSearchServiceError.invalidResponse
    }
    return try responses.removeFirst().get()
  }
}

@MainActor
private final class CandidateEnricherStub: CandidateEnriching {
  let distances: [UUID: Meters]
  let failedIDs: Set<UUID>
  private(set) var requestedIDs: [UUID] = []

  init(distances: [UUID: Meters], failedIDs: Set<UUID> = []) {
    self.distances = distances
    self.failedIDs = failedIDs
  }

  func drivingRoute(
    for candidate: BackendCandidate, from origin: Coordinate, includeApproach: Bool
  ) async throws -> CandidateDrivingRoute {
    requestedIDs.append(candidate.id)
    guard !failedIDs.contains(candidate.id), let distance = distances[candidate.id] else {
      throw RoutePlanningError.noRoute
    }
    return CandidateDrivingRoute(distance: distance, approach: nil)
  }
}

@MainActor
final class FilterAvailabilityStub: ChargingAvailabilityFetching {
  var now: Date
  var configureResponse: (Int, inout ChargingAvailabilityBatch) throws -> Void = { _, _ in }
  var requestDuration: TimeInterval = 0
  var contextExpirations: [String: Date] = [:]
  var observationTimes: [UUID: Date] = [:]
  var observedAt: Date
  let validUntil: Date?
  let pendingRequests: Set<Int>
  let retryAfterSeconds: TimeInterval
  let counts: (Int, ChargingAvailabilitySelection) throws -> (Int, Int)
  let beforeResponse: @MainActor () async -> Void
  private(set) var requests: [[ChargingAvailabilitySelection]] = []

  init(
    now: Date, observedAt: Date? = nil, validUntil: Date? = nil,
    pendingRequests: Set<Int> = [], retryAfterSeconds: TimeInterval = 2,
    beforeResponse: @escaping @MainActor () async -> Void = {},
    counts: @escaping (Int, ChargingAvailabilitySelection) throws -> (Int, Int)
  ) {
    self.now = now
    self.observedAt = observedAt ?? now
    self.validUntil = validUntil
    self.pendingRequests = pendingRequests
    self.retryAfterSeconds = retryAfterSeconds
    self.beforeResponse = beforeResponse
    self.counts = counts
  }

  func fetchAvailability(context: String, candidates: [ChargingAvailabilitySelection]) async throws
    -> ChargingAvailabilityBatch
  {
    requests.append(candidates)
    await beforeResponse()
    now.addTimeInterval(requestDuration)
    var values: [UUID: ParkAvailability] = [:]
    for selection in candidates {
      let (available, unavailable) = try counts(requests.count, selection)
      values[selection.id] = try ParkAvailability(
        knownAvailableCount: available, knownUnavailableCount: unavailable,
        unknownCount: selection.expectedChargingPoints - available - unavailable,
        totalCount: selection.expectedChargingPoints,
        lastLiveObservationAt: available + unavailable > 0 ? observationTimes[selection.id] ?? observedAt : nil,
        validUntil: validUntil)
    }
    let expiresAt = contextExpirations[context] ?? now.addingTimeInterval(3_600)
    contextExpirations[context] = expiresAt
    var response = ChargingAvailabilityBatch(
      generatedAt: now, contextExpiresAt: expiresAt,
      refreshPending: pendingRequests.contains(requests.count), retryAfterSeconds: retryAfterSeconds,
      candidates: values)
    try configureResponse(requests.count, &response)
    return response
  }
}
