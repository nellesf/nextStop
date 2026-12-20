# System architecture

Status: Accepted on 2026-08-13; clustering/search identity and Apple-place
matching amended through 2026-08-21; CarPlay flow and native-place handoff amended on
2026-09-07; voluntary support reporting amended on 2026-09-13 by ADR 0017;
Apple-confirmed operator eligibility and minimum-EVSE rechecks approved by the
owner on 2026-10-02 and site-level navigation approved on 2026-12-08 in ADR 0010.

## Goals

- Keep every driving interaction short and template-native.
- Keep profiles, favorites, recent destinations, and destination text on-device
  outside the required Apple-service flow. A user-written support report is a
  separate explicit disclosure and never auto-populates from these values.
- Make route membership geometrically correct and driving distance truthful.
- Isolate changing national/operator data sources from UI and search policy.
- Degrade partial provider/live/POI failures without fabricating data.
- Scale the spatial search to European datasets without microservices.

## Context

```text
Driver
  | configures profiles                         Apple entitlement service
  v                                                         |
iPhone SwiftUI app <---- local store ----> CarPlay adapter <-+
  |                           |                |
  | destination search       | ride draft     | CPList / CPPOI / CPInformation
  | route and directions     v                |
  +-----------------------> MapKit             +----> Apple Maps navigation
  | App Attest key/assertion
  +-----------------------> authentication exchange
  |
  | POST /v1/charging-parks/search + short-lived access token
  | route LineString + non-personal criteria; no saved profile
  v
Backend modular monolith
  | provider ingestion -> validation -> normalization -> dedup -> clustering
  | candidate search -> provider-health-aware response
  v
PostgreSQL + PostGIS <---- authority charging feeds + OSM extracts via Geofabrik
```

## Components and responsibilities

### NextStopCore (pure Swift package)

- Domain value types and central option catalog.
- Ride-scoped search draft copied from an optional profile.
- Park-wide optional free-EVSE minimum with separate free and unknown counts for filtering.
- Candidate enrichment orchestration, exact-distance filtering, sequential Apple
  charger confirmation through an application port, minimum-EVSE rechecks,
  restaurant grouping, confirmed-operator aggregation, sorting and five-result cap.
- Immutable original power-qualified lookup evidence kept separately from the
  reduced displayed operators/counts and shared with match caching and handoff.
- Error taxonomy independent of UIKit, SwiftUI, CarPlay, MapKit, and URLSession.

### iPhone application

- Minimal SwiftUI create/edit/delete profile UI.
- Destination search and favorites/recent management.
- Local SwiftData repository behind domain protocols.
- Location authorization onboarding on iPhone before a driving flow.
- German localization resources with localization keys in presentation code.
- App Attest key lifecycle on supported physical devices, with the key identifier
  and transient retry challenge in a device-only non-synchronizing Keychain item,
  one injected coordinator shared by iPhone and CarPlay, and access tokens in memory.
- A compile-time Debug-only loopback token provider when App Attest is unsupported.
  A Mac helper authenticates through Google Cloud IAP and keeps the short-lived
  token out of project files; distributed builds fail closed instead.
- A voluntary error-report form with free text, a separately selectable technical-
  log attachment, a localized privacy notice, and explicit submission/withdrawal.
  Reporting uses injected transport and storage interfaces. A protected receipt
  is saved before upload so an ambiguous response does not prevent later deletion;
  no unattended reporting or CarPlay consent form is added.

### MapKit infrastructure

- Resolves destination text/completions to `MKMapItem`.
- Calculates the canonical route from current location to destination.
- Exports the detailed route polyline as a validated GeoJSON LineString.
- Resolves actual automobile routes from current location to each candidate's
  power-filtered navigation coordinate.
- Consumes the backend's validated OSM restaurant match; Apple restaurant lookup
  remains a tap-only handoff action and does not filter restaurants. During search,
  sequential bounded Apple charger lookups confirm operators before final results.
  Only confirmed operators remain visible and contribute to the EVSE minimum,
  which is rechecked per campus or individual fine park. The canonical route and
  exact-distance calculation remain unchanged.
