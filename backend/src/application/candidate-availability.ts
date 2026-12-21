import { createHmac, timingSafeEqual } from "node:crypto";
import { minimumPowerOptions, type MinimumPowerKW, type ParkAvailability } from "../domain/candidate-search.js";

import type { LiveProviderId } from "../domain/live-provider.js";
import { maximumSwissRefreshEVSEs, refreshRequest, type LiveRefreshTarget } from "./live-refresh-request.js";

export const availabilityLimits = {
  maximumCandidates: 50, maximumOperators: 20, maximumBodyBytes: 131_072, maximumResponseBytes: 262_144,
  maximumSiteRefreshesPerRead: 5,
  contextLifetimeSeconds: 3_600, maximumAgeSeconds: 300, refreshAfterSeconds: 60,
} as const;

export function isPowerAnchors(value:unknown):value is readonly string[] {
  return Array.isArray(value) && value.length>0 && value.length<=availabilityLimits.maximumSiteRefreshesPerRead &&
    new Set(value).size===value.length && value.every(id=>typeof id==="string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id));
}

export interface AvailabilityContext {
  /** Transport capability, set after decoding and never taken from the token. */
  readonly acceptsReview?: boolean;
  /** Derived from authenticated Staging requests only. Never read from the signed search context. */
  readonly deviceReview?: true;
  readonly powerAnchors?: readonly string[];
  readonly nonce?: string;
  readonly germanStatusPolicy?: "lastReported";
  readonly projectionId: string;
  readonly candidateKind: "park" | "campus";
  readonly minimumPowerKW: MinimumPowerKW;
  readonly expiresAt: number;
}
export interface AvailabilitySelection { readonly id: string; readonly operatorNames: readonly string[] }
export interface AvailabilityRequest {
  readonly context: string;
  readonly candidates: readonly AvailabilitySelection[];
}
interface RefreshHint {
  readonly refreshPending?: boolean;
  readonly retryAfterSeconds?: number;
}
interface OperatorAvailability extends RefreshHint {
  readonly operatorName: string;
  readonly availability: ParkAvailability;
}
interface AvailabilityCandidate extends AvailabilitySelection, RefreshHint {
  readonly availability: ParkAvailability;
  readonly operators?: readonly OperatorAvailability[];
}
export interface AvailabilityResponse {
  readonly context: string;
  readonly generatedAt: string;
  readonly expiresAt: string;
  readonly refreshPending: boolean;
  readonly retryAfterSeconds?: number;
  readonly candidates: readonly AvailabilityCandidate[];
}
/** Private demand evidence, restricted to points whose status is still unknown. */
export interface OperatorRefreshScope {
  readonly providers: readonly LiveProviderId[];
  readonly swissEVSEKeys: readonly string[];
  readonly siteIds: readonly string[];
  readonly siteRefreshPending: boolean;
  readonly siteRetryAt: Date | null;
}
export interface AvailabilityReading {
  read(context: AvailabilityContext, candidates: readonly AvailabilitySelection[], now: Date): Promise<{
    readonly candidates: AvailabilityResponse["candidates"];
    readonly refreshScopes?: ReadonlyMap<string, ReadonlyMap<string, OperatorRefreshScope>>;
    readonly refreshProviders: readonly LiveProviderId[];
    readonly swissEVSEKeys?: readonly string[];
    readonly refreshSiteIds?: readonly string[];
    readonly powerGroupSiteIds?: readonly string[];
    readonly siteRefreshPending?: boolean;
    readonly missingStatusSiteIds?: readonly string[];
    readonly siteRetryAt?: Date;
  }>;
}
export interface LiveRefreshSignaling {
  signal(target: LiveRefreshTarget, demandStartedAt?: number): Promise<boolean>;
}
export interface CandidateAvailabilityReading {
  read(request: AvailabilityRequest, acceptsReview?: boolean, deviceReview?: boolean): Promise<AvailabilityResponse>;
}
export class InvalidAvailabilityContextError extends Error {
  constructor() { super("Availability context or selection is invalid or expired."); this.name = "InvalidAvailabilityContextError"; }
}

/** Separate token purpose: never accepts a pagination or access token. Contains no route or user identifier. */
export class AvailabilityContextCodec {
  constructor(private readonly secret: string) {
    if (Buffer.byteLength(secret) < 32) throw new Error("Availability signing key must have at least 32 bytes.");
  }
  encode(context: AvailabilityContext): string {
    const body = Buffer.from(JSON.stringify({ kind: "availability", version: 1, ...context })).toString("base64url");
    return `${body}.${this.sign(body).toString("base64url")}`;
  }
  decode(token: string, now: Date): AvailabilityContext {
    try {
      if (token.length > 1_024) throw new InvalidAvailabilityContextError();
      const [body, signature, extra] = token.split(".");
      if (body === undefined || signature === undefined || extra !== undefined) throw new InvalidAvailabilityContextError();
      const actual = Buffer.from(signature, "base64url"), expected = this.sign(body);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new InvalidAvailabilityContextError();
      const value: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      if (typeof value !== "object" || value === null || !("kind" in value) || value.kind !== "availability" ||
          !("version" in value) || value.version !== 1 || !("projectionId" in value) ||
          typeof value.projectionId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value.projectionId) ||
          !("candidateKind" in value) || (value.candidateKind !== "park" && value.candidateKind !== "campus") ||
          !("minimumPowerKW" in value) || !minimumPowerOptions.includes(value.minimumPowerKW as MinimumPowerKW) ||
          ("powerAnchors" in value && (!isPowerAnchors(value.powerAnchors) || !("nonce" in value))) ||
          ("nonce" in value && (typeof value.nonce !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value.nonce))) ||
          ("germanStatusPolicy" in value && value.germanStatusPolicy !== "lastReported") ||
          !("expiresAt" in value) || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) ||
          value.expiresAt <= now.getTime() || value.expiresAt > now.getTime() + availabilityLimits.contextLifetimeSeconds * 1_000) {
        throw new InvalidAvailabilityContextError();
      }
      return { ...("powerAnchors" in value && isPowerAnchors(value.powerAnchors) ? { powerAnchors:value.powerAnchors } : {}),
        ...("nonce" in value && typeof value.nonce === "string" ? { nonce: value.nonce } : {}), projectionId: value.projectionId, candidateKind: value.candidateKind,
        ...("germanStatusPolicy" in value ? { germanStatusPolicy: "lastReported" as const } : {}),
        minimumPowerKW: value.minimumPowerKW as MinimumPowerKW, expiresAt: value.expiresAt };
    } catch { throw new InvalidAvailabilityContextError(); }
  }
  private sign(body: string): Buffer { return createHmac("sha256", this.secret).update("nextstop-availability-v1:").update(body).digest(); }
}

