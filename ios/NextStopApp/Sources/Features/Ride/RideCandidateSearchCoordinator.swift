import Foundation
import NextStopCore

enum RideCandidateSearchError: Error, Equatable {
  case authenticationUnavailable
  case candidateDataPreparing
  case candidateServiceUnavailable
  case candidateSnapshotExpired
  case candidateResponseInvalid
  case drivingDistancesUnavailable
  case foodSearchUnavailable
  case applePlacesUnavailable
}

struct RideCandidateSearchOutcome: Equatable, Sendable {
  let results: [RouteSearchResult]
  let coverage: CandidateSearchCoverage
  let attributions: [DataAttribution]
  let availabilityContext: String?
  let initialAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading]
  let liveCheckTimedOut: Bool
  let availabilityRetryAt: Date?

  init(
    results: [RouteSearchResult],
    coverage: CandidateSearchCoverage,
    attributions: [DataAttribution] = [],
    availabilityContext: String? = nil,
    initialAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:],
    liveCheckTimedOut: Bool = false,
    availabilityRetryAt: Date? = nil
  ) {
    self.results = results
    self.coverage = coverage
    self.attributions = attributions
    self.availabilityContext = availabilityContext
    self.initialAvailability = initialAvailability
    self.liveCheckTimedOut = liveCheckTimedOut
    self.availabilityRetryAt = availabilityRetryAt
  }
}

enum CandidateEnrichmentError: Error, Equatable {
  case drivingRouteUnavailable
}

@MainActor
protocol CandidateEnriching: AnyObject, Sendable {
  func enrich(
    candidate: BackendCandidate,
    origin: Coordinate,
    criteria: RideCriteria
  ) async throws -> EnrichedChargingParkCandidate
}

@MainActor
protocol RideCandidateSearching: AnyObject {
  func search(preparedRide: PreparedRideSearch) async throws -> RideCandidateSearchOutcome
}

@MainActor
protocol ChargingResultChecking: AnyObject {
  func beginSearch()
  func confirmedOperatorNames(in result: RouteSearchResult) async throws -> Set<String>
}

@MainActor
final class RideCandidateSearchCoordinator: RideCandidateSearching {
  private let pageSearcher: any CandidatePageSearching
  private let enricher: any CandidateEnriching
  private let resultChecker: any ChargingResultChecking
  private let policy: ChargingParkSearchPolicy
  private let enrichmentBatchSize: Int
  private let availabilityFetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: @MainActor (TimeInterval) async throws -> Void

  init(
    pageSearcher: any CandidatePageSearching,
    enricher: any CandidateEnriching,
    resultChecker: any ChargingResultChecking,
    policy: ChargingParkSearchPolicy = ChargingParkSearchPolicy(),
    enrichmentBatchSize: Int = 4,
    availabilityFetcher: (any ChargingAvailabilityFetching)? = nil,
    now: @escaping @MainActor () -> Date = Date.init,
    sleep: @escaping @MainActor (TimeInterval) async throws -> Void = {
      try await Task.sleep(for: .seconds($0))
    }
  ) {
    precondition((1...4).contains(enrichmentBatchSize))
    self.pageSearcher = pageSearcher
    self.enricher = enricher
    self.resultChecker = resultChecker
    self.policy = policy
    self.enrichmentBatchSize = enrichmentBatchSize
    self.availabilityFetcher = availabilityFetcher
    self.now = now
    self.sleep = sleep
  }

  func search(preparedRide: PreparedRideSearch) async throws -> RideCandidateSearchOutcome {
    resultChecker.beginSearch()
    let budget = SearchAvailabilityBudget(now: now)
    return try await DirectionsRequestGate.withSearchRecovery {
      do {
        return try await searchOnce(preparedRide: preparedRide, budget: budget)
      } catch RideCandidateSearchError.candidateSnapshotExpired {
        try Task.checkCancellation()
        return try await searchOnce(preparedRide: preparedRide, budget: budget)
      }
    }
  }

