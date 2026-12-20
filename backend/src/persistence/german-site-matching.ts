export const normalizedSiteText = (sql: string) => `trim(regexp_replace(replace(lower(${sql}), 'ß', 'ss'), '[[:space:]]+', ' ', 'g'))`;

// OCPI may put a German house number first. Move only an unambiguous number
// token and expand the standard street abbreviation immediately before it.
// Retain the house-number suffix, ranges and all other street punctuation.
export function normalizedSiteAddress(sql: string): string {
  const houseNumber = "[0-9]+[a-z]?(?:[-/][0-9]+[a-z]?)?";
  const joinedSuffix = `regexp_replace(regexp_replace(${normalizedSiteText(sql)}, ' ([0-9]+) ([a-z])$', ' \\1\\2'),
    '^([0-9]+) ([a-z]) ', '\\1\\2 ')`;
  const streetFirst = `regexp_replace(${joinedSuffix}, '^(${houseNumber}) ([^0-9 ].*[^0-9 ])$', '\\2 \\1')`;
  return `regexp_replace(${streetFirst}, 'str[.](?= ${houseNumber}$)', 'strasse')`;
}

// In ordinary inventories a standalone final Str can omit its period.
// Keep names ending in the letters "str" and house number ranges distinct.
export function inventoryAddress(sql: string): string {
  const expanded = normalizedSiteAddress(sql);
  return `regexp_replace(${expanded}, '([[:alpha:]]) (?:strasse|str)(?= [0-9]+[a-z]?$)', '\\1strasse')`;
}
// The relay may publish a brand or DE*CPO code instead of the legal business name.
export const normalizedSiteOperator = (sql: string) => {
  const words = `trim(regexp_replace(regexp_replace(lower(${sql}), '^de[*]([a-z0-9]{3})$', '\\1'),
    '[^[:alnum:]]+', ' ', 'g'))`;
  return `regexp_replace(${words}, '( (gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$', '')`;
};
export const sameSiteOperator = (a: string, b: string) => `(${a} NOT IN ('','unknown','unbekannt') AND ${b} NOT IN ('','unknown','unbekannt') AND (${a} = ${b}
  OR (length(${a}) >= 3 AND ${b} LIKE ${a} || ' %')
  OR (length(${b}) >= 3 AND ${a} LIKE ${b} || ' %')))`;
