import Foundation
import NextStopCore
import SwiftUI
import XCTest

@testable import NextStopApp

@MainActor
final class ChargingAvailabilityTests: XCTestCase {
  private func note(_ name: String, locale: String = "de_DE") -> ChargingTariffNote? {
    ChargingTariffNote(operatorName: name, locale: Locale(identifier: locale)) {
      NSLocalizedString($0, comment: "Charging tariff")
    }
  }

  func testPhoneStacksTariffUnderTheCountAtLargerTextSizes() throws {
    for name in ["Plenitude On The Road  S.r.l.", "IONITY GmbH", "Fastned Deutschland GmbH & Co. KG",
      "Aral pulse", "BP Europa SE", "EnBW mobility+ AG und Co.KG",
      "EWE Go GmbH", "Shell Deutschland GmbH", "Allego GmbH", "JET Tankstellen Deutschland GmbH",
      "LEW Natur GmbH", "Vattenfall Smarter Living GmbH"] {
      let metrics = ChargingOperatorMetrics(row: .init(
        name: name, chargingPointCount: 8, voltageHint: nil, status: nil, citations: [],
        tariffNote: try XCTUnwrap(note(name))))
      func size(_ type: DynamicTypeSize, width: CGFloat) -> CGSize {
        let host = UIHostingController(rootView: metrics.dynamicTypeSize(type))
        return host.sizeThatFits(in: CGSize(width: width, height: 500))
      }

      XCTAssertEqual(size(.large, width: 260).height, size(.large, width: 600).height, name)
      let narrow = size(.accessibility1, width: 210)
      XCTAssertLessThanOrEqual(narrow.width, 210)
      XCTAssertGreaterThan(narrow.height, size(.accessibility1, width: 600).height)
    }
  }

