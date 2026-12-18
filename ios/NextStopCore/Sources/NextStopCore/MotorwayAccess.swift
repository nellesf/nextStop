import Foundation

/// Local right-hand traffic check for a marked German motorway service area.
/// Neither the other side of a pair nor the route's overall bearing is needed.
public enum MotorwayAccess {
  public enum Decision: Equatable, Sendable {
    case eligible, opposite, uncertain
  }

  /// A through-road needs a clear lateral offset and a consistent heading on
  /// both sides of the stop. A nearby second passage makes that inference unsafe.
  public static func decision(for target: Coordinate, along route: RoutePolyline) -> Decision {
    let road = Track(route, centeredOn: target)
    guard let hit = road.nearest(to: .zero),
      clearOffsetMeters.contains(hit.point.length),
      hit.segment.length <= maximumSampleGapMeters,
      !road.segments.contains(where: {
        let other = $0.project(.zero)
        return other.point.length <= passageRadiusMeters
          && abs(other.progress - hit.progress) > passageRadiusMeters
      }),
      let before = road.point(at: hit.progress - headingWindowMeters),
      let after = road.point(at: hit.progress + headingWindowMeters)
    else { return .uncertain }

    let incoming = hit.point - before
    let outgoing = after - hit.point
    guard incoming.dot(outgoing) >= minimumAlignment * headingWindowMeters * headingWindowMeters
    else { return .uncertain }

    // East/north axes, with the stop at the origin. A positive cross product
    // of heading and road position puts the stop to the right of that heading.
    let incomingOffset = incoming.cross(hit.point) / headingWindowMeters
    let outgoingOffset = outgoing.cross(hit.point) / headingWindowMeters
    let minimum = clearOffsetMeters.lowerBound
    if incomingOffset >= minimum && outgoingOffset >= minimum { return .eligible }
    if incomingOffset <= -minimum && outgoingOffset <= -minimum { return .opposite }
    return .uncertain
  }

  /// For ambiguous pins use the existing driving-distance route. Before the
  /// exit, it must share a stretch of the directed approach on the main route.
  public static func confirmsApproach(
    to target: Coordinate, along route: RoutePolyline, via access: RoutePolyline
  ) -> Bool {
    let road = Track(route, centeredOn: target)
    let drive = Track(access, centeredOn: target)
    guard let end = drive.segments.last, end.end.length <= arrivalRadiusMeters,
      let hit = road.nearest(to: .zero), hit.point.length <= passageRadiusMeters
    else { return false }

    for remaining in approachSamplesMeters {
      guard let near = drive.point(at: end.finish - remaining),
        let far = drive.point(at: end.finish - remaining - sharedLengthMeters),
        let later = road.nearest(to: near),
        let earlier = road.nearest(to: far),
        (near - later.point).length <= sharedRoadToleranceMeters,
        (far - earlier.point).length <= sharedRoadToleranceMeters,
        later.progress - earlier.progress >= minimumAlignment * sharedLengthMeters,
        later.progress - earlier.progress <= sharedLengthMeters / minimumAlignment
      else { continue }

      let ahead = hit.progress - later.progress
      // Do not accept a small U-turn beyond the pin on the strength of the
      // shared road just before it. Allow the last metres in the parking aisle.
      if let final = drive.point(at: end.finish - arrivalRadiusMeters),
        let projected = road.nearest(to: final),
        (projected.point - final).length <= 2 * sharedRoadToleranceMeters,
        projected.progress - hit.progress > arrivalRadiusMeters / 2
      {
        return false
      }
      return ahead > 0 && ahead <= remaining + arrivalRadiusMeters
        && remaining - ahead <= maximumAccessExcessMeters
    }
    return false
  }

  // Local confidence bounds only. These never determine corridor membership,
  // user-facing driving distances, or grouping of charging locations.
  private static let clearOffsetMeters = 15.0...150.0
  private static let passageRadiusMeters = 300.0
  private static let maximumSampleGapMeters = 3_000.0
  private static let headingWindowMeters = 140.0
  private static let minimumAlignment = 0.8
  private static let arrivalRadiusMeters = 90.0
  private static let approachSamplesMeters = [200.0, 400, 600, 800, 1_000]
  private static let sharedLengthMeters = 150.0
  private static let sharedRoadToleranceMeters = 12.0
  private static let maximumAccessExcessMeters = 350.0
}

private typealias Point = SIMD2<Double>

extension Point {
  fileprivate var length: Double { hypot(x, y) }
  fileprivate func dot(_ other: Point) -> Double { x * other.x + y * other.y }
  fileprivate func cross(_ other: Point) -> Double { x * other.y - y * other.x }
}

private struct Segment {
  let start: Point
  let end: Point
  let progress: Double
  let length: Double

  var finish: Double { progress + length }

  func point(at distance: Double) -> Point {
    start + (end - start) * ((distance - progress) / length)
  }

  func project(_ point: Point) -> Projection {
    let distance = (point - start).dot(end - start) / length
    let at = progress + min(length, max(0, distance))
    return Projection(segment: self, point: self.point(at: at), progress: at)
  }
}

private struct Projection {
  let segment: Segment
  let point: Point
  let progress: Double
}

private struct Track {
  let segments: [Segment]

  init(_ route: RoutePolyline, centeredOn target: Coordinate) {
    // Local east/north metre coordinates for angles and short offsets only.
    let northScale = 111_132.0
    let eastScale = 111_320 * cos(target.latitude * .pi / 180)
    let points = route.coordinates.map {
      Point(
        ($0.longitude - target.longitude) * eastScale, ($0.latitude - target.latitude) * northScale)
    }
    var built = [Segment]()
    built.reserveCapacity(points.count - 1)
    var progress = 0.0
    for (a, b) in zip(points, points.dropFirst()) {
      let length = (b - a).length
      guard length > 0 else { continue }
      built.append(Segment(start: a, end: b, progress: progress, length: length))
      progress += length
    }
    segments = built
  }

  func point(at progress: Double) -> Point? {
    guard progress >= 0 else { return nil }
    return segments.first { $0.finish >= progress }?.point(at: progress)
  }

  func nearest(to point: Point) -> Projection? {
    var nearest: Projection?
    var distance = Double.infinity
    for segment in segments {
      let projected = segment.project(point)
      let separation = (projected.point - point).length
      if separation < distance {
        nearest = projected
        distance = separation
      }
    }
    return nearest
  }
}
