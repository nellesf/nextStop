import XCTest

@testable import NextStopCore

final class AvailabilityTests: XCTestCase {
  func testOptionalVoltageCountsMustFitBothStatusSubsetsWithoutChangingAvailability() throws {
    let valid = Voltage800Counts(total: 3, reported: 2)
    let invalid = [
      Voltage800Counts(total: 0, reported: 0),
      Voltage800Counts(total: 5, reported: 2),
      Voltage800Counts(total: 1, reported: -1),
      Voltage800Counts(total: 1, reported: 2),
      Voltage800Counts(total: 3, reported: 3),
      Voltage800Counts(total: 3, reported: 0),
      Voltage800Counts(total: Int.max, reported: Int.min),
    ]
    for hint in invalid + [valid] {
      let value = try ParkAvailability(
        knownAvailableCount: 1, knownUnavailableCount: 1, unknownCount: 2, totalCount: 4,
        voltage800: hint)
      XCTAssertEqual(value.voltage800, hint == valid ? valid : nil)
      XCTAssertEqual(value.knownAvailableCount, 1)
      XCTAssertEqual(value.knownUnavailableCount, 1)
      XCTAssertEqual(value.unknownCount, 2)
    }
  }

  func testCompletenessRemainsInformational() throws {
    let availability = try ParkAvailability(
      knownAvailableCount: 4,
      knownUnavailableCount: 4,
      unknownCount: 0,
      totalCount: 8
    )

    XCTAssertTrue(availability.isComplete)
  }

  func testInvalidAvailabilityTotalIsRejected() {
    XCTAssertThrowsError(
      try ParkAvailability(
        knownAvailableCount: 2,
        knownUnavailableCount: 2,
        unknownCount: 2,
        totalCount: 8
      )
    ) { error in
      XCTAssertEqual(
        error as? DomainValidationError,
        .availabilityTotalMismatch(expected: 8, actual: 6)
      )
    }
  }
}