  private func searchOnce(
    preparedRide: PreparedRideSearch, budget: SearchAvailabilityBudget
  ) async throws -> RideCandidateSearchOutcome {
    var request = preparedRide.request
    var enrichedCandidates: [EnrichedChargingParkCandidate] = []
    var routingFailureLowerBounds: [Meters] = []
    var seenPageIdentities = Set<String>()
    var previousPageLastLowerBound: Meters?
    var searchCoverage: CandidateSearchCoverage?
    var searchAttributions: [DataAttribution]?
    var availabilityContext: String?
    var receivedFirstPage = false
    var checkedOperators: [RouteSearchResult: Set<String>] = [:]
    let live = SearchAvailabilityLookup(fetcher: availabilityFetcher, now: now, sleep: sleep, budget: budget)

    while true {
      let page: CandidateSearchPage
      do {
        page = try await pageSearcher.search(request: request)
      } catch is CancellationError {
        throw CancellationError()
      } catch CandidateSearchServiceError.dataPreparing {
        throw RideCandidateSearchError.candidateDataPreparing
      } catch CandidateSearchServiceError.foodDataPreparing {
        throw RideCandidateSearchError.foodSearchUnavailable
      } catch CandidateSearchServiceError.snapshotExpired {
        throw RideCandidateSearchError.candidateSnapshotExpired
      } catch CandidateSearchServiceError.authenticationUnavailable,
        CandidateSearchServiceError.invalidConfiguration
      {
        throw RideCandidateSearchError.authenticationUnavailable
      } catch CandidateSearchServiceError.invalidResponse {
        throw RideCandidateSearchError.candidateResponseInvalid
      } catch {
        throw RideCandidateSearchError.candidateServiceUnavailable
      }
      if let expectedSnapshot = request.snapshotToken,
        page.snapshotToken != expectedSnapshot
      {
        throw RideCandidateSearchError.candidateResponseInvalid
      }
      if receivedFirstPage {
        guard availabilityContext == page.availabilityContext else {
          throw RideCandidateSearchError.candidateResponseInvalid
        }
      } else {
        availabilityContext = page.availabilityContext
        receivedFirstPage = true
      }
      if let searchCoverage {
        guard searchCoverage == page.coverage else {
          throw RideCandidateSearchError.candidateResponseInvalid
        }
      } else {
        searchCoverage = page.coverage
      }
      if let searchAttributions {
        guard searchAttributions == page.attributions else {
          throw RideCandidateSearchError.candidateResponseInvalid
        }
      } else {
        searchAttributions = page.attributions
      }
      if page.candidates.isEmpty, page.nextCursor != nil {
        throw RideCandidateSearchError.candidateResponseInvalid
      }
      if let priorLowerBound = previousPageLastLowerBound,
        let firstLowerBound = page.candidates.first?.straightLineLowerBound,
        firstLowerBound < priorLowerBound
      {
        throw RideCandidateSearchError.candidateResponseInvalid
      }
      previousPageLastLowerBound =
        page.candidates.last?.straightLineLowerBound ?? previousPageLastLowerBound
      let upperDistance = request.criteria.distanceRange.range.upperBound
      let candidatesToEnrich = page.candidates.filter {
        $0.straightLineLowerBound <= upperDistance
      }
      for offset in stride(from: 0, to: candidatesToEnrich.count, by: enrichmentBatchSize) {
        let end = min(offset + enrichmentBatchSize, candidatesToEnrich.count)
        let batch = Array(candidatesToEnrich[offset..<end])
        let outcome = try await enrichBatch(
          batch,
          origin: preparedRide.origin,
          criteria: request.criteria
        )
        enrichedCandidates.append(contentsOf: outcome.candidates)
        routingFailureLowerBounds.append(contentsOf: outcome.routingFailureLowerBounds)

        guard end < page.candidates.count else {
          continue
        }
        let nextLowerBound = page.candidates[end].straightLineLowerBound
        // Restaurant evidence is only complete after scanning its entire range.
        guard request.criteria.foodChain == nil || nextLowerBound > upperDistance else {
          continue
        }
        let batchResults = try await checkedResults(
          from: enrichedCandidates,
          criteria: request.criteria,
          checkedOperators: &checkedOperators,
          live: live, context: availabilityContext, nextLowerBound: nextLowerBound
        )
        if nextLowerBound > upperDistance
          || safeToStop(
            results: batchResults,
            nextLowerBound: nextLowerBound,
            criteria: request.criteria
          )
        {
          return try self.outcome(
            results: batchResults,
            routingFailureLowerBounds: routingFailureLowerBounds,
            coverage: searchCoverage,
            attributions: searchAttributions,
            availabilityContext: availabilityContext,
            live: live,
            criteria: request.criteria
          )
        }
      }

      let reachedEnd =
        page.nextCursor == nil
        || page.candidates.last.map { $0.straightLineLowerBound > upperDistance } == true
      let selectedResults =
        request.criteria.foodChain != nil && !reachedEnd
        ? []
        : try await checkedResults(
          from: enrichedCandidates,
          criteria: request.criteria,
          checkedOperators: &checkedOperators,
          live: live, context: availabilityContext,
          nextLowerBound: reachedEnd ? nil : page.candidates.last?.straightLineLowerBound
        )
      guard let nextCursor = page.nextCursor else {
        return try outcome(
          results: selectedResults,
          routingFailureLowerBounds: routingFailureLowerBounds,
          coverage: searchCoverage,
          attributions: searchAttributions,
          availabilityContext: availabilityContext,
          live: live,
          criteria: request.criteria
        )
      }
      if let lastLowerBound = page.candidates.last?.straightLineLowerBound {
        if lastLowerBound > upperDistance {
          return try outcome(
            results: selectedResults,
            routingFailureLowerBounds: routingFailureLowerBounds,
            coverage: searchCoverage,
            attributions: searchAttributions,
            availabilityContext: availabilityContext,
            live: live,
            criteria: request.criteria
          )
        }
        if safeToStop(
          results: selectedResults,
          nextLowerBound: lastLowerBound,
          criteria: request.criteria
        ) {
          return try outcome(
            results: selectedResults,
            routingFailureLowerBounds: routingFailureLowerBounds,
            coverage: searchCoverage,
            attributions: searchAttributions,
            availabilityContext: availabilityContext,
            live: live,
            criteria: request.criteria
          )
        }
      }

      let pageIdentity = "\(page.snapshotToken)\u{0}\(nextCursor)"
      guard seenPageIdentities.insert(pageIdentity).inserted else {
        throw RideCandidateSearchError.candidateResponseInvalid
      }
      request = RouteSearchRequest(
        requestID: request.requestID,
        route: request.route,
        criteria: request.criteria,
        snapshotToken: page.snapshotToken,
        cursor: nextCursor
      )
    }
  }

