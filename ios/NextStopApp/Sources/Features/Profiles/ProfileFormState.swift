import Foundation
import NextStopCore

enum ChargingStopMode: String, CaseIterable, Sendable {
  case allParks
  case preferredOperators
  case restaurant

  init(_ criteria: RideCriteria) {
    if criteria.nearPreferredOperators {
      self = .preferredOperators
    } else {
      self = criteria.foodChain == nil ? .allParks : .restaurant
    }
  }

  var localizationKey: String {
    switch self {
    case .allParks: "profile.stop.all"
    case .preferredOperators: "profile.stop.preferred"
    case .restaurant: "profile.stop.restaurant"
    }
  }
}

extension RideCriteria {
  var chargingStopLabelKey: String {
    foodChain?.localizationKey ?? ChargingStopMode(self).localizationKey
  }
}

enum ProfileFormValidationError: Error, Equatable, Identifiable {
  case nameRequired
  case destinationRequired
  case restaurantChainRequired

  var id: Self { self }

  var localizationKey: String {
    switch self {
    case .nameRequired:
      "profile.validation.name"
    case .destinationRequired:
      "profile.validation.destination"
    case .restaurantChainRequired:
      "profile.validation.restaurant_chain"
    }
  }
}

struct ProfileFormState: Equatable {
  let profileID: UUID?
  let createdAt: Date?
  var name: String
  var destination: SavedDestination?
  var distanceRange: DistanceRangeOption
  var minimumChargingPoints: MinimumChargingPointsOption
  var minimumAvailableChargingPoints: MinimumAvailableChargingPointsOption?
  var minimumPower: MinimumPowerOption
  var stopMode: ChargingStopMode
  // Keep the chain for switching back during this edit, but only save it in restaurant mode.
  var foodChain: FoodChain?

  init(profile: UserProfile? = nil) {
    profileID = profile?.id
    createdAt = profile?.createdAt
    name = profile?.name ?? ""
    destination = profile?.destination
    let criteria = profile?.criteria ?? SearchConfiguration.defaultCriteria
    distanceRange = criteria.distanceRange
    minimumChargingPoints = criteria.minimumChargingPoints
    minimumAvailableChargingPoints = criteria.minimumAvailableChargingPoints
    minimumPower = criteria.minimumPower
    stopMode = ChargingStopMode(criteria)
    foodChain = criteria.foodChain
  }

  mutating func selectPreviousMinimumChargingPoints() {
    moveMinimumChargingPoints(by: -1)
  }

  mutating func selectNextMinimumChargingPoints() {
    moveMinimumChargingPoints(by: 1)
  }

  func makeProfile(now: Date, newID: UUID = UUID()) throws -> UserProfile {
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedName.isEmpty else {
      throw ProfileFormValidationError.nameRequired
    }
    guard let destination else {
      throw ProfileFormValidationError.destinationRequired
    }
    guard stopMode != .restaurant || foodChain != nil else {
      throw ProfileFormValidationError.restaurantChainRequired
    }

    return try UserProfile(
      id: profileID ?? newID,
      name: trimmedName,
      destination: destination,
      criteria: RideCriteria(
        distanceRange: distanceRange,
        minimumChargingPoints: minimumChargingPoints,
        minimumAvailableChargingPoints: minimumAvailableChargingPoints,
        minimumPower: minimumPower,
        foodChain: stopMode == .restaurant ? foodChain : nil,
        nearPreferredOperators: stopMode == .preferredOperators
      ),
      createdAt: createdAt ?? now,
      updatedAt: now
    )
  }

  private mutating func moveMinimumChargingPoints(by offset: Int) {
    let options = MinimumChargingPointsOption.allCases
    guard let currentIndex = options.firstIndex(of: minimumChargingPoints) else {
      return
    }
    let nextIndex = currentIndex + offset
    guard options.indices.contains(nextIndex) else { return }
    minimumChargingPoints = options[nextIndex]
  }
}
