import CoreLocation
import MapKit
import NextStopCore

struct AppleChargingPlaceResultGroup: Hashable, Sendable {
  enum Kind: Hashable, Sendable {
    case noFoodCampus
    case restaurant
    case preferredOperators
  }

  let id: String
  let kind: Kind
  let evidenceLocations: [ChargingLocationLookup]
  let searchCoordinates: [Coordinate]
  let restaurantCoordinate: Coordinate?
  var operatorsInMultipleParks: Set<String> = []

  /// Search and handoff must use exactly the same operator locations for a given group.
  func relatedLocations(for operatorName: String, park: ChargingPark) -> [ChargingLocationLookup] {
    switch kind {
    case .restaurant, .preferredOperators:
      AppleChargingPlaceLookupScope.restaurantGroupLocations(
        candidateLocations: evidenceLocations, operatorName: operatorName
      )
    case .noFoodCampus:
      AppleChargingPlaceLookupScope.relatedLocations(
        primaryLocations: park.locationLookups,
        candidateLocations: evidenceLocations,
        operatorName: operatorName
      )
    }
  }
}

enum AppleChargingPlaceSearchCenterPolicy {
  static let minimumSeparationMeters: CLLocationDistance = 75

  static func centers(
    parkNavigationCoordinate: Coordinate,
    operatorCoordinates: [Coordinate],
    resultGroupCoordinates: [Coordinate]
  ) -> [Coordinate] {
    let candidates =
      [parkNavigationCoordinate]
      + operatorCoordinates
      + resultGroupCoordinates
    var centers: [Coordinate] = []
    for candidate in candidates {
      let location = CLLocation(
        latitude: candidate.latitude,
        longitude: candidate.longitude
      )
      let alreadyCovered = centers.contains {
        location.distance(
          from: CLLocation(
            latitude: $0.latitude,
            longitude: $0.longitude
          )) < minimumSeparationMeters
      }
      if !alreadyCovered {
        centers.append(candidate)
      }
    }
    return centers
  }
}

enum AppleChargingPlaceSearchCompletionPolicy {
  static func allowsResultGroupFallback(
    categoryPassComplete: Bool,
    naturalLanguagePassComplete: Bool? = nil
  ) -> Bool {
    guard categoryPassComplete else {
      return false
    }
    return naturalLanguagePassComplete ?? true
  }
}

enum AppleChargingOperatorCatalog {
  static func isKnownAlias(
    applePlaceName: String,
    requestedOperatorName: String
  ) -> Bool {
    normalized(applePlaceName) == "amag energy charging"
      && normalized(requestedOperatorName) == "autosense"
  }

  static func operatorKey(_ value: String) -> String {
    let compact = normalized(value).replacingOccurrences(of: " ", with: "")
    let aliases: [(String, String)] = [
      ("ewego", "ewego"),
      ("enbw", "enbw"),
      ("entega", "entega"),
      ("shell", "shell"),
      ("electra", "electra"),
      ("homeofmobility", "homeofmobility"),
      ("home", "homeofmobility"),
      ("tesla", "tesla"),
      ("ionity", "ionity"),
      ("aralpulse", "aralpulse"),
      ("allego", "allego"),
      ("pfalzwerke", "pfalzwerke"),
    ]
    if let alias = aliases.first(where: { compact.contains($0.0) }) {
      return alias.1
    }
    let ignored = Set(["gmbh", "ag", "co", "kg", "deutschland", "germany", "mobil", "mobility"])
    return normalized(value)
      .split(separator: " ")
      .map(String.init)
      .filter { !ignored.contains($0) }
      .joined(separator: " ")
  }

  static func operatorMatches(_ first: String, _ second: String) -> Bool {
    if operatorKey(first) == operatorKey(second) {
      return true
    }
    let firstTokens = significantOperatorTokens(first)
    let secondTokens = significantOperatorTokens(second)
    return !firstTokens.intersection(secondTokens).isEmpty
  }

  private static func significantOperatorTokens(_ value: String) -> Set<String> {
    let ignored = Set([
      "gmbh", "ag", "co", "kg", "deutschland", "germany", "mobil", "mobility",
      "elektromobilitat", "infrastruktur", "solutions", "plus", "und", "charge",
      "charging", "drive", "energie", "energy",
    ])
    return Set(
      normalized(value)
        .split(separator: " ")
        .map(String.init)
        .filter { $0.count >= 3 && !ignored.contains($0) }
    )
  }

