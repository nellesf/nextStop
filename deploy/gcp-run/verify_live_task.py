#!/usr/bin/env python3
"""Operator-run staging live-task gate. This deliberately causes one Swiss refresh.

Requires an idle queue, a cold Swiss cache, and root-supplied PG credentials for
the existing local Cloud SQL proxy. Never reads password files, changes IAM,
invokes jobs directly, or prints HTTP payloads, task IDs, routes or credentials.
Queue stats: cloud.google.com/tasks/docs/reference/rest/v2beta3/projects.locations.queues#QueueStats
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from urllib.parse import quote
import uuid

from render import CONNECTION, PROJECT, QUEUE, REGION, ConfigurationError, origin, release_id, validate
from verify import VerificationError, identity_provider, request_json, write_report

QUEUE_PATH = f"projects/{PROJECT}/locations/{REGION}/queues/{QUEUE}"
SOCKET = "/private/tmp/ns-sql/" + CONNECTION
# Only these literal operational messages may reach CLI diagnostics. Transport
# implementations (including injected VerificationError instances) are untrusted.
SAFE_DIAGNOSTICS = frozenset({
    "No eligible public fixture candidate was found.",
    "Required control timestamp is missing.",
    "Synthetic search lacks bounded demand availability candidates.",
    "Availability contract failed.",
    "Availability candidate identity changed.",
    "Availability counts changed the static candidate contract.",
    "Live task completion was not proven within three minutes; queued retries were left intact.",
    "The estimated queue backlog did not settle during passive observation.",
    "Invalid control timestamp.",
    "Only the reviewed staging proxy/database/owner role is supported.",
    "Staging database credentials or proxy port are unavailable.",
    "Read-only Cloud metadata identity is unavailable.",
    "Read-only Cloud metadata query failed.",
    "Stable live task target is not the reviewed candidate release.",
    "Live queue statistics are unavailable or the queue is not running.",
    "Live queue is not isolated for the bounded gate.",
    "Live queue metadata pagination exceeded its four-page bound.",
    "Invalid or repeated live queue page token.",
    "Unexpected task metadata.",
    "Availability observations are not fresh.",
    "Gate requires an idle queue, no lease/cooldown and a cold Swiss cache; no reset was attempted.",
    "Private candidate token mint failed.",
    "German fixture without live IDs unexpectedly requested refresh.",
    "Static searches or the German fixture without live IDs changed live state.",
    "Concurrent refresh was not accepted within one task window.",
    "Live task gate failed without exposing diagnostic payloads.",
    "Release binding or create-only evidence destination failed.",
    "Read-only live control query failed.",
    "Unexpected live control database identity.",
    "Live snapshot metadata is missing.",
    "Invalid live queue statistics.",
    "Candidate readiness or image binding failed.",
    "Synthetic static search failed.",
    "Nonblocking availability request failed or exceeded its bound.",
    "An unexpected task identity was observed for the concurrent requests.",
    "More than one completed dispatch was observed for the concurrent requests.",
    "More than one in-flight dispatch was observed for the concurrent requests.",
    "Concurrent requests caused multiple provider refreshes.",
    "Fresh shared cache did not suppress another enqueue.",
    "Swiss fixture has no known status after refresh.",
    "Final cache read changed the completed live state.",
})
COUNTER_KEYS = frozenset({
    "observedUniqueTaskNames", "unexpectedTaskNameCount", "estimatedPending", "maximumEstimatedPending",
    "completedLastMinute", "maximumCompletedLastMinute", "inFlight", "maximumInFlight",
    "observedProviderAttempts", "newPublications", "elapsedSeconds",
})


def safe_counters(values):
    if type(values) is not dict:
        return {}
    return {key: value for key, value in values.items()
            if (key in COUNTER_KEYS and type(value) is int and 0 <= value <= 1_000_000_000)
            or (key == "expectedTaskSeen" and type(value) is bool)}


class GateFailure(VerificationError):
    def __init__(self, message, counters):
        super().__init__(message if message in SAFE_DIAGNOSTICS
                         else "Live task gate failed without exposing diagnostic payloads.")
        self.counters = safe_counters(counters)


SQL = """
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '500ms';
SELECT json_build_object(
 'database', current_database(), 'role', current_user,
 'now', clock_timestamp(),
 'control', (SELECT json_build_object('lastAttempt',last_attempt_at,'lastSuccess',last_success_at,
   'leaseActive',lease_until IS NOT NULL,'nextAllowed',next_allowed_at)
   FROM nextstop.live_refresh_control WHERE provider_id='ich_tanke_strom'),
 'snapshots', (SELECT json_build_object('active',count(*) FILTER(WHERE status='active'),
   'publishedRecently',count(*) FILTER(WHERE published_at > clock_timestamp()-interval '10 minutes'),
   'publishedAt',max(published_at) FILTER(WHERE status='active'),
   'observedAt',max(observed_at) FILTER(WHERE status='active'),
   'fetchedAt',max(fetched_at) FILTER(WHERE status='active'),
   'records',coalesce(max(record_count) FILTER(WHERE status='active'),0))
   FROM nextstop.availability_snapshots WHERE provider_id='ich_tanke_strom'));
