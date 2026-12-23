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
  let initialOperatorAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading]
  let liveCheckTimedOut: Bool
  let availabilityEvaluatedAt: Date

  init(
    results: [RouteSearchResult],
    coverage: CandidateSearchCoverage,
    attributions: [DataAttribution] = [],
    availabilityContext: String? = nil,
    initialAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:],
    initialOperatorAvailability: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:],
    liveCheckTimedOut: Bool = false,
    availabilityEvaluatedAt: Date = Date()
  ) {
    self.results = results
    self.coverage = coverage
    self.attributions = attributions
    self.availabilityContext = availabilityContext
    self.initialAvailability = initialAvailability
    self.initialOperatorAvailability = initialOperatorAvailability
    self.liveCheckTimedOut = liveCheckTimedOut
    self.availabilityEvaluatedAt = availabilityEvaluatedAt
  }

  func initialReading(for selection: ChargingAvailabilitySelection) -> RideAvailabilityReading? {
    initialOperatorAvailability[selection] ?? initialAvailability[selection]
  }
}

@MainActor
protocol CandidateEnriching: AnyObject, Sendable {
  func drivingRoute(
    for candidate: BackendCandidate, from origin: Coordinate, includeApproach: Bool
  ) async throws -> CandidateDrivingRoute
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
    // Both app surfaces use static inventory only. Also ignore a saved minimum when
    // the request came from an older draft instead of the current profile editor.
    if availabilityFetcher == nil, request.criteria.minimumAvailableChargingPoints != nil {
      request = RouteSearchRequest(
        requestID: request.requestID, route: request.route,
        criteria: request.criteria.staticSearchCriteria,
        snapshotToken: request.snapshotToken, cursor: request.cursor)
    }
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
      if availabilityFetcher != nil {
        if receivedFirstPage, availabilityContext != page.availabilityContext {
          throw RideCandidateSearchError.candidateResponseInvalid
        }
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
          request: request
        )
        enrichedCandidates.append(contentsOf: outcome.candidates)
        routingFailureLowerBounds.append(contentsOf: outcome.routingFailureLowerBounds)

