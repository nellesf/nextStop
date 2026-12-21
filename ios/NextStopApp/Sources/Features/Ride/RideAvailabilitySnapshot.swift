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
    evidence(for: result, operatorName: operatorName).value
  }

  /// Carry the sources of exactly the readings contributing to the displayed count.
  /// A restaurant can group several distinct sites run by the same operator.
  func evidence(for result: RouteSearchResult, operatorName: String)
    -> (value: ParkAvailability, sources: [URL])
  {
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
    var sources: [URL] = []
    for candidate in result.candidates {
      guard result.eligibleOperatorNames?.contains(operatorName) ?? true,
        let summary = candidate.park.operatorChargingPoints.first(where: { $0.name == operatorName }
        )
      else { continue }
      let count = result.chargingPointCount(for: summary, in: candidate.id)
      guard count > 0 else { continue }
      total += count
      let value: ParkAvailability
      let expiry: Date?
      let references: [URL]
      if outcome.availabilityContext != nil {
        let selection = ChargingAvailabilitySelection(
          id: candidate.id, operatorNames: [operatorName], expectedChargingPoints: summary.chargingPointCount)
        guard let reading = outcome.initialReading(for: selection) else { continue }
        value = reading.value
        expiry = reading.expiresAt
        references = reading.researchURLs
      } else {
        // A legacy park snapshot can identify an operator only if it owns this whole park.
        guard count == candidate.park.chargingPointCount else { continue }
        value = candidate.park.availability
        expiry = value.effectiveExpiry
        references = []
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
        for source in references where !sources.contains(source) { sources.append(source) }
        observations.append(observed)
        deadlines.append(expiry)
        hasReportedValidity = hasReportedValidity || value.validUntil != nil
        if let staleReport = value.staleReportAt { staleReports.append(staleReport) }
      }
    }
    let value = try! ParkAvailability(
      knownAvailableCount: available, knownUnavailableCount: unavailable,
      unknownCount: total - available - unavailable, totalCount: total,
      lastLiveObservationAt: observations.max(),
      validUntil: hasReportedValidity ? deadlines.min() : nil, staleReportAt: staleReports.min(),
      voltage800: capable > 0 ? Voltage800Counts(total: capable, reported: reportedCapable) : nil)
    return (value, sources)
  }
}