  private static func normalized(_ value: String) -> String {
    value
      .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
      .lowercased()
      .unicodeScalars
      .map { CharacterSet.alphanumerics.contains($0) ? Character(String($0)) : " " }
      .reduce(into: "") { result, character in
        if character == " ", result.last == " " {
          return
        }
        result.append(character)
      }
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

enum AppleChargingPlaceMatchPolicy {
  static let maximumDirectDistanceMeters: Double = 60
  static let maximumExactAddressDistanceMeters: Double = 300
  static let maximumKnownCatalogAliasDistanceMeters: Double = 100
  static let maximumRestaurantDistanceMeters = Double(
    SearchConfiguration.maximumFoodDistance.value
  )

  enum Match: Equatable {
    case operatorScoped(distanceMeters: Double)
    case resultGroup(distanceMeters: Double, stablePlaceIdentifier: String)
    case knownCatalogAlias(distanceMeters: Double, stablePlaceIdentifier: String)
  }

  struct Evidence: Equatable {
    let operatorNameMatches: Bool
    let canonicalOperatorNameMatches: Bool
    let operatorScopedDistanceMeters: Double?
    let hasExactOperatorAddressMatch: Bool
    let isEVCharger: Bool
    let resultGroupDistanceMeters: Double?
    let hasOperatorLocalityMatch: Bool
    let restaurantDistanceMeters: Double?
    let stablePlaceIdentifier: String?
  }

  struct KnownCatalogAliasEvidence: Equatable {
    let operatorNamesAreKnownAliases: Bool
    let operatorDistanceMeters: Double?
    let isEVCharger: Bool
    let hasOperatorLocalityMatch: Bool
    let restaurantDistanceMeters: Double?
    let stablePlaceIdentifier: String?
  }

  static func accepts(
    distanceMeters: Double,
    hasExactAddressMatch: Bool
  ) -> Bool {
    distanceMeters <= maximumDirectDistanceMeters
      || (hasExactAddressMatch && distanceMeters <= maximumExactAddressDistanceMeters)
  }

  static func canonicalOperatorKeysMatch(_ first: String, _ second: String) -> Bool {
    !first.isEmpty && !second.isEmpty && first == second
  }

  static func match(
    evidence: Evidence,
    resultGroupKind: AppleChargingPlaceResultGroup.Kind
  ) -> Match? {
    guard evidence.isEVCharger else {
      return nil
    }
    if evidence.operatorNameMatches,
      let distance = evidence.operatorScopedDistanceMeters,
      accepts(
        distanceMeters: distance,
        hasExactAddressMatch: evidence.hasExactOperatorAddressMatch
      )
    {
      return .operatorScoped(distanceMeters: distance)
    }
    guard evidence.canonicalOperatorNameMatches,
      let distance = evidence.resultGroupDistanceMeters,
      distance <= maximumDirectDistanceMeters,
      evidence.hasOperatorLocalityMatch,
      let identifier = evidence.stablePlaceIdentifier,
      !identifier.isEmpty
    else {
      return nil
    }
    if resultGroupKind == .restaurant {
      guard let restaurantDistance = evidence.restaurantDistanceMeters,
        restaurantDistance <= maximumRestaurantDistanceMeters
      else {
        return nil
      }
    }
    return .resultGroup(
      distanceMeters: distance,
      stablePlaceIdentifier: identifier
    )
  }

  static func knownCatalogAliasMatch(
    evidence: KnownCatalogAliasEvidence,
    resultGroupKind: AppleChargingPlaceResultGroup.Kind
  ) -> Match? {
    guard evidence.operatorNamesAreKnownAliases,
      evidence.isEVCharger,
      let distance = evidence.operatorDistanceMeters,
      distance <= maximumKnownCatalogAliasDistanceMeters,
      evidence.hasOperatorLocalityMatch,
      let identifier = evidence.stablePlaceIdentifier,
      !identifier.isEmpty
    else {
      return nil
    }
    if resultGroupKind == .restaurant {
      guard let restaurantDistance = evidence.restaurantDistanceMeters,
        restaurantDistance <= maximumRestaurantDistanceMeters
      else {
        return nil
      }
    }
    return .knownCatalogAlias(
      distanceMeters: distance,
      stablePlaceIdentifier: identifier
    )
  }

  static func unambiguousResultGroupPlaceIdentifier(
    in matches: [Match]
  ) -> String? {
    let identifiers = resultGroupPlaceIdentifiers(in: matches)
    guard identifiers.count == 1 else {
      return nil
    }
    return identifiers.first
  }

  static func naturalLanguageFallbackPlaceIdentifier(
    categoryMatches: [Match],
    naturalLanguageMatches: [Match],
    categoryPassComplete: Bool,
    naturalLanguagePassComplete: Bool
  ) -> String? {
    guard
      AppleChargingPlaceSearchCompletionPolicy.allowsResultGroupFallback(
        categoryPassComplete: categoryPassComplete,
        naturalLanguagePassComplete: naturalLanguagePassComplete
      )
    else {
      return nil
    }

    let categoryIdentifiers = resultGroupPlaceIdentifiers(in: categoryMatches)
    let naturalLanguageIdentifiers = resultGroupPlaceIdentifiers(
      in: naturalLanguageMatches
    )
    let eligibleIdentifiers =
      categoryIdentifiers.isEmpty
      ? naturalLanguageIdentifiers
      : categoryIdentifiers.intersection(naturalLanguageIdentifiers)
    guard eligibleIdentifiers.count == 1 else {
      return nil
    }
    return eligibleIdentifiers.first
  }

  static func corroboratedKnownCatalogAliasPlaceIdentifier(
    categoryMatches: [Match],
    naturalLanguageMatches: [Match],
    categoryPassComplete: Bool,
    naturalLanguagePassComplete: Bool
  ) -> String? {
    guard
      AppleChargingPlaceSearchCompletionPolicy.allowsResultGroupFallback(
        categoryPassComplete: categoryPassComplete,
        naturalLanguagePassComplete: naturalLanguagePassComplete
      )
    else {
      return nil
    }

    let categoryIdentifiers = knownCatalogAliasPlaceIdentifiers(in: categoryMatches)
    let naturalLanguageIdentifiers = knownCatalogAliasPlaceIdentifiers(
      in: naturalLanguageMatches
    )
    guard categoryIdentifiers.count == 1,
      naturalLanguageIdentifiers.count == 1,
      categoryIdentifiers == naturalLanguageIdentifiers
    else {
      return nil
    }
    return categoryIdentifiers.first
  }

  private static func resultGroupPlaceIdentifiers(
    in matches: [Match]
  ) -> Set<String> {
    Set(
      matches.compactMap { match -> String? in
        guard case .resultGroup(_, let identifier) = match else {
          return nil
        }
        return identifier
      })
  }

  private static func knownCatalogAliasPlaceIdentifiers(
    in matches: [Match]
  ) -> Set<String> {
    Set(
      matches.compactMap { match -> String? in
        guard case .knownCatalogAlias(_, let identifier) = match else {
          return nil
        }
        return identifier
      })
  }
}

/// Resolves a navigation place only. Register EVSEs and live readings keep their own identities.
enum AppleChargingSiteNavigationPolicy {
  static let maximumDistanceMeters: CLLocationDistance = 100

  struct Place: Hashable {
    let identifier: String?
    let name: String?
    let coordinate: Coordinate?
    let address: String?
    let isEVCharger: Bool
  }

  // BNetzA installations 1036660 and 1036661. The four EVSE IDs shared by
  // GoingElectric 79375 and e-Stations 24577/24502 corroborate this Apple place.
  private static let numbatLocations: Set<String> = [
    "ba2764bc-1671-80d3-9d2c-33e28d64ca94", "2c6b7ee1-85f3-8815-bdec-056a3cdef303",
  ]
  private static let cubosLocations: Set<String> = [
    "24e6ee0e-c97d-83b0-9b07-5e2278402a43", "e459d6df-4ecd-8ef5-95ae-19c3b9cb3474",
  ]
  private static let numbatOperator = "Numbat GmbH"
  private static let cubosOperator = "CUBOS Service GmbH"
  private static let ingolstadtPlace = "IAB58E064C8B3754"

  /// The 300 kW and 235 kW register inventories may describe the same four EVSEs.
  /// If CUBOS qualifies independently, the reviewed ChargeOne target cannot confirm both inventories.
  static func conflictingReviewedOperator(
    sitePlaceIDsByOperator: [String: String],
    confirmedOperators: Set<String>,
    group: AppleChargingPlaceResultGroup
  ) -> String? {
    guard sitePlaceIDsByOperator[numbatOperator] == ingolstadtPlace,
      confirmedOperators.isSuperset(of: [numbatOperator, cubosOperator])
    else { return nil }
    let numbat = group.evidenceLocations.filter { $0.operatorName == numbatOperator }
    guard Set(numbat.map { $0.id.uuidString.lowercased() }) == numbatLocations,
      group.evidenceLocations.contains(where: {
        $0.operatorName == cubosOperator && cubosLocations.contains($0.id.uuidString.lowercased())
      })
    else { return nil }
    return numbatOperator
  }

  static func placeIdentifier(
    categoryPlaces: [Place],
    additionalPlaces: [Place] = [],
    operatorName: String,
    resultGroup: AppleChargingPlaceResultGroup,
    categoryPassComplete: Bool = true,
    naturalLanguagePassComplete: Bool = true
  ) -> String? {
    let locations = resultGroup.evidenceLocations.filter { $0.operatorName == operatorName }
    guard categoryPassComplete, naturalLanguagePassComplete, !locations.isEmpty,
      !resultGroup.operatorsInMultipleParks.contains(operatorName)
    else { return nil }

    let allPlaces = Set(categoryPlaces + additionalPlaces)
    let nearby = allPlaces.filter { place in
      guard place.isEVCharger else { return false }
      guard let coordinate = place.coordinate else { return true }
      return locations.contains { distance(coordinate, $0.coordinate) <= maximumDistanceMeters }
    }
    let locationIDs = Set(locations.map { $0.id.uuidString.lowercased() })
    let reviewed = !locationIDs.isDisjoint(with: numbatLocations)
    let identifier: String
    if reviewed {
      guard operatorName == numbatOperator, locationIDs == numbatLocations else { return nil }
      identifier = ingolstadtPlace
    } else {
      guard let id = nearby.first?.identifier, !id.isEmpty,
        nearby.allSatisfy({ $0.identifier == id }), id != ingolstadtPlace
      else { return nil }
      identifier = id
    }

    guard categoryPlaces.contains(where: { $0.identifier == identifier }) else { return nil }
    let otherLocations = resultGroup.evidenceLocations.filter { $0.operatorName != operatorName }
    for place in allPlaces where place.identifier == identifier {
      guard place.isEVCharger, let coordinate = place.coordinate,
        let name = place.name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        locations.allSatisfy({
          distance(coordinate, $0.coordinate) <= maximumDistanceMeters
            && AppleChargingPlaceLookupScope.localityMatches(place.address, referenceAddresses: [$0.address])
        })
      else { return nil }
      if resultGroup.kind == .restaurant {
        guard let restaurant = resultGroup.restaurantCoordinate,
          distance(coordinate, restaurant) <= AppleChargingPlaceMatchPolicy.maximumRestaurantDistanceMeters
        else { return nil }
      }
      if reviewed && name.caseInsensitiveCompare("ChargeOne") != .orderedSame { return nil }
      // The directed Autosense/AMAG exception has its own two-pass evidence requirements.
      let requestedKey = AppleChargingOperatorCatalog.operatorKey(operatorName)
      let appleKey = AppleChargingOperatorCatalog.operatorKey(name)
      if (requestedKey == "autosense" && appleKey.contains("amag"))
        || (appleKey == "autosense" && requestedKey.contains("amag"))
      { return nil }
      if otherLocations.contains(where: {
        AppleChargingOperatorCatalog.operatorMatches(name, $0.operatorName)
          || AppleChargingOperatorCatalog.isKnownAlias(applePlaceName: name, requestedOperatorName: $0.operatorName)
          || (!reviewed && distance(coordinate, $0.coordinate) <= maximumDistanceMeters)
      }) { return nil }
    }
    return identifier
  }

  private static func distance(_ first: Coordinate, _ second: Coordinate) -> CLLocationDistance {
    CLLocation(latitude: first.latitude, longitude: first.longitude).distance(
      from: CLLocation(latitude: second.latitude, longitude: second.longitude))
  }
}

enum AppleChargingPlaceSearchQuery {
  static func naturalLanguageQuery(
    for operatorName: String,
    hasSecureCategoryMatch: Bool
  ) -> String? {
    guard !hasSecureCategoryMatch else {
      return nil
    }
    let query = operatorName.trimmingCharacters(in: .whitespacesAndNewlines)
    return query.isEmpty ? nil : query
  }
}

@MainActor
protocol ApplePlaceResolving {
  func resolveChargingPlace(
    park: ChargingPark,
    operatorName: String,
    relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) async -> MKMapItem?

  func resolveRestaurantPlace(_ foodPOI: FoodPOI) async -> MKMapItem?
}

enum ApplePlaceCheckError: Error, Equatable {
  case unavailable
}

@MainActor
protocol AppleChargingPlaceChecking {
  func resetChargingPlaceChecks()

  func confirmedIdentifier(
    park: ChargingPark, operatorName: String, relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) -> String?

  func checkChargingPlace(
    park: ChargingPark,
    operatorName: String,
    relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) async throws -> MKMapItem?
}

extension AppleChargingPlaceChecking {
  func resetChargingPlaceChecks() {}

  func confirmedIdentifier(
    park: ChargingPark, operatorName: String, relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) -> String? { nil }
}

@MainActor
final class MapKitApplePlaceResolver: ApplePlaceResolving, AppleChargingPlaceChecking {
  typealias Search = @MainActor (MKLocalSearch) async throws -> [MKMapItem]
  typealias IDLookup = @MainActor (MKMapItem.Identifier) async throws -> MKMapItem?

  private let maximumRestaurantMatchDistance: CLLocationDistance = 125
  private var chargingPlaceCache: [String: MKMapItem] = [:]
  private let placeIDs: (any ChargingPlaceIDStoring)?
  private let lookupID: IDLookup
  private let measurement: AppDiagnosticMeasurement
  private let performSearch: Search

  init(
    diagnostics: any AppDiagnosticRecording = NoopAppDiagnostics(),
    placeIDs: (any ChargingPlaceIDStoring)? = nil,
    lookupID: @escaping IDLookup = { identifier in
      let request = MKMapItemRequest(mapItemIdentifier: identifier)
      return try await ApplePlaceSearchCancellation(cancel: { request.cancel() }).perform {
        try await request.mapItem
      }
    },
    performSearch: @escaping Search = { search in
      try await ApplePlaceSearchCancellation(cancel: { search.cancel() }).perform {
        try await search.start().mapItems
      }
    }
  ) {
    measurement = AppDiagnosticMeasurement(recorder: diagnostics)
    self.placeIDs = placeIDs
    self.lookupID = lookupID
    self.performSearch = performSearch
  }

  func resetChargingPlaceChecks() {
    chargingPlaceCache.removeAll()
  }

  func confirmedIdentifier(
    park: ChargingPark, operatorName: String, relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) -> String? {
    guard let placeIDs, !Task.isCancelled else { return nil }
    let lookups = lookupTargets(
      for: park, operatorName: operatorName, relatedLocations: relatedLocations)
    let key = chargingPlaceCacheKey(
      park: park, resultGroup: resultGroup, operatorName: operatorName, lookups: lookups)
    return placeIDs.value(for: key)
  }

  // An ID confirms search eligibility. Navigation still needs a current native place.
  private func storedPlace(for key: String, accepts: (MKMapItem) -> Bool) async throws -> MKMapItem?
  {
    guard let placeIDs, let rawID = placeIDs.value(for: key) else { return nil }
    guard let identifier = MKMapItem.Identifier(rawValue: rawID) else {
      placeIDs.set(nil, for: key)
      return nil
    }
    try Task.checkCancellation()
    let item: MKMapItem?
    do {
      item = try await measurement.perform(.placeLookup) { try await lookupID(identifier) }
    } catch {
      try Task.checkCancellation()
      let error = error as NSError
      guard error.domain == MKErrorDomain, error.code == MKError.Code.placemarkNotFound.rawValue
      else { throw error }
      item = nil
    }
    try Task.checkCancellation()
    guard let item, item.identifier?.rawValue == rawID, accepts(item) else {
      if placeIDs.value(for: key) == rawID { placeIDs.set(nil, for: key) }
      return nil
    }
    return item
  }

  func resolveChargingPlace(
    park: ChargingPark,
    operatorName: String,
    relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) async -> MKMapItem? {
    try? await checkChargingPlace(
      park: park,
      operatorName: operatorName,
      relatedLocations: relatedLocations,
      resultGroup: resultGroup
    )
  }

  func checkChargingPlace(
    park: ChargingPark,
    operatorName: String,
    relatedLocations: [ChargingLocationLookup],
    resultGroup: AppleChargingPlaceResultGroup
  ) async throws -> MKMapItem? {
    try Task.checkCancellation()
    let lookups = lookupTargets(
      for: park,
      operatorName: operatorName,
      relatedLocations: relatedLocations
    )
    guard !lookups.isEmpty else {
      return nil
    }
    func isOnSelectedCarriageway(_ item: MKMapItem) -> Bool {
      guard let opposite = park.oppositeServiceAreaCoordinate else { return true }
      guard let ownDistance = distance(from: item, to: park.navigationCoordinate),
        let oppositeDistance = distance(from: item, to: opposite)
      else { return false }
      return ownDistance < oppositeDistance
    }
    let cacheKey = chargingPlaceCacheKey(
      park: park,
      resultGroup: resultGroup,
      operatorName: operatorName,
      lookups: lookups
    )
    if let cachedItem = chargingPlaceCache[cacheKey], isOnSelectedCarriageway(cachedItem) {
      return cachedItem
    }

    let resultGroupLookups = resultGroup.evidenceLocations.map(LookupTarget.init)
    if let item = try await storedPlace(
      for: cacheKey,
      accepts: { item in
        guard item.pointOfInterestCategory == .evCharger, isOnSelectedCarriageway(item) else {
          return false
        }
        let matches = chargingMatches(
          items: [item], operatorName: operatorName, lookups: lookups,
          resultGroupLookups: resultGroupLookups, resultGroup: resultGroup)
        return bestOperatorScopedMatch(in: matches) != nil
      })
    {
      chargingPlaceCache[cacheKey] = item
      return item
    }
    func remember(_ item: MKMapItem) -> MKMapItem {
      chargingPlaceCache[cacheKey] = item
      if let identifier = item.identifier?.rawValue { placeIDs?.set(identifier, for: cacheKey) }
      return item
    }
    let centers = chargingSearchCenters(
      around: park,
      lookups: lookups,
      resultGroupCoordinates: resultGroup.searchCoordinates
    )
    var categoryResultGroupMatches: [ChargingItemMatch] = []
    var categoryKnownCatalogAliasMatches: [ChargingItemMatch] = []
    var categoryItems: [MKMapItem] = []
    var categoryPassComplete = true

    for center in centers {
      let items: [MKMapItem]
      do {
        items = try await searchChargingItems(around: center).filter(isOnSelectedCarriageway)
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        try Task.checkCancellation()
        categoryPassComplete = false
        continue
      }
      categoryItems.append(contentsOf: items)
      let matches = chargingMatches(
        items: items,
        operatorName: operatorName,
        lookups: lookups,
        resultGroupLookups: resultGroupLookups,
        resultGroup: resultGroup
      )
      if let operatorMatch = bestOperatorScopedMatch(in: matches) {
        return remember(operatorMatch.item)
      }
      categoryResultGroupMatches.append(
        contentsOf: matches.filter(\.isResultGroupMatch)
      )
      categoryKnownCatalogAliasMatches.append(
        contentsOf: matches.filter(\.isKnownCatalogAliasMatch)
      )
    }

    if AppleChargingPlaceSearchCompletionPolicy.allowsResultGroupFallback(
      categoryPassComplete: categoryPassComplete
    ),
      let resultGroupMatch = unambiguousResultGroupMatch(
        in: categoryResultGroupMatches
      )
    {
      return remember(resultGroupMatch.item)
    }

    var naturalLanguageResultGroupMatches: [ChargingItemMatch] = []
    var naturalLanguageKnownCatalogAliasMatches: [ChargingItemMatch] = []
    var additionalItems: [MKMapItem] = []
    var naturalLanguagePassComplete = false
    if let query = AppleChargingPlaceSearchQuery.naturalLanguageQuery(
      for: operatorName,
      hasSecureCategoryMatch: false
    ) {
      naturalLanguagePassComplete = true
      for center in centers {
        let items: [MKMapItem]
        do {
          items = try await searchChargingItems(
            around: center,
            naturalLanguageQuery: query
          ).filter(isOnSelectedCarriageway)
        } catch is CancellationError {
          throw CancellationError()
        } catch {
          try Task.checkCancellation()
          naturalLanguagePassComplete = false
          continue
        }
        additionalItems.append(contentsOf: items)
        let matches = chargingMatches(
          items: items,
          operatorName: operatorName,
          lookups: lookups,
          resultGroupLookups: resultGroupLookups,
          resultGroup: resultGroup
        )
        if let operatorMatch = bestOperatorScopedMatch(in: matches) {
          return remember(operatorMatch.item)
        }
        naturalLanguageResultGroupMatches.append(
          contentsOf: matches.filter(\.isResultGroupMatch)
        )
        naturalLanguageKnownCatalogAliasMatches.append(
          contentsOf: matches.filter(\.isKnownCatalogAliasMatch)
        )
      }
    }

    if let identifier =
      AppleChargingPlaceMatchPolicy
      .naturalLanguageFallbackPlaceIdentifier(
        categoryMatches: categoryResultGroupMatches.map(\.match),
        naturalLanguageMatches: naturalLanguageResultGroupMatches.map(\.match),
        categoryPassComplete: categoryPassComplete,
        naturalLanguagePassComplete: naturalLanguagePassComplete
      ),
      let resultGroupMatch = bestResultGroupMatch(
        withStablePlaceIdentifier: identifier,
        in: categoryResultGroupMatches + naturalLanguageResultGroupMatches
      )
    {
      return remember(resultGroupMatch.item)
    }

    if
      let identifier =
        AppleChargingPlaceMatchPolicy
        .corroboratedKnownCatalogAliasPlaceIdentifier(
          categoryMatches: categoryKnownCatalogAliasMatches.map(\.match),
          naturalLanguageMatches: naturalLanguageKnownCatalogAliasMatches.map(\.match),
          categoryPassComplete: categoryPassComplete,
          naturalLanguagePassComplete: naturalLanguagePassComplete
        ),
      let knownCatalogAliasMatch = bestKnownCatalogAliasMatch(
        withStablePlaceIdentifier: identifier,
        in: categoryKnownCatalogAliasMatches + naturalLanguageKnownCatalogAliasMatches
      )
    {
      return remember(knownCatalogAliasMatch.item)
    }
    guard categoryPassComplete && naturalLanguagePassComplete else {
      throw ApplePlaceCheckError.unavailable
    }
    guard let identifier = AppleChargingSiteNavigationPolicy.placeIdentifier(
      categoryPlaces: categoryItems.map(siteNavigationPlace),
      additionalPlaces: additionalItems.map(siteNavigationPlace),
      operatorName: operatorName, resultGroup: resultGroup,
      categoryPassComplete: categoryPassComplete, naturalLanguagePassComplete: naturalLanguagePassComplete
    ), let item = categoryItems.first(where: { $0.identifier?.rawValue == identifier })
    else { return nil }
    return remember(item)
  }

  private func siteNavigationPlace(_ item: MKMapItem) -> AppleChargingSiteNavigationPolicy.Place {
    let coordinate = mapItemLocation(item)?.coordinate
    return .init(
      identifier: item.identifier?.rawValue,
      name: item.name,
      coordinate: coordinate.flatMap { try? Coordinate(latitude: $0.latitude, longitude: $0.longitude) },
      address: mapItemAddress(item),
      isEVCharger: item.pointOfInterestCategory == .evCharger
    )
  }

  func resolveRestaurantPlace(_ foodPOI: FoodPOI) async -> MKMapItem? {
    try? await searchRestaurantItem(for: foodPOI)
  }

  private func searchChargingItems(
    around center: CLLocationCoordinate2D
  ) async throws -> [MKMapItem] {
    let request = MKLocalPointsOfInterestRequest(
      center: center,
      radius: AppleChargingPlaceMatchPolicy.maximumExactAddressDistanceMeters
    )
    request.pointOfInterestFilter = MKPointOfInterestFilter(including: [.evCharger])
    return try await searchItems(using: MKLocalSearch(request: request))
  }

  private func searchChargingItems(
    around center: CLLocationCoordinate2D,
    naturalLanguageQuery: String
  ) async throws -> [MKMapItem] {
    let request = MKLocalSearch.Request()
    request.naturalLanguageQuery = naturalLanguageQuery
    request.region = MKCoordinateRegion(
      center: center,
      latitudinalMeters: AppleChargingPlaceMatchPolicy.maximumExactAddressDistanceMeters * 2,
      longitudinalMeters: AppleChargingPlaceMatchPolicy.maximumExactAddressDistanceMeters * 2
    )
    request.resultTypes = .pointOfInterest
    request.pointOfInterestFilter = MKPointOfInterestFilter(including: [.evCharger])
    return try await searchItems(using: MKLocalSearch(request: request))
  }

  private func searchItems(using search: MKLocalSearch) async throws -> [MKMapItem] {
    try Task.checkCancellation()
    let items = try await measurement.perform(.placeLookup) {
      do {
        return try await performSearch(search)
      } catch {
        try Task.checkCancellation()
        let mapError = error as NSError
        if mapError.domain == MKErrorDomain,
          mapError.code == MKError.Code.placemarkNotFound.rawValue
        {
          return []
        }
        throw error
      }
    }
    try Task.checkCancellation()
    return items
  }

  private func chargingSearchCenters(
    around park: ChargingPark,
    lookups: [LookupTarget],
    resultGroupCoordinates: [Coordinate]
  ) -> [CLLocationCoordinate2D] {
    AppleChargingPlaceSearchCenterPolicy.centers(
      parkNavigationCoordinate: park.navigationCoordinate,
      operatorCoordinates: lookups.map(\.coordinate),
      resultGroupCoordinates: resultGroupCoordinates
    ).map {
      CLLocationCoordinate2D(
        latitude: $0.latitude,
        longitude: $0.longitude
      )
    }
  }

  private func chargingPlaceCacheKey(
    park: ChargingPark,
    resultGroup: AppleChargingPlaceResultGroup,
    operatorName: String,
    lookups: [LookupTarget]
  ) -> String {
    // Length-prefix fields so names and partial addresses cannot shift boundaries.
    // Keep each address paired with its own identifier and coordinates.
    func fields(_ values: [String]) -> String {
      values.map { "\($0.utf8.count):\($0)" }.joined()
    }
    func evidence(_ target: LookupTarget) -> String {
      fields([
        target.id?.uuidString ?? "", target.operatorName, coordinateSignature(target.coordinate),
        AppleChargingPlaceLookupScope.addressEvidenceSignature(target.address),
      ])
    }
    let operators = park.operatorChargingPoints.map {
      fields([$0.name, String($0.chargingPointCount)])
    }
    return fields([
      "charger-v1", park.id.uuidString, park.name,
      coordinateSignature(park.coordinate), coordinateSignature(park.navigationCoordinate),
      park.oppositeServiceAreaCoordinate.map(coordinateSignature) ?? "",
      String(park.maximumPower.value), String(park.chargingPointCount), fields(operators.sorted()),
      resultGroup.id, String(describing: resultGroup.kind), operatorName,
      fields(lookups.map(evidence).sorted()),
      fields(resultGroup.evidenceLocations.map { evidence(LookupTarget($0)) }.sorted()),
      fields(resultGroup.operatorsInMultipleParks.sorted()),
      fields(resultGroup.searchCoordinates.map(coordinateSignature).sorted()),
      resultGroup.restaurantCoordinate.map(coordinateSignature) ?? "",
    ])
  }

  private func coordinateSignature(_ coordinate: Coordinate) -> String {
    "\(coordinate.latitude),\(coordinate.longitude)"
  }

  private func searchRestaurantItem(for foodPOI: FoodPOI) async throws -> MKMapItem? {
    let center = CLLocationCoordinate2D(
      latitude: foodPOI.coordinate.latitude,
      longitude: foodPOI.coordinate.longitude
    )
    let request = MKLocalSearch.Request()
    request.naturalLanguageQuery = foodPOI.name
    request.region = MKCoordinateRegion(
      center: center,
      latitudinalMeters: 400,
      longitudinalMeters: 400
    )
    request.resultTypes = .pointOfInterest
    request.pointOfInterestFilter = MKPointOfInterestFilter(including: [.restaurant])
    let expectedName = normalized(foodPOI.name)
    return try await searchItems(using: MKLocalSearch(request: request))
      .compactMap { item -> (item: MKMapItem, distance: CLLocationDistance)? in
        guard let itemLocation = mapItemLocation(item) else {
          return nil
        }
        let distance = itemLocation.distance(
          from: CLLocation(
            latitude: foodPOI.coordinate.latitude,
            longitude: foodPOI.coordinate.longitude
          ))
        let itemName = normalized(item.name ?? "")
        guard !itemName.isEmpty,
          distance <= maximumRestaurantMatchDistance,
          itemName.contains(expectedName) || expectedName.contains(itemName)
        else {
          return nil
        }
        return (item, distance)
      }
      .min { $0.distance < $1.distance }?
      .item
  }

  private func operatorScopedEvidence(
    item: MKMapItem,
    lookup: LookupTarget
  ) -> (distance: CLLocationDistance, hasExactAddressMatch: Bool)? {
    guard let itemLocation = mapItemLocation(item) else {
      return nil
    }
    let distance = itemLocation.distance(
      from: CLLocation(
        latitude: lookup.coordinate.latitude,
        longitude: lookup.coordinate.longitude
      ))
    return (
      distance: distance,
      hasExactAddressMatch: addressMatches(item: item, lookup: lookup)
    )
  }

  private func chargingMatches(
    items: [MKMapItem],
    operatorName: String,
    lookups: [LookupTarget],
    resultGroupLookups: [LookupTarget],
    resultGroup: AppleChargingPlaceResultGroup
  ) -> [ChargingItemMatch] {
    let requestedOperatorKey = AppleChargingOperatorCatalog.operatorKey(operatorName)
    return items.compactMap { item -> ChargingItemMatch? in
      let allOperatorEvidence = lookups.compactMap {
        operatorScopedEvidence(item: item, lookup: $0)
      }
      let operatorEvidence =
        allOperatorEvidence
        .filter {
          AppleChargingPlaceMatchPolicy.accepts(
            distanceMeters: $0.distance,
            hasExactAddressMatch: $0.hasExactAddressMatch
          )
        }
        .min { $0.distance < $1.distance }
      let resultGroupDistance = resultGroupLookups.compactMap {
        distance(from: item, to: $0)
      }.min()
      let restaurantDistance = resultGroup.restaurantCoordinate.flatMap {
        distance(from: item, to: $0)
      }
      let match =
        AppleChargingPlaceMatchPolicy.match(
          evidence: AppleChargingPlaceMatchPolicy.Evidence(
            operatorNameMatches: AppleChargingOperatorCatalog.operatorMatches(item.name ?? "", operatorName),
            canonicalOperatorNameMatches:
              AppleChargingPlaceMatchPolicy
              .canonicalOperatorKeysMatch(
                AppleChargingOperatorCatalog.operatorKey(item.name ?? ""),
                requestedOperatorKey
              ),
            operatorScopedDistanceMeters: operatorEvidence?.distance,
            hasExactOperatorAddressMatch: operatorEvidence?.hasExactAddressMatch ?? false,
            isEVCharger: item.pointOfInterestCategory == .evCharger,
            resultGroupDistanceMeters: resultGroupDistance,
            hasOperatorLocalityMatch: AppleChargingPlaceLookupScope.localityMatches(
              mapItemAddress(item),
              referenceAddresses: lookups.map(\.address)
            ),
            restaurantDistanceMeters: restaurantDistance,
            stablePlaceIdentifier: item.identifier?.rawValue
          ),
          resultGroupKind: resultGroup.kind
        )
        ?? AppleChargingPlaceMatchPolicy.knownCatalogAliasMatch(
          evidence: AppleChargingPlaceMatchPolicy.KnownCatalogAliasEvidence(
            operatorNamesAreKnownAliases: AppleChargingOperatorCatalog.isKnownAlias(
              applePlaceName: item.name ?? "",
              requestedOperatorName: operatorName
            ),
            operatorDistanceMeters: allOperatorEvidence.map(\.distance).min(),
            isEVCharger: item.pointOfInterestCategory == .evCharger,
            hasOperatorLocalityMatch: AppleChargingPlaceLookupScope.localityMatches(
              mapItemAddress(item),
              referenceAddresses: lookups.map(\.address)
            ),
            restaurantDistanceMeters: restaurantDistance,
            stablePlaceIdentifier: item.identifier?.rawValue
          ),
          resultGroupKind: resultGroup.kind
        )
      guard let match else {
        return nil
      }
      return ChargingItemMatch(item: item, match: match)
    }
  }

  private func bestOperatorScopedMatch(
    in matches: [ChargingItemMatch]
  ) -> ChargingItemMatch? {
    matches.filter(\.isOperatorScopedMatch).min {
      if $0.distance != $1.distance {
        return $0.distance < $1.distance
      }
      return mapItemStableKey($0.item) < mapItemStableKey($1.item)
    }
  }

  private func unambiguousResultGroupMatch(
    in matches: [ChargingItemMatch]
  ) -> ChargingItemMatch? {
    guard
      let identifier = AppleChargingPlaceMatchPolicy.unambiguousResultGroupPlaceIdentifier(
        in: matches.map(\.match)
      )
    else {
      return nil
    }
    return bestResultGroupMatch(
      withStablePlaceIdentifier: identifier,
      in: matches
    )
  }

  private func bestResultGroupMatch(
    withStablePlaceIdentifier identifier: String,
    in matches: [ChargingItemMatch]
  ) -> ChargingItemMatch? {
    matches.filter { $0.stablePlaceIdentifier == identifier }.min {
      if $0.distance != $1.distance {
        return $0.distance < $1.distance
      }
      return mapItemStableKey($0.item) < mapItemStableKey($1.item)
    }
  }

  private func bestKnownCatalogAliasMatch(
    withStablePlaceIdentifier identifier: String,
    in matches: [ChargingItemMatch]
  ) -> ChargingItemMatch? {
    matches.filter {
      $0.isKnownCatalogAliasMatch && $0.stablePlaceIdentifier == identifier
    }.min {
      if $0.distance != $1.distance {
        return $0.distance < $1.distance
      }
      return mapItemStableKey($0.item) < mapItemStableKey($1.item)
    }
  }

  private func distance(
    from item: MKMapItem,
    to lookup: LookupTarget
  ) -> CLLocationDistance? {
    guard let itemLocation = mapItemLocation(item) else {
      return nil
    }
    return itemLocation.distance(
      from: CLLocation(
        latitude: lookup.coordinate.latitude,
        longitude: lookup.coordinate.longitude
      ))
  }

  private func addressMatches(item: MKMapItem, lookup: LookupTarget) -> Bool {
    let appleAddress = normalized(mapItemAddress(item) ?? "")
    guard !appleAddress.isEmpty else {
      return false
    }
    let street = lookup.address.street.map(normalized)
    let houseNumber = lookup.address.houseNumber.map(normalized)
    let addressTokens = Set(appleAddress.split(separator: " ").map(String.init))
    let streetMatches = street.map(appleAddress.contains) ?? false
    let houseNumberMatches = houseNumber.map(addressTokens.contains) ?? false
    let localityMatches = AppleChargingPlaceLookupScope.localityMatches(
      mapItemAddress(item),
      referenceAddresses: [lookup.address]
    )
    return streetMatches && houseNumberMatches && localityMatches
  }

  private func lookupTargets(
    for park: ChargingPark,
    operatorName: String,
    relatedLocations: [ChargingLocationLookup]
  ) -> [LookupTarget] {
    let requestedOperatorKey = AppleChargingOperatorCatalog.operatorKey(operatorName)
    let matchingLookups = relatedLocations.filter {
      AppleChargingOperatorCatalog.operatorKey($0.operatorName) == requestedOperatorKey
    }
    if !matchingLookups.isEmpty {
      return matchingLookups.map {
        LookupTarget(
          id: $0.id,
          operatorName: $0.operatorName,
          coordinate: $0.coordinate,
          address: $0.address
        )
      }
    }
    return [
      LookupTarget(
        id: nil,
        operatorName: operatorName,
        coordinate: park.navigationCoordinate,
        address: ChargingLocationAddress()
      )
    ]
  }

  private func mapItemStableKey(_ item: MKMapItem) -> String {
    let location = mapItemLocation(item)
    return item.identifier?.rawValue
      ?? "\(normalized(item.name ?? "")):\(location?.coordinate.latitude ?? 0):\(location?.coordinate.longitude ?? 0)"
  }

  private func distance(
    from item: MKMapItem,
    to coordinate: Coordinate
  ) -> CLLocationDistance? {
    guard let itemLocation = mapItemLocation(item) else {
      return nil
    }
    return itemLocation.distance(
      from: CLLocation(
        latitude: coordinate.latitude,
        longitude: coordinate.longitude
      ))
  }

  private func normalized(_ value: String) -> String {
    value
      .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
      .lowercased()
      .unicodeScalars
      .map { CharacterSet.alphanumerics.contains($0) ? Character(String($0)) : " " }
      .reduce(into: "") { result, character in
        if character == " ", result.last == " " {
          return
        }
        result.append(character)
      }
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func mapItemLocation(_ item: MKMapItem) -> CLLocation? {
    if #available(iOS 26.0, *) {
      return item.location
    }
    return legacyLocation(item)
  }

  private func mapItemAddress(_ item: MKMapItem) -> String? {
    if #available(iOS 26.0, *) {
      return item.address?.fullAddress
    }
    return legacyAddress(item)
  }

  @available(iOS, introduced: 18.0, obsoleted: 26.0)
  private func legacyLocation(_ item: MKMapItem) -> CLLocation? {
    item.placemark.location
  }

  @available(iOS, introduced: 18.0, obsoleted: 26.0)
  private func legacyAddress(_ item: MKMapItem) -> String? {
    item.placemark.title
  }
}

@MainActor
private final class ApplePlaceSearchCancellation {
  private let cancel: @MainActor () -> Void
  private var timedOut = false

