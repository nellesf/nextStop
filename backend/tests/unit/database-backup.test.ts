import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { backupArguments, backupConfiguration, verifyBackupBytes } from "../../src/jobs/database-backup.js";

const environment = { NEXTSTOP_RUNTIME: "cloud-run", NEXTSTOP_ENVIRONMENT: "staging",
  DATABASE_TRANSPORT: "cloud-sql-socket", CLOUD_SQL_CONNECTION_NAME: "nextstop-tech-testing:europe-west1:nextstop-staging",
  BACKUP_DATABASE_URL: "postgresql://nextstop_backup:synthetic-backup-password@localhost/nextstop",
  BACKUP_BUCKET: "nextstop-tech-testing-database-backups" };

void test("backup verification rejects a truncated, oversized or substituted generation", async () => {
  const hash = createHash("sha256").update("archive").digest("hex");
  await verifyBackupBytes(Readable.from([Buffer.from("arc"), Buffer.from("hive")]), 7, hash);
  for (const content of ["archiv", "archive!", "archivX"]) {
    await assert.rejects(verifyBackupBytes(Readable.from([Buffer.from(content)]), 7, hash));
  }
});

void test("backup uses the restricted socket identity and excludes the complete report table", () => {
  const config = backupConfiguration(environment);
  assert.equal(config.pg.PGUSER,"nextstop_backup"); assert.equal(config.pg.PGDATABASE,"nextstop");
  assert.equal(config.pg.PGHOST,"/cloudsql/nextstop-tech-testing:europe-west1:nextstop-staging");
  assert.match(config.pg.PGOPTIONS ?? "",/default_transaction_read_only=on/u);
  assert.ok(backupArguments.includes("--exclude-table=nextstop.user_error_reports"));
  assert.ok(backupArguments.includes("--exclude-table-data=nextstop.site_status_receipts"));
  assert.doesNotMatch(backupArguments.join(" "),/synthetic-backup-password|postgresql:\/\//u);
  assert.equal(config.pg.SEARCH_ACCESS_TOKEN_SIGNING_KEY,undefined);
});

void test("production backups require the dedicated production database and private backup bucket", () => {
  const production = { ...environment, NEXTSTOP_ENVIRONMENT: "production",
    CLOUD_SQL_CONNECTION_NAME: "nextstop-tech-staging:europe-west1:nextstop-production",
    BACKUP_BUCKET: "nextstop-tech-staging-database-backups" };
  assert.equal(backupConfiguration(production).pg.PGHOST, `/cloudsql/${production.CLOUD_SQL_CONNECTION_NAME}`);
  assert.throws(() => backupConfiguration({ ...production, BACKUP_BUCKET: environment.BACKUP_BUCKET }));
  assert.throws(() => backupConfiguration({ ...production, CLOUD_SQL_CONNECTION_NAME: environment.CLOUD_SQL_CONNECTION_NAME }));
  assert.throws(() => backupConfiguration({ ...environment, CLOUD_SQL_CONNECTION_NAME: production.CLOUD_SQL_CONNECTION_NAME }));
});

void test("staging backups reject an owner credential or an archive outside staging", () => {
  for (const changed of [{NEXTSTOP_ENVIRONMENT:"production"},{NEXTSTOP_RUNTIME:"vm"},
    {BACKUP_BUCKET:"nextstop-production-backups"},{BACKUP_DATABASE_URL:environment.BACKUP_DATABASE_URL.replace("nextstop_backup","nextstop_app")},
    {BACKUP_DATABASE_URL:environment.BACKUP_DATABASE_URL.replace("localhost","remote.example")}]) {
    assert.throws(()=>backupConfiguration({...environment,...changed}));
  }
});
