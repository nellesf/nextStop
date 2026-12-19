"""Real PG17 proof in a private temporary cluster; never connects to an existing DB.

Set NEXTSTOP_TEST_PG_BIN to an existing PostgreSQL 17 bin directory with PostGIS.
Cloud SQL's extension-install permission remains a separate managed-service gate.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


@unittest.skipUnless(os.environ.get("NEXTSTOP_TEST_PG_BIN"), "Set NEXTSTOP_TEST_PG_BIN for isolated PG17 role proof")
class RestrictedBootstrapTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.binary = Path(os.environ["NEXTSTOP_TEST_PG_BIN"])
        cls.directory = tempfile.TemporaryDirectory(prefix="nextstop-cloudsql-roles-")
        cls.addClassCleanup(cls.directory.cleanup)
        cls.base = Path(cls.directory.name)
        os.chmod(cls.base, 0o700)
        cls.environment = os.environ.copy()
        for key in ("OWNER", "API", "AUTH", "SUPPORT", "WORKER", "BACKUP"):
            cls.environment[key + "_DATABASE_PASSWORD"] = "synthetic-test-only-" + key.lower() + "-password-at-least-32"
        cls.environment.update({"PGHOST": str(cls.base), "PGPORT": "55439", "PGDATABASE": "nextstop"})
        version = cls.command("postgres", "--version").stdout
        if " 17." not in version:
            raise RuntimeError("Role proof requires PostgreSQL 17")
        cls.command("initdb", "-D", str(cls.base / "data"), "-U", "test_super", "--auth-local=trust", "--auth-host=reject", "--no-sync", "--encoding=UTF8", "--locale=C")
        cls.command("pg_ctl", "-D", str(cls.base / "data"), "-l", str(cls.base / "server.log"),
                    "-o", "-k " + str(cls.base) + " -p 55439 -c listen_addresses=''", "-w", "start")
        cls.addClassCleanup(lambda: cls.command("pg_ctl", "-D", str(cls.base / "data"), "-m", "fast", "-w", "stop", check=False))
        cls.sql("test_super", "CREATE ROLE cloudsqlsuperuser NOLOGIN; CREATE ROLE stage_bootstrap LOGIN NOINHERIT CREATEROLE CREATEDB; GRANT cloudsqlsuperuser TO stage_bootstrap", database="postgres")
        cls.sql("test_super", "CREATE DATABASE nextstop OWNER stage_bootstrap", database="postgres")
        # Managed Cloud SQL permits cloudsqlsuperuser extension creation; vanilla
        # PG does not. Install supported extensions before the non-superuser proof.
        cls.sql("test_super", "CREATE EXTENSION postgis; CREATE EXTENSION btree_gist")
        cls.script("stage_bootstrap", "database-bootstrap.sql")
        for migration in sorted((ROOT / "backend/migrations").glob("*.sql")):
            cls.command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "nextstop_app", "-f", str(migration))
        cls.script("nextstop_app", "database-roles.sql")

    @classmethod
    def command(cls, binary, *args, check=True):
        result = subprocess.run([str(cls.binary / binary), *args], env=cls.environment,
                                capture_output=True, text=True, timeout=90)
        if check and result.returncode:
            # Test data only; redact even the synthetic passwords to preserve the
            # same operator convention as the actual bootstrap.
            error = result.stderr
            for key, value in cls.environment.items():
                if key.endswith("_DATABASE_PASSWORD"):
                    error = error.replace(value, "[redacted]")
            raise AssertionError(binary + " failed: " + error)
        return result

    @classmethod
    def sql(cls, role, sql, check=True, database="nextstop"):
        return cls.command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", role, "-d", database, "-c", sql, check=check)

    @classmethod
    def script(cls, role, filename, check=True):
        return cls.command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", role, "-f", str(HERE / filename), check=check)

    def test_owner_and_bootstrap_are_not_superusers_and_bootstrap_is_repeatable(self):
        self.assertEqual(self.sql("stage_bootstrap", "SELECT rolsuper FROM pg_roles WHERE rolname=current_user").stdout.strip(), "f")
        self.script("stage_bootstrap", "database-bootstrap.sql")
        self.script("nextstop_app", "database-roles.sql")
        self.assertEqual(self.sql("nextstop_app", "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname=current_user").stdout.strip(), "f")

    def test_filled_private_handoff_and_rollback(self):
        from private_handoff_rehearsal import rehearse
        rehearse(self, ROOT / "backend/migrations")

    def test_production_baseline_selects_only_application_schema(self):
        # The old VM dumps every schema, including extension-owned TIGER data.
        source, target = "legacy_source", "managed_target"
        migrations = sorted((ROOT / "backend/migrations").glob("*.sql"))
        for database in (source, target):
            self.sql("test_super", f"CREATE DATABASE {database} OWNER nextstop_app TEMPLATE template0", database="postgres")
            self.addCleanup(self.sql, "test_super", f"DROP DATABASE {database}", database="postgres")
            self.sql("test_super", "CREATE EXTENSION postgis; CREATE EXTENSION btree_gist", database=database)
        for migration in migrations[:15]:
            self.command("psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "nextstop_app", "-d", source, "-f", str(migration))
        self.sql("test_super", "CREATE SCHEMA tiger; CREATE TABLE tiger.lookup(id int); INSERT INTO tiger.lookup VALUES (42)", database=source)
        self.sql("nextstop_app", """INSERT INTO nextstop.app_attest_challenges VALUES
          ('11111111-1111-1111-1111-111111111111',decode(repeat('11',32),'hex'),'attestation',
           decode(repeat('22',32),'hex'),now(),now()+interval '1 minute')""", database=source)
        self.sql("nextstop_app", """WITH version AS (
          INSERT INTO nextstop.projection_versions
            (id,source_dataset_hash,source_observed_at,built_at,published_at,status,coverage_status,active_sources,unavailable_sources)
          VALUES (gen_random_uuid(),repeat('a',64),now(),now(),now(),'active','complete',ARRAY['fixture'],'{}') RETURNING id)
          INSERT INTO nextstop.charging_park_projection
            (projection_id,park_id,name,centroid,navigation_coordinate,member_location_ids,operators,operator_charging_point_counts,
             charging_point_count,known_available_count,known_unavailable_count,unknown_count,availability_complete,
             maximum_power_kw,source_summaries,data_updated_at)
          SELECT id,gen_random_uuid(),'Synthetic charging park','POINT(10 52)'::geography,'POINT(10 52)'::geography,
            ARRAY[gen_random_uuid()],ARRAY['Fixture'],'[{"name":"Fixture","chargingPoints":2}]',2,0,0,2,false,150,'[]',now()
          FROM version""", database=source)
        spatial_read = """SELECT to_jsonb(p)::text FROM nextstop.charging_park_projection p
          JOIN nextstop.projection_versions v ON p.projection_id=v.id
          WHERE v.status='active' AND ST_DWithin(p.centroid,'POINT(10.001 52)'::geography,5000)"""
        expected_park = self.sql("nextstop_app", spatial_read, database=source).stdout
        self.assertEqual(json.loads(expected_park)["charging_point_count"], 2)
        self.sql("nextstop_app", "CREATE SCHEMA nextstop", database=target)
        with tempfile.TemporaryDirectory(dir=self.base) as temporary:
            directory = Path(temporary)
            archive = directory / "backup.dump"
            archive.touch(mode=0o600)
            self.command("pg_dump", "-Fc", "--no-owner", "--no-privileges", "--exclude-table-data=nextstop.user_error_reports",
                         "-U", "test_super", "-d", source, "--file=" + str(archive))
            self.assertIn("TABLE DATA tiger lookup", self.command("pg_restore", "--list", str(archive)).stdout)
            name = "production/nextstop-backend/1793486150-" + "0" * 32 + ".dump"
            bucket = "nextstop-tech-staging-release-backups"
            reference = f"gs://{bucket}/{name}#12345"
            metadata = {"name": name, "bucket": bucket, "generation": "12345", "size": str(archive.stat().st_size),
                        "md5Hash": base64.b64encode(hashlib.md5(archive.read_bytes(), usedforsecurity=False).digest()).decode("ascii")}
            def prepare(object_metadata):
                metadata_path = directory / "object.json"
                metadata_path.write_text(json.dumps(object_metadata))
                return subprocess.run([sys.executable, str(HERE / "database-transfer.py"), "prepare-production",
                                       "--purpose", "backup", "--source-migrations", "15", "--directory", str(directory),
                                       "--connection-name", "nextstop-tech-staging:europe-west1:nextstop-production",
                                       "--backup-id", reference, "--object-metadata", str(metadata_path),
                                       "--pg-restore", str(self.binary / "pg_restore")], capture_output=True, timeout=30)

            self.assertNotEqual(prepare({**metadata, "generation": "2"}).returncode, 0)
            self.assertNotEqual(prepare({**metadata, "md5Hash": ""}).returncode, 0)
            self.assertEqual(prepare(metadata).returncode, 0)
            self.assertNotIn("tiger lookup", (directory / "restore.list").read_text())
            self.command("pg_restore", "--schema=nextstop", "--no-owner", "--no-privileges", "--single-transaction",
                         "--exit-on-error", "--use-list=" + str(directory / "restore.list"), "-U", "nextstop_app", "-d", target, str(archive))
            receipt = json.loads((directory / "archive-receipt.json").read_text())
            self.assertEqual(receipt["sha256"], hashlib.sha256(archive.read_bytes()).hexdigest())
        for migration in migrations[15:]:
            self.command("psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "nextstop_app", "-d", target, "-f", str(migration))
        result = self.sql("nextstop_app", """SELECT (SELECT count(*) FROM nextstop.schema_migrations),
          (SELECT count(*) FROM nextstop.app_attest_challenges), (SELECT count(*) FROM nextstop.user_error_reports),
          to_regnamespace('tiger') IS NULL,
          (SELECT indisvalid AND indisready FROM pg_index
           WHERE indexrelid = 'nextstop.charging_park_food_matches_park_lookup'::regclass)""", database=target)
        self.assertEqual(result.stdout.strip(), f"{len(migrations)}|1|0|t|t")
        restored_park = json.loads(self.sql("nextstop_app", spatial_read, database=target).stdout)
        self.assertIsNone(restored_park.pop("motorway_side"))
        self.assertEqual(restored_park, json.loads(expected_park))
        self.assertEqual(self.sql("nextstop_app", spatial_read, database=source).stdout, expected_park)

    def test_all_runtime_isolation_and_worker_session_features(self):
        self.script("nextstop_app", "database-verify.sql")
        # 0023 extends an existing, role-protected table. Only the worker advances its cursors.
        cursor_update = "UPDATE nextstop.availability_snapshots SET german_relay_cursor_at=now() WHERE false"
        self.sql("nextstop_worker", cursor_update)
        for reader in ("nextstop_api", "nextstop_backup"):
            self.sql(reader, "SELECT german_projection_id, german_relay_full_at, german_relay_cursor_at FROM nextstop.availability_snapshots LIMIT 0")
            self.assertNotEqual(self.sql(reader, cursor_update, check=False).returncode, 0)
        for role, expected in (("nextstop_worker", "t|t|t|t"), ("nextstop_api", "t|f|f|f"),
                               ("nextstop_backup", "t|f|f|f"), ("nextstop_support", "f|f|f|f"),
                               ("nextstop_auth", "f|f|f|f")):
            for table in ("german_site_inventories", "viafrei_site_cache", "eround_catalogue", "german_geographic_catalogues", "german_site_claims", "site_status_receipts"):
                grants = ", ".join(f"has_table_privilege(current_user,'nextstop.{table}','{privilege}')"
                                   for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE"))
                self.assertEqual(self.sql(role, "SELECT " + grants).stdout.strip(), expected, (role, table))
        for role, allowed, denied in [
            ("nextstop_api", "projection_versions", "provider_records"),
            ("nextstop_auth", "app_attest_keys", "user_error_reports"),
            ("nextstop_support", "user_error_reports", "app_attest_keys"),
            ("nextstop_worker", "provider_records", "user_error_reports"),
            ("nextstop_backup", "app_attest_keys", "user_error_reports"),
        ]:
            self.sql(role, "SELECT count(*) FROM nextstop." + allowed)
            self.assertNotEqual(self.sql(role, "SELECT count(*) FROM nextstop." + denied, check=False).returncode, 0)
            self.assertNotEqual(self.sql(role, "CREATE TABLE nextstop.denied(id int)", check=False).returncode, 0)
        self.sql("nextstop_worker", "BEGIN; CREATE TEMP TABLE proof(id int) ON COMMIT DROP; SELECT pg_try_advisory_lock(991337); SELECT pg_advisory_unlock(991337); SELECT nextstop.rebuild_charging_park_power_projection('00000000-0000-0000-0000-000000000001'); SELECT nextstop.rebuild_charging_campus_power_projection('00000000-0000-0000-0000-000000000001'); SELECT nextstop.refresh_charging_projection_statistics(); ROLLBACK")
        self.assertNotEqual(self.sql("nextstop_api", "SELECT nextstop.refresh_charging_projection_statistics()", check=False).returncode, 0)
        self.sql("nextstop_worker", "SELECT nextstop.refresh_food_projection_statistics()")
        self.assertEqual(self.sql("nextstop_worker", "SELECT has_table_privilege(current_user,'nextstop.food_poi_projection','MAINTAIN') OR has_table_privilege(current_user,'nextstop.charging_park_food_poi_matches','MAINTAIN')").stdout.strip(), "f")
        for role in ("nextstop_api", "nextstop_auth", "nextstop_support", "nextstop_backup"):
            self.assertNotEqual(self.sql(role, "SELECT nextstop.refresh_food_projection_statistics()", check=False).returncode, 0)
        self.assertNotEqual(self.sql("nextstop_worker", "SELECT * FROM nextstop.schema_migrations", check=False).returncode, 0)
        self.assertEqual(self.sql("nextstop_api", "SELECT nextstop.required_migrations_applied(ARRAY['0017_monthly_ingestion_schedule.sql'])").stdout.strip(), "t")

    def test_register_quarantine_exposes_only_fixed_evidence_to_the_api(self):
        names = ("nextstop.register_quarantine_locations(uuid)", "nextstop.register_quarantine_key_conflict(uuid,text[])",
                 "nextstop.register_shell_cabinet_conflict(uuid,text[])",
                 "nextstop.register_site_name_matches(uuid,uuid,uuid)")
        for signature in names:
            attributes = self.sql("nextstop_app", f"""SELECT prosecdef, provolatile, proconfig,
              EXISTS (SELECT FROM aclexplode(proacl) WHERE grantee=0 AND privilege_type='EXECUTE')
              FROM pg_proc WHERE oid='{signature}'::regprocedure""").stdout.strip()
            self.assertEqual(attributes, 't|s|{"search_path=pg_catalog, pg_temp"}|f')
            for role in ("nextstop_api", "nextstop_worker", "nextstop_support", "nextstop_auth", "nextstop_backup"):
                allowed = self.sql(role, f"SELECT has_function_privilege(current_user,'{signature}','EXECUTE')").stdout.strip()
                self.assertEqual(allowed, "t" if role in ("nextstop_api", "nextstop_worker") else "f")
        for table in ("provider_records", "provider_quarantine"):
            result = self.sql("nextstop_api", "SELECT raw_payload FROM nextstop." + table + " LIMIT 0", check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("permission denied", result.stderr)
        projection = "'8390927f-ef11-416d-97b8-30ea5203f829'::uuid"
        def shell_conflict(keys):
            return self.sql("nextstop_api", f"SELECT nextstop.register_shell_cabinet_conflict({projection},{keys})").stdout.strip()
        self.assertEqual(shell_conflict("ARRAY['49-02-3140-01']"), "f")
        for invalid in ("NULL::text[]", "'{}'::text[]", "ARRAY[NULL::text]", "ARRAY['DETNMEGL49023140011']",
                        "ARRAY['49-02-3140-01','unexpected']", "array_fill('49-02-3140-01'::text,ARRAY[129])"):
            self.assertEqual(shell_conflict(invalid), "t")
        def conflict(keys):
            return self.sql("nextstop_api", f"SELECT nextstop.register_quarantine_key_conflict({projection},{keys})").stdout.strip()
        self.assertEqual(conflict("ARRAY['DECPIE12345671','DECPI12345671']"), "f")
        for invalid in ("NULL", "'{}'::text[]", "ARRAY[NULL::text]", "ARRAY['other field']",
                        "array_fill('DECPI12345671'::text,ARRAY[513])"):
            self.assertEqual(conflict(invalid), "t")
        self.sql("nextstop_app", f"""INSERT INTO nextstop.projection_versions
          (id,source_dataset_hash,source_observed_at,built_at,status,coverage_status,active_sources,unavailable_sources)
          VALUES ({projection},repeat('a',64),now(),now(),'building','degraded','{{}}','{{}}')""")
        self.addCleanup(self.sql, "nextstop_app", f"DELETE FROM nextstop.projection_versions WHERE id={projection}")
        self.sql("nextstop_app", f"""INSERT INTO nextstop.provider_quarantine
          (projection_id,provider_id,row_number,issue_codes,raw_payload) VALUES
          ({projection},'bundesnetzagentur_ladesaeulenregister',1,ARRAY['fixture'],
           jsonb_build_object('Betreiber','Public operator','Breitengrad','48,1','Längengrad','11,2',
             'EVSE-ID6','DE*CPI*1234567*1; DE*ABC*E223','other_field','synthetic internal marker')),
          ({projection},'other_provider',2,ARRAY['fixture'],
           jsonb_build_object('Betreiber','Other provider','EVSE-ID1','DE*ABC*E333'))""")
        rows = self.sql("nextstop_api", f"SELECT to_json(q) FROM nextstop.register_quarantine_locations({projection}) q").stdout
        self.assertEqual(json.loads(rows), {"operator_name": "Public operator", "latitude": 48.1, "longitude": 11.2})
        self.assertEqual(conflict("ARRAY['DECPI12345671']"), "t")
        self.assertEqual(conflict("ARRAY['DEABCE223']"), "t")
        self.assertEqual(conflict("ARRAY['DEABCE333']"), "f")
        other = "'00000000-0000-0000-0000-000000000001'::uuid"
        self.assertEqual(self.sql("nextstop_api", f"SELECT count(*) FROM nextstop.register_quarantine_locations({other})").stdout.strip(), "0")
        self.assertEqual(self.sql("nextstop_api", f"SELECT nextstop.register_quarantine_key_conflict({other},ARRAY['DECPI12345671'])").stdout.strip(), "f")

    @unittest.skipUnless(os.environ.get("NEXTSTOP_TEST_NODE"), "Set NEXTSTOP_TEST_NODE for the backend runtime-role proof")
    def test_availability_repository_uses_the_deployed_api_login(self):
        # Production grants, separate connections: the fixture writer owns its
        # synthetic rows, while every availability read authenticates as the API.
        program = """
          import assert from 'node:assert/strict';
          import {Pool} from 'pg';
          import {verifyChargePointOutletIdentity} from './tests/integration/chargepoint-identity.ts';
          import {verifyGeographicSiteAvailability} from './tests/integration/geographic-site-availability.ts';
          import {verifyRegisterSiteNames} from './tests/integration/register-site-names.ts';
          import {verifyShellCabinets} from './tests/integration/shell-cabinet-availability.ts';
          import {verifyPlenitudeCables} from './tests/integration/plenitude-cable-availability.ts';
          const owner=new Pool({user:'nextstop_app'}),api=new Pool({user:'nextstop_api'});
          try {
            const login=await api.query("SELECT session_user, current_user, current_setting('transaction_read_only') AS readonly");
            assert.deepEqual(login.rows,[{session_user:'nextstop_api',current_user:'nextstop_api',readonly:'on'}]);
            await verifyChargePointOutletIdentity(owner,api);
            await verifyGeographicSiteAvailability(owner,api);
            await verifyPlenitudeCables(owner,api);
            await verifyShellCabinets(owner,api);
            await verifyRegisterSiteNames(owner,api);
          } finally { await Promise.all([owner.end(),api.end()]); }
        """
        result = subprocess.run([os.environ["NEXTSTOP_TEST_NODE"], "--import", "tsx", "--input-type=module", "-e", program],
                                cwd=ROOT / "backend", env=self.environment, capture_output=True, text=True, timeout=90)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_verified_site_bindings_are_worker_only_and_require_inventory(self):
        insert = """INSERT INTO nextstop.verified_site_bindings (anchor_id,register_hash,inventory,verified_at)
                    VALUES ('33333333-3333-3333-3333-333333333333',%s,'%s',now())"""
        inventory = '{"points":[{"id":"evse"}]}'
        digest = "repeat('a',64)"
        for fingerprint, payload in [(digest, '{}'), (digest, '{"points":[]}'), (digest, '{"points":null}'),
                                     (digest, '{"points":"id"}'), ("repeat('g',64)", inventory)]:
            result = self.sql("nextstop_worker", insert % (fingerprint, payload), check=False)
            self.assertIn("violates check constraint", result.stderr)
        statement = insert % (digest, inventory)
        self.sql("nextstop_worker", "BEGIN; " + statement + "; " + statement +
                 " ON CONFLICT (anchor_id) DO UPDATE SET verified_at=now(); DELETE FROM nextstop.verified_site_bindings; ROLLBACK")
        for role in ("nextstop_api", "nextstop_auth", "nextstop_support", "nextstop_backup", "nextstop_worker"):
            grants = ", ".join(f"has_table_privilege(current_user,'nextstop.verified_site_bindings','{privilege}')"
                               for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"))
            expected = {"nextstop_worker": "t|t|t|t|f", "nextstop_backup": "t|f|f|f|f"}.get(role, "f|f|f|f|f")
            self.assertEqual(self.sql(role, "SELECT " + grants).stdout.strip(), expected, role)

    def test_backup_dump_excludes_report_object_and_site_status_data(self):
        self.sql("nextstop_worker", "INSERT INTO nextstop.site_status_receipts VALUES (repeat('f',64), now(), '{}'::jsonb)")
        self.sql("nextstop_worker", """INSERT INTO nextstop.verified_site_bindings VALUES
                 ('33333333-3333-3333-3333-333333333333',repeat('a',64),'{"points":[{"id":"evse"}]}',now())""")
        self.sql("nextstop_app", "INSERT INTO nextstop.app_attest_challenges VALUES ('11111111-1111-1111-1111-111111111111', decode(repeat('11',32),'hex'),'attestation',decode(repeat('22',32),'hex'),now(),now()+interval '1 minute'); INSERT INTO nextstop.user_error_reports VALUES ('22222222-2222-2222-2222-222222222222',decode(repeat('33',32),'hex'),decode(repeat('44',32),'hex'),'{\"synthetic\":true}',1,now(),now()+interval '1 day')")
        archive = self.base / "backup.dump"
        archive.touch(mode=0o600)
        result = self.command("pg_dump", "-U", "nextstop_backup", "--dbname=nextstop", "--format=custom",
                             "--schema=nextstop", "--no-owner", "--no-privileges",
                             "--exclude-table-data=nextstop.user_error_reports", "--file=" + str(archive), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("permission denied for table user_error_reports", result.stderr)
        # A data-less table still requires a dump lock. Omitting its object avoids
        # any report access; its schema must be supplied from reviewed metadata.
        self.command("pg_dump", "-U", "nextstop_backup", "--dbname=nextstop", "--format=custom",
                     "--schema=nextstop", "--no-owner", "--no-privileges",
                     "--exclude-table-data=nextstop.site_status_receipts",
                     "--exclude-table=nextstop.user_error_reports", "--file=" + str(archive))
        listing = self.command("pg_restore", "--list", str(archive)).stdout
        self.assertNotIn("user_error_reports", listing)
        self.assertIn("TABLE nextstop site_status_receipts", listing)
        self.assertNotIn("TABLE DATA nextstop site_status_receipts", listing)
        self.assertIn("TABLE DATA nextstop verified_site_bindings", listing)
        self.assertIn("TABLE DATA nextstop app_attest_keys", listing)
        supplement = self.command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "nextstop_backup",
                                  "-f", str(ROOT / "backend/operations/export-report-schema.sql")).stdout
        self.assertNotIn("synthetic", supplement)
        self.assertIn("CREATE TABLE nextstop.user_error_reports", supplement)
        self.sql("test_super", "CREATE DATABASE restored OWNER nextstop_app", database="postgres")
        try:
            self.sql("test_super", "CREATE EXTENSION postgis; CREATE EXTENSION btree_gist", database="restored")
            self.sql("nextstop_app", "CREATE SCHEMA nextstop AUTHORIZATION nextstop_app", database="restored")
            self.command("pg_restore", "-U", "nextstop_app", "--dbname=restored", "--schema=nextstop", "--no-owner",
                         "--no-privileges", "--single-transaction", "--exit-on-error", str(archive))
            self.sql("nextstop_app", supplement, database="restored")
            self.assertEqual(self.sql("nextstop_app", "SELECT count(*) FROM nextstop.user_error_reports", database="restored").stdout.strip(), "0")
            self.assertEqual(self.sql("nextstop_app", "SELECT count(*) FROM nextstop.site_status_receipts", database="restored").stdout.strip(), "0")
            self.assertEqual(self.sql("nextstop_app", "SELECT inventory #>> '{points,0,id}' FROM nextstop.verified_site_bindings", database="restored").stdout.strip(), "evse")
            self.assertEqual(self.sql("nextstop_app", "SELECT relpersistence FROM pg_class WHERE oid='nextstop.site_status_receipts'::regclass", database="restored").stdout.strip(), "u")
            self.assertEqual(self.sql("nextstop_app", "SELECT count(*) FROM nextstop.app_attest_challenges", database="restored").stdout.strip(), "1")
            for query in [
                "SELECT attname,format_type(atttypid,atttypmod),attnotnull FROM pg_attribute WHERE attrelid='nextstop.user_error_reports'::regclass AND attnum>0 ORDER BY attnum",
                "SELECT conname,pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='nextstop.user_error_reports'::regclass ORDER BY conname",
                "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='nextstop' AND tablename='user_error_reports' ORDER BY indexname",
            ]:
                self.assertEqual(self.sql("nextstop_app", query).stdout, self.sql("nextstop_app", query, database="restored").stdout)
        finally:
            self.sql("test_super", "DROP DATABASE restored", database="postgres")
            self.sql("nextstop_worker", "DELETE FROM nextstop.site_status_receipts")
            self.sql("nextstop_worker", "DELETE FROM nextstop.verified_site_bindings")
            self.sql("nextstop_app", "DELETE FROM nextstop.app_attest_challenges; DELETE FROM nextstop.user_error_reports")

    def test_report_schema_export_rejects_unreviewed_features(self):
        self.sql("nextstop_app", "ALTER TABLE nextstop.user_error_reports ADD COLUMN future_unreviewed text DEFAULT 'synthetic'")
        try:
            result = self.command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "nextstop_backup",
                                  "-f", str(ROOT / "backend/operations/export-report-schema.sql"), check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("CREATE TABLE", result.stdout)
        finally:
            self.sql("nextstop_app", "ALTER TABLE nextstop.user_error_reports DROP COLUMN future_unreviewed")

    def test_unsafe_existing_membership_fails_closed(self):
        self.sql("test_super", "GRANT pg_read_all_data TO nextstop_api")
        try:
            self.assertNotEqual(self.script("stage_bootstrap", "database-bootstrap.sql", check=False).returncode, 0)
            self.assertNotEqual(self.script("nextstop_app", "database-verify.sql", check=False).returncode, 0)
        finally:
            self.sql("test_super", "REVOKE pg_read_all_data FROM nextstop_api")

    @unittest.skipUnless(os.environ.get("NEXTSTOP_TEST_NODE"), "Set NEXTSTOP_TEST_NODE for the actual TypeScript concurrency proof")
    def test_monthly_budget_is_atomic_across_concurrent_worker_sessions(self):
        environment = {**self.environment, "PGUSER": "nextstop_worker"}
        script = """
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PostgresMonthlyImportBudget } from './src/jobs/cloud-monthly-ingestion.ts';
const pool = new Pool({max: 20});
try {
  const budget = new PostgresMonthlyImportBudget(pool);
  const october = new Date('2026-10-31T23:59:59Z');
  assert.equal((await Promise.all(Array.from({length: 20}, () => budget.reserve(october)))).filter(Boolean).length, 3);
  assert.equal(await budget.reserve(new Date('2026-09-01T00:00:00Z')), false);
  assert.equal((await Promise.all(Array.from({length: 20}, () => budget.reserve(new Date('2026-11-01T00:00:00Z'))))).filter(Boolean).length, 3);
  assert.equal(await budget.reserve(october), false);
  assert.deepEqual((await pool.query('SELECT month_start::text,attempts FROM nextstop.monthly_import_budget')).rows, [{month_start:'2026-11-01',attempts:3}]);
  await budget.deferDueUntilNextMonth(new Date('2026-10-04T12:00:00Z'));
  assert.deepEqual((await pool.query('SELECT job,next_due_at FROM nextstop.monthly_ingestion_schedule ORDER BY job')).rows.map(row => [row.job,row.next_due_at.toISOString()]),
    [['charging-static','2026-11-01T02:00:00.000Z'],['food-pois','2026-12-01T02:00:00.000Z']]);
} finally { await pool.end(); }
"""
        self.sql("nextstop_app", "TRUNCATE nextstop.monthly_import_budget,nextstop.monthly_ingestion_schedule; INSERT INTO nextstop.monthly_ingestion_schedule(job,next_due_at) VALUES ('charging-static','2026-10-01T02:00:00Z'),('food-pois','2026-12-01T02:00:00Z')")
        try:
            result = subprocess.run([os.environ["NEXTSTOP_TEST_NODE"], "--import", "tsx", "--input-type=module", "-e", script],
                                    cwd=ROOT / "backend", env=environment, capture_output=True, text=True, timeout=45)
            self.assertEqual(result.returncode, 0, "Synthetic local budget concurrency proof failed: " + result.stderr)
        finally:
            self.sql("nextstop_app", "TRUNCATE nextstop.monthly_import_budget,nextstop.monthly_ingestion_schedule")

    def test_empty_password_rejected_without_mutation(self):
        previous = self.environment["API_DATABASE_PASSWORD"]
        self.environment["API_DATABASE_PASSWORD"] = ""
        try:
            self.assertNotEqual(self.script("stage_bootstrap", "database-bootstrap.sql", check=False).returncode, 0)
        finally:
            self.environment["API_DATABASE_PASSWORD"] = previous


if __name__ == "__main__":
    unittest.main()