ROLLBACK;
"""


def instant(value):
    if not isinstance(value, str):
        raise VerificationError("Required control timestamp is missing.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError()
        return parsed.timestamp()
    except ValueError:
        raise VerificationError("Invalid control timestamp.") from None


def swiss_fixture_sql(ids, projection_id=None):
    """Return small, unambiguous groups from the fixed 11 kW campus search only."""
    if not isinstance(ids, list) or not 1 <= len(ids) <= 100:
        raise VerificationError("No eligible public fixture candidate was found.")
    # Both the psql and restricted worker adapters execute this inside a read-only
    # transaction. The only interpolated values are canonical UUIDs.
    values = ",".join("'" + str(uuid.UUID(value)) + "'" for value in ids)
    pin = "" if projection_id is None else f"AND projection.id = '{uuid.UUID(projection_id)}'::uuid"
    return f"""
        WITH eligible AS (
          SELECT campus.campus_id, array_agg(point.provider_evse_key) AS keys
          FROM nextstop.charging_campus_park_memberships campus
          JOIN nextstop.projection_versions projection ON projection.id = campus.projection_id
          JOIN nextstop.charging_park_location_memberships park USING (projection_id, park_id)
          JOIN nextstop.normalized_charging_points point USING (projection_id, location_id)
          JOIN nextstop.normalized_charging_locations location USING (projection_id, location_id)
          WHERE projection.status = 'active' AND projection.search_pruned_at IS NULL {pin}
            AND campus.campus_id = ANY(ARRAY[{values}]::uuid[]) AND point.maximum_power_kw >= 11
          GROUP BY campus.campus_id
          HAVING count(*) BETWEEN 2 AND 4 AND count(DISTINCT point.provider_evse_key) = count(*)
            AND bool_and((location.active AND point.provider_id = 'ich_tanke_strom'
              AND point.identity_decision = 'exact' AND point.canonical_evse_identity = point.provider_evse_key
              AND point.provider_evse_key ~ '^[A-Z0-9]{{4,64}}$') IS TRUE)
          ORDER BY count(*), campus.campus_id LIMIT 16
        )
        SELECT json_build_object('database', current_database(), 'role', current_user,
            'keys', coalesce(json_object_agg(campus_id, keys), '{{}}'::json)) AS state FROM eligible"""


class Database:
    def __init__(self, psql, environment=None):
        supplied = os.environ if environment is None else environment
        if (supplied.get("PGHOST"), supplied.get("PGDATABASE"), supplied.get("PGUSER")) != (SOCKET, "nextstop", "nextstop_app"):
            raise VerificationError("Only the reviewed staging proxy/database/owner role is supported.")
        if not supplied.get("PGPASSWORD") or supplied.get("PGPORT", "5432") != "5432":
            raise VerificationError("Staging database credentials or proxy port are unavailable.")
        # Discard ambient libpq target overrides and options, without reading any
        # secret file. The supplied password exists only in child process memory.
        self.environment = {k: v for k, v in supplied.items() if not k.startswith("PG")}
        self.environment.update({k: supplied[k] for k in ("PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD")})
        self.environment.update(PGPORT="5432", PGCONNECT_TIMEOUT="10", PGAPPNAME="nextstop-live-gate",
                                PGOPTIONS="-c default_transaction_read_only=on")
        self.psql = str(psql)

    def read_json(self, sql, *variables):
        try:
            result = subprocess.run([self.psql, "-XqAt", "--no-password", "-v", "ON_ERROR_STOP=1", *variables],
                input=sql, env=self.environment, capture_output=True, text=True, timeout=20)
            if result.returncode or len(result.stdout) > 8192:
                raise VerificationError("Read-only live control query failed.")
            return json.loads(result.stdout)
        except (OSError, ValueError, TypeError, subprocess.TimeoutExpired):
            raise VerificationError("Read-only live control query failed.") from None

    def __call__(self):
        value = self.read_json(SQL)
        if value.get("database") != "nextstop" or value.get("role") != "nextstop_app":
            raise VerificationError("Unexpected live control database identity.")
        instant(value.get("now"))
        if not isinstance(value.get("snapshots"), dict):
            raise VerificationError("Live snapshot metadata is missing.")
        return value

    def campuses_without_live_ids(self, ids):
        # The negative control must have no matchable EVSE. Country alone no
        # longer determines eligibility. Only fixed synthetic search IDs enter.
        return self.read_json("""
            BEGIN READ ONLY;
            SET LOCAL statement_timeout = '5s';
            WITH candidates AS (
              SELECT campus.campus_id
              FROM nextstop.charging_campus_park_memberships campus
              JOIN nextstop.charging_park_location_memberships park USING (projection_id, park_id)
              JOIN nextstop.normalized_charging_points point USING (projection_id, location_id)
              JOIN nextstop.normalized_charging_locations location USING (projection_id, location_id)
              WHERE campus.campus_id = ANY(:'ids'::uuid[])
              GROUP BY campus.campus_id
              HAVING NOT bool_or(location.operator_name IN ('EWE Go GmbH', 'EnBW mobility+ AG und Co.KG', 'IONITY GmbH')
                 OR coalesce(point.provider_id = 'ich_tanke_strom'
                 OR point.canonical_evse_identity LIKE 'DE%', false))
            )
            SELECT coalesce(json_agg(campus_id), '[]'::json) FROM candidates;
            ROLLBACK;
            """, "-v", "ids={" + ",".join(str(uuid.UUID(value)) for value in ids) + "}")

    def swiss_evse_keys(self, ids):
        state = self.read_json("BEGIN READ ONLY; SET LOCAL statement_timeout = '5s';\n"
                               + swiss_fixture_sql(ids) + ";\nROLLBACK;")
        if state.get("database") != "nextstop" or state.get("role") != "nextstop_app":
            raise VerificationError("Unexpected live control database identity.")
        return state["keys"]


class CloudMetadata:
    def __init__(self, config, request=request_json):
        self.config, self.request = config, request
        result = subprocess.run(["gcloud", "auth", "print-access-token", "--quiet", "--verbosity=error"],
                                capture_output=True, text=True, timeout=30)
        token = result.stdout.strip()
        if result.returncode or not re.fullmatch(r"[A-Za-z0-9_.~-]{32,8192}", token):
            raise VerificationError("Read-only Cloud metadata identity is unavailable.")
        self.headers = {"Authorization": "Bearer " + token}

    def get(self, url):
        status, body, _ = self.request(url, "GET", self.headers, timeout=15)
        if status != 200:
            raise VerificationError("Read-only Cloud metadata query failed.")
        return body

    def verify_live_target(self):
        service = self.get(f"https://{REGION}-run.googleapis.com/apis/serving.knative.dev/v1/namespaces/{PROJECT}/services/nextstop-live"
                           "?fields=status(traffic),spec(template(metadata(name),spec(containers(image))))")
        expected = "nextstop-live-" + release_id(self.config)
        traffic = service.get("status", {}).get("traffic", [])
        serving = [row for row in traffic if row.get("percent", 0) > 0]
        template = service.get("spec", {}).get("template", {})
        if (sum(row.get("percent", 0) for row in serving) != 100
                or any(row.get("revisionName") != expected for row in serving)
                or template.get("metadata", {}).get("name") != expected
                or [row.get("image") for row in template.get("spec", {}).get("containers", [])] != [self.config["backendImage"]]):
            raise VerificationError("Stable live task target is not the reviewed candidate release.")

    def __call__(self):
        value = self.get("https://cloudtasks.googleapis.com/v2beta3/" + QUEUE_PATH + "?readMask=state,stats")
        if value.get("state") != "RUNNING" or not isinstance(value.get("stats"), dict):
            raise VerificationError("Live queue statistics are unavailable or the queue is not running.")
        stats = value["stats"]
        result = {}
        for source, destination in (("tasksCount", "estimatedPending"), ("executedLastMinuteCount", "completedLastMinute"),
                                    ("concurrentDispatchesCount", "inFlight")):
            raw = stats.get(source, "0")
            if not re.fullmatch(r"[0-9]{1,9}", str(raw)):
                raise VerificationError("Invalid live queue statistics.")
            result[destination] = int(raw)
        # BASIC response with an explicit field mask cannot retrieve task bodies,
        # authorization headers, routes, or provider response contents.
        base = ("https://cloudtasks.googleapis.com/v2/" + QUEUE_PATH +
                "/tasks?responseView=BASIC&pageSize=10&fields=tasks(name),nextPageToken")
        names, seen_tokens, token = set(), set(), ""
        # ListTasks may return partial or empty pages with a continuation token.
        # Only an empty token ends enumeration. A bounded scan is sufficient for
        # this isolated one-task gate; a larger/unstable queue fails closed.
        for _ in range(4):
            listing = self.get(base + ("&pageToken=" + quote(token, safe="") if token else ""))
            rows = listing.get("tasks", [])
            if not isinstance(rows, list) or len(rows) > 10:
                raise VerificationError("Live queue is not isolated for the bounded gate.")
            page_names = {row.get("name") for row in rows if isinstance(row, dict)}
            if len(page_names) != len(rows) or any(not isinstance(name, str) or not name.startswith(QUEUE_PATH + "/tasks/") for name in page_names):
                raise VerificationError("Unexpected task metadata.")
            names.update(page_names)
            if len(names) > 10:
                raise VerificationError("Live queue is not isolated for the bounded gate.")
            token = listing.get("nextPageToken", "")
            if not isinstance(token, str) or len(token) > 4096 or token in seen_tokens:
                raise VerificationError("Invalid or repeated live queue page token.")
            if not token:
                return {**result, "names": names}
            seen_tokens.add(token)
        raise VerificationError("Live queue metadata pagination exceeded its four-page bound.")


def quiet(queue):
    return not queue["names"] and all(queue[name] == 0 for name in ("estimatedPending", "completedLastMinute", "inFlight"))


def stable_database(first, second):
    return first["control"] == second["control"] and first["snapshots"] == second["snapshots"]


def same_publication(first, current):
    # The SQL count only covers the last ten minutes. Ageing out of that window is
    # expected during passive observation; all durable publication and lease fields must match.
    snapshot = first["snapshots"]
    expected_count = int(instant(current["now"]) - instant(snapshot["publishedAt"]) < 600)
    return stable_database({**first, "snapshots": {**snapshot, "publishedRecently": expected_count}}, current)


def selection(body, swiss, campuses_without_live_ids, swiss_evse_keys):
    candidates = body.get("candidates")
    if not isinstance(candidates, list) or not 1 <= len(candidates) <= 100 or not isinstance(body.get("availabilityContext"), str):
        raise VerificationError("Synthetic search lacks bounded demand availability candidates.")
    ids = [item["id"] for item in candidates]
    scopes = swiss_evse_keys(ids) if swiss else {}
    if not isinstance(scopes, dict) or not set(scopes).issubset(ids):
        raise VerificationError("No eligible public fixture candidate was found.")
    allowed = set(scopes) if swiss else set(campuses_without_live_ids(ids))
    for candidate in candidates:
        if candidate["id"] not in allowed:
            continue
        sources = candidate.get("sources", [])
        operators = candidate.get("operators", [])
        if (any(source.get("id") == "ich_tanke_strom" for source in sources) is swiss
                and 1 <= len(operators) <= 20 and len(set(operators)) == len(operators)
                and all(isinstance(name, str) and 1 <= len(name) <= 200 for name in operators)
                and type(candidate.get("chargingPoints")) is int and candidate["chargingPoints"] > 0):
            uuid.UUID(candidate["id"])
            keys = scopes.get(candidate["id"], [])
            if swiss and (not isinstance(keys, list) or not 2 <= len(keys) <= 4 or len(keys) != candidate["chargingPoints"]
                          or any(not isinstance(key, str) or not re.fullmatch(r"[A-Z0-9]{4,64}", key) for key in keys)
                          or len(set(keys)) != len(keys)):
                continue
            payload = {"context": body["availabilityContext"], "candidates": [{"id": candidate["id"], "operatorNames": operators}]}
            return payload, candidate["chargingPoints"], sorted(keys)
    raise VerificationError("No eligible public fixture candidate was found.")


def validate_availability(body, payload, total, require_known=False):
    values = body.get("candidates")
    if (body.get("context") != payload["context"] or type(body.get("refreshPending")) is not bool
            or not isinstance(values, list) or len(values) != 1):
        raise VerificationError("Availability contract failed.")
    requested = payload["candidates"][0]
    value = values[0]
    if value.get("id") != requested["id"] or value.get("operatorNames") != requested["operatorNames"]:
        raise VerificationError("Availability candidate identity changed.")
    available = value.get("availability", {})
    if (any(type(available.get(name)) is not int or available[name] < 0 for name in ("total", "knownAvailable", "knownUnavailable", "unknown"))
            or available["total"] != total or sum(available[name] for name in ("knownAvailable", "knownUnavailable", "unknown")) != total
            or available.get("complete") is not (available["unknown"] == 0)):
        raise VerificationError("Availability counts changed the static candidate contract.")
    if available["knownAvailable"] + available["knownUnavailable"]:
        age = instant(body.get("generatedAt")) - instant(available.get("observedAt"))
        if not 0 <= age <= 300:
            raise VerificationError("Availability observations are not fresh.")
    elif require_known:
        raise VerificationError("Swiss fixture has no known status after refresh.")
    return body["refreshPending"]


def verify(config, token_provider, database, queue, campuses_without_live_ids, request=request_json, sleep=time.sleep,
           wall=time.time, monotonic=time.monotonic, *, swiss_evse_keys):
    """Two fixed searches, one DE availability, two concurrent CH requests, one final cache read."""
    validate(config)
    started = monotonic()
    counters = {"observedUniqueTaskNames": 0, "unexpectedTaskNameCount": 0, "expectedTaskSeen": False,
                "observedProviderAttempts": 0, "newPublications": 0}
    seen_names, attempts = set(), set()

    def observe_queue(metadata, expected):
        seen_names.update(metadata["names"])
        counters.update(observedUniqueTaskNames=len(seen_names),
                        unexpectedTaskNameCount=len(seen_names - {expected}), expectedTaskSeen=expected in seen_names)
        for key, maximum in (("estimatedPending", "maximumEstimatedPending"),
                             ("completedLastMinute", "maximumCompletedLastMinute"), ("inFlight", "maximumInFlight")):
            counters[key] = metadata[key]
            counters[maximum] = max(counters.get(maximum, 0), metadata[key])

    def require_single_dispatch(metadata, expected):
        if metadata["names"] - {expected}:
            raise VerificationError("An unexpected task identity was observed for the concurrent requests.")
        # tasksCount is an estimate, not evidence of multiple task identities.
        # Keep it for diagnostics and require it to settle to zero at completion.
        if metadata["completedLastMinute"] > 1:
            raise VerificationError("More than one completed dispatch was observed for the concurrent requests.")
        if metadata["inFlight"] > 1:
            raise VerificationError("More than one in-flight dispatch was observed for the concurrent requests.")

    def observe_database(current, original_control):
        current_control = current["control"]
        if current_control is not None and current_control["lastAttempt"] != (original_control or {}).get("lastAttempt"):
            attempts.add(current_control["lastAttempt"])
        counters.update(observedProviderAttempts=len(attempts), newPublications=current["snapshots"]["publishedRecently"])

    try:
        before = database()
        now = instant(before["now"])
        control = before["control"]
        snapshots = before["snapshots"]
        if (not quiet(queue()) or snapshots["publishedRecently"] != 0 or snapshots["active"] > 1
                or (snapshots["observedAt"] is not None and now - instant(snapshots["observedAt"]) < 600)
                or (control is not None and (control["leaseActive"] or instant(control["nextAllowed"]) > now))):
            raise VerificationError("Gate requires an idle queue, no lease/cooldown and a cold Swiss cache; no reset was attempted.")
        tag = "r-" + release_id(config)
        gateway = origin("gateway", tag)
        status, minted, _ = request(origin("broker", tag) + "/token", "POST",
                                   {"Authorization": "Bearer " + token_provider(origin("broker"))})
        token = minted.get("accessToken")
        if status != 200 or minted.get("tokenType") != "Bearer" or not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{32,4096}", token):
            raise VerificationError("Private candidate token mint failed.")
        headers = {"Authorization": "Bearer " + token, "X-Serverless-Authorization": "Bearer " + token_provider(origin("gateway")),
                   "Content-Type": "application/json"}
        for path in ("/ready", "/ready/auth"):
            status, body, _ = request(gateway + path, "GET", headers)
            if status != 200 or body != {"status": "ready", "release": config["backendImage"].split("@", 1)[1]}:
                raise VerificationError("Candidate readiness or image binding failed.")
        selections = []
        for swiss, coordinates in ((False, [[8.68, 50.11], [9.12, 49.9], [9.57, 49.77]]),
                                   (True, [[8.5417, 47.3769], [8.7242, 47.4988], [9.3762, 47.4245]])):
            payload = {"requestId": str(uuid.uuid4()), "route": {"type": "LineString", "coordinates": coordinates},
                       "criteria": {"distanceRangeMeters": {"minimum": 15000, "maximum": 50000}, "minimumChargingPoints": 2, "minimumPowerKW": 11}}
            status, body, _ = request(gateway + "/v1/charging-parks/search", "POST", headers, payload)
            if status != 200:
                raise VerificationError("Synthetic static search failed.")
            selections.append(selection(body, swiss, campuses_without_live_ids, swiss_evse_keys))
        def availability(item, require_known=False):
            payload, total, _ = item
            started = monotonic()
            status, body, _ = request(gateway + "/v1/charging-parks/availability", "POST", headers, payload, timeout=20)
            if status != 200 or monotonic() - started >= 20:
                raise VerificationError("Nonblocking availability request failed or exceeded its bound.")
            return validate_availability(body, payload, total, require_known)
        if availability(selections[0]):
            raise VerificationError("German fixture without live IDs unexpectedly requested refresh.")
        sleep(3)
        if not quiet(queue()) or not stable_database(before, database()):
            raise VerificationError("Static searches or the German fixture without live IDs changed live state.")
        # Keep both enqueue attempts comfortably inside the same deterministic
        # minute window. Never change cache/lease state to force a refresh.
        offset = wall() % 60
        if not 5 <= offset <= 25:
            sleep((65 - offset) if offset > 25 else (5 - offset))
        window = int(wall() // 60)
        scope = "ich_tanke_strom:" + ",".join(selections[1][2])
        task = QUEUE_PATH + "/tasks/" + hashlib.sha256((scope + "\0" + QUEUE_PATH + "\0" + str(window)).encode()).hexdigest()
        started = monotonic()
        barrier = threading.Barrier(2)
        def concurrent():
            barrier.wait(timeout=5)
            return availability(selections[1])
        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(concurrent) for _ in range(2)]
            pending = [future.result(timeout=25) for future in futures]
        if not any(pending) or int(wall() // 60) != window:
            raise VerificationError("Concurrent refresh was not accepted within one task window.")
        cached_state = None
        completed_window_elapsed = False
        actual_verified_at = None
        deadline = started + 180
        while monotonic() < deadline:
            metadata = queue()
            current = database()
            observe_queue(metadata, task)
            observe_database(current, control)
            require_single_dispatch(metadata, task)
            current_control = current["control"]
            if len(attempts) > 1 or current["snapshots"]["publishedRecently"] > 1:
                raise VerificationError("Concurrent requests caused multiple provider refreshes.")
            if cached_state is not None:
                if (not same_publication(cached_state, current) or metadata["names"] or metadata["inFlight"] != 0
                        or (completed_window_elapsed and metadata["completedLastMinute"] != 0)):
                    raise VerificationError("Final cache read changed the completed live state.")
                completed_window_elapsed |= metadata["completedLastMinute"] == 0
                now = monotonic()
                if now >= deadline:
                    break
                if actual_verified_at is None:
                    actual_verified_at = now
                    # Reconciliation of Cloud Tasks' estimated queue depth can take ~30 minutes.
                    # Only database/queue metadata reads follow the actual, three-minute exercise.
                    deadline = now + 35 * 60
                if metadata["estimatedPending"] == 0:
                    break
            elif (current_control is not None and not current_control["leaseActive"] and len(attempts) == 1
                    and current_control["lastSuccess"] is not None
                    and instant(current_control["lastSuccess"]) >= instant(current_control["lastAttempt"])
                    and current["snapshots"]["publishedRecently"] == 1
                    and current["snapshots"]["active"] == 1 and current["snapshots"]["records"] > 0
                    and instant(current["snapshots"]["publishedAt"]) >= instant(current_control["lastAttempt"])
                    and 0 <= instant(current["now"]) - instant(current["snapshots"]["observedAt"]) <= 60
                    and metadata["completedLastMinute"] == 1 and metadata["inFlight"] == 0
                    and not metadata["names"]):
                if availability(selections[1], require_known=True):
                    raise VerificationError("Fresh shared cache did not suppress another enqueue.")
                # The actual task list and dispatch history establish when to read the fresh cache.
                # Cloud Tasks may update its estimated backlog later. Continue checking for real work
                # and require a separately observed zero before reporting success.
                cached_state = current
                estimate_at_cache_read = metadata["estimatedPending"]
                sleep(3)
                continue
            sleep(15 if actual_verified_at is not None else 5)
        if actual_verified_at is None:
            raise VerificationError("Live task completion was not proven within three minutes; queued retries were left intact.")
        if metadata["estimatedPending"] != 0 or monotonic() >= deadline:
            raise VerificationError("The estimated queue backlog did not settle during passive observation.")
        return {"release": release_id(config), "image": config["backendImage"], "commit": config["commit"],
                "verifiedAt": datetime.fromtimestamp(wall(), timezone.utc).isoformat(), "liveTaskCompatibilityPassed": True,
                "searchRequests": 2, "availabilityRequests": 4, "concurrentSwissRequests": 2,
                "observedCompletedDispatches": 1, "observedProviderAttempts": 1, "newPublications": 1,
                "observedUniqueTaskNames": len(seen_names), "expectedTaskSeen": task in seen_names,
                "deTaskCount": 0, "leaseReleased": True, "freshCacheReused": True,
                "estimatedPendingAtCacheRead": estimate_at_cache_read, "finalEstimatedPending": metadata["estimatedPending"],
                "actualVerificationSeconds": int(actual_verified_at - started), "passiveObservationSeconds": int(monotonic() - actual_verified_at),
                "maximumEstimatedPending": counters["maximumEstimatedPending"],
                "lastAttemptAt": current_control["lastAttempt"], "lastSuccessAt": current_control["lastSuccess"],
                "publishedAt": current["snapshots"]["publishedAt"], "providerObservedAt": current["snapshots"]["observedAt"]}
    except VerificationError as error:
        counters["elapsedSeconds"] = int(max(0, monotonic() - started))
        raise GateFailure(str(error), counters) from None
    except Exception:
        counters["elapsedSeconds"] = int(max(0, monotonic() - started))
        raise GateFailure("Live task gate failed without exposing diagnostic payloads.", counters) from None


def failure_report(error):
    message = str(error) if isinstance(error, VerificationError) else ""
    return {"status": "failed",
            "reason": "Live task gate did not pass; no success evidence written. Any accepted task remains under its bounded queue retry policy.",
            "fixedDiagnostic": message if message in SAFE_DIAGNOSTICS else "Live task gate failed without exposing diagnostic payloads.",
            **({"counters": safe_counters(error.counters)} if isinstance(error, GateFailure) else {})}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--expected-release", required=True)
    parser.add_argument("--psql", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--impersonate-service-account")
    args = parser.parse_args()
    try:
        config = validate(json.loads(args.config.read_text()))
        if release_id(config) != args.expected_release or args.output.exists():
            raise VerificationError("Release binding or create-only evidence destination failed.")
        database = Database(args.psql)
        metadata = CloudMetadata(config)
        metadata.verify_live_target()
        report = verify(config, identity_provider(args.impersonate_service_account), database, metadata,
                        database.campuses_without_live_ids, swiss_evse_keys=database.swiss_evse_keys)
        write_report(args.output, report)
        print(json.dumps(report, sort_keys=True))
    except Exception as error:
        print(json.dumps(failure_report(error), sort_keys=True), file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
