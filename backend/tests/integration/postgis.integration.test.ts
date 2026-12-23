import { verifyMerklingen } from "./merklingen.js";
import { verifyLocalSitePower } from "./local-site-power.js";
import { verifyLandsberg } from "./landsberg.js";
import { verifyPreferredAvailability } from "./preferred-availability.js";
import { verifySearchScopedAvailability } from "./search-scoped-availability.js";
import { verifyTeslaVoltage } from "./tesla-voltage.js";
import { verifyPartialSiteAvailability } from "./partial-site-availability.js";
import { verifyQualifiedSiteAccessories } from "./qualified-site-accessories.js";
import { verifySecondaryConnectorPower } from "./fastned-secondary-power.js";
import { verifyERoundMeteredRegister } from "./eround-metered-register.js";
import { verifyLichtendorf } from "./lichtendorf.js";
import { verifyPowerGroup } from "./power-group.js";
import { verifyPreferredOperators } from "./preferred-operators.js";
import { verifyOperatorPower } from "./operator-power.js";
import { verifyMotorwayServiceAreas } from "./motorway-service-areas.js";
import { verifyReviewedMotorway } from "./reviewed-motorway.js";
import { verifyUnpairedMotorwayServiceAreas } from "./unpaired-motorway-service-areas.js";
import assert from "node:assert/strict";
import { verifyGermanLiveAvailability } from "./german-live-regression.js";
import { verifyGermanStateWriter } from "./german-state-writer.js";
import { verifyReviewedGermanSite } from "./reviewed-german-site.js";
import { verifyAugsburgNamedSite } from "./augsburg-named-site.js";
import { verifyViaFreiGeographicSite } from "./viafrei-geographic-site.js";
import { verifyViaFreiSiteAvailability } from "./viafrei-site-availability.js";
import { verifyMeteredSiteAvailability } from "./eround-metered-availability.js";
import { verifyIdentifiedERoundSites } from "./eround-identified-sites.js";
import { verifyAutostromERoundSites } from "./eround-autostrom.js";
import { verifyERoundPowerGroups } from "./eround-power-groups.js";
import { verifyERoundSiteAvailability } from "./eround-site-availability.js";
import { verifyChargePointOutletIdentity } from "./chargepoint-identity.js";
import { verifyAllegoOutletIdentity } from "./allego-identity.js";
import { verifyPowerGroupAvailability } from "./power-group-availability.js";
import { verifyFriedbergEnbwRecovery } from "./friedberg-enbw-recovery.js";
import { verifyPlenitudeCables } from "./plenitude-cable-availability.js";
import { verifyRegisterSiteNames } from "./register-site-names.js";
import { verifyGeographicSiteAvailability } from "./geographic-site-availability.js";
import { verifyMultiConnectorAvailability } from "./multi-connector-availability.js";
import { verifyCircleKCabinetAvailability } from "./circle-k-cabinet-availability.js";
import { verifyCircleKSiteSpellings } from "./circle-k-site-spellings.js";
import { verifyShellCabinets } from "./shell-cabinet-availability.js";
import { verifyEweLegacySiteAvailability } from "./ewe-legacy-site-availability.js";
import { verifyEweMixedSite } from "./ewe-mixed-site.js";
import { verifyConfirmedOperatorInventoryProjection } from "./confirmed-operator-inventory-projection.js";
import { verifyReviewedCapacities } from "./reviewed-capacity.js";
import { verifyConfirmedSiteCapacity } from "./confirmed-site-capacity.js";
import { verifyAvailabilityRetention } from "./availability-retention-regression.js";
import { verifyDemandLiveAvailability } from "./demand-live-availability-regression.js";
import { verifyTargetedSwiss } from "./targeted-swiss.js";
import { verifyFoodProjectionStatistics } from "./food-projection-statistics-regression.js";
import { verifyMonthlyIngestion } from "./monthly-ingestion-regression.js";
import { randomUUID } from "node:crypto";
import { UserErrorReports, UserErrorReportConflictError, UserErrorReportWithdrawnError, UserErrorReportCapacityError, UserErrorReportAuthorizationError, hashReportSecret } from "../../src/application/user-error-reports.js";
import { createApp } from "../../src/api/app.js";
import { PostgresUserErrorReportRepository } from "../../src/persistence/postgres-user-error-reports.js";
import { manageUserErrorReports } from "../../src/jobs/manage-user-error-reports.js";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { Pool } from "pg";
import { verifyRuntimeOperations } from "./runtime-operations-regression.js";

import { assertProjectionBuildRegression } from "./projection-build-regression.js";

import { PostGISCandidateSearch } from "../../src/application/postgis-candidate-search.js";
import { SignedPaginationCodec } from "../../src/application/signed-pagination.js";
import { AvailabilityContextCodec } from "../../src/application/candidate-availability.js";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import { verifyProjectionRetention } from "./projection-retention-regression.js";
import { verifyStaticInputReuse } from "./static-input-reuse-regression.js";
import {
  buildChargingCampusProjection,
  buildChargingParkProjection,
  findEVSEIdentityConflicts,
} from "../../src/domain/charging-park-projection.js";
import type {
  NormalizedChargingLocation,
  NormalizedLocationObservation,
} from "../../src/domain/normalized-charging.js";
import { createDatabasePool } from "../../src/persistence/database.js";
import { PostgresAppAttestAuthenticationRepository } from "../../src/persistence/postgres-app-attest-authentication.js";
import { AvailabilitySnapshotWriter } from "../../src/persistence/availability-snapshot-writer.js";
import { FoodPOIProjectionWriter } from "../../src/persistence/food-poi-projection-writer.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import {
  ProjectionWriter,
  type QuarantineInput,
} from "../../src/persistence/projection-writer.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ichTankeStromDescriptor } from "../../src/providers/ich-tanke-strom/descriptor.js";
import type { NormalizedAvailabilityObservation } from "../../src/providers/ich-tanke-strom/live-provider.js";
import {
  refreshStaticProviders,
  refreshSwissLiveAvailability,
} from "../../src/jobs/refresh-providers.js";
import {
  minimumPowerOptions,
  type SearchRequest,
} from "../../src/domain/candidate-search.js";
import type { OpenStreetMapFoodPOIRecord } from "../../src/providers/openstreetmap/pbf-provider.js";

const connectionString = process.env.TEST_DATABASE_URL;
const signingKey = "integration-test-signing-key-with-at-least-32-bytes";
const fixturePath = fileURLToPath(
  new URL("../fixtures/bundesnetzagentur/sample.csv", import.meta.url),
);
const versionSevenMigrations = [
  "0001_initial_postgis_projection.sql",
  "0002_live_availability_snapshots.sql",
  "0003_operator_charging_point_counts.sql",
  "0004_osm_food_poi_projection.sql",
  "0005_power_search_projection.sql",
  "0006_power_projection_work_memory.sql",
  "0007_power_projection_spatial_lookup.sql",
] as const;
const conditionalCampusMigration = "0008_conditional_charging_campus.sql";