        guard end < page.candidates.count else {
          continue
        }
        let nextLowerBound = page.candidates[end].straightLineLowerBound
        // A later page may contain a member of an earlier restaurant or operator group.
        guard !request.criteria.requiresCompleteGroups || nextLowerBound > upperDistance else {
          continue
        }
        let batchResults = try await checkedResults(
          from: enrichedCandidates,
          criteria: request.criteria,
          checkedOperators: &checkedOperators,
          live: live, context: availabilityContext,
          nextLowerBound: nextLowerBound > upperDistance ? nil : nextLowerBound
        )
        if nextLowerBound > upperDistance
          || safeToStop(
            results: batchResults,
            nextLowerBound: nextLowerBound,
            criteria: request.criteria
          )
        {
          return try await self.outcome(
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
        request.criteria.requiresCompleteGroups && !reachedEnd
        ? []
        : try await checkedResults(
          from: enrichedCandidates,
          criteria: request.criteria,
          checkedOperators: &checkedOperators,
          live: live, context: availabilityContext,
          nextLowerBound: reachedEnd ? nil : page.candidates.last?.straightLineLowerBound
        )
      guard let nextCursor = page.nextCursor else {
        return try await outcome(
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
          return try await outcome(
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
          return try await outcome(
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
    guard !criteria.requiresCompleteGroups else {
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
    let review = context != nil && availabilityFetcher != nil
    let ranked = policy.rankedResults(
      from: candidates, criteria: criteria, deferCountMinimum: review)
    if criteria.nearPreferredOperators {
      var results: [RouteSearchResult]
      repeat {
        results = try await checkedPreferredResults(
          ranked, criteria: criteria, checkedOperators: &checkedOperators,
          live: live, context: context)
        live.markEvaluationTime()
      } while try live.discardExpiredReadings()
      return results
    }
    if criteria.minimumAvailableChargingPoints != nil || review {
      // Another park can take long enough for an earlier acceptance or rejection
      // to expire. Reuse the route and place checks and reread just those counts.
      var results: [RouteSearchResult]
      repeat {
        try Task.checkCancellation()
        results = try await checkedAvailableResults(
          ranked, criteria: criteria, minimum: criteria.minimumAvailableChargingPoints?.rawValue,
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

  /// Confirm each original neighbourhood before using its operators. A failed anchor
  /// can move the closest member farther away, so keep the remaining groups ordered.
  private func checkedPreferredResults(
    _ ranked: [RouteSearchResult], criteria: RideCriteria,
    checkedOperators: inout [RouteSearchResult: Set<String>],
    live: SearchAvailabilityLookup, context: String?
  ) async throws -> [RouteSearchResult] {
    var pending = ranked[...]
    var confirmed = [RouteSearchResult]()
    var winners = [RouteSearchResult]()
    let review = context != nil && availabilityFetcher != nil
    while true {
      let slots = max(1, SearchConfiguration.maximumResultCount - winners.count)
      // A verified zero can remove the nearest member or split a neighbourhood.
      if winners.count == SearchConfiguration.maximumResultCount, let fifth = winners.last,
        ![pending.first, confirmed.first].compactMap({ $0 }).contains(where: {
          ChargingParkSearchPolicy.precedes($0, fifth)
        })
      { break }
      while let group = pending.first,
        confirmed.count < slots || ChargingParkSearchPolicy.precedes(group, confirmed[slots - 1])
      {
        try Task.checkCancellation()
        pending.removeFirst()
        let names = try await confirmedOperators(in: group, cache: &checkedOperators)
        let stops = policy.confirmedPreferredStops(
          in: group, operatorNames: names, criteria: criteria, deferCountMinimum: review)
        if let first = stops.first, first.candidates.count < group.candidates.count {
          // Splitting the original group changes the available Apple lookup evidence.
          // Recheck each smaller group before handoff. Its member count strictly decreases.
          pending = (pending + stops).sorted(by: ChargingParkSearchPolicy.precedes)[...]
          continue
        }
        confirmed += stops
        confirmed.sort(by: ChargingParkSearchPolicy.precedes)
      }
      guard !confirmed.isEmpty else { break }
      let batch = Array(confirmed.prefix(slots))
      confirmed.removeFirst(batch.count)
      if let context {
        // The threshold belongs to the whole stop. A single smaller park must
        // still finish polling and return its complete operator breakdown.
        try await live.resolve(
          batch, context: context, minimum: criteria.minimumAvailableChargingPoints == nil ? nil : 0)
      }
      let instant = now()
      for group in batch {
        let reviewed = live.reviewed(group, at: instant)
        let stops = policy.confirmedPreferredStops(
          in: reviewed, operatorNames: reviewed.eligibleOperatorNames ?? [], criteria: criteria)
        if let first = stops.first, first.candidates.count < group.candidates.count {
          pending = (pending + stops).sorted(by: ChargingParkSearchPolicy.precedes)[...]
          continue
        }
        for stop in stops where policy.meetsPreferredStopMinimum(
          stop, criteria: criteria,
          availability: context == nil ? nil : live.availability(for: stop, at: instant),
          now: instant)
        {
          winners.append(stop)
        }
      }
      winners.sort(by: ChargingParkSearchPolicy.precedes)
      winners = Array(winners.prefix(SearchConfiguration.maximumResultCount))
    }
    return winners
  }

  /// Apple confirmation uses the complete restaurant group. Its rank comes from the nearest
  /// individual park that survives. Farther members need live reads only for winning groups.
  private func checkedAvailableResults(
    _ groups: [RouteSearchResult], criteria: RideCriteria,
    minimum: Int?, checkedOperators: inout [RouteSearchResult: Set<String>],
    live: SearchAvailabilityLookup, context: String?, nextLowerBound: Meters?
  ) async throws -> [RouteSearchResult] {
    let review = context != nil && availabilityFetcher != nil
    let members = groups.enumerated().flatMap { index, group in
      group.candidates.compactMap {
        candidate -> (group: Int, park: EnrichedChargingParkCandidate)? in
        // A later park at the same distance can win the UUID tie-break.
        if let nextLowerBound, candidate.actualDrivingDistance >= nextLowerBound { return nil }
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
      let slots = SearchConfiguration.maximumResultCount - winners.count
      var pending: [(group: Int, unit: RouteSearchResult)] = []
      while index < members.count, pending.count < slots {
        try Task.checkCancellation()
        let member = members[index]
        index += 1
        guard !winners.contains(member.group) else { continue }
        let group = groups[member.group]
        let names = try await confirmedOperators(in: group, cache: &checkedOperators)
        if let unit = policy.restrictToOperators(
          group, operatorNames: names, criteria: criteria,
          availability: [:], candidateIDs: [member.park.id], deferCountMinimum: review)
        {
          pending.append((member.group, unit))
        }
      }
      if let context {
        // Enrichment batches and pages do not define live rounds. Wait until the
        // nearest remaining slots are settled, unless the search range is exhausted.
        if nextLowerBound != nil, pending.count < slots { break }
        try await live.resolve(pending.map(\.unit), context: context, minimum: minimum)
      }
      let checkedAt = now()
      for member in pending {
        if policy.restrictToOperators(
          live.reviewed(member.unit, at: checkedAt), operatorNames: member.unit.eligibleOperatorNames ?? [],
          criteria: criteria,
          availability: context == nil ? nil : live.availability(for: member.unit, at: checkedAt), now: checkedAt)
          != nil
        {
          winners.insert(member.group)
        }
      }
    }
    let confirmedGroups = winners.sorted().compactMap { index in
      policy.restrictToOperators(
        groups[index], operatorNames: checkedOperators[groups[index]] ?? [],
        criteria: criteria, availability: [:], deferCountMinimum: review)
    }
    if let context {
      try await live.resolve(confirmedGroups, context: context, minimum: minimum)
    }
    let evaluatedAt = live.markEvaluationTime()
    return confirmedGroups.compactMap { group in
      policy.restrictToOperators(
        live.reviewed(group, at: evaluatedAt),
        operatorNames: group.eligibleOperatorNames ?? [], criteria: criteria,
        availability: context == nil ? nil : live.availability(for: group, at: evaluatedAt), now: evaluatedAt)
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
  ) async throws -> RideCandidateSearchOutcome {
    guard let coverage, let attributions else {
      throw RideCandidateSearchError.candidateResponseInvalid
    }
    let results = try validatedResults(
      results, routingFailureLowerBounds: routingFailureLowerBounds, criteria: criteria)
    try Task.checkCancellation()
    guard availabilityFetcher != nil else {
      return RideCandidateSearchOutcome(
        results: results, coverage: coverage, attributions: attributions)
    }
    let selections = Set(ChargingAvailabilitySelection.from(results))
    return RideCandidateSearchOutcome(
      results: results,
      coverage: coverage,
      attributions: attributions,
      availabilityContext: availabilityContext,
      initialAvailability: live.readings.filter { selections.contains($0.key) },
      initialOperatorAvailability: live.operatorReadings(for: selections),
      liveCheckTimedOut: live.timedOut,
      availabilityEvaluatedAt: live.evaluatedAt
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
    guard !criteria.requiresCompleteGroups else {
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
    request: RouteSearchRequest
  ) async throws -> EnrichmentBatchOutcome {
    precondition(candidates.count <= 4)
    switch candidates.count {
    case 0:
      return EnrichmentBatchOutcome(candidates: [], routingFailureLowerBounds: [])
    case 1:
      return makeBatchOutcome([
        try await enrichOne(candidates[0], origin: origin, request: request)
      ])
    case 2:
      async let first = enrichOne(candidates[0], origin: origin, request: request)
      async let second = enrichOne(candidates[1], origin: origin, request: request)
      let outcomes = try await (first, second)
      return makeBatchOutcome([outcomes.0, outcomes.1])
    case 3:
      async let first = enrichOne(candidates[0], origin: origin, request: request)
      async let second = enrichOne(candidates[1], origin: origin, request: request)
      async let third = enrichOne(candidates[2], origin: origin, request: request)
      let outcomes = try await (first, second, third)
      return makeBatchOutcome([outcomes.0, outcomes.1, outcomes.2])
    case 4:
      async let first = enrichOne(candidates[0], origin: origin, request: request)
      async let second = enrichOne(candidates[1], origin: origin, request: request)
      async let third = enrichOne(candidates[2], origin: origin, request: request)
      async let fourth = enrichOne(candidates[3], origin: origin, request: request)
      let outcomes = try await (first, second, third, fourth)
      return makeBatchOutcome([outcomes.0, outcomes.1, outcomes.2, outcomes.3])
    default:
      preconditionFailure("Candidate enrichment batches are limited to four items")
    }
  }

  private func enrichOne(
    _ candidate: BackendCandidate,
    origin: Coordinate,
    request: RouteSearchRequest
  ) async throws -> EnrichmentOutcome {
    try Task.checkCancellation()
    let target = candidate.park.navigationCoordinate
    var food = request.criteria.foodChain == nil ? [] : candidate.foodPOIs
    var needsApproach = false
    // Paired service areas already have a direction and restaurant check on the server.
    if candidate.isMotorwayServiceArea, candidate.park.oppositeServiceAreaCoordinate == nil {
      switch MotorwayAccess.decision(for: target, along: request.route) {
      case .opposite: return .excluded
      case .uncertain: needsApproach = true
      case .eligible: break
      }
      if request.criteria.foodChain != nil {
        food.removeAll { MotorwayAccess.decision(for: $0.coordinate, along: request.route) == .opposite }
        guard !food.isEmpty else { return .excluded }
      }
    }
    do {
      let drivingRoute = try await enricher.drivingRoute(
        for: candidate, from: origin, includeApproach: needsApproach)
      try Task.checkCancellation()
      if needsApproach {
        guard let access = drivingRoute.approach,
          MotorwayAccess.confirmsApproach(to: target, along: request.route, via: access)
        else { return .excluded }
      }
      return .candidate(EnrichedChargingParkCandidate(
        park: candidate.park,
        distanceFromRoute: candidate.distanceFromRoute,
        actualDrivingDistance: drivingRoute.distance,
        foodPOIs: food
      ))
    } catch is DirectionsThrottled {
      throw RideCandidateSearchError.drivingDistancesUnavailable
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
      case .excluded: continue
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
  case excluded
  case candidate(EnrichedChargingParkCandidate)
  case routingFailure(Meters)
}

private struct EnrichmentBatchOutcome: Sendable {
  let candidates: [EnrichedChargingParkCandidate]
  let routingFailureLowerBounds: [Meters]
}

/// A selection covers an exact set of confirmed operators within one signed search.
struct RideAvailabilityReading: Equatable, Sendable {
  let value: ParkAvailability
  let expiresAt: Date
  let refreshPending: Bool
  var researchURLs: [URL] = []
  var verifiedTotal: Int? = nil
}

/// One window for the selections submitted together, including all status polls.
/// The backend owns the provider timeout and retry. A later batch (e.g. a
/// replacement park) starts a separate window when it is first requested.
@MainActor
private final class AvailabilityPollWindow {
  enum Exhausted: Error { case timeout }
  private static let queueLifetime: TimeInterval = 80
  private static let workerLifetime: TimeInterval = 60
  private static let transportAllowance: TimeInterval = 10
  static let finalResponseAllowance = transportAllowance / 2
  private let now: @MainActor () -> Date
  private(set) var remaining = queueLifetime + workerLifetime + transportAllowance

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
  private static let pendingDelays: [TimeInterval] = [2, 4, 8]
  private let fetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: @MainActor (TimeInterval) async throws -> Void
  private var contextDeadline: Date?
  private var endpointRetryAt: Date?
  private lazy var pollTime = now()
  private(set) lazy var evaluatedAt = now()
  // Subsequent ranking passes must not resubmit a failed selection or discard
  // its confirmed partial counts. Other selections can still finish normally.
  private var failed = Set<ChargingAvailabilitySelection>()
  private(set) var timedOut = false
  private(set) var readings: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
  private var breakdowns: [ChargingAvailabilitySelection: [ChargingAvailabilitySelection: RideAvailabilityReading]] = [:]

  func operatorReadings(for selections: Set<ChargingAvailabilitySelection>)
    -> [ChargingAvailabilitySelection: RideAvailabilityReading]
  {
    var result: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
    for selection in selections {
      if let rows = breakdowns[selection], readings[selection] != nil {
        result.merge(rows) { _, latest in latest }
      }
    }
    return result
  }

  init(
    fetcher: (any ChargingAvailabilityFetching)?, now: @escaping @MainActor () -> Date,
    sleep: @escaping @MainActor (TimeInterval) async throws -> Void
  ) {
    self.fetcher = fetcher
    self.now = now
    self.sleep = sleep
  }

  @discardableResult
  func markEvaluationTime() -> Date {
    evaluatedAt = now()
    return evaluatedAt
  }

  func availability(for result: RouteSearchResult, at instant: Date) -> [UUID: ParkAvailability] {
    var values: [UUID: ParkAvailability] = [:]
    for selection in ChargingAvailabilitySelection.from([result]) {
      if let reading = readings[selection], reading.expiresAt > instant {
        values[selection.id] = reading.value
      }
    }
    return values
  }

  /// Bind corrections only to the exact candidate and confirmed operator selection.
  /// The registered counts remain the keys for all subsequent polls and snapshots.
  func reviewed(_ result: RouteSearchResult, at instant: Date) -> RouteSearchResult {
    var totals: [UUID: [String: Int]] = [:]
    for selection in ChargingAvailabilitySelection.from([result]) {
      guard let reading = readings[selection], reading.expiresAt > instant else { continue }
      if selection.operatorNames.count == 1, let total = reading.verifiedTotal {
        totals[selection.id] = [selection.operatorNames[0]: total]
      } else if let rows = breakdowns[selection] {
        for (key, row) in rows where row.expiresAt > instant {
          if let total = row.verifiedTotal { totals[key.id, default: [:]][key.operatorNames[0]] = total }
        }
      }
    }
    return result.applyingVerifiedTotals(totals)
  }

  func resolve(_ results: [RouteSearchResult], context: String, minimum: Int?)
    async throws
  {
    guard let fetcher else { return }
    let missing = ChargingAvailabilitySelection.from(results).filter {
      readings[$0] == nil && !failed.contains($0)
    }
    guard !missing.isEmpty else { return }
    let operators = Dictionary(grouping: results.flatMap(ChargingAvailabilitySelection.operatorSelections), by: \.id)
    for offset in stride(from: 0, to: missing.count, by: 50) {
      let batch = Array(missing[offset..<min(offset + 50, missing.count)])
      do {
        try await resolveBatch(batch, operators: operators, fetcher: fetcher, context: context, minimum: minimum)
        try await resolveMissingBreakdowns(
          batch, operators: operators, fetcher: fetcher, context: context, minimum: minimum)
      } catch ChargingAvailabilityError.contextUnavailable {
        throw RideCandidateSearchError.candidateSnapshotExpired
      }
    }
  }

  /// Older servers and size-limited responses may omit the split of a park total.
  /// Resolve it before the park is filtered, without reopening failed selections.
  private func resolveMissingBreakdowns(
    _ batch: [ChargingAvailabilitySelection], operators: [UUID: [ChargingAvailabilitySelection]],
    fetcher: any ChargingAvailabilityFetching, context: String, minimum: Int?
  ) async throws {
    let parks = batch.filter { selection in
      guard !failed.contains(selection), selection.operatorNames.count > 1, breakdowns[selection] == nil,
        let value = readings[selection]?.value else { return false }
      return value.unknownCount < value.totalCount
        && value.knownAvailableCount + value.unknownCount >= (minimum ?? 0)
    }
    guard !parks.isEmpty else { return }
    let selections = parks.flatMap { operators[$0.id] ?? [] }
    defer {
      for park in parks {
        let keys = operators[park.id] ?? []
        let details = readings.filter { keys.contains($0.key) }
        if details.count == keys.count {
          applyBreakdown(details, to: park)
        }
      }
      for key in selections { readings[key] = nil }
    }
    for group in ChargingAvailabilitySelection.displayBatches(selections) {
      try await resolveBatch(group, operators: [:], fetcher: fetcher, context: context, minimum: nil)
    }
  }

  private func applyBreakdown(
    _ details: [ChargingAvailabilitySelection: RideAvailabilityReading],
    to park: ChargingAvailabilitySelection
  ) {
    guard let original = readings[park] else { return }
    let known = details.values.filter { $0.value.unknownCount < $0.value.totalCount || $0.verifiedTotal != nil }
    let corrected = details.values.reduce(0) { $0 + $1.value.totalCount }
    let free = known.reduce(0) { $0 + $1.value.knownAvailableCount }
    let unavailable = known.reduce(0) { $0 + $1.value.knownUnavailableCount }
    let unknown = corrected - free - unavailable
    // A later partial response must not erase confirmed occupied points. A complete
    // newer breakdown can supersede the earlier total for both filter and display.
    guard unknown <= original.value.unknownCount,
      unknown == 0 || unavailable >= original.value.knownUnavailableCount,
      let expiry = known.map(\.expiresAt).min(), expiry > now(),
      let aggregate = try? ParkAvailability(
        knownAvailableCount: free, knownUnavailableCount: unavailable,
        unknownCount: unknown, totalCount: corrected,
        lastLiveObservationAt: known.compactMap(\.value.lastLiveObservationAt).max(),
        validUntil: expiry, staleReportAt: known.compactMap(\.value.staleReportAt).min())
    else { return }
    readings[park] = RideAvailabilityReading(
      value: aggregate, expiresAt: expiry,
      refreshPending: details.values.contains(where: \.refreshPending))
    breakdowns[park] = details
  }

  func discardExpiredReadings() throws -> Bool {
    let current = evaluatedAt
    if let contextDeadline, current >= contextDeadline {
      throw RideCandidateSearchError.candidateSnapshotExpired
    }
    let previousCount = readings.count
    readings = readings.filter { _, reading in
      reading.value.unknownCount == reading.value.totalCount || reading.expiresAt > current
    }
    return readings.count != previousCount
  }

  private struct ScheduledCheck {
    let nextRead: Date
    var pass = 0
    var sharedPending = false
  }

  private func resolveBatch(
    _ selections: [ChargingAvailabilitySelection], operators: [UUID: [ChargingAvailabilitySelection]],
    fetcher: any ChargingAvailabilityFetching, context: String, minimum: Int?
  ) async throws {
    let window = AvailabilityPollWindow(now: now)
    var schedule = Dictionary(uniqueKeysWithValues: selections.map { ($0, ScheduledCheck(nextRead: pollTime)) })
    var deadline = contextDeadline
      ?? now().addingTimeInterval(ChargingAvailabilityBatch.maximumContextLifetime)
    while let next = schedule.values.map(\.nextRead).min() {
      pollTime = max(now(), pollTime)
      if next > pollTime, window.remaining > 0 {
        guard next < deadline else { throw ChargingAvailabilityError.contextUnavailable }
        try await wait(next.timeIntervalSince(pollTime), window: window)
      }
      guard window.remaining > 0 else {
        timedOut = true
        failed.formUnion(schedule.keys)
        return
      }
      let due = selections.filter { selection in
        guard let entry = schedule[selection] else { return false }
        return entry.nextRead <= pollTime
      }
      // Only a legacy shared pending flag needs isolated rereads. Keep parks with
      // identical deadlines together and never hold one for another's longer delay.
      let legacyPass = due.compactMap { schedule[$0] }.filter(\.sharedPending).map(\.pass).max() ?? 0
      let batches = ChargingAvailabilitySelection.retryBatches(due, pass: legacyPass < 2 ? 0 : legacyPass)
      for batch in batches {
        let response: ChargingAvailabilityBatch
        let remaining: Set<ChargingAvailabilitySelection>
        do {
          response = try await read(
            fetcher, context: context, batch: batch, deadline: deadline, window: window,
            retrying: batch.contains { (schedule[$0]?.pass ?? 0) > 0 })
          deadline = min(deadline, response.contextExpiresAt)
          contextDeadline = deadline
          guard pollTime < deadline else { throw ChargingAvailabilityError.contextUnavailable }
          remaining = try record(response, for: batch, operators: operators, minimum: minimum)
        } catch ChargingAvailabilityError.contextUnavailable {
          throw ChargingAvailabilityError.contextUnavailable
        } catch is CancellationError {
          throw CancellationError()
        } catch ChargingAvailabilityError.temporarilyUnavailable
          where minimum != nil && batch.contains(where: { readings[$0]?.refreshPending == true })
        {
          // A server-directed backoff beyond the signed context cannot be
          // circumvented by restarting the search or accepting a pending park.
          throw RideCandidateSearchError.candidateServiceUnavailable
        } catch {
          try Task.checkCancellation()
          if error is AvailabilityPollWindow.Exhausted || (error as? URLError)?.code == .timedOut {
            timedOut = true
          }
          // A failed poll can cover a subset of the original request. Keep
          // its last confirmed counts, and let the other polls run as planned.
          failed.formUnion(batch)
          for selection in batch { schedule[selection] = nil }
          continue
        }
        for selection in batch {
          guard remaining.contains(selection), let entry = schedule[selection] else {
            schedule[selection] = nil
            continue
          }
          // Reserve time for a final read without shortening the server's delay.
          let backoff = Self.pendingDelays[min(entry.pass, Self.pendingDelays.count - 1)]
          let serverDelay = response.refresh(for: selection.id).retryAfterSeconds ?? 0
          let latest = window.remaining - AvailabilityPollWindow.finalResponseAllowance
          // Once the last useful poll has returned, never launch another
          // request just because a fraction of a second remains.
          guard latest >= max(serverDelay, Self.pendingDelays[0]) else {
            timedOut = true
            failed.insert(selection)
            schedule[selection] = nil
            continue
          }
          let delay = max(serverDelay, min(backoff, latest))
          schedule[selection] = ScheduledCheck(
            nextRead: pollTime.addingTimeInterval(delay), pass: entry.pass + 1,
            sharedPending: response.candidateRefresh[selection.id] == nil)
        }
      }
    }
  }

  private func read(
    _ fetcher: any ChargingAvailabilityFetching, context: String,
    batch: [ChargingAvailabilitySelection], deadline: Date, window: AvailabilityPollWindow, retrying: Bool
  ) async throws -> ChargingAvailabilityBatch {
    var failures = 0
    while true {
      try Task.checkCancellation()
      pollTime = max(now(), pollTime)
      if let retryAt = endpointRetryAt, retryAt > pollTime {
        let delay = retryAt.timeIntervalSince(pollTime)
        guard retryAt < deadline else {
          throw ChargingAvailabilityError.temporarilyUnavailable(retryAfter: delay)
        }
        try await wait(delay, window: window)
      }
      guard pollTime < deadline else { throw ChargingAvailabilityError.contextUnavailable }
      do {
        let response = try await window.measure {
          try await fetch(fetcher, context: context, batch: batch, remaining: window.remaining)
        }
        try Task.checkCancellation()
        guard window.remaining > 0 else { throw AvailabilityPollWindow.Exhausted.timeout }
        pollTime = max(now(), pollTime)
        return response
      } catch {
        try Task.checkCancellation()
        guard window.remaining > 0 else { throw AvailabilityPollWindow.Exhausted.timeout }
        let offline = (error as? URLError)?.code == .notConnectedToInternet
        if case ChargingAvailabilityError.temporarilyUnavailable(let delay) = error {
          endpointRetryAt = max(now(), pollTime).addingTimeInterval(delay)
        }
        guard let retryAfter = ChargingAvailabilityError.retryDelay(after: error),
          failures < 1, retrying || !offline
        else { throw error }
        let delay = max(ChargingAvailabilityError.backoff(afterFailures: failures), retryAfter)
        // Do not restart the whole search to bypass an endpoint's Retry-After.
        guard max(now(), pollTime).addingTimeInterval(delay) < deadline else { throw error }
        try await wait(delay, window: window)
        failures += 1
      }
    }
  }

  private func wait(_ delay: TimeInterval, window: AvailabilityPollWindow) async throws {
    let bounded = min(delay, window.remaining)
    let nextRead = max(now(), pollTime).addingTimeInterval(bounded)
    try await window.measure(minimum: bounded) { try await sleep(bounded) }
    try Task.checkCancellation()
    pollTime = max(now(), nextRead)
  }

  private func record(
    _ response: ChargingAvailabilityBatch, for batch: [ChargingAvailabilitySelection],
    operators: [UUID: [ChargingAvailabilitySelection]], minimum: Int?
  ) throws -> Set<ChargingAvailabilitySelection> {
    guard Set(response.candidates.keys) == Set(batch.map(\.id)) else {
      throw ChargingAvailabilityError.invalidResponse
    }
    var pending = Set<ChargingAvailabilitySelection>()
    let received = now()
    for selection in batch {
      guard var value = response.candidates[selection.id] else { continue }
      let refresh = response.refresh(for: selection.id)
      let expected = operators[selection.id] ?? []
      let rows = response.operators[selection.id] ?? [:]
      let exact = !rows.isEmpty && rows.count == expected.count && expected.allSatisfy { key in
        guard let row = rows[key.operatorNames[0]],
          row.value.totalCount == (row.verifiedTotal ?? key.expectedChargingPoints)
        else { return false }
        return row.value.unknownCount == row.value.totalCount || row.value.isCurrent(at: received)
      }
      let singleTotal = response.singleVerifiedTotals[selection.id]
      if selection.operatorNames.count == 1 {
        guard value.totalCount == (singleTotal ?? selection.expectedChargingPoints) else {
          throw ChargingAvailabilityError.invalidResponse
        }
      } else if value.totalCount != selection.expectedChargingPoints
        || rows.values.contains(where: { $0.verifiedTotal != nil })
      {
        guard exact, rows.values.reduce(0, { $0 + $1.value.totalCount }) == value.totalCount else {
          throw ChargingAvailabilityError.invalidResponse
        }
      }
      // An observation can expire in transit. Discard its breakdown at the same time.
      let expired = value.unknownCount < value.totalCount && !value.isCurrent(at: received)
      if expired {
        value = try ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0,
          unknownCount: selection.expectedChargingPoints, totalCount: selection.expectedChargingPoints,
          voltage800: value.voltage800.map { Voltage800Counts(total: $0.total, reported: 0) })
      }
      // A pending placeholder must not erase a still-valid partial reading while
      // the source is working. Preserve its matching operator rows and expiry.
      if refresh.pending, let previous = readings[selection], previous.expiresAt > received,
        value.unknownCount > previous.value.unknownCount,
        value.knownAvailableCount <= previous.value.knownAvailableCount,
        value.knownUnavailableCount <= previous.value.knownUnavailableCount
      {
        pending.insert(selection)
        continue
      }
      readings[selection] = reading(
        value, refresh: refresh, response: response,
        researchURLs: expired ? [] : response.singleOperatorSources[selection.id] ?? [],
        verifiedTotal: expired ? nil : singleTotal)
      breakdowns[selection] = nil
      var terminalUnknown = 0
      if !expired, exact {
        var details: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
        for key in expected {
          guard let row = rows[key.operatorNames[0]] else { continue }
          details[key] = reading(
            row.value, refresh: row.refresh ?? refresh, response: response,
            researchURLs: row.researchURLs, verifiedTotal: row.verifiedTotal)
          // Only explicitly final unknowns can qualify while another operator is pending.
          if row.refresh?.pending == false { terminalUnknown += row.value.unknownCount }
        }
        breakdowns[selection] = details
      }
      // A scoped pending review can expand a site's capacity. Only a legacy shared
      // hint lets us reject a park immediately using the registered upper bound.
      if refresh.pending, value.unknownCount > terminalUnknown,
        response.candidateRefresh[selection.id] != nil
          || value.knownAvailableCount + value.unknownCount >= (minimum ?? 0)
      {
        pending.insert(selection)
      }
    }
    return pending
  }

  private func reading(
    _ value: ParkAvailability, refresh: ChargingAvailabilityRefresh, response: ChargingAvailabilityBatch,
    researchURLs: [URL], verifiedTotal: Int?
  ) -> RideAvailabilityReading {
    let expiry = value.effectiveExpiry ?? response.contextExpiresAt
    return RideAvailabilityReading(
      value: value, expiresAt: min(response.contextExpiresAt, expiry),
      refreshPending: refresh.pending, researchURLs: researchURLs, verifiedTotal: verifiedTotal)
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
        continuation.finish(throwing: AvailabilityPollWindow.Exhausted.timeout)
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
