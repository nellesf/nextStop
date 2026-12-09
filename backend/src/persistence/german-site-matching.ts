export const normalizedSiteText = (sql: string) => `trim(regexp_replace(replace(lower(${sql}), 'ß', 'ss'), '[[:space:]]+', ' ', 'g'))`;
// The relay may publish a brand or DE*CPO code instead of the legal business name.
export const normalizedSiteOperator = (sql: string) => {
  const words = `trim(regexp_replace(regexp_replace(lower(${sql}), '^de[*]([a-z0-9]{3})$', '\\1'),
    '[^[:alnum:]]+', ' ', 'g'))`;
  return `regexp_replace(${words}, '( (gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$', '')`;
};
export const sameSiteOperator = (a: string, b: string) => `(${a} NOT IN ('','unknown','unbekannt') AND ${b} NOT IN ('','unknown','unbekannt') AND (${a} = ${b}
  OR (length(${a}) >= 3 AND ${b} LIKE ${a} || ' %')
  OR (length(${b}) >= 3 AND ${a} LIKE ${b} || ' %')))`;