void test(
  "real PostGIS projection and exact corridor search",
  { skip: connectionString === undefined ? "TEST_DATABASE_URL is not configured." : false },
  async (context) => {
    assert.ok(connectionString);
    assertDedicatedTestDatabase(connectionString);
    const pool = createDatabasePool(connectionString);
    context.after(async () => pool.end());
    await pool.query("DROP SCHEMA IF EXISTS nextstop CASCADE");
    await applyMigrations(pool);
    await context.test("food and charging publication refresh food statistics with restricted privileges", async () => {
      await verifyFoodProjectionStatistics(pool);
    });
    await context.test("monthly scheduling persists without restart rebuilds", async () => { await verifyMonthlyIngestion(pool); });
    await context.test("preferred operators select nearby fine parks before pagination", async () => {
      await verifyPreferredOperators(pool);
    });
    await context.test("demand availability preserves exact operators, snapshots and cross-worker leases", async () => {
      await verifyDemandLiveAvailability(pool, swissStaticObservations());
    });
    await context.test("Swiss searches fetch each power-qualified EVSE afresh and tolerate task redelivery", async () => {
      await verifyTargetedSwiss(pool);
    });
    await context.test("German provider publication, demand and both exact-EVSE availability read paths", async () => {
      const fixture = swissStaticObservations()[0]; assert.ok(fixture);
      await verifyGermanLiveAvailability(pool, fixture);
    });
    await context.test("reviewed operator inventory counts require a complete matching selection", async () => {
      await verifyReviewedGermanSite(pool);
    });
    await context.test("geographic matching preserves maximum power on every possible connector pairing", async () => {
      await verifySecondaryConnectorPower(pool);
    });
    await context.test("each signed motorway direction has its own search result and complete operator inventory", async () => {
      await verifyMotorwayServiceAreas(pool);
      await verifyLichtendorf(pool);
      await verifyPowerGroup(pool);
      await verifyOperatorPower(pool);
      await verifyMerklingen(pool);
    });
    await context.test("Seligweiler proves power and status on demand without a national Tesla import", async () => {
      await verifyLocalSitePower(pool);
    });
    await context.test("reviewed carriageways cannot be joined by a lower-power installation", async () => {
      await verifyReviewedMotorway(pool);
    });
    await context.test("unpaired motorway access is marked only for fully designated power-qualified locations", async () => {
      await verifyUnpairedMotorwayServiceAreas(pool);
    });
    await context.test("metered register pairs survive a static rebuild and the normal site-size and power filters",async () => {
      await verifyERoundMeteredRegister(pool);
    });
    await context.test("named motorway sites require independent EVSE anchors and a complete local inventory", async () => {
      await verifyAugsburgNamedSite(pool);
    });
    await context.test("EnBW in Landsberg recognizes Str without a period and keeps house number suffixes", async () => {
      await verifyLandsberg(pool);
    });
    await context.test("ViaFrei site requests coalesce and cannot double-count or misapply power groups", async () => {
      await verifyViaFreiSiteAvailability(pool);
    });
    await context.test("a missing-house-number ViaFrei site requires current two-pin evidence and complete original sources",async () => {
      await verifyViaFreiGeographicSite(pool);
    });
    await context.test("Ingolstadt eRound status requires a current inventory proof for the complete register site", async () => {
      await verifyERoundSiteAvailability(pool);
      await verifyERoundPowerGroups(pool);
    });
    await context.test("exact eRound outlets validate Rösrath and Rottweil with bounded catalogue refresh",async () => {
      await verifyIdentifiedERoundSites(pool);
    });
    await context.test("autostrom plus requires the full eRound inventory on the selected A8 side", async () => {
      await verifyAutostromERoundSites(pool);
    });
    await context.test("a metered pair uses only its proven whole-site eRound status", async () => {
      await verifyMeteredSiteAvailability(pool);
    });
    await context.test("a ChargePoint outlet with an omitted type token requires exact cabinet and outlet evidence", async () => {
      await verifyChargePointOutletIdentity(pool);
    });
    await context.test("Allego outlet suffixes need a unique nearby catalogue site and the actual compact status ID", async () => {
      await verifyAllegoOutletIdentity(pool);
    });
    await context.test("Tesla voltage hints follow the displayed EVSE selection across both lookup paths", async () => {
      await verifyTeslaVoltage(pool);
      await verifyPreferredAvailability(pool);
    });
    await context.test("anonymous power groups require complete, unique evidence for each operator", async () => {
      await verifyPowerGroupAvailability(pool);
      await verifySearchScopedAvailability(pool);
      await verifyQualifiedSiteAccessories(pool);
      await verifyPartialSiteAvailability(pool);
      await verifyConfirmedSiteCapacity(pool);
    });
    await context.test("Plenitude requires globally unique cable IDs and the verified physical connector pairing", async () => {
      await verifyPlenitudeCables(pool);
    });
    await context.test("geographic site matching requires complete equipment and unique neighbourhoods in both catalogues", async () => {
      await verifyGeographicSiteAvailability(pool);
      await verifyRegisterSiteNames(pool);
    });
    await context.test("multiple cables qualify and count once per physical EVSE at Friedberg", async () => {
      await verifyMultiConnectorAvailability(pool);
    });
    await context.test("EnBW retries a failed Friedberg catalogue while exact EVSE updates continue", async () => {
      await verifyFriedbergEnbwRecovery(pool);
    });
    await context.test("matches complete Circle K cabinets and counts a shared alternate cable once", async () => {
      await verifyCircleKCabinetAvailability(pool);
    });
    await context.test("reads complete Circle K sites in Idstein, Suhl and Eckental", async () => {
      await verifyCircleKSiteSpellings(pool);
    });
    await context.test("EWE Go legacy identities can support the complete operator aggregate", async () => {
      await verifyEweLegacySiteAvailability(pool);
    });
    await context.test("EWE Go combines retired and anonymous slots only for a complete site", async () => {
      await verifyEweMixedSite(pool);
    });
    await context.test("Shell proves complete two-outlet cabinets before selecting their power group", async () => {
      await verifyShellCabinets(pool);
    });
    await context.test("German last-reported snapshots retain changes across deltas", async () => {
      await verifyGermanStateWriter(pool);
    });
    await context.test("live publication is independent of bounded expired-snapshot cleanup", async () => {
      await verifyAvailabilityRetention(pool);
    });
    await context.test("readiness and serialized migration protect release handoffs", async () => {
      await verifyRuntimeOperations(pool);
    });
    await context.test("derived search retention preserves active snapshots and audit evidence", async () => {
      await verifyProjectionRetention(pool);
    });
    await context.test(
      "power builds preserve semantics and finish with stale shared-table statistics",
      async () => assertProjectionBuildRegression(pool),
    );
    await context.test("equivalent provider inputs reuse immutable search versions", async () => {
      await verifyStaticInputReuse(pool);
    });

    await context.test("support report persistence is atomic, bounded, withdrawable and expires", async () => {
      const repository = new PostgresUserErrorReportRepository(pool);
      const now = new Date("2026-09-13T12:00:00.000Z");
      const reports = new UserErrorReports(repository, () => now);
      const body = { schemaVersion: 1, reportId: randomUUID(), deletionToken: randomUUID(), consentVersion: "2026-09-13", message: "Private report text", includeDiagnostics: false };
      const pending = { ...body, reportId: randomUUID(), deletionToken: randomUUID() };
      await assert.rejects(reports.delete({ reportId: pending.reportId, deletionToken: pending.deletionToken }), UserErrorReportAuthorizationError);
      await assert.rejects(repository.delete(pending.reportId, hashReportSecret(pending.deletionToken), now), UserErrorReportAuthorizationError);
      assert.equal((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM nextstop.user_error_reports")).rows[0]?.count, 0);
      await reports.delete({ reportId: pending.reportId, deletionToken: pending.deletionToken }, { authenticated: true });
      await assert.rejects(reports.submit(pending), UserErrorReportWithdrawnError);
      const racing = { ...body, reportId: randomUUID(), deletionToken: randomUUID() };
      const raceResults = await Promise.allSettled([reports.submit(racing), reports.delete({ reportId: racing.reportId, deletionToken: racing.deletionToken }, { authenticated: true })]);
      assert.equal(raceResults[1]?.status, "fulfilled");
      await assert.rejects(reports.submit(racing), UserErrorReportWithdrawnError);
      await pool.query("DELETE FROM nextstop.user_error_reports WHERE report_id IN ($1, $2)", [pending.reportId, racing.reportId]);
      const adminPending = { ...body, reportId: randomUUID(), deletionToken: randomUUID() };
      await manageUserErrorReports(pool, ["delete", adminPending.reportId], now);
      await assert.rejects(reports.submit(adminPending), UserErrorReportConflictError);
      await pool.query("DELETE FROM nextstop.user_error_reports WHERE report_id = $1", [adminPending.reportId]);
      const daylightSavingReports = new UserErrorReports(repository, () => new Date("2026-03-15T12:00:00.000Z"));
      const springReport = await daylightSavingReports.submit({ ...body, reportId: randomUUID() });
      assert.equal(springReport.receipt.expiresAt, "2026-04-14T12:00:00.000Z");
      await repository.purge(now);
      const responses = await Promise.all([reports.submit(body), reports.submit(body)]);
      assert.deepEqual(responses.map((response) => response.created).sort(), [false, true]);
      assert.deepEqual(responses[0]?.receipt, responses[1]?.receipt);
      await assert.rejects(reports.submit({ ...body, message: "Different" }), UserErrorReportConflictError);
      await assert.rejects(reports.submit({ ...body, deletionToken: randomUUID() }), UserErrorReportConflictError);
      const stored = await pool.query("SELECT * FROM nextstop.user_error_reports WHERE report_id = $1", [body.reportId]);
      assert.equal(JSON.stringify(stored.rows).includes(body.deletionToken), false);
      assert.equal(JSON.stringify(stored.rows).includes("Private report text"), true);
      const listing = JSON.stringify(await manageUserErrorReports(pool, ["list"], now));
      assert.equal(listing.includes(body.reportId), true);
      assert.equal(listing.includes("Private report text"), false);
      assert.equal(JSON.stringify(await manageUserErrorReports(pool, ["show", body.reportId], now)).includes("Private report text"), true);
      await assert.rejects(reports.delete({ reportId: body.reportId, deletionToken: randomUUID() }), UserErrorReportAuthorizationError);
      await reports.delete({ reportId: body.reportId, deletionToken: randomUUID() }, { authenticated: true });
      assert.equal((await reports.submit(body)).created, false);
      await reports.delete({ reportId: body.reportId, deletionToken: body.deletionToken });
      await reports.delete({ reportId: body.reportId, deletionToken: body.deletionToken });
      const tombstone = (await pool.query("SELECT * FROM nextstop.user_error_reports WHERE report_id = $1", [body.reportId])).rows[0] as Record<string, unknown>;
      assert.equal(tombstone.payload, null);
      assert.equal(tombstone.payload_hash, null);
      assert.equal(tombstone.received_at, null);
      assert.deepEqual(tombstone.deletion_token_hash, hashReportSecret(body.deletionToken));
      assert.equal(await manageUserErrorReports(pool, ["show", body.reportId], now), null);
      await assert.rejects(reports.submit(body), UserErrorReportWithdrawnError);
      assert.equal(await repository.purge(new Date("2026-10-13T11:59:59.999Z")), 0);
      assert.equal(await repository.purge(new Date("2026-10-13T12:00:00.000Z")), 1);
      const fill = await reports.submit({ ...body, reportId: randomUUID() });
      await pool.query(`INSERT INTO nextstop.user_error_reports (report_id, deletion_token_hash, payload_hash, payload, payload_bytes, received_at, expires_at)
        SELECT gen_random_uuid(), deletion_token_hash, payload_hash, payload, payload_bytes, received_at, expires_at
        FROM nextstop.user_error_reports, generate_series(1, 999) WHERE report_id = $1`, [fill.receipt.reportId]);
      await assert.rejects(reports.submit({ ...body, reportId: randomUUID() }), UserErrorReportCapacityError);
      await assert.rejects(reports.delete({ reportId: randomUUID(), deletionToken: randomUUID() }, { authenticated: true }), UserErrorReportCapacityError);
      // Quota exhaustion cannot prevent withdrawing an existing report.
      await reports.delete({ reportId: fill.receipt.reportId, deletionToken: body.deletionToken });
      await pool.query("DELETE FROM nextstop.user_error_reports");
    });

    await context.test("anonymous report probes cannot allocate database rows or starve valid withdrawals", async () => {
      const repository = new PostgresUserErrorReportRepository(pool);
      const now = new Date("2026-09-14T12:00:00.000Z");
      const reports = new UserErrorReports(repository, () => now);
      const app = createApp({ userErrorReports: reports, reportAuthenticator: { isAuthorized: (header) => header === "Bearer accepted" } });
      try {
        for (let index = 0; index < 35; index += 1) {
          assert.equal((await app.inject({ method: "DELETE", url: "/v1/error-reports", payload: { reportId: randomUUID(), deletionToken: randomUUID() } })).statusCode, 401);
        }
        assert.equal((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM nextstop.user_error_reports")).rows[0]?.count, 0);
        const body = { schemaVersion: 1, reportId: randomUUID(), deletionToken: randomUUID(), consentVersion: "2026-09-14", message: "Synthetic report", includeDiagnostics: false };
        await reports.submit(body);
        const proof = { reportId: body.reportId, deletionToken: body.deletionToken };
        await assert.rejects(reports.delete(proof, {
          onAuthorized: () => { throw new Error("Synthetic admission rejection"); },
        }), /Synthetic admission rejection/u);
        assert.equal((await pool.query<{ payload: { message: string } }>("SELECT payload FROM nextstop.user_error_reports WHERE report_id = $1", [body.reportId])).rows[0]?.payload.message, body.message);
        assert.equal((await app.inject({ method: "DELETE", url: "/v1/error-reports", payload: proof })).statusCode, 204);
        const row = (await pool.query<{ payload: unknown; payload_hash: Buffer | null; received_at: Date | null }>("SELECT payload, payload_hash, received_at FROM nextstop.user_error_reports WHERE report_id = $1", [body.reportId])).rows[0];
        assert.deepEqual(row, { payload: null, payload_hash: null, received_at: null });
        // A capability seen at preflight cannot allocate an anonymous tombstone
        // after that row is removed before the locked write.
        const admits = await repository.hasDeletionCapability(body.reportId, hashReportSecret(body.deletionToken));
        assert.equal(admits, true);
        await pool.query("DELETE FROM nextstop.user_error_reports WHERE report_id = $1", [body.reportId]);
        await assert.rejects(repository.delete(body.reportId, hashReportSecret(body.deletionToken), now), UserErrorReportAuthorizationError);
        assert.equal((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM nextstop.user_error_reports")).rows[0]?.count, 0);
      } finally {
        await app.close();
        await pool.query("DELETE FROM nextstop.user_error_reports");
      }
    });

    await context.test(
      "atomically consumes App Attest challenges, counters and bounded retention",
      async () => {
        const repository = new PostgresAppAttestAuthenticationRepository(pool);
        const now = new Date("2026-08-21T12:00:00.000Z");
        const keyIdHash = Buffer.alloc(32, 1);
        const challengeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        await repository.insertChallenge({
          challengeId,
          keyIdHash,
          purpose: "assertion",
          clientData: Buffer.alloc(32, 2),
          createdAt: now,
          expiresAt: new Date("2026-08-21T12:03:00.000Z"),
        });

        const consumed = await Promise.all([
          repository.consumeChallenge({
            challengeId,
            keyIdHash,
            purpose: "assertion",
            now,
          }),
          repository.consumeChallenge({
            challengeId,
            keyIdHash,
            purpose: "assertion",
            now,
          }),
        ]);
        assert.equal(consumed.filter((value) => value !== undefined).length, 1);

        assert.equal(
          await repository.insertKey(
            {
              keyIdHash,
              publicKeyPEM:
                "-----BEGIN PUBLIC KEY-----\n" + "a".repeat(64) + "\n-----END PUBLIC KEY-----",
              receipt: Buffer.from("receipt"),
              environment: "production",
              signCount: 0,
              revoked: false,
            },
            now,
          ),
          true,
        );
        const counterUpdates = await Promise.all([
          repository.advanceCounter({
            keyIdHash,
            previousSignCount: 0,
            nextSignCount: 1,
            assertedAt: now,
          }),
          repository.advanceCounter({
            keyIdHash,
            previousSignCount: 0,
            nextSignCount: 1,
            assertedAt: now,
          }),
        ]);
        assert.equal(counterUpdates.filter(Boolean).length, 1);

        const staleKeyHash = Buffer.alloc(32, 3);
        await repository.insertKey(
          {
            keyIdHash: staleKeyHash,
            publicKeyPEM:
              "-----BEGIN PUBLIC KEY-----\n" + "b".repeat(64) + "\n-----END PUBLIC KEY-----",
            receipt: Buffer.from("receipt"),
            environment: "production",
            signCount: 0,
            revoked: false,
          },
          new Date("2026-05-01T00:00:00.000Z"),
        );
        assert.equal(await repository.deleteStaleKeys(now, 1, keyIdHash), 1);
        assert.equal(await repository.findKey(staleKeyHash), undefined);
        assert.notEqual(await repository.findKey(keyIdHash), undefined);
      },
    );

    await context.test("imports normalized fixture rows and publishes atomically", async () => {
      await resetDatabase(pool);
      const projectionId = "11111111-1111-4111-8111-111111111111";
      const writer = new ProjectionWriter(pool);
      await writer.create({
        id: projectionId,
        sourceDatasetHash: "a".repeat(64),
        sourceObservedAt: "2026-07-07T00:00:00.000Z",
        builtAt: "2026-08-14T07:00:00.000Z",
        coverageStatus: "complete",
        activeSources: [bundesnetzagenturDescriptor.id],
        unavailableSources: [],
      });
      const observations: NormalizedLocationObservation[] = [];
      const locations: NormalizedChargingLocation[] = [];
      const quarantines: QuarantineInput[] = [];
      for await (const result of readBundesnetzagenturCSV({
        filePath: fixturePath,
        observedAt: "2026-07-07T00:00:00.000Z",
        fetchedAt: "2026-08-14T07:00:00.000Z",
      })) {
        if (result.kind === "observation") {
          observations.push(result.observation);
          locations.push(result.observation.location);
        } else {
          quarantines.push({
            providerId: bundesnetzagenturDescriptor.id,
            summary: result.quarantine,
            rawPayload: result.rawPayload,
          });
        }
      }
      await writer.writeObservations(projectionId, observations);
      await writer.writeQuarantines(projectionId, quarantines);
      const parks = buildChargingParkProjection(locations);
      const campuses = buildChargingCampusProjection(locations, parks);
      await writer.writeParks(projectionId, parks);
      await writer.writeCampuses(projectionId, campuses);
      await writer.publish(
        projectionId,
        {
          locationCount: 3,
          chargingPointCount: 5,
          parkCount: 1,
          campusCount: 1,
          quarantineCount: 1,
          conflictCount: 0,
        },
        "2026-08-14T08:00:00.000Z",
      );

      const counts = await pool.query<{
        readonly locations: number;
        readonly points: number;
        readonly parks: number;
        readonly campuses: number;
        readonly quarantines: number;
      }>(`SELECT
            (SELECT count(*)::integer FROM nextstop.normalized_charging_locations) AS locations,
            (SELECT count(*)::integer FROM nextstop.normalized_charging_points) AS points,
            (SELECT count(*)::integer FROM nextstop.charging_park_projection) AS parks,
            (SELECT count(*)::integer FROM nextstop.charging_campus_projection) AS campuses,
            (SELECT count(*)::integer FROM nextstop.provider_quarantine) AS quarantines`);
      assert.deepEqual(counts.rows[0], {
        locations: 3,
        points: 5,
        parks: 1,
        campuses: 1,
        quarantines: 1,
      });
      const search = candidateSearch(pool);
      const baseRequest = searchRequest([
        [9.99, 53.55],
        [10.01, 53.55],
      ]);
      const response = await search.search({
        ...baseRequest,
        criteria: { ...baseRequest.criteria, minimumChargingPoints: 2 },
      });
      assert.equal(response.candidates.length, 1);
      assert.equal(response.candidates[0]?.name, "Energie Nord GmbH");
      assert.equal(response.candidates[0]?.chargingPoints, 2);
      assert.deepEqual(response.candidates[0]?.operatorChargingPoints, [
        { name: "Energie Nord GmbH", chargingPoints: 2 },
      ]);
      assert.equal(response.candidates[0]?.availability.unknown, 2);
      assert.equal(response.candidates[0]?.maximumPowerKW, 300);
      assert.deepEqual(response.coverage.activeSources, [bundesnetzagenturDescriptor.id]);
    });

    await context.test(
      "retains Milence source evidence but excludes it from passenger-car projections",
      async () => {
        await resetDatabase(pool);
        const milenceLocationID = "a1000000-0000-4000-8000-000000000001";
        const aralFirstLocationID = "a1000000-0000-4000-8000-000000000002";
        const aralSecondLocationID = "a1000000-0000-4000-8000-000000000003";
        const canonicalEVSEIdentity = "DEBPEPASSENGERCAR";
        const observations = [
          chargingObservation({
            locationID: milenceLocationID,
            operatorName: "Milence Germany GmbH",
            northMeters: 400,
            points: [{
              id: "a2000000-0000-4000-8000-000000000001",
              maximumPowerKW: 400,
              canonicalEVSEIdentity,
            }],
          }),
          chargingObservation({
            locationID: aralFirstLocationID,
            operatorName: "BP Europa SE",
            northMeters: 0,
            points: [{
              id: "a2000000-0000-4000-8000-000000000002",
              maximumPowerKW: 400,
              canonicalEVSEIdentity,
            }],
          }),
          chargingObservation({
            locationID: aralSecondLocationID,
            operatorName: "BP Europa SE",
            northMeters: 50,
            points: [{
              id: "a2000000-0000-4000-8000-000000000003",
              maximumPowerKW: 400,
              canonicalEVSEIdentity,
            }],
          }),
        ];

        const imported = await importStaticProjection(
          pool,
          [{
            providerId: bundesnetzagenturDescriptor.id,
            datasetHash: "1".repeat(64),
            observedAt: "2026-08-24T00:00:00.000Z",
            records: observations.map((observation) => ({
              kind: "observation" as const,
              observation,
            })),
          }],
          [],
          () => new Date("2026-08-24T01:00:00.000Z"),
        );
        assert.equal(imported.kind, "published");
        if (imported.kind !== "published") {
          throw new Error("The passenger-car policy fixture was not published.");
        }

        const normalized = await pool.query<{
          readonly operatorName: string;
        }>(
          `SELECT operator_name AS "operatorName"
           FROM nextstop.normalized_charging_locations
           WHERE projection_id = $1
           ORDER BY operator_name`,
          [imported.projectionId],
        );
        assert.deepEqual(
          normalized.rows.map(({ operatorName }) => operatorName),
          ["BP Europa SE", "BP Europa SE", "Milence Germany GmbH"],
        );

        const providerRecords = await pool.query<{
          readonly fixture: string;
          readonly sourceRecordId: string;
        }>(
          `SELECT source_record_id AS "sourceRecordId",
                  raw_payload ->> 'fixture' AS fixture
           FROM nextstop.provider_records
           WHERE source_record_id = ANY($1::text[])
           ORDER BY source_record_id`,
          [observations.map(({ location }) => location.sourceReference.sourceRecordId)],
        );
        assert.deepEqual(providerRecords.rows, [
          {
            sourceRecordId: `location-${milenceLocationID}`,
            fixture: "Milence Germany GmbH",
          },
          {
            sourceRecordId: `location-${aralFirstLocationID}`,
            fixture: "BP Europa SE",
          },
          {
            sourceRecordId: `location-${aralSecondLocationID}`,
            fixture: "BP Europa SE",
          },
        ]);

        const conflicts = await pool.query<{
          readonly canonicalEVSEIdentity: string;
          readonly resolution: string;
        }>(
          `SELECT canonical_evse_identity AS "canonicalEVSEIdentity", resolution
           FROM nextstop.projection_conflicts
           WHERE projection_id = $1`,
          [imported.projectionId],
        );
        assert.deepEqual(conflicts.rows, [{
          canonicalEVSEIdentity,
          resolution: "audit_only",
        }]);

        const projectedEntities = await pool.query<{
          readonly chargingPointCount: number;
          readonly kind: string;
          readonly memberLocationIds: string[];
          readonly operators: string[];
        }>(
          `SELECT 'park' AS kind,
                  member_location_ids AS "memberLocationIds",
                  operators,
                  charging_point_count AS "chargingPointCount"
           FROM nextstop.charging_park_projection
           WHERE projection_id = $1
           UNION ALL
           SELECT 'campus' AS kind,
                  member_location_ids AS "memberLocationIds",
                  operators,
                  charging_point_count AS "chargingPointCount"
           FROM nextstop.charging_campus_projection
           WHERE projection_id = $1
           ORDER BY kind`,
          [imported.projectionId],
        );
        assert.deepEqual(projectedEntities.rows, [
          {
            kind: "campus",
            memberLocationIds: [aralFirstLocationID, aralSecondLocationID],
            operators: ["BP Europa SE"],
            chargingPointCount: 1,
          },
          {
            kind: "park",
            memberLocationIds: [aralFirstLocationID, aralSecondLocationID],
            operators: ["BP Europa SE"],
            chargingPointCount: 1,
          },
        ]);

        const powerRows = await pool.query<{
          readonly kind: string;
          readonly operatorOnly: boolean;
          readonly pointCountOnly: boolean;
          readonly rowCount: number;
        }>(
          `SELECT kind,
                  count(*)::integer AS "rowCount",
                  bool_and(operators = ARRAY['BP Europa SE']::text[]) AS "operatorOnly",
                  bool_and(charging_point_count = 1) AS "pointCountOnly"
           FROM (
             SELECT 'park' AS kind, operators, charging_point_count
             FROM nextstop.charging_park_power_projection
             WHERE projection_id = $1
             UNION ALL
             SELECT 'campus' AS kind, operators, charging_point_count
             FROM nextstop.charging_campus_power_projection
             WHERE projection_id = $1
           ) AS power
           GROUP BY kind
           ORDER BY kind`,
          [imported.projectionId],
        );
        assert.deepEqual(powerRows.rows, [
          {
            kind: "campus",
            rowCount: minimumPowerOptions.length,
            operatorOnly: true,
            pointCountOnly: true,
          },
          {
            kind: "park",
            rowCount: minimumPowerOptions.length,
            operatorOnly: true,
            pointCountOnly: true,
          },
        ]);

        assert.deepEqual(imported.counts, {
          locationCount: 3,
          chargingPointCount: 3,
          parkCount: 1,
          campusCount: 1,
          quarantineCount: 0,
          conflictCount: 1,
        });
      },
    );

    await context.test(
      "filters EVSE power before operator counts and minimum park size",
      async () => {
        await resetDatabase(pool);
        const projectionId = "12111111-1111-4111-8111-111111111111";
        const writer = new ProjectionWriter(pool);
        const observations = mixedPowerObservations();
        const locations = observations.map(({ location }) => location);
        const parks = buildChargingParkProjection(locations);
        const campuses = buildChargingCampusProjection(locations, parks);
        await writer.create({
          id: projectionId,
          sourceDatasetHash: "9".repeat(64),
          sourceObservedAt: "2026-07-07T00:00:00.000Z",
          builtAt: "2026-08-14T07:00:00.000Z",
          coverageStatus: "complete",
          activeSources: [bundesnetzagenturDescriptor.id],
          unavailableSources: [],
        });
        await writer.writeObservations(projectionId, observations);
        await writer.writeParks(projectionId, parks);
        await writer.writeCampuses(projectionId, campuses);
        await writer.publish(
          projectionId,
          {
            locationCount: 2,
            chargingPointCount: 5,
            parkCount: 1,
            campusCount: 1,
            quarantineCount: 0,
            conflictCount: 0,
          },
          "2026-08-14T08:00:00.000Z",
        );

        const projectedThresholds = await pool.query<{
          readonly minimumPowerKW: number;
          readonly chargingPoints: number;
          readonly operators: string[];
          readonly operatorChargingPoints: {
            readonly name: string;
            readonly chargingPoints: number;
          }[];
        }>(
          `SELECT minimum_power_kw AS "minimumPowerKW",
                  charging_point_count AS "chargingPoints",
                  operators,
                  operator_charging_point_counts AS "operatorChargingPoints"
           FROM nextstop.charging_park_power_projection
           WHERE projection_id = $1
             AND minimum_power_kw IN (50, 300)
           ORDER BY minimum_power_kw`,
          [projectionId],
        );
        assert.deepEqual(projectedThresholds.rows, [
          {
            minimumPowerKW: 50,
            chargingPoints: 5,
            operators: ["Fast Charge GmbH", "Slow Charge GmbH"],
            operatorChargingPoints: [
              { name: "Fast Charge GmbH", chargingPoints: 4 },
              { name: "Slow Charge GmbH", chargingPoints: 1 },
            ],
          },
          {
            minimumPowerKW: 300,
            chargingPoints: 2,
            operators: ["Fast Charge GmbH"],
            operatorChargingPoints: [
              { name: "Fast Charge GmbH", chargingPoints: 2 },
            ],
          },
        ]);

        const baseRequest = searchRequest([
          [10, 52],
          [10.2, 52],
        ]);
        const matching = await candidateSearch(pool).search({
          ...baseRequest,
          criteria: {
            ...baseRequest.criteria,
            minimumChargingPoints: 2,
            minimumPowerKW: 300,
          },
        });
        assert.equal(matching.candidates.length, 1);
        assert.equal(matching.candidates[0]?.chargingPoints, 2);
        assert.equal(matching.candidates[0]?.maximumPowerKW, 300);
        assert.deepEqual(
          matching.candidates[0]?.locationLookups.map(({ operatorName }) => operatorName),
          ["Fast Charge GmbH"],
        );
        assert.deepEqual(matching.candidates[0]?.availability, {
          knownAvailable: 0,
          knownUnavailable: 0,
          unknown: 2,
          total: 2,
          complete: false,
          observedAt: null,
        });
        assert.deepEqual(matching.candidates[0]?.operators, ["Fast Charge GmbH"]);
        assert.deepEqual(matching.candidates[0]?.operatorChargingPoints, [
          { name: "Fast Charge GmbH", chargingPoints: 2 },
        ]);
        assert.equal(matching.candidates[0]?.navigationCoordinate.latitude, 52);

        const tooFew = await candidateSearch(pool).search({
          ...baseRequest,
          criteria: {
            ...baseRequest.criteria,
            minimumChargingPoints: 4,
            minimumPowerKW: 300,
          },
        });
        assert.equal(tooFew.candidates.length, 0);
      },
    );

    await context.test("uses exact inclusive 5 km geography instead of a bounding box", async () => {
      await resetDatabase(pool);
      const projectionId = await insertActiveProjection(pool);
      await insertProjectedPark(pool, projectionId, {
        northMeters: 4_999,
        parkId: "20000000-0000-4000-8000-000000000001",
      });
      await insertProjectedPark(pool, projectionId, {
        northMeters: 5_000,
        parkId: "20000000-0000-4000-8000-000000000002",
      });
      await insertProjectedPark(pool, projectionId, {
        northMeters: 5_001,
        parkId: "20000000-0000-4000-8000-000000000003",
      });
      await insertPointPark(pool, projectionId, {
        latitude: 52.5,
        longitude: 10.5,
        parkId: "20000000-0000-4000-8000-000000000004",
      });

      const search = candidateSearch(pool);
      const straightRoute = await search.search(searchRequest([
        [10, 52],
        [10.2, 52],
      ]));
      assert.deepEqual(
        straightRoute.candidates.map((candidate) => candidate.id),
        [
          "20000000-0000-4000-8000-000000000001",
          "20000000-0000-4000-8000-000000000002",
        ],
      );
      assert.equal(straightRoute.candidates[1]?.distanceFromRouteMeters, 5_000);

      const bentRoute = await search.search(searchRequest([
        [10, 52],
        [11, 52],
        [11, 53],
      ]));
      assert.equal(
        bentRoute.candidates.some(
          (candidate) => candidate.id === "20000000-0000-4000-8000-000000000004",
        ),
        false,
      );
    });

    await context.test(
      "uses cached OSM pairs but enforces the exact 500 m food boundary",
      async () => {
        await resetDatabase(pool);
        const chargingProjectionId = await insertActiveProjection(pool);
        const parkId = "25000000-0000-4000-8000-000000000001";
        await insertPointPark(pool, chargingProjectionId, {
          latitude: 52,
          longitude: 10.05,
          parkId,
        });
        const coordinates = await pool.query<{
          readonly insideLatitude: number;
          readonly insideLongitude: number;
          readonly outsideLatitude: number;
          readonly outsideLongitude: number;
        }>(
          `SELECT
             ST_Y(inside_point::geometry) AS "insideLatitude",
             ST_X(inside_point::geometry) AS "insideLongitude",
             ST_Y(outside_point::geometry) AS "outsideLatitude",
             ST_X(outside_point::geometry) AS "outsideLongitude"
           FROM (
             SELECT ST_Project(origin, 499, 0) AS inside_point,
                    ST_Project(origin, 501, 0) AS outside_point
             FROM (
               SELECT ST_SetSRID(ST_MakePoint(10.05, 52), 4326)::geography AS origin
             ) AS value
           ) AS projected`,
        );
        const coordinate = coordinates.rows[0];
        assert.ok(coordinate);
        const foodProjectionId = "26000000-0000-4000-8000-000000000001";
        const foodWriter = new FoodPOIProjectionWriter(pool);
        await foodWriter.create({
          id: foodProjectionId,
          sourceDatasetHash: "8".repeat(64),
          sourceObservedAt: "2026-08-18T00:00:00.000Z",
          fetchedAt: "2026-08-18T01:00:00.000Z",
          builtAt: "2026-08-18T01:01:00.000Z",
          sourceURLs: ["https://download.geofabrik.de/europe/germany-latest.osm.pbf"],
        });
        await foodWriter.writeRecords(foodProjectionId, [
          foodRecord(1, "mcdonalds", coordinate.insideLatitude, coordinate.insideLongitude),
          foodRecord(2, "burger_king", coordinate.outsideLatitude, coordinate.outsideLongitude),
        ]);
        await foodWriter.publish(
          foodProjectionId,
          2,
          0,
          "2026-08-18T01:02:00.000Z",
        );

        const base = searchRequest([[10, 52], [10.2, 52]]);
        const matching = await candidateSearch(pool).search({
          ...base,
          criteria: { ...base.criteria, foodChain: "mcdonalds" },
        });
        assert.equal(matching.candidates.length, 1);
        assert.equal(matching.candidates[0]?.foodPOI?.name, "McDonald's");
        assert.equal(matching.candidates[0]?.foodPOI?.distanceFromChargingParkMeters, 499);
        assert.equal(matching.attributions[0]?.notice, "© OpenStreetMap contributors");

        const outside = await candidateSearch(pool).search({
          ...base,
          criteria: { ...base.criteria, foodChain: "burger_king" },
        });
        assert.equal(outside.candidates.length, 0);
        assert.deepEqual(outside.attributions.map(({ id }) => id), ["openstreetmap_food_poi", "mobi_data_bw", "enbw_ecomovement"]);
      },
    );

    await context.test(
      "prefilters food from the fine-park base navigation before exact power navigation",
      async () => {
        await resetDatabase(pool);
        const baseCoordinate = { latitude: 52, longitude: 10.05 };
        const powerCoordinate = await projectedCoordinate(pool, baseCoordinate, 199);
        const insideFoodCoordinate = await projectedCoordinate(pool, baseCoordinate, 698);
        const outsideFoodCoordinate = await projectedCoordinate(pool, baseCoordinate, 699.5);
        const chargingProjectionId = "25100000-0000-4000-8000-000000000001";
        const observations = [
          chargingObservation({
            locationID: "25100000-0000-4000-8000-000000000011",
            operatorName: "Base Operator",
            northMeters: 0,
            coordinate: baseCoordinate,
            points: [{ id: "25100000-0000-4000-8000-000000000021", maximumPowerKW: 50 }],
          }),
          chargingObservation({
            locationID: "25100000-0000-4000-8000-000000000012",
            operatorName: "Power Operator",
            northMeters: 0,
            coordinate: powerCoordinate,
            points: [
              { id: "25100000-0000-4000-8000-000000000022", maximumPowerKW: 150 },
              { id: "25100000-0000-4000-8000-000000000023", maximumPowerKW: 150 },
            ],
          }),
        ];
        const locations = observations.map(({ location }) => location);
        const parks = buildChargingParkProjection(locations);
        const campuses = buildChargingCampusProjection(locations, parks);
        assert.equal(parks.length, 1);
        assert.equal(campuses.length, 1);
        assert.deepEqual(parks[0]?.navigationCoordinate, baseCoordinate);

        const writer = new ProjectionWriter(pool);
        await writer.create({
          id: chargingProjectionId,
          sourceDatasetHash: "4".repeat(64),
          sourceObservedAt: "2026-08-20T00:00:00.000Z",
          builtAt: "2026-08-20T00:01:00.000Z",
          coverageStatus: "complete",
          activeSources: [bundesnetzagenturDescriptor.id],
          unavailableSources: [],
        });
        await writer.writeObservations(chargingProjectionId, observations);
        await writer.writeParks(chargingProjectionId, parks);
        await writer.writeCampuses(chargingProjectionId, campuses);
        await writer.publish(
          chargingProjectionId,
          {
            locationCount: 2,
            chargingPointCount: 3,
            parkCount: 1,
            campusCount: 1,
            quarantineCount: 0,
            conflictCount: 0,
          },
          "2026-08-20T00:02:00.000Z",
        );

        const navigationSeparation = await pool.query<{
          readonly distanceMeters: number;
        }>(
          `SELECT round(ST_Distance(
                    park.navigation_coordinate,
                    power.navigation_coordinate
                  ))::integer AS "distanceMeters"
           FROM nextstop.charging_park_projection AS park
           JOIN nextstop.charging_park_power_projection AS power
             ON power.projection_id = park.projection_id
            AND power.park_id = park.park_id
           WHERE park.projection_id = $1
             AND power.minimum_power_kw = 100`,
          [chargingProjectionId],
        );
        assert.equal(navigationSeparation.rows[0]?.distanceMeters, 199);

        const foodProjectionId = "25100000-0000-4000-8000-000000000002";
        const foodWriter = new FoodPOIProjectionWriter(pool);
        await foodWriter.create({
          id: foodProjectionId,
          sourceDatasetHash: "3".repeat(64),
          sourceObservedAt: "2026-08-20T00:03:00.000Z",
          fetchedAt: "2026-08-20T00:04:00.000Z",
          builtAt: "2026-08-20T00:05:00.000Z",
          sourceURLs: ["https://download.geofabrik.de/europe/germany-latest.osm.pbf"],
        });
        await foodWriter.writeRecords(foodProjectionId, [
          foodRecord(
            11,
            "mcdonalds",
            insideFoodCoordinate.latitude,
            insideFoodCoordinate.longitude,
          ),
          foodRecord(
            12,
            "burger_king",
            outsideFoodCoordinate.latitude,
            outsideFoodCoordinate.longitude,
          ),
        ]);
        await foodWriter.publish(
          foodProjectionId,
          2,
          0,
          "2026-08-20T00:06:00.000Z",
        );

        const cached = await pool.query<{
          readonly osmId: string;
          readonly broadDistanceMeters: number;
        }>(
          `SELECT osm_id::text AS "osmId",
                  broad_distance_meters AS "broadDistanceMeters"
           FROM nextstop.charging_park_food_poi_matches
           WHERE charging_projection_id = $1
             AND food_projection_id = $2
           ORDER BY osm_id`,
          [chargingProjectionId, foodProjectionId],
        );
        assert.deepEqual(cached.rows, [
          { osmId: "11", broadDistanceMeters: 698 },
          { osmId: "12", broadDistanceMeters: 700 },
        ]);

        const base = searchRequest([[10, 52], [10.2, 52]]);
        const matching = await candidateSearch(pool).search({
          ...base,
          criteria: {
            ...base.criteria,
            minimumChargingPoints: 2,
            foodChain: "mcdonalds",
          },
        });
        assert.equal(matching.candidates.length, 1);
        assert.equal(matching.candidates[0]?.foodPOI?.distanceFromChargingParkMeters, 499);

        const outside = await candidateSearch(pool).search({
          ...base,
          criteria: {
            ...base.criteria,
            minimumChargingPoints: 2,
            foodChain: "burger_king",
          },
        });
        assert.equal(outside.candidates.length, 0);
      },
    );

    await context.test(
      "uses campuses only without food and keeps restaurant searches on fine parks",
      async () => {
        await resetDatabase(pool);
        const chargingProjectionId = "27000000-0000-4000-8000-000000000001";
        const writer = new ProjectionWriter(pool);
        const observations = conditionalCampusObservations();
        const locations = observations.map(({ location }) => location);
        const parks = buildChargingParkProjection(locations);
        const campuses = buildChargingCampusProjection(locations, parks);
        assert.equal(parks.length, 2);
        assert.equal(campuses.length, 1);
        assert.ok(parks.every(({ chargingPointCount }) => chargingPointCount < 6));
        assert.equal(campuses[0]?.chargingPointCount, 7);
        await writer.create({
          id: chargingProjectionId,
          sourceDatasetHash: "7".repeat(64),
          sourceObservedAt: "2026-07-07T00:00:00.000Z",
          builtAt: "2026-08-20T07:00:00.000Z",
          coverageStatus: "complete",
          activeSources: [bundesnetzagenturDescriptor.id],
          unavailableSources: [],
        });
        await writer.writeObservations(chargingProjectionId, observations);
        await writer.writeParks(chargingProjectionId, parks);
        await writer.writeCampuses(chargingProjectionId, campuses);
        await writer.publish(
          chargingProjectionId,
          {
            locationCount: observations.length,
            chargingPointCount: 8,
            parkCount: parks.length,
            campusCount: campuses.length,
            quarantineCount: 0,
            conflictCount: 0,
          },
          "2026-08-20T08:00:00.000Z",
        );

        const withoutFoodBase = searchRequest([[10, 52], [10.2, 52]]);
        const withoutFood = await candidateSearch(pool).search({
          ...withoutFoodBase,
          criteria: {
            ...withoutFoodBase.criteria,
            minimumChargingPoints: 6,
            minimumPowerKW: 100,
          },
        });
        assert.equal(withoutFood.candidates.length, 1);
        assert.equal(withoutFood.candidates[0]?.id, campuses[0]?.id);
        assert.equal(withoutFood.candidates[0]?.chargingPoints, 7);
        assert.equal(withoutFood.candidates[0]?.locationLookups.length, 3);

        const foodLocation = observations.at(-1)?.location.coordinate;
        assert.ok(foodLocation);

        const foodProjectionId = "28000000-0000-4000-8000-000000000001";
        const foodWriter = new FoodPOIProjectionWriter(pool);
        await foodWriter.create({
          id: foodProjectionId,
          sourceDatasetHash: "6".repeat(64),
          sourceObservedAt: "2026-08-20T00:00:00.000Z",
          fetchedAt: "2026-08-20T01:00:00.000Z",
          builtAt: "2026-08-20T01:01:00.000Z",
          sourceURLs: ["https://download.geofabrik.de/europe/germany-latest.osm.pbf"],
        });
        await foodWriter.writeRecords(foodProjectionId, [
          foodRecord(3, "mcdonalds", foodLocation.latitude, foodLocation.longitude),
        ]);
        await foodWriter.publish(
          foodProjectionId,
          1,
          0,
          "2026-08-20T01:02:00.000Z",
        );

        const cached = await pool.query<{
          readonly parkId: string;
          readonly broadDistanceMeters: number;
          readonly baseNavigationDistanceMeters: number;
        }>(
          `SELECT match.park_id AS "parkId",
                  match.broad_distance_meters AS "broadDistanceMeters",
                  round(ST_Distance(
                    park.navigation_coordinate,
                    food.coordinate
                  ))::integer AS "baseNavigationDistanceMeters"
           FROM nextstop.charging_park_food_poi_matches AS match
           JOIN nextstop.charging_park_projection AS park
             ON park.projection_id = match.charging_projection_id
            AND park.park_id = match.park_id
           JOIN nextstop.food_poi_projection AS food
             ON food.projection_id = match.food_projection_id
            AND food.osm_type = match.osm_type
            AND food.osm_id = match.osm_id
           WHERE match.charging_projection_id = $1
             AND match.food_projection_id = $2
           ORDER BY match.park_id`,
          [chargingProjectionId, foodProjectionId],
        );
        assert.deepEqual(
          cached.rows.map(({ parkId }) => parkId),
          parks.map(({ id }) => id).toSorted(),
        );
        assert.ok(
          cached.rows.every(
            ({ broadDistanceMeters, baseNavigationDistanceMeters }) =>
              broadDistanceMeters === baseNavigationDistanceMeters &&
              broadDistanceMeters <= 700,
          ),
        );

        const fineParkAtSameThreshold = await candidateSearch(pool).search({
          ...withoutFoodBase,
          criteria: {
            ...withoutFoodBase.criteria,
            minimumChargingPoints: 6,
            minimumPowerKW: 100,
            foodChain: "mcdonalds",
          },
        });
        assert.equal(fineParkAtSameThreshold.candidates.length, 0);

        const fineParkMatches = await candidateSearch(pool).search({
          ...withoutFoodBase,
          criteria: {
            ...withoutFoodBase.criteria,
            minimumChargingPoints: 2,
            minimumPowerKW: 100,
            foodChain: "mcdonalds",
          },
        });
        assert.deepEqual(
          fineParkMatches.candidates.map(({ id }) => id).toSorted(),
          parks.map(({ id }) => id).toSorted(),
        );
        assert.ok(
          fineParkMatches.candidates.every(
            ({ foodPOI }) => foodPOI !== undefined && foodPOI !== null,
          ),
        );
      },
    );

    await context.test(
      "keeps a conflicting canonical EVSE identity distinct campuswide, including live data",
      async () => {
        await resetDatabase(pool);
        const projectionId = "29000000-0000-4000-8000-000000000001";
        const writer = new ProjectionWriter(pool);
        const observations = bridgedIdentityConflictObservations();
        const locations = observations.map(({ location }) => location);
        const parks = buildChargingParkProjection(locations);
        const campuses = buildChargingCampusProjection(locations, parks);
        const conflicts = findEVSEIdentityConflicts(locations);
        assert.equal(parks.length, 2);
        assert.equal(campuses.length, 1);
        assert.equal(campuses[0]?.chargingPointCount, 4);
        assert.equal(conflicts.length, 1);
        await writer.create({
          id: projectionId,
          sourceDatasetHash: "5".repeat(64),
          sourceObservedAt: "2026-07-07T00:00:00.000Z",
          builtAt: "2026-08-20T07:00:00.000Z",
          coverageStatus: "complete",
          activeSources: [ichTankeStromDescriptor.id],
          unavailableSources: [],
        });
        await writer.writeObservations(projectionId, observations);
        await writer.writeParks(projectionId, parks);
        await writer.writeCampuses(projectionId, campuses);
        await writer.writeConflicts(projectionId, conflicts);
        await writer.publish(
          projectionId,
          {
            locationCount: 3,
            chargingPointCount: 4,
            parkCount: 2,
            campusCount: 1,
            quarantineCount: 0,
            conflictCount: 1,
          },
          "2026-08-20T08:00:00.000Z",
        );

        const snapshotId = "29100000-0000-4000-8000-000000000001";
        const snapshotWriter = new AvailabilitySnapshotWriter(pool);
        await snapshotWriter.create({
          id: snapshotId,
          providerId: ichTankeStromDescriptor.id,
          sourceHash: "4".repeat(64),
          observedAt: "2026-08-14T08:59:00.000Z",
          fetchedAt: "2026-08-14T08:59:01.000Z",
        });
        const liveObservations: NormalizedAvailabilityObservation[] = observations.flatMap(
          ({ location }) => location.chargingPoints.map((point) => ({
            providerEVSEKey: point.providerEVSEKey ?? point.id,
            nativeIdentity: point.nativeIdentity ?? point.id,
            state: "available",
            observedAt: "2026-08-14T08:59:00.000Z",
            sourceReference: {
              providerId: ichTankeStromDescriptor.id,
              sourceRecordId: `live-${point.id}`,
              qualityTier: "authority",
              observedAt: "2026-08-14T08:59:00.000Z",
              fetchedAt: "2026-08-14T08:59:01.000Z",
              contentHash: point.id.replaceAll("-", "").repeat(2),
            },
          })),
        );
        await snapshotWriter.write(snapshotId, liveObservations);
        await snapshotWriter.publish(
          snapshotId,
          liveObservations.length,
          0,
          "2026-08-14T08:59:02.000Z",
        );

        const projected = await pool.query<{
          readonly chargingPoints: number;
          readonly operatorChargingPoints: {
            readonly name: string;
            readonly chargingPoints: number;
          }[];
        }>(
          `SELECT charging_point_count AS "chargingPoints",
                  operator_charging_point_counts AS "operatorChargingPoints"
           FROM nextstop.charging_campus_power_projection
           WHERE projection_id = $1
             AND minimum_power_kw = 100`,
          [projectionId],
        );
        assert.deepEqual(projected.rows, [{
          chargingPoints: 4,
          operatorChargingPoints: [
            { name: "Alpha", chargingPoints: 1 },
            { name: "Beta", chargingPoints: 2 },
            { name: "Gamma", chargingPoints: 1 },
          ],
        }]);

        const response = await candidateSearch(pool).search(searchRequest([
          [10, 52],
          [10.2, 52],
        ]));
        assert.equal(response.candidates.length, 1);
        assert.equal(response.candidates[0]?.id, campuses[0]?.id);
        assert.equal(response.candidates[0]?.chargingPoints, 4);
        assert.deepEqual(response.candidates[0]?.availability, {
          knownAvailable: 4,
          knownUnavailable: 0,
          unknown: 0,
          total: 4,
          complete: true,
          observedAt: "2026-08-14T08:59:00.000Z",
        });
        assert.deepEqual(response.candidates[0]?.operatorChargingPoints, [
          { name: "Alpha", chargingPoints: 1 },
          { name: "Beta", chargingPoints: 2 },
          { name: "Gamma", chargingPoints: 1 },
        ]);
      },
    );

    await context.test("automatically refreshes static and live authority feeds", async () => {
      await resetDatabase(pool);
      let cleanupCount = 0;
      const now = () => new Date("2026-08-14T09:00:00.000Z");
      const dependencies = {
        now,
        downloadBundesnetzagentur: () =>
          Promise.resolve({
            filePath: fixturePath,
            sha256: "e".repeat(64),
            observedAt: "2026-07-07T00:00:00.000Z",
            fetchedAt: "2026-08-14T08:00:00.000Z",
            sourceURL:
              "https://data.bundesnetzagentur.de/Bundesnetzagentur/DE/Fachthemen/ElektrizitaetundGas/E-Mobilitaet/Ladesaeulenregister_BNetzA_2026-07-07.csv",
            cleanup: () => {
              cleanupCount += 1;
              return Promise.resolve();
            },
          }),
        downloadSwissFeed: (kind: "static" | "live") =>
          Promise.resolve({
            kind,
            payload:
              kind === "static" ? swissAuthorityStaticPayload() : swissAuthorityLivePayload(),
            sha256: (kind === "static" ? "f" : "a").repeat(64),
            observedAt:
              kind === "static"
                ? "2026-08-14T08:00:00.000Z"
                : "2026-08-14T08:59:00.000Z",
            fetchedAt:
              kind === "static"
                ? "2026-08-14T08:00:01.000Z"
                : "2026-08-14T08:59:01.000Z",
            lastModified: "Thu, 14 Aug 2026 08:59:00 GMT",
          }),
      };

      const firstStatic = await refreshStaticProviders(pool, dependencies);
      assert.equal(firstStatic.kind, "published");
      assert.equal(cleanupCount, 1);
      const secondStatic = await refreshStaticProviders(pool, dependencies);
      assert.equal(secondStatic.kind, "unchanged");
      assert.equal(cleanupCount, 2);

      const live = await refreshSwissLiveAvailability(pool, dependencies);
      assert.equal(live.kind, "published");
      const authorityRequest = searchRequest([
        [7.42, 46.93],
        [7.48, 46.97],
      ]);
      const response = await candidateSearch(pool).search({
        ...authorityRequest,
        criteria: { ...authorityRequest.criteria, minimumChargingPoints: 2 },
      });
      const swissPark = response.candidates.find(({ sources }) =>
        sources.some(({ id }) => id === ichTankeStromDescriptor.id),
      );
      assert.ok(swissPark);
      assert.deepEqual(swissPark.availability, {
        knownAvailable: 1,
        knownUnavailable: 1,
        unknown: 0,
        total: 2,
        complete: true,
        observedAt: "2026-08-14T08:59:00.000Z",
      });
      assert.deepEqual(response.coverage.activeSources, [
        bundesnetzagenturDescriptor.id,
        ichTankeStromDescriptor.id,
      ]);
    });

    await context.test("merges a fresh Swiss live snapshot by EVSE identity", async () => {
      await resetDatabase(pool);
      const projectionId = "60000000-0000-4000-8000-000000000001";
      const writer = new ProjectionWriter(pool);
      const observations = swissStaticObservations();
      const locations = observations.map(({ location }) => location);
      const parks = buildChargingParkProjection(locations);
      const campuses = buildChargingCampusProjection(locations, parks);
      assert.equal(parks.length, 1);
      await writer.create({
        id: projectionId,
        sourceDatasetHash: "c".repeat(64),
        sourceObservedAt: "2026-08-14T08:00:00.000Z",
        builtAt: "2026-08-14T08:05:00.000Z",
        coverageStatus: "complete",
        activeSources: [ichTankeStromDescriptor.id],
        unavailableSources: [],
      });
      await writer.writeObservations(projectionId, observations);
      await writer.writeParks(projectionId, parks);
      await writer.writeCampuses(projectionId, campuses);
      await writer.publish(
        projectionId,
        {
          locationCount: 4,
          chargingPointCount: 4,
          parkCount: 1,
          campusCount: 1,
          quarantineCount: 0,
          conflictCount: 0,
        },
        "2026-08-14T08:10:00.000Z",
      );

      const snapshotId = "70000000-0000-4000-8000-000000000001";
      const snapshotWriter = new AvailabilitySnapshotWriter(pool);
      await snapshotWriter.create({
        id: snapshotId,
        providerId: ichTankeStromDescriptor.id,
        sourceHash: "d".repeat(64),
        observedAt: "2026-08-14T08:59:00.000Z",
        fetchedAt: "2026-08-14T08:59:01.000Z",
      });
      const live = swissLiveObservations();
      await snapshotWriter.write(snapshotId, live);
      await snapshotWriter.publish(
        snapshotId,
        live.length,
        0,
        "2026-08-14T08:59:02.000Z",
      );

      const search = candidateSearch(pool);
      const response = await search.search(searchRequest([
        [10, 52],
        [10.2, 52],
      ]));
      assert.equal(response.candidates.length, 1);
      assert.deepEqual(response.candidates[0]?.availability, {
        knownAvailable: 1,
        knownUnavailable: 1,
        unknown: 2,
        total: 4,
        complete: false,
        observedAt: "2026-08-14T08:59:00.000Z",
      });
      assert.equal(response.coverage.status, "complete");
      assert.equal(
        response.candidates[0]?.sources[0]?.liveObservedAt,
        "2026-08-14T08:59:00.000Z",
      );

    });

    await context.test("keeps availability informational instead of filtering", async () => {
      await resetDatabase(pool);
      const projectionId = await insertActiveProjection(pool);
      await insertProjectedPark(pool, projectionId, {
        northMeters: 100,
        parkId: "30000000-0000-4000-8000-000000000001",
        knownUnavailable: 0,
        unknown: 4,
      });
      await insertProjectedPark(pool, projectionId, {
        northMeters: 200,
        parkId: "30000000-0000-4000-8000-000000000002",
        knownUnavailable: 4,
        unknown: 0,
      });

      const response = await candidateSearch(pool).search(
        searchRequest([
          [10, 52],
          [10.2, 52],
        ]),
      );
      assert.deepEqual(
        response.candidates.map((candidate) => candidate.id),
        [
          "30000000-0000-4000-8000-000000000001",
          "30000000-0000-4000-8000-000000000002",
        ],
      );
      assert.deepEqual(response.candidates[1]?.availability, {
        knownAvailable: 0,
        knownUnavailable: 4,
        unknown: 0,
        total: 4,
        complete: true,
        observedAt: null,
      });
    });

    await context.test(
      "pins legacy and demand availability through rollout switches and stable campus pages",
      async () => {
        await resetDatabase(pool);
        const oldProjectionId = "85000000-0000-4000-8000-000000000001";
        const observations = conditionalCampusObservations();
        const locations = observations.map(({ location }) => location);
        const parks = buildChargingParkProjection(locations);
        const campuses = buildChargingCampusProjection(locations, parks);
        const multiParkCampus = campuses[0];
        assert.equal(parks.length, 2);
        assert.ok(multiParkCampus);
        assert.equal(multiParkCampus.memberParkIds.length, 2);
        assert.equal(multiParkCampus.chargingPointCount, 7);

        const writer = new ProjectionWriter(pool);
        await writer.create({
          id: oldProjectionId,
          sourceDatasetHash: "2".repeat(64),
          sourceObservedAt: "2026-08-20T01:00:00.000Z",
          builtAt: "2026-08-20T01:01:00.000Z",
          coverageStatus: "complete",
          activeSources: [bundesnetzagenturDescriptor.id, ichTankeStromDescriptor.id],
          unavailableSources: [],
        });
        await writer.writeObservations(oldProjectionId, observations);
        await writer.writeParks(oldProjectionId, parks);
        await writer.writeCampuses(oldProjectionId, campuses);
        for (let index = 1; index <= 100; index += 1) {
          await insertProjectedPark(pool, oldProjectionId, {
            northMeters: 0,
            // Keep all 100 fillers within the original 2.5 km extent so the
            // multi-park campus remains the sole candidate on the final page.
            eastMeters: index * 25,
            parkId: indexedUUID(8, index),
          });
        }
        await writer.publish(
          oldProjectionId,
          {
            locationCount: 103,
            chargingPointCount: 408,
            parkCount: 102,
            campusCount: 101,
            quarantineCount: 0,
            conflictCount: 0,
          },
          "2026-08-20T01:02:00.000Z",
        );

        const ordering = await pool.query<{ furthestFiller: number; multiParkDistance: number }>(
          `SELECT max(ceil(ST_Distance(navigation_coordinate,
                    ST_SetSRID(ST_MakePoint(10, 52), 4326)::geography)))
                    FILTER (WHERE campus_id <> $2) AS "furthestFiller",
                  max(ceil(ST_Distance(navigation_coordinate,
                    ST_SetSRID(ST_MakePoint(10, 52), 4326)::geography)))
                    FILTER (WHERE campus_id = $2) AS "multiParkDistance"
           FROM nextstop.charging_campus_power_projection
           WHERE projection_id = $1 AND minimum_power_kw = 100`,
          [oldProjectionId, multiParkCampus.id],
        );
        const distances = ordering.rows[0];
        assert.ok(distances);
        assert.ok(distances.furthestFiller < distances.multiParkDistance,
          "Every filler must precede the multi-park campus under the real search distance ordering.");

        let availabilityNow = new Date("2026-08-20T02:00:00Z");
        const search = new PostGISCandidateSearch(pool, new SignedPaginationCodec(signingKey),
          () => availabilityNow, new AvailabilityContextCodec(signingKey));
        const request = searchRequest([
          [10, 52],
          [10.2, 52],
        ]);
        const snapshotId = randomUUID();
        const snapshotWriter = new AvailabilitySnapshotWriter(pool);
        const liveObservedAt = "2026-08-20T01:59:30.000Z";
        await snapshotWriter.create({ id: snapshotId, providerId: ichTankeStromDescriptor.id,
          sourceHash: "5".repeat(64), observedAt: liveObservedAt, fetchedAt: liveObservedAt });
        const live = swissLiveObservations().map((observation) => ({ ...observation, observedAt: liveObservedAt }));
        await snapshotWriter.write(snapshotId, live);
        await snapshotWriter.publish(snapshotId, live.length, 0, liveObservedAt);
        const pagination = new SignedPaginationCodec(signingKey);
        const disabledSearch = new PostGISCandidateSearch(pool, pagination,
          () => availabilityNow, new AvailabilityContextCodec(signingKey), "inline");
        const legacyFirst = await disabledSearch.search(request);
        assert.ok(legacyFirst.nextCursor);
        assert.equal(legacyFirst.availabilityContext, undefined);
        assert.deepEqual(pagination.decodeSnapshot(legacyFirst.snapshotToken).availabilitySnapshotIds, [snapshotId]);
        const firstPage = await search.search(request);
        assert.equal(firstPage.candidates.length, 50);
        assert.ok(firstPage.nextCursor);
        assert.equal(
          firstPage.candidates.some(({ id }) => id === multiParkCampus.id),
          false,
        );

        assert.ok(firstPage.availabilityContext);
        availabilityNow = new Date("2026-08-20T02:01:00Z");
        // Activation while a legacy search is running preserves the original
        // live snapshot and never introduces an availability context.
        const legacyMiddle = await search.search({ ...request,
          page: { snapshotToken: legacyFirst.snapshotToken, cursor: legacyFirst.nextCursor } });
        assert.equal(legacyMiddle.candidates.length, 50);
        assert.ok(legacyMiddle.nextCursor);
        assert.equal(legacyMiddle.snapshotToken, legacyFirst.snapshotToken);
        assert.equal(legacyMiddle.availabilityContext, undefined);
        assert.deepEqual(pagination.decodeCursor(legacyMiddle.nextCursor).availabilitySnapshotIds, [snapshotId]);
        const legacyLast = await search.search({ ...request,
          page: { snapshotToken: legacyMiddle.snapshotToken, cursor: legacyMiddle.nextCursor } });
        assert.equal(legacyLast.candidates.length, 1);
        assert.equal(legacyLast.availabilityContext, undefined);
        assert.equal(legacyLast.nextCursor, null);
        // Disabling the flag keeps in-flight demand contexts stable, while
        // the disabled server's new searches above remain legacy.
        const demandMiddle = await disabledSearch.search({ ...request,
          page: { snapshotToken: firstPage.snapshotToken, cursor: firstPage.nextCursor } });
        assert.equal(demandMiddle.candidates.length, 50);
        assert.ok(demandMiddle.nextCursor);
        assert.equal(demandMiddle.availabilityContext, firstPage.availabilityContext);
        assert.deepEqual(pagination.decodeCursor(demandMiddle.nextCursor).availabilitySnapshotIds, []);
        const demandLast = await disabledSearch.search({ ...request,
          page: { snapshotToken: demandMiddle.snapshotToken, cursor: demandMiddle.nextCursor } });
        assert.equal(demandLast.candidates.length, 1);
        assert.equal(demandLast.availabilityContext, firstPage.availabilityContext);
        assert.equal(demandLast.nextCursor, null);
        // A class without any context-signing capability fails explicitly;
        // it never silently removes a previously returned context.
        await assert.rejects(new PostGISCandidateSearch(pool, pagination, () => availabilityNow).search({ ...request,
          page: { snapshotToken: firstPage.snapshotToken, cursor: firstPage.nextCursor } }), /pagination token/u);

        const newProjectionId = randomUUID();
        await pool.query("BEGIN");
        try {
          await pool.query(
            "UPDATE nextstop.projection_versions SET status = 'retired' WHERE id = $1",
            [oldProjectionId],
          );
          await insertProjection(pool, newProjectionId, "active");
          await pool.query("COMMIT");
        } catch (error) {
          await pool.query("ROLLBACK");
          throw error;
        }

        const secondPage = await search.search({
          requestId: request.requestId,
          criteria: {
            minimumPowerKW: 100,
            minimumChargingPoints: 4,
            distanceRangeMeters: { maximum: 100_000, minimum: 50_000 },
          },
          route: {
            coordinates: request.route.coordinates,
            type: "LineString",
          },
          page: {
            snapshotToken: firstPage.snapshotToken,
            cursor: firstPage.nextCursor,
          },
        });
        assert.equal(secondPage.candidates.length, 50);
        assert.ok(secondPage.nextCursor);
        const thirdPage = await search.search({ ...request,
          page: { snapshotToken: secondPage.snapshotToken, cursor: secondPage.nextCursor } });
        assert.equal(thirdPage.candidates.length, 1);
        assert.equal(thirdPage.nextCursor, null);
        assert.equal(thirdPage.snapshotToken, firstPage.snapshotToken);
        assert.equal(thirdPage.availabilityContext, firstPage.availabilityContext);
        assert.equal(secondPage.snapshotToken, firstPage.snapshotToken);
        assert.equal(secondPage.availabilityContext, firstPage.availabilityContext);
        assert.equal(thirdPage.candidates[0]?.id, multiParkCampus.id);
        assert.equal(thirdPage.candidates[0]?.chargingPoints, 7);
        assert.equal(thirdPage.candidates[0]?.locationLookups.length, 3);
        assert.equal(
          thirdPage.candidates[0]?.operatorChargingPoints.reduce(
            (sum, { chargingPoints }) => sum + chargingPoints,
            0,
          ),
          7,
        );

        const allCandidateIds = [
          ...firstPage.candidates.map(({ id }) => id),
          ...secondPage.candidates.map(({ id }) => id),
          ...thirdPage.candidates.map(({ id }) => id),
        ];
        assert.equal(allCandidateIds.length, 101);
        assert.equal(new Set(allCandidateIds).size, 101);
        assert.equal(
          allCandidateIds.filter((id) => id === multiParkCampus.id).length,
          1,
        );
      },
    );

    await context.test("creates fine and campus power thresholds with GiST indexes", async () => {
      await resetDatabase(pool);
      const projectionId = await insertActiveProjection(pool);
      await insertPointPark(pool, projectionId, {
        latitude: 52,
        longitude: 10.01,
        parkId: "32000000-0000-4000-8000-000000000001",
      });
      const thresholds = await pool.query<{ readonly minimumPowerKW: number }>(
        `SELECT minimum_power_kw AS "minimumPowerKW"
         FROM nextstop.charging_park_power_projection
         WHERE projection_id = $1
         ORDER BY minimum_power_kw`,
        [projectionId],
      );
      assert.deepEqual(
        thresholds.rows.map(({ minimumPowerKW }) => minimumPowerKW),
        minimumPowerOptions.filter((minimumPowerKW) => minimumPowerKW <= 150),
      );
      const campusThresholds = await pool.query<{ readonly minimumPowerKW: number }>(
        `SELECT minimum_power_kw AS "minimumPowerKW"
         FROM nextstop.charging_campus_power_projection
         WHERE projection_id = $1
         ORDER BY minimum_power_kw`,
        [projectionId],
      );
      assert.deepEqual(campusThresholds.rows, thresholds.rows);
      // With one qualifying row, a B-tree scan plus a sort is a valid cheaper
      // plan. Verify the deployed GiST index contract and its KNN capability,
      // independently of that fixture's cost estimates or planner preferences.
      const indexes = await pool.query<{
        readonly indexname: string;
        readonly tableName: string;
        readonly accessMethod: string;
        readonly columns: string[];
        readonly usable: boolean;
        readonly coversAllRows: boolean;
        readonly distanceOrderable: boolean;
      }>(
        `SELECT index_class.relname AS indexname,
                table_class.relname AS "tableName",
                access_method.amname AS "accessMethod",
                (SELECT array_agg(attribute.attname::text ORDER BY key.ordinality)
                 FROM unnest(index_info.indkey) WITH ORDINALITY AS key(attnum, ordinality)
                 JOIN pg_attribute AS attribute
                   ON attribute.attrelid = index_info.indrelid
                  AND attribute.attnum = key.attnum) AS columns,
                index_info.indisvalid AND index_info.indisready AS usable,
                index_info.indpred IS NULL AS "coversAllRows",
                pg_index_column_has_property(index_info.indexrelid, 3, 'distance_orderable')
                  AS "distanceOrderable"
         FROM pg_index AS index_info
         JOIN pg_class AS index_class ON index_class.oid = index_info.indexrelid
         JOIN pg_class AS table_class ON table_class.oid = index_info.indrelid
         JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
         JOIN pg_am AS access_method ON access_method.oid = index_class.relam
         WHERE namespace.nspname = 'nextstop'
           AND index_class.relname IN (
             'charging_park_power_projection_lookup_gist',
             'charging_campus_power_projection_lookup_gist'
           )
         ORDER BY index_class.relname`,
      );
      assert.deepEqual(indexes.rows.map(({ indexname }) => indexname), [
        "charging_campus_power_projection_lookup_gist",
        "charging_park_power_projection_lookup_gist",
      ]);
      for (const { indexname, ...properties } of indexes.rows) {
        assert.deepEqual(properties, {
          tableName: indexname.replace("_lookup_gist", ""),
          accessMethod: "gist",
          columns: ["projection_id", "minimum_power_kw", "navigation_coordinate"],
          usable: true,
          coversAllRows: true,
          distanceOrderable: true,
        });
      }
      const functionSettings = await pool.query<{
        readonly settings: string[] | null;
      }>(
        `SELECT procedure.proconfig AS settings
         FROM pg_proc AS procedure
         JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
         WHERE namespace.nspname = 'nextstop'
           AND procedure.proname IN (
             'rebuild_charging_park_power_projection',
             'rebuild_charging_campus_power_projection'
           )
         ORDER BY procedure.proname`,
      );
      assert.equal(functionSettings.rows.length, 2);
      assert.ok(functionSettings.rows.every(({ settings }) => settings?.includes("work_mem=128MB")));
    });

    await context.test(
      "backfills a populated v7 schema into searchable singleton campuses",
      async () => {
        await pool.query("DROP SCHEMA IF EXISTS nextstop CASCADE");
        for (const migrationName of versionSevenMigrations) {
          await applyMigration(pool, migrationName);
        }

        const projectionId = "86000000-0000-4000-8000-000000000001";
        const firstParkId = "86100000-0000-4000-8000-000000000001";
        const secondParkId = "86100000-0000-4000-8000-000000000002";
        const foodProjectionId = "87000000-0000-4000-8000-000000000001";
        await insertProjection(pool, projectionId, "active");
        await insertLegacyFinePark(pool, projectionId, {
          latitude: 52,
          longitude: 10.05,
          operatorName: "Alpha Charge",
          parkId: firstParkId,
          pointPowersKW: [150, 150, 50],
        });
        await insertLegacyFinePark(pool, projectionId, {
          latitude: 52.018,
          longitude: 10.05,
          operatorName: "Beta Charge",
          parkId: secondParkId,
          pointPowersKW: [300, 300],
        });
        await pool.query(
          `UPDATE nextstop.projection_versions
           SET location_count = 2,
               charging_point_count = 5,
               park_count = 2
           WHERE id = $1`,
          [projectionId],
        );

        await pool.query(
          `INSERT INTO nextstop.food_poi_projection_versions (
             id, source_dataset_hash, source_observed_at, fetched_at, built_at,
             published_at, status, source_urls, poi_count, quarantine_count
           ) VALUES (
             $1, $2, '2026-08-18T00:00:00Z', '2026-08-18T01:00:00Z',
             '2026-08-18T01:01:00Z', '2026-08-18T01:02:00Z', 'active',
             ARRAY['https://download.geofabrik.de/europe/germany-latest.osm.pbf'], 1, 0
           )`,
          [foodProjectionId, "f".repeat(64)],
        );
        await pool.query(
          `INSERT INTO nextstop.food_poi_projection (
             projection_id, osm_type, osm_id, chain, name, coordinate,
             address, match_method, source_record_url, source_observed_at, fetched_at
           )
           SELECT $1, 'node', 88001, 'mcdonalds', 'Upgrade Restaurant',
                  ST_Project(park.navigation_coordinate, 300, 0),
                  '{}'::jsonb, 'brand_wikidata',
                  'https://www.openstreetmap.org/node/88001',
                  '2026-08-18T00:00:00Z', '2026-08-18T01:00:00Z'
           FROM nextstop.charging_park_projection AS park
           WHERE park.projection_id = $2 AND park.park_id = $3`,
          [foodProjectionId, projectionId, firstParkId],
        );
        await pool.query(
          `INSERT INTO nextstop.charging_park_food_poi_matches (
             charging_projection_id, food_projection_id, park_id,
             osm_type, osm_id, broad_distance_meters
           ) VALUES ($1, $2, $3, 'node', 88001, 0)`,
          [projectionId, foodProjectionId, firstParkId],
        );

        const stalePower = await pool.query<{
          readonly chargingPointCount: number;
        }>(
          `SELECT charging_point_count AS "chargingPointCount"
           FROM nextstop.charging_park_power_projection
           WHERE projection_id = $1 AND park_id = $2 AND minimum_power_kw = 100`,
          [projectionId, firstParkId],
        );
        assert.deepEqual(stalePower.rows, [{ chargingPointCount: 1 }]);

        await applyMigration(pool, conditionalCampusMigration);

        const migrations = await pool.query<{ readonly name: string }>(
          `SELECT name
           FROM nextstop.schema_migrations
           ORDER BY name`,
        );
        assert.deepEqual(
          migrations.rows.map(({ name }) => name),
          [...versionSevenMigrations, conditionalCampusMigration],
        );

        const campuses = await pool.query<{
          readonly campusId: string;
          readonly memberParkIds: string[];
          readonly memberLocationIds: string[];
        }>(
          `SELECT campus_id AS "campusId",
                  member_park_ids AS "memberParkIds",
                  member_location_ids AS "memberLocationIds"
           FROM nextstop.charging_campus_projection
           WHERE projection_id = $1
           ORDER BY campus_id`,
          [projectionId],
        );
        assert.deepEqual(campuses.rows, [
          {
            campusId: firstParkId,
            memberParkIds: [firstParkId],
            memberLocationIds: [firstParkId],
          },
          {
            campusId: secondParkId,
            memberParkIds: [secondParkId],
            memberLocationIds: [secondParkId],
          },
        ]);
        const projectionCounts = await pool.query<{
          readonly campusCount: number;
          readonly parkCount: number;
        }>(
          `SELECT campus_count AS "campusCount", park_count AS "parkCount"
           FROM nextstop.projection_versions
           WHERE id = $1`,
          [projectionId],
        );
        assert.deepEqual(projectionCounts.rows, [{ campusCount: 2, parkCount: 2 }]);

        const campusPower = await pool.query<{
          readonly campusId: string;
          readonly chargingPointCount: number;
          readonly maximumPowerKW: number;
          readonly operatorChargingPoints: {
            readonly name: string;
            readonly chargingPoints: number;
          }[];
        }>(
          `SELECT campus_id AS "campusId",
                  charging_point_count AS "chargingPointCount",
                  maximum_power_kw AS "maximumPowerKW",
                  operator_charging_point_counts AS "operatorChargingPoints"
           FROM nextstop.charging_campus_power_projection
           WHERE projection_id = $1 AND minimum_power_kw = 100
           ORDER BY campus_id`,
          [projectionId],
        );
        assert.deepEqual(campusPower.rows, [
          {
            campusId: firstParkId,
            chargingPointCount: 2,
            maximumPowerKW: 150,
            operatorChargingPoints: [{ name: "Alpha Charge", chargingPoints: 2 }],
          },
          {
            campusId: secondParkId,
            chargingPointCount: 2,
            maximumPowerKW: 300,
            operatorChargingPoints: [{ name: "Beta Charge", chargingPoints: 2 }],
          },
        ]);

        const retainedFoodMatches = await pool.query<{
          readonly actualDistanceMeters: number;
          readonly broadDistanceMeters: number;
          readonly parkId: string;
        }>(
          `SELECT match.park_id AS "parkId",
                  match.broad_distance_meters AS "broadDistanceMeters",
                  round(ST_Distance(
                    park.navigation_coordinate,
                    food.coordinate
                  ))::integer AS "actualDistanceMeters"
           FROM nextstop.charging_park_food_poi_matches AS match
           JOIN nextstop.charging_park_projection AS park
             ON park.projection_id = match.charging_projection_id
            AND park.park_id = match.park_id
           JOIN nextstop.food_poi_projection AS food
             ON food.projection_id = match.food_projection_id
            AND food.osm_type = match.osm_type
            AND food.osm_id = match.osm_id
           WHERE match.charging_projection_id = $1
             AND match.food_projection_id = $2`,
          [projectionId, foodProjectionId],
        );
        assert.deepEqual(retainedFoodMatches.rows, [{
          actualDistanceMeters: 300,
          broadDistanceMeters: 300,
          parkId: firstParkId,
        }]);

        const request = searchRequest([
          [10, 52],
          [10.2, 52],
        ]);
        // The current reader requires all additive migrations after the v8
        // upgrade assertions above have verified the historical transition.
        await applyMigrations(pool);
        const response = await candidateSearch(pool).search({
          ...request,
          criteria: {
            ...request.criteria,
            minimumChargingPoints: 2,
          },
        });
        assert.deepEqual(
          response.candidates.map(({ id }) => id),
          [firstParkId, secondParkId],
        );
        assert.equal(response.nextCursor, null);
        const snapshot = new SignedPaginationCodec(signingKey).decodeSnapshot(
          response.snapshotToken,
        );
        assert.equal(snapshot.projectionId, projectionId);
        assert.equal(snapshot.foodProjectionId, null);
        assert.deepEqual(snapshot.availabilitySnapshotIds, []);
      },
    );
    await context.test("confirmed operator inventory versions capacity before search, selection and signed pagination", async () => {
      await verifyConfirmedOperatorInventoryProjection(pool);
    });
    await context.test("reviewed site equipment survives an unchanged register edition and rejects contradictory evidence", async () => {
      await verifyReviewedCapacities(pool);
    });
  },
);

function candidateSearch(pool: Pool): PostGISCandidateSearch {
  return new PostGISCandidateSearch(
    pool,
    new SignedPaginationCodec(signingKey),
    () => new Date("2026-08-14T09:00:00.000Z"),
    undefined, "inline",
  );
}

function searchRequest(
  coordinates: SearchRequest["route"]["coordinates"],
): SearchRequest {
  return {
    requestId: randomUUID(),
    route: { type: "LineString", coordinates },
    criteria: {
      distanceRangeMeters: { minimum: 50_000, maximum: 100_000 },
      minimumChargingPoints: 4,
      minimumPowerKW: 100,
    },
  };
}

async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE nextstop.projection_versions,
              nextstop.food_poi_projection_versions,
              nextstop.provider_records
     CASCADE`,
  );
}

async function applyMigration(pool: Pool, migrationName: string): Promise<void> {
  const migration = await readFile(
    new URL(`../../migrations/${migrationName}`, import.meta.url),
    "utf8",
  );
  await pool.query(migration);
}

function foodRecord(
  id: number,
  chain: "mcdonalds" | "burger_king",
  latitude: number,
  longitude: number,
): OpenStreetMapFoodPOIRecord {
  return {
    osmType: "node",
    osmId: id,
    chain,
    name: chain === "mcdonalds" ? "McDonald's" : "Burger King",
    geometry: { type: "Point", coordinates: [longitude, latitude] },
    address: {},
    matchMethod: "brand_wikidata",
    sourceRecordURL: `https://www.openstreetmap.org/node/${id}`,
    sourceObservedAt: "2026-08-18T00:00:00.000Z",
    fetchedAt: "2026-08-18T01:00:00.000Z",
  };
}

async function insertActiveProjection(pool: Pool): Promise<string> {
  const id = randomUUID();
  await insertProjection(pool, id, "active");
  return id;
}

async function insertProjection(
  pool: Pool,
  id: string,
  status: "active" | "retired",
): Promise<void> {
  await pool.query(
    `INSERT INTO nextstop.projection_versions (
       id, source_dataset_hash, source_observed_at, built_at, published_at,
       status, coverage_status, active_sources, unavailable_sources
     ) VALUES (
       $1, $2, '2026-07-07T00:00:00Z', '2026-08-14T07:00:00Z',
       '2026-08-14T08:00:00Z', $3, 'complete', $4, '{}'
     )`,
    [id, "b".repeat(64), status, [bundesnetzagenturDescriptor.id]],
  );
}

interface LegacyFineParkInput {
  readonly latitude: number;
  readonly longitude: number;
  readonly operatorName: string;
  readonly parkId: string;
  readonly pointPowersKW: readonly number[];
}

async function insertLegacyFinePark(
  pool: Pool,
  projectionId: string,
  input: LegacyFineParkInput,
): Promise<void> {
  const maximumPowerKW = Math.max(...input.pointPowersKW);
  const pointRows = input.pointPowersKW.map((maximumPower, index) => ({
    charging_point_id: randomUUID(),
    maximum_power_kw: maximumPower,
    provider_evse_key: `${input.parkId}-${index}`,
  }));
  await pool.query(
    `INSERT INTO nextstop.normalized_charging_locations (
       projection_id, location_id, name, operator_name, coordinate,
       address, active, source_reference
     ) VALUES (
       $1, $2, $3, $3,
       ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography,
       '{}'::jsonb, true, '{}'::jsonb
     )`,
    [
      projectionId,
      input.parkId,
      input.operatorName,
      input.longitude,
      input.latitude,
    ],
  );
  await pool.query(
    `INSERT INTO nextstop.normalized_charging_points (
       projection_id, charging_point_id, location_id, provider_id,
       provider_evse_key, identity_decision, connectors, maximum_power_kw,
       availability_state, availability_is_live, source_reference
     )
     SELECT $1,
            item.charging_point_id,
            $2,
            $3,
            item.provider_evse_key,
            'unresolved',
            jsonb_build_array(jsonb_build_object(
              'sourceValue', 'fixture',
              'maximumPowerKW', item.maximum_power_kw
            )),
            item.maximum_power_kw,
            'unknown',
            false,
            '{}'::jsonb
     FROM jsonb_to_recordset($4::jsonb) AS item(
       charging_point_id uuid,
       maximum_power_kw integer,
       provider_evse_key text
     )`,
    [
      projectionId,
      input.parkId,
      bundesnetzagenturDescriptor.id,
      JSON.stringify(pointRows),
    ],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_projection (
       projection_id, park_id, name, centroid, navigation_coordinate,
       member_location_ids, operators, operator_charging_point_counts,
       charging_point_count, known_available_count, known_unavailable_count,
       unknown_count, availability_complete, maximum_power_kw,
       source_summaries, data_updated_at
     ) VALUES (
       $1, $2, $3,
       ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography,
       ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography,
       ARRAY[$2]::uuid[], ARRAY[$3]::text[], $6::jsonb,
       $7, 0, 0, $7, false, $8, $9::jsonb, '2026-07-07T00:00:00Z'
     )`,
    [
      projectionId,
      input.parkId,
      input.operatorName,
      input.longitude,
      input.latitude,
      JSON.stringify([{
        operatorName: input.operatorName,
        chargingPointCount: input.pointPowersKW.length,
      }]),
      input.pointPowersKW.length,
      maximumPowerKW,
      JSON.stringify([{
        id: bundesnetzagenturDescriptor.id,
        name: bundesnetzagenturDescriptor.name,
        qualityTier: "authority",
        staticObservedAt: "2026-07-07T00:00:00.000Z",
      }]),
    ],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_location_memberships (
       projection_id, park_id, location_id
     ) VALUES ($1, $2, $2)`,
    [projectionId, input.parkId],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_power_projection (
       projection_id, park_id, minimum_power_kw, centroid,
       navigation_coordinate, charging_point_count, known_available_count,
       known_unavailable_count, unknown_count, maximum_power_kw, operators,
       operator_charging_point_counts
     )
     SELECT park.projection_id, park.park_id, 100, park.centroid,
            park.navigation_coordinate, 1, 0, 0, 1, $3,
            ARRAY[$4]::text[], $5::jsonb
     FROM nextstop.charging_park_projection AS park
     WHERE park.projection_id = $1 AND park.park_id = $2`,
    [
      projectionId,
      input.parkId,
      maximumPowerKW,
      input.operatorName,
      JSON.stringify([{ name: input.operatorName, chargingPoints: 1 }]),
    ],
  );
}

interface ProjectedParkInput {
  readonly parkId: string;
  readonly northMeters: number;
  readonly eastMeters?: number;
  readonly knownUnavailable?: number;
  readonly unknown?: number;
}

async function insertProjectedPark(
  pool: Pool,
  projectionId: string,
  input: ProjectedParkInput,
): Promise<void> {
  const point = await projectedCoordinate(
    pool,
    { latitude: 52, longitude: 10 },
    input.northMeters,
    input.eastMeters ?? 0,
  );
  await insertPointPark(pool, projectionId, {
    parkId: input.parkId,
    latitude: point.latitude,
    longitude: point.longitude,
    ...(input.knownUnavailable === undefined
      ? {}
      : { knownUnavailable: input.knownUnavailable }),
    ...(input.unknown === undefined ? {} : { unknown: input.unknown }),
  });
}

async function projectedCoordinate(
  pool: Pool,
  origin: Readonly<{ latitude: number; longitude: number }>,
  northMeters: number,
  eastMeters = 0,
): Promise<Readonly<{ latitude: number; longitude: number }>> {
  const coordinate = await pool.query<{
    readonly latitude: number;
    readonly longitude: number;
  }>(
    `SELECT ST_Y(projected::geometry) AS latitude,
            ST_X(projected::geometry) AS longitude
     FROM (
       SELECT ST_Project(
         ST_Project(
           ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
           $3::double precision,
           pi() / 2
         ),
         $4::double precision,
         0::double precision
       ) AS projected
     ) AS point`,
    [origin.longitude, origin.latitude, eastMeters, northMeters],
  );
  const point = coordinate.rows[0];
  assert.ok(point);
  return point;
}

interface PointParkInput {
  readonly parkId: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly knownUnavailable?: number;
  readonly unknown?: number;
}

async function insertPointPark(
  pool: Pool,
  projectionId: string,
  input: PointParkInput,
): Promise<void> {
  const knownUnavailable = input.knownUnavailable ?? 0;
  const unknown = input.unknown ?? 4;
  const knownAvailable = 4 - knownUnavailable - unknown;
  await pool.query(
    `INSERT INTO nextstop.normalized_charging_locations (
       projection_id, location_id, name, operator_name, coordinate,
       address, active, source_reference
     ) VALUES (
       $1, $2, 'Fixture Park', 'Fixture Operator',
       ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
       '{}'::jsonb, true, '{}'::jsonb
     )`,
    [projectionId, input.parkId, input.longitude, input.latitude],
  );
  const pointRows = Array.from({ length: 4 }, (_, index) => {
    const state =
      index < knownAvailable
        ? "available"
        : index < knownAvailable + knownUnavailable
          ? "occupied"
          : "unknown";
    return {
      charging_point_id: randomUUID(),
      provider_id: bundesnetzagenturDescriptor.id,
      provider_evse_key: `${input.parkId}-${index}`,
      maximum_power_kw: 150,
      availability_state: state,
      availability_is_live: state !== "unknown",
    };
  });
  await pool.query(
    `INSERT INTO nextstop.normalized_charging_points (
       projection_id, charging_point_id, location_id, provider_id,
       provider_evse_key, identity_decision, connectors, maximum_power_kw,
       availability_state, availability_is_live, source_reference
     )
     SELECT $1,
            charging_point_id,
            $2,
            provider_id,
            provider_evse_key,
            'unresolved',
            '[{"sourceValue":"fixture","maximumPowerKW":150}]'::jsonb,
            maximum_power_kw,
            availability_state,
            availability_is_live,
            '{}'::jsonb
     FROM jsonb_to_recordset($3::jsonb) AS item(
       charging_point_id uuid,
       provider_id text,
       provider_evse_key text,
       maximum_power_kw integer,
       availability_state text,
       availability_is_live boolean
     )`,
    [projectionId, input.parkId, JSON.stringify(pointRows)],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_projection (
       projection_id, park_id, name, centroid, navigation_coordinate,
       member_location_ids, operators, operator_charging_point_counts, charging_point_count,
       known_available_count, known_unavailable_count, unknown_count,
       availability_complete, maximum_power_kw, source_summaries, data_updated_at
     ) VALUES (
       $1, $2, 'Fixture Park',
       ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
       ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
       ARRAY[$2]::uuid[], ARRAY['Fixture Operator'],
       '[{"operatorName":"Fixture Operator","chargingPointCount":4}]'::jsonb, 4,
       $5, $6, $7, $7 = 0, 150, $8::jsonb, '2026-07-07T00:00:00Z'
     )`,
    [
      projectionId,
      input.parkId,
      input.longitude,
      input.latitude,
      knownAvailable,
      knownUnavailable,
      unknown,
      JSON.stringify([
        {
          id: bundesnetzagenturDescriptor.id,
          name: bundesnetzagenturDescriptor.name,
          qualityTier: "authority",
          staticObservedAt: "2026-07-07T00:00:00.000Z",
        },
      ]),
    ],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_location_memberships (
       projection_id, park_id, location_id
     ) VALUES ($1, $2, $2)`,
    [projectionId, input.parkId],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_park_power_projection (
       projection_id, park_id, minimum_power_kw, centroid,
       navigation_coordinate, charging_point_count, known_available_count,
       known_unavailable_count, unknown_count, maximum_power_kw, operators,
       operator_charging_point_counts
     )
     SELECT $1, $2, threshold.minimum_power_kw,
            ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
            ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
            4, $5, $6, $7, 150, ARRAY['Fixture Operator'],
            '[{"name":"Fixture Operator","chargingPoints":4}]'::jsonb
     FROM (VALUES (11), (22), (50), (100), (150))
       AS threshold(minimum_power_kw)`,
    [
      projectionId,
      input.parkId,
      input.longitude,
      input.latitude,
      knownAvailable,
      knownUnavailable,
      unknown,
    ],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_campus_projection (
       projection_id, campus_id, name, centroid, navigation_coordinate,
       member_park_ids, member_location_ids, operators,
       operator_charging_point_counts, charging_point_count,
       known_available_count, known_unavailable_count, unknown_count,
       availability_complete, last_live_observation_at, maximum_power_kw,
       source_summaries, data_updated_at
     )
     SELECT projection_id, park_id, name, centroid, navigation_coordinate,
            ARRAY[park_id], member_location_ids, operators,
            operator_charging_point_counts, charging_point_count,
            known_available_count, known_unavailable_count, unknown_count,
            availability_complete, last_live_observation_at, maximum_power_kw,
            source_summaries, data_updated_at
     FROM nextstop.charging_park_projection
     WHERE projection_id = $1 AND park_id = $2`,
    [projectionId, input.parkId],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_campus_park_memberships (
       projection_id, campus_id, park_id
     ) VALUES ($1, $2, $2)`,
    [projectionId, input.parkId],
  );
  await pool.query(
    `INSERT INTO nextstop.charging_campus_power_projection (
       projection_id, campus_id, minimum_power_kw, centroid,
       navigation_coordinate, charging_point_count, known_available_count,
       known_unavailable_count, unknown_count, last_live_observation_at,
       maximum_power_kw, operators, operator_charging_point_counts
     )
     SELECT projection_id, park_id, minimum_power_kw, centroid,
            navigation_coordinate, charging_point_count, known_available_count,
            known_unavailable_count, unknown_count, last_live_observation_at,
            maximum_power_kw, operators, operator_charging_point_counts
     FROM nextstop.charging_park_power_projection
     WHERE projection_id = $1 AND park_id = $2`,
    [projectionId, input.parkId],
  );
  await pool.query(
    `UPDATE nextstop.projection_versions
     SET campus_count = (
       SELECT count(*)::integer
       FROM nextstop.charging_campus_projection
       WHERE projection_id = $1
     )
     WHERE id = $1`,
    [projectionId],
  );
}

function indexedUUID(prefix: number, index: number): string {
  return `${prefix}0000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function mixedPowerObservations(): NormalizedLocationObservation[] {
  const makeLocation = (
    locationID: string,
    operatorName: string,
    powers: readonly number[],
    latitude: number,
  ): NormalizedLocationObservation => {
    const locationSource = {
      providerId: bundesnetzagenturDescriptor.id,
      sourceRecordId: `location-${locationID}`,
      qualityTier: "authority" as const,
      observedAt: "2026-07-07T00:00:00.000Z",
      fetchedAt: "2026-08-14T07:00:00.000Z",
      contentHash: locationID.replaceAll("-", "").padEnd(64, "0").slice(0, 64),
    };
    return {
      location: {
        id: locationID,
        name: operatorName,
        operatorName,
        coordinate: { latitude, longitude: 10.01 },
        address: {},
        chargingPoints: powers.map((maximumPowerKW, index) => {
          const id = indexedUUID(operatorName === "Fast Charge GmbH" ? 8 : 9, index + 1);
          return {
            id,
            providerEVSEKey: `${locationID}-${index}`,
            identityDecision: "unresolved" as const,
            connectors: [{ sourceValue: "fixture", maximumPowerKW }],
            maximumPowerKW,
            availability: { state: "unknown" as const, isLive: false },
            sourceReference: {
              ...locationSource,
              sourceRecordId: `point-${id}`,
              contentHash: id.replaceAll("-", "").padEnd(64, "0").slice(0, 64),
            },
          };
        }),
        active: true,
        sourceReference: locationSource,
      },
      rawPayload: { fixture: operatorName },
    };
  };
  return [
    makeLocation(
      "81000000-0000-4000-8000-000000000001",
      "Fast Charge GmbH",
      [50, 300, 300, 50],
      52,
    ),
    makeLocation(
      "91000000-0000-4000-8000-000000000001",
      "Slow Charge GmbH",
      [50],
      52.0005,
    ),
  ];
}

function conditionalCampusObservations(): NormalizedLocationObservation[] {
  const sharedCanonicalEVSEIdentity = "DEABCCAMPUSDEDUP";
  return [0, 150, 300].map((northMeters, index) =>
    chargingObservation({
      locationID: indexedUUID(2, index + 1),
      operatorName: `Campus Operator ${index + 1}`,
      northMeters,
      points: [1, 2, ...(index === 1 ? [] : [3])].map((pointIndex) => ({
        id: indexedUUID(3 + index, pointIndex),
        maximumPowerKW: 150,
        ...(
          pointIndex === 1 && index >= 1
            ? { canonicalEVSEIdentity: sharedCanonicalEVSEIdentity }
            : {}
        ),
      })),
    }),
  );
}

function bridgedIdentityConflictObservations(): NormalizedLocationObservation[] {
  const canonicalEVSEIdentity = "DEABCEBRIDGED";
  return [
    chargingObservation({
      locationID: indexedUUID(4, 1),
      operatorName: "Alpha",
      northMeters: 0,
      providerID: ichTankeStromDescriptor.id,
      points: [{
        id: indexedUUID(5, 1),
        maximumPowerKW: 150,
        canonicalEVSEIdentity,
      }],
    }),
    chargingObservation({
      locationID: indexedUUID(4, 2),
      operatorName: "Beta",
      northMeters: 150,
      providerID: ichTankeStromDescriptor.id,
      points: [
        { id: indexedUUID(5, 2), maximumPowerKW: 150 },
        { id: indexedUUID(5, 3), maximumPowerKW: 150 },
      ],
    }),
    chargingObservation({
      locationID: indexedUUID(4, 3),
      operatorName: "Gamma",
      northMeters: 300,
      providerID: ichTankeStromDescriptor.id,
      points: [{
        id: indexedUUID(5, 4),
        maximumPowerKW: 150,
        canonicalEVSEIdentity,
      }],
    }),
  ];
}

interface ChargingObservationInput {
  readonly locationID: string;
  readonly operatorName: string;
  readonly northMeters: number;
  readonly coordinate?: Readonly<{ latitude: number; longitude: number }>;
  readonly providerID?: string;
  readonly points: readonly Readonly<{
    id: string;
    maximumPowerKW: number;
    canonicalEVSEIdentity?: string;
  }>[];
}

function chargingObservation(input: ChargingObservationInput): NormalizedLocationObservation {
  const sourceReference = {
    providerId: input.providerID ?? bundesnetzagenturDescriptor.id,
    sourceRecordId: `location-${input.locationID}`,
    qualityTier: "authority" as const,
    observedAt: "2026-07-07T00:00:00.000Z",
    fetchedAt: "2026-08-20T07:00:00.000Z",
    contentHash: input.locationID.replaceAll("-", "").repeat(2),
  };
  return {
    location: {
      id: input.locationID,
      name: input.operatorName,
      operatorName: input.operatorName,
      coordinate: input.coordinate ?? {
        latitude: 52 + input.northMeters / 111_267,
        longitude: 10.05,
      },
      address: {},
      chargingPoints: input.points.map((point) => ({
        id: point.id,
        providerEVSEKey: `fixture-${point.id}`,
        ...(point.canonicalEVSEIdentity === undefined
          ? {}
          : { canonicalEVSEIdentity: point.canonicalEVSEIdentity }),
        identityDecision:
          point.canonicalEVSEIdentity === undefined ? "unresolved" as const : "exact" as const,
        connectors: [{ sourceValue: "fixture", maximumPowerKW: point.maximumPowerKW }],
        maximumPowerKW: point.maximumPowerKW,
        availability: { state: "unknown" as const, isLive: false },
        sourceReference: {
          ...sourceReference,
          sourceRecordId: `point-${point.id}`,
          contentHash: point.id.replaceAll("-", "").repeat(2),
        },
      })),
      active: true,
      sourceReference,
    },
    rawPayload: { fixture: input.operatorName },
  };
}

function swissStaticObservations(): NormalizedLocationObservation[] {
  return [1, 2, 3, 4].map((index) => {
    const nativeIdentity = `CH*ABC*E${index}`;
    const providerEVSEKey = `CHABCE${index}`;
    const sourceReference = {
      providerId: ichTankeStromDescriptor.id,
      sourceRecordId: nativeIdentity,
      qualityTier: "authority" as const,
      observedAt: "2026-08-14T08:00:00.000Z",
      fetchedAt: "2026-08-14T08:00:01.000Z",
      contentHash: index.toString(16).repeat(64),
    };
    return {
      location: {
        id: indexedUUID(6, index),
        name: "Swiss Live Park",
        operatorName: "Swiss Operator",
        coordinate: { latitude: 52, longitude: 10.01 },
        address: {},
        chargingPoints: [
          {
            id: indexedUUID(7, index),
            nativeIdentity,
            providerEVSEKey,
            canonicalEVSEIdentity: providerEVSEKey,
            identityDecision: "exact" as const,
            connectors: [{ sourceValue: "CCS Combo 2 Plug" }],
            maximumPowerKW: 150,
            availability: { state: "unknown" as const, isLive: false },
            sourceReference,
          },
        ],
        active: true,
        sourceReference,
      },
      rawPayload: { EvseID: nativeIdentity },
    };
  });
}

function swissLiveObservations(): NormalizedAvailabilityObservation[] {
  const states = ["available", "occupied", "unknown"] as const;
  return states.map((state, offset) => {
    const index = offset + 1;
    const nativeIdentity = `CH*ABC*E${index}`;
    return {
      providerEVSEKey: `CHABCE${index}`,
      nativeIdentity,
      state,
      observedAt: "2026-08-14T08:59:00.000Z",
      sourceReference: {
        providerId: ichTankeStromDescriptor.id,
        sourceRecordId: nativeIdentity,
        qualityTier: "authority",
        observedAt: "2026-08-14T08:59:00.000Z",
        fetchedAt: "2026-08-14T08:59:01.000Z",
        contentHash: (offset + 5).toString(16).repeat(64),
      },
    };
  });
}

function swissAuthorityStaticPayload() {
  return {
    EVSEData: [
      {
        OperatorID: "CH*ABC",
        OperatorName: "Swiss Authority Operator",
        EVSEDataRecord: [1, 2].map((index) => ({
          Address: {
            City: "Bern",
            Country: "CHE",
            PostalCode: "3000",
            Street: "Bahnhofplatz 1",
            Region: null,
          },
          ChargingFacilities: [{ power: "150.0" }],
          ChargingStationNames: [{ lang: "de", value: "Behörden-Ladepark Bern" }],
          EvseID: `CH*ABC*E${index}`,
          GeoCoordinates: { Google: `46.948${index} 7.4474` },
          Plugs: ["CCS Combo 2 Plug"],
        })),
      },
    ],
  };
}

function swissAuthorityLivePayload() {
  return {
    EVSEStatuses: [
      {
        OperatorID: "CH*ABC",
        OperatorName: "Swiss Authority Operator",
        EVSEStatusRecord: [
          { EvseID: "CH*ABC*E1", EVSEStatus: "Available" },
          { EvseID: "CH*ABC*E2", EVSEStatus: "Occupied" },
        ],
      },
    ],
  };
}

function assertDedicatedTestDatabase(value: string): void {
  const databaseName = new URL(value).pathname.slice(1);
  if (!databaseName.endsWith("_test")) {
    throw new Error("PostGIS integration tests require a database ending in _test.");
  }
}