- When a food chain is selected, groups qualifying fine-park candidates by the
  stable backend restaurant POI ID. Collect the complete original group before
  matching; then discard fine parks below the minimum EVSE count after operator
  confirmation. One restaurant becomes one result, confirmed operator counts are
  summed across surviving fine parks, and each exact operator name receives one
  Apple Maps button. The nearest surviving fine park determines its actual
  distance. Without food, the backend has already emitted one campus-wide candidate
  per stable `ChargingCampusID`.
- Opens a conservatively matched native Apple charger or restaurant by stable Place
  ID. A complete charger lookup with no unambiguous match removes that operator
  before final results. Failed/throttled lookups return a retryable search error;
  cancellation stops the search without publishing a partial result. Tap-time
  restaurant or place-opening failures retain the current snapshot and report an
  error without a guessed fallback.
- Requires Apple's `.evCharger` category for every native charger match. The
  operator-name matcher uses the operator-specific 60 m direct rule and 300 m
  exact-address rule. In one no-food campus, a unique stable Apple
  place may additionally use any qualifying campus location as spatial evidence.
  In the complete original restaurant group, it may use any power-qualified
  location in a member fine park assigned to that exact restaurant POI. The place must have the
  same postal code or normalized city, lie within 60 m of that evidence, and, in
  food mode, lie within 500 m geodesic distance of the exact grouping restaurant
  POI. Another operator's location is evidence only and never changes the
  requested operator identity.
- Recognizes one directed normalized Apple-catalog mapping: the exact Apple place
  name `AMAG Energy Charging` may identify the exact requested backend operator
  `Autosense`. Only this direction may use at most 100 m to the requested
  operator's own qualifying authority lookup. The reverse direction, equal names,
  plain `AMAG`, and other AMAG businesses receive no exception. The candidate
  still requires `.evCharger`, matching locality, a stable Place ID, and the same
  single ID from fully successful category-only and filtered natural-language
  passes. Food mode still requires <=500 m to the exact grouping restaurant. This
  does not widen the ordinary 60 m/300 m rules or the Wertheim group fallback.
- For CarPlay, resolves a selected operator or restaurant with the same bounded
  native-place matcher and local charger IDs used by the iPhone, scoped to the
  selected campus or exact restaurant group. Both actions open that native Apple
  place; the user may start navigation from Apple Maps. An unavailable match
  produces an error without a guessed coordinate fallback. CarPlay does not
  automatically launch directions or insert a restaurant waypoint.

### CarPlay adapter

- Owns `CPTemplateApplicationSceneDelegate` and template navigation only.
- Maps application presentation models to `CPListTemplate`,
  `CPPointOfInterestTemplate`, alerts, and `CPInformationTemplate`.
- Shows immediate search and filter-edit actions with the current criteria on the
  ride summary. Fixed-choice edits apply only to the current draft, with search
  available from the filter editor's navigation bar.
- Presents compact distance/EVSE/operator POI summaries and an exact-name operator
  list with aggregated qualifying EVSE counts. Place resolution is delegated
  to an application interface. New rides/searches, another place action, and
  disconnects cancel pending work. Completions also verify the original source
  screen and selected POI before opening Maps or reporting errors.
- Contains no provider, geometry, filter, ranking, or persistence logic.
- Is absent/disabled in configurations that lack the managed entitlement while the
  iPhone app and core remain buildable and testable.

### App Intents adapter

- Exposes a small “Find charging parks” action with destination and optional saved
  profile/search parameters.
- Lets Siri perform system speech recognition; the app does not record or process
  free audio.
- Delegates destination resolution and search to the same application use case as
  CarPlay.

### Backend modular monolith

Modules are source folders and dependency boundaries, not separately deployed
services:

- `providers`: source-specific clients, payload validation, and mappings.
- `ingestion`: schedules, rate limits, retries, raw-record idempotency.
- `normalization`: provider-independent operators, locations, EVSEs, connectors,
  availability, and provenance.
