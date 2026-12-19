# ADR 0019: Monthly staging imports and demand-driven availability

- Status: Accepted for staging
- Subsequent change: [ADR 0022](0022-german-live-and-park-availability.md#search-and-presentation) covers German feeds and the timing of availability checks for all searches.
- Date: 2026-10-04
- Owner authorization: implement the discussed monthly static imports and live
  availability on demand in staging, validate costs early, and do not exceed the
  previous staging cost. The owner supplied approximately EUR 70/month.

## Cloud Run staging amendment of 2026-12-18

[ADR 0022](0022-german-live-and-park-availability.md#search-scoped-site-reads)
supersedes the previous shared status cache, rolling refresh and Swiss
delta rules for new staging searches. Preserve the existing monthly schedule,
site queue limits and single pre-display search deadline.

As of 2026-12-19 the German register import uses local identity, conflict and
review evidence. The German feeds no longer need nationwide catalogue
refreshes during that import. Only selected public sites trigger discovery
or status reads. BFE and OSM static updates retain their schedules.

## Decision

The subsequent owner-approved hosting migration is recorded in
[ADR 0020](0020-cloud-run-cloud-sql-staging.md). The VM-specific implementation
below describes the first rollout; its monthly and demand-driven data policies
continue on the new staging runtime.

Enable the change only through staging configuration. Keep the existing VM,
PostgreSQL/PostGIS, disks, domain, authentication and release isolation. Production
retains its existing configuration. Any subsequent hosting migration has its own
cost comparison and access prerequisites; this change does not provision a new
database, container service, load balancer, queue or paid scheduler.

Charging and OSM static imports run once per calendar month, sequentially, starting
on the first at 02:00 UTC. A database schedule survives restarts and unchanged
downloads. Enabling the policy on an existing corpus schedules the next month;
an empty database can bootstrap immediately. Failed source refreshes retain the
published projection and retry no earlier than the following day. Timers are
bounded below Node's maximum delay. Existing download caches are reused. Derived
search retention runs daily in bounded batches in this mode. Support deletion
continues independently under ADR 0017.

There is no periodic Swiss live download in demand mode. The normal candidate
search remains read-only and returns immediately from the published corpus,
including an optional signed availability context. Its one-hour lifetime binds
the static projection, power threshold and campus/fine-park mode, without a route,
profile, destination or installation identity. The context is stable across pages.

The app requests availability for selected candidate IDs and confirmed operator
names. The API recomputes deduplicated, power-qualified availability only for that
selection. Under [ADR 0022](0022-german-live-and-park-availability.md#search-and-presentation),
iPhone and CarPlay resolve availability during search with independent
timeouts per transfer. With the optional minimum off, only the final results need status
requests. Both surfaces preserve the original Apple place evidence and keep
the displayed counts fixed until the driver starts a new search.

Only an actual selected Swiss EVSE can trigger a refresh. A fresh shared database
snapshot serves concurrent requests. Data older than 60 seconds can request a
refresh; data older than 300 seconds is unknown. The secondary endpoint sends a
bounded private acknowledgement request to the worker; it never waits for provider
download or database publication. The worker uses a database-wide lease spanning
download and publication, a shared cooldown and a publication fencing check.
Failures retain old data without inventing freshness. With no demand, no live
download occurs. App retries are bounded and availability failure never fails search.

This narrowly amends the listenerless-worker boundary for opt-in staging: the
worker exposes a Docker-internal authenticated refresh signal on port 8091.
The original unpublished port accepted only the fixed Swiss provider identifier.
A dedicated random secret is shared only with the API and worker. Candidate DB
credentials stay read-only; only the worker can modify scheduling/lease tables.
The public secondary endpoint uses existing search authentication, body and
concurrency limits, and redacted diagnostics. Keep request bodies and selected
identifiers out of logs.

## Swiss REST amendment, 2026-12-18

The owner approved the [BFE switch](0008-initial-charging-data-sources.md) and
full inventory replacement. On demand the server derives 1–64 public EVSE keys
from the validated selection in the signed availability context. A subsequent
read can request remaining keys. The worker caches a mapping to the issuing
country, party, location ID and EVSE UID for one hour per instance. It builds
the mapping from paginated Locations data and ignores embedded availability.

For eight or more mapped keys, request changes received in the last 30 minutes
and keep exact matches. Request the current status of each remaining EVSE by
its four-part identity. Smaller selections go directly to individual requests.
Allow two concurrent individual requests and 32 seconds across all upstream
calls in a task. A missing change says nothing about current availability.

Each reading is warm for 60 seconds and expires five minutes after the BFE
status response. Preserve the CPO change time separately. When publishing a
partial refresh, preserve other valid readings with their original times.
The shared lease still serializes writes. After a successful refresh, a
different selection with missing readings can proceed during the minute.
Failure backoff remains shared.

## Cost and release consequences

The VM and disk allocation is unchanged, so fixed provisioned infrastructure
charges do not increase or decrease. Reduced background work is not a claimed
VM-bill saving. Usage-dependent charges and billing lag still need observation.
Do not describe a list-price inventory estimate as an actual invoice comparison.
Record baseline inventory and the owner's cost figure before deployment.

Stage a tested immutable branch artifact through the readiness and search
checks in [ADR 0020](0020-cloud-run-cloud-sql-staging.md#manual-feature-testing-and-pre-merge-acceptance).
This permits the requested staging experiment without merging the feature
branch into main. It is not eligible for production promotion until the ordinary
main/staging verification rules and explicit owner instruction are satisfied.
Additive migrations preserve prior readers/writers and application rollback.

Before merge, verify no idle live polling, coalescing for identical Swiss demand, no Swiss
download for German-only demand, expiry on failure, durable monthly dates,
read-only API grants, and unchanged search results before calling staging complete.
