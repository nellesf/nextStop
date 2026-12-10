import Foundation
import NextStopCore

enum LocalizedFormat {
  static func availability(
    _ availability: ParkAvailability,
    showAllUnknown: Bool,
    isLoading: Bool = false,
    locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "EVSE availability") }
  ) -> String? {
    guard availability.totalCount > 0 else { return nil }
    if availability.unknownCount == availability.totalCount {
      if isLoading { return localize("ride.result.availability.loading") }
      if !showAllUnknown { return nil }
    }
    let available = Int64(availability.knownAvailableCount)
    let summary: String
    if availability.isComplete {
      summary = String(format: localize("ride.result.availability.complete.format"), locale: locale, available)
    } else if isLoading {
      summary = String(format: localize("ride.result.availability.updating.format"), locale: locale, available)
    } else {
      summary = String(format: localize("ride.result.availability.partial.format"), locale: locale,
        available, Int64(availability.unknownCount))
    }
    guard let staleReport = availability.staleReportAt else { return summary }
    let timestamp = staleReport.formatted(Date.FormatStyle(date: .numeric, time: .shortened, locale: locale))
    return String(format: localize("ride.result.availability.stale.format"), locale: locale, summary, timestamp)
  }

  static func kilowatts(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString("unit.kilowatts.format", comment: "Power in kilowatts"),
      Int64(value)
    )
  }

  static func minimumKilowatts(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "unit.minimum_kilowatts.format",
        comment: "Minimum charging power or higher"
      ),
      Int64(value)
    )
  }

  static func minimumCount(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString("unit.minimum_count.format", comment: "Minimum number of charging points"),
      Int64(value)
    )
  }

  static func chargingPoints(_ value: Int) -> String {
    let key = value == 1 ? "unit.charging_points.one" : "unit.charging_points.other"
    return String.localizedStringWithFormat(
      NSLocalizedString(key, comment: "Number of charging points"),
      Int64(value)
    )
  }

  static func kilometers(_ meters: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString("unit.kilometers.format", comment: "Distance in rounded kilometers"),
      Int64((meters + 500) / 1_000)
    )
  }

  static func powerOptionCount(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "profile.minimum_power.option_count.format",
        comment: "Number of selectable charging power levels"
      ),
      Int64(value)
    )
  }

  static func maximumRouteCorridor(_ meters: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "profile.route_corridor.info.format",
        comment: "Fixed maximum route corridor in rounded kilometers"
      ),
      Int64((meters + 500) / 1_000)
    )
  }

  static func maximumFoodDistance(_ meters: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "profile.food_distance.info.format",
        comment: "Fixed maximum distance from a restaurant to a charging park"
      ),
      Int64(meters)
    )
  }

  static func direction(to destination: String) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "ride.results.direction.format",
        comment: "Destination direction shown above iPhone search results"
      ),
      destination
    )
  }

  static func resultCount(_ value: Int) -> String {
    let key = value == 1 ? "ride.results.count.one" : "ride.results.count.other"
    return String.localizedStringWithFormat(
      NSLocalizedString(key, comment: "Number of iPhone search results"),
      Int64(value)
    )
  }

  static func drivingDistanceToStop(_ meters: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "ride.result.driving_distance_to_stop.format",
        comment: "Actual driving distance to a charging stop"
      ),
      Int64((meters + 500) / 1_000)
    )
  }

  static func matchingChargingPoints(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "ride.result.matching_charging_points.format",
        comment: "Number of charging points matching the selected minimum power"
      ),
      Int64(value)
    )
  }

  static func resultRank(_ value: Int) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "ride.result.rank.accessibility.format",
        comment: "Accessible ordinal label for one search result"
      ),
      Int64(value)
    )
  }

  static func metersToPlace(_ meters: Int, placeName: String) -> String {
    String.localizedStringWithFormat(
      NSLocalizedString(
        "unit.meters_to_place.format",
        comment: "Straight-line distance from a charging location to a nearby place"
      ),
      Int64(meters),
      placeName
    )
  }
}
