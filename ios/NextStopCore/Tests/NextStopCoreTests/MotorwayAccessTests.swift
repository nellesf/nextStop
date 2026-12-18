import Foundation
import NextStopCore
import XCTest

final class MotorwayAccessTests: XCTestCase {
  func testWidelySeparatedServiceAreasAreEvaluatedIndependentlyInBothDirections() throws {
    let east = try line([(-1_500, 0), (0, 0), (1_500, 0)])
    let west = try RoutePolyline(coordinates: east.coordinates.reversed())
    let north = try point(300, 115)
    let south = try point(-260, -82)
    XCTAssertEqual(MotorwayAccess.decision(for: north, along: east), .opposite)
    XCTAssertEqual(MotorwayAccess.decision(for: south, along: east), .eligible)
    XCTAssertEqual(MotorwayAccess.decision(for: north, along: west), .eligible)
    XCTAssertEqual(MotorwayAccess.decision(for: south, along: west), .opposite)
  }

  func testLocalDirectionSurvivesGentleBendDuplicateVerticesAndDifferentOverallBearing() throws {
    let eastThroughStop = try line([
      (500, -900), (-600, -900), (-600, -40), (0, 0), (0, 0), (500, -20), (500, 900), (-400, 900),
    ])
    XCTAssertEqual(
      try MotorwayAccess.decision(for: point(0, -70), along: eastThroughStop), .eligible)
    XCTAssertEqual(
      try MotorwayAccess.decision(for: point(0, 70), along: eastThroughStop), .opposite)
  }

  func testSmallOffsetsSparseLinesAndInsufficientRoadOnEitherSideRequireApproach() throws {
    let road = try line([(-1_000, 0), (1_000, 0)])
    for pin in try [point(0, 5), point(0, -5), point(-950, 30), point(950, -30), point(0, 220)] {
      XCTAssertEqual(MotorwayAccess.decision(for: pin, along: road), .uncertain)
    }
    let sparse = try line([(-5_000, 0), (5_000, 0)])
    XCTAssertEqual(try MotorwayAccess.decision(for: point(0, -50), along: sparse), .uncertain)
  }

  func testSharpTurnOrSecondNearbyPassageCannotDecideByNearestSegmentAlone() throws {
    let corner = try line([(-1_000, 0), (0, 0), (0, 1_000)])
    let loop = try line([(-1_000, 0), (1_000, 0), (1_000, 70), (-1_000, 70)])
    let pin = try point(30, -50)
    XCTAssertEqual(MotorwayAccess.decision(for: pin, along: corner), .uncertain)
    XCTAssertEqual(MotorwayAccess.decision(for: pin, along: loop), .uncertain)
    let direct = try line([(-1_000, 0), (-250, 0), (30, -50)])
    XCTAssertTrue(MotorwayAccess.confirmsApproach(to: pin, along: loop, via: direct))
  }

  func testNorthboundDriveConfirmsNearCenterlinePinButNotReturnFromNextExit() throws {
    let north = try line([(0, -1_000), (0, 1_000)])
    let pin = try point(4, 0)
    let direct = try line([(0, -1_000), (0, -200), (4, 0)])
    let backtrack = try line([(0, -1_000), (0, 950), (15, 950), (15, 80), (4, 0)])
    let shortReturn = try line([(0, -1_000), (0, 80), (15, 80), (4, 0)])
    XCTAssertEqual(MotorwayAccess.decision(for: pin, along: north), .uncertain)
    XCTAssertTrue(MotorwayAccess.confirmsApproach(to: pin, along: north, via: direct))
    XCTAssertFalse(MotorwayAccess.confirmsApproach(to: pin, along: north, via: backtrack))
    XCTAssertFalse(MotorwayAccess.confirmsApproach(to: pin, along: north, via: shortReturn))
  }

  func testApproachRequiresDirectedOverlapBeforeExitAndArrivalAtPin() throws {
    let east = try line([(-1_400, 0), (1_400, 0)])
    let pin = try point(0, -165)
    let exit = try line([(-1_400, 0), (-350, 0), (-220, -165), (0, -165)])
    let parallel = try line([(-1_400, -60), (-350, -60), (0, -165)])
    let wrongWay = try line([(1_400, 0), (260, 0), (0, -165)])
    let missed = try line([(-1_400, 0), (0, 0)])
    let tooShort = try line([(-100, 0), (0, -165)])
    XCTAssertEqual(MotorwayAccess.decision(for: pin, along: east), .uncertain)
    XCTAssertTrue(MotorwayAccess.confirmsApproach(to: pin, along: east, via: exit))
    for unconfirmed in [parallel, wrongWay, missed, tooShort] {
      XCTAssertFalse(MotorwayAccess.confirmsApproach(to: pin, along: east, via: unconfirmed))
    }
  }

  private func point(_ east: Double, _ north: Double) throws -> Coordinate {
    try Coordinate(latitude: 49 + north / 111_132, longitude: 11 + east / 73_000)
  }

  private func line(_ offsets: [(Double, Double)]) throws -> RoutePolyline {
    try RoutePolyline(coordinates: offsets.map { try point($0.0, $0.1) })
  }
}
