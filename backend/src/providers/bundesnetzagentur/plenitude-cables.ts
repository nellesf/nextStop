import type { NormalizedChargingLocation } from "../../domain/normalized-charging.js";
import type { BundesnetzagenturCSVRecord, BundesnetzagenturHeader } from "./csv-record.js";

const authorityOperator = "Plenitude On The Road S.r.l.";
const registerCable = /^DE\*(?:BEC|PLN)\*H([0-9]{6})[-*]([123])$/u;
// Also disqualify competing mentions in compact, modern or malformed legacy rows.
// Some submissions miss the country/EVSE marker or spell the old issuer BSE.
const cableMention = /(?:DE?|D)?[*]?(?:BEC|PLN|BSE)[*]?E?H?([0-9]{6})[-*]?([123])(?![0-9])/giu;
const sourceKey = (cabinet: string, cable: string) => "DEPLNEH" + cabinet + cable;

export class PlenitudeRegisterClaims {
  private readonly mentioned = new Set<string>();
  private readonly repeated = new Set<string>();

  observe(record: BundesnetzagenturCSVRecord): void {
    for (let slot = 1; slot <= 6; slot++) {
      const field = record[("EVSE-ID" + slot) as BundesnetzagenturHeader];
      if (!field || !/(?:BEC|PLN|BSE)/iu.test(field)) continue;
      for (const match of field.matchAll(cableMention)) {
        const key = sourceKey(match[1]!, match[2]!);
        if (this.mentioned.has(key)) this.repeated.add(key);
        else this.mentioned.add(key);
      }
    }
  }

  isReportedOperator(operator: string): boolean {
    return operator.trim().replace(/\s+/gu, " ") === authorityOperator;
  }

  identify(location: NormalizedChargingLocation, raw: BundesnetzagenturCSVRecord): NormalizedChargingLocation {
    const chargingPoints = location.chargingPoints.map((point, index) => {
      if (!point.nativeIdentity || point.canonicalEVSEIdentity || point.identityDecision !== "unresolved") return point;
      const lines = point.nativeIdentity.split(/\r?\n/u);
      const powers = raw[("Nennleistung Stecker" + (index + 1)) as BundesnetzagenturHeader].split(";");
      if (lines.length !== point.connectors.length || lines.length !== powers.length || lines.length > 2) return point;
      const keys: string[] = [];
      let cabinet: string | undefined;
      for (const [i, line] of lines.entries()) {
        const matched = registerCable.exec(line.trim());
        const power = powers[i]?.trim() ?? "";
        if (!matched || (cabinet && cabinet !== matched[1]) || !/^[1-9]\d*(?:,0+)?$/u.test(power) ||
          Number(power.replace(",", ".")) !== point.connectors[i]?.maximumPowerKW) return point;
        cabinet = matched[1]!;
        const key = sourceKey(cabinet, matched[2]!);
        if (!this.mentioned.has(key) || this.repeated.has(key)) return point;
        keys.push(key);
      }
      return { ...point, sourceReference: { ...point.sourceReference, plenitudeCableKeys: keys } };
    });
    return { ...location, chargingPoints };
  }
}
