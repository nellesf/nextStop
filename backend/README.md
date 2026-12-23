# nextStop backend

Strict TypeScript/Fastify modular-monolith scaffold for the versioned charging-park
candidate API.

## Current behavior

- Voluntary `POST /v1/error-reports` accepts user text and explicitly selected,
  allowlisted diagnostics through a dedicated support database pool. Proof-based
  DELETE permits withdrawal even when App Attest is unavailable. See the
  [support runbook](../docs/operations/user-error-reports.md) for retention,
  deployment and authenticated local administration.

- `POST /v1/charging-parks/search` validates the accepted request contract.
- Candidate search requires either a short-lived server-signed access token or
  the explicitly enabled private-staging compatibility bearer; `/health` remains
  public for load-balancer and container liveness checks.
- A separate authentication process verifies Apple App Attest challenges,
  attestations, and assertions before issuing 15-minute search access tokens. It
  uses an isolated database role that can modify only its security tables.
- Unknown fields are rejected, including profile names and destination text that
  must remain on-device.
- Route requests are bounded by body size, point count, supported region, segment
  length, total length, and concurrent-search admission before PostGIS work runs.
- A missing charging-data projection returns `503 application/problem+json`; it is
  never represented as an empty successful result.
- `GET /health` reports process health only. It does not claim provider or
  projection readiness.
- Migrations, HTTP search, and provider refresh run as separate process roles from
  one artifact. The worker immediately refreshes the official Bundesnetzagentur
  and Swiss `ich-tanke-strom` feeds without manual seed data; the API never runs
  DDL or ingestion.
- Static data is published as an atomic combined PostGIS projection.
  `refresh:providers` and the scheduled importer only refresh inventory.
- Publication also builds power-filtered park summaries for every supported filter
  value and normalized park/location memberships. Search uses those summaries,
  exact geography `ST_DWithin` for the inclusive 5 km route corridor, and a safe
  straight-line upper-bound rejection before selecting a page.
- Candidate search returns the full qualifying count with the v1 unknown
  placeholder for occupancy. The runtime exposes no availability endpoint.
  An old demand or pilot flag cannot enable provider calls.

## Commands

```bash
npm ci
npm run lint
npm run typecheck
npm run build
npm test
npm run test:integration
npm run refresh:providers
npm run db:migrate
npm run dev
npm run dev:worker
```

`npm run refresh:providers` is an explicit operational run. `npm run dev` starts
only the HTTP API and `npm run dev:worker` starts the scheduled provider
coordinator. Staging gives the API a table-scoped read-only database login, the
authentication process a login limited to App Attest security tables, the worker
a DML-only login, and reserves the owner login for `npm run db:migrate`. The
search API accepts signed tokens when `SEARCH_ACCESS_TOKEN_SIGNING_KEY` is
configured. It reads `SEARCH_API_BEARER_TOKEN` only when the transitional
`ALLOW_LEGACY_STAGING_BEARER=true` flag is explicitly enabled.

Node.js 24 LTS is pinned through `package.json`; exact package versions are locked
in `package-lock.json`.