  private func safeToStop(
    results: [RouteSearchResult],
    nextLowerBound: Meters,
    criteria: RideCriteria
  ) -> Bool {
    guard criteria.foodChain == nil else {
      return false
    }
    return results.count == SearchConfiguration.maximumResultCount
      && results.last.map {
        nextLowerBound > $0.candidate.actualDrivingDistance
      } == true
  }

  private func checkedResults(
    from candidates: [EnrichedChargingParkCandidate],
    criteria: RideCriteria,
    checkedOperators: inout [RouteSearchResult: Set<String>],
    live: SearchAvailabilityLookup,
    context: String?,
    nextLowerBound: Meters?
  ) async throws -> [RouteSearchResult] {
    let ranked = policy.rankedResults(from: candidates, criteria: criteria)
    if let minimum = criteria.minimumAvailableChargingPoints {
      // Another park can take long enough for an earlier acceptance or rejection
      // to expire. Reuse the route and place checks and reread just those counts.
      var results: [RouteSearchResult]
      repeat {
        try Task.checkCancellation()
        results = try await checkedAvailableResults(
          ranked, criteria: criteria, minimum: minimum.rawValue,
          checkedOperators: &checkedOperators, live: live, context: context,
          nextLowerBound: nextLowerBound)
      } while try live.discardExpiredReadings()
      return results
    }
    var accepted: [RouteSearchResult] = []
    for result in ranked {
      try Task.checkCancellation()
      if accepted.count == SearchConfiguration.maximumResultCount, let fifth = accepted.last,
        result.candidate.actualDrivingDistance > fifth.candidate.actualDrivingDistance
      {
        break
      }
      let names = try await confirmedOperators(in: result, cache: &checkedOperators)
      if let checked = policy.restrictToOperators(result, operatorNames: names, criteria: criteria)
      {
        accepted.append(checked)
        accepted.sort(by: ChargingParkSearchPolicy.precedes)
        accepted = Array(accepted.prefix(SearchConfiguration.maximumResultCount))
      }
    }
    return accepted
  }

