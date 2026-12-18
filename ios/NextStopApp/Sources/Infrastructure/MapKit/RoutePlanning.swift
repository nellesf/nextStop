import Foundation
import MapKit
import NextStopCore

struct PlannedRoute: Hashable, Sendable {
  let polyline: RoutePolyline
  let actualDrivingDistance: Meters
  let expectedTravelTimeSeconds: Int
}

enum RoutePlanningError: Error, Equatable {
  case noRoute
  case invalidDistance
  case invalidTravelTime
  case invalidPolyline
}

@MainActor
protocol RoutePlanning: AnyObject {
  func automobileRoute(from origin: Coordinate, to destination: Coordinate) async throws
    -> PlannedRoute
}

struct CandidateDrivingRoute: Sendable {
  let distance: Meters
  let approach: RoutePolyline?
}

@MainActor
protocol DrivingDistanceProviding: AnyObject {
  func automobileCandidateRoute(from origin: Coordinate, to destination: Coordinate, includeApproach: Bool)
    async throws -> CandidateDrivingRoute
}

extension DrivingDistanceProviding {
  func automobileDrivingDistance(from origin: Coordinate, to destination: Coordinate) async throws
    -> Meters
  {
    try await automobileCandidateRoute(from: origin, to: destination, includeApproach: false).distance
  }
}

/// MapKit explicitly throttled the shared directions service and its bounded recovery was exhausted.
struct DirectionsThrottled: Error {}

@MainActor
final class DirectionsRequestGate {
  typealias Now = @MainActor () -> Date
  typealias Sleep = @MainActor (TimeInterval) async throws -> Void

  private let maximumRequests: Int
  private let windowSeconds: TimeInterval
  private let now: Now
  private let sleep: Sleep
  private var requestDates: [Date] = []
  private var generation = 0
  private var failedProbes = 0
  private var blockedUntil: Date?
  private var probing = false
  private var waiters: [UUID: CheckedContinuation<Void, any Error>] = [:]

  @MainActor
  private final class RecoveryBudget {
    var generation: Int?

    func use(_ current: Int) throws {
      if let generation, generation != current { throw DirectionsThrottled() }
      generation = current
    }
  }

  // All candidate batches and snapshot retries of one user search share one recovery.
  @TaskLocal private static var searchBudget: RecoveryBudget?

  static func withSearchRecovery<Value>(
    _ operation: @MainActor () async throws -> Value
  ) async rethrows -> Value {
    try await $searchBudget.withValue(RecoveryBudget()) { try await operation() }
  }

  init(
    maximumRequests: Int = 45,
    windowSeconds: TimeInterval = 60,
    now: @escaping Now = Date.init,
    sleep: @escaping Sleep = { seconds in
      try await Task.sleep(
        for: .milliseconds(Int64((seconds * 1_000).rounded(.up)))
      )
    }
  ) {
    precondition(maximumRequests > 0)
    precondition(windowSeconds > 0)
    self.maximumRequests = maximumRequests
    self.windowSeconds = windowSeconds
    self.now = now
    self.sleep = sleep
  }

  func perform<Value>(_ operation: @MainActor () async throws -> Value) async throws -> Value {
    let budget = Self.searchBudget ?? RecoveryBudget()
    let failuresAtEntry = failedProbes
    while true {
      try Task.checkCancellation()
      guard failedProbes == failuresAtEntry else { throw DirectionsThrottled() }
      if blockedUntil != nil { try budget.use(generation) }
      if probing {
        try await waitForProbe()
        continue
      }
      let date = now()
      requestDates.removeAll { date.timeIntervalSince($0) >= windowSeconds }
      let nextSlot =
        requestDates.count >= maximumRequests
        ? requestDates[0].addingTimeInterval(windowSeconds) : date
      let delay = max(nextSlot, blockedUntil ?? date).timeIntervalSince(date)
      if delay > 0 {
        try await sleep(delay)
        continue
      }

      let testingRecovery = blockedUntil != nil
      let admittedGeneration = generation
      if testingRecovery { probing = true }
      requestDates.append(date)
      do {
        let value = try await operation()
        try Task.checkCancellation()
        if testingRecovery { finishProbe() }
        return value
      } catch {
        if Task.isCancelled || error is CancellationError {
          if testingRecovery { finishProbe(keepDeadline: true) }
          throw CancellationError()
        }
        let nsError = error as NSError
        guard nsError.domain == MKErrorDomain && nsError.code == MKError.loadingThrottled.rawValue
        else {
          if testingRecovery { finishProbe() }
          throw error
        }
        if testingRecovery {
          failedProbes += 1
          startCooldown()
          finishProbe(keepDeadline: true)
          throw DirectionsThrottled()
        }
        // Siblings already dispatched in the same batch can report the same throttle later.
        // Only the first one opens a window. A late reply cannot close a recovered service.
        if generation == admittedGeneration { startCooldown() }
        try budget.use(generation)
      }
    }
  }

