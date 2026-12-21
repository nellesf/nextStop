"""Release isolation and resource budgets; all inputs are synthetic."""
import copy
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


def research_options():
    return {"secretVersion": "1", "callLimit": 5, "budgetId": "test-2026-12"}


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

    def test_openai_is_opt_in_and_only_the_isolated_sites_worker_can_spend(self):
        config = configuration()
        default = render.render(config)
        self.assertNotIn("openai", render.canonical(default).lower())
        config["openaiResearch"] = research_options()
        manifests = render.render(config)
        for name, manifest in manifests.items():
            if name not in {"api", "sites"}:
                self.assertNotIn("openai", render.canonical(manifest).lower())
        api, sites = env(manifests["api"]), env(manifests["sites"])
        self.assertEqual(set(api) - set(env(default["api"])), {"NEXTSTOP_OPENAI_RESEARCH"})
        for values in (api, sites):
            self.assertEqual(values["NEXTSTOP_OPENAI_RESEARCH"]["value"], "true")
        for name in render.service_names(render.STAGING):
            spec = manifests[name]["spec"]["template"]["spec"]
            self.assertEqual(spec["serviceAccountName"], render.account(name))
        self.assertEqual(sites["DATABASE_URL"], env(default["sites"])["DATABASE_URL"])
        self.assertEqual(sites["OPENAI_API_KEY"], {"name": "OPENAI_API_KEY", "valueFrom": {"secretKeyRef": {
            "name": "nextstop-staging-openai-api-key", "key": "1"}}})
        self.assertEqual(sites["NEXTSTOP_OPENAI_CALL_LIMIT"]["value"], "5")
        self.assertEqual(sites["NEXTSTOP_OPENAI_BUDGET_ID"]["value"], "test-2026-12")
        self.assertEqual(sites["NEXTSTOP_OPENAI_BUDGET_BUCKET"]["value"], config["cacheBucket"])
        self.assertEqual(sites["NEXTSTOP_RUNTIME"]["value"], "cloud-run")
        self.assertEqual(sites["NEXTSTOP_ENVIRONMENT"]["value"], "staging")
        self.assertEqual(sites["LIVE_REFRESH_SCOPE"]["value"], "sites")

    def test_device_reviews_are_opt_in_and_isolated_from_the_automation_ledger(self):
        config = {**configuration(), "openaiResearch": {**research_options(), "callLimit": 200, "reservedThrough": 151}}
        flag = "NEXTSTOP_STAGING_DEVICE_REVIEWS"
        self.assertNotIn(flag, render.canonical(render.render(config)))
        enabled = {**config, "openaiResearch": {**config["openaiResearch"], "deviceReviews": True}}
        self.assertNotEqual(render.release_id(enabled), render.release_id(config))
        services = render.render(enabled)
        for name, manifest in services.items():
            if name in {"api", "auth", "sites"}:
                self.assertEqual(env(manifest)[flag]["value"], "true")
            else:
                self.assertNotIn(flag, render.canonical(manifest))
        self.assertEqual(env(services["sites"])["NEXTSTOP_OPENAI_CALL_LIMIT"]["value"], "200")
        self.assertEqual(env(services["sites"])["NEXTSTOP_OPENAI_RESERVED_THROUGH"]["value"], "151")
        for invalid in [None, "true", 1, []]:
            with self.assertRaises(render.ConfigurationError):
                render.render({**config, "openaiResearch": {**config["openaiResearch"], "deviceReviews": invalid}})

    def test_openai_pilot_options_are_pinned_to_the_release_and_validated(self):
        options = research_options()
        config = configuration()
        release = render.release_id({**config, "openaiResearch": options})
        self.assertNotEqual(release, render.release_id(config))
        with self.assertRaises(render.ConfigurationError):
            render.render({**config, "openaiResearch": options, "cacheBucket": "nextstop-tech-testing-another-bucket"})
        for key, value in (("secretVersion", "123456789"), ("budgetId", "b" * 48), ("callLimit", 200), ("callLimit", 1)):
            changed = {**config, "openaiResearch": {**options, key: value}}
            render.validate(changed)
            self.assertNotEqual(release, render.release_id(changed))
        invalid = [None, False, [], {}, {"secretVersion": "1"}, {**options, "apiKey": "forbidden"}]
        for key, values in {"secretVersion": ["latest", "1\n", "0001", "0", "1234567890", 1, None],
                            "callLimit": [0, -1, 201, 1.0, "1", True, None],
                            "reservedThrough": [-1, 6, 1.0, "1", True, None],
                            "budgetId": ["", "-abc", "A", "two words", "a/b", "a" * 49, 1, None]}.items():
            invalid.extend({**options, key: value} for value in values)
        for value in invalid:
            with self.subTest(options=value), self.assertRaises(render.ConfigurationError):
                render.render({**config, "openaiResearch": value})

    def test_verified_reservations_only_advance_the_sites_worker_in_the_same_budget(self):
        config = {**configuration(), "openaiResearch": research_options()}
        key = "NEXTSTOP_OPENAI_RESERVED_THROUGH"
        original = env(render.render(config)["sites"])
        self.assertNotIn(key, original)
        for used in (0, 3, 5):
            candidate = {**config, "openaiResearch": {**research_options(), "reservedThrough": used}}
            self.assertNotEqual(render.release_id(config), render.release_id(candidate))
            manifests = render.render(candidate)
            self.assertNotIn(key, env(manifests["api"]))
            sites = env(manifests["sites"])
            self.assertEqual(sites[key]["value"], str(used))
            for name in ("NEXTSTOP_OPENAI_CALL_LIMIT", "NEXTSTOP_OPENAI_BUDGET_ID", "NEXTSTOP_OPENAI_BUDGET_BUCKET"):
                self.assertEqual(sites[name], original[name])

    def test_openai_staging_limit_keeps_the_same_reservation_namespace(self):
        config, options = configuration(), research_options()
        for limit in range(1, 201):
            with self.subTest(limit=limit):
                manifests = render.render({**config, "openaiResearch": {**options, "callLimit": limit}})
                sites = env(manifests["sites"])
                self.assertEqual(sites["NEXTSTOP_OPENAI_CALL_LIMIT"]["value"], str(limit))
                self.assertEqual(sites["NEXTSTOP_OPENAI_BUDGET_ID"]["value"], options["budgetId"])

    def test_openai_is_rejected_on_production_even_for_offline_rendering(self):
        target = render.PRODUCTION
        config = {**configuration(), "environment": target.environment, "project": target.project,
                  "cloudSqlConnectionName": target.connection, "cloudSqlDiskGb": 100,
                  "cacheBucket": target.project + "-download-cache", "backupBucket": target.project + "-database-backups",
                  "appAttestAppId": "MR3P73S995.de.nextstop.app"}
        self.assertNotIn("openai", render.canonical(render.render(config)).lower())
        with self.assertRaises(render.ConfigurationError):
            render.render({**config, "openaiResearch": research_options()})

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
        research = render.render({**configuration(), "openaiResearch": research_options()})
        manifests[1].extend(research[name] for name in ("api", "sites"))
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
        site_env, live_env, api_env = (env(output[n]) for n in ("sites", "live", "api"))
        self.assertEqual(site_env["DATABASE_URL"], live_env["DATABASE_URL"])
        self.assertEqual([k for k, v in site_env.items() if "valueFrom" in v], ["DATABASE_URL"])
        self.assertEqual(site_env["LIVE_REFRESH_SCOPE"]["value"], "sites")
        for name in render.service_names(render.STAGING):
            values = env(output[name])
            self.assertEqual("LIVE_REFRESH_SCOPE" in values, name == "sites")
            for key in ("SITE_REFRESH_TASK_QUEUE", "SITE_REFRESH_TASK_TARGET"):
                self.assertEqual(key in values, name == "api")
        for worker, values, queue, prefix in (("live", live_env, "queue", "LIVE"),
                                              ("sites", site_env, "site-queue", "SITE")):
            path = f"projects/{render.PROJECT}/locations/{render.REGION}/queues/nextstop-{worker}"
            self.assertEqual(output[queue]["name"], path)
            self.assertEqual(values["LIVE_REFRESH_TASK_SERVICE_ACCOUNT"]["value"], render.account("tasks"))
            for suffix, expected in (("QUEUE", path), ("TARGET", render.origin(worker) + "/refresh")):
                self.assertEqual(values["LIVE_REFRESH_TASK_" + suffix]["value"], expected)
                self.assertEqual(api_env[prefix + "_REFRESH_TASK_" + suffix]["value"], expected)
        self.assertEqual(output["site-queue"]["rateLimits"], {"maxConcurrentDispatches": 2, "maxDispatchesPerSecond": 0.2})
        self.assertEqual(output["queue"]["rateLimits"], {"maxConcurrentDispatches": 2, "maxDispatchesPerSecond": 0.1})
        for key in ("stackdriverLoggingConfig", "retryConfig"):
            self.assertEqual(output["site-queue"][key], output["queue"][key])


if __name__ == "__main__":
    unittest.main()
