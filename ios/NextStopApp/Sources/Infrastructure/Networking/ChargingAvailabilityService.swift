import Foundation
import NextStopCore

struct ChargingAvailabilitySelection: Hashable, Sendable {
  let id: UUID
  let operatorNames: [String]
  let expectedChargingPoints: Int

  /// Each displayed reading belongs to one surviving park and one confirmed operator.
  static func operatorSelections(for result: RouteSearchResult) -> [Self] {
    result.candidates.flatMap { candidate in
      candidate.park.operatorChargingPoints.compactMap { summary in
        guard result.eligibleOperatorNames?.contains(summary.name) ?? true else { return nil }
        return Self(
          id: candidate.id, operatorNames: [summary.name],
          expectedChargingPoints: summary.chargingPointCount)
      }
    }
  }

  /// The wire format permits each park ID only once per request. Schedule parks with
  /// several remaining operators first so their selections fit into as few batches as possible.
  static func displayBatches(_ selections: [Self]) -> [[Self]] {
    var pending = Dictionary(grouping: Set(selections), by: \.id)
      .mapValues { $0.sorted { $0.operatorNames[0] > $1.operatorNames[0] } }
    var batches: [[Self]] = []
    while !pending.isEmpty {
      let next = pending.keys.sorted { lhs, rhs in
        let left = pending[lhs]!.count
        let right = pending[rhs]!.count
        return left == right ? lhs.uuidString < rhs.uuidString : left > right
      }.prefix(50)
      var batch: [Self] = []
      for id in next {
        batch.append(pending[id]!.removeLast())
        if pending[id]?.isEmpty == true { pending[id] = nil }
      }
      batches.append(batch)
    }
    return batches
  }

  /// Older servers supply one pending bit per request. Isolate one unresolved
  /// selection in turn so another site's job cannot keep a terminal unknown pending.
  static func retryBatches(_ batch: [Self], pass: Int) -> [[Self]] {
    guard pass > 0, batch.count > 1 else { return [batch] }
    var remainder = batch
    let isolated = remainder.remove(at: (pass - 1) % batch.count)
    return [remainder, [isolated]]
  }

  static func from(_ results: [RouteSearchResult]) -> [Self] {
    var selections: [UUID: (selection: Self, drivingDistance: Meters)] = [:]
    for result in results {
      for candidate in result.candidates {
        let operators = candidate.park.operatorChargingPoints.filter {
          result.eligibleOperatorNames?.contains($0.name) ?? true
        }
        // Never truncate a unit's operators: its live total must cover the exact displayed subset.
        guard !operators.isEmpty, operators.count <= 20 else { continue }
        selections[candidate.id] = (
          Self(
            id: candidate.id, operatorNames: operators.map(\.name).sorted(),
            expectedChargingPoints: operators.reduce(0) { $0 + $1.chargingPointCount }
          ), candidate.actualDrivingDistance
        )
      }
    }
    return selections.values.sorted { lhs, rhs in
      if lhs.drivingDistance == rhs.drivingDistance {
        return lhs.selection.id.uuidString < rhs.selection.id.uuidString
      }
      return lhs.drivingDistance < rhs.drivingDistance
    }.map(\.selection)
  }
}

struct ChargingAvailabilityRefresh: Sendable {
  let pending: Bool
  let retryAfterSeconds: TimeInterval?
}

struct OperatorAvailabilityReading: Sendable {
  let value: ParkAvailability
  let refresh: ChargingAvailabilityRefresh?
  var researchURLs: [URL] = []
  var verifiedTotal: Int? = nil
}

struct ChargingAvailabilityBatch: Sendable {
  static let requestTimeout: TimeInterval = 20
  static let maximumContextLifetime: TimeInterval = 3_600
  let generatedAt: Date
  let contextExpiresAt: Date
  let refreshPending: Bool
  let retryAfterSeconds: TimeInterval?
  let candidates: [UUID: ParkAvailability]
  var candidateRefresh: [UUID: ChargingAvailabilityRefresh] = [:]
  var operators: [UUID: [String: OperatorAvailabilityReading]] = [:]
  var singleOperatorSources: [UUID: [URL]] = [:]
  var singleVerifiedTotals: [UUID: Int] = [:]

  func refresh(for id: UUID) -> ChargingAvailabilityRefresh {
    candidateRefresh[id] ?? ChargingAvailabilityRefresh(
      pending: refreshPending, retryAfterSeconds: retryAfterSeconds)
  }
}

enum ChargingAvailabilityError: Error, Equatable {
  case unavailable
  case contextUnavailable
  case temporarilyUnavailable(retryAfter: TimeInterval)
  case invalidResponse

  static func backoff(afterFailures failures: Int) -> TimeInterval {
    let delays: [TimeInterval] = [10, 30, 90, 180, 300]
    return delays[min(failures, delays.count - 1)]
  }

