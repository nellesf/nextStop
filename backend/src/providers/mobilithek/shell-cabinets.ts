import type { GermanSingleConnectorPoint, GermanSiteInventory } from "../../domain/live-provider.js";
import { digest } from "./observations.js";

const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)";
const sourceCabinet = /^DE\*TNM\*EGL(49\*02\*(\d{4})\*\d{2})\*(\d+)$/u;
const hardwareOutlet = /^([a-f0-9]{32})-(\d+)$/u;
type Cabinet = NonNullable<GermanSingleConnectorPoint["shellCabinet"]>;

// The full relay catalogue may contradict a cabinet claim even at a location whose
// equipment is incomplete. Withdraw only this extra evidence when that happens.
export class ShellCabinetCatalogue {
  private readonly owners = new Map<string, string | null>();
  private readonly outlets = new Map<string, Cabinet>();
  private readonly siteNumbers = new Map<string, string>();

  private claim(key: string, owner: string): void {
    const previous = this.owners.get(key);
    this.owners.set(key, previous === undefined || previous === owner ? owner : null);
  }

  recordSite(locationId: string, name: unknown): void {
    const match = typeof name === "string" && /^Shell Recharge OBN (\d{4}) - .+$/u.exec(name);
    if (match) {
      this.siteNumbers.set(locationId,match[1]!);
      this.claim("obn:" + match[1],locationId);
    }
  }

  recordOutlet(locationId: string, evseId: unknown, originalUid: unknown): void {
    const source = typeof evseId === "string" ? sourceCabinet.exec(evseId) : null;
    const hardware = typeof originalUid === "string" ? hardwareOutlet.exec(originalUid) : null;
    const cabinet = source?.[1]?.replaceAll("*", "-");
    if (cabinet) this.claim(cabinet,locationId);
    if (hardware) this.claim(hardware[1]!,locationId + ":" + (cabinet ?? ""));
    if (source && cabinet && hardware && source[3] === hardware[2] && /^[12]$/u.test(source[3]!) &&
      source[2] === this.siteNumbers.get(locationId)) {
      this.outlets.set(source[0].replaceAll("*", ""), { registerKey: cabinet, hardwareId: hardware[1]! });
    }
  }

  attach(site: GermanSiteInventory): GermanSiteInventory {
    if (site.operatorName !== "Shell Deutschland GmbH" || !/^Shell Recharge-[1-9]\d*$/u.test(site.nativeSiteId) ||
      this.owners.get("obn:" + this.siteNumbers.get(site.locationId)) !== site.locationId) return site;
    const points: GermanSingleConnectorPoint[] = [];
    const groups = new Map<string, GermanSingleConnectorPoint[]>();
    for (const point of site.points) {
      const cabinet = this.outlets.get(point.evseKey);
      if (!cabinet || point.connector !== ccs || this.owners.get(cabinet.registerKey) !== site.locationId ||
        this.owners.get(cabinet.hardwareId) !== site.locationId + ":" + cabinet.registerKey) return site;
      const enriched = { ...point,shellCabinet:cabinet };
      points.push(enriched);
      const group = groups.get(cabinet.registerKey) ?? [];
      group.push(enriched);
      groups.set(cabinet.registerKey,group);
    }
    for (const group of groups.values()) {
      const [a,b] = group;
      if (group.length !== 2 || !a || !b || a.powerKW !== b.powerKW ||
        a.shellCabinet?.hardwareId !== b.shellCabinet?.hardwareId ||
        !a.evseKey.endsWith("1") || !b.evseKey.endsWith("2")) return site;
    }
    return { ...site, points, contentHash: digest({ sourceHash: site.contentHash, points }) };
  }
}
