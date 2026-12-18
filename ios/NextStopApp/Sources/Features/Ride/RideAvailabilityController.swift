import Combine
import Foundation
import NextStopCore

struct RideAvailabilityRefreshIdentity: Hashable {
  let context: String?
  let results: [RouteSearchResult]
  let isActive: Bool

  init(outcome: RideCandidateSearchOutcome, isActive: Bool) {
    context = outcome.availabilityContext
    results = outcome.results
    self.isActive = isActive
  }
}

/// An informational overlay. Search results, route evidence and Apple place caches stay immutable.
@MainActor
final class RideAvailabilityController: ObservableObject {
  typealias Sleep = @MainActor (TimeInterval) async throws -> Void
  private typealias Reading = (value: ParkAvailability, expiresAt: Date)
  // A read inside the backend's one-minute refresh interval can observe a completed,
  // unmatched site without starting a new upstream refresh.
  private static let retryDelays: [TimeInterval] = [10, 30, 45]
  private struct ScheduledRead {
    var nextRead: Date
    var pendingReads = 0
    var consecutiveFailures = 0
    var sharedPending = false
  }
  @Published private var readings: [ChargingAvailabilitySelection: Reading] = [:]
  @Published private var loading: Set<ChargingAvailabilitySelection> = []
  private let fetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: Sleep
  private var generation = UUID()
  private var startedContext: String?
  private var expirationTask: Task<Void, Never>?
  private var updateTask: Task<Void, Never>?

  init(
    fetcher: (any ChargingAvailabilityFetching)?,
    now: @escaping @MainActor () -> Date = Date.init,
    sleep: @escaping Sleep = { try await Task.sleep(for: .seconds($0)) }
  ) {
    self.fetcher = fetcher
    self.now = now
    self.sleep = sleep
  }

  func cancel() {
    stopTasks()
    loading = []
    readings = [:]
  }

  /// Seed the first iPhone render and CarPlay template before their async refresh starts.
  func prepareForDisplay(_ outcome: RideCandidateSearchOutcome) {
    guard let context = outcome.availabilityContext, startedContext != context,
      !outcome.initialAvailability.isEmpty else { return }
    stopTasks()
    readings = [:]
    startedContext = context
    let missing = missingSelections(outcome, at: now())
    loading = fetcher == nil ? [] : Set(missing)
  }

  private func stopTasks() {
    generation = UUID()
    updateTask?.cancel()
    updateTask = nil
    expirationTask?.cancel()
    expirationTask = nil
  }

  func isLoading(
    for result: RouteSearchResult, operatorName: String, context: String?
  ) -> Bool {
    guard let context, fetcher != nil else { return false }
    return ChargingAvailabilitySelection.operatorSelections(for: result).contains {
      $0.operatorNames == [operatorName] && (startedContext != context || loading.contains($0))
    }
  }

  func availability(
    for result: RouteSearchResult, operatorName: String, onDemand: Bool
  ) -> ParkAvailability {
    let displayTime = now()
    var total = 0
    var available = 0
    var unavailable = 0
    var observations: [Date] = []
    var deadlines: [Date] = []
    var hasReportedValidity = false
    var staleReports: [Date] = []
    for candidate in result.candidates {
      guard result.eligibleOperatorNames?.contains(operatorName) ?? true,
        let summary = candidate.park.operatorChargingPoints.first(where: { $0.name == operatorName }
        )
      else { continue }
      let count = summary.chargingPointCount
      total += count
      let value: ParkAvailability
      let expiry: Date
      if onDemand {
        let selection = ChargingAvailabilitySelection(
          id: candidate.id, operatorNames: [operatorName], expectedChargingPoints: count)
        guard let reading = readings[selection] else { continue }
        value = reading.value
        expiry = reading.expiresAt
      } else {
        // A legacy park snapshot can identify an operator only if it owns this whole park.
        guard count == candidate.park.chargingPointCount,
          let deadline = candidate.park.availability.effectiveExpiry
        else { continue }
        value = candidate.park.availability
        expiry = deadline
      }
      guard expiry > displayTime, value.isCurrent(at: displayTime), value.totalCount == count,
        value.knownAvailableCount >= 0, value.knownAvailableCount <= count,
        value.knownUnavailableCount >= 0,
        value.knownUnavailableCount <= count - value.knownAvailableCount,
        value.unknownCount == count - value.knownAvailableCount - value.knownUnavailableCount
      else { continue }
      available += value.knownAvailableCount
      unavailable += value.knownUnavailableCount
      if value.unknownCount < count, let observed = value.lastLiveObservationAt {
        observations.append(observed)
        deadlines.append(expiry)
        hasReportedValidity = hasReportedValidity || value.validUntil != nil
        if let staleReport = value.staleReportAt { staleReports.append(staleReport) }
      }
    }
    return try! ParkAvailability(
      knownAvailableCount: available, knownUnavailableCount: unavailable,
      unknownCount: total - available - unavailable, totalCount: total,
      lastLiveObservationAt: observations.max(),
      validUntil: hasReportedValidity ? deadlines.min() : nil, staleReportAt: staleReports.min())
  }

