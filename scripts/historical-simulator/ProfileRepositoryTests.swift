// Hosted-test overlay only. The runner copies this file into an isolated simulator build.
#if DEBUG && targetEnvironment(simulator)
  import Combine
  import CryptoKit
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

  // Decode a small, independent copy of the wire counts. Do not retain headers, tokens or route data.
  private struct WireReply: Decodable {
    struct Value: Decodable {
      let knownAvailable, knownUnavailable, unknown, total: Int
      let researchURL: String?
      let researchURLs: [String]?
      let verifiedTotal: Int?

      var sources: [String] { researchURLs ?? researchURL.map { [$0] } ?? [] }
    }
    struct Operator: Decodable {
      let operatorName: String
      let availability: Value
      let refreshPending: Bool?
    }
    struct Candidate: Decodable {
      let id: UUID
      let operatorNames: [String]
      let availability: Value
      let refreshPending: Bool?
      let operators: [Operator]?
    }
    let candidates: [Candidate]
    let context: String
    let refreshPending: Bool
    let generatedAt: String
  }

  @MainActor private final class Ride: CurrentLocationProviding {
    let scenario: Scenario
    let origin: Coordinate
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    var replies: [UUID: [String: (WireReply.Value, String)]] = [:]
    private var context: String?
    let started = Date()
    var liveStart: Date?
    var displayed: Date?
    var states: [String] = []
    var httpOK = true
    var readCount = 0
    var requested: [UUID: Set<String>] = [:]

    init(_ scenario: Scenario, origin: Coordinate) {
      self.scenario = scenario
      self.origin = origin
    }

    func currentLocation() async throws -> Coordinate { origin }

    // Wait between searches only. Each individual ride retains the application's real timing.
    var spacing: TimeInterval {
      let count = requested.values.reduce(0) { $0 + $1.count }
      let elapsed = Date().timeIntervalSince(liveStart ?? started)
      return min(60, max(5, Double(count) * 5.2 + 3 - elapsed))
    }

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
      let live = url.path == "/v1/charging-parks/availability"
      guard live || url.path == "/v1/charging-parks/search" else { throw CancellationError() }
      XCTAssertEqual(request.value(forHTTPHeaderField: "X-NextStop-Availability-Review"), live ? "2" : nil)
      if live && liveStart == nil { liveStart = Date() }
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
      if live, response.0.count <= 256 * 1024,
        let reply = try? JSONDecoder().decode(WireReply.self, from: response.0)
      {
        if context != reply.context {
          replies.removeAll()
          context = reply.context
        }
        for park in reply.candidates {
          requested[park.id, default: []].formUnion(park.operatorNames)
          let pending = park.refreshPending ?? reply.refreshPending
          if let name = park.operatorNames.first, park.operatorNames.count == 1 {
            if !pending {
              replies[park.id, default: [:]][name] = (park.availability, reply.generatedAt)
            }
          } else {
            XCTAssertTrue(
              park.availability.sources.isEmpty && park.availability.verifiedTotal == nil,
              "A shared total must not cite a single operator")
            for row in park.operators ?? [] where !(row.refreshPending ?? pending) {
              replies[park.id, default: [:]][row.operatorName] = (
                row.availability, reply.generatedAt
              )
            }
          }
        }
      }
      return response
    }

    func operatorEvidence(
      _ op: ChargingPointPresentation.OperatorRow, in row: RouteSearchResult,
      snapshot: RideAvailabilitySnapshot
    ) -> [String: Any] {
      let live = snapshot.availability(for: row, operatorName: op.name)
      let selected = ChargingAvailabilitySelection.operatorSelections(for: row).filter {
        $0.operatorNames == [op.name]
      }
      let records = selected.compactMap { replies[$0.id]?[op.name] }
      let registered = selected.reduce(0) { $0 + $1.expectedChargingPoints }
      var required = 0
      for key in selected {
        guard let value = replies[key.id]?[op.name]?.0 else { continue }
        if let verified = value.verifiedTotal {
          XCTAssertTrue((0...256).contains(verified))
          XCTAssertEqual(value.unknown, 0)
          XCTAssertFalse(value.sources.isEmpty)
        }
        let count = value.verifiedTotal ?? key.expectedChargingPoints
        XCTAssertEqual(value.total, count)
        required += count
        XCTAssertLessThanOrEqual(value.sources.count, 20)
        if let primary = value.researchURL { XCTAssertEqual(primary, value.sources.first) }
      }
      let free = records.reduce(0) { $0 + $1.0.knownAvailable }
      let blocked = records.reduce(0) { $0 + $1.0.knownUnavailable }
      let unknown = records.reduce(0) { $0 + $1.0.unknown }
      let total = records.reduce(0) { $0 + $1.0.total }
      let complete = !selected.isEmpty && selected.count == records.count
      var wire: [String: Any] = [
        "registered": registered,
        "free": free, "blocked": blocked, "unknown": unknown, "total": total,
        "required": required, "complete": complete, "generatedAt": records.map { $0.1 }.max() ?? "",
      ]
      if selected.count == 1, let verified = records.first?.0.verifiedTotal {
        wire["verifiedTotal"] = verified
      }
      XCTAssertTrue(complete, op.name)
      XCTAssertEqual(total, required, op.name)
      XCTAssertEqual(total, live.totalCount, op.name)
      XCTAssertEqual(free, live.knownAvailableCount, op.name)
      XCTAssertEqual(blocked, live.knownUnavailableCount, op.name)
      XCTAssertEqual(unknown, live.unknownCount, op.name)
      XCTAssertEqual(op.chargingPointCount, free + blocked > 0 ? free + blocked : total, op.name)
      var cited: [String] = []
      for (value, _) in records where value.total > 0 {
        for source in value.sources where !cited.contains(source) { cited.append(source) }
      }
      XCTAssertTrue(op.citations.map { $0.url.absoluteString } == cited, "Citation mismatch for \(op.name)")
      XCTAssertTrue(op.citations.allSatisfy { $0.operatorName == op.name })
      let sites = row.locationLookups.filter { $0.operatorName == op.name }
      let addresses = Set(
        sites.map { site in
          let a = site.address
          return [a.postalCode, a.city, a.street, a.houseNumber].compactMap { $0 }.joined(
            separator: " ")
        })
      var result: [String: Any] = [
        "name": op.name, "address": addresses.sorted().joined(separator: " · "),
        "shown": op.chargingPointCount, "raw": live.totalCount,
        "free": live.knownAvailableCount, "blocked": live.knownUnavailableCount,
        "unknown": live.unknownCount, "text": op.status ?? "", "voltageHint": op.voltageHint ?? "",
        "citationNumbers": op.citations.map(\.id),
        "citationHashes": op.citations.map { citation in
          SHA256.hash(data: Data(citation.url.absoluteString.utf8)).map { String(format: "%02x", $0) }.joined()
        },
        "api": wire,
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
        resultChecker: AppleChargingResultChecker(placeChecker: resolver),
        availabilityFetcher: service)
      let profile = try UserProfile(
        name: "QA", destination: destination, criteria: scenario.criteria, createdAt: started,
        updatedAt: started)
      let vm = RidePreparationViewModel(
        draft: RideSearchDraft(profile: profile), locationProvider: self, routePlanner: planner,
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
      let snapshot = RideAvailabilitySnapshot(outcome)
      let presentations = ChargingPointPresentation.results(outcome)
      let footnotes = presentations.flatMap(\.citations)
      XCTAssertEqual(footnotes.map(\.id), footnotes.indices.map { $0 + 1 })
      let distances = outcome.results.map { $0.candidate.actualDrivingDistance.value }
      XCTAssertEqual(distances, distances.sorted())
      XCTAssertLessThanOrEqual(distances.count, SearchConfiguration.maximumResultCount)
      XCTAssertFalse(outcome.liveCheckTimedOut)
      for (i, row) in outcome.results.enumerated() {
        let points = presentations[i]
        for citation in points.citations {
          XCTAssertEqual(citation.rank, i + 1)
          XCTAssertEqual(citation.marker, "[\(citation.id)]")
        }
        let operators = points.operators.map { operatorEvidence($0, in: row, snapshot: snapshot) }
        let park: [String: Any] = [
          "rank": i + 1, "m": distances[i], "raw": row.chargingPointCount,
          "shown": points.chargingPointCount, "ops": operators,
          "food": row.matchingFoodPOI?.chain.rawValue ?? "off",
          "preferred": row.isPreferredOperatorGroup,
        ]
        try emit("PARK", park)
        XCTAssertEqual(row.matchingFoodPOI?.chain, scenario.food)
        XCTAssertEqual(row.isPreferredOperatorGroup, scenario.preferred)
        let members = ChargingAvailabilitySelection.from([row])
        let readings = members.compactMap { outcome.initialAvailability[$0]?.value }
        XCTAssertEqual(readings.count, members.count)
        let eligible = readings.map { $0.knownAvailableCount + $0.unknownCount }
        let minimum = scenario.available?.rawValue ?? 0
        XCTAssertEqual(readings.reduce(0) { $0 + $1.totalCount }, row.chargingPointCount)
        if scenario.preferred {
          XCTAssertGreaterThanOrEqual(row.chargingPointCount, scenario.points.rawValue)
          XCTAssertGreaterThanOrEqual(eligible.reduce(0, +), minimum)
        } else {
          XCTAssertTrue(readings.allSatisfy { $0.totalCount >= scenario.points.rawValue })
          XCTAssertTrue(eligible.allSatisfy { $0 >= minimum })
        }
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
          "liveMs": Int(finish.timeIntervalSince(liveStart ?? finish) * 1000),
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
        if index + 1 < cases.count { try await Task.sleep(for: .seconds(ride.spacing)) }
      }
      if env["NEXTSTOP_LIVE_TEST"] == "offline" {
        print("Validated \(cases.count) scenarios offline")
      }
    }
  }
#endif
