import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("database_transfer", HERE / "database-transfer.py")
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)


def listing(purpose="handoff", migrations=17):
    ddl = "90; 1259 90 TABLE nextstop site_status_receipts nextstop_app\n" if migrations >= 32 else ""
    if migrations >= 33:
        ddl += "92; 1259 92 TABLE nextstop verified_site_bindings nextstop_app\n"
    return ddl + "\n".join(f"{index}; 0 {index} TABLE DATA nextstop {name} nextstop_app"
                     for index, name in enumerate(sorted(transfer.expected_tables(purpose, migrations)), 1))


class TransferTests(unittest.TestCase):
    def test_only_authorized_staging_target_and_no_secret_in_commands(self):
        for target in ["nextstop-tech-staging:europe-west1:db", "nextstop-tech-testing:europe-west3:db", "https://private-password.example", "nextstop-tech-testing:europe-west1:../db"]:
            with self.assertRaises(ValueError):
                transfer.plan(target, Path("/private/tmp/proof"), "handoff", 17)
        value = transfer.plan("nextstop-tech-testing:europe-west1:stage-db", Path("/private/tmp/proof"), "handoff", 17)
        self.assertFalse(value["durableStorageAllowed"])
        self.assertIn("--single-transaction", value["restoreArgv"])
        self.assertIn("--no-owner", value["restoreArgv"])
        self.assertNotIn("--exclude-table=nextstop.user_error_reports", value["dumpArgv"])
        backup = transfer.plan("nextstop-tech-testing:europe-west1:stage-db", Path("/private/tmp/proof"), "backup", 17)
        self.assertIn("--exclude-table=nextstop.user_error_reports", backup["dumpArgv"])

    def test_inventory_is_exact_and_durable_backup_rejects_reports(self):
        for migrations in transfer.SUPPORTED_MIGRATIONS:
            transfer.validate_listing(listing(migrations=migrations), "handoff", migrations)
            transfer.validate_listing(listing("backup", migrations), "backup", migrations)
        for text, purpose in [(listing(), "backup"), (listing()+"\n99; 0 99 TABLE DATA nextstop future_private_table nextstop_app", "handoff"),
                              (listing()+"\n99; 0 99 TABLE DATA public.private_data postgres", "handoff"),
                              (listing()+"\n99; 0 99 TABLE DATA nextstop app_attest_keys nextstop_app", "handoff"),
                              (listing("backup"), "handoff")]:
            with self.assertRaises(ValueError):
                transfer.validate_listing(text, purpose, 17)
        filtered = transfer.validate_listing("1; 0 0 EXTENSION - postgis postgres\n2; 0 0 SCHEMA - nextstop nextstop_app\n" + listing(), "handoff", 17)
        self.assertIn("; 1; 0 0 EXTENSION", filtered)
        self.assertIn("; 2; 0 0 SCHEMA", filtered)

    def test_schema_versions_preserve_the_exact_data_inventory(self):
        for purpose, counts in (("handoff", (25, 26, 26, 26, 27, 28, 28, 29, 30, 32, 32, 32, 33, 33, 33, 33, 34)),
                                ("backup", (24, 25, 25, 25, 26, 27, 27, 28, 29, 31, 31, 31, 32, 32, 32, 32, 33))):
            self.assertEqual(len(counts), len(transfer.SUPPORTED_MIGRATIONS))
            for migrations, count in zip(transfer.SUPPORTED_MIGRATIONS, counts):
                with self.subTest(purpose=purpose, migrations=migrations):
                    self.assertEqual(len(transfer.expected_tables(purpose, migrations)), count)
            self.assertEqual(transfer.expected_tables(purpose, 31), transfer.expected_tables(purpose, 30))
            self.assertEqual(transfer.expected_tables(purpose, 30), transfer.expected_tables(purpose, 29))
            self.assertEqual(transfer.expected_tables(purpose, 29) - transfer.expected_tables(purpose, 28), {"eround_catalogue"})
            self.assertEqual(transfer.expected_tables(purpose, 28), transfer.expected_tables(purpose, 27))
            self.assertEqual(transfer.expected_tables(purpose, 27), transfer.expected_tables(purpose, 26))
            self.assertEqual(transfer.expected_tables(purpose, 26) - transfer.expected_tables(purpose, 25),
                             {"german_geographic_catalogues", "german_site_claims"})
            self.assertEqual(transfer.expected_tables(purpose, 25) - transfer.expected_tables(purpose, 24),
                             {"viafrei_site_cache"})
            self.assertEqual(transfer.expected_tables(purpose, 24) - transfer.expected_tables(purpose, 23),
                             {"german_site_inventories"})
            with self.assertRaises(ValueError):
                transfer.validate_listing(listing(purpose, 23), purpose, 24)
            self.assertEqual(transfer.expected_tables(purpose, 22) - transfer.expected_tables(purpose, 21),
                             {"additional_live_refresh_control"})
            self.assertEqual(transfer.expected_tables(purpose, 21) - transfer.expected_tables(purpose, 20),
                             {"german_live_refresh_control"})
            self.assertEqual(transfer.expected_tables(purpose, 19), transfer.expected_tables(purpose, 18))
            self.assertEqual(transfer.expected_tables(purpose, 19) - transfer.expected_tables(purpose, 17),
                             {"monthly_import_budget"})
        for text, purpose in ((listing("handoff", 19), "backup"), (listing("backup", 19), "handoff"),
                              (listing("handoff", 17), "handoff")):
            with self.assertRaises(ValueError):
                transfer.validate_listing(text, purpose, 19)
        for migrations in (16, 34):
            with self.assertRaises(ValueError):
                transfer.expected_tables("handoff", migrations)

    def test_schema_32_retains_receipt_ddl_and_rejects_search_data(self):
        for purpose in ("handoff", "backup"):
            with self.subTest(purpose=purpose), tempfile.TemporaryDirectory() as value:
                directory = Path(value)
                plan = transfer.plan("nextstop-tech-testing:europe-west1:stage-db", directory, purpose, 32)
                self.assertIn("--exclude-table-data=nextstop.site_status_receipts", plan["dumpArgv"])
                self.assertEqual(transfer.expected_tables(purpose, 31), transfer.expected_tables(purpose, 32))
                toc = listing(purpose, 32)
                with self.assertRaises(ValueError):
                    transfer.validate_listing(listing(purpose, 31), purpose, 32)
                with self.assertRaises(ValueError):
                    transfer.validate_listing(toc + "\n99; 0 99 TABLE DATA nextstop site_status_receipts nextstop_app", purpose, 32)
                archive = directory / (purpose + ".dump")
                archive.write_bytes(b"synthetic archive")
                archive.chmod(0o600)
                if purpose == "backup":
                    toc += "\n91; 1259 91 TABLE nextstop user_error_reports nextstop_app"
                with patch.object(transfer.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, toc, "")):
                    receipt = transfer.prepare(archive, directory, purpose, 32)
                self.assertIn("nextstop.site_status_receipts", receipt["excludedTableData"])
                self.assertIn("TABLE nextstop site_status_receipts", (directory / "restore.list").read_text())

    def test_schema_33_keeps_site_bindings_but_excludes_live_readings(self):
        for purpose in ("handoff", "backup"):
            self.assertEqual(transfer.expected_tables(purpose, 33) - transfer.expected_tables(purpose, 32),
                             {"verified_site_bindings"})
            toc = listing(purpose, 33)
            for entry in ("TABLE nextstop verified_site_bindings", "TABLE DATA nextstop verified_site_bindings",
                          "TABLE nextstop site_status_receipts"):
                with self.subTest(purpose=purpose, entry=entry), self.assertRaises(ValueError):
                    transfer.validate_listing("\n".join(line for line in toc.splitlines() if entry not in line), purpose, 33)
            with self.assertRaises(ValueError):
                transfer.validate_listing(toc + "\n99; 0 99 TABLE DATA nextstop site_status_receipts nextstop_app", purpose, 33)

    def test_schema_33_cli_plan_is_local_and_rejects_unreviewed_schema(self):
        with tempfile.TemporaryDirectory() as value:
            directory = Path(value)
            args = [sys.executable, "-B", str(HERE / "database-transfer.py"), "plan", "--directory", str(directory),
                    "--purpose", "handoff", "--source-migrations", "33",
                    "--connection-name", "nextstop-tech-testing:europe-west1:stage-db"]
            result = subprocess.run(args, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {"prepared": "plan", "cloudOrDatabaseActions": 0})
            plan = json.loads((directory / "plan.json").read_text())
            self.assertEqual(plan["sourceMigrations"], 33)
            self.assertIn("--exclude-table-data=nextstop.site_status_receipts", plan["dumpArgv"])
            self.assertFalse(any("verified_site_bindings" in arg for arg in plan["dumpArgv"]))
            args[args.index("--source-migrations") + 1] = "34"
            rejected = subprocess.run(args, capture_output=True, text=True, timeout=10)
            self.assertEqual(rejected.returncode, 2)
            self.assertEqual(json.loads((directory / "plan.json").read_text()), plan)

    def test_schema_20_prepare_preserves_function_index_and_exact_data_receipt(self):
        for purpose, count in (("handoff", 26), ("backup", 25)):
            with self.subTest(purpose=purpose), tempfile.TemporaryDirectory() as value:
                directory = Path(value)
                archive = directory / (purpose + ".dump")
                archive.write_bytes(b"synthetic schema 20 archive")
                archive.chmod(0o600)
                if purpose == "backup":
                    supplement = directory / "report-schema.sql"
                    supplement.write_text("-- synthetic catalog-only report schema")
                    supplement.chmod(0o600)
                function = "90; 1255 90 FUNCTION nextstop refresh_food_projection_statistics() nextstop_app"
                index = "91; 1259 91 INDEX nextstop charging_park_food_matches_park_lookup nextstop_app"
                toc = "\n".join((function, index, listing(purpose, 20)))
                with patch.object(transfer.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, toc, "")):
                    receipt = transfer.prepare(archive, directory, purpose, 20)
                self.assertEqual(receipt["sourceMigrations"], 20)
                self.assertEqual(receipt["dataTableCount"], count)
                restore_list = (directory / "restore.list").read_text()
                self.assertIn(function, restore_list)
                self.assertIn(index, restore_list)
                self.assertEqual(receipt["durableStorageAllowed"], purpose == "backup")
                if purpose == "backup":
                    self.assertTrue(receipt["restoreSupplementRequired"])
                    self.assertEqual(receipt["excludedTableData"], ["nextstop.user_error_reports"])

    def test_prepare_reads_only_local_toc_and_creates_private_review_artifacts(self):
        with tempfile.TemporaryDirectory() as value:
            directory = Path(value)
            archive = directory / "handoff.dump"
            archive.write_bytes(b"synthetic archive only")
            archive.chmod(0o600)
            with patch.object(transfer.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, listing(), "")) as run:
                receipt = transfer.prepare(archive, directory, "handoff", 17)
            self.assertEqual(run.call_args.args[0], ["pg_restore", "--list", str(archive)])
            self.assertFalse(receipt["durableStorageAllowed"])
            self.assertEqual((directory / "restore.list").stat().st_mode & 0o777, 0o600)
            self.assertEqual((directory / "archive-receipt.json").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                transfer.write_private(directory / "archive-receipt.json", "overwrite")

    def test_backup_requires_private_schema_supplement_bound_into_receipt(self):
        with tempfile.TemporaryDirectory() as value:
            directory = Path(value)
            archive = directory / "backup.dump"
            archive.write_bytes(b"synthetic archive only")
            archive.chmod(0o600)
            with patch.object(transfer.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, listing("backup"), "")):
                with self.assertRaises(ValueError):
                    transfer.prepare(archive, directory, "backup", 17)
                supplement = directory / "report-schema.sql"
                supplement.write_text("-- synthetic catalog DDL only")
                supplement.chmod(0o644)
                with self.assertRaises(ValueError):
                    transfer.prepare(archive, directory, "backup", 17)
                supplement.chmod(0o600)
                receipt = transfer.prepare(archive, directory, "backup", 17)
                self.assertEqual(receipt["reportSchema"]["sha256"], transfer.hashlib.sha256(supplement.read_bytes()).hexdigest())
                self.assertEqual(receipt["excludedTables"], ["nextstop.user_error_reports"])

    def test_owner_dump_with_embedded_report_schema_does_not_restore_duplicate_supplement(self):
        with tempfile.TemporaryDirectory() as value:
            directory = Path(value)
            archive = directory / "backup.dump"
            archive.write_bytes(b"synthetic initial owner archive")
            archive.chmod(0o600)
            toc = "90; 1259 90 TABLE nextstop user_error_reports nextstop_app\n" + listing("backup")
            with patch.object(transfer.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, toc, "")):
                receipt = transfer.prepare(archive, directory, "backup", 17)
            self.assertFalse(receipt["restoreSupplementRequired"])
            self.assertNotIn("reportSchema", receipt)
            self.assertEqual(receipt["excludedTableData"], ["nextstop.user_error_reports"])

    def test_private_permissions_and_transfer_expiry_fail_closed(self):
        with tempfile.TemporaryDirectory() as value:
            directory = Path(value)
            archive = directory / "handoff.dump"
            archive.write_bytes(b"synthetic")
            archive.chmod(0o644)
            with self.assertRaises(ValueError):
                transfer.prepare(archive, directory, "handoff", 17)
            archive.chmod(0o600)
            os.utime(archive, (1, 1))
            with self.assertRaises(ValueError):
                transfer.prepare(archive, directory, "handoff", 17)
            link = directory / "link.dump"
            link.symlink_to(archive)
            with self.assertRaises(ValueError):
                transfer.prepare(link, directory, "handoff", 17)


if __name__ == "__main__":
    unittest.main()