  func testAralPulsePriceCoversBPAndItsRegisteredName() throws {
    for name in ["Aral pulse", "ARAL Pulse", "BP", "bp europa SE"] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .aralPulseLogo)
      XCTAssertEqual(display.price, "0,55 €/kWh")
      XCTAssertEqual(display.label, "Aral pulse · 0,55 €/kWh")
    }
    XCTAssertEqual(note("BP", locale: "en_US")?.label, "Aral pulse · €0.55/kWh")
    for other in ["BP Partner", "Aral pulse Partner", "Other BP Europa SE", "JET / BP"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testEnBWPriceCoversExactMobilityNames() throws {
    for name in ["ENBW", "EnBW AG", "EnBW mobility+", "EnBW mobility+ AG und Co.KG",
      "EnBW mobility+ AG & Co. KG", "EnBW mobility AG und Co. KG"] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .enbwLogo)
      XCTAssertEqual(display.price, "0,54 €/kWh")
      XCTAssertEqual(display.label, "EnBW · 0,54 €/kWh")
    }
    XCTAssertEqual(note("EnBW", locale: "en_US")?.label, "EnBW · €0.54/kWh")
    for other in ["EnBW Partner GmbH", "JET / EnBW", "EnBW mobility+ Partner"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testJETPriceMatchesOnlyConfirmedOperatorNames() throws {
    for name in ["JET", "JET Strom", "JET Tankstellen Deutschland GmbH", " jet  strom "] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .jetLogo)
      XCTAssertEqual(display.price, "0,49 €/kWh")
      XCTAssertEqual(display.label, "JET · 0,49 €/kWh")
    }
    XCTAssertEqual(note("JET", locale: "en_US")?.label, "JET · €0.49/kWh")
    for other in ["JET Partner", "Jettingen", "JET / EWE Go", "Other JET Strom"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testVattenfallPriceMatchesOnlyConfirmedOperatorNames() throws {
    for name in ["Vattenfall", "Vattenfall InCharge", "Vattenfall Smarter Living GmbH", " VATTENFALL  In-Charge "] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .vattenfallLogo)
      XCTAssertEqual(display.price, "0,49 €/kWh")
      XCTAssertEqual(display.label, "Vattenfall · 0,49 €/kWh")
    }
    XCTAssertEqual(note("Vattenfall", locale: "en_US")?.label, "Vattenfall · €0.49/kWh")
    for other in ["InCharge", "Vattenfall Partner", "Other Vattenfall InCharge", "Vattenfall / JET"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testEweGoOwnPriceMatchesOnlyItsOwnOperatorNames() throws {
    for name in ["EWE Go", "EWE Go GmbH", "ewe  go", "EWEGO"] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .eweGoLogo)
      XCTAssertEqual(display.price, "0,52 €/kWh")
      XCTAssertEqual(display.label, "EWE Go · 0,52 €/kWh")
    }
    XCTAssertEqual(note("EWE Go GmbH", locale: "en_US")?.label, "EWE Go · €0.52/kWh")
    for other in ["EWE Go HOCHTIEF Ladepartner GmbH", "EWE Go Partner", "EWE", "EWE Go / Shell"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testEweGoPartnerPriceMatchesConfirmedPartnerNames() throws {
    for name in ["IONITY", "Ionity GmbH", "Fastned", "FASTNED Deutschland", "Fastned Deutschland GmbH & Co. KG",
      "Shell", "Shell Recharge", "Shell Deutschland GmbH", "ALLeGO", "Allego GmbH",
      "LEW", "LEW Natur", "LEW Natur GmbH", " lew  natur gmbh "] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .eweGoLogo)
      XCTAssertEqual(display.price, "0,62 €/kWh")
      XCTAssertEqual(display.label, "EWE Go · 0,62 €/kWh")
    }
    XCTAssertEqual(note("Fastned", locale: "en_US")?.label, "EWE Go · €0.62/kWh")
    for other in ["JET / IONITY", "ionity_ecomovement", "Fastned Partner", "Not Fastned",
      "Shell Recharge Partner", "Shell / Allego", "Allego Partner GmbH",
      "LEW Partner", "LEW Natur GmbH / EnBW", "LEW Netz"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testAudiChargingNoteMatchesOnlyPlenitudeAndUsesLocalCurrencyFormatting() throws {
    for name in ["Plenitude On The Road  S.r.l.", "PLENITUDE on the road SRL", "Plenitude On The Road", "Plenitude"] {
      let display = try XCTUnwrap(note(name))
      XCTAssertEqual(display.logo, .audiRings)
      XCTAssertEqual(display.price, "0,69 €/kWh")
      XCTAssertEqual(display.label, "Audi charging · 0,69 €/kWh")
    }
    XCTAssertEqual(note("Plenitude", locale: "en_US")?.price, "€0.69/kWh")
    for other in ["Plenitude On The Road Partner", "Not Plenitude", "POTR", "Be Charge"] {
      XCTAssertNil(note(other), other)
    }
  }

  func testOlderSourceReportShowsOnlyTheReportedCount() throws {
    let timestamp = Date(timeIntervalSince1970: 1_800_000_000)
    let reading = try ParkAvailability(knownAvailableCount: 7, knownUnavailableCount: 1,
      unknownCount: 0, totalCount: 8, lastLiveObservationAt: timestamp,
      validUntil: timestamp.addingTimeInterval(60_000), staleReportAt: timestamp)
    let locale = Locale(identifier: "de_DE")
    let text = LocalizedFormat.availability(reading, showAllUnknown: false, locale: locale) { key in
      XCTAssertEqual(key, "ride.result.availability.complete.format")
      return "%lld frei gemeldet"
    }
    XCTAssertEqual(text, "7 frei gemeldet")
  }

  func testAvailablePointFilterShowsUnknownCountWithoutClaimingConfirmedAvailability() throws {
    let reading = try ParkAvailability(knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 4, totalCount: 4)
    XCTAssertNil(LocalizedFormat.availability(reading, showAllUnknown: false))
    let text = LocalizedFormat.availability(reading, showAllUnknown: true, locale: Locale(identifier: "de")) { key in
      XCTAssertEqual(key, "ride.result.availability.partial.format")
      return "%lld als frei gemeldet, %lld unbekannt"
    }
    XCTAssertEqual(text, "0 als frei gemeldet, 4 unbekannt")
  }

  func testPhoneCountsReportedPointsPerOperatorWithoutChangingSearchCapacity() throws {
    let fixture = try Fixture()
    let coordinate = fixture.result.candidate.park.coordinate
    let park = try ChargingPark(
      id: UUID(), name: "Synthetic", coordinate: coordinate, navigationCoordinate: coordinate,
      operatorChargingPoints: [
        OperatorChargingPointSummary(name: "Plenitude", chargingPointCount: 8),
        OperatorChargingPointSummary(name: "Occupied", chargingPointCount: 5),
        OperatorChargingPointSummary(name: "Missing", chargingPointCount: 3),
      ],
      chargingPointCount: 16,
      availability: ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: 16, totalCount: 16),
      maximumPower: Kilowatts(300), sourceReferences: [])
    let result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: Meters(100), actualDrivingDistance: Meters(60_000),
        foodPOIs: []), matchingFoodPOI: nil)
    let counts = ["Plenitude": (3, 1, 4), "Occupied": (0, 2, 3), "Missing": (0, 0, 3)]
    let selections = ChargingAvailabilitySelection.operatorSelections(for: result)
    var readings: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
    for selection in selections {
      let (available, unavailable, unknown) = try XCTUnwrap(counts[selection.operatorNames[0]])
      readings[selection] = RideAvailabilityReading(
        value: try ParkAvailability(
          knownAvailableCount: available, knownUnavailableCount: unavailable,
          unknownCount: unknown, totalCount: selection.expectedChargingPoints,
          lastLiveObservationAt: available + unavailable > 0 ? fixture.now : nil),
        expiresAt: fixture.now.addingTimeInterval(300),
        refreshPending: false)
    }
    let snapshot = fixture.snapshot(result, operators: readings)
    var reads: [String] = []
    let display = ChargingPointPresentation(
      result,
      availability: { result, name in
        reads.append(name)
        return snapshot.availability(for: result, operatorName: name)
      },
      locale: Locale(identifier: "de_DE"),
      localize: { key in
        switch key {
        case "ride.result.availability.complete.format": "%lld frei gemeldet"
        case "ride.result.availability.partial.format": "%lld frei gemeldet, %lld unbekannt"
        default: "unexpected"
        }
      })
    XCTAssertEqual(reads, ["Missing", "Occupied", "Plenitude"])
    XCTAssertEqual(display.operators.map(\.name), reads)
    XCTAssertEqual(display.operators.map(\.chargingPointCount), [3, 2, 4])
    XCTAssertEqual(display.operators.map(\.status), [
      "0 frei gemeldet, 3 unbekannt", "0 frei gemeldet", "3 frei gemeldet",
    ])
    XCTAssertEqual(display.chargingPointCount, 9)
    XCTAssertEqual(result.chargingPointCount, 16)
    XCTAssertEqual(ChargingAvailabilitySelection.operatorSelections(for: result), selections)
    XCTAssertEqual(ChargingAvailabilitySelection.from([result]).first?.expectedChargingPoints, 16)
    let original = snapshot.availability(for: result, operatorName: "Plenitude")
    XCTAssertEqual(original.unknownCount, 4)
    XCTAssertEqual(original.totalCount, 8)
  }

  func testVoltageHintDescribesOnlyDisplayedPointsRegardlessOfWhetherTheyAreFree() throws {
    let fixture = try Fixture(singleOperator: true)
    func row(occupied: Int, capable: Int, reportedCapable: Int) throws
      -> ChargingPointPresentation.OperatorRow
    {
      let reading = try ParkAvailability(
        knownAvailableCount: 0, knownUnavailableCount: occupied,
        unknownCount: 4 - occupied, totalCount: 4,
        voltage800: Voltage800Counts(total: capable, reported: reportedCapable))
      let display = ChargingPointPresentation(fixture.result, availability: { _, _ in reading })
      return try XCTUnwrap(display.operators.first)
    }

    let all = try row(occupied: 4, capable: 4, reportedCapable: 4)
    XCTAssertEqual(all.chargingPointLabel, LocalizedFormat.chargingPoints(4) + " · 800 V")
    let partial = try row(occupied: 2, capable: 3, reportedCapable: 1)
    XCTAssertEqual(partial.chargingPointLabel, LocalizedFormat.chargingPoints(2) + " · 1× 800 V")
    let hidden = try row(occupied: 2, capable: 2, reportedCapable: 0)
    XCTAssertEqual(hidden.chargingPointLabel, LocalizedFormat.chargingPoints(2))
    XCTAssertEqual(hidden.status, partial.status)
    let unknown = try row(occupied: 0, capable: 3, reportedCapable: 0)
    XCTAssertEqual(unknown.chargingPointLabel, LocalizedFormat.chargingPoints(4) + " · 3× 800 V")
  }

  func testFinalPartialStatusOmitsAgeAndUnknownPoints() throws {
    let timestamp = Date(timeIntervalSince1970: 1_800_000_000)
    let reading = try ParkAvailability(
      knownAvailableCount: 3, knownUnavailableCount: 1, unknownCount: 4, totalCount: 8,
      lastLiveObservationAt: timestamp, staleReportAt: timestamp)
    let locale = Locale(identifier: "de_DE")
    let text = LocalizedFormat.availability(
      reading, showAllUnknown: true, locale: locale
    ) { key in
      XCTAssertEqual(key, "ride.result.availability.complete.format")
      return "%lld frei gemeldet"
    }
    XCTAssertEqual(text, "3 frei gemeldet")
  }

  func testDisplayedReadingStaysFixedAcrossExpiryAndNewSearchForSamePark() throws {
    let fixture = try Fixture(singleOperator: true)
    let key = try XCTUnwrap(fixture.selection.first)
    let first = try fixture.reading(free: 2, occupied: 1, total: 4, pending: true)
    XCTAssertFalse(first.value.isCurrent(at: first.expiresAt))
    let previous = fixture.snapshot(parks: [key: first])
    let displayed = previous.availability(for: fixture.result, operatorName: "Confirmed")
    XCTAssertEqual(displayed, first.value)

    let second = try fixture.reading(free: 0, occupied: 4, total: 4)
    let refreshed = fixture.snapshot(context: "new-context", parks: [key: second])
    XCTAssertEqual(refreshed.availability(for: fixture.result, operatorName: "Confirmed"), second.value)
    XCTAssertEqual(previous.availability(for: fixture.result, operatorName: "Confirmed"), displayed)
    let missing = fixture.snapshot(context: "without-status")
    XCTAssertEqual(missing.availability(for: fixture.result, operatorName: "Confirmed").unknownCount, 4)
  }

  func testRestaurantSnapshotAggregatesOnlySurvivingMembers() throws {
    let first = try Fixture()
    let second = try Fixture()
    let removed = try Fixture()
    let result = RouteSearchResult(
      candidate: first.result.candidate, relatedCandidates: [second.result.candidate],
      matchingFoodPOI: try FoodPOI(
        id: "synthetic-food", chain: .mcdonalds, name: "Synthetic restaurant",
        coordinate: Coordinate(latitude: 52, longitude: 10), distanceFromPark: Meters(100),
        openingStatus: .unknown),
      eligibleOperatorNames: ["Confirmed"],
      placeLookupCandidates: [
        removed.result.candidate, first.result.candidate, second.result.candidate,
      ]
    )
    let selections = ChargingAvailabilitySelection.operatorSelections(for: result)
    XCTAssertEqual(Set(selections.map(\.id)), [first.result.id, second.result.id])
    let snapshot = first.snapshot(result, parks: [
      first.selection[0]: try first.reading(free: 1, occupied: 0, total: 4),
      second.selection[0]: try second.reading(free: 1, occupied: 0, total: 4),
      removed.selection[0]: try removed.reading(free: 4, occupied: 0, total: 4),
    ])
    let reading = snapshot.availability(for: result, operatorName: "Confirmed")
    XCTAssertEqual(reading.knownAvailableCount, 2)
    XCTAssertEqual(reading.unknownCount, 6)
    XCTAssertEqual(result.chargingPointCount, 8)
    let display = ChargingPointPresentation(result, availability: {
      snapshot.availability(for: $0, operatorName: $1)
    })
    XCTAssertEqual(display.chargingPointCount, 2)
    XCTAssertEqual(display.operators.map(\.chargingPointCount), [2])
    XCTAssertEqual(result.placeLookupCandidates.count, 3)
  }

  func testMixedParkUsesExactOperatorBreakdownAlongsideSingleOperatorPark() throws {
    let mixed = try Fixture()
    let single = try Fixture(singleOperator: true)
    let result = RouteSearchResult(
      candidate: mixed.result.candidate, relatedCandidates: [single.result.candidate],
      matchingFoodPOI: nil)
    let parks: [ChargingAvailabilitySelection: RideAvailabilityReading] = [
      single.selection[0]: try single.reading(free: 1, occupied: 0, total: 4),
      .init(id: mixed.result.id, operatorNames: ["Confirmed", "Missing"], expectedChargingPoints: 6):
        try mixed.reading(free: 2, occupied: 4, total: 6),
    ]
    let missing = ChargingAvailabilitySelection(
      id: mixed.result.id, operatorNames: ["Missing"], expectedChargingPoints: 2)
    let snapshot = mixed.snapshot(result, parks: parks, operators: [
      mixed.selection[0]: try mixed.reading(free: 0, occupied: 4, total: 4),
      missing: try mixed.reading(free: 2, occupied: 0, total: 2),
    ])
    let confirmed = snapshot.availability(for: result, operatorName: "Confirmed")
    XCTAssertEqual(confirmed.knownAvailableCount, 1)
    XCTAssertEqual(confirmed.knownUnavailableCount, 4)
    XCTAssertEqual(confirmed.unknownCount, 3)
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Missing").knownAvailableCount, 2)

    // A park-wide count cannot be assigned to either of its operators without a breakdown.
    let partial = mixed.snapshot(result, parks: parks)
    let retained = partial.availability(for: result, operatorName: "Confirmed")
    XCTAssertEqual(retained.knownAvailableCount, 1)
    XCTAssertEqual(retained.unknownCount, 7)
    XCTAssertEqual(partial.availability(for: result, operatorName: "Missing").unknownCount, 2)
  }

  func testMissingOperatorReadingDoesNotHideAnotherOperatorsStatus() throws {
    let fixture = try Fixture()
    let result = RouteSearchResult(candidate: fixture.result.candidate, matchingFoodPOI: nil)
    let snapshot = fixture.snapshot(result, operators: [
      .init(id: result.id, operatorNames: ["Missing"], expectedChargingPoints: 2):
        try fixture.reading(free: 0, occupied: 2, total: 2)
    ])
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Confirmed").unknownCount, 4)
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Missing").knownUnavailableCount, 2)
  }

  func testLegacySnapshotAttributesOnlySingleOperatorParks() throws {
    let observation = Date(timeIntervalSince1970: 1_791_072_000)
    let single = try Fixture(
      singleOperator: true,
      snapshot: ParkAvailability(
        knownAvailableCount: 3, knownUnavailableCount: 1, unknownCount: 0, totalCount: 4,
        lastLiveObservationAt: observation))
    let mixed = try Fixture(
      snapshot: ParkAvailability(
        knownAvailableCount: 2, knownUnavailableCount: 2, unknownCount: 2, totalCount: 6,
        lastLiveObservationAt: observation))
    let result = RouteSearchResult(
      candidate: mixed.result.candidate, relatedCandidates: [single.result.candidate],
      matchingFoodPOI: nil, eligibleOperatorNames: ["Confirmed"])
    let snapshot = mixed.snapshot(result, context: nil)
    let reading = snapshot.availability(for: result, operatorName: "Confirmed")
    XCTAssertEqual(reading.knownAvailableCount, 3)
    XCTAssertEqual(reading.knownUnavailableCount, 1)
    XCTAssertEqual(reading.unknownCount, 4)
    let later = mixed.snapshot(
      result, context: nil, evaluatedAt: observation.addingTimeInterval(ParkAvailability.maximumLiveAge))
    XCTAssertEqual(later.availability(for: result, operatorName: "Confirmed").unknownCount, 8)
    XCTAssertEqual(snapshot.availability(for: result, operatorName: "Confirmed"), reading)
  }

  func testDisplayBatchesKeepEachParkUniqueAndStayWithinFiftySelections() throws {
    let members = try (0..<51).map { _ in try Fixture() }
    let selections = members.flatMap(\.selection)
    let secondOperator = ChargingAvailabilitySelection(
      id: members[0].result.id, operatorNames: ["Missing"], expectedChargingPoints: 2)
    let batches = ChargingAvailabilitySelection.displayBatches(
      selections + [secondOperator, secondOperator])
    XCTAssertEqual(batches.map(\.count), [50, 2])
    XCTAssertEqual(Set(batches.flatMap { $0 }), Set(selections + [secondOperator]))
    for batch in batches {
      XCTAssertEqual(Set(batch.map(\.id)).count, batch.count)
    }
  }

  func testPrunedOperatorCountsAndOriginalSearchEvidenceStayUntouched() throws {
    let fixture = try Fixture()
    let original = fixture.result
    let snapshot = fixture.snapshot(parks: [
      fixture.selection[0]: try fixture.reading(free: 2, occupied: 0, total: 4)
    ])
    let live = snapshot.availability(for: original, operatorName: "Confirmed")
    XCTAssertEqual(snapshot.availability(for: original, operatorName: "Missing").totalCount, 0)
    XCTAssertEqual(live.knownAvailableCount, 2)
    XCTAssertEqual(live.unknownCount, 2)
    XCTAssertEqual(live.totalCount, 4)
    XCTAssertEqual(fixture.result, original)
    XCTAssertEqual(original.candidate.park.chargingPointCount, 6)
    XCTAssertEqual(original.candidate.actualDrivingDistance, Meters(60_000))
    XCTAssertEqual(original.placeLookupCandidates, [original.candidate])
  }

  func testInconsistentCountsStayUnknownInsteadOfFallingBackToStaticAvailability() throws {
    let known = try ParkAvailability(
      knownAvailableCount: 4, knownUnavailableCount: 0, unknownCount: 0, totalCount: 4,
      lastLiveObservationAt: Date(timeIntervalSince1970: 1_791_072_000))
    let fixture = try Fixture(singleOperator: true, snapshot: known)
    // A protocol implementation can decode invalid synthesized-Codable values without the domain initializer.
    var malformed = try XCTUnwrap(
      JSONSerialization.jsonObject(with: JSONEncoder().encode(known)) as? [String: Any])
    malformed["unknownCount"] = 2
    let invalid = try JSONDecoder().decode(
      ParkAvailability.self,
      from: JSONSerialization.data(withJSONObject: malformed))
    let wrongTotal = try fixture.reading(free: 2, occupied: 0, total: 2)
    let inconsistent = RideAvailabilityReading(
      value: invalid, expiresAt: try XCTUnwrap(known.effectiveExpiry),
      refreshPending: false)
    for reading in [wrongTotal, inconsistent] {
      let snapshot = fixture.snapshot(parks: [fixture.selection[0]: reading])
      let status = snapshot.availability(for: fixture.result, operatorName: "Confirmed")
      XCTAssertEqual(status.knownAvailableCount, 0)
      XCTAssertEqual(status.unknownCount, 4)
      XCTAssertEqual(status.totalCount, 4)
    }
    XCTAssertEqual(fixture.result.availability.knownAvailableCount, 4)
  }

  func testSnapshotPreservesOriginalObservationAndServerDeadline() async throws {
    let fixture = try Fixture()
    let observation = fixture.now.addingTimeInterval(-3 * 86_400)
    let deadline = fixture.now.addingTimeInterval(1_200)
    let body = mutateAvailability(try fixture.responseObject()) {
      $0["observedAt"] = observation.ISO8601Format()
      $0["validUntil"] = deadline.ISO8601Format()
    }
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
      load: { _ in (try JSONSerialization.data(withJSONObject: body), response(status: 200)) }
    )
    let batch = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
    let reported = try XCTUnwrap(batch.candidates[fixture.result.id])
    let reading = RideAvailabilityReading(
      value: reported, expiresAt: deadline, refreshPending: false)
    let snapshot = fixture.snapshot(parks: [fixture.selection[0]: reading])
    let value = snapshot.availability(for: fixture.result, operatorName: "Confirmed")
    XCTAssertEqual(value.knownAvailableCount, 2)
    XCTAssertEqual(value.lastLiveObservationAt, observation)
    XCTAssertEqual(value.validUntil, deadline)
    XCTAssertFalse(value.isCurrent(at: deadline))
    XCTAssertEqual(snapshot.availability(for: fixture.result, operatorName: "Confirmed"), value)
  }

  #if DEBUG
    func testAvailabilityReviewUsesAutomatedBudgetOnlyForDeviceStagingAutomation() async throws {
      func header(_ environment: [String: String] = [:], arguments: [String] = [], xctest: Bool = false) -> String {
        HTTPChargingAvailabilityService.deviceStagingReviewHeader(
          environment: environment, arguments: arguments, xctestLoaded: xctest)
      }
      XCTAssertEqual(header(), "2")
      XCTAssertEqual(header(["NEXTSTOP_AUTOMATED_TEST": "1"]), "2-automated")
      XCTAssertEqual(header(["XCTestConfigurationFilePath": "fixture"]), "2-automated")
      XCTAssertEqual(header(["XCTestSessionIdentifier": "fixture"]), "2-automated")
      XCTAssertEqual(header(arguments: ["--ui-testing"]), "2-automated")
      XCTAssertEqual(header(xctest: true), "2-automated")
      let fixture = try Fixture()
      let service = HTTPChargingAvailabilityService(
        baseURL: BackendEnvironmentConfiguration.stagingURL, accessTokenProvider: TokenProvider(),
        load: { request in
          #if NEXTSTOP_INTERNAL_DEVICE_STAGING && !targetEnvironment(simulator)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-NextStop-Availability-Review"), "2-automated")
          #else
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-NextStop-Availability-Review"), "2")
          #endif
          return (try fixture.responseData(), response(status: 200))
        })
      _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
    }
  #endif

  func testRequestContainsOnlyContextAndVisibleOperatorUnitSelection() async throws {
    let fixture = try Fixture()
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
      load: { request in
        XCTAssertEqual(request.url?.path, "/v1/charging-parks/availability")
        XCTAssertEqual(request.timeoutInterval, 20)
        let body = try XCTUnwrap(
          JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["context", "candidates"])
        let candidate = try XCTUnwrap((body["candidates"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(candidate.keys), ["id", "operatorNames"])
        XCTAssertEqual(candidate["operatorNames"] as? [String], ["Confirmed"])
        return (try fixture.responseData(), response(status: 200))
      }
    )
    let result = try await service.fetchAvailability(
      context: "context", candidates: fixture.selection)
    XCTAssertEqual(result.candidates[fixture.result.id]?.knownAvailableCount, 2)
  }

  func testVoltageEvidenceDecodesWithoutMakingAvailabilityDependOnOptionalEquipment() async throws {
    let fixture = try Fixture()
    let valid = Voltage800Counts(total: 3, reported: 1)
    let samples: [(Any?, Voltage800Counts?)] = [
      (nil, nil),
      (["total": 3, "reported": 1], valid),
      (["total": 2, "reported": 3], nil),
      (["total": 4, "reported": 1], nil),
      (["total": 1], nil),
      ("malformed", nil),
    ]
    for (sample, expected) in samples {
      let body = mutateAvailability(try fixture.responseObject()) { $0["voltage800"] = sample }
      let data = try JSONSerialization.data(withJSONObject: body)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (data, response(status: 200)) })
      let batch = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
      let reading = try XCTUnwrap(batch.candidates[fixture.result.id])
      XCTAssertEqual(reading.voltage800, expected)
      XCTAssertEqual(reading.knownAvailableCount, 2)
      XCTAssertEqual(reading.unknownCount, 2)
    }
  }

  func testOptionalResearchLinksValidateTheExactHTTPSOriginWithoutChangingCounts() async throws {
    let fixture = try Fixture()
    let allowed = [
      "www.jet.de", "www.ewe-go.de", "www.enbw.com", "www.ionity.eu", "maps.ionity.eu",
      "www.aral.de", "tankstelle.aral.de", "find.shell.com", "www.allego.eu",
      "ladestopp.de", "www.pumpapp.co",
    ].map { "https://\($0)/station/123" } + [
      "https://ladestopp.de/G%C3%BCnzburg/DE%2AJET%2AE12", "https://pumpapp.co/DE*JET*E12",
    ]
    let malformed: [Any] = [
      42, NSNull(), ["href": allowed[0]], "javascript:alert(1)", "http://www.jet.de/",
      "https://www.jet.de.bad.invalid/", "https://notallowed@www.jet.de/",
      "https://www.jet.de:8443/", "https://www.jet.de/?tracking", "https://www.jet.de/#section",
      "https://www.jet.de@bad.invalid/", "https://www%2ejet.de/", "//www.jet.de/123",
      "https://127.0.0.1/a", "https://[::1]/a", "https://localhost/a", "https://10.2.3.4/a",
      "https://intranet.local/a", "https://a.internal/a", "https://a.invalid/a",
      "https://a.example.com/a", "https://a.test/", "https://a..de/a", "https://-a.de/a",
      "https://ladestopp.de/../a", "https://ladestopp.de/x/%2E%2e/a", "https://ladestopp.de/a%2Fb",
      "https://xn--pumpp-123.de/x", "https://ladestopp.de/", "https://ladestopp.de/x%5ca", "https://ladestopp.de//a", "https://ladestopp.de/%0d%0a",
      "https://ladestopp.de/%252Fa", "https://ladestopp.de/" + String(repeating: "a", count: 1_024),
    ]
    for sample in allowed.map({ $0 as Any }) + malformed {
      let json = mutateAvailability(try fixture.responseObject()) { $0["researchURL"] = sample }
      let data = try JSONSerialization.data(withJSONObject: json)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (data, response(status: 200)) })
      let batch = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
      let expected = allowed.first { $0 == sample as? String }
      XCTAssertEqual(batch.singleOperatorSources[fixture.result.id]?.first?.absoluteString, expected)
      XCTAssertEqual(batch.candidates[fixture.result.id]?.knownAvailableCount, 2)
    }
  }

  func testReviewedTotalNeedsACompleteReadingAndAtLeastOneValidSource() async throws {
    let fixture = try Fixture()
    let sources = ["https://ladestopp.de/station/42", "https://www.pumpapp.co/station/42"]
    func decode(_ count: Int, urls: [String], verified: Int?, unknown: Int = 0) async throws
      -> ChargingAvailabilityBatch
    {
      let json = mutateAvailability(try fixture.responseObject()) { value in
        value["total"] = count
        value["verifiedTotal"] = verified
        value["knownAvailable"] = count - unknown
        value["unknown"] = unknown
        value["complete"] = unknown == 0
        if count == 0 { value["observedAt"] = nil }
        value["researchURL"] = urls.first
        value["researchURLs"] = urls
      }
      let data = try JSONSerialization.data(withJSONObject: json)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { request in
          XCTAssertEqual(request.value(forHTTPHeaderField: "X-NextStop-Availability-Review"), "2")
          return (data, response(status: 200))
        })
      return try await service.fetchAvailability(context: "context", candidates: fixture.selection)
    }
    for count in [0, 2, 6, 256] {
      let batch = try await decode(count, urls: sources, verified: count)
      XCTAssertEqual(batch.singleOperatorSources[fixture.result.id]?.map(\.absoluteString), sources)
      XCTAssertEqual(batch.singleVerifiedTotals[fixture.result.id], count)
      XCTAssertEqual(batch.candidates[fixture.result.id]?.knownAvailableCount, count)
    }
    let location = "https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/"
    for (count, ids) in [(4, ["393568", "393777"]), (8, ["311059"])] {
      let links = ids.map { location + $0 }
      let batch = try await decode(count, urls: links, verified: count)
      XCTAssertEqual(batch.singleOperatorSources[fixture.result.id]?.map(\.absoluteString), links)
      XCTAssertEqual(batch.singleVerifiedTotals[fixture.result.id], count)
      XCTAssertEqual(batch.candidates[fixture.result.id]?.knownAvailableCount, count)
    }
    let invalid: [(Int, [String], Int?, Int)] = [
      (6, [], 6, 0), (6, ["https://127.0.0.1/"], 6, 0), (6, sources, nil, 0),
      (6, sources, 5, 0), (6, sources, 6, 1), (257, sources, 257, 0), (0, sources, nil, 0),
      (6, Array(repeating: sources[0], count: 21), 6, 0),
    ]
    for (count, urls, verified, unknown) in invalid {
      do {
        _ = try await decode(count, urls: urls, verified: verified, unknown: unknown)
        XCTFail("Unverified capacity must not override a registered selection")
      } catch let error as ChargingAvailabilityError { XCTAssertEqual(error, .invalidResponse) }
    }
  }

  func testChangedMixedTotalRequiresAnExactOperatorBreakdown() async throws {
    let fixture = try Fixture()
    let selection = ChargingAvailabilitySelection(
      id: fixture.result.id, operatorNames: ["Confirmed", "Missing"], expectedChargingPoints: 6)
    let url = "https://ladestopp.de/station/42"
    let aggregate: [String: Any] = [
      "knownAvailable": 1, "knownUnavailable": 1, "unknown": 0, "total": 2,
      "complete": true, "observedAt": fixture.now.ISO8601Format(),
    ]
    let removed: [String: Any] = [
      "knownAvailable": 0, "knownUnavailable": 0, "unknown": 0, "total": 0,
      "complete": true, "verifiedTotal": 0, "researchURLs": [url],
    ]
    for corrected in [true, false] {
      let body = mutateCandidate(try fixture.responseObject()) { candidate in
        candidate["operatorNames"] = selection.operatorNames
        candidate["availability"] = aggregate
        if corrected {
          candidate["operators"] = [
            ["operatorName": "Confirmed", "availability": removed],
            ["operatorName": "Missing", "availability": aggregate],
          ]
        }
      }
      let data = try JSONSerialization.data(withJSONObject: body)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (data, response(status: 200)) })
      do {
        let batch = try await service.fetchAvailability(context: "context", candidates: [selection])
        XCTAssertTrue(corrected)
        XCTAssertEqual(batch.operators[selection.id]?["Confirmed"]?.verifiedTotal, 0)
        XCTAssertNil(batch.operators[selection.id]?["Missing"]?.verifiedTotal)
        XCTAssertEqual(batch.candidates[selection.id]?.totalCount, 2)
        XCTAssertTrue(batch.singleVerifiedTotals.isEmpty)
      } catch let error as ChargingAvailabilityError {
        XCTAssertFalse(corrected)
        XCTAssertEqual(error, .invalidResponse)
      }
    }
  }

  func testFootnoteNumbersFollowVisibleGroupsAndOnlyCiteContributingReadings() throws {
    let first = try Fixture(), duplicate = try Fixture(), second = try Fixture(), third = try Fixture()
    let grouped = RouteSearchResult(
      candidate: first.result.candidate,
      relatedCandidates: [duplicate.result.candidate, second.result.candidate],
      matchingFoodPOI: try FoodPOI(
        id: "cited-food", chain: .mcdonalds, name: "Synthetic restaurant",
        coordinate: Coordinate(latitude: 52, longitude: 10), distanceFromPark: Meters(100),
        openingStatus: .unknown), eligibleOperatorNames: ["Confirmed"])
    let urls = ["one", "two", "three"].map { URL(string: "https://www.jet.de/\($0)")! }
    func cited(_ index: Int) throws -> RideAvailabilityReading {
      var reading = try first.reading(free: 0, occupied: 4, total: 4)
      reading.researchURLs = [urls[index]]
      return reading
    }
    let readings = [
      first.selection[0]: try cited(0), duplicate.selection[0]: try cited(0),
      second.selection[0]: try cited(1), third.selection[0]: try cited(2),
    ]
    func displayed(at date: Date) -> [ChargingPointPresentation] {
      ChargingPointPresentation.results(RideCandidateSearchOutcome(
        results: [grouped, third.result],
        coverage: CandidateSearchCoverage(
          status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: first.now),
        availabilityContext: "context", initialAvailability: readings, availabilityEvaluatedAt: date))
    }
    let points = displayed(at: first.now)
    let sources = points.flatMap(\.citations)
    XCTAssertEqual(sources.map(\.id), [1, 2, 3])
    XCTAssertEqual(sources.map(\.rank), [1, 1, 2])
    XCTAssertEqual(sources.map(\.url), urls)
    XCTAssertEqual(sources.map(\.operatorName), ["Confirmed", "Confirmed", "Confirmed"])
    XCTAssertEqual(points[0].operators.first?.citations.map(\.marker), ["[1]", "[2]"])
    XCTAssertEqual(points[1].operators.first?.citations.map(\.marker), ["[3]"])
    XCTAssertEqual(points[0].chargingPointCount, 12)
    XCTAssertTrue(displayed(at: first.now.addingTimeInterval(301)).flatMap(\.citations).isEmpty)
  }

  func testResponseRejectsWrongScopeTotalsFreshnessAndMalformedCounts() async throws {
    let fixture = try Fixture()
    let mutations: [([String: Any]) -> [String: Any]] = [
      {
        var value = $0
        value["context"] = "another-context"
        return value
      },
      {
        var value = $0
        value["candidates"] = []
        return value
      },
      { value in mutateCandidate(value) { $0["operatorNames"] = ["Missing"] } },
      { value in mutateCandidate(value) { $0["id"] = UUID().uuidString } },
      { value in mutateAvailability(value) { $0["total"] = 6 } },
      { value in mutateAvailability(value) { $0["knownAvailable"] = -1 } },
      { value in mutateAvailability(value) { $0["knownAvailable"] = Int.max } },
      { value in mutateAvailability(value) { $0["observedAt"] = "2026-01-01T00:00:00Z" } },
      { value in mutateAvailability(value) { $0["observedAt"] = NSNull() } },
      { value in mutateAvailability(value) { $0["validUntil"] = "invalid" } },
      { value in mutateAvailability(value) { $0["validUntil"] = fixture.now.ISO8601Format() } },
      { value in mutateAvailability(value) {
        $0["validUntil"] = fixture.now.addingTimeInterval(3_601).ISO8601Format()
      } },
      { value in mutateAvailability(value) {
        $0["validUntil"] = fixture.now.addingTimeInterval(3_600).ISO8601Format()
        $0["observedAt"] = fixture.now.addingTimeInterval(1).ISO8601Format()
      } },
    ]
    for mutation in mutations {
      let body = mutation(try fixture.responseObject())
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (try JSONSerialization.data(withJSONObject: body), response(status: 200)) }
      )
      do {
        _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
        XCTFail("Malformed availability must not override an immutable result")
      } catch let error as ChargingAvailabilityError {
        XCTAssertEqual(error, .invalidResponse)
      }
    }
  }

  func testScopedAvailabilityValidatesBreakdownWithoutDiscardingTheParkOnInvalidExtras() async throws {
    let fixture = try Fixture()
    let selection = ChargingAvailabilitySelection(
      id: fixture.result.id, operatorNames: ["Confirmed", "Missing"], expectedChargingPoints: 6)
    let timestamp = fixture.now.ISO8601Format()
    let active: [String: Any] = [
      "operatorName": "Confirmed", "refreshPending": true, "retryAfterSeconds": 12,
      "availability": [
        "knownAvailable": 2, "knownUnavailable": 0, "unknown": 2, "total": 4,
        "complete": false, "observedAt": timestamp, "staleReportAt": timestamp,
        "researchURL": "https://www.allego.eu/stations/example",
        "voltage800": ["total": 3, "reported": 2],
      ],
    ]
    let final: [String: Any] = [
      "operatorName": "Missing", "refreshPending": false,
      "availability": [
        "knownAvailable": 0, "knownUnavailable": 2, "unknown": 0, "total": 2,
        "complete": true, "observedAt": timestamp,
      ],
    ]
    func decode(_ operators: Any) async throws -> ChargingAvailabilityBatch {
      var body = mutateCandidate(try fixture.responseObject()) { candidate in
        candidate["operatorNames"] = selection.operatorNames
        candidate["refreshPending"] = true
        candidate["retryAfterSeconds"] = 12
        candidate["operators"] = operators
        candidate["availability"] = [
          "knownAvailable": 2, "knownUnavailable": 2, "unknown": 2, "total": 6,
          "complete": false, "observedAt": timestamp,
          "researchURL": "https://www.jet.de/wrong-aggregate",
          "voltage800": ["total": 3, "reported": 2],
        ]
      }
      body["refreshPending"] = true
      body["retryAfterSeconds"] = 2
      let data = try JSONSerialization.data(withJSONObject: body)
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        load: { _ in (data, response(status: 200)) })
      return try await service.fetchAvailability(context: "context", candidates: [selection])
    }
    let decoded = try await decode([final, active])
    XCTAssertEqual(decoded.refresh(for: selection.id).retryAfterSeconds, 12)
    let rows = try XCTUnwrap(decoded.operators[selection.id])
    XCTAssertTrue(decoded.singleOperatorSources.isEmpty)
    XCTAssertEqual(rows["Confirmed"]?.researchURLs.first?.absoluteString, "https://www.allego.eu/stations/example")
    XCTAssertNil(rows["Missing"]?.researchURLs.first)
    XCTAssertEqual(rows["Confirmed"]?.value.staleReportAt, fixture.now)
    XCTAssertEqual(rows["Confirmed"]?.value.voltage800, Voltage800Counts(total: 3, reported: 2))
    XCTAssertNil(rows["Missing"]?.value.voltage800)
    XCTAssertEqual(rows["Missing"]?.value.knownUnavailableCount, 2)
    XCTAssertEqual(rows["Missing"]?.refresh?.pending, false)
    var wrong = final
    wrong["availability"] = active["availability"]
    var unrelated = final
    unrelated["operatorName"] = "Unconfirmed"
    for extras: Any in [[final], [active, active], [active, wrong], [active, unrelated], "malformed"] as [Any] {
      let fallback = try await decode(extras)
      XCTAssertNil(fallback.operators[selection.id])
      XCTAssertEqual(fallback.candidates[selection.id]?.knownAvailableCount, 2)
      XCTAssertEqual(fallback.refresh(for: selection.id).retryAfterSeconds, 12)
    }
  }

  func testUnauthorizedRefreshesTokenOnceAndDoesNotRetryOtherFailures() async throws {
    let fixture = try Fixture()
    let tokens = TokenProvider()
    var attempts = 0
    let service = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: tokens,
      load: { _ in
        attempts += 1
        return (Data(), response(status: 401))
      }
    )
    do {
      _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
      XCTFail("A second 401 must fail")
    } catch let error as ChargingAvailabilityError { XCTAssertEqual(error, .unavailable) }
    XCTAssertEqual(attempts, 2)
    let refreshes = await tokens.refreshes
    XCTAssertEqual(refreshes, [false, true])
    attempts = 0
    let failing = HTTPChargingAvailabilityService(
      baseURL: URL(string: "https://example.invalid"), accessTokenProvider: tokens,
      load: { _ in
        attempts += 1
        return (Data(), response(status: 503))
      }
    )
    do {
      _ = try await failing.fetchAvailability(context: "context", candidates: fixture.selection)
      XCTFail("An unavailable endpoint must keep its request bound")
    } catch let error as ChargingAvailabilityError {
      XCTAssertEqual(error, .temporarilyUnavailable(retryAfter: 0))
    }
    XCTAssertEqual(attempts, 1)
  }

  func testRateLimitAndUnavailableReportNumericAndDateRetryAfter() async throws {
    let fixture = try Fixture()
    let retryDate = DateFormatter()
    retryDate.locale = Locale(identifier: "en_US_POSIX")
    retryDate.timeZone = TimeZone(secondsFromGMT: 0)
    retryDate.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
    let date = retryDate.string(from: fixture.now.addingTimeInterval(80))
    for (status, header, delay) in [(429, "75", 75.0), (503, date, 80.0)] {
      var attempts = 0
      let service = HTTPChargingAvailabilityService(
        baseURL: URL(string: "https://example.invalid"), accessTokenProvider: TokenProvider(),
        now: { fixture.now }, load: { _ in
          attempts += 1
          return (Data(), response(status: status, headers: ["Retry-After": header]))
        })
      do {
        _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
        XCTFail("Temporary rejection must reach the search")
      } catch let error as ChargingAvailabilityError {
        XCTAssertEqual(error, .temporarilyUnavailable(retryAfter: delay))
      }
      XCTAssertEqual(attempts, 1)
    }
  }

  func testTerminalResponsesAndExcessiveBackoffAreNotRetried() async throws {
    let fixture = try Fixture()
    for (status, headers) in [(400, [:]), (403, [:]), (409, [:]), (429, ["Retry-After": "86400"])] {
      var attempts = 0
      let service = HTTPChargingAvailabilityService(baseURL: URL(string: "https://example.invalid"),
        accessTokenProvider: TokenProvider(), load: { _ in
          attempts += 1
          return (Data(), response(status: status, headers: headers))
        })
      do {
        _ = try await service.fetchAvailability(context: "context", candidates: fixture.selection)
        XCTFail("Rejected requests must fail")
      } catch let error as ChargingAvailabilityError {
        XCTAssertEqual(error, status == 409 ? .contextUnavailable : .unavailable)
      }
      XCTAssertEqual(attempts, 1)
    }
  }
}

