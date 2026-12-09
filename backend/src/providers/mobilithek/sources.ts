import type { DataAttribution, QualityTier } from "../../domain/candidate-search.js";
import type { GermanLiveProviderId } from "../../domain/live-provider.js";

export const relayBase = "https://api.mobidata-bw.de/ocpdb/api/public";
const dataset = "https://mobidata-bw.de/dataset/e-ladesaulen";

interface RelaySource {
  readonly relay: string;
  readonly license: "cc-zero" | "cc-by/4.0";
  readonly contributor: string | null;
  readonly prefix?: string;
}

export const providers: Readonly<Record<GermanLiveProviderId, RelaySource>> = {
  chargecloud: { relay: "datex2_chargecloud", license: "cc-zero", contributor: null, prefix: "DE" },
  tesla_de: { relay: "datex2_tesla", license: "cc-zero", contributor: null, prefix: "DETSLE" },
  ewe_go: { relay: "datex2_ewe", license: "cc-zero", contributor: "EWE", prefix: "DEEWEE" },
  enbw: { relay: "datex2_enbw", license: "cc-by/4.0", contributor: "EnBW AG", prefix: "DEEBWE" },
  ionity_ecomovement: { relay: "datex2_ecomovement", license: "cc-by/4.0", contributor: "Eco-Movement" },
};

export const germanInventoryDescriptors = [
  { id: "chargecloud", name: "chargecloud GmbH", qualityTier: "operator" },
  { id: "tesla_de", name: "Tesla Germany GmbH", qualityTier: "operator" },
  { id: "ewe_go", name: "EWE Go", qualityTier: "operator" },
  { id: "enbw", name: "EnBW AG", qualityTier: "operator" },
  { id: "ionity_ecomovement", name: "Eco-Movement", qualityTier: "open_data" },
] as const satisfies readonly { id: GermanLiveProviderId; name: string; qualityTier: QualityTier }[];

// Only these dynamic publications also support anonymous DATEX II downloads.
export const directPublications = {
  chargecloud: { publication: "980862594474274816", creator: "DE-NAP-chargecloud GmbH" },
  tesla_de: { publication: "953843379766972416", creator: "DE-NAP-TSL" },
} as const;

export function relaySourceMetadata(payload: unknown, provider: GermanLiveProviderId): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || !("items" in payload) || !Array.isArray(payload.items)) {
    throw new Error("Invalid charging source catalogue.");
  }
  const expected = providers[provider];
  const rows = (payload.items as unknown[]).filter((row): row is Record<string, unknown> =>
    typeof row === "object" && row !== null && "uid" in row && row.uid === expected.relay);
  const source = rows[0];
  if (rows.length !== 1 || !source || source.attribution_license !== expected.license ||
    (expected.contributor !== null && source.attribution_contributor !== expected.contributor)) {
    throw new Error("Charging source or attribution has changed.");
  }
  return source;
}

export const germanLiveAttributions: readonly DataAttribution[] = [
  {
    id: "mobi_data_bw", name: "MobiData BW / NVBW",
    notice: "MobiData BW / NVBW · chargecloud GmbH, Tesla Germany GmbH und EWE Go. Ladepunktdaten durch nextStop zugeordnet und vereinheitlicht.",
    licenseName: "Datenlizenz Deutschland – Namensnennung – Version 2.0",
    licenseURL: "https://www.govdata.de/dl-de/by-2-0", transportName: "MobiData BW", transportURL: dataset,
  },
  {
    id: "enbw_ecomovement", name: "EnBW AG und Eco-Movement",
    notice: "EnBW AG und Eco-Movement · CC BY 4.0. Ladepunktdaten durch nextStop zugeordnet und vereinheitlicht.",
    licenseName: "Creative Commons Namensnennung 4.0 International",
    licenseURL: "https://creativecommons.org/licenses/by/4.0/", transportName: "MobiData BW", transportURL: dataset,
  },
];