  private func confirmedOperators(
    in result: RouteSearchResult,
    cache: inout [RouteSearchResult: Set<String>]
  ) async throws -> Set<String> {
    if let names = cache[result] { return names }
    do {
      let names = try await resultChecker.confirmedOperatorNames(in: result)
      try Task.checkCancellation()
      cache[result] = names
      return names
    } catch is CancellationError { throw CancellationError() } catch {
      throw RideCandidateSearchError.applePlacesUnavailable
    }
  }

  /// Apple confirmation uses the complete restaurant group. Its rank comes from the nearest
  /// individual park that survives. Farther members need live reads only for winning groups.
  private func checkedAvailableResults(
    _ groups: [RouteSearchResult], criteria: RideCriteria,
    minimum: Int, checkedOperators: inout [RouteSearchResult: Set<String>],
    live: SearchAvailabilityLookup, context: String?, nextLowerBound: Meters?
  ) async throws -> [RouteSearchResult] {
    let members = groups.enumerated().flatMap { index, group in
      group.candidates.compactMap {
        candidate -> (group: Int, park: EnrichedChargingParkCandidate)? in
        if let nextLowerBound, candidate.actualDrivingDistance > nextLowerBound { return nil }
        return (index, candidate)
      }
    }.sorted { lhs, rhs in
      if lhs.park.actualDrivingDistance == rhs.park.actualDrivingDistance {
        return lhs.park.id.uuidString < rhs.park.id.uuidString
      }
      return lhs.park.actualDrivingDistance < rhs.park.actualDrivingDistance
    }
    var winners: Set<Int> = []
    var index = 0
    while index < members.count, winners.count < SearchConfiguration.maximumResultCount {
      var pending: [(group: Int, unit: RouteSearchResult)] = []
      while index < members.count,
        pending.count < SearchConfiguration.maximumResultCount - winners.count
      {
        try Task.checkCancellation()
        let member = members[index]
        index += 1
        guard !winners.contains(member.group) else { continue }
        let group = groups[member.group]
        let names = try await confirmedOperators(in: group, cache: &checkedOperators)
        if let unit = policy.restrictToOperators(
          group, operatorNames: names, criteria: criteria,
          availability: [:], candidateIDs: [member.park.id])
        {
          pending.append((member.group, unit))
        }
      }
      if let context {
        try await live.resolve(
          ChargingAvailabilitySelection.from(pending.map(\.unit)), context: context,
          minimum: minimum)
      }
      for member in pending {
        if policy.restrictToOperators(
          member.unit, operatorNames: member.unit.eligibleOperatorNames ?? [],
          criteria: criteria,
          availability: context == nil ? nil : live.availability(for: member.unit), now: now())
          != nil
        {
          winners.insert(member.group)
        }
      }
    }
    let confirmedGroups = winners.sorted().compactMap { index in
      policy.restrictToOperators(
        groups[index], operatorNames: checkedOperators[groups[index]] ?? [],
        criteria: criteria, availability: [:])
    }
    if let context {
      try await live.resolve(
        ChargingAvailabilitySelection.from(confirmedGroups), context: context, minimum: minimum)
    }
    return confirmedGroups.compactMap { group in
      policy.restrictToOperators(
        group, operatorNames: group.eligibleOperatorNames ?? [], criteria: criteria,
        availability: context == nil ? nil : live.availability(for: group), now: now())
    }.sorted(by: ChargingParkSearchPolicy.precedes)
  }

