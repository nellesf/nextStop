# Isolated staging on Cloud Run and Cloud SQL

The owner selected Cloud SQL for the staging migration on 2026-10-04. This folder
contains local render/release controls, database transfer helpers and a reviewable
cost model. It is not evidence that a cloud deployment or migration has completed.
Production continues to use the existing VM, database and protected release path.
The staging CLI selects only staging. Production has a separate protected entry point described below.

The fixed target is project `nextstop-tech-testing` (`353471052580`), region
`europe-west1`, PostgreSQL17 Enterprise `db-g1-small`, zonal, 50GiB SSD, instance
`nextstop-staging`. The Cloud SQL connection name is
`nextstop-tech-testing:europe-west1:nextstop-staging`. The database stays running;
the application services scale to zero between requests. G1-small capacity and a
full shadow import must be measured before accepting the migration.

## Manual feature testing on Staging

Use this procedure for an unfinished feature on the existing
`nextstop-tech-testing` deployment. The owner approved it on 2026-12-19 in
[ADR 0020](../../docs/adr/0020-cloud-run-cloud-sql-staging.md#manual-feature-testing-and-pre-merge-acceptance).
It applies to simulator and device testing, including additive schema changes.

1. Identify the changed components and the requested test. Reuse an existing
   deployment if it already runs the required code and configuration. An app
   change alone does not require a backend release.
2. For a deployment, verify the Staging target, branch commit, immutable image
   and configuration. Keep a working rollback revision. Preserve IAM,
   authentication, privacy, logging exclusions and resource limits. Avoid
   concurrent releases. Pause affected schedules before replacing jobs and
   restore their previous states after verification.
3. Apply only required compatible migrations and grants. Check compatibility
   at changed service or task boundaries before routing traffic. Rebuild data
   only when needed for the change or requested test. Keep the prior usable
   projection. Preserve regular schedules, retention rules and import budgets.
4. Verify readiness, authentication, database access and the changed path
   with a representative request. Confirm the serving revision and run the
   requested functional tests. Restore the prior service if activation fails.
5. Record the commit, image, target, time, actual results and outstanding
   checks in a separate development record. Distinguish failures, deferred
   checks and interrupted runs. Never submit that record as release evidence.

Defer the remaining acceptance work, including ad hoc backup jobs, temporary
restore infrastructure, idle waits, full performance runs, extra import
exercises and ingress probes. Run one during development only when needed
for the specific change or explicitly requested. There is no per-build
exception request. Keep the standard procedures for initial commissioning,
data transfers, destructive operations, CI and production.

### Required before merging into main

Run the full applicable suite on the final feature candidate **before** the
merge. The automated Staging release triggered by a successful `main` build
runs later. Record evidence against the exact candidate and review deferred
items from all iterations.

- Run the repository's complete applicable build and test suites, including
  real PostGIS integration, app and simulator regressions, and provider checks.
- Verify image provenance and scans, configuration, migration and grant
  checks, private IAM, logging exclusions, scheduler budgets, rollback,
  authentication, public and private readiness and functional search.
- Exercise live tasks and queue compatibility, database performance and
  simultaneous scale-to-zero. Run the forwarded-prefix throttling test and
  the two-client isolation test on the final candidate.
- Create and verify a filtered backup, restore it in isolation, verify the
  populated data, exclusions and grants, then confirm cleanup.
- Resolve failures and rerun checks affected by changes. Missing, skipped,
  interrupted or substituted results leave the merge blocked. Merge only on
  explicit owner instruction. Preserve the trusted-main release process and
  separate production authorization.

## Runtime and identity boundaries

| Service | Entry point | Identity | Secrets / database access |
| --- | --- | --- | --- |
| `nextstop-gateway` | `dist/src/gateway-server.js` | `nextstop-run-gateway` | None; invokes only API and auth |
| `nextstop-api` | `dist/src/server.js` | `nextstop-run-api` | Read-only search DSN, restricted support DSN, snapshot and access-token keys |
| `nextstop-auth` | `dist/src/auth-server.js` | `nextstop-run-auth` | Auth DSN and access-token key |
| `nextstop-live` | `dist/src/live-refresh-server.js` | `nextstop-run-live` | Worker DSN, up to two concurrent provider tasks on staging |
| `nextstop-sites` | `dist/src/live-refresh-server.js` | `nextstop-run-live` by default, `nextstop-run-sites` for the [OpenAI pilot](#optional-openai-pilot-on-staging) | Worker DSN, up to two concurrent targeted site tasks on staging. Only the pilot identity receives the OpenAI key |
| `nextstop-broker` | `dist/src/simulator-token-server.js` | `nextstop-run-broker` | Access-token key only; no database |

All identities are service accounts in the isolated staging project. Each service
uses one vCPU, port 8080, request-based CPU and zero to one instance.
The live worker has 1 GiB of memory for the German catalogue and database publication.
The other services have 512 MiB each. The live worker shares a two-connection
publication pool and a single control connection between provider tasks.
Readiness is tested explicitly; platform probes use `/health` and do not poll the
database. Cloud Run supplies `PORT`; the image binds `0.0.0.0`.

Only the gateway becomes public. API, auth, live, sites and broker retain Cloud Run IAM
authentication even though ingress allows Google service-to-service requests.
Gateway credentials have `run.invoker` on API/auth and no Secret Manager or SQL
access. The trusted broker caller can invoke only the private broker. The task
identity `nextstop-run-tasks` can invoke the two private refresh services.
The API can enqueue on their respective queues and act as that task identity.
Scope each grant to the individual resource. Keep secrets restricted to the required roles.

The gateway exposes a fixed path set, never `/token`, and forwards an IAM token in
`X-Serverless-Authorization` while retaining the app's own authorization header.
Its client-IP limiter accepts the Cloud Run ingress peer information only. The
live ingress spoof/isolation test is a pre-merge and release gate. A unit test alone does not
establish the platform's forwarding behavior. No raw request URLs, client IPs,
tokens or payloads belong in application diagnostics.

Admission also has per-process budgets shared across source IPs: API120/minute
(burst20), auth60/minute (burst10), reports12/minute (burst3), and invalid
requests60/minute (burst10). The exact bodyless `/health` request always returns
its small constant response without database or upstream work. Public traffic
must not exhaust a budget and cause platform liveness probes to restart healthy
instances; malformed health requests still use the invalid-request budget.
These limits run before body parsing; unsupported paths, methods and malformed
URLs do not bypass admission. Headers are limited to16KiB/64fields and URLs to256
characters. The IP table is bounded, and rejected requests do not extend an
entry's retention. All limits are in memory and reset on instance restart; they
are not a distributed attack shield or a guaranteed spending cap.

Release preflight checks Cloud SQL connector enforcement, trusted-client TLS,
absence of authorized client networks, fixed storage and the reviewed SQL log
redaction flags. Before the first public gateway grant, remove obsolete gateway
revision tags so that older gateway implementations are not exposed through
their tag URLs. Retain the private API/auth revisions needed for recovery.

Before granting public invocation or sending any test request, install the exact
`logging-exclusion.json` filter on the `_Default` log sink. It excludes the raw
Cloud Run request log for all six staging services. The release preflight checks that the
exclusion is enabled. Queue request logging also remains disabled. Do not use
temporary public access to debug a private service.

The selected project provides its own stable native gateway in Belgium. Confirm the matching deterministic service URL in the deployed gateway annotation `run.googleapis.com/urls`. Verify readiness, expected digest and authenticated search there before finalizing a release. [ADR 0021](../../docs/adr/0021-native-cloud-run-production-and-staging.md) records both exact endpoints, client bindings and the retained VM return path.

## Maintenance and backup jobs

| Job | Identity | Schedule (UTC) | Limits |
| --- | --- | --- | --- |
| `nextstop-monthly` | `nextstop-run-worker` | Daily02:00 due check | 2vCPU/8GiB; 8h work plus30s shutdown; no platform retries |
| `nextstop-cleanup` | `nextstop-run-worker` | Hourly | 1vCPU/512MiB; 300s work plus30s shutdown; no retries |
| `nextstop-report-purge` | `nextstop-run-support` | Hourly | 1vCPU/512MiB; 120s work plus30s shutdown; no retries |
| `nextstop-backup` | `nextstop-run-backup` | Daily03:00 | 1vCPU/512MiB; 3600s total; no retries |
| `nextstop-migrate` | `nextstop-run-migrator` | Explicit release step only | 1vCPU/512MiB; 900s; no retries; expand-only migrations then verified object grants |

Monthly scheduling is persisted in the database. A daily invocation performs
heavy work only when due and outside the24h failure cooldown. The shared monthly
budget allows at most three whole heavy attempts for charging and food together,
each at most8h. Charging precedes food; the job does not perform periodic Swiss
live refreshes. One DB session lock serializes monthly work. GCS cache files are
public provider downloads, with generation-pinned reads and bounded object
validation. Use a dedicated cache bucket with uniform access, public access
prevention, no versioning/soft delete, and a finite lifecycle such as90days. This
can cause an occasional safe redownload for objects unchanged beyond90days.
If the OpenAI pilot is active, scope expiry to the download prefixes so it
cannot remove budget reservations.

The private `nextstop-live` queue permits two concurrent dispatches on staging
and one on production. Both retain a rate of 0.1 dispatches per second. The
Eco-Movement task can run for nine minutes to read its German catalogue.
Other providers retain their five-minute task deadlines. On staging one worker
handles both tasks. It serializes MobiData page transfers in arrival order
through body completion or cancellation and shares HTTP 429 backoff and
`Retry-After` across providers. Mobilithek fallback downloads have their own
single slot. Each provider still needs its database lease. The slots and
cooldowns are process-local. Switch live revisions with the queue idle.
Before promotion the preflight checks the live queue, both instance caps and
the candidate worker limits. Only the pre-apply inspection accepts the older
single-dispatch staging queue.
After migration 0032 the staging API routes German, ViaFrei and Swiss status requests to the independent `nextstop-sites`
queue using `SITE_REFRESH_TASK_QUEUE` and `SITE_REFRESH_TASK_TARGET`. Its worker
accepts only site tasks (`LIVE_REFRESH_SCOPE=sites`). It uses its own stable
service origin as the OIDC audience and its own queue in `LIVE_REFRESH_TASK_QUEUE`.
The queue and worker each admit at most two concurrent tasks, with a dispatch
rate of 0.2 per second. Both queues permit three attempts with 660 seconds
between retries and disabled task logging. Existing live jobs, including older
ViaFrei tasks, drain through the original handler. Idle searches start no imports.
Production retains its single queue and five services.

Apply migrations through 0033 and grants before enabling the new API. Only the
worker may read and write verified public site bindings at runtime. The backup
role can read them for transfer. The site worker
must accept the new task schema before switching API traffic. Check two
polls with the same signed context, then a different context for the same
site within one minute. Require one successful provider read per search
and no new national publication. Check that polling does not trigger an
extra read. On a transfer timeout, allow a single retry of the affected
step under the same task key. Restore the verified bindings with their data and
confirm that the site reply table is empty during full pre-merge acceptance.
Roll back API traffic before draining and rolling back site tasks.

Expired availability retention runs in the existing hourly cleanup job, outside
the live task's publication/acknowledgement path. It visits at most 64 expired
snapshot targets within 120 seconds, with bounded child-row deletions that can
continue on a later run. The job then performs at most 32 batches of 1000 retired
search rows. Active and building snapshots are retained. The hourly cadence can
keep pace with up to 60 demand refreshes per hour only when measured deletion
throughput is sufficient; 64 targets is a work bound, not a guaranteed completion
count. Monitor backlog and elapsed time. No additional service or job is created.

The backup job uses a separate read-only role, Cloud SQL socket and its own bucket.
It streams a PG17 custom archive directly to GCS. The report table is excluded from
the data archive; separately captured catalog-only report DDL permits recreation
without granting the backup role access to report values. Auth records remain
private recovery data. Receipt/checksums bind both objects to exact generations.
Restore rehearsals must use a private isolated recovery database, never ordinary
staging seeded with production private data. Backup access/retention and a real
restore rehearsal are commissioning and pre-merge gates. Managed full backups and PITR remain off
because they would retain report data contrary to the existing policy.

The maintenance program is `node dist/src/jobs/maintenance-job.js` with
`MAINTENANCE_JOB_MODE=monthly-import|cleanup|report-purge`; backup uses
`node dist/src/jobs/database-backup.js`. Scheduler invokes the Jobs API using
OAuth as `nextstop-run-scheduler` with scoped `run.jobs.run` permissions. It cannot
override job secrets or arguments. Definitions have one task and parallelism1;
this does not by itself prevent two manual executions, so do not overlap manual
backup/recovery runs. Release preflight refuses an unfinished job execution.

Scheduler JSON files are request templates, not applied by the release helper.
Cloud Scheduler `state` is output-only and a newly created schedule is enabled.
Create schedules only after commissioning gates pass, or immediately pause them during an
explicit operator setup. Never assume a `state: PAUSED` field in create JSON keeps
a new schedule dormant. Existing schedules must be paused before job definitions
are replaced, then explicitly resumed after the verified release.

For initial commissioning, run `python3 deploy/gcp-run/commission_schedulers.py
--config /private/tmp/staging-config.json --expected-release REVIEWED_RELEASE_ID`
to inspect the local plan; it makes no cloud calls. Add `--apply` only during UTC
minutes10–49, away from the four minute-zero schedules. The helper creates only
missing definitions, immediately pauses each new job, and verifies all four end
in `PAUSED` with the exact schedule, invocation identity, body and retry policy.
Existing jobs must already match and be paused; differences stop commissioning.
Creation briefly enables a job because Scheduler has no atomic paused-create
operation. SIGINT/SIGTERM finish the current bounded pause verification before
aborting. If pause confirmation fails, stop and inspect the four jobs before
retrying. This helper never resumes or executes a job; activation remains a
separate operator action after the commissioning gates pass.

## Local configuration and reviewed release

Use the same immutable backend image for every service and job. Only the existing
registry `europe-west3-docker.pkg.dev/nextstop-tech-staging/nextstop/backend` is
accepted. Verify the registry manifest/config hashes, `linux/amd64` platform and
OCI source revision against the complete source commit before applying. A receipt
is a record of performed checks, not an image-verification mechanism by itself.

The default config schema is exact. Staging also accepts the optional
[`openaiResearch` object](#optional-openai-pilot-on-staging).

```json
{
  "environment": "staging",
  "project": "nextstop-tech-testing",
  "region": "europe-west1",
  "backendImage": "europe-west3-docker.pkg.dev/nextstop-tech-staging/nextstop/backend@sha256:REPLACE_WITH_VERIFIED_DIGEST",
  "commit": "REPLACE_WITH_COMPLETE_VERIFIED_COMMIT",
  "cloudSqlConnectionName": "nextstop-tech-testing:europe-west1:nextstop-staging",
  "cacheBucket": "nextstop-tech-testing-download-cache",
  "backupBucket": "nextstop-tech-testing-backups",
  "appAttestAppId": "REPLACE_WITH_EXACT_TEAM_AND_BUNDLE_ID",
  "secretVersions": {
    "api-database-url": "1",
    "auth-database-url": "1",
    "support-database-url": "1",
    "worker-database-url": "1",
    "migrator-database-url": "1",
    "backup-database-url": "1",
    "snapshot-signing-key": "1",
    "access-token-signing-key": "1"
  },
  "retainedTraffic": {},
  "acceptanceEvidence": {
    "object": "operations/evidence/REPLACE_WITH_SHA256.json",
    "generation": "REPLACE_WITH_NUMERIC_GENERATION",
    "sha256": "REPLACE_WITH_SHA256"
  }
}
```

Bucket names in the example must match the actual isolated resources. Secret
references become `nextstop-staging-<name>` at the numeric version; `latest` and
secret values are rejected. DSNs use the role's password and
`postgresql://ROLE:PASSWORD@localhost/nextstop`, without query, fragment or port.
`DATABASE_TRANSPORT=cloud-sql-socket` replaces localhost with the fixed
`/cloudsql/<connection>` path. See the database bootstrap/roles/transfer files for
restricted ownership, required PostGIS/btree_gist extensions and restore order.

### Optional OpenAI pilot on Staging

The pilot is off by default. Production rejects this option.
Enabling it selects [hosted-only research](../../docs/adr/0022-german-live-and-park-availability.md#hosted-only-staging-searches)
for the seven approved brands and disables every other live search source. For a manual
test add one top-level field to the private Staging release config. Leave the
tracked environment config and its `secretVersions` map unchanged.

```json
{
  "openaiResearch": {"secretVersion": "1", "callLimit": 5, "budgetId": "test-2026-12"}
}
```

Pin a positive numeric secret version as a string of up to nine digits.
`callLimit` is a cumulative automation limit from 1 to 500. The budget ID starts with a lowercase
letter or digit and contains up to 48 lowercase letters, digits or hyphens.
These settings are bound to the release. A new budget ID starts a separate
allowance. Preserve the ID across deployments and key rotations.
When 160 reservations are spent, raising the limit to 500 with the same ID
permits at most 340 more calls, including any failed attempts.
Each reservation consumes a slot even if the request fails. Multiple web
searches may be billed within one request. The limit counts requests and
cannot guarantee a dollar ceiling. Check the project's usage during the test.

The optional boolean `openaiResearch.deviceReviews` defaults to false. Enable
it only for the owner's internal Staging tests. Manual reviews then use the
same key without consuming automation slots, including at the ceiling.
Verify `NEXTSTOP_STAGING_DEVICE_REVIEWS=true` on auth, API and sites only.
Deploy the compatible site worker first, then route the gateway to the
matching API and auth revisions together. Retain the old pair for rollback.
Existing device tokens remain metered until refreshed (within 15 minutes
or after relaunch). An older API rejects the new token type during rollback,
so clients must be able to refresh after a 401. Keep automation metered as
described in the [replay guide](../../docs/operations/historical-availability.md).

Provision prerequisites separately in `nextstop-tech-testing` before activation.

1. Create a dedicated `nextstop-run-sites` service account. Give the Staging
   deploy identity `roles/iam.serviceAccountUser` on this account. Grant the
   account `roles/cloudsql.client` for the Staging connection and
   `roles/secretmanager.secretAccessor` on the two secrets
   `nextstop-staging-worker-database-url` and `nextstop-staging-openai-api-key`.
   Keep the existing worker database role and socket. Store a dedicated project
   key in Secret Manager through a secure input channel. Keep it out of release
   files, command lines, logs, app bundles and support records. Deny access
   to the key for the general live worker, API and gateway.
2. Verify uniform access and public access prevention on the fixed private
   `cacheBucket` named `nextstop-tech-testing-download-cache`.
   Grant the sites identity `roles/storage.objectCreator` on
   this bucket with the IAM condition
   `resource.name.startsWith("projects/_/buckets/nextstop-tech-testing-download-cache/objects/openai-research-budget/")`.
   The worker creates `openai-research-budget/<budgetId>/<slot>.json` with
   `ifGenerationMatch=0` for slots numbered 1 through `callLimit`.
   Keep the prefix outside download cleanup and
   expiry rules and verify that runtime identities cannot delete or replace
   reservations. Keep budget objects free of search inputs and responses.
   At deployment, use the existing operator account to verify the contiguous
   sequence of reservations starting at 1 for the same bucket and budget ID.
   Set the optional `openaiResearch.reservedThrough` to the last verified
   number to avoid replaying those writes during cold starts. Omit it for a
   new budget. Stop on gaps or unexpected objects. Only the sites worker
   receives `NEXTSTOP_OPENAI_RESERVED_THROUGH`. Every new automated call needs
   a successful conditional write within the original limit. The worker
   needs no additional read or list permissions.
3. Keep the existing private service and queue bindings. The API enqueues
   tasks and `nextstop-run-tasks` invokes the sites worker. Inspect the plan
   for `NEXTSTOP_OPENAI_RESEARCH=true` on API and sites alone. Only sites
   receives `NEXTSTOP_OPENAI_CALL_LIMIT`, `NEXTSTOP_OPENAI_BUDGET_ID`,
   `NEXTSTOP_OPENAI_BUDGET_BUCKET` and the pinned `OPENAI_API_KEY` reference.
   Verify the worker identity, key version and bucket permissions before
   switching traffic. Keep request and response data out of diagnostics.
4. Follow the [manual feature procedure](#manual-feature-testing-on-staging).
   Drain affected queues before changing workers. Verify a representative
   search and its budget decision. To stop the pilot, restore the previous
   API, auth, gateway and worker revisions with compatible queues, or release with
   `openaiResearch` omitted. Verify that pilot revisions can no longer receive
   tasks, disable the pilot key and preserve the reservations for that budget.

### Rendering and applying the plan

The following commands run from the repository root. Use a private local config
file and output directory. `plan` and `render.py` perform no cloud calls;
`snapshot` is read-only:

```bash
python3 deploy/gcp-run/release.py snapshot --project nextstop-tech-testing
python3 deploy/gcp-run/release.py plan --project nextstop-tech-testing \
  --config /private/tmp/staging-config.json --output /private/tmp/staging-release
```

Copy the fresh resolved `retainedTraffic` snapshot into the config. Add
`--queue-exists` for an existing live queue and `--site-queue-exists` for an
existing sites queue. Keep those same flags for the entire reviewed plan,
including promotion after a new queue was created. Inspect
the plan, rendered IAM/secret references and image proof. The rendered release ID
binds image, commit, configuration and secret versions; traffic history does not
change that ID. Before replacing the gateway, the controller reads its desired and observed routes
again and requires both to match the reviewed snapshot. A regional Cloud Run v1
replacement carries that exact resource version, so a concurrently retired URL
cannot be reintroduced by a stale manifest. First commissioning uses create-only.
Existing tagged revisions are preserved, with the candidate tag
receiving0% while the old revision keeps its allocation. First-created services
have100% of their own traffic but remain private until the separate IAM step.

After prerequisite resources/roles, filtered public seed, compatible migration,
log exclusion and private IAM have been verified, apply the reviewed hash:

```bash
python3 deploy/gcp-run/release.py apply-definitions --project nextstop-tech-testing \
  --config /private/tmp/staging-config.json --output /private/tmp/staging-release \
  --expected-plan-sha256 REVIEWED_PLAN_HASH
```

This creates/updates only the queues and service/job definitions. It performs no
IAM, secret, bucket, database, DNS, scheduler activation, job execution or existing
gateway traffic switch. It checks project number, exact SQL sizing/backup policy,
fresh retained traffic, private-service IAM and logging before mutations.

Test the tagged candidate path while preserving the current gateway's API/auth
targets. The gateway uses the candidate's immutable API/auth tag URLs and the
untagged service URLs as IAM audiences. Google documents both the deterministic
tag URL format and untagged audience requirement. Both task targets use their
stable private service URLs. Verify compatibility when task contracts change
and during full acceptance.

### First staging rollout of the sites worker

1. Use `--queue-exists` alone when only `nextstop-live` exists. Install the
   expanded staging request exclusion from the rendered `logging-exclusion.json`
   on the `_Default` sink before preflight. Preserve all unrelated exclusions.
2. After applying the definitions, grant the two resource-level bindings below
   before sending any site request. Retain the API's existing permission to act
   as the task identity and the live worker's SQL and worker-secret access.

```bash
gcloud tasks queues add-iam-policy-binding nextstop-sites \
  --project=nextstop-tech-testing --location=europe-west1 \
  --member=serviceAccount:nextstop-run-api@nextstop-tech-testing.iam.gserviceaccount.com \
  --role=roles/cloudtasks.enqueuer
gcloud run services add-iam-policy-binding nextstop-sites \
  --project=nextstop-tech-testing --region=europe-west1 \
  --member=serviceAccount:nextstop-run-tasks@nextstop-tech-testing.iam.gserviceaccount.com \
  --role=roles/run.invoker
```

3. Verify both private workers and the new queue in the candidate preflight.
   The first sites revision serves its private URL immediately. For later
   releases verify the tested revision at the stable worker URL during the
   compatibility check, then restore its prior allocation before promotion.
   Exercise an authenticated cold ViaFrei lookup while a catalogue task runs.
   Check for a single site refresh, a usable count in the same search and a
   cache hit on repeat. Keep the existing Swiss live-task check separate.
   Include all six services in the scale-to-zero check.
4. On rollback restore the previous gateway first. The first rollout has no
   previous sites revision. Leave it private to drain accepted jobs while
   the previous API uses only `nextstop-live`. Later rollbacks restore both
   worker allocations. Never purge either queue during a release.

### Full release evidence

Create a local verification JSON containing exactly `release`, `image`, `commit`,
`verifiedAt` (timezone-qualified ISO UTC), plus these booleans set true only after
the checks actually pass: `apiReady`, `authReady`, `syntheticSearchPassed`,
`clientIPIsolationPassed`, `loggingExclusionVerified`, `jobsBudgetVerified`,
`privateIAMVerified`, `artifactVerified`, `filteredBackupRestorePassed`, and
`liveTaskCompatibilityPassed`, `xffPrefixResistancePassed`,
`idleScaleToZeroPassed`, `databasePerformancePassed`. Keep request bodies, tokens and private backup
identifiers out of this evidence file and CI output.

### Historical manual Staging checks

The [manual feature testing procedure](#manual-feature-testing-on-staging)
supersedes the former test exceptions for ongoing work. Earlier results below
describe only the named builds.

On 2026-12-18 Staging release `0258f9cf375f` deployed `4ef6b4451eda`.
The private sites service processed JET while chargecloud imported 26,361
observations. The database timestamps confirmed overlap. The queue sampler
missed it. The JET response carried an older source timestamp. The separate
Eco-Movement import entered normal retry. Authentication and the public test
search passed. The previous schedules stayed paused. The filtered backup
receipt passed, restore, idle and forwarded-prefix tests were skipped and
client isolation was carried by verified equivalence. The Swiss publication
test failed after retirement of the OICP feed. The owner explicitly allowed
this failure for this German test release alone.

On 2026-12-09 Staging candidate `1975b9690930` tested the Eco-Movement delta lookup from `cd6794a0c361`. The isolated writer published all 1,000 public sample records correctly. Three attempts on the candidate received HTTP 503. A source probe returned HTTP 429. The candidate stayed at zero traffic and `a15db60d8bba` continued serving the iPhone app. The release-specific controller `8a40f0ee3936` has been retired.

On 2026-12-09 Staging candidate `a40471fd457c` was held during release validation. All five services continued to serve `a15db60d8bba` at the traffic check. The temporary controller `81d622314945` was retired.

On 2026-12-09 Staging release `fb690f4c1d80` deployed `ec348bcb116d`. Signed searches verified six Pfalzwerke outlets in Ingolstadt at all three minimum powers (150, 300 and 400 kW), the Circle K site in Saarbrücken at 300 kW and the EWE Go sites in Hamburg, Lauingen and Albstadt at 150 kW. The standing manual iPhone test conditions applied. The release-specific controller `35b56b385000` has been retired.

On 2026-12-09 Staging release `712c905769d0` deployed `a89e284fc5e1`. Public staging searches verified the operator-specific inventory and availability examples recorded in the attached release evidence. The standing manual iPhone test conditions applied. The release-specific controller `2f2f1fde05e8` has been retired.

On 2026-12-09 Staging release `3860df9f7247` deployed `19ac5acd0070`. Signed candidate searches verified the operator inventory and availability examples. The stable gateway subsequently confirmed both Ingolstadt operators. One later Fürstenwalde request returned unknown for the 300 kW group while the whole-site report remained present. The standing manual iPhone test conditions applied. The release-specific controller `f72a7a6686ec` has been retired.

On 2026-12-09 Staging release `2268a8fb491b` deployed `6ec7e28164ac`. Signed availability requests then returned HTTP 503. All eleven cases reproduced PostgreSQL 42501 for the API role on the quarantine table. The gateway-first rollback restored release `b080f1ae7c84` across all five services. The active static projection and its third December import remain in place. The release-specific controller `1116bc891bf7` has been retired.

On 2026-12-09 Staging release `b080f1ae7c84` deployed `1079c075ac8e`. Public staging searches verified the operator-specific inventory and availability examples recorded in the attached release evidence. The standing manual iPhone test conditions applied. The release-specific controller `80e2f472f0e1` has been retired.

On 2026-12-09 Staging release `989b5588333a` deployed `dab31576d0a2` using the static search inventory verified under `a40471fd457c`. Signed Staging searches returned a known status for all six IONITY EVSEs in Friedberg, all six IONITY EVSEs in Augsburg and all four Fastned EVSEs in Friedberg. A national Eco-Movement refresh recovered the source cursor after the result set changed during pagination. The next regular delta import published successfully using the database index. The standing manual iPhone test conditions applied. The release-specific controller `acfeba2f0b7b` has been retired.

On 2026-12-09 Staging release `a15db60d8bba` deployed `bbbf1fcecaad` for the Circle K, E.ON and JET iPhone test. The operator recorded the skipped throttling test and verified the historical isolation result against the deployed gateway. The schema 25 restore passed in an isolated database. The release-specific controller `181976228031` has been retired.

On 2026-12-09 staging release `a59a09d4a3b7` used the single-release controller `51802f6fcb685c3b709db0696f390b181492b75d`. The owner accepted the original client-isolation test after its independent verification against the deployed gateway configuration and recorded the forwarded-prefix test as skipped. The corrected national inventory and original observation timestamps were verified in Staging before its traffic change. The temporary controller has been retired.

Staging candidate `f769d8eb60f1` used operator commit `4c7d8152626f88e66fcb5db1b2fd006dc6ae4a9a` on 2026-12-08. The owner accepted the original client-isolation test after verification of the deployed gateway configuration and recorded the forwarded-prefix test as skipped. A mixed-version refresh removed German EVSE bindings during acceptance. The candidate was never promoted and its single-release controller has been retired.

On 2026-12-07 the owner approved staging release `ccdd718fcfbe` for the
physical iPhone test with the forwarded-prefix test recorded as skipped. The
operator used commit `5d4519f` and verified API readiness, auth readiness and
the authenticated search. Production promotion still requires a full staging
verification.

On 2026-12-07 the owner approved staging release `1b574bb3f0fc` for the physical iPhone test. Operator commit `01d19688345c0e7aaae95c5b5d6ee008416cdeac` recorded the forwarded-prefix test as skipped and verified the remaining release gates. The time-bound controller has been retired.

On 2026-12-08 the owner approved staging release `836e27b49552` for the physical iPhone test. Operator commit `b8b01e2eef094343b5202e7ca774088e15a2f5e7` recorded the forwarded-prefix test as skipped and verified the other twelve gates. The stable gateway serves feature commit `41dc186c152ac1ec2e730ede3391c11649ca09ac` as of this rollout. The time-bound controller has been retired.

```bash
python3 deploy/gcp-run/release.py promote --project nextstop-tech-testing \
  --config /private/tmp/staging-config.json --output /private/tmp/staging-release \
  --expected-plan-sha256 REVIEWED_PLAN_HASH --verification /private/tmp/staging-verification.json
```

Promotion requires evidence from the last hour and re-reads actual candidate
readiness, digest, identity, command and pinned environment. It expects the
post-apply candidate tags and queue to exist. Private defaults change first;
gateway traffic changes last. Older gateways keep their tagged API/auth targets.
On an existing staging gateway, manual `promote` also verifies readiness and
search through the stable native gateway and retires obsolete public release tags. On
first commissioning, run `finalize-public` after the untagged native gateway is serving.
Use the same config, output directory and expected plan hash as for `promote`.
This finalization can be retried independently after a traffic conflict or an
interrupted cleanup. After an operator has restored the original allocations,
`finalize-restored` verifies that fallback and closes its abandoned candidate.

Rollback selects the previous gateway revision and its preserved private tags;
retain old image digests and numeric secret versions while rollback is required.
Do not roll back the schema or replay a destructive migration. Confirm stable
live-task compatibility before reverting the live service. Never delete a
private revision tag still referenced by a retained gateway. Tag history is
bounded to12 entries per service in the config; explicit reviewed cleanup is
required when that limit is reached.

## Subsequent CI releases and reusable acceptance evidence

The existing `backend-staging.yml` keeps the trusted main push, repository,
successful Backend workflow, WIF and exact immutable artifact gates. The explicit
staging environment variable `NEXTSTOP_STAGING_HOSTING=cloud-run` selects
`deploy.py`; absent/`vm` retains the existing VM path and any other value fails.
`NEXTSTOP_RELEASES_ENABLED` must also be true. Production tooling is unchanged.
The shared concurrency group prevents two CI staging releases from overlapping.
Do not run a manual release alongside that workflow.

The operator populates `deploy/environments/staging-cloud-run.json` with actual
resource names and numeric secret pins, then enables the new hosting selector
only after the initial migration, native gateway TLS, schedules and acceptance checks pass.
The original `staging.json` keeps its registry region for the existing artifact
builder; do not rewrite that build-registry setting to Belgium.

`deploy.py` requires all six staging services, both queues and four schedules to exist.
It verifies the exact staging CI identity, a clean checkout at the source commit,
the registry manifest/config hashes and OCI revision. It reads only the pinned
private evidence object from `backupBucket`, verifies its generation and SHA256,
and checks the relevant source/config fingerprints before any mutation.

The operator evidence schema is:

```json
{
  "version": 1,
  "environment": "staging",
  "project": "nextstop-tech-testing",
  "verifiedAt": "REPLACE_WITH_ACTUAL_UTC_VERIFICATION_TIME",
  "checks": {
    "clientIPIsolationPassed": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"},
    "filteredBackupRestorePassed": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"},
    "jobsBudgetVerified": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"},
    "liveTaskCompatibilityPassed": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"},
    "idleScaleToZeroPassed": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"},
    "databasePerformancePassed": {"passed": true, "sourceSha256": "REPLACE_WITH_SCOPE_HASH"}
  }
}
```

This example is a schema, not successful evidence. Record a check only after the
real test passes. `--acceptance-hashes` prints the current fingerprints locally
without cloud requests or inventing `passed` values:

```bash
python3 deploy/gcp-run/deploy.py --config deploy/environments/staging-cloud-run.json \
  --acceptance-hashes
```

The fingerprints cover each check's critical runtime files, dependencies,
renderer and stable config including numeric secret versions. Docs-only source
commits can reuse the same real evidence; a relevant source/config change blocks
release until that check is repeated and a new private object generation is
pinned. Whole-image hashes/OCI labels are checked independently on every release.
The evidence cannot claim distinct real client-IP isolation from forged header
tests alone: demonstrate a limited source receives429 while a second real source
receives its valid response, storing only booleans, never those addresses.

The automated order is: verify source/artifact/evidence; snapshot traffic and
original scheduler states; pause enabled schedules; preflight; run
`cloud-migrate.js` (expand-only migrations and role grants); apply definitions;
verify actual candidate metadata; run tagged API/auth readiness, broker mint,
synthetic search and forwarded-prefix resistance; promote private defaults and
then gateway; verify readiness/search through the fixed native staging gateway;
restore only schedules that were previously enabled. The prefix test intentionally
uses the auth limiter, so a bounded10s refill separates it from the public check.

A commissioned public gateway has service-wide public access, including its zero-percent
candidate tag. The tagged URL is needed for the end-to-end gateway and
forwarded-header checks before changing default traffic. Zero percent alone
does not close that URL. After a successful public check, the controller removes
only known, inactive `r-<release>` tags on their matching gateway revisions.
It preserves all allocated revisions, foreign tags and private service tags.
The traffic-only update checks the latest service ETag and verifies the resulting
routes. A conflict stops cleanup without undoing a healthy release.

After a failed candidate or a successful rollback, the controller first checks
the original percentages on all previously commissioned services and verifies the previous gateway
digest and an authenticated search through the stable native gateway. A split fallback
or failed verification leaves tags intact for operator review. On cancellation
before the controller can run recovery, compare the live allocations to the
reviewed snapshot and use the appropriate finalization command above.

If a candidate check fails, no gateway handoff occurs. If promotion or the public
check fails, restore the original traffic allocations with gateway first and
leave changed job schedules paused for review. A command
failure is not proof that the requested cloud change had no effect; inspect the
sanitized phase status and current control-plane metadata before retrying. The
script never widens IAM or falls back to a shared bearer.

CI needs narrowly scoped service/job update and invocation, runtime-account
`actAs`, private gateway/broker invocation, its own ID-token generation, queue
update/metadata reads (including `cloudtasks.queues.getIamPolicy` for
`nextstop-sites`), schedule pause/resume/metadata reads, SQL metadata, log-sink
metadata, registry metadata, and get-only access to the evidence object prefix.
It does not need database passwords, backend secret values, backup archive reads,
DNS writes, SQL-instance creation or project-wide IAM changes. Actual grants are
a separately reviewed operator step. Verify IAMCredentials `generateIdToken` for
the exact staging deploy account under the real WIF identity before enabling this
branch. Its self-bound `roles/iam.serviceAccountOpenIdTokenCreator` permits only ID
tokens; the CI helper does not require the broader Token Creator role or
service-account access-token impersonation. `gcloud auth print-identity-token
--audiences` is not used because the CLI rejects WIF external-account credentials
for that combination.

## Cost baseline and acceptance gates

The user reported about €70/month for staging. On 2026-10-04, the operator inspected
Google Cloud Billing for `nextstop-tech-testing`: October 1–3 usage cost €6.80 before
invoice tax, with no credits. Normalizing that 72-hour sample to 730 hours gives
€68.94 net/month; it is a comparison rate, not a complete monthly invoice. The
reported period precedes the Cloud SQL migration and does not measure the new
runtime's costs. The initial corpus was 22.78 GiB, provider cache 0.883 GiB.
[cost-plan.json](cost-plan.json) records that baseline, quantities, source URLs,
EUR SKU IDs, supplemental USD conversion and assumptions. Recalculate with:

```bash
python3 deploy/gcp-run/cost.py
python3 -m unittest discover -s deploy/gcp-run -p 'test_*.py'
```

| Monthly item | Model, net EUR |
| --- | ---: |
| g1-small,730h +50GiB SQL SSD | 29.964 |
| Reference30GiB filtered GCS backups alone | 0.528 |
| Full staging model before reserve | 38.27–53.80 |
| Full model including10% reserve | 42.09–59.18 |
| Illustration with19%VAT, including reserve | 50.09–70.43 |
| Verified pre-migration usage, normalized to730h, net | 68.94 |

The hourly cleanup model replaces the former daily minimum of 0.5 vCPUh/0.25 GiBh
per 30-day month. Its 720 monthly invocations use 12 vCPUh/6 GiBh at the 60-second
minimum billing, or 60 vCPUh/30 GiBh at every 300-second application deadline. At the
existing rates this adds exactly €0.692208–3.581424 net before reserve, or
€0.7614288–3.9395664 with the 10% reserve. The existing maintenance allowance remains;
startup/shutdown variation is covered by the reserve. No fifth Scheduler job is
added. Compare the new €42.09–59.18 net model with the €68.94 net baseline. The
illustrative VAT-inclusive high of €70.43 is not a like-for-like comparison with
that tax-exclusive baseline.

Daily due checks still allocate the monthly job's 2vCPU/8GiB when no import is
due. Their separate 30×60-second billing allowance is 1vCPUh/4GiBh. Together with
hourly purge and its unchanged high-scenario allowance, the combined quantities
are 13–15vCPUh and 10–11GiBh. Correcting the former smaller due-check allocation
adds €0.052272 net before reserve, or €0.0574992 with the 10% reserve.

The earlier39–52€ estimate preceded the explicit daily backup and extra scheduler
budget. This model includes those, request CPU for three separate services,
private live work,8–24h monthly imports, bounded maintenance,40–55GiB combined
backup/cache storage,5GiB registry retention, logging, secrets, builds and
10–50GiB internet egress. It assumes no free allowances or credits. Full SQL
backups are not charged because that report-containing backup path is disabled.

The model is below the verified net comparison rate under these assumptions; it cannot
guarantee a bill ceiling. Traffic, retries, storage growth, provider sizes and
one-time overlap can differ. Billing data can lag24h or longer. Compare actual
service charges after at least48h and after the first import; revisit the model
at projected €52 net and obtain a decision before projected €68.94 net, the
verified comparable baseline. Budget alerts
are notifications, not hard shutdowns. Retaining the old staging VM/disks after
acceptance would invalidate the intended steady-state saving.

Before accepting the cutover, measure cold/warm authenticated search latency,
connection/memory pressure, maximum SQL disk usage during the shadow import,
full import duration and a filtered-backup restore. Do not claim g1-small is
adequate because it is cheaper. CPU/RAM changes are an explicit restart/resize
operation, not latency-free autoscaling. No performance tradeoff changes the
domain filters, Apple place matching, EVSE counts or availability semantics.

Price and platform sources checked2026-10-04:
[Cloud SQL](https://cloud.google.com/sql/pricing),
[Cloud Run](https://cloud.google.com/run/pricing),
[Cloud Storage](https://cloud.google.com/storage/pricing),
[service URL format](https://docs.cloud.google.com/run/docs/triggering/https-request),
[service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service),
[domain mapping](https://docs.cloud.google.com/run/docs/mapping-custom-domains).

## Protected production Cloud Run releases

The production target is `nextstop-tech-staging:europe-west1:nextstop-production`.
Its checked-in configuration uses a separate 100 GiB SSD, Cloud SQL deletion
protection, restricted database accounts, a private filtered backup bucket and
numeric production secret versions. Each runtime role is in the production
project. The gateway uses immutable production API and auth revision tags.
Production rejects development App Attest attestations. The token broker is
private and may be invoked only by explicitly authorized production principals.

Render the initial manifests and SQL request to a private local directory. This
command only writes local files. The image and commit must be the tested
immutable release. `hashes` prints the production acceptance fingerprints.

```sh
python3 deploy/gcp-run/production.py render --image "$IMAGE" --commit "$COMMIT" --output "$PRIVATE_DIRECTORY"
python3 deploy/gcp-run/production.py hashes --image "$IMAGE" --commit "$COMMIT"
```

For releases after commissioning, the same gateway tag retirement and rollback
checks run against the fixed production project `nextstop-tech-staging` in
`europe-west1`. They verify `nextstop-gateway-1022346259037.europe-west1.run.app` using the private production
broker, and apply a conditional traffic update only to the production gateway.
The manual `release.py` finalization commands above are restricted to staging.

Keep `NEXTSTOP_PRODUCTION_HOSTING` at its current VM setting during the initial
provisioning, filled-state handoff, rollback rehearsal and production gateway
cutover. Commission the four schedules and verify which jobs may resume before
selecting `cloud-run` in the protected GitHub production environment. Set
`NEXTSTOP_PRODUCTION_RUN_EVIDENCE` there to the production operator record's
immutable reference with `object`, `generation` and `sha256`. The record lives
under `operations/evidence/` in the production backup bucket. Grant the deploy
identity access to those evidence objects only. Its `roles/logging.viewAccessor` binding is scoped to the `nextstop-production-backup-completion` view on the existing global `_Default` bucket. The view admits stdout of the `nextstop-backup` Cloud Run job in `europe-west1`. The protected command selects the exact execution and successful completion event within this view. The restricted backup
runtime performs the archive and schema checksum readback in GCP.

After commissioning, the normal promotion workflow requires the full staging
Cloud Run deployment, all three main push test workflows and a fresh scan with
zero findings for the same release image. It executes the current production
backup job and binds its verified completion to the immutable job execution and
receipt generation before changing definitions. If the job cannot prove those
conditions the release stops. A backup-only dispatch executes the same backup
validation. Automated Cloud Run releases preserve tagged prior revisions and
restore serving traffic on a failed public check. Data reconciliation during a
return to the original VM requires the separate writer handoff procedure.