function boundedResponse(response: AvailabilityResponse): AvailabilityResponse {
  // The request is limited to 128 KiB. Only a second copy of the operator names
  // plus per-operator DTOs can push a valid response over the legacy app's limit.
  if (!response.candidates.some(candidate => candidate.operators) ||
      Buffer.byteLength(JSON.stringify(response)) <= availabilityLimits.maximumResponseBytes) return response;
  // Keep the entire operator breakdown of a reviewed park, including its citations.
  const reduced={ ...response, candidates: response.candidates.map(({operators,...summary}) =>
    operators?.some(o=>o.availability.researchURL || o.availability.verifiedTotal!==undefined)
      ? {...summary,operators} : summary) };
  if (Buffer.byteLength(JSON.stringify(reduced))>availabilityLimits.maximumResponseBytes) {
    throw new Error("Cannot deliver a complete cited availability response.");
  }
  return reduced;
}

function refreshHint(delay: number) {
  return Number.isFinite(delay) ? { refreshPending: true, retryAfterSeconds: delay } : { refreshPending: false };
}

export class CandidateAvailability implements CandidateAvailabilityReading {
  constructor(private readonly codec: AvailabilityContextCodec, private readonly repository: AvailabilityReading,
    private readonly refresh: LiveRefreshSignaling, private readonly now: () => Date = () => new Date()) {}
  async read(request: AvailabilityRequest, acceptsReview=false, deviceReview=false): Promise<AvailabilityResponse> {
    const now = this.now(), context = this.codec.decode(request.context, now);
    if (request.candidates.length < 1 || request.candidates.length > availabilityLimits.maximumCandidates ||
        new Set(request.candidates.map(({ id }) => id)).size !== request.candidates.length ||
        request.candidates.some(({ operatorNames }) => operatorNames.length < 1 ||
          operatorNames.length > availabilityLimits.maximumOperators || new Set(operatorNames).size !== operatorNames.length)) {
      throw new InvalidAvailabilityContextError();
    }
    const result = await this.repository.read(acceptsReview
      ? { ...context, acceptsReview, ...(deviceReview && { deviceReview: true as const }) }
      : context, request.candidates, now);
    // Only this secondary request waits for a bounded internal acknowledgement, never provider I/O.
    const targets: LiveRefreshTarget[] = [];
    const missingStatusSites = new Set(result.missingStatusSiteIds);
    const sites = [...new Set(result.refreshSiteIds)].sort((a, b) => Number(missingStatusSites.has(b)) - Number(missingStatusSites.has(a)))
      .slice(0, availabilityLimits.maximumSiteRefreshesPerRead);
    for (const anchorLocationId of sites) {
      targets.push({ providerId: "viafrei", projectionId: context.projectionId, anchorLocationId,
        ...(result.powerGroupSiteIds?.includes(anchorLocationId) ? { includePowerGroups: true } : {}) });
    }
    const swiss = [...new Set(result.swissEVSEKeys)].sort();
    for (const provider of new Set(result.refreshProviders)) {
      if (provider === "ich_tanke_strom" && swiss.length > 0) {
        // A subsequent read will request only remaining points. Bound demand
        // even for a request spanning many campuses.
        targets.push({ providerId: provider, evseKeys: swiss.slice(0, maximumSwissRefreshEVSEs) });
      } else {
        targets.push(provider);
      }
    }
    // Rereads and operator breakdowns share the same signed search lifetime.
    // Never use a client-supplied timestamp or send this value to a publisher.
    const demandStartedAt = context.expiresAt - availabilityLimits.contextLifetimeSeconds * 1_000;
    const retryDelays = await Promise.all(targets.map(async (target) => {
      try { return await this.refresh.signal(target, demandStartedAt) ? 2 : Infinity; }
      catch {
        return typeof target !== "string" && target.providerId === "viafrei" && missingStatusSites.has(target.anchorLocationId)
          ? availabilityLimits.refreshAfterSeconds : Infinity;
      }
    }));
    const siteDelay = (pending: boolean | undefined, at: Date | null | undefined) => {
      const retry = at && +at > +now && +at < context.expiresAt
        ? Math.min(availabilityLimits.refreshAfterSeconds, Math.ceil((+at - +now) / 1_000)) : Infinity;
      return pending ? Math.min(2, retry) : retry;
    };
    // Keep the original aggregate acknowledgement for older clients. New clients
    // should wait only for work that could resolve this selection's missing data.
    const overall = Math.min(...retryDelays, siteDelay(result.siteRefreshPending, result.siteRetryAt));
    const delayFor = (scope: OperatorRefreshScope | undefined, availability: ParkAvailability) => {
      if (!scope || !availability.unknown) return Infinity;
      let delay = siteDelay(scope.siteRefreshPending, scope.siteRetryAt);
      targets.forEach((target, index) => {
        const applies = typeof target === "string" ? scope.providers.includes(target)
          : target.providerId === "viafrei" ? scope.siteIds.includes(target.anchorLocationId)
          : target.evseKeys.some(key => scope.swissEVSEKeys.includes(key));
        if (applies) delay = Math.min(delay, retryDelays[index] ?? Infinity);
      });
      return delay;
    };
    const candidates = result.candidates.map(candidate => {
      const scopes = result.refreshScopes?.get(candidate.id);
      if (!scopes) return candidate;
      if (!candidate.operators) {
        const delay = Math.min(...candidate.operatorNames.map(name => delayFor(scopes.get(name), candidate.availability)));
        return { ...candidate, ...refreshHint(delay) };
      }
      let delay = Infinity;
      const operators = candidate.operators.map(operator => {
        const retry = delayFor(scopes.get(operator.operatorName), operator.availability);
        delay = Math.min(delay, retry);
        return { ...operator, ...refreshHint(retry) };
      });
      return { ...candidate, ...refreshHint(delay), operators };
    });
    return boundedResponse({ context: request.context, generatedAt: now.toISOString(), expiresAt: new Date(context.expiresAt).toISOString(),
      ...refreshHint(overall), candidates });
  }
}

export class HTTPRefreshSignal implements LiveRefreshSignaling {
  private readonly url: string;
  constructor(url: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.username !== "" || parsed.password !== "" ||
        parsed.hostname !== "worker" || parsed.port !== "8091" || parsed.pathname !== "/refresh" || parsed.search !== "" || parsed.hash !== "") {
      throw new Error("LIVE_REFRESH_URL must be the private worker endpoint.");
    }
    if (Buffer.byteLength(token) < 32) throw new Error("LIVE_REFRESH_TOKEN must have at least 32 bytes.");
    this.url = parsed.toString();
  }
  async signal(target: LiveRefreshTarget): Promise<boolean> {
    const response = await this.fetcher(this.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(1_000),
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify(refreshRequest(target)) });
    await response.body?.cancel();
    if (typeof target !== "string" && (response.status === 408 || response.status === 429 || response.status >= 500)) {
      throw new Error("Site refresh could not be acknowledged.");
    }
    return response.status === 202;
  }
}
