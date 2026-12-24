import CarPlay
import Foundation
import NextStopCore
import XCTest

@testable import NextStopApp

@MainActor
final class CarPlayPresentationTests: XCTestCase {
  private let searchTime = Date(timeIntervalSince1970: 0)

  func testFriedbergShowsEweGoPartnerPriceForFastnedIonityAndLEW() throws {
    let fastned = "Fastned Deutschland GmbH & Co. KG"
    let enbw = "EnBW mobility+ AG und Co.KG"
    let partners = [fastned, "IONITY GmbH", "LEW Natur GmbH"]
    let counts = [enbw: 2, fastned: 4, "IONITY GmbH": 16, "LEW Natur GmbH": 2]
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Friedberg",
      drivingMeters: 52_534, knownAvailable: 0, unknown: 24,
      operators: try counts.map { try OperatorChargingPointSummary(name: $0.key, chargingPointCount: $0.value) })
    let outcome = RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: searchTime))
    let localizer = germanLocalizer()
    let point = try XCTUnwrap(CarPlayPresenter(localizer: localizer).results(
      outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
    XCTAssertEqual(point.result, result)
    XCTAssertEqual(point.title, "24 Ladepunkte")
    XCTAssertNil(point.summary)
    XCTAssertEqual(point.operators.map(\.name), result.operatorChargingPoints.map(\.name))
    XCTAssertEqual(point.operators.filter { $0.tariffNote?.logo == .eweGoLogo }.map(\.name), partners)
    for row in point.operators {
      let item = row.listItem(localizer: localizer)
      let count = try XCTUnwrap(counts[row.name])
      XCTAssertEqual(item.text, row.name)
      XCTAssertEqual(item.accessoryType, .disclosureIndicator)
      XCTAssertNotNil(item.image)
      if partners.contains(row.name) {
        XCTAssertEqual(row.tariffNote?.logo, .eweGoLogo)
        XCTAssertEqual(item.detailText, "0,62 €/kWh · \(count) Ladepunkte")
        XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
          "\(row.name) · \(count) Ladepunkte · EWE Go · 0,62 €/kWh"))
      } else {
        XCTAssertEqual(row.name, enbw)
        XCTAssertEqual(row.tariffNote?.logo, .enbwLogo)
        XCTAssertEqual(item.detailText, "0,54 €/kWh · 2 Ladepunkte")
        XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
          "\(enbw) · 2 Ladepunkte · EnBW · 0,54 €/kWh"))
      }
    }
  }

  func testAralPulseAndBPRowsKeepTheirNavigationNamesAndSeparateEnBWPrice() throws {
    let localizer = germanLocalizer()
    let presenter = CarPlayPresenter(localizer: localizer)
    for aral in ["Aral pulse", "BP", "BP Europa SE"] {
      let result = try makeResult(
        id: "10000000-0000-4000-8000-000000000001", name: "Mixed stop",
        drivingMeters: 62_000, knownAvailable: 0, unknown: 12,
        operators: [
          try OperatorChargingPointSummary(name: aral, chargingPointCount: 6),
          try OperatorChargingPointSummary(name: "EnBW", chargingPointCount: 4),
          try OperatorChargingPointSummary(name: "BP Partner", chargingPointCount: 2),
        ])
      let outcome = RideCandidateSearchOutcome(
        results: [result],
        coverage: CandidateSearchCoverage(
          status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: searchTime))
      let point = try XCTUnwrap(presenter.results(outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
      XCTAssertEqual(point.result, result)
      XCTAssertEqual(point.operators.map(\.name), result.operatorChargingPoints.map(\.name))
      XCTAssertEqual(point.title, "12 Ladepunkte")
      XCTAssertNil(point.summary)
      let row = try XCTUnwrap(point.operators.first { $0.name == aral })
      XCTAssertEqual(row.tariffNote?.logo, .aralPulseLogo)
      let item = row.listItem(localizer: localizer)
      XCTAssertNotNil(item.image)
      XCTAssertEqual(item.text, aral)
      XCTAssertEqual(item.detailText, "0,55 €/kWh · 6 Ladepunkte")
      XCTAssertEqual(item.accessoryType, .disclosureIndicator)
      XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
        "\(aral) · 6 Ladepunkte · Aral pulse · 0,55 €/kWh"))
      let enbw = try XCTUnwrap(point.operators.first { $0.name == "EnBW" })
      XCTAssertEqual(enbw.tariffNote?.logo, .enbwLogo)
      XCTAssertEqual(enbw.listItem(localizer: localizer).detailText, "0,54 €/kWh · 4 Ladepunkte")
      let neighbour = try XCTUnwrap(point.operators.first { $0.name == "BP Partner" })
      XCTAssertNil(neighbour.tariffNote)
      XCTAssertEqual(neighbour.listItem(localizer: localizer).detailText, "2 Ladepunkte")
    }
  }

  func testJETLogoAndPriceStayWithJETRowsAndPreserveNavigationNames() throws {
    let localizer = germanLocalizer()
    let presenter = CarPlayPresenter(localizer: localizer)
    for name in ["JET", "JET Strom", "JET Tankstellen Deutschland GmbH"] {
      let result = try makeResult(
        id: "10000000-0000-4000-8000-000000000001", name: "Mixed stop",
        drivingMeters: 62_000, knownAvailable: 0, unknown: 10,
        operators: [
          try OperatorChargingPointSummary(name: name, chargingPointCount: 8),
          try OperatorChargingPointSummary(name: "JET Partner", chargingPointCount: 2),
        ])
      let outcome = RideCandidateSearchOutcome(
        results: [result],
        coverage: CandidateSearchCoverage(
          status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: searchTime))
      let point = try XCTUnwrap(presenter.results(outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
      XCTAssertEqual(point.result, result)
      XCTAssertEqual(point.title, "10 Ladepunkte")
      XCTAssertEqual(point.operators.map(\.name), result.operatorChargingPoints.map(\.name))
      let jet = try XCTUnwrap(point.operators.first { $0.name == name })
      XCTAssertEqual(jet.tariffNote?.logo, .jetLogo)
      let item = jet.listItem(localizer: localizer)
      XCTAssertNotNil(item.image)
      XCTAssertEqual(item.text, name)
      XCTAssertEqual(item.detailText, "0,49 €/kWh · 8 Ladepunkte")
      XCTAssertEqual(item.accessoryType, .disclosureIndicator)
      XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
        "\(name) · 8 Ladepunkte · JET · 0,49 €/kWh"))
      let neighbour = try XCTUnwrap(point.operators.first { $0.name == "JET Partner" })
      XCTAssertNil(neighbour.tariffNote)
      XCTAssertEqual(neighbour.listItem(localizer: localizer).detailText, "2 Ladepunkte")
    }
  }

  func testVattenfallAndJETShowDistinctLogosAtTheSameRate() throws {
    let localizer = germanLocalizer()
    let presenter = CarPlayPresenter(localizer: localizer)
    let name = "Vattenfall Smarter Living GmbH"
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Mixed stop",
      drivingMeters: 62_000, knownAvailable: 0, unknown: 10,
      operators: [
        try OperatorChargingPointSummary(name: name, chargingPointCount: 6),
        try OperatorChargingPointSummary(name: "JET", chargingPointCount: 4),
      ])
    let outcome = RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: searchTime))
    let point = try XCTUnwrap(presenter.results(outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
    XCTAssertEqual(point.result, result)
    XCTAssertEqual(point.title, "10 Ladepunkte")
    let vattenfall = try XCTUnwrap(point.operators.first { $0.name == name })
    let jet = try XCTUnwrap(point.operators.first { $0.name == "JET" })
    XCTAssertEqual(vattenfall.tariffNote?.logo, .vattenfallLogo)
    XCTAssertEqual(jet.tariffNote?.logo, .jetLogo)
    XCTAssertEqual(vattenfall.tariffNote?.price, jet.tariffNote?.price)
    let item = vattenfall.listItem(localizer: localizer)
    XCTAssertNotNil(item.image)
    XCTAssertEqual(item.text, name)
    XCTAssertEqual(item.detailText, "0,49 €/kWh · 6 Ladepunkte")
    XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
      "\(name) · 6 Ladepunkte · Vattenfall · 0,49 €/kWh"))
  }

  func testJettingenSeparatesEweGoAndPartnerPricesWithoutRenamingOperators() throws {
    let localizer = germanLocalizer()
    let presenter = CarPlayPresenter(localizer: localizer)
    for (shell, allego) in [
      ("Shell Deutschland GmbH", "Allego GmbH"), ("Shell Recharge", "Allego"), ("Shell", "Allego"),
    ] {
      let counts = ["EWE Go": 2, allego: 4, shell: 6]
      let result = try makeResult(
        id: "10000000-0000-4000-8000-000000000001", name: "Jettingen",
        drivingMeters: 92_000, knownAvailable: 0, unknown: 12,
        operators: try counts.map { try OperatorChargingPointSummary(name: $0.key, chargingPointCount: $0.value) })
      let outcome = RideCandidateSearchOutcome(
        results: [result],
        coverage: CandidateSearchCoverage(
          status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: searchTime))
      let point = try XCTUnwrap(presenter.results(outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
      XCTAssertEqual(point.result, result)
      XCTAssertEqual(point.title, "12 Ladepunkte")
      XCTAssertNil(point.summary)
      XCTAssertEqual(point.operators.map(\.name), [allego, "EWE Go", shell])
      for row in point.operators {
        let count = try XCTUnwrap(counts[row.name])
        let price = row.name == "EWE Go" ? "0,52 €/kWh" : "0,62 €/kWh"
        let item = row.listItem(localizer: localizer)
        XCTAssertEqual(item.text, row.name)
        XCTAssertEqual(row.tariffNote?.logo, .eweGoLogo)
        XCTAssertNotNil(item.image)
        XCTAssertEqual(item.detailText, "\(price) · \(count) Ladepunkte")
        XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
          "\(row.name) · \(count) Ladepunkte · EWE Go · \(price)"))
      }
    }
  }

  func testOnlyPlenitudeShowsAudiChargingInMixedStopAndKeepsNavigationIdentity() throws {
    let name = "Plenitude On The Road  S.r.l."
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Gersthofen",
      drivingMeters: 60_545, knownAvailable: 0, unknown: 12,
      operators: [
        try OperatorChargingPointSummary(name: "EWE Go GmbH", chargingPointCount: 4),
        try OperatorChargingPointSummary(name: name, chargingPointCount: 8),
      ])
    let outcome = RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [],
        projectionUpdatedAt: searchTime))
    let localizer = germanLocalizer()
    let point = try XCTUnwrap(CarPlayPresenter(localizer: localizer).results(
      outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
    XCTAssertEqual(point.title, "12 Ladepunkte")
    XCTAssertEqual(point.subtitle, "61 km Fahrstrecke")
    XCTAssertNil(point.summary)
    XCTAssertEqual(point.result, result)
    XCTAssertEqual(point.operators.map(\.name), ["EWE Go GmbH", name])
    let ewe = point.operators[0]
    XCTAssertEqual(ewe.tariffNote?.logo, .eweGoLogo)
    XCTAssertEqual(ewe.listItem(localizer: localizer).detailText, "0,52 €/kWh · 4 Ladepunkte")
    XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
      "EWE Go GmbH · 4 Ladepunkte · EWE Go · 0,52 €/kWh"))
    XCTAssertEqual(point.operators[1].tariffNote?.logo, .audiRings)
    let item = point.operators[1].listItem(localizer: localizer)
    XCTAssertEqual(item.text, name)
    XCTAssertEqual(item.detailText, "0,69 €/kWh · 8 Ladepunkte")
    XCTAssertNotNil(item.image)
    XCTAssertEqual(item.accessoryType, .disclosureIndicator)
    XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
      "\(name) · 8 Ladepunkte · Audi charging · 0,69 €/kWh"))
  }

  func testResultsAndOperatorListStayFixedUntilAnotherSearchCompletes() throws {
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Synthetic park",
      drivingMeters: 80_000, knownAvailable: 0, unknown: 4)
    let outcome = try makeOutcome(result, readings: [(result, "Operator", 2, 1)])
    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    let criteria = SearchConfiguration.defaultCriteria
    let display = presenter.results(outcome, criteria: criteria)
    let point = try XCTUnwrap(display.points.first)
    XCTAssertEqual(point.title, "3 Ladepunkte")
    XCTAssertEqual(point.operators, [
      CarPlayOperatorPresentation(name: "Operator", detail: "2 frei gemeldet · 3 Ladepunkte")
    ])
    let summary = try XCTUnwrap(point.detailSummary)
    XCTAssertTrue(summary.contains("3 passende Ladepunkte\nOperator · 2 frei gemeldet · 3 Ladepunkte"))
    XCTAssertFalse(summary.contains("unbekannt"))
    XCTAssertEqual(point.result, result)
    XCTAssertEqual(point.result.chargingPointCount, 4)

    let refreshed = try makeOutcome(result, readings: [(result, "Operator", 1, 3)])
    let newPoint = try XCTUnwrap(presenter.results(refreshed, criteria: criteria).points.first)
    XCTAssertEqual(newPoint.title, "4 Ladepunkte")
    XCTAssertEqual(newPoint.operators.first?.detail, "1 frei gemeldet · 4 Ladepunkte")
    XCTAssertEqual(newPoint.id, point.id)
    XCTAssertEqual(newPoint.coordinate, point.coordinate)
    XCTAssertEqual(newPoint.detailTitle, point.detailTitle)
    XCTAssertEqual(newPoint.subtitle, point.subtitle)
    XCTAssertEqual(newPoint.operatorsActionTitle, point.operatorsActionTitle)
    XCTAssertEqual(newPoint.restaurantActionTitle, point.restaurantActionTitle)
    XCTAssertEqual(presenter.results(outcome, criteria: criteria), display)
  }

  func testMixedVoltageAppearsInOperatorTitleWithoutChangingNavigationOrAvailability() throws {
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Busdorf",
      drivingMeters: 80_000, knownAvailable: 0, unknown: 36,
      operators: [try OperatorChargingPointSummary(name: "Tesla", chargingPointCount: 36)])
    let outcome = try makeOutcome(
      result, readings: [(result, "Tesla", 3, 33)],
      voltage800: ["Tesla": Voltage800Counts(total: 8, reported: 8)])
    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    let display = presenter.results(outcome, criteria: SearchConfiguration.defaultCriteria)
    let point = try XCTUnwrap(display.points.first)
    let row = try XCTUnwrap(point.operators.first)
    XCTAssertEqual(point.title, "36 Ladepunkte · 8× 800 V")
    XCTAssertEqual(point.subtitle, "80 km Fahrstrecke")
    XCTAssertEqual(row.name, "Tesla")
    XCTAssertEqual(row.title, "Tesla · 8× 800 V")
    XCTAssertEqual(row.detail, "3 frei gemeldet · 36 Ladepunkte")
    XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(row.title))
  }

  func testCircleKPartialReportShowsNinePointsButFiltersAllTen() throws {
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Circle K",
      drivingMeters: 80_000, knownAvailable: 0, unknown: 10,
      operators: [try OperatorChargingPointSummary(name: "Circle K", chargingPointCount: 10)])
    let outcome = try makeOutcome(
      result, readings: [(result, "Circle K", 7, 2)], staleReportAt: searchTime)
    let reading = RideAvailabilitySnapshot(outcome).availability(for: result, operatorName: "Circle K")
    XCTAssertEqual(reading.staleReportAt, searchTime)
    XCTAssertEqual(reading.totalCount, 10)
    XCTAssertEqual(reading.unknownCount, 1)

    var criteria = SearchConfiguration.defaultCriteria
    criteria.minimumChargingPoints = .ten
    criteria.minimumAvailableChargingPoints = .eight
    let policy = ChargingParkSearchPolicy()
    XCTAssertNotNil(policy.restrictToOperators(
      result, operatorNames: ["Circle K"], criteria: criteria,
      availability: [result.id: reading], now: searchTime))
    let presentation = CarPlayPresenter(localizer: germanLocalizer()).results(outcome, criteria: criteria)
    let point = try XCTUnwrap(presentation.points.first)
    XCTAssertEqual(point.title, "9 Ladepunkte")
    XCTAssertEqual(point.operators.first?.detail, "7 frei gemeldet · 9 Ladepunkte")

    criteria.minimumAvailableChargingPoints = .ten
    XCTAssertNil(policy.restrictToOperators(
      result, operatorNames: ["Circle K"], criteria: criteria,
      availability: [result.id: reading], now: searchTime))
  }

  func testPartiallyReportedUnavailablePointsAreStillCountedAndSingularIsLocalized() throws {
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001", name: "Plenitude",
      drivingMeters: 80_000, knownAvailable: 0, unknown: 3,
      operators: [try OperatorChargingPointSummary(name: "Plenitude", chargingPointCount: 5)])
    let outcome = try makeOutcome(result, readings: [(result, "Plenitude", 0, 2)])
    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    let point = try XCTUnwrap(presenter.results(
      outcome, criteria: SearchConfiguration.defaultCriteria).points.first)
    XCTAssertEqual(point.title, "2 Ladepunkte")
    XCTAssertTrue(try XCTUnwrap(point.detailSummary).contains(
      "2 passende Ladepunkte\nPlenitude · 0 frei gemeldet · 2 Ladepunkte"))
    let single = try makeOutcome(result, readings: [(result, "Plenitude", 0, 1)])
    let one = try XCTUnwrap(presenter.results(
      single, criteria: SearchConfiguration.defaultCriteria).points.first)
    XCTAssertEqual(one.title, "1 Ladepunkt")
    XCTAssertTrue(try XCTUnwrap(one.detailSummary).contains(
      "1 passender Ladepunkt\nPlenitude · 0 frei gemeldet · 1 Ladepunkt"))
  }

  func testSearchStatusTemplateIsReusedAcrossRepeatedRetries() {
    let root = CPListTemplate(title: "Profile", sections: [])
    let summary = CPListTemplate(title: "Fahrt", sections: [])
    var hierarchy: [CPTemplate] = [root, summary]
    var store = CarPlaySearchTemplateStore()

    for attempt in 0..<20 {
      let resolution = store.resolve(in: hierarchy) {
        CPListTemplate(title: "Suche \(attempt)", sections: [])
      }
      if resolution.requiresPush {
        hierarchy.append(resolution.template)
      }
    }

    XCTAssertEqual(hierarchy.count, 3)
    XCTAssertTrue(hierarchy.last === store.current)
  }

  func testSearchStatusTemplateIsReplacedAfterLeavingTheHierarchy() {
    let root = CPListTemplate(title: "Profile", sections: [])
    let summary = CPListTemplate(title: "Fahrt", sections: [])
    var hierarchy: [CPTemplate] = [root, summary]
    var store = CarPlaySearchTemplateStore()
    let first = store.resolve(in: hierarchy) {
      CPListTemplate(title: "Erste Suche", sections: [])
    }
    hierarchy.append(first.template)
    hierarchy.removeLast()

    let second = store.resolve(in: hierarchy) {
      CPListTemplate(title: "Zweite Suche", sections: [])
    }

    XCTAssertTrue(first.requiresPush)
    XCTAssertTrue(second.requiresPush)
    XCTAssertFalse(first.template === second.template)
  }

  func testSearchStatusTemplateIsNotReusedWhileAnotherTemplateIsVisible() {
    let root = CPListTemplate(title: "Profile", sections: [])
    let summary = CPListTemplate(title: "Fahrt", sections: [])
    var hierarchy: [CPTemplate] = [root, summary]
    var store = CarPlaySearchTemplateStore()
    let first = store.resolve(in: hierarchy) {
      CPListTemplate(title: "Suche", sections: [])
    }
    hierarchy.append(first.template)
    hierarchy.append(CPListTemplate(title: "Optionen", sections: []))

    let second = store.resolve(in: hierarchy) {
      CPListTemplate(title: "Neue Suche", sections: [])
    }

    XCTAssertTrue(second.requiresPush)
    XCTAssertFalse(first.template === second.template)
  }

  func testRetryAndResultRefreshSequenceKeepsHierarchyBounded() {
    let root = CPListTemplate(title: "Profile", sections: [])
    let summary = CPListTemplate(title: "Fahrt", sections: [])
    var hierarchy: [CPTemplate] = [root, summary]
    var store = CarPlaySearchTemplateStore()

    for attempt in 0..<20 {
      let retry = store.resolve(in: hierarchy) {
        CPListTemplate(title: "Suche \(attempt)", sections: [])
      }
      if retry.requiresPush {
        hierarchy.append(retry.template)
      }
    }
    XCTAssertEqual(hierarchy.count, 3)

    hierarchy = [root, summary]
    store.clear()
    hierarchy.append(CPListTemplate(title: "Treffer", sections: []))
    XCTAssertEqual(hierarchy.count, 3)

    hierarchy = [root, summary]
    let refresh = store.resolve(in: hierarchy) {
      CPListTemplate(title: "Neue Suche", sections: [])
    }
    hierarchy.append(refresh.template)

    XCTAssertTrue(refresh.requiresPush)
    XCTAssertEqual(hierarchy.count, 3)
  }

  func testTemplateTransitionGateRejectsOverlappingAndStaleCompletions() throws {
    var gate = CarPlayTemplateTransitionGate()
    let first = try XCTUnwrap(gate.begin())

    XCTAssertTrue(gate.isActive)
    XCTAssertNil(gate.begin())

    gate.reset()
    let second = try XCTUnwrap(gate.begin())

    XCTAssertFalse(gate.finish(first))
    XCTAssertTrue(gate.isActive(second))
    XCTAssertTrue(gate.finish(second))
    XCTAssertFalse(gate.isActive)
  }

  func testDestinationSelectionUsesDefaultsWithoutAProfileReference() throws {
    let destination = try SavedDestination(
      displayName: "Hamburg",
      coordinate: Coordinate(latitude: 53.5511, longitude: 9.9937)
    )
    let controller = CarPlayRideDraftController()

    controller.select(destination: destination)

    XCTAssertEqual(controller.draft?.destination, destination)
    XCTAssertEqual(controller.draft?.criteria, SearchConfiguration.defaultCriteria)
    XCTAssertNil(controller.draft?.sourceProfileID)
  }

  func testProfileSelectionCreatesAnIndependentRideDraft() throws {
    var profile = try makeProfile()
    let originalCriteria = profile.criteria
    let controller = CarPlayRideDraftController()

    controller.select(profile: profile)
    controller.apply(.minimumPower(.threeHundredFifty))
    profile.criteria.minimumPower = .eleven

    XCTAssertEqual(controller.draft?.criteria.minimumPower, .threeHundredFifty)
    XCTAssertEqual(originalCriteria.minimumPower, .oneHundredFifty)
  }

  func testGermanSummaryUsesOnlyFixedCriteriaOptions() throws {
    let profile = try makeProfile()
    let draft = RideSearchDraft(profile: profile)
    let presenter = CarPlayPresenter(localizer: germanLocalizer())

    let summary = presenter.rideSummary(draft)

    XCTAssertEqual(summary.title, "Fahrt")
    XCTAssertEqual(summary.destination, "Berlin Hauptbahnhof")
    XCTAssertEqual(summary.criteria.map(\.field), [
      .distanceRange, .minimumChargingPoints, .minimumPower, .chargingStop,
    ])
    XCTAssertEqual(summary.criteria[0].value, "100–150 km")
    XCTAssertEqual(summary.criteria[1].value, "mindestens 8")
    XCTAssertEqual(summary.criteria[2].value, "150 kW")
    XCTAssertEqual(summary.criteria[3].value, "McDonald's")
    XCTAssertEqual(summary.searchActionTitle, "Suche starten")
    XCTAssertEqual(summary.searchActionDetail, "Mit den aktuellen Filtern")
    XCTAssertEqual(summary.editActionTitle, "Filter ändern")
    XCTAssertEqual(summary.editActionDetail, "Nur für diese Fahrt")
    XCTAssertEqual(summary.criteriaSummaryTitle, "100–150 km · mind. 8 Ladepunkte")
    XCTAssertEqual(summary.criteriaSummaryDetail, "ab 150 kW · McDonald's")
    XCTAssertEqual(
      presenter.options(for: .minimumPower, draft: draft).filter(\.selected).count,
      1
    )
  }

  func testAllParksModeIsDistinctFromPreferredOperatorsAndRestaurants() throws {
    let profile = try makeProfile(foodChain: nil)
    let draft = RideSearchDraft(profile: profile)
    let presenter = CarPlayPresenter(localizer: germanLocalizer())

    let stopCriterion = presenter.rideSummary(draft).criteria[3]
    let stopOptions = presenter.options(for: .chargingStop, draft: draft)

    XCTAssertEqual(stopCriterion.title, "Ladestopp")
    XCTAssertEqual(stopCriterion.value, "Alle Ladeparks")
    XCTAssertEqual(stopOptions.map(\.selection),
      [.allParks, .preferredOperators] + FoodChain.allCases.map { .foodChain($0) })
    XCTAssertEqual(stopOptions.filter(\.selected).map(\.selection), [.allParks])
    XCTAssertEqual(
      presenter.rideSummary(draft).criteriaSummaryDetail,
      "ab 150 kW · Alle Ladeparks"
    )
  }

  func testPreferredOperatorsAndRestaurantAreMutuallyExclusiveRideChoices() throws {
    let controller = CarPlayRideDraftController()
    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    let profile = try makeProfile()
    controller.select(profile: profile)
    controller.apply(.preferredOperators)
    let draft = try XCTUnwrap(controller.draft)
    let summary = presenter.rideSummary(draft)
    let options = presenter.options(for: .chargingStop, draft: draft)
    XCTAssertTrue(draft.criteria.nearPreferredOperators)
    XCTAssertNil(draft.criteria.foodChain)
    XCTAssertEqual(summary.criteria[3].value, "Meine Ladeanbieter")
    XCTAssertEqual(summary.criteriaSummaryDetail, "ab 150 kW · Meine Ladeanbieter")
    XCTAssertEqual(options.filter(\.selected).map(\.selection), [.preferredOperators])
    XCTAssertEqual(options.first(where: \.selected)?.detail, "EnBW, JET, EWE Go, Aral pulse und Vattenfall")

    controller.apply(.foodChain(.burgerKing))
    let restaurant = try XCTUnwrap(controller.draft)
    XCTAssertFalse(restaurant.criteria.nearPreferredOperators)
    XCTAssertEqual(restaurant.criteria.foodChain, .burgerKing)
    XCTAssertEqual(presenter.options(for: .chargingStop, draft: restaurant)
      .filter(\.selected).map(\.selection), [.foodChain(.burgerKing)])

    controller.apply(.preferredOperators)
    controller.apply(.allParks)
    let allParks = try XCTUnwrap(controller.draft)
    XCTAssertFalse(allParks.criteria.nearPreferredOperators)
    XCTAssertNil(allParks.criteria.foodChain)
    XCTAssertEqual(profile.criteria.foodChain, .mcdonalds)
    XCTAssertFalse(profile.criteria.nearPreferredOperators)
  }

  func testWideDistanceRangeIsAvailableForTheRideOnly() throws {
    let profile = try makeProfile()
    let controller = CarPlayRideDraftController()
    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    controller.select(profile: profile)
    controller.apply(.distanceRange(.kilometers50To150))

    let draft = try XCTUnwrap(controller.draft)
    let options = presenter.options(for: .distanceRange, draft: draft)
    XCTAssertEqual(options.filter(\.selected).map(\.title), ["50–150 km"])
    XCTAssertEqual(presenter.rideSummary(draft).criteria[0].value, "50–150 km")
    XCTAssertEqual(profile.criteria.distanceRange, .kilometers100To150)
  }

  func testRideSummaryReflectsDraftEditsWithoutChangingSavedProfile() throws {
    var profile = try makeProfile()
    profile.criteria.minimumAvailableChargingPoints = .two
    let controller = CarPlayRideDraftController()
    controller.select(profile: profile)

    controller.apply(.distanceRange(.kilometers50To100))
    controller.apply(.minimumChargingPoints(.four))
    controller.apply(.minimumPower(.threeHundredFifty))
    controller.apply(.allParks)

    let draft = try XCTUnwrap(controller.draft)
    let summary = CarPlayPresenter(localizer: germanLocalizer()).rideSummary(draft)
    XCTAssertEqual(summary.criteriaSummaryTitle, "50–100 km · mind. 4 Ladepunkte")
    XCTAssertEqual(summary.criteria.count, 4)
    XCTAssertNil(controller.draft?.criteria.minimumAvailableChargingPoints)
    XCTAssertEqual(profile.criteria.minimumAvailableChargingPoints, .two)
    XCTAssertEqual(summary.criteriaSummaryDetail, "ab 350 kW · Alle Ladeparks")
    XCTAssertEqual(draft.sourceProfileID, profile.id)
    XCTAssertEqual(profile.criteria.distanceRange, .kilometers100To150)
    XCTAssertEqual(profile.criteria.minimumChargingPoints, .eight)
    XCTAssertEqual(profile.criteria.minimumPower, .oneHundredFifty)
    XCTAssertEqual(profile.criteria.foodChain, .mcdonalds)
  }

  func testStaticResultsPreserveOrderAndFullCountsEvenWithLegacyInlineAvailability() throws {
    let first = try makeResult(
      id: "10000000-0000-4000-8000-000000000001",
      name: "Ladepark Eins",
      drivingMeters: 80_000,
      knownAvailable: 2,
      unknown: 2
    )
    let second = try makeResult(
      id: "10000000-0000-4000-8000-000000000002",
      name: "Ladepark Zwei",
      drivingMeters: 90_000,
      knownAvailable: 0,
      unknown: 4
    )
    let outcome = RideCandidateSearchOutcome(
      results: [first, second],
      coverage: CandidateSearchCoverage(
        status: .degraded,
        activeSourceIDs: ["bundesnetzagentur_ladesaeulenregister", "ich_tanke_strom"],
        unavailableSourceIDs: ["ich_tanke_strom:live"],
        projectionUpdatedAt: Date(timeIntervalSince1970: 0)
      ),
      attributions: [
        DataAttribution(
          id: "openstreetmap_food_poi",
          name: "OpenStreetMap",
          notice: "© OpenStreetMap contributors",
          licenseName: "Open Database License (ODbL) 1.0",
          licenseURL: URL(string: "https://www.openstreetmap.org/copyright")!,
          transportName: "Geofabrik",
          transportURL: URL(string: "https://download.geofabrik.de/")!
        )
      ],
      availabilityEvaluatedAt: searchTime
    )

    let presentation = CarPlayPresenter(localizer: germanLocalizer()).results(
      outcome, criteria: try makeProfile().criteria)

    XCTAssertEqual(presentation.title, "Passende Ladestopps")
    XCTAssertEqual(presentation.points.map(\.title), ["4 Ladepunkte", "4 Ladepunkte"])
    XCTAssertEqual(presentation.points.map(\.detailTitle), ["Ladepark Eins", "Ladepark Zwei"])
    XCTAssertEqual(presentation.points.map(\.id), [first.id, second.id])
    XCTAssertEqual(presentation.points[0].coordinate, first.candidate.park.navigationCoordinate)
    XCTAssertEqual(presentation.points.map(\.subtitle), ["80 km Fahrstrecke", "90 km Fahrstrecke"])
    XCTAssertNil(presentation.points[0].summary)
    XCTAssertNil(presentation.points[1].summary)
    XCTAssertEqual(
      presentation.points[0].detailSummary,
      "80 km Fahrstrecke\n4 passende Ladepunkte\nOperator · 4 Ladepunkte\n150 kW oder höher"
    )
    XCTAssertEqual(
      presentation.points[1].detailSummary,
      "90 km Fahrstrecke\n4 passende Ladepunkte\nOperator · 4 Ladepunkte\n150 kW oder höher"
    )
    XCTAssertEqual(
      presentation.points.map(\.detailSubtitle),
      ["Wohin möchtest du fahren?", "Wohin möchtest du fahren?"]
    )
    XCTAssertEqual(presentation.points[0].operatorsActionTitle, "Ladeanbieter")
    XCTAssertNil(presentation.points[0].restaurantActionTitle)
    var filteredCriteria = try makeProfile().criteria
    filteredCriteria.minimumAvailableChargingPoints = .two
    let filtered = CarPlayPresenter(localizer: germanLocalizer()).results(
      outcome, criteria: filteredCriteria)
    XCTAssertEqual(filtered.points, presentation.points)
    XCTAssertNil(presentation.coverageMessage)
    XCTAssertEqual(presentation.attributionMessage, "© OpenStreetMap contributors")
  }

  func testRestaurantResultCombinesMemberParksAndOperatorsOnce() throws {
    let first = try makeResult(
      id: "10000000-0000-4000-8000-000000000001",
      name: "Ladepark Eins",
      drivingMeters: 80_000,
      knownAvailable: 0,
      unknown: 4,
      operators: [
        try OperatorChargingPointSummary(name: "EnBW mobility+", chargingPointCount: 2),
        try OperatorChargingPointSummary(name: "IONITY", chargingPointCount: 2),
      ]
    )
    let second = try makeResult(
      id: "10000000-0000-4000-8000-000000000002",
      name: "Ladepark Zwei",
      drivingMeters: 81_000,
      knownAvailable: 0,
      unknown: 4,
      operators: [
        try OperatorChargingPointSummary(name: "EnBW mobility+", chargingPointCount: 1),
        try OperatorChargingPointSummary(name: "Aral pulse", chargingPointCount: 3),
      ]
    )
    let foodPOI = try FoodPOI(
      id: "osm:node:1",
      chain: .mcdonalds,
      name: "McDonald's",
      coordinate: Coordinate(latitude: 52, longitude: 10),
      distanceFromPark: Meters(100),
      openingStatus: .unknown
    )
    let groupedResult = RouteSearchResult(
      candidate: first.candidate,
      relatedCandidates: [second.candidate],
      matchingFoodPOI: foodPOI
    )
    let outcome = try makeOutcome(groupedResult, readings: [
      (first, "EnBW mobility+", 2, 0),
      (first, "IONITY", 0, 2),
      (second, "EnBW mobility+", 0, 0),
      (second, "Aral pulse", 0, 0),
    ])

    let presenter = CarPlayPresenter(localizer: germanLocalizer())
    let presentation = presenter.results(outcome, criteria: try makeProfile().criteria)
    XCTAssertEqual(presentation.points.count, 1)
    XCTAssertEqual(presentation.points[0].title, "7 Ladepunkte")
    XCTAssertEqual(groupedResult.chargingPointCount, 8)
    XCTAssertEqual(presentation.points[0].detailTitle, "McDonald's")
    XCTAssertEqual(presentation.points[0].coordinate, foodPOI.coordinate)
    XCTAssertEqual(presentation.points[0].subtitle, "80 km Fahrstrecke")
    XCTAssertNil(presentation.points[0].summary)
    XCTAssertEqual(
      presentation.points[0].detailSubtitle,
      "Wohin möchtest du fahren?"
    )
    XCTAssertEqual(
      presentation.points[0].detailSummary,
      """
      80 km Fahrstrecke
      7 passende Ladepunkte
      Aral pulse · 0 frei gemeldet, 3 unbekannt · 3 Ladepunkte · Aral pulse · 0,55 €/kWh
      EnBW mobility+ · 2 frei gemeldet · 2 Ladepunkte · EnBW · 0,54 €/kWh
      IONITY · 0 frei gemeldet · 2 Ladepunkte · EWE Go · 0,62 €/kWh
      150 kW oder höher
      """
    )
    XCTAssertEqual(presentation.points[0].restaurantActionTitle, "Zum Restaurant")
    XCTAssertEqual(
      presentation.points[0].operators,
      [
        CarPlayOperatorPresentation(
          name: "Aral pulse", detail: "0 frei gemeldet, 3 unbekannt · 3 Ladepunkte",
          tariffNote: ChargingTariffNote(operatorName: "Aral pulse", locale: Locale(identifier: "de_DE"),
            localize: germanLocalizer().text)
        ),
        CarPlayOperatorPresentation(
          name: "EnBW mobility+", detail: "2 frei gemeldet · 2 Ladepunkte",
          tariffNote: ChargingTariffNote(operatorName: "EnBW mobility+", locale: Locale(identifier: "de_DE"),
            localize: germanLocalizer().text)
        ),
        CarPlayOperatorPresentation(
          name: "IONITY", detail: "0 frei gemeldet · 2 Ladepunkte",
          tariffNote: ChargingTariffNote(operatorName: "IONITY", locale: Locale(identifier: "de_DE"),
            localize: germanLocalizer().text)
        ),
      ]
    )
    XCTAssertNil(presentation.coverageMessage)
    XCTAssertNil(presentation.attributionMessage)
  }

  func testOverviewOmitsProvidersWithoutRemovingAnyFromDetailsOrSelection() throws {
    let result = try makeResult(
      id: "10000000-0000-4000-8000-000000000001",
      name: "Ladepark",
      drivingMeters: 109_499,
      knownAvailable: 4,
      unknown: 0,
      operators: [
        try OperatorChargingPointSummary(name: "Tesla", chargingPointCount: 1),
        try OperatorChargingPointSummary(name: "IONITY", chargingPointCount: 1),
        try OperatorChargingPointSummary(name: "EnBW mobility+", chargingPointCount: 1),
        try OperatorChargingPointSummary(name: "Aral pulse", chargingPointCount: 1),
      ]
    )
    let outcome = RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .stale,
        activeSourceIDs: ["bundesnetzagentur_ladesaeulenregister"],
        unavailableSourceIDs: [],
        projectionUpdatedAt: searchTime
      ),
      availabilityEvaluatedAt: searchTime
    )
    let presenter = CarPlayPresenter(localizer: germanLocalizer())

    let presentation = presenter.results(outcome, criteria: try makeProfile().criteria)
    let point = try XCTUnwrap(presentation.points.first)

    XCTAssertEqual(point.title, "4 Ladepunkte")
    XCTAssertEqual(point.subtitle, "109 km Fahrstrecke")
    XCTAssertNil(point.summary)
    XCTAssertEqual(point.detailTitle, "Ladepark")
    XCTAssertEqual(point.detailSubtitle, "Wohin möchtest du fahren?")
    XCTAssertEqual(
      point.detailSummary,
      """
      109 km Fahrstrecke
      4 passende Ladepunkte
      Aral pulse · 1 Ladepunkt · Aral pulse · 0,55 €/kWh
      EnBW mobility+ · 1 Ladepunkt · EnBW · 0,54 €/kWh
      IONITY · 1 Ladepunkt · EWE Go · 0,62 €/kWh
      Tesla · 1 Ladepunkt
      150 kW oder höher
      """
    )
    XCTAssertEqual(
      point.operators.map(\.name),
      ["Aral pulse", "EnBW mobility+", "IONITY", "Tesla"]
    )
    XCTAssertEqual(
      point.operators.map(\.detail),
      Array(repeating: "1 Ladepunkt", count: 4)
    )
    XCTAssertEqual(point.operators.map { $0.tariffNote?.logo }, [.aralPulseLogo, .enbwLogo, .eweGoLogo, nil])
    XCTAssertEqual(presentation.coverageMessage, "Ladedaten nicht aktuell")
  }

  private func makeOutcome(
    _ result: RouteSearchResult,
    readings: [(park: RouteSearchResult, name: String, available: Int, unavailable: Int)],
    staleReportAt: Date? = nil,
    voltage800: [String: Voltage800Counts] = [:]
  ) throws -> RideCandidateSearchOutcome {
    var values: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
    for reading in readings {
      let selection = try XCTUnwrap(ChargingAvailabilitySelection.operatorSelections(for: reading.park)
        .first { $0.operatorNames == [reading.name] })
      let reported = reading.available + reading.unavailable
      values[selection] = RideAvailabilityReading(
        value: try ParkAvailability(
          knownAvailableCount: reading.available, knownUnavailableCount: reading.unavailable,
          unknownCount: selection.expectedChargingPoints - reported,
          totalCount: selection.expectedChargingPoints,
          lastLiveObservationAt: reported > 0 ? searchTime : nil, staleReportAt: staleReportAt,
          voltage800: voltage800[reading.name]),
        expiresAt: searchTime.addingTimeInterval(300),
        refreshPending: reported < selection.expectedChargingPoints)
    }
    return RideCandidateSearchOutcome(
      results: [result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [],
        projectionUpdatedAt: searchTime),
      availabilityContext: "context", initialOperatorAvailability: values,
      availabilityEvaluatedAt: searchTime)
  }

  private func makeProfile(foodChain: FoodChain? = .mcdonalds) throws -> UserProfile {
    try UserProfile(
      id: UUID(uuidString: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")!,
      name: "Langstrecke",
      destination: SavedDestination(
        displayName: "Berlin Hauptbahnhof",
        coordinate: Coordinate(latitude: 52.5251, longitude: 13.3694)
      ),
      criteria: RideCriteria(
        distanceRange: .kilometers100To150,
        minimumChargingPoints: .eight,
        minimumPower: .oneHundredFifty,
        foodChain: foodChain
      ),
      createdAt: Date(timeIntervalSince1970: 0),
      updatedAt: Date(timeIntervalSince1970: 0)
    )
  }

  private func makeResult(
    id: String,
    name: String,
    drivingMeters: Int,
    knownAvailable: Int,
    unknown: Int,
    operators: [OperatorChargingPointSummary]? = nil
  ) throws -> RouteSearchResult {
    let coordinate = try Coordinate(latitude: 52, longitude: 10)
    let chargingOperators =
      try operators ?? [
        OperatorChargingPointSummary(name: "Operator", chargingPointCount: 4)
      ]
    let chargingPointCount = chargingOperators.reduce(0) { $0 + $1.chargingPointCount }
    let availability = try ParkAvailability(
      knownAvailableCount: knownAvailable,
      knownUnavailableCount: chargingPointCount - knownAvailable - unknown,
      unknownCount: unknown,
      totalCount: chargingPointCount,
      lastLiveObservationAt: Date(timeIntervalSince1970: 0)
    )
    let source = try DataSourceReference(
      sourceID: "authority",
      sourceRecordID: id,
      qualityTier: .authority,
      observedAt: Date(timeIntervalSince1970: 0),
      fetchedAt: Date(timeIntervalSince1970: 0)
    )
    let park = try ChargingPark(
      id: UUID(uuidString: id)!,
      name: name,
      coordinate: coordinate,
      navigationCoordinate: coordinate,
      operatorChargingPoints: chargingOperators,
      chargingPointCount: chargingPointCount,
      availability: availability,
      maximumPower: Kilowatts(150),
      sourceReferences: [source]
    )
    return RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park,
        distanceFromRoute: Meters(1_000),
        actualDrivingDistance: Meters(drivingMeters),
        foodPOIs: []
      ),
      matchingFoodPOI: nil
    )
  }

  private func germanLocalizer() -> CarPlayLocalizer {
    let values = [
      "carplay.ride.title": "Fahrt",
      "carplay.search.action": "Suche starten",
      "carplay.search.action.detail": "Mit den aktuellen Filtern",
      "carplay.filters.action": "Filter ändern",
      "carplay.filters.action.detail": "Nur für diese Fahrt",
      "carplay.criteria.summary.title.format": "%@ · mind. %lld Ladepunkte",
      "carplay.criteria.summary.detail.format": "ab %lld kW · %@",
      "profile.distance_range": "Fahrstrecke",
      "profile.minimum_charging_points": "Mindestens Ladepunkte",
      "profile.minimum_power": "Mindestleistung",
      "profile.stop.title": "Ladestopp",
      "profile.stop.all": "Alle Ladeparks",
      "profile.stop.preferred": "Meine Ladeanbieter",
      "profile.stop.preferred.names": "EnBW, JET, EWE Go, Aral pulse und Vattenfall",
      "search.distance_range.100_150_km": "100–150 km",
      "search.distance_range.50_150_km": "50–150 km",
      "search.distance_range.50_100_km": "50–100 km",
      "unit.minimum_count.format": "mindestens %lld",
      "unit.kilowatts.format": "%lld kW",
      "unit.minimum_kilowatts.format": "%lld kW oder höher",
      "unit.kilometers.format": "%lld km",
      "unit.charging_points.one": "%lld Ladepunkt",
      "unit.charging_points.other": "%lld Ladepunkte",
      "search.food_chain.mcdonalds": "McDonald's",
      "carplay.result.driving_distance.format": "%lld km Fahrstrecke",
      "carplay.result.destination_prompt": "Wohin möchtest du fahren?",
      "carplay.result.operator.format": "%@ · %@",
      "carplay.result.operators.action": "Ladeanbieter",
      "carplay.result.restaurant.action": "Zum Restaurant",
      "carplay.operator.detail.format": "%@ · %@",
      "ride.result.price_per_kwh.format": "%@/kWh",
      "ride.result.audi_charging.format": "Audi charging · %@",
      "ride.result.ewe_go.format": "EWE Go · %@",
      "ride.result.aral_pulse.format": "Aral pulse · %@",
      "ride.result.enbw.format": "EnBW · %@",
      "ride.result.jet.format": "JET · %@",
      "ride.result.vattenfall.format": "Vattenfall · %@",
      "ride.result.matching_charging_points.one": "%lld passender Ladepunkt",
      "ride.result.matching_charging_points.format": "%lld passende Ladepunkte",
      "ride.result.availability.complete.format": "%lld frei gemeldet",
      "ride.result.availability.partial.format": "%lld frei gemeldet, %lld unbekannt",
      "ride.result.voltage800.all": "800 V",
      "ride.result.voltage800.subset.format": "%lld× 800 V",
      "ride.results.screen.title": "Passende Ladestopps",
      "carplay.coverage.degraded": "Ladedaten unvollständig",
      "carplay.coverage.stale": "Ladedaten nicht aktuell",
    ]
    return CarPlayLocalizer(locale: Locale(identifier: "de_DE")) { key in
      values[key] ?? key
    }
  }
}
