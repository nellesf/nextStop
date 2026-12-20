import { normalizeOICPEVSEIdentity } from "../../domain/evse-identity.js";
import { embeddedJSON, fresh, matchesAddress, record, records } from "./shared-page.js";
import type { ResearchSite, VerifiedSiteStatus } from "./types.js";

function uniqueEquipment(site: ResearchSite, data: Record<string, unknown>): boolean {
  const count = site.powerKW.length;
  const ids = data.evse_ids;
  const ocpi = data.ocpi_evse_ids;
  if (!Array.isArray(ids) || ids.length !== count || new Set(ids).size !== count ||
      !ids.every(id => typeof id === "string" && /^\d+$/u.test(id)) ||
      !Array.isArray(ocpi) || ocpi.length !== count) return false;
  const keys = new Set<string>();
  for (const id of ocpi) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9*]+$/u.test(id)) return false;
    const key = normalizeOICPEVSEIdentity(id);
    if (!key || keys.has(key)) return false;
    keys.add(key);
  }
  const register = (site.registerKeys ?? []).filter(key => key.trim().length);
  const matched = new Set(register.map(normalizeOICPEVSEIdentity));
  return matched.size === register.length && [...matched].every(key => !!key && keys.has(key));
}

function only(value: unknown, expected: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === expected;
}

function power(value: unknown): number | undefined {
  return typeof value === "string" && /^[1-9]\d{0,3}(?:\.0+)?$/u.test(value) ? Number(value) : undefined;
}

/** Shell provides two explicit counts. A generic availability label can be
 * "unknown" even when both the CCS group and station report matching counts.
 * Require one CCS group spanning every unique EVSE. */
export function shellStatus(site: ResearchSite, url: string, id: string, html: string, now: number):
  Pick<VerifiedSiteStatus, "free" | "observedAt"> | undefined {
  const page = embeddedJSON(html, '<script data-page="app" type="application/json">');
  if (!record(page) || page.component !== "pages/LocationPage" || page.url !== new URL(url).pathname ||
      !record(page.props) || !record(page.props.location)) return;
  const location = page.props.location;
  if (location.location_id !== id || location.site_status !== "Active" || location.country_code !== "DE" ||
      typeof location.formatted_address !== "string" || !record(location.ev_charging)) return;
  const address = location.formatted_address.split(",").map(value => value.trim());
  if (address.length !== 4 || address[3] !== "DE" || !matchesAddress(site, address[2], address[1], address[0])) return;

  const data = location.ev_charging;
  const free = data.available_charging_points;
  if (!only(data.operator_name, "Shell Recharge") || !only(data.connector_types, "type_2_combo") ||
      data.charging_points !== site.powerKW.length || !uniqueEquipment(site, data) ||
      !records(data.connector_data) || data.connector_data.length !== 1 ||
      typeof free !== "number" || !Number.isInteger(free) || free < 0 || free > site.powerKW.length ||
      typeof data.availability_updated !== "string" || !fresh(Date.parse(data.availability_updated), now)) return;
  const group = data.connector_data[0];
  if (group?.type !== "type_2_combo" || group.total !== data.charging_points || group.available !== free ||
      power(group.max_power) !== power(data.max_power) || !site.powerKW.every(kw => kw === power(group.max_power))) return;
  const statuses = free > 0 ? ["available"] : ["unavailable", "occupied"];
  if (typeof group.status !== "string" || !statuses.includes(group.status) ||
      (data.charging_point_availability !== "unknown" && data.charging_point_availability !== group.status)) return;
  return { free, observedAt: new Date(data.availability_updated).toISOString() };
}