private actor TokenProvider: SearchAccessTokenProviding {
  var refreshes: [Bool] = []
  func accessToken(forceRefresh: Bool) async throws -> String {
    refreshes.append(forceRefresh)
    return "synthetic-access-token-for-availability-tests"
  }
}

private struct Fixture {
  let now = Date(timeIntervalSince1970: 1_791_072_000)
  let result: RouteSearchResult
  init(singleOperator: Bool = false, snapshot: ParkAvailability? = nil) throws {
    let count = singleOperator ? 4 : 6
    var summaries = [try OperatorChargingPointSummary(name: "Confirmed", chargingPointCount: 4)]
    if !singleOperator {
      summaries.append(try OperatorChargingPointSummary(name: "Missing", chargingPointCount: 2))
    }
    let coordinate = try Coordinate(latitude: 52, longitude: 10)
    let park = try ChargingPark(
      id: UUID(), name: "Synthetic", coordinate: coordinate, navigationCoordinate: coordinate,
      operatorChargingPoints: summaries, chargingPointCount: count,
      availability: snapshot
        ?? ParkAvailability(
          knownAvailableCount: 0, knownUnavailableCount: 0, unknownCount: count, totalCount: count),
      maximumPower: Kilowatts(300), sourceReferences: []
    )
    result = RouteSearchResult(
      candidate: EnrichedChargingParkCandidate(
        park: park, distanceFromRoute: Meters(100), actualDrivingDistance: Meters(60_000),
        foodPOIs: []),
      matchingFoodPOI: nil, eligibleOperatorNames: ["Confirmed"]
    )
  }
  var selection: [ChargingAvailabilitySelection] { ChargingAvailabilitySelection.from([result]) }

