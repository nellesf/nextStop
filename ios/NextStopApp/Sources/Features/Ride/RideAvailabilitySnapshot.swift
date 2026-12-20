import Foundation
import NextStopCore

/// The operator rows and the filter share one evaluation instant. Opening a detail,
/// returning to the list or waiting past a validity deadline cannot change this result.
struct RideAvailabilitySnapshot: Sendable {
  private let outcome: RideCandidateSearchOutcome

  init(_ outcome: RideCandidateSearchOutcome) {
    self.outcome = outcome
  }

  func availability(for result: RouteSearchResult, operatorName: String) -> ParkAvailability {
    let evaluatedAt = outcome.availabilityEvaluatedAt
    var total = 0
    var available = 0
    var unavailable = 0
    var capable = 0
    var reportedCapable = 0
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
      let expiry: Date?
      if outcome.availabilityContext != nil {
        let selection = ChargingAvailabilitySelection(
          id: candidate.id, operatorNames: [operatorName], expectedChargingPoints: count)
        guard let reading = outcome.initialReading(for: selection) else { continue }
        value = reading.value
        expiry = reading.expiresAt
      } else {
        // A legacy park snapshot can identify an operator only if it owns this whole park.
        guard count == candidate.park.chargingPointCount else { continue }
        value = candidate.park.availability
        expiry = value.effectiveExpiry
      }
      guard value.totalCount == count,
        value.knownAvailableCount >= 0, value.knownAvailableCount <= count,
        value.knownUnavailableCount >= 0,
        value.knownUnavailableCount <= count - value.knownAvailableCount,
        value.unknownCount == count - value.knownAvailableCount - value.knownUnavailableCount
      else { continue }
      // The equipment is known even if none of its EVSEs supplied a status.
      capable += value.voltage800?.total ?? 0
      guard let expiry, expiry > evaluatedAt, value.isCurrent(at: evaluatedAt) else { continue }
      reportedCapable += value.voltage800?.reported ?? 0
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
      validUntil: hasReportedValidity ? deadlines.min() : nil, staleReportAt: staleReports.min(),
      voltage800: capable > 0 ? Voltage800Counts(total: capable, reported: reportedCapable) : nil)
  }
}
