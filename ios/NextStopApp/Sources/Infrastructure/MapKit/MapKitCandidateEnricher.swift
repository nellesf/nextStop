import CryptoKit
import Foundation
import MapKit
import NextStopCore

extension RouteSearchResult {
  var applePlaceGroupID: String {
    matchingFoodPOI.map { "restaurant:\($0.id)" } ?? "park:\(id.uuidString)"
  }
}

extension AppleChargingPlaceResultGroup {
  init(result: RouteSearchResult) {
    let parks = result.placeLookupCandidates.map(\.park)
    var seenOperators = Set<String>()
    var operatorsInMultipleParks = Set<String>()
    for park in parks {
      for summary in park.operatorChargingPoints {
        if !seenOperators.insert(summary.name).inserted {
          operatorsInMultipleParks.insert(summary.name)
        }
      }
    }

    self.init(
      id: result.applePlaceGroupID,
      kind: result.matchingFoodPOI == nil ? .noFoodCampus : .restaurant,
      evidenceLocations: result.locationLookups,
      searchCoordinates: parks.map(\.navigationCoordinate),
      restaurantCoordinate: result.matchingFoodPOI?.coordinate,
      operatorsInMultipleParks: operatorsInMultipleParks
    )
  }
}

@MainActor
final class AppleChargingResultChecker: ChargingResultChecking {
  private let placeChecker: any AppleChargingPlaceChecking

  init(placeChecker: any AppleChargingPlaceChecking) {
    self.placeChecker = placeChecker
  }

  func beginSearch() {
    placeChecker.resetChargingPlaceChecks()
  }

  func confirmedOperatorNames(in result: RouteSearchResult) async throws -> Set<String> {
    let group = AppleChargingPlaceResultGroup(result: result)
    var confirmed = Set<String>()
    var placeIDs: [String: String] = [:]
    // Bound Apple request concurrency to one; do not fan out across operators.
    for summary in result.operatorChargingPoints {
      try Task.checkCancellation()
      guard let park = result.representativePark(for: summary.name) else { continue }
      let relatedLocations =
        result.matchingFoodPOI != nil
        ? AppleChargingPlaceLookupScope.restaurantGroupLocations(
          candidateLocations: result.locationLookups,
          operatorName: summary.name
        )
        : AppleChargingPlaceLookupScope.relatedLocations(
          primaryLocations: park.locationLookups,
          candidateLocations: result.locationLookups,
          operatorName: summary.name
        )
      if let identifier = placeChecker.confirmedIdentifier(
        park: park, operatorName: summary.name, relatedLocations: relatedLocations,
        resultGroup: group
      ) {
        confirmed.insert(summary.name)
        placeIDs[summary.name] = identifier
        continue
      }
      let item = try await placeChecker.checkChargingPlace(
        park: park,
        operatorName: summary.name,
        relatedLocations: relatedLocations,
        resultGroup: group
      )
      try Task.checkCancellation()
      if let item {
        confirmed.insert(summary.name)
        placeIDs[summary.name] = item.identifier?.rawValue
      }
    }
    if let disputed = AppleChargingSiteNavigationPolicy.conflictingReviewedOperator(
      sitePlaceIDsByOperator: placeIDs, confirmedOperators: confirmed, group: group
    ) {
      confirmed.remove(disputed)
    }
    return confirmed
  }
}

@MainActor
final class MapKitCandidateEnricher: CandidateEnriching {
  private let distanceProvider: any DrivingDistanceProviding
  private var cache: [CacheKey: Meters] = [:]

  init(distanceProvider: any DrivingDistanceProviding) {
    self.distanceProvider = distanceProvider
  }

  func enrich(
    candidate: BackendCandidate,
    origin: Coordinate,
    criteria: RideCriteria
  ) async throws -> EnrichedChargingParkCandidate {
    let cacheKey = CacheKey(
      candidateID: candidate.id,
      origin: origin,
      navigationCoordinate: candidate.park.navigationCoordinate
    )
    let actualDrivingDistance: Meters
    if let cached = cache[cacheKey] {
      actualDrivingDistance = cached
    } else {
      do {
        actualDrivingDistance = try await distanceProvider.automobileDrivingDistance(
          from: origin,
          to: candidate.park.navigationCoordinate
        )
      } catch is CancellationError {
        throw CancellationError()
      } catch let error as DirectionsThrottled {
        throw error
      } catch {
        throw CandidateEnrichmentError.drivingRouteUnavailable
      }
      cache[cacheKey] = actualDrivingDistance
    }
    return EnrichedChargingParkCandidate(
      park: candidate.park,
      distanceFromRoute: candidate.distanceFromRoute,
      actualDrivingDistance: actualDrivingDistance,
      foodPOIs: criteria.foodChain == nil ? [] : candidate.foodPOIs
    )
  }

  private struct CacheKey: Hashable {
    let candidateID: UUID
    let origin: Coordinate
    let navigationCoordinate: Coordinate
  }
}

@MainActor
protocol ChargingPlaceIDStoring: AnyObject {
  func value(for key: String) -> String?
  func set(_ identifier: String?, for key: String)
}

/// One small, atomic entry per confirmed match. Both scenes read the same entry
/// without loading, caching or rewriting a collection of other operators' IDs.
@MainActor
final class LocalChargingPlaceIDs: ChargingPlaceIDStoring {
  private static let maximumIDBytes = 128
  private let directory: URL
  private var prepared = false

  convenience init() {
    self.init(directory: .applicationSupportDirectory)
  }

  init(directory: URL) {
    self.directory = directory.appendingPathComponent("ChargingPlaceIDs-v1", isDirectory: true)
  }

  func value(for key: String) -> String? {
    guard !key.isEmpty else { return nil }
    return read(file(for: key))
  }

  func set(_ identifier: String?, for key: String) {
    guard !key.isEmpty else { return }
    var file = file(for: key)
    guard let identifier else {
      try? FileManager.default.removeItem(at: file)
      return
    }
    guard isValid(identifier), read(file) != identifier else { return }
    do {
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      if !prepared {
        var folder = directory
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try folder.setResourceValues(values)
        prepared = true
      }
      try record(identifier, for: file).write(
        to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      try file.setResourceValues(values)
    } catch {
      // Storage is optional. Retry setup on the next verified match.
      prepared = false
    }
  }

  private func file(for key: String) -> URL {
    let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    return directory.appendingPathComponent(digest, isDirectory: false)
  }

  private func isValid(_ identifier: String) -> Bool {
    !identifier.isEmpty && identifier.utf8.count <= Self.maximumIDBytes
      && identifier.utf8.allSatisfy { (33...126).contains($0) }
      && MKMapItem.Identifier(rawValue: identifier)?.rawValue == identifier
  }

  // Bind the ID to its hashed lookup key so a truncated, corrupted or misplaced
  // record cannot silently associate a different charger with this operator.
  private func record(_ identifier: String, for file: URL) -> Data {
    let checksum = SHA256.hash(data: Data((file.lastPathComponent + identifier).utf8))
    return Data(identifier.utf8) + Data(checksum)
  }

  private func read(_ file: URL) -> String? {
    guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
    defer { try? handle.close() }
    let limit = Self.maximumIDBytes + SHA256.Digest.byteCount
    guard let data = try? handle.read(upToCount: limit + 1), data.count <= limit,
      let identifier = String(data: data.dropLast(SHA256.Digest.byteCount), encoding: .utf8),
      isValid(identifier), data == record(identifier, for: file)
    else { return nil }
    return identifier
  }
}
