import Foundation
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class CandidateSearchRequestDTOTests: XCTestCase {
  #if DEBUG && NEXTSTOP_INTERNAL_DEVICE_STAGING && !targetEnvironment(simulator)
    func testPhysicalStagingSearchAndLiveAvailabilityWithAppAttest() async throws {
      let url = try XCTUnwrap(HTTPCandidateSearchService.configuredBaseURL())
      XCTAssertEqual(url, BackendEnvironmentConfiguration.stagingURL)
      guard url == BackendEnvironmentConfiguration.stagingURL else { return }
      let service = HTTPCandidateSearchService(
        baseURL: url, accessTokenProvider: SearchAccessTokenProviderFactory.make(baseURL: url))
      // Use the fixed German release-check corridor. The device's location and profiles are private.
      let route = try RoutePolyline(coordinates: [
        Coordinate(latitude: 50.11, longitude: 8.68),
        Coordinate(latitude: 49.90, longitude: 9.12),
        Coordinate(latitude: 49.77, longitude: 9.57),
      ])
      let criteria = RideCriteria(
        distanceRange: .kilometers15To50, minimumChargingPoints: .two,
        minimumPower: .eleven, foodChain: nil)
      let page = try await service.search(
        request: RouteSearchRequest(requestID: UUID(), route: route, criteria: criteria))
      XCTAssertTrue(page.attributions.contains { $0.id == "mobi_data_bw" })
      let context = try XCTUnwrap(page.availabilityContext)
      let park = try XCTUnwrap(page.candidates.first?.park)
      let selection = ChargingAvailabilitySelection(
        id: park.id, operatorNames: park.operatorChargingPoints.map(\.name),
        expectedChargingPoints: park.chargingPointCount)
      let readings = try await service.fetchAvailability(context: context, candidates: [selection])
      XCTAssertEqual(readings.candidates[park.id]?.totalCount, park.chargingPointCount)
    }

    func testPhysicalStagingIngolstadtNavigationWithSixRegisterPoints() async throws {
      let url = try XCTUnwrap(HTTPCandidateSearchService.configuredBaseURL())
      XCTAssertEqual(url, BackendEnvironmentConfiguration.stagingURL)
      guard url == BackendEnvironmentConfiguration.stagingURL else { return }
      let service = HTTPCandidateSearchService(
        baseURL: url, accessTokenProvider: SearchAccessTokenProviderFactory.make(baseURL: url))
      let planner = MapKitRoutePlanner()
      // Public endpoints exercise the A9 approach without reading the device's position or profile.
      let origin = try Coordinate(latitude: 48.13715, longitude: 11.57549)
      let destination = try Coordinate(latitude: 48.74863, longitude: 11.4695)
      let route = try await planner.automobileRoute(from: origin, to: destination)
      let criteria = RideCriteria(
        distanceRange: .kilometers50To100, minimumChargingPoints: .six,
        minimumAvailableChargingPoints: .two, minimumPower: .threeHundred, foodChain: .mcdonalds)
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: service, enricher: MapKitCandidateEnricher(distanceProvider: planner),
        resultChecker: AppleChargingResultChecker(placeChecker: MapKitApplePlaceResolver()),
        availabilityFetcher: service)
      let outcome = try await coordinator.search(preparedRide: PreparedRideSearch(
        origin: origin, route: route,
        request: RouteSearchRequest(requestID: UUID(), route: route.polyline, criteria: criteria)))
      let parkID = try XCTUnwrap(UUID(uuidString: "CEF530DB-DF11-88A0-B234-23E1CAF4B1C6"))
      let result = try XCTUnwrap(outcome.results.first { $0.candidates.contains { $0.id == parkID } })
      XCTAssertEqual(result.eligibleOperatorNames, ["Numbat GmbH", "EnBW mobility+ AG und Co.KG"])
      let reading = try XCTUnwrap(outcome.initialAvailability.first { $0.key.id == parkID }?.value)
      XCTAssertEqual(reading.value.totalCount, 6)
      let enbw = RideAvailabilitySnapshot(outcome).availability(
        for: result, operatorName: "EnBW mobility+ AG und Co.KG")
      XCTAssertEqual(enbw.totalCount, 2)
      XCTAssertEqual(enbw.unknownCount, 0, "Both 300 kW EVSEs have a reported operator status.")
      let evidence = XCTAttachment(string: "\(enbw.knownAvailableCount) available of \(enbw.totalCount), \(enbw.unknownCount) unknown at \(outcome.availabilityEvaluatedAt)")
      evidence.name = "Ingolstadt EnBW 300 kW"
      evidence.lifetime = .keepAlways
      add(evidence)
    }

    func testPhysicalStagingOperatorAvailabilityAtReichertshofen() async throws {
      let url = try XCTUnwrap(HTTPCandidateSearchService.configuredBaseURL())
      guard url == BackendEnvironmentConfiguration.stagingURL else {
        return XCTFail("The device availability check requires staging.")
      }
      let service = HTTPCandidateSearchService(
        baseURL: url, accessTokenProvider: SearchAccessTokenProviderFactory.make(baseURL: url))
      let planner = MapKitRoutePlanner()
      let origin = try Coordinate(latitude: 48.13715, longitude: 11.57549)
      let destination = try Coordinate(latitude: 48.64428, longitude: 11.52024)
      let route = try await planner.automobileRoute(from: origin, to: destination)
      let criteria = RideCriteria(
        distanceRange: .kilometers50To100, minimumChargingPoints: .six,
        minimumPower: .threeHundred, foodChain: .mcdonalds)
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: service, enricher: MapKitCandidateEnricher(distanceProvider: planner),
        resultChecker: AppleChargingResultChecker(placeChecker: MapKitApplePlaceResolver()),
        availabilityFetcher: service)
      let outcome = try await coordinator.search(preparedRide: PreparedRideSearch(
        origin: origin, route: route,
        request: RouteSearchRequest(requestID: UUID(), route: route.polyline, criteria: criteria)))
      let operators = ["EWE Go GmbH": 4, "EnBW mobility+ AG und Co.KG": 6]
      let result = try XCTUnwrap(outcome.results.first { $0.eligibleOperatorNames == Set(operators.keys) })
      let display = RideAvailabilitySnapshot(outcome)
      for (name, count) in operators {
        let value = display.availability(for: result, operatorName: name)
        XCTAssertEqual(value.totalCount, count, name)
        XCTAssertGreaterThan(value.knownAvailableCount + value.knownUnavailableCount, 0, name)
        let reading = XCTAttachment(string:
          "\(name): \(value.knownAvailableCount) available, \(value.knownUnavailableCount) unavailable, \(value.unknownCount) unknown")
        reading.name = name
        reading.lifetime = .keepAlways
        add(reading)
      }
    }
  #endif

  func testHTTPServiceAddsProvidedAccessToken() throws {
    let token = String(repeating: "a", count: 64)
    let service = HTTPCandidateSearchService(
      baseURL: URL(string: "https://api.nextstop.tech"),
      accessTokenProvider: StubSearchAccessTokenProvider(tokens: [token])
    )

    let request = try service.makeURLRequest(
      request: makeSearchRequest(),
      accessToken: token
    )

    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
    XCTAssertEqual(
      request.url?.absoluteString,
      "https://api.nextstop.tech/v1/charging-parks/search"
    )
  }

  func testHTTPServiceFailsClosedWithoutValidAccessToken() throws {
    let invalidTokens = [
      "", "short", "$(UNRESOLVED_BUILD_SETTING)", "valid token with spaces",
    ]
    for token in invalidTokens {
      let service = HTTPCandidateSearchService(
        baseURL: URL(string: "https://api.nextstop.tech"),
        accessTokenProvider: StubSearchAccessTokenProvider(tokens: [token])
      )

      XCTAssertThrowsError(
        try service.makeURLRequest(request: makeSearchRequest(), accessToken: token)
      ) { error in
        XCTAssertEqual(error as? CandidateSearchServiceError, .invalidConfiguration)
      }
    }
  }

  func testFirstPageMatchesOpenAPIAndContainsNoProfileOrDestinationData() throws {
    let request = RouteSearchRequest(
      requestID: UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!,
      route: try RoutePolyline(
        coordinates: [
          Coordinate(latitude: 48.1372, longitude: 11.5756),
          Coordinate(latitude: 49.1, longitude: 11.9),
          Coordinate(latitude: 50.1, longitude: 12.2),
          Coordinate(latitude: 51.1, longitude: 12.6),
          Coordinate(latitude: 52.1, longitude: 13.0),
          Coordinate(latitude: 52.5251, longitude: 13.3694),
        ]
      ),
      criteria: RideCriteria(
        distanceRange: .kilometers100To150,
        minimumChargingPoints: .eight,
        minimumAvailableChargingPoints: .two,
        minimumPower: .oneHundredFifty,
        foodChain: .burgerKing
      )
    )
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]

    let data = try encoder.encode(CandidateSearchRequestDTO(request: request))
    let json = try XCTUnwrap(String(data: data, encoding: .utf8))

    XCTAssertEqual(
      json,
      #"{"criteria":{"distanceRangeMeters":{"maximum":150000,"minimum":100000},"foodChain":"burger_king","minimumChargingPoints":8,"minimumPowerKW":150},"requestId":"AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE","route":{"coordinates":[[11.5756,48.1372],[11.9,49.1],[12.2,50.1],[12.6,51.1],[13,52.1],[13.3694,52.5251]],"type":"LineString"}}"#
    )
    XCTAssertFalse(json.localizedCaseInsensitiveContains("profile"))
    XCTAssertFalse(json.localizedCaseInsensitiveContains("destination"))
    XCTAssertFalse(json.contains("Berlin"))
  }

  func testLaterPageIncludesOnlySnapshotTokenAndCursor() throws {
    let request = RouteSearchRequest(
      requestID: UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!,
      route: try RoutePolyline(
        coordinates: [
          Coordinate(latitude: 50, longitude: 8),
          Coordinate(latitude: 51, longitude: 9),
        ]
      ),
      criteria: SearchConfiguration.defaultCriteria,
      snapshotToken: "snapshot-1",
      cursor: "cursor-2"
    )

    let data = try JSONEncoder().encode(CandidateSearchRequestDTO(request: request))
    let object = try XCTUnwrap(
      JSONSerialization.jsonObject(with: data) as? [String: Any]
    )
    let page = try XCTUnwrap(object["page"] as? [String: Any])
    let criteria = try XCTUnwrap(object["criteria"] as? [String: Any])

    XCTAssertEqual(page["snapshotToken"] as? String, "snapshot-1")
    XCTAssertEqual(page["cursor"] as? String, "cursor-2")
    XCTAssertEqual(Set(page.keys), ["snapshotToken", "cursor"])
    XCTAssertNil(criteria["foodChain"])
    XCTAssertNil(criteria["nearPreferredOperators"])
  }

  func testPreferredOperatorSearchSendsOnlyTheOptInAndExistingStaticFilters() throws {
    let request = RouteSearchRequest(
      requestID: UUID(), route: try makeSearchRequest().route,
      criteria: RideCriteria(
        distanceRange: .kilometers50To100, minimumChargingPoints: .six,
        minimumAvailableChargingPoints: .two, minimumPower: .threeHundred,
        foodChain: nil, nearPreferredOperators: true))
    let data = try JSONEncoder().encode(CandidateSearchRequestDTO(request: request))
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let criteria = try XCTUnwrap(body["criteria"] as? [String: Any])

    XCTAssertEqual(Set(criteria.keys), [
      "distanceRangeMeters", "minimumChargingPoints", "minimumPowerKW", "nearPreferredOperators",
    ])
    XCTAssertEqual(criteria["nearPreferredOperators"] as? Bool, true)
    XCTAssertEqual(criteria["minimumChargingPoints"] as? Int, 6)
    XCTAssertEqual(criteria["minimumPowerKW"] as? Int, 300)
  }

  private func makeSearchRequest() throws -> RouteSearchRequest {
    RouteSearchRequest(
      requestID: UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!,
      route: try RoutePolyline(
        coordinates: [
          Coordinate(latitude: 48.1372, longitude: 11.5756),
          Coordinate(latitude: 49.1, longitude: 11.9),
          Coordinate(latitude: 50.1, longitude: 12.2),
          Coordinate(latitude: 51.1, longitude: 12.6),
          Coordinate(latitude: 52.1, longitude: 13.0),
          Coordinate(latitude: 52.5251, longitude: 13.3694),
        ]
      ),
      criteria: SearchConfiguration.defaultCriteria
    )
  }
}

private actor StubSearchAccessTokenProvider: SearchAccessTokenProviding {
  private var tokens: [String]

  init(tokens: [String]) {
    self.tokens = tokens
  }

  func accessToken(forceRefresh: Bool) async throws -> String {
    guard !tokens.isEmpty else {
      throw SearchAccessTokenProviderError.unavailable
    }
    return tokens.removeFirst()
  }
}