  func reading(free: Int, occupied: Int, total: Int, pending: Bool = false) throws
    -> RideAvailabilityReading
  {
    let value = try ParkAvailability(
      knownAvailableCount: free, knownUnavailableCount: occupied,
      unknownCount: total - free - occupied, totalCount: total, lastLiveObservationAt: now,
      validUntil: now.addingTimeInterval(300))
    return RideAvailabilityReading(
      value: value, expiresAt: now.addingTimeInterval(300),
      refreshPending: pending)
  }

  func snapshot(
    _ display: RouteSearchResult? = nil, context: String? = "context",
    evaluatedAt: Date? = nil,
    parks: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:],
    operators: [ChargingAvailabilitySelection: RideAvailabilityReading] = [:]
  ) -> RideAvailabilitySnapshot {
    RideAvailabilitySnapshot(RideCandidateSearchOutcome(
      results: [display ?? result],
      coverage: CandidateSearchCoverage(
        status: .complete, activeSourceIDs: [], unavailableSourceIDs: [], projectionUpdatedAt: now),
      availabilityContext: context, initialAvailability: parks, initialOperatorAvailability: operators,
      availabilityEvaluatedAt: evaluatedAt ?? now))
  }

  func responseObject() throws -> [String: Any] {
    [
      "context": "context", "generatedAt": now.ISO8601Format(),
      "expiresAt": now.addingTimeInterval(3_600).ISO8601Format(),
      "refreshPending": false,
      "candidates": [
        [
          "id": result.id.uuidString, "operatorNames": ["Confirmed"],
          "availability": [
            "knownAvailable": 2, "knownUnavailable": 0, "unknown": 2, "total": 4, "complete": false,
            "observedAt": now.ISO8601Format(),
          ],
        ]
      ],
    ]
  }
  func responseData() throws -> Data {
    try JSONSerialization.data(withJSONObject: responseObject())
  }
}

private func response(status: Int, headers: [String: String]? = nil) -> HTTPURLResponse {
  HTTPURLResponse(
    url: URL(string: "https://example.invalid/v1/charging-parks/availability")!, statusCode: status,
    httpVersion: nil, headerFields: headers)!
}

private func mutateCandidate(_ original: [String: Any], _ mutation: (inout [String: Any]) -> Void)
  -> [String: Any]
{
  var value = original
  var candidates = value["candidates"] as! [[String: Any]]
  mutation(&candidates[0])
  value["candidates"] = candidates
  return value
}

private func mutateAvailability(
  _ original: [String: Any], _ mutation: (inout [String: Any]) -> Void
) -> [String: Any] {
  mutateCandidate(original) { candidate in
    var availability = candidate["availability"] as! [String: Any]
    mutation(&availability)
    candidate["availability"] = availability
  }
}
