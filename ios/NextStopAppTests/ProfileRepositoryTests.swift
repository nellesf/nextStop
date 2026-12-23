import CryptoKit
import Foundation
import NextStopCore
import SwiftData
import XCTest

@testable import NextStopApp

@MainActor
final class ProfileRepositoryTests: XCTestCase {
  func testSwiftDataRepositoryCreatesUpdatesAndDeletesProfile() throws {
    let (container, repository) = try makeRepository()
    defer { withExtendedLifetime(container) {} }
    let profileID = UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!
    let firstTimestamp = Date(timeIntervalSince1970: 1_700_000_000)
    let original = try makeProfile(
      id: profileID,
      name: "Original",
      timestamp: firstTimestamp
    )

    try repository.save(original)
    XCTAssertEqual(try repository.fetchProfiles(), [original])

    let updated = try UserProfile(
      id: profileID,
      name: "Updated",
      destination: original.destination,
      criteria: RideCriteria(
        distanceRange: .kilometers100To150,
        minimumChargingPoints: .eight,
        minimumAvailableChargingPoints: .two,
        minimumPower: .oneHundredFifty,
        foodChain: .mcdonalds
      ),
      createdAt: firstTimestamp,
      updatedAt: firstTimestamp.addingTimeInterval(60)
    )
    try repository.save(updated)

    XCTAssertEqual(try repository.fetchProfiles(), [updated])

    let withoutRestaurant = try UserProfile(
      id: profileID,
      name: "Updated",
      destination: original.destination,
      criteria: RideCriteria(
        distanceRange: updated.criteria.distanceRange,
        minimumChargingPoints: updated.criteria.minimumChargingPoints,
        minimumPower: updated.criteria.minimumPower,
        foodChain: nil
      ),
      createdAt: firstTimestamp,
      updatedAt: firstTimestamp.addingTimeInterval(120)
    )
    try repository.save(withoutRestaurant)

    XCTAssertEqual(try repository.fetchProfiles(), [withoutRestaurant])

    try repository.delete(id: profileID)
    XCTAssertTrue(try repository.fetchProfiles().isEmpty)
  }

  func testInMemoryRepositorySortsMostRecentlyUpdatedFirst() throws {
    let older = try makeProfile(
      id: UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!,
      name: "Older",
      timestamp: Date(timeIntervalSince1970: 1_700_000_000)
    )
    let newer = try makeProfile(
      id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
      name: "Newer",
      timestamp: Date(timeIntervalSince1970: 1_700_000_060)
    )
    let repository = InMemoryProfileRepository(profiles: [older, newer])

    XCTAssertEqual(repository.fetchProfiles().map(\.id), [newer.id, older.id])
  }

  func testPreferredOperatorSelectionSurvivesSavingAndSwitchingBackToRestaurant() throws {
    let (container, repository) = try makeRepository()
    defer { withExtendedLifetime(container) {} }
    var profile = try makeProfile(id: UUID(), name: "A8", timestamp: Date())
    profile.criteria.nearPreferredOperators = true
    profile.criteria.distanceRange = .kilometers50To150
    profile.criteria.minimumAvailableChargingPoints = .four
    try repository.save(profile)
    XCTAssertEqual(try repository.fetchProfiles(), [profile])

    profile.criteria.foodChain = .mcdonalds
    try repository.save(profile)
    XCTAssertFalse(profile.criteria.nearPreferredOperators)
    XCTAssertEqual(try repository.fetchProfiles(), [profile])

    profile.criteria.nearPreferredOperators = true
    try repository.save(profile)
    XCTAssertNil(profile.criteria.foodChain)
    XCTAssertEqual(try repository.fetchProfiles(), [profile])
  }

  func testLegacyRestaurantProfileKeepsItsChainWithoutAnOperatorSelection() throws {
    var profile = try makeProfile(id: UUID(), name: "A9", timestamp: Date())
    profile.criteria.foodChain = .mcdonalds
    let stored = StoredProfile(profile: profile)
    stored.nearPreferredOperators = nil
    XCTAssertEqual(try stored.domainProfile(), profile)

    stored.nearPreferredOperators = true
    XCTAssertThrowsError(try stored.domainProfile())
  }

