import Foundation
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class CandidateSearchRequestDTOTests: XCTestCase {
  #if DEBUG && NEXTSTOP_INTERNAL_DEVICE_STAGING && !targetEnvironment(simulator)
    private func automatedDeviceService() throws -> HTTPCandidateSearchService {
      let url = try XCTUnwrap(HTTPCandidateSearchService.configuredBaseURL())
      guard url == BackendEnvironmentConfiguration.stagingURL else {
        throw CandidateSearchServiceError.invalidConfiguration
      }
      return HTTPCandidateSearchService(
        baseURL: url, accessTokenProvider: SearchAccessTokenProviderFactory.make(baseURL: url))
    }

    func testPhysicalStagingStaticSearchWithAppAttest() async throws {
      let service = try automatedDeviceService()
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
      XCTAssertNil(page.availabilityContext)
      let park = try XCTUnwrap(page.candidates.first?.park)
      XCTAssertGreaterThanOrEqual(park.chargingPointCount, criteria.minimumChargingPoints.rawValue)
      XCTAssertEqual(park.availability.unknownCount, park.chargingPointCount)
    }

    func testPhysicalStagingIngolstadtNavigationWithSixRegisterPoints() async throws {
      let service = try automatedDeviceService()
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
        resultChecker: AppleChargingResultChecker(placeChecker: MapKitApplePlaceResolver()))
      let outcome = try await coordinator.search(preparedRide: PreparedRideSearch(
        origin: origin, route: route,
        request: RouteSearchRequest(requestID: UUID(), route: route.polyline, criteria: criteria)))
      let parkID = try XCTUnwrap(UUID(uuidString: "CEF530DB-DF11-88A0-B234-23E1CAF4B1C6"))
      let result = try XCTUnwrap(outcome.results.first { $0.candidates.contains { $0.id == parkID } })
      XCTAssertEqual(result.eligibleOperatorNames, ["Numbat GmbH", "EnBW mobility+ AG und Co.KG"])
      XCTAssertEqual(result.chargingPointCount, 6)
      XCTAssertEqual(result.operatorChargingPoints.first { $0.name == "EnBW mobility+ AG und Co.KG" }?.chargingPointCount, 2)
      XCTAssertTrue(outcome.initialAvailability.isEmpty)
      XCTAssertTrue(outcome.initialOperatorAvailability.isEmpty)
    }

    func testPhysicalStagingOperatorCountsAtReichertshofen() async throws {
      let service = try automatedDeviceService()
      let planner = MapKitRoutePlanner()
      let origin = try Coordinate(latitude: 48.13715, longitude: 11.57549)
      let destination = try Coordinate(latitude: 48.64428, longitude: 11.52024)
      let route = try await planner.automobileRoute(from: origin, to: destination)
      let criteria = RideCriteria(
        distanceRange: .kilometers50To100, minimumChargingPoints: .six,
        minimumPower: .threeHundred, foodChain: .mcdonalds)
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: service, enricher: MapKitCandidateEnricher(distanceProvider: planner),
        resultChecker: AppleChargingResultChecker(placeChecker: MapKitApplePlaceResolver()))
      let outcome = try await coordinator.search(preparedRide: PreparedRideSearch(
        origin: origin, route: route,
        request: RouteSearchRequest(requestID: UUID(), route: route.polyline, criteria: criteria)))
      let operators = ["EWE Go GmbH": 4, "EnBW mobility+ AG und Co.KG": 6]
      let result = try XCTUnwrap(outcome.results.first { $0.eligibleOperatorNames == Set(operators.keys) })
      for (name, count) in operators {
        XCTAssertEqual(result.operatorChargingPoints.first { $0.name == name }?.chargingPointCount, count, name)
      }
      XCTAssertNil(outcome.availabilityContext)
      XCTAssertTrue(ChargingPointPresentation.results(outcome).flatMap(\.operators).allSatisfy { $0.status == nil })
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
        distanceRange: .kilometers50To150, minimumChargingPoints: .six,
        minimumAvailableChargingPoints: .two, minimumPower: .threeHundred,
        foodChain: nil, nearPreferredOperators: true))
    let data = try JSONEncoder().encode(CandidateSearchRequestDTO(request: request))
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let criteria = try XCTUnwrap(body["criteria"] as? [String: Any])

    XCTAssertEqual(Set(criteria.keys), [
      "distanceRangeMeters", "minimumChargingPoints", "minimumPowerKW", "nearPreferredOperators",
    ])
    XCTAssertEqual(criteria["nearPreferredOperators"] as? Bool, true)
    XCTAssertEqual(criteria["distanceRangeMeters"] as? [String: Int], [
      "minimum": 50_000, "maximum": 150_000,
    ])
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