  private func missingSelections(
    _ outcome: RideCandidateSearchOutcome, at displayTime: Date
  ) -> [ChargingAvailabilitySelection] {
    let selections = outcome.results.flatMap(ChargingAvailabilitySelection.operatorSelections)
    let operatorCounts = Dictionary(grouping: selections, by: \.id).mapValues(\.count)
    return selections.filter { selection in
      let initial = outcome.initialReading(for: selection)
      if let initial, initial.expiresAt > displayTime, readings[selection] == nil {
        readings[selection] = (initial.value, initial.expiresAt)
      }
      if readings[selection]?.value.isComplete == true { return false }
      if let retryAt = outcome.availabilityRetryAt, retryAt > displayTime { return false }
      // Older backends can omit a mixed park's breakdown. A timeout permits one
      // missing breakdown read, never a second poll of a supplied operator.
      if outcome.liveCheckTimedOut {
        return initial == nil && operatorCounts[selection.id, default: 0] > 1
      }
      guard let initial else { return true }
      return initial.refreshPending || initial.refreshAfter <= displayTime
        || (initial.value.unknownCount < initial.value.totalCount && initial.expiresAt <= displayTime)
    }
  }

  func refresh(
    _ outcome: RideCandidateSearchOutcome,
    isActive: Bool = true,
    onChange: @escaping @MainActor () -> Void = {}
  ) async {
    guard !Task.isCancelled else { return }
    stopTasks()
    let currentGeneration = generation
    let context = outcome.availabilityContext
    let displayTime = now()
    readings = isActive && startedContext == context
      ? readings.filter { $0.value.expiresAt > displayTime } : [:]
    startedContext = context
    guard isActive, let context else {
      loading = []
      guard isActive else { return }
      let deadlines = outcome.results.flatMap(\.candidates).compactMap { candidate -> Date? in
        let value = candidate.park.availability
        guard candidate.park.operatorChargingPoints.count == 1, value.isCurrent(at: displayTime)
        else { return nil }
        return value.effectiveExpiry
      }
      scheduleExpiration(
        generation: currentGeneration, snapshotDeadlines: deadlines, onChange: onChange)
      return
    }
    let missing = missingSelections(outcome, at: displayTime)
    loading = fetcher == nil ? [] : Set(missing)
    onChange()
    scheduleExpiration(generation: currentGeneration, onChange: onChange)
    guard let fetcher, !missing.isEmpty else { return }
    var schedule: [ChargingAvailabilitySelection: ScheduledRead] = [:]
    for selection in missing {
      let initial = outcome.initialReading(for: selection)
      let nextRead = initial?.refreshPending == true ? initial?.refreshAfter : nil
      schedule[selection] = ScheduledRead(nextRead: nextRead ?? displayTime)
    }
    let task = Task {
      await readWhilePending(schedule, context: context, fetcher: fetcher, allowRetries: !outcome.liveCheckTimedOut,
        generation: currentGeneration, onChange: onChange)
    }
    updateTask = task
    await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    if generation == currentGeneration {
      updateTask = nil
      if !loading.isEmpty {
        loading = []
        onChange()
      }
    }
  }