  init(cancel: @escaping @MainActor () -> Void) {
    self.cancel = cancel
  }

  func perform<T>(_ action: @MainActor () async throws -> T) async throws -> T {
    let timeout = Task { @MainActor in
      do {
        try await Task.sleep(for: .seconds(20))
        timedOut = true
        cancel()
      } catch {}
    }
    defer { timeout.cancel() }
    return try await withTaskCancellationHandler {
      try Task.checkCancellation()
      do {
        let result = try await action()
        try Task.checkCancellation()
        guard !timedOut else { throw ApplePlaceCheckError.unavailable }
        return result
      } catch {
        try Task.checkCancellation()
        if timedOut { throw ApplePlaceCheckError.unavailable }
        throw error
      }
    } onCancel: { [cancel] in
      Task { @MainActor in cancel() }
    }
  }
}

enum AppleChargingPlaceLookupScope {
  static func restaurantGroupLocations(
    candidateLocations: [ChargingLocationLookup],
    operatorName: String
  ) -> [ChargingLocationLookup] {
    var seenLocationIDs = Set<UUID>()
    return candidateLocations.filter {
      $0.operatorName == operatorName && seenLocationIDs.insert($0.id).inserted
    }
  }

  static func relatedLocations(
    primaryLocations: [ChargingLocationLookup],
    candidateLocations: [ChargingLocationLookup],
    operatorName: String
  ) -> [ChargingLocationLookup] {
    let primaryOperatorLocations = primaryLocations.filter {
      $0.operatorName == operatorName
    }
    let primaryAddressKeys = Set(
      primaryOperatorLocations.compactMap {
        addressKey($0.address)
      })
    guard !primaryAddressKeys.isEmpty else {
      return primaryOperatorLocations
    }

    var seenLocationIDs = Set<UUID>()
    return
      (primaryOperatorLocations
      + candidateLocations.filter {
        $0.operatorName == operatorName
          && addressKey($0.address).map(primaryAddressKeys.contains) == true
      }).filter {
        seenLocationIDs.insert($0.id).inserted
      }
  }

