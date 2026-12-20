import { embeddedJSON, fresh, matchesAddress, normalized, record, records } from "./shared-page.js";
import type { ResearchSite, VerifiedSiteStatus } from "./types.js";

type Row = Record<string, unknown>;

/** Match both halves of the EWE Go finder widget by the specific location
 * requested. The address catalog alone is not evidence of availability. */
function query(queries: Row[], key: string, now: number) {
  const found = queries.filter(row => Array.isArray(row.queryKey) && row.queryKey[0] === key);
  const state = found[0]?.state;
  if (found.length !== 1 || !record(state) || state.status !== "success" ||
      typeof state.dataUpdatedAt !== "number" || !fresh(state.dataUpdatedAt, now) || !records(state.data)) return;
  return { rows: state.data, updated: state.dataUpdatedAt };
}

export function eweStatus(site: ResearchSite, id: number, html: string, now: number):
  Pick<VerifiedSiteStatus, "free" | "observedAt"> | undefined {
  const widget = embeddedJSON(html, "<script>window.__ubSfSsr=");
  if (!record(widget) || typeof widget.renderedAt !== "string" || !fresh(Date.parse(widget.renderedAt), now) ||
      !record(widget.state) || !record(widget.state.queries) || !records(widget.state.queries.queries)) return;
  const queries = widget.state.queries.queries;
  const addresses = query(queries, "getAllLocations", now)?.rows.filter(row => row.id === id ||
    matchesAddress(site, row.city, row.zip, row.streetAndNumber));
  const live = query(queries, "getDetailedLocations", now);
  if (!live) return;
  const details = live.rows.filter(row => row.id === id);
  const address = addresses?.[0];
  const detail = details[0];
  if (addresses?.length !== 1 || !address || address.id !== id || address.country !== "DE" ||
      address.name !== "EWE Go Ladestation" || !matchesAddress(site, address.city, address.zip, address.streetAndNumber) ||
      details.length !== 1 || !detail || typeof detail.streetAndNumber !== "string" ||
      normalized(detail.streetAndNumber) !== normalized(site.street + " " + site.houseNumber) ||
      !records(detail.evData)) return;

  const remaining = [...site.powerKW];
  const seen = new Set<string>();
  let free = 0;
  for (const cabinet of detail.evData) {
    if (!records(cabinet.supplyEquipments) || !cabinet.supplyEquipments.length) return;
    for (const evse of cabinet.supplyEquipments) {
      if (typeof evse.uid !== "string" || !evse.uid.trim() || seen.has(evse.uid) ||
          !records(evse.connectors) || evse.connectors.length !== 1) return;
      seen.add(evse.uid);
      const plug = evse.connectors[0];
      if (plug?.standard !== "IEC_62196_T2_COMBO" || plug.powerType !== "DC" || typeof plug.maxPower !== "number") return;
      const index = remaining.indexOf(plug.maxPower / 1000);
      if (index < 0) return;
      remaining.splice(index, 1);
      if (evse.status === "AVAILABLE") free++;
      else if (evse.status !== "CHARGING" && evse.status !== "OCCUPIED") return;
    }
  }
  return remaining.length === 0 ? { free, observedAt: new Date(live.updated).toISOString() } : undefined;
}
