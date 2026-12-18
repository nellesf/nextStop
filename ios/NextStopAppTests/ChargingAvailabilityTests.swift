import Foundation
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class ChargingAvailabilityTests: XCTestCase {
  func testOlderSourceReportShowsTimestampWithLastReportedCount() throws {
    let timestamp = Date(timeIntervalSince1970: 1_800_000_000)
    let reading = try ParkAvailability(knownAvailableCount: 7, knownUnavailableCount: 1,
      unknownCount: 0, totalCount: 8, lastLiveObservationAt: timestamp,
      validUntil: timestamp.addingTimeInterval(60_000), staleReportAt: timestamp)
    let locale = Locale(identifier: "de_DE")
    let text = LocalizedFormat.availability(reading, showAllUnknown: false, locale: locale) { key in
      switch key {
      case "ride.result.availability.complete.format": return "%lld frei gemeldet"
      case "ride.result.availability.stale.format": return "%@ · Ältere Meldung vom %@"
      default: XCTFail("Unexpected key \(key)"); return ""
      }
    }
    let stamp = timestamp.formatted(Date.FormatStyle(date: .numeric, time: .shortened, locale: locale))
    XCTAssertEqual(text, "7 frei gemeldet · Ältere Meldung vom \(stamp)")
  }

  func testAvailablePointFilterShowsUnknownCountWithoutClaimingConfirmedAvailability() throws {
    let reading = try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 4, totalCount: 4)
    XCTAssertNil(LocalizedFormat.availability(reading, showAllUnknown: false))
    let text = LocalizedFormat.availability(reading, showAllUnknown: true, locale: Locale(identifier: "de")) { key in
      XCTAssertEqual(key, "ride.result.availability.partial.format")
      return "%lld als frei gemeldet, %lld unbekannt"
    }
    XCTAssertEqual(text, "0 als frei gemeldet, 4 unbekannt")
  }

  func testPhoneCountsReportedPointsPerOperatorWithoutChangingSearchOrRefreshCapacity() throws {
    let fixture = try Fixture()
    let coordinate = fixture.result.candidate.park.coordinate
    let park = try ChargingPark(
      id: UUID(), name: "Synthetic", coordinate: coordinate, navigationCoordinate: coordinate,
      operatorChargingPoints: [
        OperatorChargingPointSummary(name: "Plenitude", chargingPointCount: 8),
        OperatorChargingPointSummary(name: "Occupied", chargingPointCount: 5),
        OperatorChargingPointSummary(name: "Missing", chargingPointCount: 3),
      ],
      chargingPointCount: 16,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 16, totalCount: 16),
      maximumPower: Kilowatts(300), sourceReferences: [])
    let result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: Meters(100), actualDrivingDistance: Meters(60_000),
        foodPOIs: []), matchingFoodPOI: nil)
    let counts = ["Plenitude": (3, 1, 4), "Occupied": (0, 2, 3), "Missing": (0, 0, 3)]
    let selections = ChargingAvailabilitySelection.operatorSelections(for: result)
    var readings: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
    for selection in selections {
      let (available, unavailable, unknown) = try XCTUnwrap(counts[selection.operatorNames[0]])
      readings[selection] = RideAvailabilityReading(
        value: try ParkAvailability(
          knownAvailableCount: available, knownUnavailableCount: unavailable,
          unknownCount: unknown, totalCount: selection.expectedChargingPoints,
          lastLiveObservationAt: available + unavailable > 0 ? fixture.now : nil),
        expiresAt: fixture.now.addingTimeInterval(300), refreshAfter: fixture.now.addingTimeInterval(60),
        refreshPending: false)
    }
    let controller = RideAvailabilityController(fetcher: nil, now: { fixture.now })
    controller.prepareForDisplay(RideCandidateSearchOutcome(
      results: [result], coverage: fixture.outcome().coverage, availabilityContext: "context",
      initialAvailability: readings))
    var reads: [String] = []
    let display = ChargingPointPresentation(
      result,
      availability: { result, name in
        reads.append(name)
        return controller.availability(for: result, operatorName: name, onDemand: true)
      },
      locale: Locale(identifier: "de_DE"),
      localize: { key in
        switch key {
        case "ride.result.availability.complete.format": "%lld frei gemeldet"
        case "ride.result.availability.partial.format": "%lld frei gemeldet, %lld unbekannt"
        default: "unexpected"
        }
      })
    XCTAssertEqual(reads, ["Missing", "Occupied", "Plenitude"])
    XCTAssertEqual(display.operators.map(\.name), reads)
    XCTAssertEqual(display.operators.map(\.chargingPointCount), [3, 2, 4])
    XCTAssertEqual(display.operators.map(\.status), [
      "0 frei gemeldet, 3 unbekannt", "0 frei gemeldet", "3 frei gemeldet",
    ])
    XCTAssertEqual(display.chargingPointCount, 9)
    XCTAssertEqual(result.chargingPointCount, 16)
    XCTAssertEqual(ChargingAvailabilitySelection.operatorSelections(for: result), selections)
    XCTAssertEqual(ChargingAvailabilitySelection.from([result]).first?.expectedChargingPoints, 16)
    let original = controller.availability(for: result, operatorName: "Plenitude", onDemand: true)
    XCTAssertEqual(original.unknownCount, 4)
    XCTAssertEqual(original.totalCount, 8)
  }

  func testPartialStatusKeepsStaleAndLoadingInformation() throws {
    let timestamp = Date(timeIntervalSince1970: 1_800_000_000)
    let reading = try ParkAvailability(
      knownAvailableCount: 3, knownUnavailableCount: 1, unknownCount: 4, totalCount: 8,
      lastLiveObservationAt: timestamp, staleReportAt: timestamp)
    let locale = Locale(identifier: "de_DE")
    let stamp = timestamp.formatted(Date.FormatStyle(date: .numeric, time: .shortened, locale: locale))
    for loading in [true, false] {
      let text = LocalizedFormat.availability(
        reading, showAllUnknown: true, isLoading: loading, locale: locale
      ) { key in
        switch key {
        case "ride.result.availability.complete.format": "%lld frei gemeldet"
        case "ride.result.availability.updating.format": "%lld frei gemeldet · Weitere Belegung wird abgefragt …"
        case "ride.result.availability.stale.format": "%@ · Ältere Meldung vom %@"
        default: "unexpected"
        }
      }
      let progress = loading ? " · Weitere Belegung wird abgefragt …" : ""
      XCTAssertEqual(text, "3 frei gemeldet\(progress) · Ältere Meldung vom \(stamp)")
    }
  }

  func testRestaurantRefreshUsesOnlySurvivingMembersAndAggregatesTheirConfirmedEVSEs() async throws
  {
    let first = try Fixture()
    let second = try Fixture()
    let removed = try Fixture()
    let result = RouteSearchResult(
      candidate: first.result.candidate, relatedCandidates: [second.result.candidate],
      matchingFoodPOI: try FoodPOI(
        id: "synthetic-food", chain: .mcdonalds, name: "Synthetic restaurant",
        coordinate: Coordinate(latitude: 52, longitude: 10), distanceFromPark: Meters(100),
        openingStatus: .unknown),
      eligibleOperatorNames: ["Confirmed"],
      placeLookupCandidates: [
        removed.result.candidate, first.result.candidate, second.result.candidate,
      ]
    )
    let fetcher = Fetcher { _, selections in
      XCTAssertEqual(Set(selections.map(\.id)), [first.result.id, second.result.id])
      XCTAssertFalse(selections.contains { $0.id == removed.result.id })
      return ChargingAvailabilityBatch(
        generatedAt: first.now, contextExpiresAt: first.now.addingTimeInterval(3_600),
        refreshPending: false, retryAfterSeconds: nil,
        candidates: try Dictionary(
          uniqueKeysWithValues: selections.map {
            (
              $0.id,
              try ParkAvailability(
                knownAvailableCount: 1, knownUnavailableCount: 0, unknownCount: 3,
                totalCount: 4, lastLiveObservationAt: first.now)
            )
          })
      )
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { first.now })
    defer { controller.cancel() }
    await controller.refresh(
      RideCandidateSearchOutcome(
        results: [result], coverage: first.outcome().coverage, availabilityContext: "context"))
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 2)
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Confirmed", onDemand: true).unknownCount,
      6)
    XCTAssertEqual(result.chargingPointCount, 8)
    let display = ChargingPointPresentation(result, availability: {
      controller.availability(for: $0, operatorName: $1, onDemand: true)
    })
    XCTAssertEqual(display.chargingPointCount, 2)
    XCTAssertEqual(display.operators.map(\.chargingPointCount), [2])
    XCTAssertEqual(result.placeLookupCandidates.count, 3)
  }

  func testMixedParkCannotBypassEndpointBackoffAfterFilterTimeout() async throws {
    let mixed = try Fixture()
    let fetcher = Fetcher { _, _ in
      XCTFail("The HTTP retry delay applies to every operator")
      throw CancellationError()
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { mixed.now })
    defer { controller.cancel() }
    await controller.refresh(RideCandidateSearchOutcome(
      results: [mixed.result], coverage: mixed.outcome().coverage, availabilityContext: "context",
      liveCheckTimedOut: true, availabilityRetryAt: mixed.now.addingTimeInterval(20)))
    XCTAssertTrue(fetcher.requests.isEmpty)
    XCTAssertFalse(controller.isLoading(for: mixed.result, operatorName: "Confirmed", context: "context"))
  }

  func testMixedParkUsesExactOperatorReadingsAndReusesSingleOperatorSearchReading() async throws {
    let mixed = try Fixture()
    let single = try Fixture(singleOperator: true)
    let result = RouteSearchResult(
      candidate: mixed.result.candidate, relatedCandidates: [single.result.candidate],
      matchingFoodPOI: nil)
    let now = mixed.now
    let searchReading = RideAvailabilityReading(
      value: try ParkAvailability(
        knownAvailableCount: 1, knownUnavailableCount: 0, unknownCount: 3, totalCount: 4,
        lastLiveObservationAt: now),
      expiresAt: now.addingTimeInterval(300), refreshAfter: now.addingTimeInterval(60),
      refreshPending: false)
    let mixedReading = RideAvailabilityReading(
      value: try ParkAvailability(
        knownAvailableCount: 2, knownUnavailableCount: 4, unknownCount: 0, totalCount: 6,
        lastLiveObservationAt: now),
      expiresAt: now.addingTimeInterval(300), refreshAfter: now.addingTimeInterval(60),
      refreshPending: false)
    let initial: [ChargingAvailabilitySelection: RideAvailabilityReading] = [
      .init(id: single.result.id, operatorNames: ["Confirmed"], expectedChargingPoints: 4):
        searchReading,
      .init(
        id: mixed.result.id, operatorNames: ["Confirmed", "Missing"], expectedChargingPoints: 6):
        mixedReading,
    ]
    let outcome = RideCandidateSearchOutcome(
      results: [result], coverage: mixed.outcome().coverage, availabilityContext: "context",
      initialAvailability: initial)
    let fetcher = Fetcher { _, selections in
      XCTAssertEqual(selections.count, 1)
      let selection = try XCTUnwrap(selections.first)
      XCTAssertEqual(selection.id, mixed.result.id)
      let count = selection.expectedChargingPoints
      let free = selection.operatorNames == ["Missing"] ? count : 0
      return ChargingAvailabilityBatch(
        generatedAt: now, contextExpiresAt: now.addingTimeInterval(300),
        refreshPending: false, retryAfterSeconds: nil,
        candidates: [
          selection.id: try ParkAvailability(
            knownAvailableCount: free, knownUnavailableCount: count - free, unknownCount: 0,
            totalCount: count, lastLiveObservationAt: now)
        ])
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { now })
    defer { controller.cancel() }
    // Before the first HTTP request, only the exactly scoped search reading can populate a row.
    var firstDisplay = true
    await controller.refresh(outcome) {
      if firstDisplay {
        XCTAssertEqual(
          controller.availability(for: result, operatorName: "Confirmed", onDemand: true)
            .unknownCount, 7)
        XCTAssertEqual(
          controller.availability(for: result, operatorName: "Missing", onDemand: true)
            .unknownCount, 2)
        firstDisplay = false
      }
    }
    XCTAssertEqual(
      fetcher.requests.flatMap { $0 }.map(\.operatorNames), [["Confirmed"], ["Missing"]])
    let confirmed = controller.availability(for: result, operatorName: "Confirmed", onDemand: true)
    XCTAssertEqual(confirmed.knownAvailableCount, 1)
    XCTAssertEqual(confirmed.knownUnavailableCount, 4)
    XCTAssertEqual(confirmed.unknownCount, 3)
    let missing = controller.availability(for: result, operatorName: "Missing", onDemand: true)
    XCTAssertEqual(missing.knownAvailableCount, 2)
    XCTAssertEqual(missing.unknownCount, 0)
  }

  func testFailedOperatorBatchDoesNotHideAnotherOperatorsReading() async throws {
    let fixture = try Fixture()
    let result = RouteSearchResult(candidate: fixture.result.candidate, matchingFoodPOI: nil)
    let fetcher = Fetcher { _, selections in
      let selection = try XCTUnwrap(selections.first)
      if selection.operatorNames == ["Confirmed"] { throw ChargingAvailabilityError.unavailable }
      return ChargingAvailabilityBatch(
        generatedAt: fixture.now, contextExpiresAt: fixture.now.addingTimeInterval(300),
        refreshPending: false, retryAfterSeconds: nil,
        candidates: [
          result.id: try ParkAvailability(
            knownAvailableCount: 0, knownUnavailableCount: 2, unknownCount: 0, totalCount: 2,
            lastLiveObservationAt: fixture.now)
        ])
    }
    let controller = RideAvailabilityController(
      fetcher: fetcher, now: { fixture.now }, sleep: skipRetryWait)
    defer { controller.cancel() }
    await controller.refresh(
      RideCandidateSearchOutcome(
        results: [result], coverage: fixture.outcome().coverage, availabilityContext: "context"))
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Confirmed", onDemand: true).unknownCount,
      4)
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Missing", onDemand: true)
        .knownUnavailableCount, 2)
  }

  func testLegacyOperatorRowCountsOnlyFreshSingleOperatorMemberSnapshot() throws {
    let observation = Date(timeIntervalSince1970: 1_791_072_000)
    let single = try Fixture(
      singleOperator: true,
      snapshot: ParkAvailability(
        knownAvailableCount: 3, knownUnavailableCount: 1, unknownCount: 0, totalCount: 4,
        lastLiveObservationAt: observation))
    let mixed = try Fixture(
      snapshot: ParkAvailability(
        knownAvailableCount: 2, knownUnavailableCount: 2, unknownCount: 2, totalCount: 6,
        lastLiveObservationAt: observation))
    let result = RouteSearchResult(
      candidate: mixed.result.candidate, relatedCandidates: [single.result.candidate],
      matchingFoodPOI: nil, eligibleOperatorNames: ["Confirmed"])
    var date = observation
    let controller = RideAvailabilityController(fetcher: nil, now: { date })
    let reading = controller.availability(for: result, operatorName: "Confirmed", onDemand: false)
    XCTAssertEqual(reading.knownAvailableCount, 3)
    XCTAssertEqual(reading.knownUnavailableCount, 1)
    XCTAssertEqual(reading.unknownCount, 4)
    date = observation.addingTimeInterval(300)
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Confirmed", onDemand: false).unknownCount,
      8)
  }

  func testLargeRestaurantGroupUsesSequentialBatchesOfAtMostFifty() async throws {
    let fixtures = try (0..<51).map { _ in try Fixture() }
    let first = try XCTUnwrap(fixtures.first)
    let result = RouteSearchResult(
      candidate: first.result.candidate,
      relatedCandidates: fixtures.dropFirst().map(\.result.candidate),
      matchingFoodPOI: try FoodPOI(
        id: "synthetic-food", chain: .mcdonalds, name: "Synthetic restaurant",
        coordinate: Coordinate(latitude: 52, longitude: 10), distanceFromPark: Meters(100),
        openingStatus: .unknown),
      eligibleOperatorNames: ["Confirmed"]
    )
    let fetcher = Fetcher { _, selections in
      ChargingAvailabilityBatch(
        generatedAt: first.now, contextExpiresAt: first.now.addingTimeInterval(3_600),
        refreshPending: false, retryAfterSeconds: nil,
        candidates: try Dictionary(
          uniqueKeysWithValues: selections.map {
            (
              $0.id,
              try ParkAvailability(
                knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 4, totalCount: 4)
            )
          })
      )
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { first.now })
    await controller.refresh(
      RideCandidateSearchOutcome(
        results: [result], coverage: first.outcome().coverage, availabilityContext: "context"))
    XCTAssertEqual(fetcher.requests.map(\.count), [50, 1])
    XCTAssertEqual(
      controller.availability(for: result, operatorName: "Confirmed", onDemand: true).unknownCount,
      204)
  }

  func testLegacyOutcomeNeverRequestsLiveData() async throws {
    let fixture = try Fixture()
    let fetcher = Fetcher { _, _ in throw ChargingAvailabilityError.unavailable }
    let controller = RideAvailabilityController(fetcher: fetcher)
    await controller.refresh(fixture.outcome(context: nil))
    XCTAssertTrue(fetcher.requests.isEmpty)
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: false),
      fixture.result.availability)
  }

  func testOperatorPrunedCountsAndOriginalEvidenceAreUntouchedByLiveOverlay() async throws {
    let fixture = try Fixture()
    let original = fixture.result
    let fetcher = Fetcher { _, selections in
      XCTAssertEqual(selections.map(\.operatorNames), [["Confirmed"]])
      XCTAssertEqual(selections.map(\.expectedChargingPoints), [4])
      return try fixture.batch(available: 2)
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now })
    defer { controller.cancel() }
    XCTAssertEqual(
      controller.availability(for: original, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
    await controller.refresh(fixture.outcome())
    let live = controller.availability(for: original, operatorName: "Confirmed", onDemand: true)
    XCTAssertEqual(live.knownAvailableCount, 2)
    XCTAssertEqual(live.unknownCount, 2)
    XCTAssertEqual(live.totalCount, 4)
    XCTAssertEqual(fixture.result, original)
    XCTAssertEqual(original.candidate.park.chargingPointCount, 6)
    XCTAssertEqual(original.candidate.actualDrivingDistance, Meters(60_000))
    XCTAssertEqual(original.placeLookupCandidates, [original.candidate])
  }

  func testReturningToActiveRestartsLiveRefreshWithoutChangingTheSearch() async throws {
    let fixture = try Fixture()
    let outcome = fixture.outcome()
    let active = RideAvailabilityRefreshIdentity(outcome: outcome, isActive: true)
    let inactive = RideAvailabilityRefreshIdentity(outcome: outcome, isActive: false)
    XCTAssertNotEqual(active, inactive)
    XCTAssertEqual(active, RideAvailabilityRefreshIdentity(outcome: outcome, isActive: true))
    XCTAssertNotEqual(
      active, RideAvailabilityRefreshIdentity(outcome: try Fixture().outcome(), isActive: true))
    let fetcher = Fetcher { _, _ in try fixture.batch(available: 4) }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now })
    defer { controller.cancel() }
    await controller.refresh(outcome, isActive: active.isActive)
    XCTAssertEqual(fetcher.requests.count, 1)
    await controller.refresh(outcome, isActive: inactive.isActive)
    XCTAssertEqual(fetcher.requests.count, 1)
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
    await controller.refresh(outcome, isActive: active.isActive)
    XCTAssertEqual(fetcher.requests.count, 2)
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 4)
    let cancelledInactiveTask = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      await controller.refresh(outcome, isActive: false)
    }
    await cancelledInactiveTask.value
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 4)
  }

  func testInconsistentLiveAggregationFallsBackToUnknownInsteadOfOriginalKnownCounts() async throws
  {
    let fixture = try Fixture()
    let original = fixture.result.candidate.park
    let known = try ParkAvailability(
      knownAvailableCount: 4, knownUnavailableCount: 0,
      unknownCount: 0, totalCount: 4, lastLiveObservationAt: fixture.now)
    let park = try ChargingPark(
      id: original.id, name: original.name,
      coordinate: original.coordinate, navigationCoordinate: original.navigationCoordinate,
      operatorChargingPoints: [original.operatorChargingPoints[0]], chargingPointCount: 4,
      availability: known, maximumPower: original.maximumPower, sourceReferences: [])
    let result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: fixture.result.candidate.distanceFromRoute,
        actualDrivingDistance: fixture.result.candidate.actualDrivingDistance, foodPOIs: []),
      matchingFoodPOI: nil)
    // A protocol implementation can decode invalid synthesized-Codable values without the domain initializer.
    var malformed = try XCTUnwrap(
      JSONSerialization.jsonObject(with: JSONEncoder().encode(known)) as? [String: Any])
    malformed["unknownCount"] = 2
    let invalid = try JSONDecoder().decode(
      ParkAvailability.self,
      from: JSONSerialization.data(withJSONObject: malformed))
    let fetcher = Fetcher { _, _ in
      ChargingAvailabilityBatch(
        generatedAt: fixture.now,
        contextExpiresAt: fixture.now.addingTimeInterval(3_600), refreshPending: false,
        retryAfterSeconds: nil, candidates: [result.id: invalid])
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now })
    defer { controller.cancel() }
    await controller.refresh(
      RideCandidateSearchOutcome(
        results: [result],
        coverage: fixture.outcome().coverage, availabilityContext: "context"))
    XCTAssertEqual(result.availability.knownAvailableCount, 4)
    let overlay = controller.availability(for: result, operatorName: "Confirmed", onDemand: true)
    XCTAssertEqual(overlay.knownAvailableCount, 0)
    XCTAssertEqual(overlay.unknownCount, 4)
    XCTAssertEqual(overlay.totalCount, 4)
  }

  func testVisibleListAutomaticallyPicksUpQueuedStatusBeyondThreeFollowups() async throws {
    let fixture = try Fixture()
    var requests = 0
    var delays: [TimeInterval] = []
    let fetcher = Fetcher { _, _ in
      requests += 1
      let completed = delays.reduce(0, +) >= 345
      return try fixture.batch(available: completed ? 2 : 0, pending: !completed)
    }
    let controller = RideAvailabilityController(
      fetcher: fetcher, now: { fixture.now },
      sleep: { seconds in
        if seconds >= 300 {
          try await Task.sleep(for: .seconds(3_600))
          return
        }
        delays.append(seconds)
      })
    defer { controller.cancel() }
    func isLoading() -> Bool {
      controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context")
    }
    XCTAssertTrue(isLoading(), "Already loading before the view starts its task")
    var sawTerminal = false
    await controller.refresh(fixture.outcome()) {
      if !isLoading() { sawTerminal = true }
    }
    XCTAssertGreaterThan(requests, 4)
    XCTAssertEqual(delays, [10, 30, 45, 45, 45, 45, 45, 45, 45])
    XCTAssertTrue(sawTerminal)
    XCTAssertFalse(isLoading())
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 2)
  }

  func testRepeatedPendingAcknowledgementsStopAtTheSignedContextDeadline() async throws {
    let fixture = try Fixture()
    var now = fixture.now
    let deadline = now.addingTimeInterval(185)
    let fetcher = Fetcher { _, _ in
      let value = try fixture.batch(available: 0, pending: true)
      return ChargingAvailabilityBatch(generatedAt: now, contextExpiresAt: deadline,
        refreshPending: true, retryAfterSeconds: 55, candidates: value.candidates)
    }
    let controller = RideAvailabilityController(
      fetcher: fetcher, now: { now }, sleep: { now.addTimeInterval($0) })
    await controller.refresh(fixture.outcome())
    XCTAssertEqual(fetcher.requests.count, 4)
    XCTAssertEqual(now, deadline)
    XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
    controller.cancel()
  }

  func testPendingBatchDropsCompleteRowsAndIsolatesTerminalUnknownFromQueuedSite() async throws {
    let ready = try Fixture(), terminal = try Fixture(), queued = try Fixture()
    let fixtures = [ready, terminal, queued]
    let outcome = RideCandidateSearchOutcome(results: fixtures.map(\.result),
      coverage: ready.outcome().coverage, availabilityContext: "context")
    var queuedReads = 0
    let fetcher = Fetcher { context, selections in
      XCTAssertEqual(context, "context")
      let ids = Set(selections.map(\.id))
      if ids.contains(queued.result.id) { queuedReads += 1 }
      let pending = ids.contains(queued.result.id)
      var values: [UUID: ParkAvailability] = [:]
      for fixture in fixtures where ids.contains(fixture.result.id) {
        let count = fixture.result.id == ready.result.id || (fixture.result.id == queued.result.id && queuedReads >= 5) ? 4 : 0
        values[fixture.result.id] = try fixture.batch(available: count).candidates[fixture.result.id]
      }
      return ChargingAvailabilityBatch(generatedAt: ready.now, contextExpiresAt: ready.now.addingTimeInterval(3_600),
        refreshPending: pending, retryAfterSeconds: 2, candidates: values)
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { ready.now }, sleep: skipRetryWait)
    defer { controller.cancel() }
    await controller.refresh(outcome)
    let requests = fetcher.requests.flatMap { $0 }.map(\.id)
    XCTAssertEqual(requests.filter { $0 == ready.result.id }.count, 1)
    XCTAssertEqual(requests.filter { $0 == terminal.result.id }.count, 2)
    XCTAssertEqual(requests.filter { $0 == queued.result.id }.count, 5)
    for (fixture, expected) in [(ready, 4), (terminal, 0), (queued, 4)] {
      XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
      XCTAssertEqual(controller.availability(for: fixture.result, operatorName: "Confirmed",
        onDemand: true).knownAvailableCount, expected)
    }
  }

  func testOperatorDisplayRechecksOnlyParksWithTheirOwnPendingStatus() async throws {
    let final = try Fixture(), pending = try Fixture()
    let outcome = RideCandidateSearchOutcome(
      results: [final.result, pending.result], coverage: final.outcome().coverage,
      availabilityContext: "context")
    let fetcher = Fetcher { _, selections in
      let first = selections.count == 2
      return ChargingAvailabilityBatch(
        generatedAt: final.now, contextExpiresAt: final.now.addingTimeInterval(300),
        refreshPending: first, retryAfterSeconds: first ? 2 : nil,
        candidates: try Dictionary(uniqueKeysWithValues: selections.map { item in
          (item.id, try ParkAvailability(
            knownAvailableCount: first ? 0 : 4, knownUnavailableCount: 0,
            unknownCount: first ? 4 : 0, totalCount: 4, lastLiveObservationAt: first ? nil : final.now))
        }),
        candidateRefresh: first ? [
          final.result.id: .init(pending: false, retryAfterSeconds: nil),
          pending.result.id: .init(pending: true, retryAfterSeconds: 30),
        ] : [:])
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { final.now }) { seconds in
      if seconds <= 60 { XCTAssertEqual(seconds, 30) } else { throw CancellationError() }
    }
    defer { controller.cancel() }
    await controller.refresh(outcome)
    XCTAssertEqual(fetcher.requests.count, 2)
    XCTAssertEqual(fetcher.requests.last, pending.selection)
    XCTAssertEqual(controller.availability(for: pending.result, operatorName: "Confirmed",
      onDemand: true).knownAvailableCount, 4)
  }

  func testPendingRetainsKnownReadingThroughConnectionLossAndTransientEmptyResponse() async throws {
    let fixture = try Fixture()
    var attempts = 0
    let fetcher = Fetcher { _, _ in
      attempts += 1
      switch attempts {
      case 1: return try fixture.batch(available: 2, pending: true)
      case 2...5: throw URLError(.networkConnectionLost)
      case 6: return try fixture.batch(available: 0, pending: true)
      default:
        return ChargingAvailabilityBatch(generatedAt: fixture.now, contextExpiresAt: fixture.now.addingTimeInterval(900),
          refreshPending: false, retryAfterSeconds: nil, candidates: [fixture.result.id:
            try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 4, unknownCount: 0,
              totalCount: 4, lastLiveObservationAt: fixture.now)])
      }
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now }, sleep: skipRetryWait)
    defer { controller.cancel() }
    await controller.refresh(fixture.outcome()) {
      if (1...6).contains(attempts) {
        XCTAssertEqual(controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true).knownAvailableCount, 2)
        XCTAssertTrue(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
      }
    }
    XCTAssertEqual(attempts, 7)
    XCTAssertEqual(controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true).knownUnavailableCount, 4)
  }

  func testLeavingVisibleResultsCancelsPendingSleepAndHidesLoadingWithoutAnotherRequest() async throws {
    let fixture = try Fixture()
    let fetcher = Fetcher { _, _ in try fixture.batch(available: 0, pending: true) }
    let waiting = expectation(description: "waiting for queued site")
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now }, sleep: { _ in
      waiting.fulfill()
      try await Task.sleep(for: .seconds(600))
    })
    let refresh = Task { await controller.refresh(fixture.outcome()) }
    await fulfillment(of: [waiting], timeout: 2)
    XCTAssertTrue(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
    controller.cancel()
    await refresh.value
    XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
    XCTAssertEqual(fetcher.requests.count, 1)
  }

  func testOldSearchCompletionCannotPublishAfterCancellation() async throws {
    let fixture = try Fixture()
    var continuation: CheckedContinuation<ChargingAvailabilityBatch, Error>?
    let fetcher = Fetcher { _, _ in
      try await withCheckedThrowingContinuation { continuation = $0 }
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now })
    let pending = Task { await controller.refresh(fixture.outcome()) }
    while continuation == nil { await Task.yield() }
    controller.cancel()
    continuation?.resume(returning: try fixture.batch(available: 4))
    await pending.value
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
  }

  func testLiveValuesExpireLocallyWithoutAnotherRequest() async throws {
    let fixture = try Fixture()
    var now = fixture.now
    let fetcher = Fetcher { _, _ in try fixture.batch(available: 4) }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { now })
    defer { controller.cancel() }
    await controller.refresh(fixture.outcome())
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 4)
    now = now.addingTimeInterval(300)
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
    XCTAssertEqual(fetcher.requests.count, 1)
  }

  func testReportedStateKeepsOriginalTimeAndExpiresAtServerDeadlineInOverlay() async throws {
    let fixture = try Fixture()
    let observation = fixture.now.addingTimeInterval(-3 * 86_400)
    let deadline = fixture.now.addingTimeInterval(1_200)
    let body = mutateAvailability(try fixture.responseObject()) {
      $0["observedAt"] = observation.ISO8601Format()
      $0["validUntil"] = deadline.ISO8601Format()
    }
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
      load: { _ in (try JSONSerialization.data(withJSONObject: body), response(status: 200)) }
    )
    var now = fixture.now
    let controller = RideAvailabilityController(fetcher: service, now: { now })
    defer { controller.cancel() }
    await controller.refresh(fixture.outcome())
    now = deadline.addingTimeInterval(-1)
    let overlay = controller.availability(
      for: fixture.result, operatorName: "Confirmed", onDemand: true)
    XCTAssertEqual(overlay.knownAvailableCount, 2)
    XCTAssertEqual(overlay.lastLiveObservationAt, observation)
    XCTAssertEqual(overlay.validUntil, deadline)
    now = deadline
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .unknownCount, 4)
  }

  func testAlreadyCancelledScreenTaskCannotResetCurrentLiveOverlay() async throws {
    let fixture = try Fixture()
    let fetcher = Fetcher { _, _ in try fixture.batch(available: 4) }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { fixture.now })
    defer { controller.cancel() }
    await controller.refresh(fixture.outcome())
    let stale = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      await controller.refresh(fixture.outcome())
    }
    await stale.value
    XCTAssertEqual(fetcher.requests.count, 1)
    XCTAssertEqual(
      controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
        .knownAvailableCount, 4)
  }

  func testUnavailableAndWrongUnitCountsNeverChangeSearchResult() async throws {
    let fixture = try Fixture()
    for invalidCounts in [false, true] {
      let fetcher = Fetcher { _, _ in
        if !invalidCounts { throw URLError(.notConnectedToInternet) }
        return ChargingAvailabilityBatch(
          generatedAt: fixture.now, contextExpiresAt: fixture.now.addingTimeInterval(3_600),
          refreshPending: false, retryAfterSeconds: nil,
          candidates: [
            fixture.result.id: try ParkAvailability(
              knownAvailableCount: 6, knownUnavailableCount: 0, unknownCount: 0, totalCount: 6)
          ]
        )
      }
      var now = fixture.now
      let controller = RideAvailabilityController(
        fetcher: fetcher, now: { now }, sleep: { now.addTimeInterval($0) })
      await controller.refresh(fixture.outcome())
      XCTAssertEqual(fetcher.requests.count, invalidCounts ? 1 : 15)
      XCTAssertEqual(now.timeIntervalSince(fixture.now), invalidCounts ? 0 : 3_600)
      XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
      XCTAssertEqual(
        controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true)
          .unknownCount, 4)
    }
  }

  func testRequestContainsOnlyContextAndVisibleOperatorUnitSelection() async throws {
    let fixture = try Fixture()
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
      load: { request in
        XCTAssertEqual(request.url?.path, "/v1/charging-parks/availability")
        XCTAssertEqual(request.timeoutInterval, 20)
        let body = try XCTUnwrap(
          JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["context", "candidates"])
        let candidate = try XCTUnwrap((body["candidates"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(candidate.keys), ["id", "operatorNames"])
        XCTAssertEqual(candidate["operatorNames"] as? [String], ["Confirmed"])
        return (try fixture.responseData(), response(status: 200))
      }
    )
    let result = try await service.fetchAvailability(
      context: "context", candidates: fixture.selection)
    XCTAssertEqual(result.candidates[fixture.result.id]?.knownAvailableCount, 2)
  }

  func testResponseRejectsWrongScopeTotalsFreshnessAndMalformedCounts() async throws {
    let fixture = try Fixture()
    let mutations: [([String: Any]) -> [String: Any]] = [
      {
        var value = $0
        value["context"] = "another-context"
        return value
      },
      {
        var value = $0
        value["candidates"] = []
        return value
      },
      { value in mutateCandidate(value) { $0["operatorNames"] = ["Missing"] } },
      { value in mutateCandidate(value) { $0["id"] = UUID().uuidString } },
      { value in mutateAvailability(value) { $0["total"] = 6 } },
      { value in mutateAvailability(value) { $0["knownAvailable"] = -1 } },
      { value in mutateAvailability(value) { $0["knownAvailable"] = Int.max } },
      { value in mutateAvailability(value) { $0["observedAt"] = "2026-01-01T00:00:00Z" } },
      { value in mutateAvailability(value) { $0["observedAt"] = NSNull() } },
      { value in mutateAvailability(value) { $0["validUntil"] = "invalid" } },
      { value in mutateAvailability(value) { $0["validUntil"] = fixture.now.ISO8601Format() } },
      { value in mutateAvailability(value) {
        $0["validUntil"] = fixture.now.addingTimeInterval(3_601).ISO8601Format()
      } },
      { value in mutateAvailability(value) {
        $0["validUntil"] = fixture.now.addingTimeInterval(3_600).ISO8601Format()
        $0["observedAt"] = fixture.now.addingTimeInterval(1).ISO8601Format()
      } },
    ]
    for mutation in mutations {
      let body = mutation(try fixture.responseObject())
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (try JSONSerialization.data(withJSONObject: body), response(status: 200)) }
      )
      do {
        _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
        XCTFail("Malformed availability must not override an immutable result")
      } catch let error as ChargingAvailabilityError {
        XCTAssertEqual(error, .invalidResponse)
      }
    }
  }

  func testScopedAvailabilityValidatesBreakdownWithoutDiscardingTheParkOnInvalidExtras() async throws {
    let fixture = try Fixture()
    let selection = ChargingAvailabilitySelection(
      id: fixture.result.id, operatorNames: ["Confirmed", "Missing"], expectedChargingPoints: 6)
    let timestamp = fixture.now.ISO8601Format()
    let active: [String: Any] = [
      "operatorName": "Confirmed", "refreshPending": true, "retryAfterSeconds": 12,
      "availability": [
        "knownAvailable": 2, "knownUnavailable": 0, "unknown": 2, "total": 4,
        "complete": false, "observedAt": timestamp, "staleReportAt": timestamp,
      ],
    ]
    let final: [String: Any] = [
      "operatorName": "Missing", "refreshPending": false,
      "availability": [
        "knownAvailable": 0, "knownUnavailable": 2, "unknown": 0, "total": 2,
        "complete": true, "observedAt": timestamp,
      ],
    ]
    func decode(_ operators: Any) async throws -> ChargingAvailabilityBatch {
      var body = mutateCandidate(try fixture.responseObject()) { candidate in
        candidate["operatorNames"] = selection.operatorNames
        candidate["refreshPending"] = true
        candidate["retryAfterSeconds"] = 12
        candidate["operators"] = operators
        candidate["availability"] = [
          "knownAvailable": 2, "knownUnavailable": 2, "unknown": 2, "total": 6,
          "complete": false, "observedAt": timestamp,
        ]
      }
      body["refreshPending"] = true
      body["retryAfterSeconds"] = 2
      let data = try JSONSerialization.data(withJSONObject: body)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (data, response(status: 200)) })
      return try await service.fetchAvailability(context: "context", candidates: [selection])
    }
    let decoded = try await decode([final, active])
    XCTAssertEqual(decoded.refresh(for: selection.id).retryAfterSeconds, 12)
    let rows = try XCTUnwrap(decoded.operators[selection.id])
    XCTAssertEqual(rows["Confirmed"]?.value.staleReportAt, fixture.now)
    XCTAssertEqual(rows["Missing"]?.value.knownUnavailableCount, 2)
    XCTAssertEqual(rows["Missing"]?.refresh?.pending, false)
    var wrong = final
    wrong["availability"] = active["availability"]
    var unrelated = final
    unrelated["operatorName"] = "Unconfirmed"
    for extras: Any in [[final], [active, active], [active, wrong], [active, unrelated], "malformed"] as [Any] {
      let fallback = try await decode(extras)
      XCTAssertNil(fallback.operators[selection.id])
      XCTAssertEqual(fallback.candidates[selection.id]?.knownAvailableCount, 2)
      XCTAssertEqual(fallback.refresh(for: selection.id).retryAfterSeconds, 12)
    }
  }

  func testUnauthorizedRefreshesTokenOnceAndDoesNotRetryOtherFailures() async throws {
    let fixture = try Fixture()
    let tokens = TokenProvider()
    var attempts = 0
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: tokens,
      load: { _ in
        attempts += 1
        return (Data(), response(status: 401))
      }
    )
    do {
      _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
      XCTFail("A second 401 must fail")
    } catch let error as ChargingAvailabilityError { XCTAssertEqual(error, .unavailable) }
    XCTAssertEqual(attempts, 2)
    let refreshes = await tokens.refreshes
    XCTAssertEqual(refreshes, [false, true])
    attempts = 0
    let failing = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: tokens,
      load: { _ in
        attempts += 1
        return (Data(), response(status: 503))
      }
    )
    do {
      _ = try await failing.fetchAvailability(context: "context", candidates: fixture.selection)
      XCTFail("An unavailable endpoint must keep its request bound")
    } catch let error as ChargingAvailabilityError {
      XCTAssertEqual(error, .temporarilyUnavailable(retryAfter: 0))
    }
    XCTAssertEqual(attempts, 1)
  }

  func testRateLimitAndUnavailableRespectRetryAfterThenReadInTheSameContext() async throws {
    let fixture = try Fixture()
    var now = fixture.now
    let retryDate = DateFormatter()
    retryDate.locale = Locale(identifier: "en_US_POSIX")
    retryDate.timeZone = TimeZone(secondsFromGMT: 0)
    retryDate.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
    var attempts: [Date] = []
    let service = HTTPChargingAvailabilityService(baseURL: URL(string: "https://example.invalid"),
      accessTokenProvider: TokenProvider(), now: { now }, load: { request in
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(body["context"] as? String, "context")
        attempts.append(now)
        switch attempts.count {
        case 1: return (Data(), response(status: 429, headers: ["Retry-After": "75"]))
        case 2: return (Data(), response(status: 503, headers: [
          "Retry-After": retryDate.string(from: now.addingTimeInterval(80))]))
        default: return (try fixture.responseData(), response(status: 200))
        }
      })
    let controller = RideAvailabilityController(fetcher: service, now: { now }, sleep: { seconds in
      if attempts.count >= 3 { try await Task.sleep(for: .seconds(600)); return }
      now.addTimeInterval(seconds)
    })
    defer { controller.cancel() }
    await controller.refresh(fixture.outcome())
    XCTAssertEqual(attempts.map { $0.timeIntervalSince(fixture.now) }, [0, 75, 155])
    XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
    XCTAssertEqual(controller.availability(for: fixture.result, operatorName: "Confirmed", onDemand: true).knownAvailableCount, 2)
  }

  func testRejectedOrExpiredRequestsNeverRestartTheSearchOrIgnoreAnExcessiveBackoff() async throws {
    let fixture = try Fixture()
    for (status, headers) in [(400, [:]), (403, [:]), (409, [:]), (429, ["Retry-After": "86400"])] {
      var attempts = 0
      let service = HTTPChargingAvailabilityService(baseURL: URL(string: "https://example.invalid"),
        accessTokenProvider: TokenProvider(), load: { _ in
          attempts += 1
          return (Data(), response(status: status, headers: headers))
        })
      let controller = RideAvailabilityController(fetcher: service, now: { fixture.now },
        sleep: { _ in XCTFail("Terminal response must not be retried") })
      await controller.refresh(fixture.outcome())
      XCTAssertFalse(controller.isLoading(for: fixture.result, operatorName: "Confirmed", context: "context"))
      XCTAssertEqual(attempts, 1)
    }
  }

  func testLongColdOutageRecoversAndAllowsAnotherOperatorToFinishDuringBackoff() async throws {
    let fixture = try Fixture()
    let result = RouteSearchResult(candidate: fixture.result.candidate, matchingFoodPOI: nil)
    let outcome = RideCandidateSearchOutcome(results: [result], coverage: fixture.outcome().coverage,
      availabilityContext: "context")
    var now = fixture.now
    var temporarilyUnavailable: [TimeInterval] = []
    var healthy: [TimeInterval] = []
    let deadline = now.addingTimeInterval(3_600)
    let fetcher = Fetcher { context, batch in
      XCTAssertEqual(context, "context")
      let selection = try XCTUnwrap(batch.first)
      if selection.operatorNames == ["Confirmed"] {
        temporarilyUnavailable.append(now.timeIntervalSince(fixture.now))
        if temporarilyUnavailable.count <= 5 { throw URLError(.timedOut) }
      } else {
        healthy.append(now.timeIntervalSince(fixture.now))
      }
      let count = selection.expectedChargingPoints
      return ChargingAvailabilityBatch(generatedAt: now, contextExpiresAt: deadline,
        refreshPending: false, retryAfterSeconds: nil, candidates: [selection.id:
          try ParkAvailability(knownAvailableCount: count, knownUnavailableCount: 0,
            unknownCount: 0, totalCount: count, lastLiveObservationAt: now, validUntil: deadline)])
    }
    let controller = RideAvailabilityController(fetcher: fetcher, now: { now }, sleep: { seconds in
      if seconds > 600 { try await Task.sleep(for: .seconds(3_600)); return }
      now.addTimeInterval(seconds)
    })
    defer { controller.cancel() }
    await controller.refresh(outcome)
    XCTAssertEqual(healthy, [10])
    XCTAssertEqual(temporarilyUnavailable, [0, 10, 40, 130, 310, 610])
    XCTAssertEqual(controller.availability(for: result, operatorName: "Confirmed", onDemand: true).knownAvailableCount, 4)
    XCTAssertFalse(controller.isLoading(for: result, operatorName: "Missing", context: "context"))
  }
}