  static func addressKey(_ address: ChargingLocationAddress) -> String? {
    guard let street = normalized(address.street),
      let houseNumber = normalized(address.houseNumber),
      let postalCode = normalized(address.postalCode),
      let city = normalized(address.city)
    else {
      return nil
    }
    return "\(street)|\(houseNumber)|\(postalCode)|\(city)"
  }

  static func addressEvidenceSignature(_ address: ChargingLocationAddress) -> String {
    [
      normalized(address.street) ?? "-",
      normalized(address.houseNumber) ?? "-",
      normalized(address.postalCode) ?? "-",
      normalized(address.city) ?? "-",
    ].joined(separator: "|")
  }

  static func localityMatches(
    _ candidateAddress: String?,
    referenceAddresses: [ChargingLocationAddress]
  ) -> Bool {
    guard let candidateAddress = normalized(candidateAddress) else {
      return false
    }
    let candidateTokens = Set(candidateAddress.split(separator: " ").map(String.init))
    let paddedCandidateAddress = " \(candidateAddress) "
    return referenceAddresses.contains { address in
      let postalCodeMatches =
        normalized(address.postalCode)
        .map(candidateTokens.contains) ?? false
      let cityMatches =
        normalized(address.city)
        .map { paddedCandidateAddress.contains(" \($0) ") } ?? false
      return postalCodeMatches || cityMatches
    }
  }

