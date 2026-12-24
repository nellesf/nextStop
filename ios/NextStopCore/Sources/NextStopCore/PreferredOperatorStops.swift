import Foundation

/// Exact operator names from the power-qualified register rows. Keep this allowlist in
/// sync with the PostGIS candidate preselection. A roaming partner is not an anchor.
enum PreferredChargingOperators {
  static func contains(_ name: String) -> Bool {
    let key = name.utf8.filter { byte in
      (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte)
    }
    switch String(decoding: key, as: UTF8.self).lowercased() {
    case "enbw", "enbwag", "enbwmobility", "enbwmobilityagundcokg",
      "jet", "jetstrom", "jettankstellendeutschlandgmbh",
      "ewego", "ewegogmbh",
      "aralpulse", "bpeuropase",
      "vattenfall", "vattenfallincharge", "vattenfallsmarterlivinggmbh":
      return true
    default:
      return false
    }
  }
}

extension ChargingParkSearchPolicy {
  /// Each member must be directly in range of an anchor. Merge overlapping sets by
  /// park ID, never by growing a new circle around an ordinary neighbouring park.
  func preferredStops(
    from candidates: [EnrichedChargingParkCandidate], criteria: RideCriteria,
    confirmed: Set<String>? = nil, deferCountMinimum: Bool = false,
    verifiedTotals: [UUID: [String: Int]]? = nil
  ) -> [RouteSearchResult] {
    var seen = Set<UUID>()
    let parks = candidates.filter { candidate in
      candidate.distanceFromRoute <= SearchConfiguration.maximumDistanceFromRoute
        && criteria.distanceRange.range.contains(candidate.actualDrivingDistance)
        && candidate.park.maximumPower.value >= criteria.minimumPower.rawValue
        && candidate.park.operatorChargingPoints.contains {
          (confirmed?.contains($0.name) ?? true) && verifiedTotals?[candidate.id]?[$0.name] != 0
        }
        && seen.insert(candidate.id).inserted
    }.sorted {
      if $0.actualDrivingDistance == $1.actualDrivingDistance {
        return $0.id.uuidString < $1.id.uuidString
      }
      return $0.actualDrivingDistance < $1.actualDrivingDistance
    }
    var circles: [(anchor: Int, members: Set<Int>)] = []
    let radius = Double(SearchConfiguration.maximumPreferredOperatorDistance.value)
    for (index, candidate) in parks.enumerated() {
      let park = candidate.park
      let anchorNames = Set(
        park.operatorChargingPoints.map(\.name).filter {
          (confirmed?.contains($0) ?? true) && verifiedTotals?[candidate.id]?[$0] != 0
            && PreferredChargingOperators.contains($0)
        })
      guard !anchorNames.isEmpty else { continue }
      let pins = park.locationLookups.filter { anchorNames.contains($0.operatorName) }
        .map(\.coordinate)
      let centers = pins.isEmpty ? [park.navigationCoordinate] : pins
      var nearby: Set<Int> = [index]
      for (other, neighbour) in parks.enumerated() where other != index {
        let target = neighbour.park.navigationCoordinate
        if centers.contains(where: { Geodesy.distanceMeters(from: $0, to: target) <= radius }) {
          nearby.insert(other)
        }
      }
      circles.append((index, nearby))
    }
    return Self.mergeOverlaps(circles).compactMap { indices -> RouteSearchResult? in
      let members = indices.sorted().map { parks[$0] }
      guard let first = members.first else { return nil }
      let names = Set(members.flatMap(\.park.operatorChargingPoints).map(\.name))
      let result = RouteSearchResult(
        candidate: first, relatedCandidates: Array(members.dropFirst()), matchingFoodPOI: nil,
        eligibleOperatorNames: confirmed.map { names.intersection($0) },
        isPreferredOperatorGroup: true
      ).applyingVerifiedTotals(verifiedTotals ?? [:])
      let requiredCount = max(
        criteria.minimumChargingPoints.rawValue,
        criteria.minimumAvailableChargingPoints?.rawValue ?? 0)
      return deferCountMinimum || result.chargingPointCount >= requiredCount ? result : nil
    }.sorted(by: Self.precedes)
  }

  /// All circles in one result must share at least one actual park. Otherwise
  /// a sequence of adjacent sites could create a single stop many kilometres long.
  /// Each anchor stays with its circle. Resolve shared alternatives in driving order.
  private static func mergeOverlaps(_ circles: [(anchor: Int, members: Set<Int>)]) -> [Set<Int>] {
    var groups: [(anchors: Set<Int>, members: Set<Int>, common: Set<Int>)] = []
    for circle in circles {
      if let index = groups.firstIndex(where: { !$0.common.isDisjoint(with: circle.members) }) {
        groups[index].anchors.insert(circle.anchor)
        groups[index].members.formUnion(circle.members)
        groups[index].common.formIntersection(circle.members)
      } else {
        groups.append(([circle.anchor], circle.members, circle.members))
      }
    }
    var assigned = Set(circles.map(\.anchor))
    return groups.map { group in
      let alternatives = group.members.subtracting(assigned)
      assigned.formUnion(alternatives)
      return group.anchors.union(alternatives)
    }
  }

  /// A rejected anchor can remove a whole neighbourhood or split an overlap.
  /// The app confirms reduced groups again using just the surviving parks.
  public func confirmedPreferredStops(
    in group: RouteSearchResult, operatorNames: Set<String>, criteria: RideCriteria,
    deferCountMinimum: Bool = false
  ) -> [RouteSearchResult] {
    preferredStops(
      from: group.candidates, criteria: criteria,
      confirmed: operatorNames.intersection(
        group.eligibleOperatorNames ?? Set(group.operatorChargingPoints.map(\.name))),
      deferCountMinimum: deferCountMinimum, verifiedTotals: group.verifiedTotals)
  }

  /// Check one combined threshold after all member readings have been resolved.
  /// An absent demand response leaves only that member's eligible EVSEs unknown.
  public func meetsPreferredStopMinimum(
    _ group: RouteSearchResult, criteria: RideCriteria,
    availability: [UUID: ParkAvailability]?, now: Date
  ) -> Bool {
    guard let minimum = criteria.minimumAvailableChargingPoints else { return true }
    var possible = 0
    for member in group.candidates {
      let count = member.park.operatorChargingPoints.reduce(0) { count, row in
        count
          + ((group.eligibleOperatorNames?.contains(row.name) ?? true)
            ? group.chargingPointCount(for: row, in: member.id) : 0)
      }
      let reading = availability == nil ? member.park.availability : availability?[member.id]
      if let reading, reading.isCurrent(at: now),
        availability == nil || reading.totalCount == count
      {
        possible += min(count, reading.knownAvailableCount + reading.unknownCount)
      } else {
        possible += count
      }
    }
    return possible >= minimum.rawValue
  }
}