  static func retryDelay(after error: Error) -> TimeInterval? {
    if let failure = error as? Self, case .temporarilyUnavailable(let delay) = failure {
      return delay
    }
    guard let code = (error as? URLError)?.code,
      [.timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotFindHost,
        .cannotConnectToHost, .dnsLookupFailed].contains(code) else { return nil }
    return 0
  }
}

@MainActor
protocol ChargingAvailabilityFetching: AnyObject {
  func fetchAvailability(
    context: String, candidates: [ChargingAvailabilitySelection]
  ) async throws -> ChargingAvailabilityBatch
}

@MainActor
final class HTTPChargingAvailabilityService: ChargingAvailabilityFetching {
  typealias Load = @MainActor (URLRequest) async throws -> (Data, URLResponse)
  private let baseURL: URL?
  private let accessTokenProvider: (any SearchAccessTokenProviding)?
  private let now: @MainActor () -> Date
  private let load: Load

  // Only opt down to the automated budget. The server verifies the token
  // independently, including simulator tokens that always use that budget.
  static func reviewHeader(for baseURL: URL) -> String {
    #if DEBUG && NEXTSTOP_INTERNAL_DEVICE_STAGING && !targetEnvironment(simulator)
      if baseURL == BackendEnvironmentConfiguration.stagingURL {
        return deviceStagingReviewHeader(
          environment: ProcessInfo.processInfo.environment,
          arguments: ProcessInfo.processInfo.arguments,
          xctestLoaded: NSClassFromString("XCTestCase") != nil)
      }
    #endif
    return "2"
  }

  #if DEBUG
    static func deviceStagingReviewHeader(
      environment: [String: String], arguments: [String], xctestLoaded: Bool
    ) -> String {
      let automated = xctestLoaded || arguments.contains("--ui-testing")
        || environment["NEXTSTOP_AUTOMATED_TEST"] == "1"
        || environment["XCTestConfigurationFilePath"] != nil
        || environment["XCTestSessionIdentifier"] != nil
      return automated ? "2-automated" : "2"
    }
  #endif

  init(
    baseURL: URL?, accessTokenProvider: (any SearchAccessTokenProviding)?,
    now: @escaping @MainActor () -> Date = Date.init,
    load: @escaping Load
  ) {
    self.baseURL = baseURL
    self.accessTokenProvider = accessTokenProvider
    self.now = now
    self.load = load
  }

  func fetchAvailability(
    context: String, candidates: [ChargingAvailabilitySelection]
  ) async throws -> ChargingAvailabilityBatch {
    try Task.checkCancellation()
    guard let baseURL, let accessTokenProvider,
      !context.isEmpty, context.utf8.count <= 1_024,
      (1...50).contains(candidates.count), Set(candidates.map(\.id)).count == candidates.count,
      candidates.allSatisfy({
        (1...20).contains($0.operatorNames.count)
          && Set($0.operatorNames).count == $0.operatorNames.count
          && $0.operatorNames.allSatisfy { !$0.isEmpty && $0.unicodeScalars.count <= 200 }
          && $0.expectedChargingPoints > 0
      })
    else { throw ChargingAvailabilityError.unavailable }

    let body = AvailabilityRequestDTO(
      context: context,
      candidates: candidates.map {
        .init(id: $0.id.uuidString.lowercased(), operatorNames: $0.operatorNames)
      }
    )
    var request = URLRequest(url: baseURL.appending(path: "v1/charging-parks/availability"))
    request.httpMethod = "POST"
    request.timeoutInterval = ChargingAvailabilityBatch.requestTimeout
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(Self.reviewHeader(for: baseURL), forHTTPHeaderField: "X-NextStop-Availability-Review")
    request.httpBody = try JSONEncoder().encode(body)

    for attempt in 0...1 {
      let token = try await accessTokenProvider.accessToken(forceRefresh: attempt == 1)
      try Task.checkCancellation()
      guard let validatedToken = HTTPCandidateSearchService.validatedAccessToken(token) else {
        throw ChargingAvailabilityError.unavailable
      }
      request.setValue("Bearer \(validatedToken)", forHTTPHeaderField: "Authorization")
      let (data, response) = try await load(request)
      try Task.checkCancellation()
      guard let response = response as? HTTPURLResponse, data.count <= 256 * 1_024 else {
        throw ChargingAvailabilityError.invalidResponse
      }
      if response.statusCode == 401, attempt == 0 { continue }
      if response.statusCode == 409 { throw ChargingAvailabilityError.contextUnavailable }
      if response.statusCode == 408 || response.statusCode == 429 || (500...599).contains(response.statusCode) {
        guard let delay = response.retryDelay(at: now(), minimum: 0,
          maximum: ChargingAvailabilityBatch.maximumContextLifetime)
        else { throw ChargingAvailabilityError.unavailable }
        throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: delay)
      }
      guard response.statusCode == 200 else { throw ChargingAvailabilityError.unavailable }
      do {
        return try JSONDecoder().decode(AvailabilityResponseDTO.self, from: data)
          .validated(context: context, selections: candidates)
      } catch {
        throw ChargingAvailabilityError.invalidResponse
      }
    }
    throw ChargingAvailabilityError.unavailable
  }
}