  private static func normalized(_ value: String?) -> String? {
    guard let value else {
      return nil
    }
    let result =
      value
      .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
      .lowercased()
      .unicodeScalars
      .map { CharacterSet.alphanumerics.contains($0) ? Character(String($0)) : " " }
      .reduce(into: "") { result, character in
        if character == " ", result.last == " " {
          return
        }
        result.append(character)
      }
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return result.isEmpty ? nil : result
  }
}

private struct LookupTarget {
  let id: UUID?
  let operatorName: String
  let coordinate: Coordinate
  let address: ChargingLocationAddress

  init(
    id: UUID?,
    operatorName: String,
    coordinate: Coordinate,
    address: ChargingLocationAddress
  ) {
    self.id = id
    self.operatorName = operatorName
    self.coordinate = coordinate
    self.address = address
  }

  init(_ lookup: ChargingLocationLookup) {
    self.init(
      id: lookup.id,
      operatorName: lookup.operatorName,
      coordinate: lookup.coordinate,
      address: lookup.address
    )
  }
}

private struct ChargingItemMatch {
  let item: MKMapItem
  let match: AppleChargingPlaceMatchPolicy.Match

  var distance: CLLocationDistance {
    switch match {
    case .operatorScoped(let distance), .resultGroup(let distance, _),
      .knownCatalogAlias(let distance, _):
      return distance
    }
  }

  var isOperatorScopedMatch: Bool {
    if case .operatorScoped = match {
      return true
    }
    return false
  }

  var isResultGroupMatch: Bool {
    if case .resultGroup = match {
      return true
    }
    return false
  }

  var isKnownCatalogAliasMatch: Bool {
    if case .knownCatalogAlias = match {
      return true
    }
    return false
  }

  var stablePlaceIdentifier: String? {
    switch match {
    case .resultGroup(_, let identifier), .knownCatalogAlias(_, let identifier):
      return identifier
    case .operatorScoped:
      return nil
    }
  }
}
