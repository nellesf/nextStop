import { needsGeographicProof, readGeographicSite, smallerReport } from "./geographic-site.js";
import { geodesicDistanceMeters } from "../../domain/geodesy.js";
import { germanCrossPostcodeMatchRadiusMeters } from "../../domain/live-provider.js";
import { eroundDirectoryTarget, eroundInventoryHash } from "./eround-directory.js";
import { autostromInventoryHash, autostromOperator } from "./eround-seeds.js";
import { eroundCatalogueTransferMilliseconds, eroundRegisterCheckMilliseconds } from "./eround-publication.js";
import { candidateLimit, coordinate, couldBelongToOperator, coversEDRIAddress, identifiesTarget, namedDirectoryTarget, readObservation, searchRows, singleCandidate,
  type ViaFreiObservation, type ViaFreiSite } from "./observation.js";
import { readPowerGroups } from "./power-groups.js";
import { TemporaryViaFreiFailure, ViaFreiTransport } from "./transport.js";
import { readVaylensGroups } from "./vaylens-groups.js";
import { readERoundGroup } from "./eround-power-groups.js";

export type { ViaFreiObservation, ViaFreiPowerGroup, ViaFreiSite } from "./observation.js";

const maximumConcurrentReads = 2;
const maximumReadsPerMinute = 12;

/** Fetch only one verified public operator inventory on demand. A failed transfer
 * throws; a successfully read site that cannot be matched yields no observation. */
export class ViaFreiClient {
  private readonly transport: ViaFreiTransport;
  private readonly started: number[] = [];
  private active = 0;

  constructor(fetcher: typeof fetch = fetch, private readonly now: () => Date = () => new Date()) {
    this.transport = new ViaFreiTransport(fetcher, now);
  }

  async read(site: ViaFreiSite, signal?: AbortSignal): Promise<ViaFreiObservation | null> {
    signal?.throwIfAborted();
    const now = this.now().getTime();
    while (this.started.length && this.started[0]! <= now - 60_000) this.started.shift();
    if (this.active >= maximumConcurrentReads || this.started.length >= maximumReadsPerMinute) {
      throw new TemporaryViaFreiFailure("ViaFrei site request limit reached.");
    }
    this.active++;
    this.started.push(now);
    try {
      // One identity per admitted site, even when two reads share a caller's
      // cancellation signal. Each actual transport starts its own timeout.
      const deadline = AbortSignal.any(signal ? [signal] : []);
      if (site.operator === "eround") {
        const proofDeadline = AbortSignal.any([deadline,
          AbortSignal.timeout(eroundRegisterCheckMilliseconds + eroundCatalogueTransferMilliseconds)]);
        const target = await eroundDirectoryTarget(site, proofDeadline);
        if (!target) return await readERoundGroup(site, this.transport, proofDeadline, this.now, deadline);
        const verifiedSite = { ...site, address:target.address, city:target.city, postalCode:target.postalCode,
          verifiedERound: {siteId:target.siteId, operator:target.publisherOperator, numberless:target.numberless} };
        const result = await this.transport.search(target, 1, deadline);
        const rows = searchRows(result);
        const row = rows.length === 1 ? singleCandidate(rows, verifiedSite, target.siteId) : null;
        if (!row || !identifiesTarget(row, target) || !target.matchesEquipment(row)) return null;
        if (site.postalCode !== target.postalCode && geodesicDistanceMeters(site,coordinate(row)) > germanCrossPostcodeMatchRadiusMeters) return null;
        const observation = readObservation(verifiedSite, row, result, this.now().toISOString());
        if (!observation) return null;
        const inventoryHash = site.registerOperator === autostromOperator ? autostromInventoryHash : eroundInventoryHash;
        const full = { ...observation, ...(site.meteredPair ? {meteredPair: site.meteredPair} : {}), inventoryHash,
          ...(target.accessoryPowerKW ? {accessoryPowerKW:target.accessoryPowerKW} : {}),
          ...(target.catalogueHash ? {catalogueHash:target.catalogueHash} : {}) };
        if (!site.includePowerGroups) return full;
        return await readPowerGroups(verifiedSite, row, full, this.transport, deadline, this.now, target.verifiedOutlets);
      }
      if (site.operator === "vaylens") {
        const directory = await this.transport.search(site, candidateLimit, deadline, "LEW");
        if (new Set(site.registerPoints?.map(p => p.powerKW)).size > 1) {
          return await readVaylensGroups(site, directory, this.transport, deadline, this.now);
        }
        const target = namedDirectoryTarget(directory, site);
        if (!target) return null;
        const result = await this.transport.search(target, 1, deadline);
        const rows = searchRows(result);
        const row = rows.length === 1 ? singleCandidate(rows, site) : null;
        if (!row || !identifiesTarget(row, target)) return null;
        return readObservation(site, row, result, this.now().toISOString());
      }
      let result = await this.transport.search(site, candidateLimit, deadline);
      const rows = searchRows(result);
      if (needsGeographicProof(site)) return await readGeographicSite(site, rows, this.transport, deadline, this.now);
      const saturated = rows.length >= candidateLimit;
      if (saturated && site.operator === "edri" && !coversEDRIAddress(rows, site)) {
        throw new Error("ViaFrei neighbourhood is incomplete.");
      }
      let row = singleCandidate(rows, site);
      if (!row && site.verifyGeographicSite) {
        const verified = await readGeographicSite(site, rows, this.transport, deadline, this.now);
        if (verified || !saturated || site.operator !== "jet") return verified;
      }
      if (rows.length !== 1) {
        // Use the existing isolation request to verify the smaller CCS group.
        // Keep the separate directory requirement for a saturated JET result.
        if (row && site.verifyGeographicSite && !(saturated && site.operator === "jet") && smallerReport(row, site)) {
          return await readGeographicSite(site, rows, this.transport, deadline, this.now, row.siteId);
        }
        let target = row ? { ...coordinate(row), siteId: row.siteId } : null;
        if (saturated && site.operator === "jet") {
          if (!row && rows.some(other => couldBelongToOperator(other, site))) throw new Error("ViaFrei neighbourhood is incomplete.");
          const directory = await this.transport.search(site, candidateLimit, deadline, "JET");
          const verified = namedDirectoryTarget(directory, site);
          if (!verified || (row ? !identifiesTarget(row, verified) : !/^site-\d{1,32}$/u.test(verified.siteId))) {
            throw new Error("ViaFrei operator directory is inconclusive.");
          }
          target = verified;
        }
        if (!target) return null;
        // The MCP places attributions on the entire result. Isolate the same public
        // station to bind its status to its actual publisher and distribution terms.
        result = await this.transport.search(target, 1, deadline);
        const isolated = searchRows(result);
        if (isolated.length !== 1) return null;
        row = singleCandidate(isolated, site);
        if (!row || row.siteId !== target.siteId || (saturated && !identifiesTarget(row, target))) return null;
      }
      if (!row) return null;
      const full = readObservation(site, row, result, this.now().toISOString());
      if (!full || !site.includePowerGroups) return full;
      return await readPowerGroups(site, row, full, this.transport, deadline, this.now);
    } finally {
      this.active--;
    }
  }
}
