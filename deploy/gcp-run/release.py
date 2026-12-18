#!/usr/bin/env python3
"""Plan/apply staging definitions, then separately promote a verified revision.

Never creates IAM, secrets, a database, buckets, DNS or enabled schedules. The
operator owns those prerequisites. Output contains phase results, never cloud
responses, HTTP payloads or credentials. Existing production release tooling is
not imported or modified.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys

from render import (JOBS, PROJECT, STAGING, TARGETS, log_exclusion, service_names,
                    QUEUE, SITE_QUEUE, REGION, SCHEDULES, ConfigurationError, account,
                    canonical, release_id, render, validate, write_rendered)


class ReleaseError(RuntimeError):
    pass


SQL_LOG_FLAGS = {
    "log_error_verbosity": "terse",
    "log_connections": "off", "log_disconnections": "off",
    "log_min_duration_statement": "-1", "log_min_error_statement": "panic",
    "log_parameter_max_length": "0", "log_parameter_max_length_on_error": "0",
    "log_statement": "none",
}


def verify_sql_security(settings):
    ip = settings.get("ipConfiguration", {})
    # A connector may use the instance's public IP. That does not authorize
    # direct client networks; sslMode is the authoritative TLS policy field.
    if (settings.get("connectorEnforcement") != "REQUIRED"
            or not isinstance(ip, dict) or ip.get("authorizedNetworks", []) != []
            or ip.get("sslMode") != "TRUSTED_CLIENT_CERTIFICATE_REQUIRED"):
        raise ReleaseError("Database connector, authorized-network or TLS policy differs from the reviewed boundary.")
    if settings.get("storageAutoResize") is not False:
        raise ReleaseError("Automatic database storage growth differs from the approved fixed-storage cost policy.")
    rows = settings.get("databaseFlags")
    if (not isinstance(rows, list) or any(not isinstance(row, dict)
            or not isinstance(row.get("name"), str) or not isinstance(row.get("value"), str) for row in rows)):
        raise ReleaseError("Database logging policy metadata is missing or malformed.")
    flags = {row["name"]: row["value"] for row in rows}
    if len(flags) != len(rows) or any(flags.get(name) != value for name, value in SQL_LOG_FLAGS.items()):
        raise ReleaseError("Database logging redaction differs from the reviewed privacy policy.")
    # PostgreSQL's default disables sampled statements; reject an explicit
    # override without requiring Cloud SQL to serialize the unset default.
    if flags.get("log_min_duration_sample", "-1") != "-1":
        raise ReleaseError("Database sampled-statement logging would expose request data.")


def gcloud(*args, target=STAGING):
    return ["gcloud", *args, "--project=" + target.project, "--quiet", "--verbosity=error"]


def run(command, timeout=90):
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise ReleaseError("Cloud operation failed or timed out; inspect sanitized platform status before retrying.") from None
    if result.returncode != 0:
        raise ReleaseError("Cloud operation failed; raw command output is deliberately withheld.")
    return result.stdout


def json_command(command):
    try:
        return json.loads(run(command))
    except (ValueError, TypeError):
        raise ReleaseError("Cloud metadata response was not valid JSON.") from None


def service_snapshot(rows, target=STAGING):
    result = {}
    services = service_names(target)
    for row in rows:
        name = row.get("metadata", {}).get("name", "")
        short = name.removeprefix("nextstop-")
        if short not in services:
            continue
        traffic = []
        for allocation in row.get("status", {}).get("traffic", []):
            entry = {"revisionName": allocation.get("revisionName"), "percent": allocation.get("percent", 0)}
            if "tag" in allocation:
                entry["tag"] = allocation["tag"]
            traffic.append(entry)
        if not traffic:
            raise ReleaseError("Existing service has no stable resolved traffic snapshot.")
        result[short] = traffic
    return result


def current_services(target=STAGING):
    return json_command(gcloud("run", "services", "list", "--region=" + REGION, "--format=json", target=target))


def same_traffic(left, right):
    normalize = lambda values: {name: sorted((canonical(row) for row in rows)) for name, rows in values.items()}
    return normalize(left) == normalize(right)


def queue_command(queue, exists, target):
    limits = queue["rateLimits"]
    retry = queue["retryConfig"]
    return gcloud("tasks", "queues", "update" if exists else "create", queue["name"].rsplit("/", 1)[-1],
                  "--location=" + REGION, f"--max-concurrent-dispatches={limits['maxConcurrentDispatches']}",
                  f"--max-dispatches-per-second={limits['maxDispatchesPerSecond']}",
                  f"--max-attempts={retry['maxAttempts']}", "--max-retry-duration=" + retry["maxRetryDuration"],
                  "--min-backoff=" + retry["minBackoff"], "--max-backoff=" + retry["maxBackoff"],
                  f"--max-doublings={retry['maxDoublings']}",
                  f"--log-sampling-ratio={queue['stackdriverLoggingConfig']['samplingRatio']}", target=target)


def definitions_plan(config, output, queue_exists, *, site_queue_exists=False):
    validate(config, config.get("environment"))
    target = TARGETS[config["environment"]]
    manifests = render(config)
    queue = manifests["queue"]
    commands = [queue_command(queue, queue_exists, target)]
    if target == STAGING:
        commands.append(queue_command(manifests["site-queue"], site_queue_exists, target))
    for name in service_names(target):
        if name == "gateway":
            continue
        commands.append(gcloud("run", "services", "replace", str(output / (name + ".json")), "--region=" + REGION, target=target))
    commands.append([sys.executable, str(Path(__file__).with_name("gateway_tags.py")),
                     "--project=" + target.project, "--manifest", str(output / "gateway.json"),
                     "--expected-traffic", canonical(config["retainedTraffic"].get("gateway", []))])
    for name in JOBS:
        commands.append(gcloud("run", "jobs", "replace", str(output / (name + ".json")), "--region=" + REGION, target=target))
    result = {"project": target.project, "region": REGION, "release": release_id(config),
              "image": config["backendImage"], "commit": config["commit"], "commands": commands,
              "queueRetry": queue["retryConfig"],
              "prerequisites": ["OCI revision/platform verification for the exact image and commit",
                                "approved PostgreSQL 17 sizing, separate role/secret grants and seeded public corpus",
                                "all non-gateway services IAM-private; gateway identity has no secret or SQL access",
                                "raw Cloud Run request-log exclusion active before any request",
                                "all four schedules absent or paused and no unfinished maintenance execution",
                                "monthly job's persistent total three-attempt / 24-hour budget tested",
                                "filtered backup has passed a private restore rehearsal; report data excluded",
                                "retainedTraffic is a fresh resolved snapshot of these exact services"],
              "doesNotPerform": ["IAM changes", "secret creation", "database creation or migrations", "DNS changes",
                                 "scheduler creation or resume", "job execution", "existing gateway traffic promotion"]}
    result["planSha256"] = hashlib.sha256(canonical({"plan": result, "manifests": manifests}).encode()).hexdigest()
    return result


def require_binding(policy, role, identity):
    grants = [binding for binding in policy.get("bindings", []) if binding.get("role") == role]
    if len(grants) != 1 or grants[0].get("condition") or grants[0].get("members") != ["serviceAccount:" + identity]:
        raise ReleaseError("The sites resource lacks the expected exclusive service account binding.")


def verify_private_iam(rows, target=STAGING):
    for row in rows:
        name = row.get("metadata", {}).get("name", "")
        if name.removeprefix("nextstop-") not in service_names(target) or name == "nextstop-gateway":
            continue
        annotations = row.get("metadata", {}).get("annotations", {})
        if str(annotations.get("run.googleapis.com/invoker-iam-disabled", "false")).lower() == "true":
            raise ReleaseError("A private runtime service has disabled the IAM invoker check.")
        if target == STAGING and name in {"nextstop-live", "nextstop-sites"} and (
                annotations.get("run.googleapis.com/maxScale") != "1"
                or annotations.get("run.googleapis.com/minScale", "0") != "0"):
            raise ReleaseError(f"The {name} worker must scale between zero and one instance.")
        policy = json_command(gcloud("run", "services", "get-iam-policy", name, "--region=" + REGION, "--format=json(bindings)", target=target))
        if any(member in {"allUsers", "allAuthenticatedUsers"}
               for binding in policy.get("bindings", []) for member in binding.get("members", [])):
            raise ReleaseError("A private runtime service has a public IAM binding.")
        if name == "nextstop-sites":
            require_binding(policy, "roles/run.invoker", account("tasks", target))


def verify_queue_limits(queue, expected):
    # Cloud Tasks omits zero-valued fields and computes its own maxBurstSize.
    retry = queue.get("retryConfig", {})
    # Cloud Tasks returns the default 16 even after writing zero. With
    # identical minimum and maximum delays, every retry is capped at that
    # exact interval, independently of the doubling count.
    if (retry.get("maxDoublings") == 16 and expected["retryConfig"].get("maxDoublings") == 0
            and retry.get("minBackoff") == retry.get("maxBackoff") == expected["retryConfig"]["minBackoff"]
            and expected["retryConfig"]["minBackoff"] == expected["retryConfig"]["maxBackoff"]):
        retry = dict(retry, maxDoublings=0)
    if (queue.get("name") != expected["name"] or queue.get("state") != "RUNNING"
            or any(queue.get("rateLimits", {}).get(k) != v for k, v in expected["rateLimits"].items())
            or any(retry.get(k, {"maxDoublings": 0, "maxRetryDuration": "0s"}.get(k)) != v
                   for k, v in expected["retryConfig"].items())
            or queue.get("stackdriverLoggingConfig", {}).get("samplingRatio", 0) != 0
            or queue.get("httpTarget") or queue.get("appEngineRoutingOverride")):
        name = expected["name"].rsplit("/", 1)[-1]
        raise ReleaseError(f"The {name} queue target, rate, retries or logging differ from the staging policy.")


def verify_site_queue(queue, expected):
    verify_queue_limits(queue, expected)
    policy = json_command(gcloud("tasks", "queues", "get-iam-policy", SITE_QUEUE,
                                 "--location=" + REGION, "--format=json(bindings)", target=STAGING))
    if any(member in {"allUsers", "allAuthenticatedUsers"}
           for binding in policy.get("bindings", []) for member in binding.get("members", [])):
        raise ReleaseError("The sites queue has a public IAM binding.")
    require_binding(policy, "roles/cloudtasks.enqueuer", account("api", STAGING))


def verify_candidates(config):
    """Read immutable candidate metadata, without accessing environment values in secrets."""
    target = TARGETS[config["environment"]]
    manifests = render(config)
    for name in service_names(target):
        expected = manifests[name]["spec"]["template"]
        row = json_command(gcloud("run", "revisions", "describe", expected["metadata"]["name"],
                                  "--region=" + REGION, "--format=json(metadata,spec,status)", target=target))
        spec, status = row.get("spec", {}), row.get("status", {})
        containers = spec.get("containers", [])
        expected_container = expected["spec"]["containers"][0]
        annotations = row.get("metadata", {}).get("annotations", {})
        if (row.get("metadata", {}).get("name") != expected["metadata"]["name"]
                or spec.get("serviceAccountName") != expected["spec"]["serviceAccountName"] or len(containers) != 1
                or not any(c.get("type") == "Ready" and c.get("status") == "True" for c in status.get("conditions", []))):
            raise ReleaseError("A candidate revision is missing, not ready or has the wrong identity.")
        container = containers[0]
        digest = status.get("imageDigest", container.get("image"))
        actual_env = {e.get("name"): e for e in container.get("env", [])}
        expected_env = {e["name"]: e for e in expected_container["env"]}
        limits = container.get("resources", {}).get("limits", {})
        memory = expected_container["resources"]["limits"]["memory"]
        memory_bytes = {"512Mi": "536870912", "1Gi": "1073741824"}[memory]
        if (digest != config["backendImage"]
                or container.get("command") != expected_container["command"]
                or container.get("args") != expected_container["args"] or actual_env != expected_env
                or any(annotations.get(key) != value for key, value in expected["metadata"]["annotations"].items())
                or limits.get("cpu") not in {"1", "1000m"} or limits.get("memory") not in {memory, memory_bytes}
                or spec.get("containerConcurrency") != expected["spec"]["containerConcurrency"]
                or spec.get("timeoutSeconds") != expected["spec"]["timeoutSeconds"]):
            raise ReleaseError("Candidate image, command or pinned environment differs from the reviewed release.")


def preflight(config, queue_exists, candidates_applied=False, *, site_queue_exists=False):
    validate(config, config.get("environment"))
    target = TARGETS[config["environment"]]
    project = json_command(gcloud("projects", "describe", target.project, "--format=json(projectNumber,projectId)", target=target))
    if (project.get("projectId"), str(project.get("projectNumber"))) != (target.project, target.number):
        raise ReleaseError("Project identity does not match the configured Cloud Run project.")
    rows = current_services(target)
    actual = service_snapshot(rows, target)
    manifests = render(config)
    expected = ({name: manifests[name]["spec"]["traffic"] for name in service_names(target)}
                if candidates_applied else config["retainedTraffic"])
    if not same_traffic(actual, expected):
        raise ReleaseError("Serving traffic changed; capture a fresh snapshot and review a new plan.")
    verify_private_iam(rows, target)
    if candidates_applied:
        verify_candidates(config)
    sql = json_command(gcloud("sql", "instances", "describe", target.connection.rsplit(":", 1)[1],
                              "--format=json(databaseVersion,region,settings.tier,settings.dataDiskSizeGb,settings.dataDiskType,settings.availabilityType,settings.backupConfiguration,settings.connectorEnforcement,settings.ipConfiguration,settings.databaseFlags,settings.storageAutoResize,settings.deletionProtectionEnabled)", target=target))
    settings = sql.get("settings", {})
    if (sql.get("databaseVersion"), sql.get("region"), settings.get("tier"), str(settings.get("dataDiskSizeGb")), settings.get("dataDiskType"), settings.get("availabilityType")) != (
        "POSTGRES_17", REGION, "db-g1-small", str(config.get("cloudSqlDiskGb", 50)), "PD_SSD", "ZONAL",
    ):
        raise ReleaseError("Database sizing differs from the approved database configuration.")
    if target.environment == "production" and settings.get("deletionProtectionEnabled") is not True:
        raise ReleaseError("Production requires Cloud SQL deletion protection.")
    backup = settings.get("backupConfiguration", {})
    if backup.get("enabled") or backup.get("pointInTimeRecoveryEnabled"):
        raise ReleaseError("Managed full backups or PITR conflict with the filtered report-data backup policy.")
    verify_sql_security(settings)
    expected_exclusion = log_exclusion(target)
    sink = json_command(gcloud("logging", "sinks", "describe", "_Default", "--format=json(exclusions)", target=target))
    if not any(row.get("name") == expected_exclusion["name"] and row.get("filter") == expected_exclusion["filter"]
               and not row.get("disabled", False) for row in sink.get("exclusions", [])):
        raise ReleaseError("The required raw-request-log exclusion is not active.")
    fields = "name,state,rateLimits,retryConfig,stackdriverLoggingConfig,httpTarget,appEngineRoutingOverride" if target == STAGING else "name"
    queues = json_command(gcloud("tasks", "queues", "list", "--location=" + REGION, f"--format=json({fields})", target=target))
    live_queues = [row for row in queues if row.get("name", "").rsplit("/", 1)[-1] == QUEUE]
    if len(live_queues) != int(queue_exists or candidates_applied):
        raise ReleaseError("Queue existence changed; review an updated plan.")
    if target == STAGING:
        if live_queues:
            expected_queue = manifests["queue"]
            # Only the pre-apply inspection accepts the previous, stricter single-dispatch queue.
            if not candidates_applied and live_queues[0].get("rateLimits", {}).get("maxConcurrentDispatches") == 1:
                expected_queue = {**expected_queue, "rateLimits": {**expected_queue["rateLimits"], "maxConcurrentDispatches": 1}}
            verify_queue_limits(live_queues[0], expected_queue)
        site_queues = [row for row in queues if row.get("name", "").rsplit("/", 1)[-1] == SITE_QUEUE]
        if len(site_queues) != int(site_queue_exists or candidates_applied):
            raise ReleaseError("Sites queue existence changed; review an updated plan.")
        if site_queues:
            verify_site_queue(site_queues[0], manifests["site-queue"])
    schedules = json_command(gcloud("scheduler", "jobs", "list", "--location=" + REGION, "--format=json(name,state)", target=target))
    ours = {"nextstop-" + name for name in SCHEDULES}
    if any(row.get("name", "").rsplit("/", 1)[-1] in ours and row.get("state") != "PAUSED" for row in schedules):
        raise ReleaseError("Pause this release's schedules before replacing job definitions.")
    executions = json_command(gcloud("run", "jobs", "executions", "list", "--region=" + REGION, "--format=json(metadata.labels,status)", target=target))
    for row in executions:
        name = row.get("metadata", {}).get("labels", {}).get("run.googleapis.com/job")
        if name in {"nextstop-" + job for job in JOBS} and not row.get("status", {}).get("completionTime"):
            raise ReleaseError("An unfinished maintenance execution must complete before release.")


def verify_receipt(config, receipt, now=None):
    now = now or datetime.now(timezone.utc)
    required = {"release", "image", "commit", "verifiedAt", "apiReady", "authReady", "syntheticSearchPassed",
                "clientIPIsolationPassed", "loggingExclusionVerified", "jobsBudgetVerified", "privateIAMVerified",
                "artifactVerified", "filteredBackupRestorePassed", "liveTaskCompatibilityPassed",
                "xffPrefixResistancePassed", "idleScaleToZeroPassed", "databasePerformancePassed"}
    if not isinstance(receipt, dict) or set(receipt) != required or (receipt["release"], receipt["image"], receipt["commit"]) != (
        release_id(config), config["backendImage"], config["commit"],
    ):
        raise ReleaseError("Verification receipt is not bound to this exact release.")
    try:
        stamp = datetime.fromisoformat(receipt["verifiedAt"].replace("Z", "+00:00"))
        seconds = (now - stamp).total_seconds()
    except (ValueError, TypeError, AttributeError):
        raise ReleaseError("Invalid verification timestamp.") from None
    if not 0 <= seconds <= 3600 or any(receipt[key] is not True for key in required - {"release", "image", "commit", "verifiedAt"}):
        raise ReleaseError("All candidate gates must pass within the last hour.")


def promotion_plan(config):
    # Older gateways use immutable API/auth tags. Private default transitions do
    # not redirect their API calls; shared live-task wire compatibility is a gate.
    target = TARGETS[config["environment"]]
    workers = ("live", "sites") if target == STAGING else ("live",)
    return [gcloud("run", "services", "update-traffic", "nextstop-" + name, "--region=" + REGION,
                   "--to-revisions=nextstop-" + name + "-" + release_id(config) + "=100", target=target)
            for name in (*workers, "broker", "api", "auth", "gateway")]


def finalize_public_gateway(config, *, restored=False):
    import deploy
    import gateway_tags
    import verify
    try:
        gateway_tags.gateway_service(config, STAGING)
        token = verify.identity_provider()
        if restored:
            deploy.retire_after_restoration(config, token, target=STAGING)
        else:
            verify.verify_public(config, token)
            gateway_tags.retire(config, {"nextstop-gateway-" + release_id(config): 100}, target=STAGING)
    except RuntimeError:
        raise ReleaseError("Public gateway finalization failed; verify current traffic before retrying.") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("snapshot", "plan", "apply-definitions", "promote",
                                         "finalize-public", "finalize-restored"))
    parser.add_argument("--project", required=True, choices=(PROJECT,))
    parser.add_argument("--config", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--queue-exists", action="store_true")
    parser.add_argument("--site-queue-exists", action="store_true")
    parser.add_argument("--expected-plan-sha256")
    parser.add_argument("--verification", type=Path)
    args = parser.parse_args()
    try:
        if args.mode == "snapshot":
            print(json.dumps({"retainedTraffic": service_snapshot(current_services())}, indent=2))
            return
        if args.config is None or args.output is None:
            raise ReleaseError("--config and --output are required.")
        config = validate(json.loads(args.config.read_text()))
        if config["project"] != args.project:
            raise ReleaseError("Configuration does not match the explicit project.")
        output = args.output.resolve()
        plan = definitions_plan(config, output, args.queue_exists, site_queue_exists=args.site_queue_exists)
        if args.mode == "plan":
            write_rendered(config, output)
            print(json.dumps(plan, indent=2))
            return
        if args.expected_plan_sha256 != plan["planSha256"]:
            raise ReleaseError("The applied configuration must match the reviewed plan hash.")
        if args.mode in {"finalize-public", "finalize-restored"}:
            finalize_public_gateway(config, restored=args.mode == "finalize-restored")
            return
        preflight(config, args.queue_exists, candidates_applied=args.mode == "promote", site_queue_exists=args.site_queue_exists)
        if args.mode == "apply-definitions":
            write_rendered(config, output)
            commands = plan["commands"]
        else:
            if args.verification is None:
                raise ReleaseError("A local candidate verification receipt is required.")
            verify_receipt(config, json.loads(args.verification.read_text()))
            commands = promotion_plan(config)
        for index, command in enumerate(commands, 1):
            print(json.dumps({"phase": args.mode, "step": index, "state": "starting"}), flush=True)
            run(command, timeout=900)
            print(json.dumps({"phase": args.mode, "step": index, "state": "completed"}), flush=True)
        if args.mode == "promote" and config["retainedTraffic"].get("gateway"):
            finalize_public_gateway(config)
    except (ReleaseError, ConfigurationError, OSError, ValueError, TypeError, KeyError) as error:
        # Known messages are fixed, not provider error text or secret-bearing config.
        message = str(error) if isinstance(error, (ReleaseError, ConfigurationError)) else "Invalid local release input."
        print(json.dumps({"status": "failed", "reason": message}), file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
