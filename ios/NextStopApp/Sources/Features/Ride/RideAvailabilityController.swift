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
  // Keep the first update quick. A site read queued behind another provider may take over a minute.
  static let displayRetryDelays: [TimeInterval] = [10, 30, 60]
  @Published private var readings: [ChargingAvailabilitySelection: Reading] = [:]
  private let fetcher: (any ChargingAvailabilityFetching)?
  private let now: @MainActor () -> Date
  private let sleep: Sleep
  private var generation = UUID()
  private var expirationTask: Task<Void, Never>?
  private var fetchTask: Task<ChargingAvailabilityBatch, Error>?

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
    generation = UUID()
    fetchTask?.cancel()
    fetchTask = nil
    expirationTask?.cancel()
    expirationTask = nil
    readings = [:]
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

  func refresh(
    _ outcome: RideCandidateSearchOutcome,
    isActive: Bool = true,
    onChange: @escaping @MainActor () -> Void = {}
  ) async {
    guard !Task.isCancelled else { return }
    cancel()
    let currentGeneration = generation
    guard isActive else { return }
    let displayTime = now()
    guard let context = outcome.availabilityContext else {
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
    let selections = outcome.results.flatMap(ChargingAvailabilitySelection.operatorSelections)
    let missing = selections.filter { selection in
      guard let initial = outcome.initialAvailability[selection] else { return true }
      if initial.expiresAt > displayTime {
        readings[selection] = (initial.value, initial.expiresAt)
      }
      return initial.refreshPending || initial.refreshAfter <= displayTime
        || (initial.value.unknownCount < initial.value.totalCount && initial.expiresAt <= displayTime)
    }
    if !readings.isEmpty {
      onChange()
      scheduleExpiration(generation: currentGeneration, onChange: onChange)
    }
    guard let fetcher, !missing.isEmpty else { return }
    var batches = ChargingAvailabilitySelection.displayBatches(missing)
    if missing.allSatisfy({ outcome.initialAvailability[$0]?.refreshPending == true }),
      let retryAt = missing.compactMap({ outcome.initialAvailability[$0]?.refreshAfter }).min(),
      retryAt > displayTime
    {
      do { try await sleep(min(30, retryAt.timeIntervalSince(displayTime))) } catch { return }
    }
    for attempt in 0...Self.displayRetryDelays.count {
      var pending: [[ChargingAvailabilitySelection]] = []
      var serverDelay: TimeInterval = 0
      for batch in batches {
        guard !Task.isCancelled, generation == currentGeneration else { return }
        let task = Task {
          try await fetcher.fetchAvailability(context: context, candidates: batch)
        }
        fetchTask = task
        do {
          let response = try await withTaskCancellationHandler {
            try await task.value
          } onCancel: {
            task.cancel()
          }
          guard !Task.isCancelled, generation == currentGeneration else { return }
          fetchTask = nil
          guard Set(response.candidates.keys) == Set(batch.map(\.id)),
            batch.allSatisfy({ response.candidates[$0.id]?.totalCount == $0.expectedChargingPoints }
            )
          else { continue }
          for selection in batch {
            guard let value = response.candidates[selection.id] else { continue }
            let expiry = min(
              response.contextExpiresAt, value.effectiveExpiry ?? response.generatedAt)
            readings[selection] = expiry > now() ? (value, expiry) : nil
          }
          onChange()
          scheduleExpiration(generation: currentGeneration, onChange: onChange)
          if response.refreshPending {
            pending.append(batch)
            serverDelay = max(serverDelay, min(response.retryAfterSeconds ?? 0, 60))
          }
        } catch {
          guard !Task.isCancelled, generation == currentGeneration else { return }
          fetchTask = nil
          // Other operators and parks may still have usable readings.
        }
      }
      guard !pending.isEmpty, attempt < Self.displayRetryDelays.count else { return }
      batches = pending
      do { try await sleep(max(serverDelay, Self.displayRetryDelays[attempt])) } catch { return }
    }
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
