import { createHmac, timingSafeEqual } from "node:crypto";

import { isPowerAnchors } from "./candidate-availability.js";

export interface SnapshotPayload {
  readonly powerAnchors?: readonly string[];
  /** Freeze row-level freshness across pages. Older snapshot tokens omitted this field. */
  readonly availabilityAsOf?: number;
  readonly germanStatusPolicy?: "lastReported";
  readonly availabilityExpiresAt?: number;
  readonly availabilityNonce?: string;
  readonly kind: "snapshot";
  readonly version: 3;
  readonly projectionId: string;
  readonly foodProjectionId: string | null;
  readonly availabilitySnapshotIds: readonly string[];
  readonly requestFingerprint: string;
}

export interface CursorPayload {
  readonly kind: "cursor";
  readonly version: 3;
  readonly projectionId: string;
  readonly foodProjectionId: string | null;
  readonly availabilitySnapshotIds: readonly string[];
  readonly requestFingerprint: string;
  readonly lowerBoundMeters: number;
  readonly parkId: string;
}

export class InvalidPaginationTokenError extends Error {
  constructor() {
    super("The pagination token is invalid or does not belong to this search.");
    this.name = "InvalidPaginationTokenError";
  }
}

export class SignedPaginationCodec {
  private readonly secret: Buffer;

  constructor(secret: string) {
    this.secret = Buffer.from(secret, "utf8");
    if (this.secret.byteLength < 32) {
      throw new Error("SNAPSHOT_SIGNING_KEY must contain at least 32 UTF-8 bytes.");
    }
  }

  encode(payload: SnapshotPayload | CursorPayload): string {
    // Keep corrected snapshots within the existing 512-character transport limit.
    // Only the signed addresses of the proofs cross the client boundary.
    const wire = payload.kind==="snapshot" && payload.powerAnchors ? [
      3,"power",payload.projectionId,payload.foodProjectionId,payload.requestFingerprint,
      payload.availabilityNonce,payload.availabilityExpiresAt,
      Buffer.from(payload.powerAnchors.join("").replaceAll("-",""),"hex").toString("base64url"),
    ] : payload;
    const encodedPayload = Buffer.from(JSON.stringify(wire), "utf8").toString("base64url");
    return `${encodedPayload}.${this.sign(encodedPayload)}`;
  }

  decodeSnapshot(token: string): SnapshotPayload {
    const value = this.decode(token);
    if (
      value.kind !== "snapshot" ||
      !isUUID(value.projectionId) ||
      !isOptionalUUID(value.foodProjectionId) ||
      !isSnapshotIds(value.availabilitySnapshotIds) ||
      !isFingerprint(value.requestFingerprint) ||
      (value.germanStatusPolicy !== undefined && value.germanStatusPolicy !== "lastReported") ||
      (value.availabilityAsOf !== undefined &&
        (!Number.isSafeInteger(value.availabilityAsOf) || value.availabilityAsOf <= 0 ||
          value.availabilityAsOf > 8_640_000_000_000_000 || value.availabilitySnapshotIds.length === 0)) ||
      (value.powerAnchors !== undefined && (!value.availabilityNonce || !isPowerAnchors(value.powerAnchors))) ||
      (value.availabilityNonce !== undefined && (!isUUID(value.availabilityNonce) || !value.availabilityExpiresAt)) ||
      (value.availabilityExpiresAt !== undefined &&
        (!Number.isSafeInteger(value.availabilityExpiresAt) || value.availabilityExpiresAt <= 0 ||
          value.availabilitySnapshotIds.length !== 0))
    ) {
      throw new InvalidPaginationTokenError();
    }
    return value;
  }

  decodeCursor(token: string): CursorPayload {
    const value = this.decode(token);
    if (
      value.kind !== "cursor" ||
      !isUUID(value.projectionId) ||
      !isOptionalUUID(value.foodProjectionId) ||
      !isSnapshotIds(value.availabilitySnapshotIds) ||
      !isFingerprint(value.requestFingerprint) ||
      !Number.isSafeInteger(value.lowerBoundMeters) ||
      value.lowerBoundMeters < 0 ||
      !isUUID(value.parkId)
    ) {
      throw new InvalidPaginationTokenError();
    }
    return value;
  }

  private decode(token: string): SnapshotPayload | CursorPayload {
    const [encodedPayload, encodedSignature, extra] = token.split(".");
    if (encodedPayload === undefined || encodedSignature === undefined || extra !== undefined) {
      throw new InvalidPaginationTokenError();
    }
    const actualSignature = Buffer.from(encodedSignature, "base64url");
    const expectedSignature = Buffer.from(this.sign(encodedPayload), "base64url");
    if (
      actualSignature.byteLength !== expectedSignature.byteLength ||
      !timingSafeEqual(actualSignature, expectedSignature)
    ) {
      throw new InvalidPaginationTokenError();
    }
    try {
      let parsed: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
      if (Array.isArray(parsed) && parsed.length===8 && parsed[0]===3 && parsed[1]==="power" && typeof parsed[7]==="string") {
        const wire:unknown[] = parsed;
        const ids = Buffer.from(parsed[7],"base64url").toString("hex");
        if (!ids.length || ids.length%32) throw new InvalidPaginationTokenError();
        parsed = {kind:"snapshot", version:3, projectionId:wire[2],foodProjectionId:wire[3],
          requestFingerprint:wire[4],availabilityNonce:wire[5],availabilityExpiresAt:wire[6],
          availabilitySnapshotIds:[],powerAnchors:ids.match(/.{32}/gu)?.map(id=>
            id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/u,"$1-$2-$3-$4-$5"))};
      }
      if (!isTokenObject(parsed) || parsed.version !== 3) {
        throw new InvalidPaginationTokenError();
      }
      return parsed;
    } catch (error) {
      if (error instanceof InvalidPaginationTokenError) {
        throw error;
      }
      throw new InvalidPaginationTokenError();
    }
  }

  private sign(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("base64url");
  }
}

function isTokenObject(value: unknown): value is SnapshotPayload | CursorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value.kind === "snapshot" || value.kind === "cursor") &&
    "version" in value &&
    value.version === 3 &&
    "projectionId" in value &&
    typeof value.projectionId === "string" &&
    "foodProjectionId" in value &&
    (value.foodProjectionId === null || typeof value.foodProjectionId === "string") &&
    "availabilitySnapshotIds" in value &&
    Array.isArray(value.availabilitySnapshotIds) &&
    "requestFingerprint" in value &&
    typeof value.requestFingerprint === "string"
  );
}

function isOptionalUUID(value: string | null): boolean {
  return value === null || isUUID(value);
}

function isSnapshotIds(value: readonly string[]): boolean {
  return (
    value.length <= 32 &&
    value.every(isUUID) &&
    new Set(value).size === value.length &&
    value.toSorted().every((item, index) => item === value[index])
  );
}

function isUUID(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
    value,
  );
}

function isFingerprint(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}