  private func outcome(
    results: [RouteSearchResult],
    routingFailureLowerBounds: [Meters],
    coverage: CandidateSearchCoverage?,
    attributions: [DataAttribution]?,
    availabilityContext: String?,
    live: SearchAvailabilityLookup,
    criteria: RideCriteria
  ) throws -> RideCandidateSearchOutcome {
    guard let coverage, let attributions else {
      throw RideCandidateSearchError.candidateResponseInvalid
    }
    let selections = Set(ChargingAvailabilitySelection.from(results))
    return RideCandidateSearchOutcome(
      results: try validatedResults(
        results,
        routingFailureLowerBounds: routingFailureLowerBounds,
        criteria: criteria
      ),
      coverage: coverage,
      attributions: attributions,
      availabilityContext: availabilityContext,
      initialAvailability: live.readings.filter { selections.contains($0.key) },
      liveCheckTimedOut: live.timedOut,
      availabilityRetryAt: live.endpointRetryAt
    )
  }

  private func validatedResults(
    _ results: [RouteSearchResult],
    routingFailureLowerBounds: [Meters],
    criteria: RideCriteria
  ) throws -> [RouteSearchResult] {
    guard !routingFailureLowerBounds.isEmpty else {
      return results
    }
    guard criteria.foodChain == nil else {
      throw RideCandidateSearchError.drivingDistancesUnavailable
    }
    if results.count == SearchConfiguration.maximumResultCount,
      let fifthDistance = results.last?.candidate.actualDrivingDistance,
      routingFailureLowerBounds.allSatisfy({ $0 > fifthDistance })
    {
      return results
    }
    throw RideCandidateSearchError.drivingDistancesUnavailable
  }

  private func enrichBatch(
    _ candidates: [BackendCandidate],
    origin: Coordinate,
    criteria: RideCriteria
  ) async throws -> EnrichmentBatchOutcome {
    precondition(candidates.count <= 4)
    switch candidates.count {
    case 0:
      return EnrichmentBatchOutcome(candidates: [], routingFailureLowerBounds: [])
    case 1:
      return makeBatchOutcome([
        try await enrichOne(candidates[0], origin: origin, criteria: criteria)
      ])
    case 2:
      async let first = enrichOne(candidates[0], origin: origin, criteria: criteria)
      async let second = enrichOne(candidates[1], origin: origin, criteria: criteria)
      let outcomes = try await (first, second)
      return makeBatchOutcome([outcomes.0, outcomes.1])
    case 3:
      async let first = enrichOne(candidates[0], origin: origin, criteria: criteria)
      async let second = enrichOne(candidates[1], origin: origin, criteria: criteria)
      async let third = enrichOne(candidates[2], origin: origin, criteria: criteria)
      let outcomes = try await (first, second, third)
      return makeBatchOutcome([outcomes.0, outcomes.1, outcomes.2])
    case 4:
      async let first = enrichOne(candidates[0], origin: origin, criteria: criteria)
      async let second = enrichOne(candidates[1], origin: origin, criteria: criteria)
      async let third = enrichOne(candidates[2], origin: origin, criteria: criteria)
      async let fourth = enrichOne(candidates[3], origin: origin, criteria: criteria)
      let outcomes = try await (first, second, third, fourth)
      return makeBatchOutcome([outcomes.0, outcomes.1, outcomes.2, outcomes.3])
    default:
      preconditionFailure("Candidate enrichment batches are limited to four items")
    }
  }

  private func enrichOne(
    _ candidate: BackendCandidate,
    origin: Coordinate,
    criteria: RideCriteria
  ) async throws -> EnrichmentOutcome {
    do {
      return .candidate(
        try await enricher.enrich(
          candidate: candidate,
          origin: origin,
          criteria: criteria
        )
      )
    } catch is DirectionsThrottled {
      throw RideCandidateSearchError.drivingDistancesUnavailable
    } catch CandidateEnrichmentError.drivingRouteUnavailable {
      return .routingFailure(candidate.straightLineLowerBound)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      return .routingFailure(candidate.straightLineLowerBound)
    }
  }

