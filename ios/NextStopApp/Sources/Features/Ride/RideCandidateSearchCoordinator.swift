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

  init(
    results: [RouteSearchResult],
    coverage: CandidateSearchCoverage,
    attributions: [DataAttribution] = [],
    availabilityContext: String? = nil,
    initialAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
  ) {
    self.results = results
    self.coverage = coverage
    self.attributions = attributions
    self.availabilityContext = availabilityContext
    self.initialAvailability = initialAvailability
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
    return try await DirectionsRequestGate.withSearchRecovery {
      do {
        return try await searchOnce(preparedRide: preparedRide)
      } catch RideCandidateSearchError.candidateSnapshotExpired {
        try Task.checkCancellation()
        return try await searchOnce(preparedRide: preparedRide)
      }
    }
  }

  private func searchOnce(
    preparedRide: PreparedRideSearch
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
    let live = SearchAvailabilityLookup(fetcher: availabilityFetcher, now: now, sleep: sleep)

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
      return try await checkedAvailableResults(
        ranked, criteria: criteria, minimum: minimum.rawValue,
        checkedOperators: &checkedOperators, live: live, context: context,
        nextLowerBound: nextLowerBound)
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
      initialAvailability: live.readings.filter { selections.contains($0.key) }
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

@MainActor
private final class SearchAvailabilityLookup {
  private let fetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: @MainActor (TimeInterval) async throws -> Void
  private var attempted = Set<ChargingAvailabilitySelection>()
  private var retryWaitRemaining: TimeInterval = 4
  private var unavailable = false
  private(set) var readings: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]

  init(
    fetcher: (any ChargingAvailabilityFetching)?, now: @escaping @MainActor () -> Date,
    sleep: @escaping @MainActor (TimeInterval) async throws -> Void
  ) {
    self.fetcher = fetcher
    self.now = now
    self.sleep = sleep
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
    guard let fetcher, !unavailable else { return }
    let missing = selections.filter { attempted.insert($0).inserted }
    for offset in stride(from: 0, to: missing.count, by: 50) {
      var batch = Array(missing[offset..<min(offset + 50, missing.count)])
      do {
        for attempt in 0...1 {
          try Task.checkCancellation()
          let response = try await fetch(fetcher, context: context, batch: batch)
          try Task.checkCancellation()
          let received = now()
          guard response.contextExpiresAt > received,
            Set(response.candidates.keys) == Set(batch.map(\.id)),
            batch.allSatisfy({ response.candidates[$0.id]?.totalCount == $0.expectedChargingPoints }
            )
          else { throw ChargingAvailabilityError.invalidResponse }
          for selection in batch {
            guard let value = response.candidates[selection.id] else { continue }
            readings[selection] = RideAvailabilityReading(
              value: value,
              expiresAt: min(
                response.contextExpiresAt,
                value.effectiveExpiry ?? response.generatedAt),
              refreshAfter: min(
                response.contextExpiresAt,
                response.generatedAt.addingTimeInterval(
                  response.refreshPending ? max(1, response.retryAfterSeconds ?? 2) : 60)),
              refreshPending: response.refreshPending)
          }
          guard response.refreshPending, attempt == 0 else { break }
          batch = batch.filter { selection in
            guard let value = response.candidates[selection.id] else { return false }
            return value.knownAvailableCount < minimum
              && value.knownAvailableCount + value.unknownCount >= minimum
          }
          let delay = max(1, response.retryAfterSeconds ?? 2)
          guard !batch.isEmpty, delay <= retryWaitRemaining else { break }
          retryWaitRemaining -= delay
          try await sleep(delay)
        }
      } catch is CancellationError { throw CancellationError() } catch {
        try Task.checkCancellation()
        // Subsequent batches would hit the same failed service. Their status remains unknown.
        unavailable = true
        return
      }
    }
  }

  /// Limit the foreground wait even if authentication or the HTTP endpoint stalls.
  private func fetch(
    _ fetcher: any ChargingAvailabilityFetching, context: String,
    batch: [ChargingAvailabilitySelection]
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
      try await Task.sleep(for: .seconds(4))
      continuation.finish(throwing: ChargingAvailabilityError.unavailable)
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
