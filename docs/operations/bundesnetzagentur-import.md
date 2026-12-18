# Bundesnetzagentur import runbook

Status: automatic ingestion implemented and locally verified on 2026-08-15;
passenger-car projection policy amended on 2026-08-24.

## Source and license

Use only a file linked by the official
[Bundesnetzagentur Ladesäulenkarte](https://www.bundesnetzagentur.de/DE/Fachthemen/ElektrizitaetundGas/E-Mobilitaet/Ladesaeulenkarte/start.html).
The page publishes the register under CC BY 4.0 and specifies the attribution
`bundesnetzagentur.de`. Keep that attribution in product/legal surfaces that use
the data.

The currently verified file is `Ladesaeulenregister_BNetzA_2026-07-28.csv` with:

```text
sha256 18e10299d7af901854a043b03595263dd2beb67cb9d66a8a0be0101ce47780d5
size   54596908 bytes
```

Provider files are operational inputs, not source artifacts. Keep them outside
the repository; `backend/data/` is ignored as a defensive backstop.

## Preconditions

- PostgreSQL 17 with PostGIS installed and reachable.
- A migrator-capable `DATABASE_URL` for migration, then a worker write role for
  import in managed environments.
- The source URL, displayed dataset date, byte size, and SHA-256 independently
  checked against the official page before import.
- At least the currently active projection retained until the new one publishes.

## Normal automatic operation

```bash
cd backend
DATABASE_URL=postgresql://127.0.0.1/nextstop \
SNAPSHOT_SIGNING_KEY=replace-with-at-least-32-random-bytes \
npm run dev
```

Run migrations and the worker separately as described in the
[development guide](../development.md). The scheduled import combines the
German register with the complete [Swiss OCPI inventory](charging-refresh.md#swiss-ocpi-refresh).
A failed refresh retains the last complete active projection. In demand mode,
only selected Swiss EVSEs trigger status requests.

The following one-shot command runs static and live provider jobs. It makes
external requests, including a bounded Swiss status delta.

```bash
DATABASE_URL=postgresql://127.0.0.1/nextstop npm run refresh:providers
```

## Manual recovery import

```bash
cd backend
DATABASE_URL=postgresql://127.0.0.1/nextstop \
BUNDESNETZAGENTUR_CSV_PATH=/absolute/path/Ladesaeulenregister_BNetzA_2026-07-28.csv \
BUNDESNETZAGENTUR_DATASET_OBSERVED_AT=2026-07-28T00:00:00.000Z \
BUNDESNETZAGENTUR_EXPECTED_SHA256=18e10299d7af901854a043b03595263dd2beb67cb9d66a8a0be0101ce47780d5 \
npm run import:bnetza
```

This single-source path is retained for incident recovery and forensic replay; it
is not the development setup path.

The job refuses a hash mismatch, validates the exact 47-column schema, enforces a
100 MiB input limit and 64 KiB record limit, quarantines invalid records, writes
raw and normalized observations in bounded batches, and builds the projection
under a new UUID. It publishes only after stored row counts match validated
counts and at least one fine park and one no-food campus exist.

All valid provider and normalized observations remain stored for provenance. The
passenger-car access policy then removes the exact operator
`Milence Germany GmbH` before park and campus clustering. Conflicts caused only by
excluded observations are retained as `audit_only`; they do not affect EVSE
deduplication, power projections, live aggregation, or candidate lookup evidence.
The automatic combined importer includes the policy version in its projection
fingerprint, so a policy change rebuilds even when provider bytes are unchanged.

Publication takes an advisory transaction lock, retires the prior active version,
and activates the new one in the same transaction. API readers therefore see
either the complete prior version or the complete new version. Failed builds are
marked `failed` and never replace the active projection.

Migration 0008 initially mirrors every retained fine park into a singleton campus
so no-food searches remain available during rollout. The projection-policy
fingerprint then forces the next successful static refresh to replace that
compatibility fallback with the deterministic bounded campus projection. Treat a
deployment as incomplete until that refresh publishes with a non-zero campus
count; if provider downloads fail, the previous fine-grained behavior remains
available but duplicate campus results can persist temporarily.

## Latest combined shadow counts

```text
locations           133206
EVSE observations   224995
fine charging parks  53571
quarantined rows      1068
identity conflicts     181
```

Treat count changes as a review signal, not a hard eternal invariant: first check
the official schema/date, provider notes, quarantine distribution, implausible
jumps, and a representative route search. Never change the EVSE mapping or
clustering thresholds merely to reproduce historical counts.

## Rollback

Do not delete the new projection during incident diagnosis. In one database
transaction under the same publication advisory lock, retire the bad active
version and reactivate the most recent known-good retained version. Record the
incident and failure reason. Route requests are never stored, so no route-data
rollback or cleanup is involved.
