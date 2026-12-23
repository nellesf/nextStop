"""Release isolation and resource budgets; all inputs are synthetic."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

import render


def configuration():
    return {
        "environment": "staging", "project": render.PROJECT, "region": render.REGION,
        "backendImage": render.REGISTRY + "@sha256:" + "a" * 64, "commit": "b" * 40,
        "cloudSqlConnectionName": render.CONNECTION,
        "cacheBucket": "nextstop-tech-testing-download-cache", "backupBucket": "nextstop-tech-testing-backups",
        "appAttestAppId": "ABCDEFGHIJ.example.NextStop",
        "secretVersions": {name: "2" for name in render.SECRETS}, "retainedTraffic": {},
        "acceptanceEvidence": {"object": "operations/evidence/" + "c" * 64 + ".json", "generation": "12345", "sha256": "c" * 64},
    }


def env(manifest):
    return {row["name"]: row for row in manifest["spec"]["template"]["spec"]["containers"][0]["env"]}


def production_configuration():
    target = render.PRODUCTION
    return {**configuration(), "environment": target.environment, "project": target.project,
            "cloudSqlConnectionName": target.connection, "cloudSqlDiskGb": 100,
            "cacheBucket": target.project + "-download-cache", "backupBucket": target.project + "-database-backups",
            "appAttestAppId": "MR3P73S995.de.nextstop.app"}


class RenderTests(unittest.TestCase):
    def test_separate_service_identities_and_secret_boundaries(self):
        output = render.render(configuration())
        for name in render.SERVICES:
            self.assertEqual(output[name]["spec"]["template"]["spec"]["serviceAccountName"], render.account(name))
        self.assertFalse(any("valueFrom" in row for row in env(output["gateway"]).values()))
        self.assertNotIn("run.googleapis.com/cloudsql-instances", output["gateway"]["spec"]["template"]["metadata"]["annotations"])
        self.assertNotIn("DATABASE_TRANSPORT", env(output["broker"]))
        self.assertEqual([key for key, value in env(output["broker"]).items() if "valueFrom" in value], ["SEARCH_ACCESS_TOKEN_SIGNING_KEY"])
        self.assertNotIn("AUTH_DATABASE_URL", env(output["api"]))
        self.assertEqual(env(output["api"])["DATABASE_URL"]["valueFrom"]["secretKeyRef"], {"name": "nextstop-staging-api-database-url", "key": "2"})
        self.assertEqual(env(output["api"])["ALLOW_LEGACY_STAGING_BEARER"]["value"], "false")

    def test_openai_settings_are_rejected_even_for_offline_rendering(self):
        pilot = {"secretVersion": "1", "callLimit": 500, "reservedThrough": 160,
                 "budgetId": "test-2026-12", "deviceReviews": True}
        for config in (configuration(), production_configuration()):
            for value in (pilot, None, False, {}):
                with self.subTest(target=config["environment"], options=value), self.assertRaises(render.ConfigurationError):
                    render.render({**config, "openaiResearch": value})
            with self.assertRaises(render.ConfigurationError):
                render.render({**config, "secretVersions": {**config["secretVersions"], "openai-api-key": "1"}})

    def test_static_search_and_import_have_no_live_dispatch_or_research_settings(self):
        for config in (configuration(), production_configuration()):
            with self.subTest(target=config["environment"]):
                output = render.render(config)
                manifests = render.canonical(output)
                self.assertNotIn("openai", manifests.lower())
                self.assertNotIn("NEXTSTOP_STAGING_DEVICE_REVIEWS", manifests)
                self.assertNotIn("DEMAND_LIVE_AVAILABILITY_ENABLED", manifests)
                for name in ("api", "monthly"):
                    self.assertNotIn("LIVE_REFRESH_", render.canonical(output[name]))
                    self.assertNotIn("SITE_REFRESH_", render.canonical(output[name]))

    def test_only_api_and_auth_services_mount_cloud_sql(self):
        for config in (configuration(), production_configuration()):
            target = render.TARGETS[config["environment"]]
            output = render.render(config)
            for name in render.service_names(target):
                with self.subTest(target=target.environment, service=name):
                    values = env(output[name])
                    annotations = output[name]["spec"]["template"]["metadata"]["annotations"]
                    if name in {"api", "auth"}:
                        self.assertEqual(annotations["run.googleapis.com/cloudsql-instances"], target.connection)
                        self.assertEqual(values["CLOUD_SQL_CONNECTION_NAME"]["value"], target.connection)
                        self.assertEqual(values["DATABASE_TRANSPORT"]["value"], "cloud-sql-socket")
                    else:
                        self.assertNotIn("run.googleapis.com/cloudsql-instances", annotations)
                        self.assertNotIn("CLOUD_SQL_CONNECTION_NAME", values)
                        self.assertNotIn("DATABASE_TRANSPORT", values)
                    if name in {"live", "sites"}:
                        self.assertNotIn("DATABASE_URL", values)
                        self.assertFalse(any("valueFrom" in row for row in values.values()))

    def test_old_gateway_targets_remain_tagged_until_explicit_promotion(self):
        config = configuration()
        for name in render.service_names(render.STAGING):
            config["retainedTraffic"][name] = [{"revisionName": "nextstop-" + name + "-old", "percent": 100, "tag": "r-111111111111"}]
        output = render.render(config)
        for name in render.service_names(render.STAGING):
            self.assertEqual(output[name]["spec"]["traffic"][0], config["retainedTraffic"][name][0])
            self.assertEqual(output[name]["spec"]["traffic"][1]["percent"], 0)
        gateway_env = env(output["gateway"])
        for name in ("api", "auth"):
            self.assertEqual(gateway_env["BACKEND_" + name.upper() + "_ORIGIN"]["value"], render.origin(name, "r-" + render.release_id(config)))
            self.assertEqual(gateway_env["BACKEND_" + name.upper() + "_AUDIENCE"]["value"], render.origin(name))
        self.assertEqual(render.release_id(config), render.release_id(configuration()))

    def test_preserves_private_security_backport_tag_only_on_its_original_zero_traffic_revision(self):
        tag = "sec-e32bb59f69ee-95753a1b0dee"
        config = configuration()
        for service in ("api", "auth"):
            traffic = [{"revisionName": "nextstop-" + service + "-original", "percent": 100},
                       {"revisionName": "nextstop-" + service + "-" + tag, "percent": 0, "tag": tag}]
            config["retainedTraffic"][service] = traffic
            self.assertIn(traffic[1], render.render(config)[service]["spec"]["traffic"])
        for service, revision, percent in (("broker", "nextstop-broker-" + tag, 0),
                                           ("api", "nextstop-api-other", 0),
                                           ("api", "nextstop-api-" + tag, 100)):
            with self.subTest(service=service, revision=revision, percent=percent):
                config = configuration()
                config["retainedTraffic"][service] = [
                    {"revisionName": "nextstop-" + service + "-original", "percent": 100 - percent},
                    {"revisionName": revision, "percent": percent, "tag": tag}]
                with self.assertRaises(render.ConfigurationError):
                    render.render(config)

    def test_changed_secret_version_creates_new_revision(self):
        config = configuration()
        old = render.release_id(config)
        config["secretVersions"]["access-token-signing-key"] = "3"
        self.assertNotEqual(old, render.release_id(config))

    def test_refuses_mutable_image_latest_secret_and_cross_project(self):
        cases = [("backendImage", render.REGISTRY + ":latest"), ("project", "nextstop-tech-staging"),
                 ("environment", "production"), ("cloudSqlConnectionName", "other:europe-west1:db"),
                 ("cacheBucket", "production-cache"), ("commit", "abc123")]
        for key, value in cases:
            with self.subTest(key=key):
                config = configuration()
                config[key] = value
                with self.assertRaises(render.ConfigurationError):
                    render.render(config)
        config = configuration()
        config["secretVersions"]["auth-database-url"] = "latest"
        with self.assertRaises(render.ConfigurationError):
            render.render(config)
        config = configuration()
        config["backupBucket"] = config["cacheBucket"]
        with self.assertRaises(render.ConfigurationError):
            render.render(config)

    def test_retained_tags_cannot_be_repointed_or_omitted_by_latest_revision(self):
        config = configuration()
        config["retainedTraffic"]["api"] = [{"revisionName": "nextstop-api-old", "percent": 100, "tag": "r-" + render.release_id(config)}]
        with self.assertRaises(render.ConfigurationError):
            render.render(config)
        config["retainedTraffic"]["api"] = [{"latestRevision": True, "percent": 100}]
        with self.assertRaises(render.ConfigurationError):
            render.render(config)

    def test_service_limits_and_probes_never_poll_the_database(self):
        output = render.render(configuration())
        self.assertEqual(output["live"]["spec"]["template"]["spec"]["timeoutSeconds"], 540)
        for name in render.service_names(render.STAGING):
            template = output[name]["spec"]["template"]
            self.assertEqual(template["metadata"]["annotations"]["autoscaling.knative.dev/minScale"], "0")
            self.assertEqual(template["metadata"]["annotations"]["autoscaling.knative.dev/maxScale"], "1")
            self.assertEqual(output[name]["metadata"]["annotations"]["run.googleapis.com/maxScale"], "1")
            self.assertEqual(output[name]["metadata"]["annotations"]["run.googleapis.com/invoker-iam-disabled"], "false")
            container = template["spec"]["containers"][0]
            self.assertEqual(container["resources"]["limits"], {"cpu": "1", "memory": "1Gi" if name == "live" else "512Mi"})
            for kind in ("startupProbe", "livenessProbe"):
                self.assertEqual(container[kind]["httpGet"]["path"], "/health")

    def test_jobs_have_finite_attempts_separate_backup_role_and_hourly_purge(self):
        output = render.render(configuration())
        for name in render.JOBS:
            job = output[name]["spec"]["template"]["spec"]
            self.assertEqual((job["parallelism"], job["taskCount"]), (1, 1))
            self.assertEqual(job["template"]["spec"]["maxRetries"], 0)
        monthly = output["monthly"]["spec"]["template"]["spec"]["template"]["spec"]
        self.assertEqual(monthly["timeoutSeconds"], "28830")
        self.assertEqual(monthly["containers"][0]["resources"]["limits"], {"cpu": "2", "memory": "8Gi"})
        backup = output["backup"]["spec"]["template"]["spec"]["template"]["spec"]
        self.assertEqual(backup["serviceAccountName"], render.account("backup"))
        self.assertEqual(backup["timeoutSeconds"], "3600")
        self.assertEqual(backup["containers"][0]["args"], ["dist/src/jobs/database-backup.js"])
        secrets = [v["valueFrom"]["secretKeyRef"]["name"] for v in backup["containers"][0]["env"] if "valueFrom" in v]
        self.assertEqual(secrets, ["nextstop-staging-backup-database-url"])
        self.assertEqual(output["scheduler-report-purge"]["schedule"], "0 * * * *")
        self.assertEqual(output["scheduler-cleanup"]["schedule"], "0 * * * *")
        self.assertEqual(set(render.SCHEDULES), {"monthly", "cleanup", "report-purge", "backup"})
        self.assertNotIn("state", output["scheduler-report-purge"])  # output-only API field
        self.assertEqual(output["scheduler-backup"]["schedule"], "0 3 * * *")

    def test_job_connector_metadata_uses_execution_template_not_task_template(self):
        # Official Cloud Run v1 Job schema: TaskTemplateSpec has no metadata.
        # Services have a different schema and retain their generation setting.
        output = render.render(configuration())
        for name in render.JOBS:
            execution = output[name]["spec"]["template"]
            self.assertEqual(execution["metadata"]["annotations"],
                             {"run.googleapis.com/cloudsql-instances": render.CONNECTION})
            self.assertEqual(set(execution["spec"]["template"]), {"spec"})
        self.assertEqual(output["api"]["spec"]["template"]["metadata"]["annotations"]
                         ["run.googleapis.com/execution-environment"], "gen2")

    @unittest.skipUnless(os.environ.get("NEXTSTOP_TEST_GCLOUD_SDK"), "Set NEXTSTOP_TEST_GCLOUD_SDK for actual offline CLI schema validation")
    def test_job_manifests_parse_with_actual_gcloud_v1_protobuf_and_reject_prior_metadata_location(self):
        sdk = Path(os.environ["NEXTSTOP_TEST_GCLOUD_SDK"]) / "lib"
        output = render.render(configuration())
        script = """
