// Short labels are authoritative only in the dedicated publisher feed and with its EVSE issuer.
export const dedicatedGermanOperatorLabels = [
  { provider: "ewe_go", label: "DE*EWE", issuer: "DEEWEE", registered: "EWE Go GmbH" },
  { provider: "enbw", label: "ENBW", issuer: "DEEBWE", registered: "EnBW mobility+ AG und Co.KG" },
] as const;