  private func makeBatchOutcome(
    _ outcomes: [EnrichmentOutcome]
  ) -> EnrichmentBatchOutcome {
    var candidates: [EnrichedChargingParkCandidate] = []
    var routingFailureLowerBounds: [Meters] = []
    for outcome in outcomes {
      switch outcome {
      case .candidate(let candidate):
        candidates.append(candidate)
      case .routingFailure(let lowerBound):
        routingFailureLowerBounds.append(lowerBound)
      }
    }
    return EnrichmentBatchOutcome(
      candidates: candidates,
      routingFailureLowerBounds: routingFailureLowerBounds
    )
  }
}

private enum EnrichmentOutcome: Sendable {
  case candidate(EnrichedChargingParkCandidate)
  case routingFailure(Meters)
}

private struct EnrichmentBatchOutcome: Sendable {
  let candidates: [EnrichedChargingParkCandidate]
  let routingFailureLowerBounds: [Meters]
}

/// The exact set of confirmed operators is part of the cache key. The display can reuse
/// a filter read only while both the signed context and the observation are current.
struct RideAvailabilityReading: Equatable, Sendable {
  let value: ParkAvailability
  let expiresAt: Date
  let refreshAfter: Date
  let refreshPending: Bool
}

/// Debit only live I/O and waits, across all pages, replacements and a possible
/// snapshot restart. MapKit routing and place confirmation use their own limits.
@MainActor
private final class SearchAvailabilityBudget {
  enum Exhausted: Error { case timeout }
  private let now: @MainActor () -> Date
  private(set) var remaining: TimeInterval = 40

  init(now: @escaping @MainActor () -> Date) { self.now = now }

  func measure<T>(minimum: TimeInterval = 0, _ operation: @MainActor () async throws -> T)
    async throws -> T
  {
    try Task.checkCancellation()
    guard remaining > 0 else { throw Exhausted.timeout }
    let started = now()
    let clock = ContinuousClock.now
    defer {
      let duration = (ContinuousClock.now - clock).components
      let elapsed = Double(duration.seconds) + Double(duration.attoseconds) / 1e18
      remaining = max(0, remaining - max(minimum, elapsed, now().timeIntervalSince(started)))
    }
    return try await operation()
  }
}

