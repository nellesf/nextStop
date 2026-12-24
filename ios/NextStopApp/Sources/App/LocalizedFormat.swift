import DeveloperToolsSupport
import Foundation
import NextStopCore

/// Personal display note only. Never infer a price from a park, neighbour or roaming match.
struct ChargingTariffNote: Equatable, Sendable {
  let logo: ImageResource
  let price: String
  let label: String

  init?(operatorName: String, locale: Locale, localize: (String) -> String) {
    let key = operatorName.lowercased().filter { !$0.isWhitespace && $0 != "." }
    let euroCentsPerKilowattHour: Int
    let labelFormat: String
    switch key {
    case "aralpulse", "bp", "bpeuropase":
      logo = .aralPulseLogo
      euroCentsPerKilowattHour = 55
      labelFormat = localize("ride.result.aral_pulse.format")
    case "enbw", "enbwag", "enbwmobility", "enbwmobility+",
      "enbwmobilityagundcokg", "enbwmobility+agundcokg", "enbwmobility+ag&cokg":
      logo = .enbwLogo
      euroCentsPerKilowattHour = 54
      labelFormat = localize("ride.result.enbw.format")
    case "ewego", "ewegogmbh":
      logo = .eweGoLogo
      euroCentsPerKilowattHour = 52
      labelFormat = localize("ride.result.ewe_go.format")
    case "jet", "jetstrom", "jettankstellendeutschlandgmbh":
      logo = .jetLogo
      euroCentsPerKilowattHour = 49
      labelFormat = localize("ride.result.jet.format")
    case "vattenfall", "vattenfallincharge", "vattenfallin-charge", "vattenfallsmarterlivinggmbh":
      logo = .vattenfallLogo
      euroCentsPerKilowattHour = 49
      labelFormat = localize("ride.result.vattenfall.format")
    case "ionity", "ionitygmbh", "fastned", "fastneddeutschland", "fastneddeutschlandgmbh&cokg",
      "shell", "shellrecharge", "shelldeutschlandgmbh", "allego", "allegogmbh",
      "lew", "lewnatur", "lewnaturgmbh":
      logo = .eweGoLogo
      euroCentsPerKilowattHour = 62
      labelFormat = localize("ride.result.ewe_go.format")
    case "plenitude", "plenitudeontheroad", "plenitudeontheroadsrl":
      logo = .audiRings
      euroCentsPerKilowattHour = 69
      labelFormat = localize("ride.result.audi_charging.format")
    default:
      return nil
    }
    let euros = Decimal(euroCentsPerKilowattHour) / 100
    let amount = euros.formatted(.currency(code: "EUR").locale(locale))
    price = String(format: localize("ride.result.price_per_kwh.format"), locale: locale, amount)
    label = String(format: labelFormat, locale: locale, price)
  }
}

/// One presentation snapshot for the operator rows and their park or restaurant total.
/// Search and navigation keep the original counts.
struct ChargingPointPresentation {
  struct Citation: Identifiable, Equatable {
    let id: Int
    let rank: Int
    let operatorName: String
    let url: URL

    var marker: String { "[\(id)]" }

    var label: String {
      String.localizedStringWithFormat(
        NSLocalizedString("ride.result.citation.format", comment: "Stop and operator for an availability source"),
        Int64(rank), operatorName, url.host() ?? "")
    }
  }

  struct OperatorRow: Identifiable {
    var id: String { name }
    let name: String
    let chargingPointCount: Int
    let voltageHint: String?
    let status: String?
    let citations: [Citation]
    let tariffNote: ChargingTariffNote?

    var chargingPointLabel: String {
      LocalizedFormat.withVoltageHint(
        LocalizedFormat.chargingPoints(chargingPointCount), hint: voltageHint)
    }
  }

  let operators: [OperatorRow]
  let voltageHint: String?
  let chargingPointCount: Int
  var citations: [Citation] { operators.flatMap(\.citations) }