private struct AvailabilityRequestDTO: Encodable {
  let context: String
  let candidates: [Candidate]
  struct Candidate: Encodable {
    let id: String
    let operatorNames: [String]
  }
}

private struct AvailabilityResponseDTO: Decodable {
  let context: String
  let generatedAt: String
  let expiresAt: String
  let refreshPending: Bool
  let retryAfterSeconds: Double?
  let candidates: [Candidate]

  struct Candidate: Decodable {
    let id: UUID
    let operatorNames: [String]
    let availability: CandidateSearchResponseDTO.AvailabilityDTO
    let refresh: ChargingAvailabilityRefresh?
    let operators: [Operator]?

    private enum Keys: CodingKey { case id, operatorNames, availability, operators }

    init(from decoder: Decoder) throws {
      let fields = try decoder.container(keyedBy: Keys.self)
      id = try fields.decode(UUID.self, forKey: .id)
      operatorNames = try fields.decode([String].self, forKey: .operatorNames)
      availability = try fields.decode(CandidateSearchResponseDTO.AvailabilityDTO.self, forKey: .availability)
      // The aggregate has its own validation. An unusable extension can only lose
      // this optimization; a legacy client would read the breakdown separately.
      refresh = try? ChargingAvailabilityRefresh(from: decoder)
      operators = try? fields.decode([Operator].self, forKey: .operators)
    }
  }

  struct Operator: Decodable {
    let operatorName: String
    let availability: CandidateSearchResponseDTO.AvailabilityDTO
    let refresh: ChargingAvailabilityRefresh?

    private enum Keys: CodingKey { case operatorName, availability }

    init(from decoder: Decoder) throws {
      let fields = try decoder.container(keyedBy: Keys.self)
      operatorName = try fields.decode(String.self, forKey: .operatorName)
      availability = try fields.decode(CandidateSearchResponseDTO.AvailabilityDTO.self, forKey: .availability)
      refresh = try? ChargingAvailabilityRefresh(from: decoder)
    }
  }

  func validated(
    context expectedContext: String, selections: [ChargingAvailabilitySelection]
  ) throws -> ChargingAvailabilityBatch {
    guard context == expectedContext,
      let generated = Self.date(generatedAt), let expires = Self.date(expiresAt),
      expires > generated,
      retryAfterSeconds.map({ $0.isFinite && (0...60).contains($0) }) ?? true,
      candidates.count == selections.count,
      Set(candidates.map(\.id)) == Set(selections.map(\.id)),
      Set(candidates.map(\.id)).count == candidates.count
    else { throw ChargingAvailabilityError.invalidResponse }
    let expected = Dictionary(uniqueKeysWithValues: selections.map { ($0.id, $0) })
    var values: [UUID: ParkAvailability] = [:]
    var refreshes: [UUID: ChargingAvailabilityRefresh] = [:]
    var operators: [UUID: [String: OperatorAvailabilityReading]] = [:]
    var singleOperatorSources: [UUID: [URL]] = [:]
    var singleVerifiedTotals: [UUID: Int] = [:]
    for candidate in candidates {
      guard let selection = expected[candidate.id],
        candidate.operatorNames.count == selection.operatorNames.count,
        Set(candidate.operatorNames) == Set(selection.operatorNames)
      else { throw ChargingAvailabilityError.invalidResponse }
      let aggregate = try validatedValue(candidate.availability, generated: generated, expires: expires)
      values[candidate.id] = aggregate
      refreshes[candidate.id] = candidate.refresh
      if selection.operatorNames.count == 1 {
        let verified = candidate.availability.verifiedTotal
        guard aggregate.totalCount == (verified ?? selection.expectedChargingPoints) else {
          throw ChargingAvailabilityError.invalidResponse
        }
        singleVerifiedTotals[candidate.id] = verified
        let sources = candidate.availability.sources
        if !sources.isEmpty, verified != nil || aggregate.unknownCount < aggregate.totalCount {
          singleOperatorSources[candidate.id] = sources
        }
      } else {
        guard candidate.availability.verifiedTotal == nil else {
          throw ChargingAvailabilityError.invalidResponse
        }
        if let rows = candidate.operators {
          operators[candidate.id] = try? validatedOperators(
            rows, selection: selection, aggregate: aggregate, generated: generated, expires: expires)
        }
        // An aggregate alone can never override an operator's registered capacity.
        guard aggregate.totalCount == selection.expectedChargingPoints
          || operators[candidate.id]?.values.contains(where: { $0.verifiedTotal != nil }) == true
        else { throw ChargingAvailabilityError.invalidResponse }
      }
    }
    return ChargingAvailabilityBatch(
      generatedAt: generated, contextExpiresAt: expires,
      refreshPending: refreshPending, retryAfterSeconds: retryAfterSeconds, candidates: values,
      candidateRefresh: refreshes, operators: operators, singleOperatorSources: singleOperatorSources,
      singleVerifiedTotals: singleVerifiedTotals
    )
  }