- `identity`: exact identifiers and conservative cross-source deduplication.
- `parks`: deterministic complete-link fine parks with <=200 m diameter.
- `campuses`: deterministic no-food aggregates over indivisible fine parks using
  <=200 m cross-edges and an inclusive <=500 m union diameter.
- `projections`: power-specific fine-park and campus search summaries with
  candidate-wide EVSE deduplication and aggregation.
- `search`: PostGIS corridor and preliminary-filter query.
- `api`: App Attest challenge/verification, short-lived token authentication,
  rate limiting, OpenAPI DTO validation, and redaction.
- `operations`: provider health, freshness, quarantine, and metrics.
- Support reporting: a bounded, validated intake separate from candidate search,
  content restricted to deliberately submitted descriptions and selected
  diagnostic events, and deletion authorized by a per-report secret. Reports have
  no account/device association and use a dedicated storage privilege boundary.

The one backend artifact has separate execution roles. Candidate search reads the
search projection through a read-only database login. The API uses a separate
authentication pool whose login may modify only installation-key and single-use
challenge records. A listenerless worker performs provider ingestion and
transactional projection publication with a DML-only login. A release-scoped
migrator applies DDL with the database owner before either long-running process
starts. These are privilege and failure boundaries inside the modular monolith,
not microservices.

Candidate search is authenticated and has explicit resource budgets before it
reaches PostGIS: 512 KiB, 8,000 route coordinates, a supported-Europe envelope,
250 km per segment, 2,500 km total, and four concurrent searches per API process.
The read-only API database role adds a 15-second statement deadline. Geometry over
a boundary is rejected rather than simplified, preserving the exact corridor
contract.

