import XCTest

@testable import NextStopCore

final class SearchConfigurationTests: XCTestCase {
  func testAllowedOptionsMatchProductSpecification() {
    XCTAssertEqual(
      DistanceRangeOption.allCases.map(\.range),
      [
        Meters(15_000)...Meters(50_000),
        Meters(50_000)...Meters(100_000),
        Meters(50_000)...Meters(150_000),
        Meters(100_000)...Meters(150_000),
      ]
    )
    XCTAssertEqual(
      MinimumChargingPointsOption.allCases.map(\.rawValue),
      [2, 4, 6, 8, 10, 12, 16, 20]
    )
    XCTAssertEqual(
      MinimumAvailableChargingPointsOption.allCases.map(\.rawValue), [1, 2, 4, 6, 8, 10])
    XCTAssertEqual(
      MinimumPowerOption.allCases.map(\.rawValue),
      [11, 22, 50, 100, 150, 200, 250, 300, 350, 400]
    )
    XCTAssertEqual(
      FoodChain.allCases,
      [.mcdonalds, .burgerKing, .kfc, .subway]
    )
  }

  func testFixedThresholdsAndLimits() {
    XCTAssertEqual(SearchConfiguration.maximumDistanceFromRoute, Meters(5_000))
    XCTAssertEqual(SearchConfiguration.maximumChargingParkClusterDistance, Meters(200))
    XCTAssertEqual(SearchConfiguration.maximumFoodDistance, Meters(500))
    XCTAssertEqual(SearchConfiguration.maximumPreferredOperatorDistance, Meters(500))
    XCTAssertEqual(SearchConfiguration.maximumResultCount, 5)
    XCTAssertEqual(SearchConfiguration.recentDestinationLimit, 20)
  }

  func testLegacyCriteriaDecodeWithAvailabilityFilterOff() throws {
    let legacy = Data(
      #"{"distanceRange":"50_100_km","minimumChargingPoints":4,"minimumAvailablePoints":2,"minimumPower":100}"#
        .utf8)
    let criteria = try JSONDecoder().decode(RideCriteria.self, from: legacy)
    XCTAssertEqual(criteria, SearchConfiguration.defaultCriteria)
  }

  func testApprovedNonProfileDefaults() {
    let defaults = SearchConfiguration.defaultCriteria

    XCTAssertEqual(defaults.distanceRange, .kilometers50To100)
    XCTAssertEqual(defaults.minimumChargingPoints, .four)
    XCTAssertNil(defaults.minimumAvailableChargingPoints)
    XCTAssertEqual(defaults.minimumPower, .oneHundred)
    XCTAssertNil(defaults.foodChain)
    XCTAssertFalse(defaults.nearPreferredOperators)
  }

  func testSearchModesAreExclusiveAndRoundTrip() throws {
    var criteria = SearchConfiguration.defaultCriteria
    criteria.foodChain = .mcdonalds
    criteria.nearPreferredOperators = true
    XCTAssertNil(criteria.foodChain)
    let encoded = try JSONEncoder().encode(criteria)
    XCTAssertEqual(try JSONDecoder().decode(RideCriteria.self, from: encoded), criteria)
    criteria.foodChain = .burgerKing
    XCTAssertFalse(criteria.nearPreferredOperators)
    let invalid = Data(
      #"{"distanceRange":"50_100_km","minimumChargingPoints":4,"minimumPower":100,"foodChain":"mcdonalds","nearPreferredOperators":true}"#
        .utf8)
    XCTAssertThrowsError(try JSONDecoder().decode(RideCriteria.self, from: invalid))
  }
}