  private func startCooldown() {
    generation += 1
    blockedUntil = now().addingTimeInterval(windowSeconds)
  }

  private func waitForProbe() async throws {
    let id = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation {
        (continuation: CheckedContinuation<Void, any Error>) in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
        } else {
          waiters[id] = continuation
        }
      }
    } onCancel: {
      Task { @MainActor in
        self.waiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
      }
    }
  }

  private func finishProbe(keepDeadline: Bool = false) {
    if !keepDeadline { blockedUntil = nil }
    probing = false
    let pending = Array(waiters.values)
    waiters.removeAll()
    for continuation in pending { continuation.resume() }
  }
}

@MainActor
final class RateLimitedRoutePlanner: RoutePlanning, DrivingDistanceProviding {
  private let base: any RoutePlanning & DrivingDistanceProviding
  private let gate: DirectionsRequestGate

  init(base: any RoutePlanning & DrivingDistanceProviding, gate: DirectionsRequestGate) {
    self.base = base
    self.gate = gate
  }

  func automobileRoute(from origin: Coordinate, to destination: Coordinate) async throws
    -> PlannedRoute
  {
    try await gate.perform { try await base.automobileRoute(from: origin, to: destination) }
  }

  func automobileCandidateRoute(from origin: Coordinate, to destination: Coordinate, includeApproach: Bool)
    async throws -> CandidateDrivingRoute
  {
    try await gate.perform {
      try await base.automobileCandidateRoute(from: origin, to: destination, includeApproach: includeApproach)
    }
  }
}

@MainActor
final class RetryingRoutePlanner: RoutePlanning, DrivingDistanceProviding {
  private let base: any RoutePlanning & DrivingDistanceProviding
  private let maximumAttempts: Int
  private let retryDelay: Duration

  init(
    base: any RoutePlanning & DrivingDistanceProviding,
    maximumAttempts: Int = 2,
    retryDelay: Duration = .milliseconds(300)
  ) {
    precondition(maximumAttempts > 0)
    self.base = base
    self.maximumAttempts = maximumAttempts
    self.retryDelay = retryDelay
  }

  func automobileRoute(from origin: Coordinate, to destination: Coordinate) async throws
    -> PlannedRoute
  {
    try await withRetry {
      try await base.automobileRoute(from: origin, to: destination)
    }
  }

  func automobileCandidateRoute(from origin: Coordinate, to destination: Coordinate, includeApproach: Bool)
    async throws -> CandidateDrivingRoute
  {
    try await withRetry {
      try await base.automobileCandidateRoute(from: origin, to: destination, includeApproach: includeApproach)
    }
  }

  private func withRetry<Value>(
    _ operation: @MainActor () async throws -> Value
  ) async throws -> Value {
    for attempt in 1...maximumAttempts {
      do {
        return try await operation()
      } catch is CancellationError {
        throw CancellationError()
      } catch let error as DirectionsThrottled {
        throw error
      } catch {
        guard attempt < maximumAttempts else {
          throw error
        }
        try await Task.sleep(for: retryDelay)
      }
    }
    preconditionFailure("A positive route attempt count must execute at least once")
  }
}
