import Foundation
import NextStopCore
import SwiftData

enum ProfilePersistenceError: Error, Equatable {
  case invalidStoredValue(field: String, value: String)
}

@Model
final class StoredProfile {
  @Attribute(.unique) var id: UUID
  var name: String
  var destinationName: String
  var destinationLatitude: Double
  var destinationLongitude: Double
  var destinationApplePlaceIdentifier: String?
  var destinationDisplayAddress: String?
  var distanceRangeRawValue: String
  var minimumChargingPointsRawValue: Int
  // Retained for lightweight compatibility with profiles saved before 2026-08-17.
  var minimumAvailablePointsRawValue: Int?
  // A separate optional column leaves historical filter choices disabled after migration.
  var minimumAvailableChargingPointsRawValue: Int?
  var minimumPowerRawValue: Int
  var foodChainRawValue: String?
  // Profiles from before the operator filter have no value and retain their original mode.
  var nearPreferredOperators: Bool?
  var createdAt: Date
  var updatedAt: Date

  init(profile: UserProfile) {
    id = profile.id
    name = profile.name
    destinationName = profile.destination.displayName
    destinationLatitude = profile.destination.coordinate.latitude
    destinationLongitude = profile.destination.coordinate.longitude
    destinationApplePlaceIdentifier = profile.destination.applePlaceIdentifier
    destinationDisplayAddress = profile.destination.displayAddress
    distanceRangeRawValue = profile.criteria.distanceRange.rawValue
    minimumChargingPointsRawValue = profile.criteria.minimumChargingPoints.rawValue
    minimumAvailablePointsRawValue = nil
    minimumAvailableChargingPointsRawValue = profile.criteria.minimumAvailableChargingPoints?.rawValue
    minimumPowerRawValue = profile.criteria.minimumPower.rawValue
    foodChainRawValue = profile.criteria.foodChain?.rawValue
    nearPreferredOperators = profile.criteria.nearPreferredOperators
    createdAt = profile.createdAt
    updatedAt = profile.updatedAt
  }

  func update(from profile: UserProfile) {
    name = profile.name
    destinationName = profile.destination.displayName
    destinationLatitude = profile.destination.coordinate.latitude
    destinationLongitude = profile.destination.coordinate.longitude
    destinationApplePlaceIdentifier = profile.destination.applePlaceIdentifier
    destinationDisplayAddress = profile.destination.displayAddress
    distanceRangeRawValue = profile.criteria.distanceRange.rawValue
    minimumChargingPointsRawValue = profile.criteria.minimumChargingPoints.rawValue
    minimumAvailablePointsRawValue = nil
    minimumAvailableChargingPointsRawValue = profile.criteria.minimumAvailableChargingPoints?.rawValue
    minimumPowerRawValue = profile.criteria.minimumPower.rawValue
    foodChainRawValue = profile.criteria.foodChain?.rawValue
    nearPreferredOperators = profile.criteria.nearPreferredOperators
    createdAt = profile.createdAt
    updatedAt = profile.updatedAt
  }

  func domainProfile() throws -> UserProfile {
    guard let distanceRange = DistanceRangeOption(rawValue: distanceRangeRawValue) else {
      throw ProfilePersistenceError.invalidStoredValue(
        field: "distanceRange",
        value: distanceRangeRawValue
      )
    }
    guard
      let minimumChargingPoints = MinimumChargingPointsOption(
        rawValue: minimumChargingPointsRawValue
      )
    else {
      throw ProfilePersistenceError.invalidStoredValue(
        field: "minimumChargingPoints",
        value: String(minimumChargingPointsRawValue)
      )
    }
    guard let minimumPower = MinimumPowerOption(rawValue: minimumPowerRawValue) else {
      throw ProfilePersistenceError.invalidStoredValue(
        field: "minimumPower",
        value: String(minimumPowerRawValue)
      )
    }
    let minimumAvailableChargingPoints = try minimumAvailableChargingPointsRawValue.map { raw in
      guard let option = MinimumAvailableChargingPointsOption(rawValue: raw) else {
        throw ProfilePersistenceError.invalidStoredValue(field: "minimumAvailableChargingPoints", value: String(raw))
      }
      return option
    }
    let foodChain = try optionalFoodChain()
    guard nearPreferredOperators != true || foodChain == nil else {
      throw ProfilePersistenceError.invalidStoredValue(field: "nearPreferredOperators", value: "true")
    }
    let coordinate = try Coordinate(
      latitude: destinationLatitude,
      longitude: destinationLongitude
    )
    let destination = try SavedDestination(
      displayName: destinationName,
      coordinate: coordinate,
      applePlaceIdentifier: destinationApplePlaceIdentifier,
      displayAddress: destinationDisplayAddress
    )

    return try UserProfile(
      id: id,
      name: name,
      destination: destination,
      criteria: RideCriteria(
        distanceRange: distanceRange,
        minimumChargingPoints: minimumChargingPoints,
        minimumAvailableChargingPoints: minimumAvailableChargingPoints,
        minimumPower: minimumPower,
        foodChain: foodChain,
        nearPreferredOperators: nearPreferredOperators ?? false
      ),
      createdAt: createdAt,
      updatedAt: updatedAt
    )
  }

  private func optionalFoodChain() throws -> FoodChain? {
    guard let foodChainRawValue else {
      return nil
    }
    guard let value = FoodChain(rawValue: foodChainRawValue) else {
      throw ProfilePersistenceError.invalidStoredValue(
        field: "foodChain",
        value: foodChainRawValue
      )
    }
    return value
  }
}