Cloud Run staging resolves live coverage after candidate and operator selection.
The site worker reads a known public location or discovers a missing binding
around a public register pin. It verifies the complete equipment before
reusing a power group. The API checks that the returned group exactly covers
the selected register points. The existing regional and national structural
evidence remains separate from the per-search reply. See
[ADR 0022](../adr/0022-german-live-and-park-availability.md#search-scoped-site-reads).

### PostgreSQL + PostGIS

- Raw source payload metadata and content hash for replay/audit.
- Normalized relational charging model with field-level observations.
- Current authoritative projection and conflict records.
- Hashed App Attest key identifiers, verified public keys/receipts, assertion
  counters, and short-lived single-use challenges under separate grants; no
  profile, destination, or route association.
- GiST-indexed `geography(Point, 4326)` fine-park and campus navigation locations.
- Separately versioned OSM restaurant POIs plus cached broad fine-park/POI pairs
  built from each fine park's base navigation coordinate.
- Fine-park and campus search projections for each supported minimum-power option
  the entity satisfies. Each row contains the entity-wide qualifying deduplicated
  EVSE count, exact-name operators, static availability, lookup evidence, and
  power-filtered display/navigation coordinates. Normalized fine-park/location and
  campus/fine-park memberships replace array scans on the search path.
- Live availability remains a separate snapshot and is joined only for the
  selected result page; it cannot affect candidate inclusion or ordering.

No Redis, message broker, or separate search cluster is required in the MVP.
Ingestion uses durable database jobs/advisory locks and can be extracted only after
measured need.

### User-initiated support data

[ADR 0017](../adr/0017-user-initiated-error-reports.md) permits voluntary support
content without widening ordinary search inputs. The iPhone never adds a route,
destination, profile, favorite, recent list, or search result to a report. User-
written text may still contain personal information, so the notice does not claim
anonymity. Optional logs use only the existing fixed `AppDiagnosticEvent` schema;
raw errors and sensitive inputs are excluded.

Reports expire after 30 days with a scheduled purge at least hourly. Early
withdrawal deletes the payload immediately and leaves only the report reference,
deletion-token hash, and expiry for replay protection. Existing records retain
their original expiry; a deletion arriving before upload creates a content-free
tombstone for 30 days from that deletion request. Creation and deletion are
serialized and repeats never extend retention. The client retains
at most 50 protected, backup-excluded unexpired receipts with deletion secrets and
prunes them when it runs. Neither report content nor deletion secrets enter
operational logging.

This is a separate consent-based support feature with an in-app Article 13 notice
and withdrawal path. Genuine controller/contact information must be configured
before submission is enabled. Deployment requires verified hosting/processor
terms, transfer disclosures, and the matching public policy; App Store privacy
answers require a manual update. See
[the privacy data flow](../privacy/data-flow.md) and
[the support runbook](../operations/user-error-reports.md).

## Dependency direction

```text
Presentation (SwiftUI / CarPlay / App Intents / HTTP)
                       |
                       v
Application use cases and ports
                       |
                       v
Domain values and policies
                       ^
                       |
Infrastructure adapters (MapKit / SwiftData / HTTP / PostGIS / providers)
```

Infrastructure implements inward-facing protocols. Domain and application modules
never import provider DTOs or UI frameworks.

## Search ownership

The backend selects one `ChargingCampus` row per stable campus ID by default.
Restaurant and preferred-operator searches use complete-link `ChargingPark`
rows. It selects the request's power projection and applies the exact route
corridor, motorway direction, origin bound and applicable proximity predicate
before stable pagination. Preferred-operator searches retain parks with even
one qualifying EVSE for the joint count. Other modes apply the requested
minimum to each row. In demand mode it returns a signed context for the separate
availability lookup. In legacy mode it includes live counts for the selected
page. The iOS application completes the search using MapKit for driving
distances and Apple place confirmation.

1. Calculate the exact driving distance from the current location to each
   candidate's power-filtered navigation coordinate.
2. Apply the final distance-range filter.
3. Group restaurant matches by stable restaurant POI ID. For preferred
   operators, collect nearby fine parks around power-qualified EnBW, JET and
   EWE Go locations as specified by [ADR 0023](../adr/0023-preferred-operator-stops.md).
4. Confirm each exact operator through bounded, sequential Apple lookups.
   Count only confirmed operators and recheck the minimum EVSE count per
   campus, individual restaurant-matched fine park or preferred-operator group.
   Rebuild groups if preferred operators disappear. Apply the optional
   minimum of confirmed free plus unknown EVSEs at the same scope.
5. Regroup restaurants using surviving fine parks, summing counts by exact
   operator name. The nearest surviving fine park supplies the restaurant
   group's actual driving distance. Use the same distance rule for preferred
   operators. Each campus keeps its original distance.
   Replace discarded results with later candidates, sort by driving distance
   alone and keep at most five results.
6. With the optional free-EVSE minimum off, request availability only for the
   final results. In all modes complete the availability snapshot before
   showing the list.

Only campus searches may stop once lower bounds prove five fully confirmed and
count-qualified campuses. Both grouped modes collect all candidates within the
maximum distance and complete each original group before matching. Later
candidates can change the
surviving group, representative and final result order.

Apple charger matching combines the original group's authority coordinates,
normalized addresses and operator name with a bounded MapKit search. Keep the
complete original power-qualified evidence, representative and member navigation
centers even when display pruning removes an operator or fine park. Retain the
native item within the ride and its confirmed charger ID on device across rides
under that original scope. Handoff keeps the complete evidence. Restaurant
Apple matching still starts only on its Maps action. Open the native place through
its Apple Place ID. Apple Place IDs identify only Apple records and are never
treated as cross-source identities. For a restaurant result, one operator lookup considers
all of that operator's authority locations in the group for the primary rules.
Fallback evidence may come from any power-qualified location in a member fine park
assigned to the exact grouping restaurant POI, although another operator's
location provides only <=60 m spatial evidence. The Apple charger itself must also
be within 500 m geodesic distance of that restaurant POI. In a no-food campus, any
qualifying campus location may provide evidence and no restaurant-distance
condition applies. The Apple place must share the requested operator's postal code
or normalized city, have a stable Place ID, and be the one ID resolved by the
complete bounded-pass policy below. The matching rules do not alter operator
identity, static backend membership or the OSM predicate. Their confirmed outcome
controls visible operators and final result eligibility on-device.

Charging-place lookup uses bounded centers with a 75 m minimum separation, not one
request per raw evidence location. Both modes use the original group's representative
navigation coordinate and the requested operator's authority lookup coordinates.
A restaurant group additionally uses each member fine park's deterministic
navigation coordinate; no-food uses only the campus navigation coordinate plus
the operator lookups. Power-qualified raw locations remain match evidence.

The category-only `.evCharger` searches across those centers form one pass. A
primary operator-specific match may return immediately; one unambiguous fallback
match is accepted after the complete category pass. A center failure makes that
pass incomplete and disables its uniqueness-dependent fallback while leaving a
primary operator-specific match eligible. If that pass has no secure
match, a second bounded natural-language search for the requested operator uses
the same centers, `.evCharger` filter, and evidence scope. Ambiguous category
candidates remain separate as corroborating evidence in that second-pass decision.
Both passes use the same
identity, locality, distance, and ambiguity rules, including the food-only
restaurant-distance condition; no broad, unfiltered, or out-of-scope search is
allowed. If the category set is empty, the natural-language set must identify one
stable place. If the category set is ambiguous, exactly one stable Place ID must
occur in both fully validated sets. The second-pass fallback requires every center
in both passes to succeed.

The directed `AMAG Energy Charging` Apple name -> requested `Autosense` backend
operator mapping has a stricter cross-pass outcome despite its separate 100 m
authority-only distance: every center in both passes must succeed and both passes
must contain the same one stable Place ID. It cannot use another operator's
coordinate as 100 m evidence, and the exception does not apply in reverse or to
equal names. The ordinary 60 m direct, 300 m exact-address, and 60 m result-group
rules remain unchanged.

After name-based matching, the app may accept a unique native charger within
100 m of the requested operator's qualifying register locations. It checks
locality, competing Apple places and register operators, and the food-distance
limit when applicable. At ambiguous sites, a reviewed pair of register lookup
IDs and an Apple Place ID can identify the destination. The backend supplies
EVSE identity, power and live availability independently. See
[ADR 0010](../adr/0010-routing-and-distance.md#site-level-navigation-when-names-differ).

Verified motorway pairs are direction-filtered in PostGIS. For individual
German motorway rest areas the API can mark a power-qualified park or campus
without finding an opposite location. Both clients use the directed route and,
when necessary, the MapKit approach from distance enrichment. Eligibility is
decided before Apple place matching, live lookups and ranking. See
[ADR 0010](../adr/0010-routing-and-distance.md).

The backend's restaurant predicate uses an OSM snapshot pinned into the same
signed pagination token. A 700 m materialized pair cache reduces work and retains
a fine-park/POI pair when the POI is within that radius of the fine park's base
navigation coordinate. The candidate query still applies exact geography
`ST_DWithin(..., 500)` against the fine-park navigation coordinate derived after
the request's power filter; the cached distance is never a matching decision. The
complete-link 200 m park diameter guarantees prefilter completeness by the
triangle inequality. No-food campuses do not participate in this cache.

This split avoids a second router that could disagree with Apple Maps. It also
means an API field named `actualDrivingDistance` must never be populated by route
progress or straight-line distance.

## Stable ride snapshot

The opt-in staging flow in [ADR 0019](../adr/0019-demand-driven-staging-ingestion.md)
uses a separate availability endpoint during search. The app sends selected
candidate IDs and confirmed exact operator names with a signed context bound
to the static projection, candidate mode and power threshold. Each search has its
own signed nonce. The API resolves site IDs against the static inventory and
dispatches only the requested sites. The private worker returns normalized
readings under opaque per-target keys that change with every search. The candidate database
role remains read-only. The internal worker signal is the staging-only exception
to the listenerless worker described above.

Under [ADR 0022](../adr/0022-german-live-and-park-availability.md#search-and-presentation),
the app immediately excludes a park if even its free and unknown EVSEs together
cannot meet the selected minimum. For parks that could qualify, the search
waits for pending updates to unknown EVSEs even when enough points are already
free. Without a minimum, only the final results need availability checks.
Each targeted read has ten seconds after admission and one retry on timeout.
Each new batch gets an independent polling window of up to 130 seconds to
cover dispatch, execution and transport. At expiry, valid counts stand and
unresolved EVSEs remain unknown.

The API reads the park and operator counts together. Use the selected total
for a single operator and a validated breakdown for a mixed park. Any separate
operator lookups needed for a missing or unusable breakdown start their own
window. Where a restaurant groups multiple surviving parks, each row
combines only that operator's EVSEs.

[ADR 0020](../adr/0020-cloud-run-cloud-sql-staging.md) moves this opt-in staging
runtime to separate IAM-protected Cloud Run services and small Cloud SQL. The
secret-free public gateway pins private API/auth revisions. The staging site queue carries only bounded public
identifiers, inventory evidence, a deadline and an opaque reply key. The
handler acknowledges after completing the reply. Scheduled bounded jobs replace idle timers, while the candidate
database role remains read-only. [ADR 0021](../adr/0021-native-cloud-run-production-and-staging.md) extends this architecture to an independent production project and selects the stable native gateway in each environment. The existing production VM provides the controlled return path.

Each completed search retains the results, driving distances, food matches,
Apple place evidence and availability counts on device. iPhone and CarPlay
render the list and operator details from this fixed snapshot. Returning to a
screen, resuming the app or passing a source expiry time leaves the displayed
values unchanged and triggers no availability request. A manual search refresh
creates a new snapshot.

## Failure boundaries

- Provider failure: use non-expired cached data and report degraded source health.
- Partial live data: preserve the full search inventory. For each operator with
  reports, display only EVSEs with known status. Keep wholly unknown operators
  visible with their qualifying count and unknown status.
- POI projection failure: retain the previous active projection. If none exists,
  return a retryable error instead of misrepresenting it as a confirmed no-match.
- MapKit route failure: no search; offer retry/destination change.
- Backend failure: no stale local European corpus is assumed. Show a clear retry
  path and preserve the ride draft.
- App Attest unavailable or rejected: a distributed build fails closed with a
  distinct authentication error. A Debug Simulator may use only its loopback Mac
  broker after the developer authenticates through Google Cloud IAP. Its remote
  one-shot minter receives only the signing key and has no container network. One
  `401` triggers one bounded token refresh and search retry.
- Complete Apple charger lookup with no unambiguous match: omit that operator,
  recheck the EVSE minimum per campus/fine park, and continue to later candidates.
- Apple charger lookup failure, throttling or incomplete required pass: return a
  retryable search error, never a confirmed no-match or partially filtered result.
  Cancellation propagates and stops publication of results.
- Restaurant Apple-place failure on tap: retain the OSM-backed result and explain
  that no unambiguous native restaurant place was found.
- Apple Maps launch failure: keep details visible and report that navigation could
  not be opened.

## Performance budget (initial targets, to validate)

- Backend cached candidate query p95: under 500 ms.
- First useful CarPlay state after search: under 3 s on a healthy connection.
- Exact MapKit candidate routes: bounded concurrency of four, ride-local cache.
- Stable final result: aim under 8 s for typical filters; show template-native
  progress and allow cancellation.

These are engineering targets, not externally promised SLOs. The 2026-10-02
operator-confirmation rule adds sequential Apple lookups and requires complete
food groups before matching; the earlier time targets need remeasurement and are
not an SLA for this flow. Bound charger lookup concurrency to one and reuse
confirmed IDs for unchanged evidence. Instrument aggregate latency without retaining
route geometry or logging the installation-scoped App Attest credential, key hash,
or access token.
