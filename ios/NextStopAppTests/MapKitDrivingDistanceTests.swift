import MapKit
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class MapKitDrivingDistanceTests: XCTestCase {
  func testZeroDistanceIsValidForCandidateButNotForCorridorGeometry() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    let response = MapKitRouteFixture(distance: 0, coordinates: [origin, origin])
    let planner = MapKitRoutePlanner { request in
      XCTAssertEqual(request.transportType, .automobile)
      XCTAssertFalse(request.requestsAlternateRoutes)
      return response
    }

    let distance = try await planner.automobileDrivingDistance(from: origin, to: origin)
    XCTAssertEqual(distance, Meters(0))

    do {
      _ = try await planner.automobileRoute(from: origin, to: origin)
      XCTFail("A destination corridor still requires distinct route coordinates")
    } catch let error as RoutePlanningError {
      XCTAssertEqual(error, .invalidPolyline)
    }
  }

  func testShortCandidateDistanceUsesApplesValue() async throws {
    let origin = try Coordinate(latitude: 49.664170, longitude: 11.470730)
    let destination = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    let planner = MapKitRoutePlanner { _ in
      MapKitRouteFixture(distance: 1, coordinates: [origin, destination])
    }

    let distance = try await planner.automobileDrivingDistance(from: origin, to: destination)

    XCTAssertEqual(distance, Meters(1))
  }

  func testInvalidCandidateDistancesAreRejected() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    for invalidDistance in [-1.0, .nan, .infinity, Double(Int.max)] {
      let planner = MapKitRoutePlanner { _ in
        MapKitRouteFixture(distance: invalidDistance, coordinates: [origin, origin])
      }
      do {
        _ = try await planner.automobileDrivingDistance(from: origin, to: origin)
        XCTFail("An invalid Apple distance must not become a candidate distance")
      } catch let error as RoutePlanningError {
        XCTAssertEqual(error, .invalidDistance)
      }
    }
  }

  func testMissingRouteDoesNotBecomeZeroDistance() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    let planner = MapKitRoutePlanner { _ in nil }

    do {
      _ = try await planner.automobileDrivingDistance(from: origin, to: origin)
      XCTFail("A missing route remains unresolved, even at identical coordinates")
    } catch let error as RoutePlanningError {
      XCTAssertEqual(error, .noRoute)
    }
  }

  func testDistanceRetriesUseTheSameRequestGateAsTheMainRoute() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    let destination = try Coordinate(latitude: 51.337296, longitude: 12.3761666)
    var requests = 0
    var now = Date(timeIntervalSince1970: 0)
    var waits: [TimeInterval] = []
    let planner = RetryingRoutePlanner(
      base: RateLimitedRoutePlanner(
        base: MapKitRoutePlanner { _ in
          requests += 1
          switch requests {
          case 1:
            return MapKitRouteFixture(distance: 237_868, coordinates: [origin, destination])
          case 2:
            throw URLError(.timedOut)
          default:
            return MapKitRouteFixture(distance: 0, coordinates: [origin, origin])
          }
        },
        gate: DirectionsRequestGate(
          maximumRequests: 1,
          windowSeconds: 60,
          now: { now },
          sleep: { seconds in
            waits.append(seconds)
            now = now.addingTimeInterval(seconds)
          }
        )
      ),
      retryDelay: .zero
    )

    let route = try await planner.automobileRoute(from: origin, to: destination)
    let distance = try await planner.automobileDrivingDistance(from: origin, to: origin)

    XCTAssertEqual(route.actualDrivingDistance, Meters(237_868))
    XCTAssertEqual(distance, Meters(0))
    XCTAssertEqual(requests, 3)
    XCTAssertEqual(waits, [60, 60])
  }

  func testCandidateDistanceCancellationIsNotRetried() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    var requests = 0
    let planner = RetryingRoutePlanner(
      base: MapKitRoutePlanner { _ in
        requests += 1
        throw CancellationError()
      },
      retryDelay: .zero
    )

    do {
      _ = try await planner.automobileDrivingDistance(from: origin, to: origin)
      XCTFail("Cancellation must propagate")
    } catch is CancellationError {
      XCTAssertEqual(requests, 1)
    }
  }

  func testStartCampusIsFilteredByDistanceWithoutBlockingLaterResults() async throws {
    let origin = try Coordinate(latitude: 49.664160, longitude: 11.470720)
    let destination = try Coordinate(latitude: 51.337296, longitude: 12.3761666)
    let nextStop = try Coordinate(latitude: 50.5, longitude: 11.7)
    let startCandidate = try candidate(index: 1, coordinate: origin, lowerBound: 0)
    let laterCandidate = try candidate(index: 2, coordinate: nextStop, lowerBound: 95_000)
    let criteria = RideCriteria(
      distanceRange: .kilometers100To150,
      minimumChargingPoints: .eight,
      minimumPower: .twoHundred,
      foodChain: nil
    )
    let polyline = try RoutePolyline(coordinates: [origin, destination])
    let ride = PreparedRideSearch(
      origin: origin,
      route: PlannedRoute(
        polyline: polyline,
        actualDrivingDistance: Meters(237_868),
        expectedTravelTimeSeconds: 8_027
      ),
      request: RouteSearchRequest(requestID: UUID(), route: polyline, criteria: criteria)
    )
    var requests = 0
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: DistanceRegressionPageSearcher(candidates: [startCandidate, laterCandidate]),
      enricher: MapKitCandidateEnricher(
        distanceProvider: RetryingRoutePlanner(
          base: RateLimitedRoutePlanner(
            base: MapKitRoutePlanner { _ in
              requests += 1
              return requests == 1
                ? MapKitRouteFixture(distance: 0, coordinates: [origin, origin])
                : MapKitRouteFixture(distance: 119_000, coordinates: [origin, nextStop])
            },
            gate: DirectionsRequestGate()
          ),
          retryDelay: .zero
        )
      ),
      resultChecker: ChargingResultCheckerStub(),
      enrichmentBatchSize: 1
    )

    let outcome = try await coordinator.search(preparedRide: ride)

    XCTAssertEqual(outcome.results.map(\.id), [laterCandidate.id])
    XCTAssertEqual(outcome.results.first?.candidate.actualDrivingDistance, Meters(119_000))
    XCTAssertEqual(outcome.results.first?.chargingPointCount, 10)
    XCTAssertEqual(requests, 2)

    _ = try await coordinator.search(preparedRide: ride)
    XCTAssertEqual(requests, 2, "Both zero and positive successful distances remain cached")
  }

  func testRepeatedThrottleStopsTheWholeSearchAndANewSearchRecovers() async throws {
    let (ride, candidates) = try throttleSearchFixture()
    var date = Date(timeIntervalSince1970: 0)
    var starts: [TimeInterval] = []
    let planner = RetryingRoutePlanner(
      base: RateLimitedRoutePlanner(
        base: MapKitRoutePlanner { request in
          starts.append(date.timeIntervalSince1970)
          if date.timeIntervalSince1970 < 120 { throw MKError(.loadingThrottled) }
          let destination = try XCTUnwrap(request.destination)
          let latitude: Double
          if #available(iOS 26, *) {
            latitude = destination.location.coordinate.latitude
          } else {
            latitude = destination.placemark.coordinate.latitude
          }
          let index = Int(((latitude - 50) * 10_000).rounded())
          return MapKitRouteFixture(distance: Double(110_000 + index), coordinates: [ride.origin])
        },
        gate: DirectionsRequestGate(now: { date }, sleep: { date.addTimeInterval($0) })
      ),
      retryDelay: .zero
    )
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: DistanceRegressionPageSearcher(candidates: candidates),
      enricher: MapKitCandidateEnricher(distanceProvider: planner),
      resultChecker: ChargingResultCheckerStub()
    )

    do {
      _ = try await coordinator.search(preparedRide: ride)
      XCTFail("A throttled search must not publish incomplete results")
    } catch let error as RideCandidateSearchError {
      XCTAssertEqual(error, .drivingDistancesUnavailable)
    }
    XCTAssertTrue((1...4).contains(starts.filter { $0 == 0 }.count))
    XCTAssertEqual(starts.filter { $0 > 0 }, [60], "Exactly one recovery probe may reach MapKit")

    starts = []
    let recovered = try await coordinator.search(preparedRide: ride)
    XCTAssertEqual(starts.first, 120)
    XCTAssertEqual(recovered.results.map(\.id), candidates.prefix(5).map(\.id))
    XCTAssertEqual(
      recovered.results.map(\.candidate.actualDrivingDistance.value), Array(110_000...110_004))
  }

  func testSingleServiceAreaDirectionPrecedesRoutingPlacesLiveChecksAndFiveResultLimit() async throws {
    let ride = try northboundRide(minimum: .one)
    let left = try Coordinate(latitude: 49, longitude: 10.999)
    let right = try Coordinate(latitude: 49, longitude: 11.001)
    let opposite = try candidate(index: 1, coordinate: left, lowerBound: 100_000, motorway: true)
    let eligible = try candidate(index: 2, coordinate: right, lowerBound: 100_000, motorway: true)
    let ordinary = try (3...6).map { try candidate(index: $0, coordinate: left, lowerBound: 100_000) }
    let checker = ChargingResultCheckerStub()
    let live = FilterAvailabilityStub(now: Date()) { _, selection in (selection.expectedChargingPoints, 0) }
    var requests = 0
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: DistanceRegressionPageSearcher(
        candidates: [opposite, eligible] + ordinary, context: "motorway"),
      enricher: MapKitCandidateEnricher(distanceProvider: MapKitRoutePlanner { _ in
        requests += 1
        // A clear direction and ordinary parks only need Apple's distance.
        return MapKitRouteFixture(distance: 116_000 + Double(requests), coordinates: [ride.origin])
      }),
      resultChecker: checker, enrichmentBatchSize: 1,
      availabilityFetcher: live, now: { live.now }
    )
    let outcome = try await coordinator.search(preparedRide: ride)
    let expected = ([eligible] + ordinary).map(\.id)
    XCTAssertEqual(outcome.results.map(\.id), expected)
    XCTAssertEqual(checker.checkedResults.map(\.id), expected)
    XCTAssertEqual(live.requests.flatMap { $0.map(\.id) }, expected)
    XCTAssertEqual(requests, 5)
  }

  func testUncertainServiceAreaUsesOneCandidateRequestAndRejectsTurnbackOrMissingGeometry() async throws {
    let ride = try northboundRide()
    let target = try Coordinate(latitude: 49, longitude: 11.00005)
    let park = try candidate(index: 1, coordinate: target, lowerBound: 100_000, motorway: true)
    let forward = [ride.origin, try Coordinate(latitude: 48.99, longitude: 11),
      try Coordinate(latitude: 48.999, longitude: 11), target]
    let turnback = [ride.origin, try Coordinate(latitude: 49.02, longitude: 11),
      try Coordinate(latitude: 49.001, longitude: 11), target]
    for (coordinates, accepted) in [(forward, true), (turnback, false), ([target], false)] {
      var requests = 0
      let checker = ChargingResultCheckerStub()
      let planner = RetryingRoutePlanner(base: RateLimitedRoutePlanner(
        base: MapKitRoutePlanner { _ in
          requests += 1
          return MapKitRouteFixture(distance: 117_842, coordinates: coordinates)
        }, gate: DirectionsRequestGate()), retryDelay: .zero)
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: DistanceRegressionPageSearcher(candidates: [park]),
        enricher: MapKitCandidateEnricher(distanceProvider: planner), resultChecker: checker)
      let outcome = try await coordinator.search(preparedRide: ride)
      XCTAssertEqual(outcome.results.map(\.id), accepted ? [park.id] : [])
      XCTAssertEqual(outcome.results.first?.candidate.actualDrivingDistance, accepted ? Meters(117_842) : nil)
      XCTAssertEqual(checker.checkedResults.count, accepted ? 1 : 0)
      XCTAssertEqual(requests, 1)
    }
  }

  func testUncertainServiceAreaStillPropagatesRoutingFailureAndThrottling() async throws {
    let ride = try northboundRide()
    let park = try candidate(
      index: 1, coordinate: Coordinate(latitude: 49, longitude: 11.00005),
      lowerBound: 100_000, motorway: true)
    for throttled in [false, true] {
      var requests = 0
      var date = Date(timeIntervalSince1970: 0)
      let planner = RetryingRoutePlanner(base: RateLimitedRoutePlanner(
        base: MapKitRoutePlanner { _ in
          requests += 1
          if throttled { throw MKError(.loadingThrottled) }
          return nil
        }, gate: DirectionsRequestGate(now: { date }, sleep: { date.addTimeInterval($0) })),
        retryDelay: .zero)
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: DistanceRegressionPageSearcher(candidates: [park]),
        enricher: MapKitCandidateEnricher(distanceProvider: planner), resultChecker: ChargingResultCheckerStub())
      do {
        _ = try await coordinator.search(preparedRide: ride)
        XCTFail("An unavailable route cannot prove that the target is on the other side")
      } catch let error as RideCandidateSearchError {
        XCTAssertEqual(error, .drivingDistancesUnavailable)
      }
      XCTAssertEqual(requests, 2)
    }
  }

  func testRestaurantAcrossMotorwayCannotQualifyTheServiceArea() async throws {
    let ride = try northboundRide(food: .mcdonalds)
    let right = try Coordinate(latitude: 49, longitude: 11.001)
    let left = try Coordinate(latitude: 49, longitude: 10.999)
    let parks = try [left, right].enumerated().map { index, coordinate in
      let food = try FoodPOI(
        id: "food-\(index)", chain: .mcdonalds, name: "McDonald's", coordinate: coordinate,
        distanceFromPark: Meters(145), openingStatus: .unknown)
      return try candidate(index: index, coordinate: right, lowerBound: 100_000, motorway: true, food: [food])
    }
    var requests = 0
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: DistanceRegressionPageSearcher(candidates: parks),
      enricher: MapKitCandidateEnricher(distanceProvider: MapKitRoutePlanner { _ in
        requests += 1
        return MapKitRouteFixture(distance: 118_000, coordinates: [ride.origin, right])
      }),
      resultChecker: ChargingResultCheckerStub())
    let outcome = try await coordinator.search(preparedRide: ride)
    XCTAssertEqual(outcome.results.map(\.id), [parks[1].id])
    XCTAssertEqual(outcome.results.first?.matchingFoodPOI?.id, "food-1")
    XCTAssertEqual(requests, 1)
  }

  private func northboundRide(minimum: MinimumAvailableChargingPointsOption? = nil, food: FoodChain? = nil)
    throws -> PreparedRideSearch
  {
    let origin = try Coordinate(latitude: 48, longitude: 11)
    let line = try RoutePolyline(coordinates: [
      origin, Coordinate(latitude: 48.99, longitude: 11),
      Coordinate(latitude: 49.01, longitude: 11), Coordinate(latitude: 49.4, longitude: 11),
    ])
    let criteria = RideCriteria(
      distanceRange: .kilometers100To150, minimumChargingPoints: .eight,
      minimumAvailableChargingPoints: minimum, minimumPower: .twoHundred, foodChain: food)
    return PreparedRideSearch(
      origin: origin,
      route: PlannedRoute(polyline: line, actualDrivingDistance: Meters(167_000), expectedTravelTimeSeconds: 6_000),
      request: RouteSearchRequest(requestID: UUID(), route: line, criteria: criteria))
  }

  func testSuccessfulProbeFollowedByANewThrottleInTheSameSearchDoesNotOpenAnotherRetry()
    async throws
  {
    let (ride, candidates) = try throttleSearchFixture()
    var date = Date(timeIntervalSince1970: 0)
    var starts: [TimeInterval] = []
    let coordinator = RideCandidateSearchCoordinator(
      pageSearcher: DistanceRegressionPageSearcher(candidates: candidates),
      enricher: MapKitCandidateEnricher(
        distanceProvider: RetryingRoutePlanner(
          base: RateLimitedRoutePlanner(
            base: MapKitRoutePlanner { _ in
              starts.append(date.timeIntervalSince1970)
              if starts.count != 2 { throw MKError(.loadingThrottled) }
              return MapKitRouteFixture(distance: 110_000, coordinates: [ride.origin])
            },
            gate: DirectionsRequestGate(now: { date }, sleep: { date.addTimeInterval($0) })
          ), retryDelay: .zero
        )),
      resultChecker: ChargingResultCheckerStub(),
      enrichmentBatchSize: 1
    )

    do {
      _ = try await coordinator.search(preparedRide: ride)
      XCTFail("No partial ranking may escape after the recovery budget is exhausted")
    } catch let error as RideCandidateSearchError {
      XCTAssertEqual(error, .drivingDistancesUnavailable)
    }
    XCTAssertEqual(starts, [0, 60, 60])
  }

  func testDestinationRouteAndCancelledDistanceWaitBehindTheSameProbe() async throws {
    let origin = try Coordinate(latitude: 49, longitude: 11)
    let destination = try Coordinate(latitude: 50, longitude: 12)
    var date = Date(timeIntervalSince1970: 0)
    let probeStarted = expectation(description: "A single request is probing recovery")
    let pending = expectation(description: "Sibling requests have entered the gate")
    pending.expectedFulfillmentCount = 2
    let release = AsyncStream<Void>.makeStream()
    var starts: [TimeInterval] = []
    let planner = RetryingRoutePlanner(
      base: RateLimitedRoutePlanner(
        base: MapKitRoutePlanner { _ in
          starts.append(date.timeIntervalSince1970)
          if starts.count == 1 { throw MKError(.loadingThrottled) }
          if starts.count == 2 {
            probeStarted.fulfill()
            for await _ in release.stream { break }
          }
          return MapKitRouteFixture(distance: 105_000, coordinates: [origin, destination])
        },
        gate: DirectionsRequestGate(now: { date }, sleep: { date.addTimeInterval($0) })
      ), retryDelay: .zero
    )

    let distance = Task {
      try await planner.automobileDrivingDistance(from: origin, to: destination)
    }
    await fulfillment(of: [probeStarted], timeout: 3)
    let cancelled = Task {
      pending.fulfill()
      return try await planner.automobileDrivingDistance(from: origin, to: destination)
    }
    let navigation = Task {
      pending.fulfill()
      return try await planner.automobileRoute(from: origin, to: destination)
    }
    await fulfillment(of: [pending], timeout: 3)
    XCTAssertEqual(starts, [0, 60])
    cancelled.cancel()
    do {
      _ = try await cancelled.value
      XCTFail("Cancellation releases the waiter while the independent probe is still pending")
    } catch is CancellationError {}
    release.continuation.finish()
    let measured = try await distance.value
    let route = try await navigation.value
    XCTAssertEqual(measured, Meters(105_000))
    XCTAssertEqual(route.actualDrivingDistance, measured)
    XCTAssertEqual(starts, [0, 60, 60])
  }

  func testCancellationDuringCooldownNeverStartsARecoveryRequest() async throws {
    let waiting = expectation(description: "The public throttle started its cooldown")
    let gate = DirectionsRequestGate(sleep: { seconds in
      XCTAssertGreaterThan(seconds, 59)
      waiting.fulfill()
      try await Task.sleep(for: .seconds(60))
    })
    var starts = 0
    let task = Task {
      try await gate.perform { () -> Void in
        starts += 1
        throw MKError(.loadingThrottled)
      }
    }

    await fulfillment(of: [waiting], timeout: 3)
    task.cancel()
    do {
      try await task.value
      XCTFail("Waiting for service recovery must be cancellable")
    } catch is CancellationError {}
    XCTAssertEqual(starts, 1)
  }

  private func throttleSearchFixture() throws -> (PreparedRideSearch, [BackendCandidate]) {
    let origin = try Coordinate(latitude: 49.1, longitude: 11)
    let end = try Coordinate(latitude: 50.8, longitude: 11)
    let line = try RoutePolyline(coordinates: [origin, end])
    let ride = PreparedRideSearch(
      origin: origin,
      route: PlannedRoute(
        polyline: line, actualDrivingDistance: Meters(220_000), expectedTravelTimeSeconds: 7_000),
      request: RouteSearchRequest(
        requestID: UUID(), route: line,
        criteria: RideCriteria(
          distanceRange: .kilometers100To150, minimumChargingPoints: .eight,
          minimumPower: .twoHundred, foodChain: nil
        ))
    )
    let candidates = try (0..<24).map { index in
      try candidate(
        index: index, coordinate: Coordinate(latitude: 50 + Double(index) / 10_000, longitude: 11),
        lowerBound: 100_000 + index)
    }
    return (ride, candidates)
  }

  private func candidate(
    index: Int, coordinate: Coordinate, lowerBound: Int, motorway: Bool = false, food: [FoodPOI] = []
  ) throws
    -> BackendCandidate
  {
    let source = try DataSourceReference(
      sourceID: "regression-fixture",
      sourceRecordID: "\(index)",
      qualityTier: .authority,
      observedAt: Date(timeIntervalSince1970: 0),
      fetchedAt: Date(timeIntervalSince1970: 0)
    )
    return BackendCandidate(
      park: try ChargingPark(
        id: UUID(uuidString: String(format: "10000000-0000-4000-8000-%012d", index))!,
        name: "Campus \(index)",
        coordinate: coordinate,
        navigationCoordinate: coordinate,
        operatorChargingPoints: [
          try OperatorChargingPointSummary(name: "Operator", chargingPointCount: 10)
        ],
        chargingPointCount: 10,
        availability: ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 10, totalCount: 10
        ),
        maximumPower: Kilowatts(300),
        sourceReferences: [source]
      ),
      distanceFromRoute: Meters(0),
      straightLineLowerBound: Meters(lowerBound),
      foodPOIs: food, isMotorwayServiceArea: motorway
    )
  }
}

