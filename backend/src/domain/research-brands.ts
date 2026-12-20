const operators = {
  "JET Tankstellen Deutschland GmbH": "jet",
  "EWE Go GmbH": "ewe",
  "EnBW mobility+ AG und Co.KG": "enbw",
  "IONITY GmbH": "ionity",
  "Aral Pulse": "aral",
  "BP Europa SE": "aral",
  "Shell Deutschland GmbH": "shell",
  "Allego GmbH": "allego",
} as const;

export function researchBrand(operator: string) {
  return Object.hasOwn(operators, operator) ? operators[operator as keyof typeof operators] : undefined;
}

export function hasStationPageReader(brand: ReturnType<typeof researchBrand>): boolean {
  return brand === "jet" || brand === "ewe" || brand === "shell";
}
