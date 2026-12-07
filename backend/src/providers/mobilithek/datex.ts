import type { AvailabilityState } from "../../domain/normalized-charging.js";
import { directPublications } from "./sources.js";
import { instant, list, LiveObservations, record, requireFresh, type GermanLiveFeed } from "./observations.js";

/** The public download is one DATEX publication. A delta only describes the EVSEs it explicitly names. */
export function readGermanDatex(provider: keyof typeof directPublications, payload: unknown, fetchedAt: string): GermanLiveFeed {
  const container = record(record(payload).messageContainer);
  const exchange = record(container.exchangeInformation);
  const protocol = record(record(exchange.exchangeContext).codedExchangeProtocol).value;
  if (protocol !== "deltaPush" && protocol !== "deltaPull" && protocol !== "snapshotPush" && protocol !== "snapshotPull") {
    throw new Error("Unsupported DATEX II exchange mode.");
  }
  const dynamic = record(exchange.dynamicInformation);
  if (record(dynamic.exchangeStatus).value !== "online" || (dynamic.completedPayload !== undefined && dynamic.completedPayload !== true)) throw new Error("DATEX II feed is offline or incomplete.");
  const observedAt = instant(dynamic.messageGenerationTimestamp);
  requireFresh(observedAt, fetchedAt);
  const descriptor = directPublications[provider];
  const rows = new LiveObservations(provider, `https://mobilithek.info/offers/${descriptor.publication}`, fetchedAt);
  for (const wrapper of list(container.payload)) {
    const publication = record(record(wrapper).aegiEnergyInfrastructureStatusPublication);
    const header = publication.headerInformation === undefined ? undefined : record(publication.headerInformation);
    if (header?.informationStatus !== undefined && record(header.informationStatus).value !== "real") {
      throw new Error("DATEX II publication is not real-time operational data.");
    }
    const creator = record(publication.publicationCreator);
    if (creator.country !== "DE" || creator.nationalIdentifier !== descriptor.creator) throw new Error("Unexpected DATEX II publisher.");
    const publicationTime = instant(publication.publicationTime);
    requireFresh(publicationTime, fetchedAt);
    for (const siteValue of list(publication.energyInfrastructureSiteStatus)) {
      const site = record(siteValue);
      for (const stationValue of list(site.energyInfrastructureStationStatus ?? [])) {
        const station = record(stationValue);
        for (const pointValue of list(station.refillPointStatus ?? [])) {
          try {
            const point = record(record(pointValue).aegiElectricChargingPointStatus);
            const facilities = [site, station, point].map(facilityConditions);
            const state = availabilityUnderConditions(point.status, facilities);
            const updated = point.lastUpdated ?? (protocol.startsWith("delta") ? station.lastUpdated ?? publicationTime : undefined);
            rows.add(record(point.reference).idG, state ?? "unknown", updated, { point, facilities });
            if (state === undefined) rows.quarantineCount++;
          } catch { rows.quarantineCount++; }
        }
      }
    }
  }
  return rows.result(protocol.startsWith("snapshot") ? "snapshot" : "delta", observedAt);
}

function enumValue(field: unknown): unknown {
  if (field === undefined) return undefined;
  return field !== null && typeof field === "object" && "value" in field ? field.value ?? null : null;
}

function facilityConditions(facility: Readonly<Record<string, unknown>>) {
  return { opening: enumValue(facility.openingStatus), operation: enumValue(facility.operationStatus), available: facility.isAvailable };
}

const closed = new Set<unknown>(["closed", "closedOnHoliday", "closedOnMaintenance", "temporarilyClosed"]);
const inoperative = new Set<unknown>(["notInOperation", "notInOperationAbnormal", "technicalDefect"]);

function availabilityUnderConditions(status: unknown, facilities: readonly ReturnType<typeof facilityConditions>[]): AvailabilityState | undefined {
  if (facilities.some(f => f.available === false || closed.has(f.opening) || inoperative.has(f.operation))) return "out_of_service";
  const state = datexStatus(enumValue(status));
  if (state === "available" && facilities.some(f => (f.opening !== undefined && f.opening !== "open") ||
    (f.operation !== undefined && f.operation !== "inOperation") || (f.available !== undefined && f.available !== true))) return "unknown";
  return state;
}

function datexStatus(value: unknown): AvailabilityState | undefined {
  switch (value) {
    case "available": return "available";
    case "occupied": case "charging": return "occupied";
    case "reserved": return "reserved";
    case "blocked": case "outOfOrder": case "outOfStock": case "faulted": case "inoperative":
    case "unavailable": case "removed": case "planned": return "out_of_service";
    case "unknown": case "extendedG": return "unknown";
    default: return undefined;
  }
}