  private func readWhilePending(
    _ initial: [ChargingAvailabilitySelection: ScheduledRead], context: String,
    fetcher: any ChargingAvailabilityFetching, allowRetries: Bool, generation expectedGeneration: UUID,
    onChange: @escaping @MainActor () -> Void
  ) async {
    var schedule = initial
    var pollTime = now()
    var deadline = pollTime.addingTimeInterval(ChargingAvailabilityBatch.maximumContextLifetime)
    var endpointRetryAt = pollTime
    var pass = 0
    while let earliest = schedule.values.map(\.nextRead).min() {
      let readyAt = min(deadline, max(earliest, endpointRetryAt))
      pollTime = max(pollTime, now())
      if readyAt > pollTime {
        do { try await sleep(readyAt.timeIntervalSince(pollTime)) } catch { return }
        pollTime = max(readyAt, now())
      }
      guard !Task.isCancelled, generation == expectedGeneration, pollTime < deadline else { return }
      let due = schedule.compactMap { $0.value.nextRead <= pollTime ? $0.key : nil }
      let batches = ChargingAvailabilitySelection.displayBatches(due).flatMap { batch in
        let legacy = batch.contains { schedule[$0]?.sharedPending == true }
        return ChargingAvailabilitySelection.retryBatches(batch, pass: legacy ? pass : 0)
      }.sorted { lhs, rhs in
        // After an endpoint-wide backoff, let previously deferred batches go first.
        lhs.compactMap { schedule[$0]?.nextRead }.min()! < rhs.compactMap { schedule[$0]?.nextRead }.min()!
      }
      for batch in batches {
        guard !Task.isCancelled, generation == expectedGeneration, now() < deadline else { return }
        do {
          let response = try await fetcher.fetchAvailability(context: context, candidates: batch)
          guard !Task.isCancelled, generation == expectedGeneration else { return }
          deadline = min(deadline, response.contextExpiresAt)
          pollTime = max(pollTime, now())
          guard pollTime < deadline else { return }
          guard Set(response.candidates.keys) == Set(batch.map(\.id)),
            batch.allSatisfy({ response.candidates[$0.id]?.totalCount == $0.expectedChargingPoints })
          else { throw ChargingAvailabilityError.invalidResponse }
          for selection in batch {
            guard let value = response.candidates[selection.id] else { continue }
            store(value, for: selection, from: response)
            let refresh = response.refresh(for: selection.id)
            if allowRetries, refresh.pending, !value.isComplete, var entry = schedule[selection] {
              let delay = Self.retryDelays[min(entry.pendingReads, Self.retryDelays.count - 1)]
              entry.nextRead = pollTime.addingTimeInterval(max(delay, refresh.retryAfterSeconds ?? 0))
              entry.sharedPending = response.candidateRefresh[selection.id] == nil
              entry.pendingReads += 1
              entry.consecutiveFailures = 0
              schedule[selection] = entry
            } else {
              schedule[selection] = nil
            }
          }
          scheduleExpiration(generation: expectedGeneration, onChange: onChange)
        } catch ChargingAvailabilityError.contextUnavailable {
          return
        } catch {
          guard !Task.isCancelled, generation == expectedGeneration else { return }
          if let retryAfter = ChargingAvailabilityError.retryDelay(after: error) {
            guard allowRetries else { return }
            pollTime = max(pollTime, now())
            endpointRetryAt = pollTime.addingTimeInterval(
              max(ChargingAvailabilityError.backoff(afterFailures: 0), retryAfter))
            for selection in batch {
              guard var entry = schedule[selection] else { continue }
              let delay = ChargingAvailabilityError.backoff(afterFailures: entry.consecutiveFailures)
              entry.nextRead = max(endpointRetryAt, pollTime.addingTimeInterval(delay))
              entry.consecutiveFailures += 1
              schedule[selection] = entry
            }
            break
          }
          for selection in batch { schedule[selection] = nil }
        }
        loading.subtract(batch.filter { schedule[$0] == nil })
        onChange()
      }
      pass += 1
    }
  }

  private func store(
    _ value: ParkAvailability, for selection: ChargingAvailabilitySelection,
    from response: ChargingAvailabilityBatch
  ) {
    let displayTime = now()
    if response.refresh(for: selection.id).pending,
      let previous = readings[selection], previous.expiresAt > displayTime,
      value.unknownCount > previous.value.unknownCount,
      value.knownAvailableCount <= previous.value.knownAvailableCount,
      value.knownUnavailableCount <= previous.value.knownUnavailableCount
    {
      // Keep the last consistent reading with its original expiry while the source fills the gap.
      return
    }
    let expiry = min(response.contextExpiresAt, value.effectiveExpiry ?? response.generatedAt)
    readings[selection] = expiry > displayTime ? (value, expiry) : nil
  }

  private func scheduleExpiration(
    generation expectedGeneration: UUID, snapshotDeadlines: [Date] = [],
    onChange: @escaping @MainActor () -> Void
  ) {
    expirationTask?.cancel()
    guard let next = (readings.values.map(\.expiresAt) + snapshotDeadlines).min() else { return }
    expirationTask = Task { [weak self] in
      guard let self else { return }
      do {
        try await sleep(max(0, next.timeIntervalSince(now())))
        try Task.checkCancellation()
        guard generation == expectedGeneration else { return }
        let displayTime = now()
        readings = readings.filter { $0.value.expiresAt > displayTime }
        onChange()
        scheduleExpiration(
          generation: expectedGeneration,
          snapshotDeadlines: snapshotDeadlines.filter { $0 > displayTime },
          onChange: onChange)
      } catch {}
    }
  }
}