@MainActor
private final class SearchAvailabilityLookup {
  // Keep the first reread responsive, then back off within the server's refresh interval.
  private static let pendingDelays: [TimeInterval] = [2, 4, 8, 15, 30]
  private let fetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: @MainActor (TimeInterval) async throws -> Void
  private var contextDeadline: Date?
  private lazy var pollTime = now()
  private var unavailable = false
  private let budget: SearchAvailabilityBudget
  private(set) var timedOut = false
  private(set) var endpointRetryAt: Date?
  private(set) var readings: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]

  init(
    fetcher: (any ChargingAvailabilityFetching)?, now: @escaping @MainActor () -> Date,
    sleep: @escaping @MainActor (TimeInterval) async throws -> Void,
    budget: SearchAvailabilityBudget
  ) {
    self.fetcher = fetcher
    self.now = now
    self.sleep = sleep
    self.budget = budget
  }

  func availability(for result: RouteSearchResult) -> [UUID: ParkAvailability] {
    var values: [UUID: ParkAvailability] = [:]
    for selection in ChargingAvailabilitySelection.from([result]) {
      if let reading = readings[selection], reading.expiresAt > now() {
        values[selection.id] = reading.value
      }
    }
    return values
  }

  func resolve(_ selections: [ChargingAvailabilitySelection], context: String, minimum: Int)
    async throws
  {
    guard let fetcher, !unavailable, !timedOut else { return }
    let missing = selections.filter { readings[$0] == nil }
    for offset in stride(from: 0, to: missing.count, by: 50) {
      let batch = Array(missing[offset..<min(offset + 50, missing.count)])
      do {
        try await resolveBatch(batch, fetcher: fetcher, context: context, minimum: minimum)
      } catch is SearchAvailabilityBudget.Exhausted {
        try Task.checkCancellation()
        // Keep all confirmed counts. Only the unresolved remainder qualifies
        // as unknown, including for any replacement parks still outstanding.
        timedOut = true
        return
      } catch ChargingAvailabilityError.contextUnavailable {
        throw RideCandidateSearchError.candidateSnapshotExpired
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        try Task.checkCancellation()
        // A failed reread cannot turn an outstanding decision into a qualifying park.
        if batch.contains(where: { readings[$0]?.refreshPending == true }) {
          throw RideCandidateSearchError.candidateServiceUnavailable
        }
        // Without any pending decision, an unavailable source still contributes unknowns.
        unavailable = true
        return
      }
    }
  }

  func discardExpiredReadings() throws -> Bool {
    let current = now()
    if let contextDeadline, current >= contextDeadline {
      throw RideCandidateSearchError.candidateSnapshotExpired
    }
    let previousCount = readings.count
    readings = readings.filter { _, reading in
      reading.value.unknownCount == reading.value.totalCount || reading.expiresAt > current
    }
    return readings.count != previousCount
  }

  private func resolveBatch(
    _ selections: [ChargingAvailabilitySelection], fetcher: any ChargingAvailabilityFetching,
    context: String, minimum: Int
  ) async throws {
    var pending = selections
    var pass = 0
    var deadline = contextDeadline
      ?? now().addingTimeInterval(ChargingAvailabilityBatch.maximumContextLifetime)
    while !pending.isEmpty {
      var undecided = Set<ChargingAvailabilitySelection>()
      var serverDelay: TimeInterval = 0
      // Keep the first reread batched. Only split sites still waiting after that.
      let batches = ChargingAvailabilitySelection.retryBatches(pending, pass: pass < 2 ? 0 : pass)
      for batch in batches {
        let response = try await read(
          fetcher, context: context, batch: batch, deadline: deadline, retrying: pass > 0)
        deadline = min(deadline, response.contextExpiresAt)
        contextDeadline = deadline
        guard pollTime < deadline else { throw ChargingAvailabilityError.contextUnavailable }
        let remaining = try record(response, for: batch, minimum: minimum)
        if !remaining.isEmpty {
          undecided.formUnion(remaining)
          serverDelay = max(serverDelay, response.retryAfterSeconds ?? 0)
        }
      }
      pending = pending.filter(undecided.contains)
      guard !pending.isEmpty else { return }
      // Make room for one final read, without ever shortening Retry-After.
      let backoff = Self.pendingDelays[min(pass, Self.pendingDelays.count - 1)]
      let delay = max(serverDelay, min(backoff, max(2, budget.remaining - 3)))
      try await wait(delay)
      pass += 1
    }
  }

  private func read(
    _ fetcher: any ChargingAvailabilityFetching, context: String,
    batch: [ChargingAvailabilitySelection], deadline: Date, retrying: Bool
  ) async throws -> ChargingAvailabilityBatch {
    var failures = 0
    while true {
      try Task.checkCancellation()
      pollTime = max(now(), pollTime)
      guard pollTime < deadline else { throw ChargingAvailabilityError.contextUnavailable }
      do {
        let response = try await budget.measure {
          try await fetch(fetcher, context: context, batch: batch, remaining: budget.remaining)
        }
        try Task.checkCancellation()
        guard budget.remaining > 0 else { throw SearchAvailabilityBudget.Exhausted.timeout }
        pollTime = max(now(), pollTime)
        endpointRetryAt = nil
        return response
      } catch {
        try Task.checkCancellation()
        guard budget.remaining > 0 else { throw SearchAvailabilityBudget.Exhausted.timeout }
        if case .temporarilyUnavailable(let retryAfter) = error as? ChargingAvailabilityError {
          // A 429/503 applies to the whole endpoint, including the operator
          // breakdown the list might otherwise request on first display.
          endpointRetryAt = now().addingTimeInterval(retryAfter)
        }
        let offline = (error as? URLError)?.code == .notConnectedToInternet
        guard let retryAfter = ChargingAvailabilityError.retryDelay(after: error),
          failures < (retrying ? 2 : 1), retrying || !offline
        else { throw error }
        let delay = max(ChargingAvailabilityError.backoff(afterFailures: failures), retryAfter)
        // Do not restart the whole search to bypass an endpoint's Retry-After.
        guard max(now(), pollTime).addingTimeInterval(delay) < deadline else { throw error }
        try await wait(delay)
        failures += 1
      }
    }
  }

  private func wait(_ delay: TimeInterval) async throws {
    let bounded = min(delay, budget.remaining)
    let nextRead = max(now(), pollTime).addingTimeInterval(bounded)
    try await budget.measure(minimum: bounded) { try await sleep(bounded) }
    try Task.checkCancellation()
    guard budget.remaining > 0 else { throw SearchAvailabilityBudget.Exhausted.timeout }
    pollTime = max(now(), nextRead)
  }

  private func record(
    _ response: ChargingAvailabilityBatch, for batch: [ChargingAvailabilitySelection], minimum: Int
  ) throws -> [ChargingAvailabilitySelection] {
    guard Set(response.candidates.keys) == Set(batch.map(\.id)),
      batch.allSatisfy({ response.candidates[$0.id]?.totalCount == $0.expectedChargingPoints })
    else { throw ChargingAvailabilityError.invalidResponse }
    var pending: [ChargingAvailabilitySelection] = []
    let refreshDelay = response.refreshPending ? max(1, response.retryAfterSeconds ?? 2) : 60
    let received = now()
    for selection in batch {
      guard var value = response.candidates[selection.id] else { continue }
      // An observation can expire in transit. Treat that point as unknown on
      // receipt instead of immediately requesting the same expired value again.
      if value.unknownCount < value.totalCount, !value.isCurrent(at: received) {
        value = try ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0,
          unknownCount: value.totalCount, totalCount: value.totalCount)
      }
      readings[selection] = RideAvailabilityReading(
        value: value,
        expiresAt: min(response.contextExpiresAt, value.effectiveExpiry ?? response.generatedAt),
        refreshAfter: min(
          response.contextExpiresAt, response.generatedAt.addingTimeInterval(refreshDelay)),
        refreshPending: response.refreshPending)
      // Pending applies to the whole batch. Wait only when unresolved EVSEs
      // could decide this park's minimum across its confirmed operators.
      if response.refreshPending, value.knownAvailableCount < minimum,
        value.knownAvailableCount + value.unknownCount >= minimum
      {
        pending.append(selection)
      }
    }
    return pending
  }

  /// Bound a stalled request independently of the wait for the provider's publication.
  private func fetch(
    _ fetcher: any ChargingAvailabilityFetching, context: String,
    batch: [ChargingAvailabilitySelection], remaining: TimeInterval
  ) async throws -> ChargingAvailabilityBatch {
    // Shared App Attest token acquisition can continue even after this caller cancels.
    let (responses, continuation) = AsyncThrowingStream<ChargingAvailabilityBatch, Error>
      .makeStream()
    let request = Task {
      do {
        let response = try await fetcher.fetchAvailability(context: context, candidates: batch)
        continuation.yield(response)
        continuation.finish()
      } catch {
        continuation.finish(throwing: error)
      }
    }
    let deadline = Task {
      try await Task.sleep(for: .seconds(min(remaining, ChargingAvailabilityBatch.requestTimeout)))
      if remaining <= ChargingAvailabilityBatch.requestTimeout {
        continuation.finish(throwing: SearchAvailabilityBudget.Exhausted.timeout)
        return
      }
      continuation.finish(throwing: URLError(.timedOut))
    }
    defer {
      request.cancel()
      deadline.cancel()
    }
    var iterator = responses.makeAsyncIterator()
    let response = try await iterator.next()
    try Task.checkCancellation()
    guard let response else { throw ChargingAvailabilityError.unavailable }
    return response
  }
}