  private func validatedOperators(
    _ rows: [Operator], selection: ChargingAvailabilitySelection, aggregate: ParkAvailability,
    generated: Date, expires: Date
  ) throws -> [String: OperatorAvailabilityReading] {
    guard rows.count == selection.operatorNames.count,
      Set(rows.map(\.operatorName)) == Set(selection.operatorNames)
    else { throw ChargingAvailabilityError.invalidResponse }
    var free = aggregate.knownAvailableCount
    var unavailable = aggregate.knownUnavailableCount
    var unknown = aggregate.unknownCount
    var result: [String: OperatorAvailabilityReading] = [:]
    for row in rows {
      let value = try validatedValue(row.availability, generated: generated, expires: expires)
      guard value.knownAvailableCount <= free, value.knownUnavailableCount <= unavailable,
        value.unknownCount <= unknown
      else { throw ChargingAvailabilityError.invalidResponse }
      free -= value.knownAvailableCount
      unavailable -= value.knownUnavailableCount
      unknown -= value.unknownCount
      result[row.operatorName] = OperatorAvailabilityReading(
        value: value, refresh: row.refresh,
        researchURLs: value.unknownCount < value.totalCount || row.availability.verifiedTotal != nil
          ? row.availability.sources : [],
        verifiedTotal: row.availability.verifiedTotal)
    }
    guard free == 0, unavailable == 0, unknown == 0 else {
      throw ChargingAvailabilityError.invalidResponse
    }
    return result
  }

  private func validatedValue(
    _ availability: CandidateSearchResponseDTO.AvailabilityDTO, generated: Date, expires: Date
  ) throws -> ParkAvailability {
      if let verified = availability.verifiedTotal {
        guard (0...256).contains(verified), verified == availability.total,
          availability.unknown == 0, !availability.sources.isEmpty
        else { throw ChargingAvailabilityError.invalidResponse }
      }
      guard availability.total >= 0, availability.complete == (availability.unknown == 0) else {
        throw ChargingAvailabilityError.invalidResponse
      }
      guard availability.knownAvailable >= 0, availability.knownUnavailable >= 0,
        availability.unknown >= 0,
        availability.knownAvailable <= availability.total,
        availability.knownUnavailable <= availability.total - availability.knownAvailable,
        availability.unknown == availability.total - availability.knownAvailable
          - availability.knownUnavailable
      else { throw ChargingAvailabilityError.invalidResponse }
      let observedAt = availability.observedAt.flatMap(Self.date)
      let validUntil = availability.validUntil.flatMap(Self.date)
      let staleReportAt = availability.staleReportAt.flatMap(Self.date)
      guard availability.observedAt == nil || observedAt != nil,
        availability.staleReportAt == nil || (staleReportAt != nil && observedAt != nil),
        staleReportAt.map({ $0 <= generated }) ?? true,
        observedAt.map({ $0 <= generated }) ?? true,
        availability.validUntil == nil || validUntil != nil,
        validUntil.map({ generated < $0 && $0 <= expires }) ?? true,
        availability.unknown == availability.total
          || observedAt.map({
            validUntil != nil || generated.timeIntervalSince($0) <= ParkAvailability.maximumLiveAge
          }) == true
      else { throw ChargingAvailabilityError.invalidResponse }
      return try ParkAvailability(
        knownAvailableCount: availability.knownAvailable,
        knownUnavailableCount: availability.knownUnavailable,
        unknownCount: availability.unknown, totalCount: availability.total,
        lastLiveObservationAt: observedAt, validUntil: validUntil, staleReportAt: staleReportAt,
        voltage800: availability.voltage800?.counts
      )
  }

  private static func date(_ value: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
  }
}

extension ChargingAvailabilityRefresh: Decodable {
  private enum Keys: CodingKey { case refreshPending, retryAfterSeconds }

  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: Keys.self)
    let pending = try fields.decode(Bool.self, forKey: .refreshPending)
    let delay = try fields.decodeIfPresent(Int.self, forKey: .retryAfterSeconds)
    guard delay.map({ pending && (1...60).contains($0) }) ?? true else {
      throw ChargingAvailabilityError.invalidResponse
    }
    self.init(pending: pending, retryAfterSeconds: delay.map(TimeInterval.init))
  }
}
