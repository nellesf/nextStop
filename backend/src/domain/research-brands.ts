const operators = {
  "JET Tankstellen Deutschland GmbH": "jet",
  "EWE Go GmbH": "ewe",
  "EnBW mobility+ AG und Co.KG": "enbw",
  "IONITY GmbH": "ionity",
  "Aral Pulse": "aral",
  "BP Europa SE": "aral",
  "Shell Deutschland GmbH": "shell",
  "Allego GmbH": "allego",
  "LEW Natur GmbH": "lew",
  "Plenitude On The Road S.r.l.": "plenitude",
  "Fastned Deutschland GmbH & Co. KG": "other",
  "E.ON Drive Infrastructure GmbH": "other",
  "Numbat GmbH": "other",
  "Tesla Germany GmbH": "other",
  "Pfalzwerke AG": "other",
  "Circle K Deutschland GmbH": "other",
  "Autostrom plus GmbH": "other",
} as const;

export function researchBrand(operator: string) {
  operator = operator.trim().replace(/\s+/gu," ");
  return Object.hasOwn(operators, operator) ? operators[operator as keyof typeof operators] : undefined;
}

/** The seven brands approved for exclusive hosted availability research. */
export function researchWebBrand(operator: string) {
  const brand = researchBrand(operator);
  switch (brand) {
    case "jet": case "ewe": case "enbw": case "ionity": case "aral": case "shell": case "allego":
      return brand;
    default: return undefined;
  }
}