  func testLegacyAvailabilityValueIsIgnoredWhenLoadingAProfile() throws {
    let (container, repository) = try makeRepository()
    let profile = try makeProfile(
      id: UUID(uuidString: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")!,
      name: "Legacy",
      timestamp: Date(timeIntervalSince1970: 1_700_000_000)
    )
    let stored = StoredProfile(profile: profile)
    stored.minimumAvailablePointsRawValue = 2
    container.mainContext.insert(stored)
    try container.mainContext.save()

    XCTAssertEqual(try repository.fetchProfiles(), [profile])
  }

  private func makeRepository() throws -> (ModelContainer, SwiftDataProfileRepository) {
    let schema = Schema([StoredProfile.self])
    let configuration = ModelConfiguration(
      "ProfileRepositoryTests-\(UUID().uuidString)",
      schema: schema,
      isStoredInMemoryOnly: true
    )
    let container = try ModelContainer(for: schema, configurations: [configuration])
    let repository = SwiftDataProfileRepository(modelContext: container.mainContext)
    return (container, repository)
  }

  private func makeProfile(id: UUID, name: String, timestamp: Date) throws -> UserProfile {
    try UserProfile(
      id: id,
      name: name,
      destination: SavedDestination(
        displayName: "Hamburg",
        coordinate: Coordinate(latitude: 53.5511, longitude: 9.9937),
        applePlaceIdentifier: "hamburg",
        displayAddress: "Hamburg, Deutschland"
      ),
      criteria: SearchConfiguration.defaultCriteria,
      createdAt: timestamp,
      updatedAt: timestamp
    )
  }
}

@MainActor
final class LocalChargingPlaceIDTests: XCTestCase {
  private let first = "I7E598728CF9F41B5"
  private let second = "I2FC306F736AB30C7"
  private let key = "operator|register-location|48.74866|11.47034"
  private let root = FileManager.default.temporaryDirectory.appendingPathComponent(
    UUID().uuidString, isDirectory: true)

  func testPhoneAndCarPlayShareChangesAcrossSearchesAndRestarts() {
    defer { try? FileManager.default.removeItem(at: root) }
    let phone = LocalChargingPlaceIDs(directory: root)
    let car = LocalChargingPlaceIDs(directory: root)
    XCTAssertNil(car.value(for: key))
    phone.set(first, for: key)
    XCTAssertEqual(car.value(for: key), first)
    XCTAssertNil(car.value(for: key + "|moved"))
    car.set(second, for: "other")
    XCTAssertEqual(phone.value(for: "other"), second)
    XCTAssertEqual(LocalChargingPlaceIDs(directory: root).value(for: key), first)
    car.set(second, for: key)
    XCTAssertEqual(phone.value(for: key), second)
    phone.set(nil, for: key)
    XCTAssertNil(car.value(for: key))
    XCTAssertNil(LocalChargingPlaceIDs(directory: root).value(for: key))
    XCTAssertEqual(car.value(for: "other"), second)
  }

  func testOnlyPositiveIDsAreWrittenWithHashedKeysOutsideBackups() throws {
    defer { try? FileManager.default.removeItem(at: root) }
    let store = LocalChargingPlaceIDs(directory: root)
    store.set(nil, for: key)
    store.set(first, for: "")
    for invalid in ["", " ", "I\n123", String(repeating: "A", count: 129)] {
      store.set(invalid, for: key)
    }
    XCTAssertNil(store.value(for: key))
    XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    store.set(first, for: key)
    let folder = root.appendingPathComponent("ChargingPlaceIDs-v1", isDirectory: true)
    let files = try FileManager.default.contentsOfDirectory(
      at: folder, includingPropertiesForKeys: nil)
    let file = try XCTUnwrap(files.first)
    XCTAssertEqual(files.count, 1)
    XCTAssertEqual(
      file.lastPathComponent,
      SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined())
    XCTAssertNil(try Data(contentsOf: file).range(of: Data(key.utf8)))
    for url in [folder, file] {
      XCTAssertEqual(
        try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }
  }

  func testDamagedRecordAndUnavailableDirectoryCanRecover() throws {
    defer { try? FileManager.default.removeItem(at: root) }
    let store = LocalChargingPlaceIDs(directory: root)
    try Data().write(to: root)
    store.set(first, for: key)
    XCTAssertNil(store.value(for: key))
    try FileManager.default.removeItem(at: root)
    store.set(first, for: key)
    XCTAssertEqual(store.value(for: key), first)
    let folder = root.appendingPathComponent("ChargingPlaceIDs-v1", isDirectory: true)
    let file = try XCTUnwrap(
      FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
    var changed = try Data(contentsOf: file)
    changed[1] ^= 1
    try changed.write(to: file)
    XCTAssertNil(store.value(for: key))
    try Data(repeating: 65, count: 4096).write(to: file)
    XCTAssertNil(store.value(for: key))
    store.set(second, for: key)
    XCTAssertEqual(store.value(for: key), second)
  }
}
