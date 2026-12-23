// Hosted-test overlay only. The runner copies this file into an isolated simulator build.
#if DEBUG && targetEnvironment(simulator)
  import Combine
  import Foundation
  import MapKit
  import NextStopCore
  import SwiftUI
  import UIKit
  import XCTest

  @testable import NextStopApp

  private struct Scenario: Decodable {
    let name: String
    let from: [Double]
    let to: [Double]
    let progressKM: Double?
    let range: DistanceRangeOption
    let points: MinimumChargingPointsOption
    let power: MinimumPowerOption
    let available: MinimumAvailableChargingPointsOption?
    let food: FoodChain?
    let preferred: Bool

    var criteria: RideCriteria {
      RideCriteria(
        distanceRange: range, minimumChargingPoints: points,
        minimumAvailableChargingPoints: available, minimumPower: power,
        foodChain: food, nearPreferredOperators: preferred)
    }

    func origin(using planner: RetryingRoutePlanner, destination: Coordinate) async throws
      -> Coordinate
    {
      let origin = try Coordinate(latitude: from[0], longitude: from[1])
      guard let progressKM else { return origin }
      let route = try await planner.automobileRoute(from: origin, to: destination)
      var remaining = progressKM * 1000
      var previous = origin
      func map(_ point: Coordinate) -> MKMapPoint {
        MKMapPoint(CLLocationCoordinate2D(latitude: point.latitude, longitude: point.longitude))
      }
      for point in route.polyline.coordinates {
        let segment = map(point).distance(to: map(previous))
        if segment >= remaining {
          XCTAssertLessThan(min(remaining, segment - remaining), 3000)
          return remaining < segment / 2 ? previous : point
        }
        remaining -= segment
        previous = point
      }
      throw XCTSkip("Checkpoint outside the MapKit route")
    }
  }

  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(
      _ session: URLSession, task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
      completionHandler(nil)
    }
  }

  // Decode operator counts independently of the app. Keep only the
  // public per-operator counts and discard all route and snapshot information.
  private struct WireReply: Decodable {
    struct Operator: Decodable {
      let name: String
      let chargingPoints: Int
    }
    struct Source: Decodable {
      let liveObservedAt: String?
    }
    struct Candidate: Decodable {
      let id: UUID
      let chargingPoints: Int
      let operatorChargingPoints: [Operator]
      let availability: CandidateSearchResponseDTO.AvailabilityDTO
      let sources: [Source]
    }
    let candidates: [Candidate]
    let availabilityContext: String?
    let reportedAvailabilityContext: String?
    let coverage: CandidateSearchResponseDTO.CoverageDTO
  }

  @MainActor private final class Ride: CurrentLocationProviding {
    let scenario: Scenario
    let origin: Coordinate
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    var counts: [UUID: [String: Int]] = [:]
    let started = Date()
    var displayed: Date?
    var states: [String] = []
    var httpOK = true
    var readCount = 0

    init(_ scenario: Scenario, origin: Coordinate) {
      self.scenario = scenario
      self.origin = origin
    }

    func currentLocation() async throws -> Coordinate { origin }

    func load(_ request: URLRequest) async throws -> (Data, URLResponse) {
      if displayed != nil {
        XCTFail("Search traffic after presenting results for \(scenario.name)")
        throw CancellationError()
      }
      guard let url = request.url, url.scheme == "https",
        url.host == "nextstop-gateway-353471052580.europe-west1.run.app",
        url.port == nil, url.user == nil, url.password == nil, url.query == nil,
        request.httpMethod == "POST", readCount < 100,
        Date().timeIntervalSince(started) < 360
      else { throw CancellationError() }
      guard url.path == "/v1/charging-parks/search",
        request.value(forHTTPHeaderField: "X-NextStop-Availability-Review") == nil
      else {
        httpOK = false
        XCTFail("Unexpected availability request or review header")
        throw CancellationError()
      }
      let body = try XCTUnwrap(request.httpBody)
      let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
      let criteria = try XCTUnwrap(payload["criteria"] as? [String: Any])
      XCTAssertEqual(criteria["distanceRangeMeters"] as? [String: Int], [
        "minimum": scenario.range.range.lowerBound.value,
        "maximum": scenario.range.range.upperBound.value,
      ])
      XCTAssertEqual(criteria["minimumPowerKW"] as? Int, scenario.power.rawValue)
      XCTAssertEqual(criteria["minimumChargingPoints"] as? Int, scenario.points.rawValue)
      XCTAssertEqual(criteria["nearPreferredOperators"] as? Bool ?? false, scenario.preferred)
      XCTAssertEqual(criteria["foodChain"] as? String, scenario.food?.rawValue)
      XCTAssertTrue(Set(criteria.keys).isSubset(of: [
        "distanceRangeMeters", "minimumPowerKW", "minimumChargingPoints",
        "nearPreferredOperators", "foodChain",
      ]))
      if payload["page"] == nil { counts.removeAll() }
      readCount += 1
      let response: (Data, URLResponse)
      do {
        response = try await session.data(for: request)
      } catch {
        httpOK = false
        throw error
      }
      guard (response.1 as? HTTPURLResponse)?.statusCode == 200 else {
        httpOK = false
        return response
      }
      guard response.0.count <= 2 * 1_024 * 1_024 else { throw CancellationError() }
      let reply = try JSONDecoder().decode(WireReply.self, from: response.0)
      guard reply.availabilityContext == nil, reply.reportedAvailabilityContext == nil,
        reply.coverage.status != .stale,
        !reply.coverage.unavailableSources.contains(where: { $0.hasSuffix(":live") })
      else {
        httpOK = false
        XCTFail("Unexpected availability context, live coverage or stale projection")
        throw CancellationError()
      }
      for park in reply.candidates {
        let value = park.availability
        guard value.knownAvailable == 0, value.knownUnavailable == 0, !value.complete,
          value.unknown == park.chargingPoints, value.total == park.chargingPoints,
          value.observedAt == nil, value.validUntil == nil, value.staleReportAt == nil,
          value.researchURL == nil, value.researchURLs == nil, value.verifiedTotal == nil,
          value.voltage800 == nil, park.sources.allSatisfy({ $0.liveObservedAt == nil })
        else {
          httpOK = false
          XCTFail("Unexpected occupancy evidence in a static candidate")
          throw CancellationError()
        }
        var operators: [String: Int] = [:]
        for op in park.operatorChargingPoints {
          XCTAssertNil(operators.updateValue(op.chargingPoints, forKey: op.name))
        }
        XCTAssertEqual(operators.values.reduce(0, +), park.chargingPoints)
        XCTAssertNil(counts.updateValue(operators, forKey: park.id))
      }
      return response
    }

    func operatorEvidence(
      _ op: ChargingPointPresentation.OperatorRow, in row: RouteSearchResult, registered: Int
    ) throws -> [String: Any] {
      let summary = try XCTUnwrap(row.operatorChargingPoints.first { $0.name == op.name })
      XCTAssertEqual(summary.chargingPointCount, registered)
      XCTAssertEqual(op.chargingPointCount, registered)
      XCTAssertNil(op.status)
      XCTAssertNil(op.voltageHint)
      XCTAssertTrue(op.citations.isEmpty)
      let sites = row.locationLookups.filter { $0.operatorName == op.name }
      let addresses = Set(
        sites.map { site in
          let a = site.address
          return [a.postalCode, a.city, a.street, a.houseNumber].compactMap { $0 }.joined(
            separator: " ")
        })
      var result: [String: Any] = [
        "name": op.name, "address": addresses.sorted().joined(separator: " · "),
        "shown": op.chargingPointCount, "raw": summary.chargingPointCount,
        "registered": registered, "text": op.status ?? "", "voltageHint": op.voltageHint ?? "",
        "citations": op.citations.count,
      ]
      if let site = sites.first {
        result["latitude"] = site.coordinate.latitude
        result["longitude"] = site.coordinate.longitude
      }
      return result
    }

    func run(planner: RetryingRoutePlanner, destination: SavedDestination) async throws {
      let base = BackendEnvironmentConfiguration.stagingURL
      let service = HTTPCandidateSearchService(
        baseURL: base,
        accessTokenProvider: SearchAccessTokenProviderFactory.make(
          baseURL: base,
          launchEnvironment: [
            "NEXTSTOP_BACKEND_ENVIRONMENT": "staging", "NEXTSTOP_STAGING_HOSTING": "cloud-run",
          ]),
        load: { [unowned self] in try await self.load($0) })
      let resolver = MapKitApplePlaceResolver(placeIDs: LocalChargingPlaceIDs())
      let coordinator = RideCandidateSearchCoordinator(
        pageSearcher: service, enricher: MapKitCandidateEnricher(distanceProvider: planner),
        resultChecker: AppleChargingResultChecker(placeChecker: resolver))
      let profile = try UserProfile(
        name: "QA", destination: destination, criteria: scenario.criteria, createdAt: started,
        updatedAt: started)
      let draft = RideSearchDraft(profile: profile)
      XCTAssertEqual(profile.criteria.minimumAvailableChargingPoints, scenario.available)
      XCTAssertNil(draft.criteria.minimumAvailableChargingPoints)
      let vm = RidePreparationViewModel(
        draft: draft, locationProvider: self, routePlanner: planner,
        candidateSearcher: coordinator)
      let observer = vm.$candidateSearchState.sink { [weak self] value in
        guard let self else { return }
        switch value {
        case .idle: states.append("idle")
        case .searching: states.append("searching")
        case .results:
          states.append("results")
          displayed = Date()
        case .noResults:
          states.append("none")
          displayed = Date()
        case .failed: states.append("failed")
        }
      }
      let scene = try XCTUnwrap(
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
          .first {
            $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive
          })
      let previous = scene.keyWindow
      let window = UIWindow(windowScene: scene)
      let controller = UIHostingController(
        rootView: NavigationStack {
          RidePreparationView(
            viewModel: vm, navigationLauncher: AppleMapsLauncher(), placeResolver: resolver)
        })
      window.rootViewController = controller
      window.makeKeyAndVisible()
      defer {
        observer.cancel()
        window.isHidden = true
        window.rootViewController = nil
        previous?.makeKeyAndVisible()
        session.finishTasksAndInvalidate()
      }
      while displayed == nil && states.last != "failed" && Date().timeIntervalSince(started) < 360 {
        if case .failed = vm.state { break }
        try await Task.sleep(for: .milliseconds(100))
      }
      let outcome: RideCandidateSearchOutcome
      switch vm.candidateSearchState {
      case .results(let value), .noResults(let value): outcome = value
      default:
        XCTFail("No completed results for \(scenario.name)")
        return
      }
      let reads = readCount
      let finish = try XCTUnwrap(displayed)
      XCTAssertGreaterThan(reads, 0)
      let staticOnly = outcome.availabilityContext == nil
        && outcome.initialAvailability.isEmpty && outcome.initialOperatorAvailability.isEmpty
      XCTAssertTrue(staticOnly)
      let presentations = ChargingPointPresentation.results(outcome)
      XCTAssertEqual(presentations.count, outcome.results.count)
      let distances = outcome.results.map { $0.candidate.actualDrivingDistance.value }
      XCTAssertEqual(distances, distances.sorted())
      XCTAssertLessThanOrEqual(distances.count, SearchConfiguration.maximumResultCount)
      XCTAssertFalse(outcome.liveCheckTimedOut)
      for (i, row) in outcome.results.enumerated() {
        let points = presentations[i]
        XCTAssertTrue(points.citations.isEmpty)
        XCTAssertNil(points.voltageHint)
        XCTAssertEqual(points.chargingPointCount, row.chargingPointCount)
        XCTAssertEqual(points.operators.map(\.name), row.operatorChargingPoints.map(\.name))
        var registered: [String: Int] = [:]
        for candidate in row.candidates {
          let entries = try XCTUnwrap(counts[candidate.id])
          let matched = entries.filter { row.eligibleOperatorNames?.contains($0.key) ?? true }
          if !scenario.preferred {
            XCTAssertGreaterThanOrEqual(matched.values.reduce(0, +), scenario.points.rawValue)
          }
          for (name, count) in matched { registered[name, default: 0] += count }
        }
        XCTAssertEqual(Set(registered.keys), Set(points.operators.map(\.name)))
        let operators = try points.operators.map { op in
          try operatorEvidence(op, in: row, registered: XCTUnwrap(registered[op.name]))
        }
        let park: [String: Any] = [
          "rank": i + 1, "m": distances[i], "raw": row.chargingPointCount,
          "shown": points.chargingPointCount, "ops": operators,
          "food": row.matchingFoodPOI?.chain.rawValue ?? "off",
          "preferred": row.isPreferredOperatorGroup,
        ]
        try emit("PARK", park)
        XCTAssertEqual(row.matchingFoodPOI?.chain, scenario.food)
        XCTAssertEqual(row.isPreferredOperatorGroup, scenario.preferred)
        XCTAssertGreaterThanOrEqual(row.chargingPointCount, scenario.points.rawValue)
      }
      try await Task.sleep(for: .milliseconds(500))
      let stable =
        states == ["idle", "searching", outcome.results.isEmpty ? "none" : "results"]
        && reads == readCount
      XCTAssertTrue(stable)
      try emit(
        "END",
        [
          "startedAt": ISO8601DateFormatter().string(from: started),
          "displayedAt": ISO8601DateFormatter().string(from: finish),
          "searchMs": Int(finish.timeIntervalSince(started) * 1000),
          "staticOnly": staticOnly, "searchRequests": reads,
          "effectiveFree": draft.criteria.minimumAvailableChargingPoints?.rawValue ?? 0,
          "timeout": outcome.liveCheckTimedOut, "stable": stable, "httpOK": httpOK,
          "rows": distances.count,
          "minKW": scenario.power.rawValue, "points": scenario.points.rawValue,
          "range": scenario.range.rawValue, "food": scenario.food?.rawValue ?? "off",
          "free": scenario.available?.rawValue ?? 0, "preferred": scenario.preferred,
        ])
    }

    func emit(_ kind: String, _ detail: [String: Any]) throws {
      let json = try JSONSerialization.data(withJSONObject: detail, options: [.sortedKeys])
      print("HISTORY \(scenario.name) \(kind) \(String(decoding: json, as: UTF8.self))")
    }
  }

  @MainActor final class ProfileRepositoryTests: XCTestCase {
    func testHistoricalSearches() async throws {
      let env = ProcessInfo.processInfo.environment
      XCTAssertEqual(
        BackendEnvironmentConfiguration.stagingURL.host,
        "nextstop-gateway-353471052580.europe-west1.run.app")
      let data = Data(try XCTUnwrap(env["NEXTSTOP_SCENARIOS"]).utf8)
      let cases = try JSONDecoder().decode([Scenario].self, from: data)
      XCTAssertEqual(cases.prefix(2).map(\.name), ["A8Preferred", "A8McDonalds"])
      let planner = RetryingRoutePlanner(
        base: RateLimitedRoutePlanner(base: MapKitRoutePlanner(), gate: DirectionsRequestGate()))
      for (index, scenario) in cases.enumerated() {
        XCTAssertEqual(scenario.from.count, 2)
        XCTAssertEqual(scenario.to.count, 2)
        XCTAssertEqual(scenario.criteria.minimumPower, scenario.power)
        XCTAssertEqual(scenario.criteria.minimumAvailableChargingPoints, scenario.available)
        XCTAssertEqual(scenario.criteria.distanceRange, scenario.range)
        XCTAssertEqual(scenario.criteria.nearPreferredOperators, scenario.preferred)
        XCTAssertEqual(scenario.criteria.foodChain, scenario.food)
        guard env["NEXTSTOP_LIVE_TEST"] == "staging" else { continue }
        print("HISTORY \(scenario.name) START")
        let to = try Coordinate(latitude: scenario.to[0], longitude: scenario.to[1])
        let destination = try SavedDestination(displayName: scenario.name, coordinate: to)
        let ride = Ride(
          scenario, origin: try await scenario.origin(using: planner, destination: to))
        try await ride.run(planner: planner, destination: destination)
        if !ride.httpOK {
          XCTFail("Staging HTTP failure. Stop further searches.")
          break
        }
        if index + 1 < cases.count { try await Task.sleep(for: .seconds(5)) }
      }
      if env["NEXTSTOP_LIVE_TEST"] == "offline" {
        print("Validated \(cases.count) scenarios offline")
      }
    }
  }
#endif