@MainActor
private func skipRetryWait(_ interval: TimeInterval) async throws {
  if interval >= 300 { try await Task.sleep(for: .seconds(interval)) }
}

@MainActor
private final class Fetcher: ChargingAvailabilityFetching {
  var requests: [[ChargingAvailabilitySelection]] = []
  let handle:
    @MainActor (String, [ChargingAvailabilitySelection]) async throws -> ChargingAvailabilityBatch
  init(
    _ handle:
      @escaping @MainActor (String, [ChargingAvailabilitySelection]) async throws ->
      ChargingAvailabilityBatch
  ) {
    self.handle = handle
  }
  func fetchAvailability(context: String, candidates: [ChargingAvailabilitySelection]) async throws
    -> ChargingAvailabilityBatch
  {
    requests.append(candidates)
    return try await handle(context, candidates)
  }
}

private actor TokenProvider: SearchAccessTokenProviding {
  var refreshes: [Bool] = []
  func accessToken(forceRefresh: Bool) async throws -> String {
    refreshes.append(forceRefresh)
    return "synthetic-access-token-for-availability-tests"
  }
}

private struct Fixture {
  let now = Date(timeIntervalSince1970: 1_791_072_000)
  let result: RouteSearchResult
  init(singleOperator: Bool = false, snapshot: ParkAvailability? = nil) throws {
    let count = singleOperator ? 4 : 6
    var summaries = [try OperatorChargingPointSummary(name: "Confirmed", chargingPointCount: 4)]
    if !singleOperator {
      summaries.append(try OperatorChargingPointSummary(name: "Missing", chargingPointCount: 2))
    }
    let coordinate = try Coordinate(latitude: 52, longitude: 10)
    let park = try ChargingPark(
      id: UUID(), name: "Synthetic", coordinate: coordinate, navigationCoordinate: coordinate,
      operatorChargingPoints: summaries, chargingPointCount: count,
      availability: snapshot
        ?? ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: count, totalCount: count),
      maximumPower: Kilowatts(300), sourceReferences: []
    )
    result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: Meters(100), actualDrivingDistance: Meters(60_000),
        foodPOIs: []),
      matchingFoodPOI: nil, eligibleOperatorNames: ["Confirmed"]
    )
  }
  var selection: [ChargingAvailabilitySelection] { ChargingAvailabilitySelection.from([result]) }
  func outcome(context: String? = "context") -> RideCandidateSearchOutcome {
    RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: now),
      availabilityContext: context)
  }
  func batch(available: Int, pending: Bool = false) throws -> ChargingAvailabilityBatch {
    ChargingAvailabilityBatch(
      generatedAt: now, contextExpiresAt: now.addingTimeInterval(3_600),
      refreshPending: pending, retryAfterSeconds: 2,
      candidates: [
        result.id: try ParkAvailability(
          knownAvailableCount: available, knownUnavailableCount: 0, unknownCount: 4 - available,
          totalCount: 4,
          lastLiveObservationAt: available > 0 ? now : nil)
      ]
    )
  }
  func responseObject() throws -> [String: Any] {
    [
      "context": "context", "generatedAt": now.ISO8601Format(),
      "expiresAt": now.addingTimeInterval(3_600).ISO8601Format(),
      "refreshPending": false,
      "candidates": [
        [
          "id": result.id.uuidString, "operatorNames": ["Confirmed"],
          "availability": [
            "knownAvailable": 2, "knownUnavailable": 0, "unknown": 2, "total": 4, "complete": false,
            "observedAt": now.ISO8601Format(),
          ],
        ]
      ],
    ]
  }
  func responseData() throws -> Data {
    try JSONSerialization.data(withJSONObject: responseObject())
  }
}

private func response(status: Int, headers: [String: String]? = nil) -> HTTPURLResponse {
  HTTPURLResponse(
    url: URL(string: "https://example.invalid/v1/charging-parks/availability")!, statusCode: status,
    httpVersion: nil, headerFields: headers)!
}

private func mutateCandidate(_ original: [String: Any], _ mutation: (inout [String: Any]) -> Void)
  -> [String: Any]
{
  var value = original
  var candidates = value["candidates"] as! [[String: Any]]
  mutation(&candidates[0])
  value["candidates"] = candidates
  return value
}

private func mutateAvailability(
  _ original: [String: Any], _ mutation: (inout [String: Any]) -> Void
) -> [String: Any] {
  mutateCandidate(original) { candidate in
    var availability = candidate["availability"] as! [String: Any]
    mutation(&availability)
    candidate["availability"] = availability
  }
}
