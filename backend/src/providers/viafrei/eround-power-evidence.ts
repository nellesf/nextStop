import type { OperatorPowerSite } from "../../domain/operator-power.js";
import { nearERoundCompetitor } from "./eround-directory.js";
import directory from "./eround-directory.generated.json" with { type: "json" };
import autostrom from "./eround-autostrom.generated.json" with { type: "json" };
import type { ERoundStaticReceipt } from "./eround-metered-pairs.js";
import { eroundCatalogueSeedHash } from "./eround-seeds.js";
import { registerCCS } from "./reviewed-site-addresses.js";

const hour = 3_600_000;
function instant(value: Date | null | undefined): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/** Reuse only full DATEX confirmations. An EVSE status or the bundled directory
 * alone never authorizes a power correction. No publisher request is made. */
export function eroundPowerEvidence(receipt: ERoundStaticReceipt | undefined, asOf: Date): readonly OperatorPowerSite[] {
  if (!receipt) return [];
  const { knownVersion, verifiedVersion, checkedAt, publishedAt, seedHash, bodyHash, neighbours } = receipt;
  if (!instant(knownVersion) || !instant(verifiedVersion) || !instant(checkedAt) || !instant(publishedAt) || !instant(asOf) ||
      +knownVersion !== +verifiedVersion || +verifiedVersion > +checkedAt || +checkedAt > +asOf ||
      Math.abs(+publishedAt - +verifiedVersion) > hour || +publishedAt > +checkedAt || +checkedAt - +publishedAt > 48 * hour ||
      (seedHash !== eroundCatalogueSeedHash && seedHash !== directory.sourceSHA256) ||
      typeof bodyHash !== "string" || !/^[a-f0-9]{64}$/u.test(bodyHash) ||
      !neighbours || typeof neighbours !== "object" || Array.isArray(neighbours)) return [];

  const result: OperatorPowerSite[] = [];
  const seeds = [directory, autostrom];
  if (seeds.some(seed => bodyHash === seed.sourceSHA256 && +publishedAt !== Date.parse(seed.publishedAt))) return [];
  for (const seed of seeds) {
    if (seed === autostrom && seedHash !== eroundCatalogueSeedHash) continue;
    const original = bodyHash === seed.sourceSHA256;
    if (+publishedAt < Date.parse(seed.publishedAt)) continue;
    // Only sites with globally unique installation numbers in the seed qualify.
    // The publication reader rechecks each native EVSE, operator, pin, address,
    // sole DC Combo 2 socket and exact wattage before writing the site key.
    for (const site of seed.sites) {
      const rivals = neighbours[site.id];
      if (!Array.isArray(rivals) || nearERoundCompetitor(site, [], rivals)) continue;
      const pair = site.stations.length === 1 && site.stations[0]!.points.length === 2;
      const proof = neighbours[(pair ? "metered-pair:" : "power-installations:") + site.id];
      if (!original && (!Array.isArray(proof) || proof.length !== 0)) continue;
      for (const station of site.stations) {
        result.push({
          providerId: "eround", locationId: site.id, installationId: station.id,
          operatorName: site.operator, postalCode: site.postalCode, latitude: station.latitude, longitude: station.longitude,
          sourceUrl: seed.source, contentHash: bodyHash, observedAt: publishedAt.toISOString(), fetchedAt: checkedAt.toISOString(),
          points: station.points.map(p => ({evseKey: p.evse, powerKW: p.kw, connector: registerCCS})),
        });
      }
    }
  }
  return result;
}
