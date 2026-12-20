import Foundation
import NextStopCore
import XCTest

@testable import NextStopApp

final class ProfileFormStateTests: XCTestCase {
  func testNewProfileUsesCentralDefaultCriteria() {
    let state = ProfileFormState()

    XCTAssertNil(state.minimumAvailableChargingPoints)
    XCTAssertEqual(state.distanceRange, SearchConfiguration.defaultCriteria.distanceRange)
    XCTAssertEqual(
      state.minimumChargingPoints,
      SearchConfiguration.defaultCriteria.minimumChargingPoints
    )
    XCTAssertEqual(state.minimumPower, SearchConfiguration.defaultCriteria.minimumPower)
    XCTAssertEqual(state.stopMode, .allParks)
    XCTAssertEqual(state.foodChain, SearchConfiguration.defaultCriteria.foodChain)
  }

  func testProfileRequiresNameBeforeDestination() {
    let state = ProfileFormState()

    XCTAssertThrowsError(try state.makeProfile(now: Date())) { error in
      XCTAssertEqual(error as? ProfileFormValidationError, .nameRequired)
    }
  }

  func testProfileRequiresDestination() {
    var state = ProfileFormState()
    state.name = "Home"

    XCTAssertThrowsError(try state.makeProfile(now: Date())) { error in
      XCTAssertEqual(error as? ProfileFormValidationError, .destinationRequired)
    }
  }

  func testUpdatingProfilePreservesIdentityAndCreationDate() throws {
    let profileID = UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!
    let createdAt = Date(timeIntervalSince1970: 1_700_000_000)
    let profile = try UserProfile(
      id: profileID,
      name: "Work",
      destination: makeDestination(name: "Hamburg"),
      criteria: SearchConfiguration.defaultCriteria,
      createdAt: createdAt,
      updatedAt: createdAt
    )
    var state = ProfileFormState(profile: profile)
    state.name = "Work updated"
    let updatedAt = createdAt.addingTimeInterval(60)

    let updatedProfile = try state.makeProfile(now: updatedAt)

    XCTAssertEqual(updatedProfile.id, profileID)
    XCTAssertEqual(updatedProfile.createdAt, createdAt)
    XCTAssertEqual(updatedProfile.updatedAt, updatedAt)
    XCTAssertEqual(updatedProfile.name, "Work updated")
  }

  func testNewProfileTrimsNameAndUsesInjectedIdentity() throws {
    let profileID = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
    let now = Date(timeIntervalSince1970: 1_700_000_000)
    var state = ProfileFormState()
    state.name = "  Weekend  "
    state.destination = try makeDestination(name: "Berlin")

    let profile = try state.makeProfile(now: now, newID: profileID)

    XCTAssertEqual(profile.id, profileID)
    XCTAssertEqual(profile.name, "Weekend")
    XCTAssertEqual(profile.createdAt, now)
    XCTAssertEqual(profile.updatedAt, now)
  }

  func testExistingProfileLoadsAndPersistsDestinationAndEveryCriterion() throws {
    let timestamp = Date(timeIntervalSince1970: 1_700_000_000)
    let destination = try SavedDestination(
      displayName: "Berlin",
      coordinate: Coordinate(latitude: 52.5200, longitude: 13.4050),
      applePlaceIdentifier: "berlin-place",
      displayAddress: "Berlin, Deutschland"
    )
    let criteria = RideCriteria(
      distanceRange: .kilometers100To150,
      minimumChargingPoints: .sixteen,
      minimumAvailableChargingPoints: .four,
      minimumPower: .threeHundred,
      foodChain: .burgerKing
    )
    let profile = try UserProfile(
      name: "Langstrecke",
      destination: destination,
      criteria: criteria,
      createdAt: timestamp,
      updatedAt: timestamp
    )

    var state = ProfileFormState(profile: profile)
    let savedProfile = try state.makeProfile(now: timestamp.addingTimeInterval(60))

    XCTAssertEqual(state.destination, destination)
    XCTAssertEqual(state.distanceRange, criteria.distanceRange)
    XCTAssertEqual(state.minimumChargingPoints, criteria.minimumChargingPoints)
    XCTAssertEqual(state.minimumAvailableChargingPoints, .four)
    XCTAssertEqual(state.minimumPower, criteria.minimumPower)
    XCTAssertEqual(state.stopMode, .restaurant)
    XCTAssertEqual(state.foodChain, criteria.foodChain)
    XCTAssertEqual(savedProfile.destination, destination)
    XCTAssertEqual(savedProfile.criteria, criteria)
    state.minimumAvailableChargingPoints = nil
    XCTAssertNil(try state.makeProfile(now: timestamp).criteria.minimumAvailableChargingPoints)
    XCTAssertEqual(state.minimumChargingPoints, .sixteen)
  }

