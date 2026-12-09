import { candidateLimit, coordinate, couldBelongToOperator, identifiesTarget, jetDirectoryTarget, readObservation, searchRows, singleCandidate,
  type ViaFreiObservation, type ViaFreiSite } from "./observation.js";
import { readPowerGroups } from "./power-groups.js";
import { ViaFreiTransport } from "./transport.js";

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

  async read(site: ViaFreiSite): Promise<ViaFreiObservation | null> {
    const now = this.now().getTime();
    while (this.started.length && this.started[0]! <= now - 60_000) this.started.shift();
    if (this.active >= maximumConcurrentReads || this.started.length >= maximumReadsPerMinute) {
      throw new Error("ViaFrei site request limit reached.");
    }
    this.active++;
    this.started.push(now);
    try {
      const deadline = AbortSignal.timeout(12_000);
      let result = await this.transport.search(site, candidateLimit, deadline);
      const rows = searchRows(result);
      const saturated = rows.length >= candidateLimit;
      // Operator filtering omits anonymous sites, which may be legitimate EDRI candidates.
      if (saturated && site.operator !== "jet") throw new Error("ViaFrei neighbourhood is incomplete.");
      let row = singleCandidate(rows, site);
      if (rows.length !== 1) {
        let target = row ? { ...coordinate(row), siteId: row.siteId } : null;
        if (saturated) {
          if (!row && rows.some(other => couldBelongToOperator(other, site))) throw new Error("ViaFrei neighbourhood is incomplete.");
          const directory = await this.transport.search(site, candidateLimit, deadline, "JET");
          const verified = jetDirectoryTarget(searchRows(directory), site);
          if (!verified || (row ? !identifiesTarget(row, verified) : !/^site-\d{1,32}$/u.test(verified.siteId))) {
            throw new Error("ViaFrei JET directory is inconclusive.");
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
