import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { importStaticProjection } from "../../src/application/static-projection-importer.js";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import { replaceGermanSiteInventories } from "../../src/persistence/german-site-inventory-writer.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { readBundesnetzagenturCSV } from "../../src/providers/bundesnetzagentur/csv-provider.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { ocpiStatus, relayEVSEKey } from "../../src/providers/mobilithek/observations.js";
import upstream from "../fixtures/mobilithek/fastned-hildesheim.json" with { type: "json" };

// Hildesheim, official register of 12 November 2026 and Eco-Movement 317835 of 10 December.
export async function verifySecondaryConnectorPower(pool: Pool): Promise<void> {
  const now = new Date("2026-12-10T05:30:00Z"),
    asOf = now.toISOString(),
    provider = "ionity_ecomovement";
  const datasetHash = "d".repeat(64),
    register = bundesnetzagenturDescriptor.id;
  const records = [];
  for await (const row of readBundesnetzagenturCSV({
    filePath: fileURLToPath(new URL("../fixtures/bundesnetzagentur/fastned-hildesheim.csv", import.meta.url)),
    fetchedAt: asOf,
    observedAt: asOf,
  }))
    records.push(row);
  const locations = records.flatMap((row) => (row.kind === "observation" ? [row.observation.location] : []));
  assert.equal(locations.length, 2);
  const operator = locations[0]!.operatorName;
  const catalogue = new GermanSiteCatalogue(provider, asOf);
  catalogue.add(upstream, asOf);
  const { siteInventories, geographicClaims } = catalogue.reconciliation(),
    site = siteInventories[0]!;
  assert.equal(site.geographicUnique, true);
  const snapshot = randomUUID(),
    otherSnapshot = randomUUID(),
    client = await pool.connect();
  let projection: string | undefined;
  try {
    for (const [id, supply] of [
      [snapshot, provider],
      [otherSnapshot, "chargecloud"],
    ])
      await pool.query(
        `INSERT INTO nextstop.availability_snapshots
      (id,provider_id,source_hash,observed_at,fetched_at,published_at,status,german_site_catalog_at) VALUES($1,$2,$3,$4,$4,$4,'active',$4)`,
        [id, supply, datasetHash, now],
      );
    await replaceGermanSiteInventories(client, provider, siteInventories, geographicClaims, now);
    await replaceGermanSiteInventories(client, "chargecloud", [], [], now);
    for (const outlet of upstream.charging_pool.flatMap((station) => station.evses)) {
      await pool.query(
        `INSERT INTO nextstop.availability_observations (snapshot_id,provider_id,provider_evse_key,native_identity,availability_state,observed_at,source_reference)
         VALUES($1,$2,$3,$4,$5,$6,'{}')`,
        [
          snapshot,
          provider,
          relayEVSEKey(provider, outlet.evse_id),
          outlet.evse_id,
          ocpiStatus(outlet.status),
          now,
        ],
      );
    }
    const result = await importStaticProjection(
      pool,
      [{ providerId: register, datasetHash, observedAt: asOf, records }],
      [],
      () => now,
    );
    projection = result.projectionId;
    const campus = (
      await pool.query<{ id: string }>(
        "SELECT campus_id AS id FROM nextstop.charging_campus_projection WHERE projection_id=$1",
        [projection],
      )
    ).rows[0]!.id;
    const repository = new PostgresCandidateAvailability(pool);
    async function expect(
      known: number,
      unknown: number,
      reason: string,
      minimumPowerKW: MinimumPowerKW = 300,
    ) {
      const answer = await repository.read(
        {
          projectionId: result.projectionId,
          candidateKind: "campus",
          minimumPowerKW,
          expiresAt: +now + 3_600_000,
          germanStatusPolicy: "lastReported",
        },
        [{ id: campus, operatorNames: [operator] }],
        now,
      );
      const status = answer.candidates[0]?.availability;
      assert.deepEqual(
        [status?.knownAvailable, status?.knownUnavailable, status?.unknown],
        [known, 0, unknown],
        reason,
      );
    }
    await expect(4, 0, "four physical 300 kW EVSEs; weaker CHAdeMO ratings differ (300/50)");
    await expect(4, 0, "same live outlets at the inclusive 150 kW threshold", 150);
    async function setPostalCode(code: string) {
      await pool.query(
        "UPDATE nextstop.normalized_charging_locations SET address=jsonb_set(address,'{postalCode}',to_jsonb($1::text)) WHERE projection_id=$2 AND location_id=$3",
        [code, projection, locations[0]!.id],
      );
    }
    await setPostalCode("31134");
    await expect(
      0,
      4,
      "as in Dinslaken, two register postal codes at one pin cannot prove one complete site",
    );
    await setPostalCode("31135");
    await expect(4, 0, "the consistent register postal code restores the complete site");
    await pool.query(
      `INSERT INTO nextstop.german_site_claims VALUES ($1,'other',ARRAY['Fastned'],ST_SetSRID(ST_MakePoint(9.9968,52.1609),4326)::geography)`,
      [provider],
    );
    await expect(0, 4, "a competing site remains disqualifying");
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=$1 AND location_id='other'", [
      provider,
    ]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id='chargecloud'");
    await expect(0, 4, "an unavailable neighbourhood receipt prevents a geographic match");
    await replaceGermanSiteInventories(client, "chargecloud", [], [], now);
    const dual = locations.map((l) => l.chargingPoints.find((p) => p.connectors.length === 2)!);
    const ccs = "DC Fahrzeugkupplung Typ Combo 2 (CCS)",
      cha = "DC CHAdeMO";
    const cables = (ccsPower: number, chaPower: number) => [
      { sourceValue: ccs, maximumPowerKW: ccsPower },
      { sourceValue: cha, maximumPowerKW: chaPower },
    ];
    const rating = (index: number, types: ReturnType<typeof cables>) =>
      pool.query(
        "UPDATE nextstop.normalized_charging_points SET connectors=$1 WHERE projection_id=$2 AND charging_point_id=$3",
        [JSON.stringify(types), projection, dual[index]!.id],
      );
    await rating(0, cables(300, 50));
    await rating(1, cables(50, 300));
    const dualKeys = site.points
      .filter((point) => point.connectors?.length === 2)
      .map((point) => point.evseKey);
    const altered = site.points.map((point) =>
      point.evseKey === dualKeys[1] ? { ...point, connectors: cables(50, 300) } : point,
    );
    await pool.query(
      "UPDATE nextstop.german_site_inventories SET points=$1 WHERE provider_id=$2 AND location_id=$3",
      [JSON.stringify(altered), provider, site.locationId],
    );
    await expect(0, 4, "anonymous dual-standard outlets can be paired with incompatible maximum standards");
    async function identify(index: number, key: string) {
      await pool.query(
        `UPDATE nextstop.normalized_charging_points
      SET native_identity=$1,canonical_evse_identity=$1,provider_evse_key=$1,identity_decision='exact'
      WHERE projection_id=$2 AND charging_point_id=$3`,
        [key, projection, dual[index]!.id],
      );
    }
    await identify(0, dualKeys[0]!);
    await expect(
      4,
      0,
      "an exact matching ID fixes one pair; the only remaining anonymous counterpart also matches",
    );
    await identify(0, dualKeys[1]!);
    await expect(1, 3, "a common site total cannot override a conflicting maximum standard on the exact ID");
    await identify(0, site.points.find((point) => point.connectors?.length === 1)!.evseKey);
    await expect(1, 3, "the known identity must have the same complete connector set");
    await identify(0, dualKeys[0]!);
    await expect(4, 0, "restoring the exact connector set restores the complete inventory");
    await rating(0, cables(400, 50));
    await pool.query(
      "UPDATE nextstop.normalized_charging_points SET maximum_power_kw=400 WHERE projection_id=$1 AND charging_point_id=$2",
      [projection, dual[0]!.id],
    );
    await expect(1, 3, "the EVSE rating must agree");
  } finally {
    if (projection) await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1", [projection]);
    await pool.query("DELETE FROM nextstop.german_site_claims WHERE provider_id=ANY($1)", [
      [provider, "chargecloud"],
    ]);
    await pool.query("DELETE FROM nextstop.german_geographic_catalogues WHERE provider_id=ANY($1)", [
      [provider, "chargecloud"],
    ]);
    await pool.query("DELETE FROM nextstop.german_site_inventories WHERE provider_id=$1 AND location_id=$2", [
      provider,
      site.locationId,
    ]);
    await pool.query("DELETE FROM nextstop.availability_snapshots WHERE id=ANY($1)", [
      [snapshot, otherSnapshot],
    ]);
    client.release();
  }
}