  /// Always display all confirmed points for a static search. An older backend
  /// may still embed partial availability in the original candidate page.
  private init(staticResult result: RouteSearchResult, locale: Locale, localize: (String) -> String) {
    operators = result.operatorChargingPoints.map {
      OperatorRow(
        name: $0.name, chargingPointCount: $0.chargingPointCount,
        voltageHint: nil, status: nil, citations: [],
        tariffNote: ChargingTariffNote(operatorName: $0.name, locale: locale, localize: localize))
    }
    chargingPointCount = result.chargingPointCount
    voltageHint = nil
  }

  static func results(
    _ outcome: RideCandidateSearchOutcome,
    locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "EVSE availability") }
  ) -> [Self] {
    guard outcome.availabilityContext != nil else {
      return outcome.results.map { Self(staticResult: $0, locale: locale, localize: localize) }
    }
    let snapshot = RideAvailabilitySnapshot(outcome)
    var number = 0
    return outcome.results.enumerated().map { index, result in
      Self(result, evidence: { result, name in
        let evidence = snapshot.evidence(for: result, operatorName: name)
        let citations = evidence.sources.map { url in
          number += 1
          return Citation(id: number, rank: index + 1, operatorName: name, url: url)
        }
        return (evidence.value, citations)
      }, locale: locale, localize: localize)
    }
  }

  init(
    _ result: RouteSearchResult,
    availability: (RouteSearchResult, String) -> ParkAvailability,
    locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "EVSE availability") }
  ) {
    self.init(
      result, evidence: { (availability($0, $1), []) }, locale: locale, localize: localize)
  }

  private init(
    _ result: RouteSearchResult,
    evidence: (RouteSearchResult, String) -> (ParkAvailability, [Citation]),
    locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "EVSE availability") }
  ) {
    var capableCount = 0
    operators = result.operatorChargingPoints.map { summary in
      let (reading, citations) = evidence(result, summary.name)
      let reported = reading.knownAvailableCount + reading.knownUnavailableCount
      let displayed = reported > 0 ? reported : summary.chargingPointCount
      // The hint describes the displayed equipment, including occupied outlets.
      let capable = reported > 0 ? reading.voltage800?.reported : reading.voltage800?.total
      capableCount += capable ?? 0
      return OperatorRow(
        name: summary.name,
        chargingPointCount: displayed,
        voltageHint: LocalizedFormat.voltageHint(
          capable, displayed: displayed, locale: locale, localize: localize),
        status: LocalizedFormat.availability(
          reading, showAllUnknown: true, locale: locale, localize: localize),
        citations: citations,
        tariffNote: ChargingTariffNote(operatorName: summary.name, locale: locale, localize: localize)
      )
    }
    chargingPointCount = operators.reduce(0) { $0 + $1.chargingPointCount }
    voltageHint = LocalizedFormat.voltageHint(
      capableCount, displayed: chargingPointCount,
      locale: locale, localize: localize)
  }
}

enum LocalizedFormat {
  static func voltageHint(
    _ capable: Int?, displayed: Int, locale: Locale, localize: (String) -> String
  ) -> String? {
    guard let capable, capable > 0, capable <= displayed else { return nil }
    if capable == displayed { return localize("ride.result.voltage800.all") }
    return String(
      format: localize("ride.result.voltage800.subset.format"), locale: locale, Int64(capable))
  }

  static func withVoltageHint(_ text: String, hint: String?) -> String {
    [text, hint].compactMap { $0 }.joined(separator: " · ")
  }

  static func availability(
    _ availability: ParkAvailability,
    showAllUnknown: Bool,
    locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "EVSE availability") }
  ) -> String? {
    guard availability.totalCount > 0 else { return nil }
    let available = Int64(availability.knownAvailableCount)
    if availability.unknownCount == availability.totalCount {
      if !showAllUnknown { return nil }
      return String(format: localize("ride.result.availability.partial.format"), locale: locale,
        available, Int64(availability.unknownCount))
    }
    return String(format: localize("ride.result.availability.complete.format"), locale: locale, available)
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

  static func matchingChargingPoints(
    _ value: Int, locale: Locale = .current,
    localize: (String) -> String = { NSLocalizedString($0, comment: "Matching charging points") }
  ) -> String {
    let key = value == 1 ? "ride.result.matching_charging_points.one" : "ride.result.matching_charging_points.format"
    return String(format: localize(key), locale: locale, Int64(value))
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