import json,sys
from googlecloudsdk.api_lib.util.messages import DictToMessageWithErrorCheck, DecodeError
from googlecloudsdk.generated_clients.apis.run.v1.run_v1_messages import Job, Service
from googlecloudsdk.generated_clients.apis.cloudtasks.v2.cloudtasks_v2_messages import Queue
values,services,queues=json.load(sys.stdin)
for manifest in services:
    DictToMessageWithErrorCheck(manifest,Service)
for manifest in queues:
    DictToMessageWithErrorCheck(manifest,Queue)
for manifest in values:
    DictToMessageWithErrorCheck(manifest,Job)
old=values[0]
old['spec']['template']['spec']['template']['metadata']=old['spec']['template'].pop('metadata')
try:
    DictToMessageWithErrorCheck(old,Job)
except DecodeError:
    pass
else:
    raise AssertionError('Prior invalid TaskTemplateSpec metadata was not rejected')
"""
        environment = {**os.environ, "PYTHONPATH": str(sdk) + os.pathsep + str(sdk / "third_party")}
        manifests = [[output[name] for name in names] for names in
                     (render.JOBS, render.service_names(render.STAGING), ("queue", "site-queue"))]
        result = subprocess.run([sys.executable, "-c", script],
                                input=json.dumps(manifests), env=environment,
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_queue_does_not_retry_inside_ten_minute_lease(self):
        queue = render.render(configuration())["queue"]
        self.assertEqual(queue["rateLimits"]["maxConcurrentDispatches"], 2)
        self.assertEqual(queue["retryConfig"]["maxAttempts"], 3)
        self.assertEqual(queue["retryConfig"]["minBackoff"], "660s")
        self.assertEqual(queue["retryConfig"]["maxRetryDuration"], "0s")
        self.assertEqual(queue["stackdriverLoggingConfig"]["samplingRatio"], 0)

    def test_sites_worker_has_its_own_queue_and_audience_with_existing_identities(self):
        output = render.render(configuration())
        self.assertIn("|sites)", output["logging-exclusion"]["filter"])
        site = output["sites"]["spec"]["template"]["spec"]
        self.assertEqual(site["serviceAccountName"], render.account("live"))
        self.assertEqual(site["containerConcurrency"], 2)
        self.assertEqual(site["timeoutSeconds"], 300)
        self.assertEqual(site["containers"][0]["args"], ["dist/src/live-refresh-server.js"])
        live = output["live"]["spec"]["template"]["spec"]
        self.assertEqual(live["containerConcurrency"], 2)
        self.assertEqual(live["containers"][0]["resources"]["limits"], {"cpu": "1", "memory": "1Gi"})
        for name in render.service_names(render.STAGING):
            values = env(output[name])
            self.assertEqual("LIVE_REFRESH_SCOPE" in values, name == "sites")
            self.assertFalse(any(key.startswith("SITE_REFRESH_") for key in values))
        self.assertEqual(env(output["sites"])["LIVE_REFRESH_SCOPE"]["value"], "sites")
        for worker, queue in (("live", "queue"), ("sites", "site-queue")):
            values = env(output[worker])
            path = f"projects/{render.PROJECT}/locations/{render.REGION}/queues/nextstop-{worker}"
            self.assertEqual(output[queue]["name"], path)
            self.assertEqual(values["NEXTSTOP_RUNTIME"]["value"], "cloud-run")
            self.assertEqual(values["NEXTSTOP_ENVIRONMENT"]["value"], "staging")
            self.assertEqual(values["LIVE_REFRESH_TRANSPORT"]["value"], "cloud-tasks")
            self.assertEqual(values["LIVE_REFRESH_TASK_SERVICE_ACCOUNT"]["value"], render.account("tasks"))
            self.assertEqual(values["LIVE_REFRESH_TASK_QUEUE"]["value"], path)
            self.assertEqual(values["LIVE_REFRESH_TASK_TARGET"]["value"], render.origin(worker) + "/refresh")
        self.assertEqual(output["site-queue"]["rateLimits"], {"maxConcurrentDispatches": 2, "maxDispatchesPerSecond": 0.2})
        self.assertEqual(output["queue"]["rateLimits"], {"maxConcurrentDispatches": 2, "maxDispatchesPerSecond": 0.1})
        for key in ("stackdriverLoggingConfig", "retryConfig"):
            self.assertEqual(output["site-queue"][key], output["queue"][key])


if __name__ == "__main__":
    unittest.main()