private final class MapKitRouteFixture: MKRoute {
  private let meters: CLLocationDistance
  private let geometry: MKPolyline

  init(distance: CLLocationDistance, coordinates: [Coordinate]) {
    meters = distance
    let points = coordinates.map {
      CLLocationCoordinate2D(latitude: $0.latitude, longitude: $0.longitude)
    }
    geometry = MKPolyline(coordinates: points, count: points.count)
    super.init()
  }

  override var distance: CLLocationDistance { meters }
  override var expectedTravelTime: TimeInterval { 0 }
  override var polyline: MKPolyline { geometry }
}

@MainActor
private final class DistanceRegressionPageSearcher: CandidatePageSearching {
  private let candidates: [BackendCandidate]
  private let context: String?

  init(candidates: [BackendCandidate], context: String? = nil) {
    self.candidates = candidates
    self.context = context
  }

  func search(request: RouteSearchRequest) async throws -> CandidateSearchPage {
    CandidateSearchPage(
      snapshotToken: "regression-snapshot",
      nextCursor: nil,
      candidates: candidates,
      coverage: CandidateSearchCoverage(
        status: .complete,
        activeSourceIDs: ["regression-fixture"],
        unavailableSourceIDs: [],
        projectionUpdatedAt: Date(timeIntervalSince1970: 0)
      ),
      availabilityContext: context
    )
  }
}