  func testRestaurantModeRequiresAChainBeforeSaving() throws {
    var state = ProfileFormState()
    state.name = "Pause"
    state.destination = try makeDestination(name: "München")
    state.stopMode = .restaurant

    XCTAssertThrowsError(try state.makeProfile(now: Date())) { error in
      XCTAssertEqual(error as? ProfileFormValidationError, .restaurantChainRequired)
    }
  }

  func testDisabledRestaurantModePersistsNoChain() throws {
    var state = ProfileFormState()
    state.name = "Ohne Pause"
    state.destination = try makeDestination(name: "Köln")
    state.foodChain = .subway
    state.stopMode = .allParks

    let profile = try state.makeProfile(now: Date())

    XCTAssertNil(profile.criteria.foodChain)
    XCTAssertFalse(profile.criteria.nearPreferredOperators)
  }

  func testPreferredOperatorsReplaceRestaurantWithoutChangingOtherCriteria() throws {
    var state = ProfileFormState()
    state.name = "A8"
    state.destination = try makeDestination(name: "Mönchengladbach")
    state.minimumPower = .threeHundred
    state.minimumAvailableChargingPoints = .two
    state.stopMode = .restaurant
    state.foodChain = .mcdonalds

    state.stopMode = .preferredOperators
    let profile = try state.makeProfile(now: Date())
    XCTAssertTrue(profile.criteria.nearPreferredOperators)
    XCTAssertNil(profile.criteria.foodChain)
    XCTAssertEqual(profile.criteria.minimumAvailableChargingPoints, .two)
    XCTAssertEqual(profile.criteria.minimumPower, .threeHundred)

    var reopened = ProfileFormState(profile: profile)
    XCTAssertEqual(reopened.stopMode, .preferredOperators)
    XCTAssertNil(reopened.foodChain)
    XCTAssertEqual(try reopened.makeProfile(now: Date()).criteria, profile.criteria)
    reopened.stopMode = .allParks
    XCTAssertFalse(try reopened.makeProfile(now: Date()).criteria.nearPreferredOperators)
  }

  func testRestaurantModeRestoresSelectionWithinTheSameEditSession() throws {
    var state = ProfileFormState()
    state.name = "Kaffeepause"
    state.destination = try makeDestination(name: "Berlin")
    state.stopMode = .restaurant
    state.foodChain = .burgerKing

    state.stopMode = .preferredOperators
    XCTAssertEqual(state.foodChain, .burgerKing)

    state.stopMode = .restaurant
    let profile = try state.makeProfile(now: Date())

    XCTAssertEqual(profile.criteria.foodChain, .burgerKing)
    XCTAssertFalse(profile.criteria.nearPreferredOperators)
  }

  func testChargingPointNavigationUsesOnlyConfiguredOptionsAndStopsAtBounds() {
    var state = ProfileFormState()

    state.minimumChargingPoints = .two
    state.selectPreviousMinimumChargingPoints()
    XCTAssertEqual(state.minimumChargingPoints, .two)

    state.selectNextMinimumChargingPoints()
    XCTAssertEqual(state.minimumChargingPoints, .four)

    state.minimumChargingPoints = .twelve
    state.selectNextMinimumChargingPoints()
    XCTAssertEqual(state.minimumChargingPoints, .sixteen)

    state.selectPreviousMinimumChargingPoints()
    XCTAssertEqual(state.minimumChargingPoints, .twelve)

    state.minimumChargingPoints = .twenty
    state.selectNextMinimumChargingPoints()
    XCTAssertEqual(state.minimumChargingPoints, .twenty)
  }

  private func makeDestination(name: String) throws -> SavedDestination {
    try SavedDestination(
      displayName: name,
      coordinate: Coordinate(latitude: 53.5511, longitude: 9.9937)
    )
  }
}
