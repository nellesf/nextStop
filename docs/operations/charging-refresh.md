# Charging refresh performance and recovery

The search API reads the last published charging version while the worker builds
the next one. A slow or failed build must retain that active version. Provider
refresh timing is not an availability safeguard.

## Current search and refresh checks

This version disables occupancy lookup for every operator. Run only the
scheduled static charging and restaurant imports. For charging inventory,
verify the [German register](bundesnetzagentur-import.md), Swiss Locations
pages and [atomic publication](#build-phases). Leave the live queues, status
feeds and OpenAI pilot out of manual tests. Existing status observations and
receipts must have no effect on a search. Follow the
[Staging deployment guide](../../deploy/gcp-run/README.md#static-search-on-staging)
to verify the configuration.

1. Check that the search returns static EVSE totals with no availability
   context, live timestamps, voltage hints or power corrections. The
   compatibility fields count all points as unknown. The app shows the
   qualifying totals without status labels.
2. Verify that search, paging and refresh issue no occupancy requests,
   direct power reviews or provider tasks. The private Cloud Run handlers
   authenticate and validate any outstanding deliveries from older revisions
   and acknowledge them with HTTP 204 without database or provider work.
3. Once the static-only backend is on Staging, use the
   [historical simulator guide](historical-availability.md). Run both
   Munich West to Mönchengladbach profiles and compare the app with the
   underlying static operator counts. The saved minimum of four free points on the
   McDonald's profile must stay out of the ride. The runner's `--live` flag
   connects to Staging and MapKit only.

### Swiss OCPI refresh

The [December 16 federal notice](https://www.geo.admin.ch/de/neue-daten-16122026)
confirms withdrawal of the OICP JSON downloads. An old URL can still return
HTTP 200 with no EVSEs. Use the [official REST contract](https://github.com/SFOE/ichtankestrom_Documentation/blob/main/How%20to%20query%20ich%20tanke%20strom.md)
at `https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi`. No credentials
are required. Credit `Bundesamt für Energie BFE, ich-tanke-strom.ch`.
[Commercial use requires prior BFE consent](https://www.bfe.admin.ch/de/ich-tanke-strom-api).

**Inventory.** On a due static import fetch all `/locations` pages in order.
Check HTTP 200, OCPI code 1000, UTC response time, `X-Total-Count`, `X-Limit`
and continuity of the next link. Advance by the number returned, including
short pages. A complete valid import replaces the Swiss inventory. Never
merge old OICP rows back in. If validation fails, keep the current projection
and investigate before retrying. Check public Swiss sites by `country=CHE`.
A CPO can have a foreign `country_code`. Count each EVSE once and exclude
`REMOVED` and `PLANNED`. Inspect duplicate IDs, missing power and implausible
coordinates in quarantine. The directory can include empty locations.
Do not use the inline occupancy fields or request `/status`.

## Live status in Germany and Switzerland

**Archived procedures.** All instructions in this section, including the
Staging pilot and worker upgrades, apply only to historical versions.
Do not execute them for this version. Continue with [Build phases](#build-phases).

<details>
<summary>Historical availability checks, pilot and provider procedures</summary>

Cloud Run staging requires schema 33 and a configured private site queue.
Apply the additive migration and worker grants before updating the worker,
then the API. Run the monthly job only on its regular schedule. Verify that
it makes no nationwide MobiData transfer. Retain existing German inventories,
geographic receipts, rejected claims and their original publication dates.
A new database without these proofs will have reduced coverage for reviewed
and geographic exceptions. A local response cannot replace those proofs.

For an unmapped German site, verify one bounded neighbourhood request from
a public register pin. A verified group uses the status in that response.
Inspect the worker-only verified_site_bindings table for structural evidence
only. A later search must use a fresh location response and verify the
equipment. A changed site must trigger a new check within the same deadline.
Exercise the Augsburg fixture with a changed 150 kW group under a 300 kW
filter. An incompatible site, a duplicate ID or a throttled source must
leave the group unknown. No user coordinates or task keys belong in the
durable binding. A failed lookup must never be cached as a negative result.

With a new signed context, verify one fresh observation request per selected
MobiData location, a targeted ViaFrei read for eligible sites and only the
selected Swiss keys. A repeated poll with the same context must reuse the
worker response. A second search within the same minute must produce a
different task name for the same site, including after failure. Verify that
neither national snapshots nor old ViaFrei counts answer the request.
The worker claims an opaque reply key before contacting the source. It
completes failed reads as unknown. Replies expire after 160 seconds and
subsequent worker calls delete expired rows in bounded batches. The API
has read-only access. Backups and handoffs exclude the reply data.

- For each MobiData publisher check `realtime_data_updated_at` in
  `/v1/sources`. Exercise both direct and local reads at five minutes and
  just beyond. A delayed response must not extend the publication's life.
  The worker records `station_feed_expired` with only the provider and age
  in seconds rounded up. Multiple checks can refer to the same publication.
  Check subsequent `station_research` and `station_model_call` events for
  eligible unresolved sites. An old API count must stay out of the result
  even when web research fails. Verify that a healthy neighbour still
  supplies its current count and that an old EVSE event alone causes no
  extra research.
- With a free-EVSE minimum, check that the search waits for pending statuses
  even at parks with enough confirmed free points. A park that fails must
  already be replaced in the first list when another park qualifies. Run
  `testPendingParkWithEnoughReportedFreePointsCanStillLoseItsPlaceBeforeDisplay`
  in `RideCandidateSearchCoordinatorTests` without provider traffic.
- With the minimum off, verify only the final results trigger availability
  lookups and those finish before display. In both modes verify that staying
  on the list, leaving and returning, and opening operator details trigger
  no availability request or change in counts. Start a new search to refresh.

Before handing a filter build to a driver, exercise a cold, mixed-operator
search in the simulator with at least seven ordered parks. Probe two independent
sites and verify no national status refresh starts. Record the elapsed live time,
time to first list, reread batches, distinct task names per queue and number of
worker starts separately. Include a poll across a UTC minute boundary, a
stalled request, a replacement and a partial reading. Use a controlled transport
to repeat the long failure case without contacting providers. A warm second
search or a successful HTTP response alone cannot establish this result.

- One signed search must create at most one German task per distinct public
  target, even on different API instances. Check the private task boundary in
  `site-status-task.test.ts` and the PostGIS fixtures for Augsburg, JET and BFE.
- Simulate a queued site, a stalled response body and an independent replacement
  batch. Each targeted transfer gets ten seconds after admission and one retry
  on timeout. A queued retry must release the relay first. Check that the
  worker has up to 60 seconds after dispatch even after a long queue wait.
  The app stops waiting after 150 seconds per batch (80 for admission, 60 for
  execution and 10 for transport), or earlier as soon as the answer is final.
  At expiry, verify occupied points still count zero and only unresolved points
  count as unknown. Check the first five results and per-operator rows. The
  list must not restart polling after the deadline.
- For Staging, both `nextstop-live` and `nextstop-sites` allow two concurrent
  dispatches each. Search demand must reach only the site queue.
  At a shared source, hold the request slot until the body finishes and
  respect throttling across jobs. Observe queue metadata without request
  bodies. Do not reset a provider lease or clear a shared cache to force a miss.

For repeated reads compare the first and subsequent calls on one API pool
connection. The API keeps an idle connection for 20 seconds to bridge polling
intervals. Check `pg_prepared_statements` in the same session for reuse of
`nextstop_site_status_v1` and verify fresh results after changing the
power, operator or observation time. Record planning and execution separately.
Check the mixed-operator case for a single response containing both the park
counts and the breakdown. Confirm that a second park with a longer retry delay
does not postpone an earlier eligible read. The deadline still applies across
all retries and replacement candidates.

| Worker provider ID | Operator publication | Delivery |
| --- | --- | --- |
| `chargecloud` | [chargecloud, Mobilithek](https://mobilithek.info/offers/980862594474274816) | MobiData BW source `datex2_chargecloud` |
| `tesla_de` | [Tesla Germany, Mobilithek](https://mobilithek.info/offers/953843379766972416) | MobiData BW source `datex2_tesla` |
| `ewe_go` | [EWE, Mobilithek](https://mobilithek.info/offers/1006184570533171200) | MobiData BW source `datex2_ewe`, German EWE EVSEs |
| `enbw` | [EnBW AG, Mobilithek](https://mobilithek.info/offers/907575401287241728) | MobiData BW source `datex2_enbw`, German EBW EVSEs |
| `ionity_ecomovement` | [Eco-Movement, Mobilithek](https://mobilithek.info/offers/955166494396665856) | MobiData BW source `datex2_ecomovement`, all operators at published German locations. The original task and database ID is retained across upgrades. |
| `viafrei` | [Monta (JET)](https://mobilithek.info/offers/963870983660167168), [Ampeco (EDRI)](https://mobilithek.info/offers/972842599324557312), [vaylens (LEW)](https://mobilithek.info/offers/979364650281549824) and [eRound](https://mobilithek.info/offers/961629419076456448) | One public operator site on demand through the [ViaFrei MCP](https://viafrei.de/de/connect). |
| `ich_tanke_strom` | [Swiss Federal Office of Energy (BFE)](https://www.bfe.admin.ch/de/ich-tanke-strom-api) | OCPI Locations for the complete Swiss inventory and the EVSE Status API for selected points. |

### Operator page pilot

**Historical only.** OpenAI research is disabled for all environments and
test classes in this version. The following pilot instructions are inactive.

The pilot used a separate Staging configuration.
The default release sent zero model requests. Run local tests with
`cd backend && node --import tsx --test tests/unit/preferred-*.test.ts tests/unit/site-status-task.test.ts`
and the PostGIS integration suite. No secret is needed for either suite.
Verify the iOS coordinator tests with simulated responses.

For the [hosted-only pilot](../adr/0022-german-live-and-park-availability.md#hosted-only-staging-searches)
skip the feed checks above. Confirm the seven eligible operators use only
the hosted web tool. Other operators must consume no model or feed requests.
Compare raw, visible and power-qualified counts separately. Keep one shared
budget ID and reconcile its reservations before any allowance change.
The 500-call automation limit includes the 160 slots spent before this change.
With `openaiResearch.deviceReviews` enabled, a manual v2 request using a
signed Staging development-device token can proceed at 500/500 without
writing a reservation. The owner manages spending separately. Manual calls
are billable. Their per-call constraints are identical to automated calls.
In `station_model_call`, distinguish `budget=device` from `budget=automation`.
Older unlabelled calls belong to the automation ledger. The
`station_research.reserved` flag records an automation slot only.
Stop the live replay and notify the owner when the call allowance is exhausted
or the API reports a limit. Never reset a budget on release or switch to another key to
bypass it. Both inventory matching and web research use
[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
with `reasoning.effort` set to `low`. Limit each request to 48 KiB of
public site input, 12 hosted tool calls, 8,192 output
tokens, 768 KiB of response and up to 59 seconds. All sites share those limits.
The inventory lookup and reservation consume time from the same deadline.
Keep one second for publication. Check `elapsedMs` on `station_model_call`
for the duration of the request. A reservation is consumed
even on failure. These caps do not enforce a provider-side dollar limit.

On cold starts the sites worker can skip a contiguous prefix of reservations
verified at deployment. A `station_reservation_denied` event records a closed
reason code, attempt count, collisions and elapsed milliseconds. Check those
fields before attributing a missing call to the model. The separate
`station_inventory_lookup` event distinguishes an unavailable local lookup
from an unmatched inventory. Neither includes station or user identifiers.

Use the [seven eligible brands](../research/charging-data-sources.md#optional-staging-operator-page-research).
Up to 20 signed site anchors share a model request. The tool may search beyond
the preferred domains. A web receipt needs a current station counter or
identified outlet evidence. Compare `requested`, `reserved`, `proposed` and
`verified` in the aggregate `station_research` event. Require `directApi`,
`completeOptions` and `partialOptions` to stay zero. The separate
`station_model_call` event contains a fixed
outcome, HTTP status and numeric usage when available. For completed responses,
compare search, open and find actions with the raw decision count. An empty
answer differs from a rejected citation, address, timestamp, count or point.
Compare `hintedSites` with `openedHints`. An action without a URL cannot
prove that a station page was opened. Citation diagnostics distinguish
missing URLs, wrong JET station paths and unmatched actions. For rejected
station counts inspect the operator, count, label and group counters.
These breakdowns are part of the rejection totals. Do not add them twice.
Only numeric diagnostics are retained. The parser skips assistant messages
explicitly marked as commentary and requires exactly one final JSON answer.
For HTTP 429 inspect
the fixed rejection category. Check API credits or spending limits for
`quota`, wait for the applicable request window for `rate_limit` and avoid
inferring either from `unclassified`. No error text or raw provider codes
are logged. No failed request is retried automatically. The event cannot replace
project billing. A disagreement records a web count inconsistent with a
candidate API option. It does not establish which count was correct.
The `verified` field counts accepted decisions. Physical availability may differ.

Exercise an API selection, an individual unknown EVSE, a changed power
rating, complete CCS groups, a conflicting ID, an invalid group sum, a
provider outage, a repeated poll and a refill. Compare the same register
selection with and without `X-NextStop-Availability-Review: 2` on
`POST /v1/charging-parks/availability`. Verify that only opted-in clients
receive changed totals and that the free minimum uses the resulting eligible
points. Compare free, unavailable and unknown counts by operator and park,
including any unknown points omitted from the displayed subtotal. Use
receipts for the same search. Record ambiguous matches separately if a
snapshot lacks the required identity or power detail. Check source
attribution and ensure logs exclude keys, prompts and raw responses.
Keep full live, billing, licensing, privacy and rollback verification open
until the corresponding evidence exists. No operator catalogue rebuild is
needed for this pilot.

For a withdrawn MobiData location, check the HTTP result of the **location**
request separately from the source directory. At Kamen Karree 3 the
former Citywatt location returned 404. The replacement retained all ten
300 kW and both 22 kW identities. Only the exact retired proposal can
be superseded, after checking the new publication, complete equipment,
address, operator, pin and conflicts. A timeout, missing metadata or a
new claim for the same keys cannot establish a replacement.

### Historical Swiss EVSE Status checks

**Live demand.** The private worker resolves up to 64 public register
locations per task. Check the opaque identity in the new projection or the
temporary directory mapping on pre-OCPI projections. Fetch each selected
EVSE through `/status/{country_code}/{party_id}/{location_id}/evses/{evse_uid}`
with up to two concurrent requests per task. No delta is used for selected
keys. A BFE response expires after five minutes. Its last status change
may be older. On 403 or 429 pause requests on that instance for five minutes.
Simulate an outage and check that previously known points return unknown
when the new search has no report.

### German publications

**Archived checks.** Current searches and imports skip these reads.

For staging, fetch `/ocpi/3.0/locations/{locationId}` once per selected
source location. Confirm its publisher, publication scope, identifiers and
equipment. Record provider errors without target IDs or route data. Check
publication lag separately from the last change at an individual EVSE.
The national status publication, delta and shared cache instructions below
apply only to legacy jobs. The identity and conflict rules continue to apply.

The worker checks the source identifier, license, real-time import health and
timestamp in the [MobiData BW source catalogue](https://api.mobidata-bw.de/ocpdb/api/public/v1/sources).
It also verifies the named contributors EWE, EnBW AG and Eco-Movement. EWE,
chargecloud and Tesla Germany publish under CC0. EnBW AG and Eco-Movement use
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The app credits the
publishers, identifies EVSE normalization and credits the [MobiData BW redistribution](https://mobidata-bw.de/dataset/e-ladesaulen)
under [Data Licence Germany – Attribution 2.0](https://www.govdata.de/dl-de/by-2-0).

The German worker reads the relay's materialized status for a complete baseline,
then incorporates explicit changes. It obtains a new baseline daily and after
a change of the active register projection. Eco-Movement establishes its baseline
from published locations in Germany, including points with foreign-issued EVSE
IDs. Subsequent flat status changes must identify the same relay row and EVSE
as the German baseline. A worker upgrading from the IONITY-only baseline
obtains a complete catalogue before applying national updates.
A full reconciliation can withdraw EVSEs
which disappeared. The worker fetches bulk pages sequentially and retries the same
page after HTTP 429 with a delay of at least 10 seconds, then 20 seconds.
Eco-Movement allows a third retry after 40 seconds. A longer `Retry-After`
takes precedence. The worker ends the attempt when the requested delay exceeds
three minutes or the task's download deadline expires. The flat status feed
has a three-minute deadline.
During full reconciliation the Eco-Movement location download has up to 450
seconds within its 540-second task. If the German location count changes
between pages, the worker discards the incomplete inventory and starts one
new scan at the first page. Both scans share the download deadline and byte
budget. When neither scan completes, the previously published inventory
remains active. Other location acquisitions have up to
four minutes. The remaining task time is available for database publication. Chargecloud
supplies status and inventory in the same unfiltered location download. Before
accepting that baseline, the worker verifies that the distinct nested relay EVSE
UIDs cover the flat endpoint's stable count and include its first UID. A failed
check discards the partial result and retries the flat status feed.
See the [MobiData BW bulk access rules](https://mobidata-bw.de/pages/breaking-changes).
Chargecloud and Tesla also support direct anonymous DATEX
publications. Preserve the last accepted state on a download or validation
failure. The source publication, status change, and fetch have distinct clocks.
Keep their original timestamps when inspecting changes or retrying imports.

An exact register EVSE ID must be unique across the pinned projection. For
reviewed installations with anonymous EVSEs, the worker can corroborate an
explicit observation against the complete upstream site inventory. Check the
entire eligible register group and current site evidence before interpreting an
aggregate count. The initial four inventories are listed in [ADR 0022](../adr/0022-german-live-and-park-availability.md).

For German power discrepancies, inspect `source_reference.operatorPower`
on the active normalized point. Compare `originalPowerKW`, `maximumPowerKW`,
the connector list, the publication hash and the EVSE key. Corrections enter
service with a new charging projection. A status refresh alone cannot change
the eligible set. Check the identities on either side of the threshold even
when the count stays unchanged. Test a campus and a food-matched park, then
verify that availability selects the same points. A provider with group
counts only cannot establish a rating for an individual EVSE.

For automatic power-group matching, verify the local catalogue for the operator
and postcode, the current static import time, and the complete distribution of
connectors and power ratings on both sides. A full relay read publishes or
withdraws catalogue locations in the same transaction as the German status
snapshot. A delta can reuse that baseline. A failed or incomplete catalogue
read on a successful full status refresh clears its generic evidence. An
unsupported or ambiguous site can still use exact EVSE matches. For the
Ingolstadt device check, examine the four EnBW EVSEs at Eriagstraße 13 and
compare only its two 300 kW EVSEs to the operator row.

For an unresolved operator, check the worker event `german_site_inventory`.
It records the provider, stage, outcome, fixed reason, HTTP status when
applicable, page and offset, processed and expected row counts, bytes,
accepted sites, retry count and backoff delay. Never log response bodies,
exception messages, URLs, locations, EVSE IDs or search criteria. A successful
read still needs a committed publication. Check `live_task_refresh_failed`
for a failed task and verify the active snapshot and inventory together.

`german_site_catalog_at` dates the last attempt. With neither stored sites nor
a matching `german_geographic_catalogues` receipt, the attempt is unconfirmed.
After five minutes a matching search can trigger recovery even with a valid
status cursor. There is no timer. A confirmed empty directory keeps the normal
24-hour interval. EnBW recovery reads locations with nested states and checks
the EVSE count and first identifier before and after the read. An incomplete
view cannot establish withdrawals. The fallback uses separately checked feeds.
Rate limits and timeouts must not trigger an immediate second national scan.

A direct DATEX status publication contains no static catalogue. During a
transport or dynamic-feed outage it can update status while retaining the
last verified OCPI catalogue for the same projection. It retains the original
catalogue receipt and relay cursor. Repeated direct reads cannot extend the
48-hour limit or skip relay updates. A changed static revision, failed
static health or attribution check, or incomplete inventory reconciliation
withdraws the evidence. To diagnose a brief loss across unrelated operators,
compare the chargecloud catalogue receipt and active snapshot at that instant.

For the former EWE Go identifier series, compare register installation
1021624 in Lauingen with EWE site 393814. Check the two 150 kW CCS points,
the civic address, both pins and the current geographic catalogue receipts
for EWE, Eco-Movement and chargecloud. Check competing sites around both
pins and every active claim on an old ID. The signed availability response
may then count both source outlets together. An individually identified
outlet can still carry its own observation if the site proof fails.

At Augsburg Ost, verify the IONITY site 328996 against the two exact EVSE IDs
ending in 211005 and 211006 and the four installations with the placeholder
street “Augsburg Ost”. Their register coordinates must all be within 200 m of
the source site. At Fastned Friedberg, site 326863, check four physical 300 kW
EVSEs, each with CCS. Two also have a CHAdeMO cable. Compare the power used
by the search at EVSE level and retain the individual connector ratings from
each source. Old single-connector catalogues cannot cover the multi-connector
site until a full inventory has been published by the updated worker. Check
the result through a fresh signed search and its operator availability request.

For Circle K, check the Eco-Movement owner (`Circle K`), operator (`Spirii`),
and `DE*CKE` point identifiers. For mixed CCS/CHAdeMO sites, check the
source's per-cabinet cable IDs, register installation profiles and retained
observations for both CCS and the shared cable after a full import and delta.
At the same address, each inventory must show the same CCS maximum and the
same cabinet connector layout. Compare a shared CHAdeMO cable as a weaker
connector only when both ratings are positive and below the CCS maximum.
A labelled one-outlet Hypercharger installation must contain exactly one
registered EVSE, and the complete cabinet profiles must agree in both
inventories. Keep serials unique across the cabinets being compared. At
Eckental the two spellings of the street differ only in the separators
between words. This comparison still requires the full 50 m geographic
proof, exact civic number and municipality for every register installation.
A match based on coordinates and a different address requires equal cable ratings.
The [Ingolstadt source record](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/318894)
is one example. A full catalogue import makes the new equipment and verified
retail operator associations available to searches. At Bremen Europaallee also verify the three distinct, unlabelled
Hypercharger serials, two EVSEs per serial and the complete 50 m proof.
At the reviewed Alsfeld
location 316755, verify all five cable identifiers, their four physical
outlets and the register connector profiles. The ordinary Eco-Movement
baseline verifies that mapping. At Am Auwaldsee 6, the chargecloud publication
identifies Stadtwerke Ingolstadt Energie GmbH as the owner of the four
300 kW EVSEs and the sister company as operator. A status delta for either cable of the
shared outlet rechecks the published site. In Heuchelheim, E.ON Drive Germany
uses the existing exact EVSE mapping. Both use the shared Eco-Movement import.

The static import also checks confirmed operator capacity as described in
[ADR 0022](../adr/0022-german-live-and-park-availability.md). The ordinary
charging static import reads retained operator evidence locally. A
changed inventory or applicable review can produce a new projection even
when the register file is identical. Status-only deltas do not rebuild it.
Previously issued search contexts still use their original projection.
The monthly charging import also sets the normal update cadence for physical
site capacity. A changed or withdrawn catalogue affects new searches after
the next successful static build. A rollout that needs the new count immediately
must run that build after the operator catalogue is available. The separate
demand-driven status lookup continues to supply occupancy between builds.

The v5 motorway policy needs a new static projection even with unchanged
register files. The importer adds `motorwayServiceArea` to the source reference
of individual qualifying locations. A change of app or API alone cannot add
the evidence to an older projection. To verify a rollout, check the signed
response for both A8 Streitheimer Forst sites at 300 kW. Each should have
six points and `isMotorwayServiceArea: true`, with no opposite pin. Then use
the iPhone simulator to verify that the westbound search retains only Nord
and the eastbound search only Süd. For the existing A96 Lechwiesen pair,
verify the server already selects the matching side with its opposite pin.

The v6 projection fingerprint retains the reviewed carriageway definitions
and adds independent road evidence. Verify six 350 kW IONITY points per
direction at A1 Lichtendorf, with the opposite pin preserved. At Eifel a
300 kW selection should match two EnBW CCS outlets per side. Check that the
50 kW selection fails closed on the unresolved cable grouping. Confirm that
only the selected side's ID was requested.
After a rebuild, check A9 Köschinger Forst with the 300 kW filter in both
directions. Expect six IONITY EVSEs on Ost northbound and six on West
southbound. Verify that only location `321567` or `317042`, respectively,
is requested for IONITY. A minimum of eight qualifying EVSEs must exclude
the stop. A source outage may leave the six statuses unknown while the
selected carriageway remains unchanged.

The static worker stages the pinned catalogue and its eligible sites in
transaction-local tables and collects planner statistics before matching them
against the new register projection. For a build that has written the register
points but has no parks yet, inspect this phase. A national catalogue contains
tens of thousands of sites. Repeated scans of the whole new projection for each
site can exceed the five-minute statement budget. Check for indexed lookups by
geography, location and EVSE identity in the execution plan.

To investigate a count, compare the effective points of the operator within
that projection with its original register rows in `nextstop.provider_records`.
The affected location's `source_reference.confirmedOperatorInventory` records
the site and source, the evidence timestamps, the content hash, and the IDs of
superseded points. When an inventory or register row changes, verify the
operator evidence again before renewing its entry in `confirmed-site-reviews.ts`.
The review must match every contributing record and the complete published
site. A change to a site's name, equipment, identifier, content hash or
uniqueness evidence must prevent reuse of that review.

The `reviewed-capacity` PostGIS integration case replays the December 2026
public inputs against a later register edition with unchanged rows. It
checks the following results before the availability filter and exercises
scoped status reads with simulated replies.

| Operator and site | Expected qualifying positions |
|---|---|
| IONITY, Friedberg, Winterbruckenweg 66 | 16 at 350 kW, 10 at 400 kW |
| Shell, Jettingen-Scheppach, Robert-Bosch-Straße 10 | 6 at 300 kW, excluded at a minimum of 8 |
| Aral pulse, Ingolstadt, Fauststraße 3 | 3 at 22 kW, 1 at 50 kW, 0 at 300 kW |

For the Aral DC unit, verify that a missing or inoperative alternative cable
cannot produce a confirmed free reading. A busy cable excludes that position
even when its other cable reports free. Use the same power threshold when
comparing the operator total with available, unavailable and unknown counts.

Shell Recharge publishes two CCS outlet IDs per verified cabinet at some German sites.
The register repeats the matching `49-02-XXXX-YY` cabinet identifier on both EVSEs.
A new complete Eco-Movement import must confirm the Shell operator and owner, OBN
site number, both distinct outlets and their common source hardware ID. Compare
the entire site, including every cabinet below the selected power minimum, and
check fresh neighbouring-site evidence. Each cabinet must have two equal-power
register EVSEs. A power filter can then count the two readings for a qualified
cabinet. At Dortmund, Schleefstraße, the complete register lists four cabinets,
two at 150 kW and two at 300 kW. The expected denominators are eight at 150 kW
and four at 300 kW. Store the original register identifiers on their EVSEs.

The geographic aggregate compares the full connector-type multiset and EVSE rating
per location. A weaker secondary cable can have a different rating when both
inventories still share a maximum-rated connector on every possible EVSE pairing.
At Fastned Hildesheim the four 300 kW CCS points include two CHAdeMO cables rated
300 kW by the register and 50 kW by the relay. At Dinslaken the register lists two
different postal codes for one pin, which prevents applying that rule to all eight
points. Missing or competing evidence keeps anonymous outlets unknown.

Apply migrations through 0031 and the matching role grants before rolling out the
candidate API and worker. The worker writes `nextstop.german_site_inventories`;
the candidate API and filtered backup role read this table. The active German snapshot records its register projection,
last complete baseline and relay cursor. EWE, EnBW and Eco-Movement lease rows live in
`nextstop.additional_live_refresh_control`. Chargecloud and Tesla share
`nextstop.german_live_refresh_control`.
Swiss leases remain in `nextstop.live_refresh_control` so mixed worker versions
observe the same Swiss lock. Check the last attempt and success by provider,
the active snapshot time and record count, and then the known/unknown counts for
a power-qualified park. Repeat with an unmatchable ID to verify the unknown
path. Candidate search itself performs no provider downloads.

For the 50 m alternative address match, compare the catalogue receipt in
`german_geographic_catalogues` with the active snapshot's
`german_site_catalog_at`. Complete fresh Eco-Movement and chargecloud
catalogues provide the cross-source evidence. EnBW, EWE Go and Tesla also
require their dedicated publication. The two locations must share a postal
code and their operator's full equipment and known identities must agree.
Check both pins for competition within 200 m, including the raw locations in
`german_site_claims`. A status delta preserves the last complete catalogue.
A full replacement without geographic evidence withdraws its receipt.
After upgrading from schema 25, publish a full catalogue from each relevant
feed before testing the geographic match. The existing address and individual
EVSE matches can serve requests while the new evidence is populated.

After enabling Plenitude cable matching, publish a full Eco-Movement
catalogue and rebuild the static register projection. Check the point's
`source_reference.plenitudeCableKeys` in the same order as its register
connectors and verify each against the current source location. For example,
the November 2026 register reports H001304 in both Ingolstadt and Freisen.
Repetition of any cable key leaves that physical point unresolved. Status
deltas reuse the published catalogue and require no extra provider requests.
For Mercedesring 2 in Gersthofen check H001472 and H001485 separately.
The register groups each second CCS cable with a 50 kW CHAdeMO cable.
The source can rate that same auxiliary cable at 51 kW. Verify both
identities and the matching 300 kW CCS maximum before accepting the pair.
Do not assume an installation missing from a publication has been removed.
This rating check uses the existing stored cable keys at query time.
For confirmed pairs verify that a slower, out-of-service CHAdeMO cable
permits a free reading on a qualifying CCS cable. A charging or reserved
alternate blocks that same EVSE. Missing evidence cannot confirm it free.

### Targeted site reads through ViaFrei

**Archived checks.** Current searches and imports do not call ViaFrei.

The authenticated availability request can enqueue `viafrei` with the signed
projection's ID and a public register location ID. Each availability request
can enqueue at most five distinct sites. The private worker looks
up the charging station coordinates in that projection. ViaFrei receives
only public infrastructure coordinates, a fixed 1 km radius, a result limit
and the response language. When several records are returned, a second query
at the matched public station isolates the attribution. If the first response reaches its ten-site limit for JET,
verify the same Monta site in the complete operator directory before isolating
it. EDRI permits unnamed sites, which this directory would omit. Each search
transfer has ten seconds. A timeout or interrupted socket can repeat the
affected step once, with one shared retry per site.
Each worker allows two concurrent site reads and up to
twelve site reads per minute. It honors HTTP 429 backoff. Idle sites produce
no polling traffic.

To diagnose an unknown result, check the operator's complete register site
and the expected publisher, address, distance (at most 100 m), station ID,
total and minimum power in the returned site record. Ambiguous neighbourhoods,
an incomplete selection or an existing per-EVSE observation prevent an
aggregate from filling the row. Each publisher requires its own two publication
credits in the [source matrix](../research/charging-data-sources.md). An
additional or changed licence or a share-alike result cannot supply a count.
For JET Ingolstadt, verify register installations 1139318 and 1139319 at
Am Hochfeldweg 2a against Monta's `site-894279` at 2b before using this
reviewed pair. Both installations must still have two 300 kW CCS points.

For LEW, check the vaylens directory and the isolated status at the same native
site ID. In Augsburg, the 150 kW and neighbouring 22 kW directory stations
each have their own register pin. Match both ratings and both positions before
isolating the 150 kW site at Bürgermeister-Ulrich-Straße 160.
For two published CCS groups at one register pin, check distinct station
IDs, their complete disjoint outlet lists and the count per rating. At
Nürnberger Straße 2 and Ziegeleistraße 2 request only the upper group
for 300 kW. Verify that merged counts retain the oldest source timestamp.
In Friedberg, Winterbruckenweg 55 has two 150 kW points. At number 66
the register and the source disagree on power. A campus can span both addresses.
Evaluate each separately against its own source report. For eRound, require the
same published operator and complete physical inventory,
matching point ratings, and all available register and outlet identifiers.
For sites with multiple power levels regenerate the separate index with
`build-eround-directory.py --input FILE --power-groups` using the pinned
source. Verify the excluded power bound, installation list and isolated
CCS count at Offenburg, Bremen and Wittlich. At Römerstraße 53 the two
300 kW outlets may qualify alone at 200 or 300 kW. At 150 kW two more
CCS outlets qualify, so reject a report limited to the fastest pair.
For a register installation with a repeated EVSE ID, check the two distinct
meter keys, the official installation number, the exact source pin and both
publisher EVSE IDs. Check the full equipment, operator and postcode, competing
sites and conflicting identity claims before counting two outlets. Verify the
current catalogue and the status for that complete site separately. A mismatch
or an ambiguous individual status cannot establish a two-outlet live count.
The December 2026 register and eRound directory provide test cases at
Schutterwälder Straße in Offenburg, Rissener Busch in Hamburg and Bahnhofstraße
in Stadthagen.
The reviewed static directory derives its eligible operators from the source.
To update it, run `python3 backend/src/providers/viafrei/build-eround-directory.py`
from the repository root and verify the source timestamp, hash and scope in the
result. The worker reads live status only for the selected public site. Each
cached eRound observation carries the static publication's SHA-256 digest in
`inventoryHash`. For an alternative installation number, verify each EVSE and
power and check that the disputed number is absent nationwide. At Rösrath,
Hanns-Martin-Schleyer-Straße 1, check eight CCS points at 150 kW and four at
300 kW. An address difference also requires a fresh geographic receipt. The
private worker issues a HEAD to eRound's public static offer at most once per
24 hours on successful demand, then checks the dated filename before reading
a changed version. The body is streamed with a 32 MiB wire limit and 192 MiB
decoded limit. The register check has 28 seconds. The shared catalogue check
has up to 90 more seconds for HEAD, GET and validation, with a 105-second
catalogue lease. The subsequent individual status read uses the ten-second
transfer timeout. Check `nextstop.eround_catalogue` for `known_version`,
`verified_version`, `published_at`, `checked_at`, and `body_hash`. Its site
entries retain possible competing pins. A transfer failure backs off for five
minutes. Replaced evidence and publications older than 48 hours cannot certify
a different address. The cached site's `catalogueHash` binds its reported counts
to the verified version. Other register-aligned sites continue to use their
pinned publication.

For autostrom plus, run the same generator with `--autostrom-plus` to update
the supplemental index. Use `--input` for a previously downloaded complete
eRound file. Keep the base directory pinned so existing metered-pair proofs
retain their original inventory hash. The shared catalogue seed combines
both source digests. The first autostrom plus lookup after an index change
requires a publication checked against both indexes. Concurrent site workers
share the catalogue transfer. A site-specific report carries the supplemental
inventory digest and the current catalogue digest.

Verify Streitheimer Forst at 300 kW with six CCS outlets per side. The
register identifies Autostrom plus GmbH and eRound names Westfalen Weser
Ladeservice GmbH. South uses `DE*AUP*E12701*01` through `DE*AUP*E12703*02`
and north uses `DE*AUP*E13001*01` through `DE*AUP*E13003*02`. An unknown
ID, changed power or missing source identity must prevent a site request.
Retain the source's stale marker even after a successful transfer.
For every ViaFrei publisher check both the site and any selected power
group. Only explicit `stale: false` on each permits a count. With a flagged
report, verify that the corresponding EVSEs stay unknown unless covered
independently. A successful response marked stale ends the lookup for this
search. Check the source flag separately from the time of the last change.

Migration 0025 creates `nextstop.viafrei_site_cache`, keyed by projection and
register location. Check `observation` for the source ID, counts, source time,
fetch time, source stale flag, hash and credits. A 45-second fenced lease
coalesces site reads. A site requiring the shared eRound catalogue extends
its own lease to 135 seconds before checking the alternative address.
A successful count has a 60-second cooldown. On a
transport or validation error the worker retains the previous observation,
marks the failed attempt and waits five minutes before retrying on demand.

At Harburger Berge Ost, Ampeco site 1853 has four 300 kW CCS points. For the
folded register group on the west side, check both official positions against
the stored `distantRegisterPinIds`. They lie 221 and 233 m from the east
site. Each must still belong to the same active register operator and have no
conflicting quarantined entry at that position.

For a 300 kW search, compare both local discovery and retained inventory
results at Fastned Nersingen (four 300 kW EVSEs, two additional 50 kW
CHAdeMO cables) and EnBW Seligweiler (four 300 kW EVSEs, 89129 and 89081).
Count each EVSE once. Repeat at 50 kW to check that the weaker cables
cannot be silently discarded. Different postcodes require all pins within
10 m and clear 200 m neighbourhoods. Check competing claims again before
reusing a binding. See [ADR 0022](../adr/0022-german-live-and-park-availability.md).

For a ViaFrei result at a register site without a house number, compare both
pins, postal codes, the complete EVSE and connector inventory, and each
available register EVSE ID. Check the original publisher on the isolated
status response. A register-derived row in the same ViaFrei search is a
second rendering of the register and cannot confirm the live status.
Verify that both 200 m neighbourhoods exclude a competitor before accepting
the aggregate. Berlin AVUS (Ampeco site 1929, two CCS points at 300 kW) is
a positive control. Münsterland West has a conflicting postcode and equipment.
The source for Bremen site 4181 lacks the register's six individual EVSE IDs.

Schema 0031 retains the original operator names and optional issuer evidence
on unlocated Eco-Movement claims. The evidence records the complete EVSE keys,
verified legal issuer, BDEW directory checksum, source location checksum and
catalogue receipt. An official EVSE issuer with a similar brand name can rule
out only the other reviewed legal issuer. Full catalogue replacement withdraws
outdated evidence. To recheck a single previously ambiguous claim, fetch the
original OCPI location by its existing ID and pass the response, its fetch time
and the expected catalogue receipt to `reconcileUnlocatedIssuer`. It validates
the entire record and updates only the same unlocated claim against that active
receipt. A later source timestamp, different names or a conflicting stored
proof leaves the old claim in place. Site selection validates the proof against
the current snapshot on every read.

A request for a mixed-power selection can also ask the worker to check the site's
public equipment groups. The private task carries a boolean. The worker derives
the thresholds from the complete register inventory. Look for `powerGroups` and
`powerGroupsCheckedAt` in the same site record. Each directly reported group
has its own count, source time and hash. When both complete static inventories
agree on every EVSE ID and rating, the group also records the sorted qualifying
ID and kW pairs in `qualifiedOutlets`. For Pfalzwerke at Am Hochfeldweg 4,
Ingolstadt, minima of 150, 300, 350 and 400 kW select the same six 400 kW
points. The two 50 kW points remain outside these selections. Inspect the
stored pairs when diagnosing a different threshold or an unknown count.
A missing group on a positive whole-site
record can be checked immediately on first demand. After an unsuccessful group
check the worker waits five minutes before checking that group again.
If the transfer of the first power-group response fails while the whole-site
report is identical, the worker can retain a previously visible group with its
original source time and hash and mark it stale. That group stays unknown
until confirmed again. A contradictory, incomplete
or differently attributed response withdraws the group.

A completed check with no verified site clears its previous count and has the
same five-minute cooldown. Conflicting counts at the same source time are
suppressed until a newer observation resolves them. Inspect `staleReportAt`
for retained counts following a failed fetch. Inspect the receipt itself
for rejected ViaFrei counts.
iPhone and CarPlay results omit the age notice and timestamp.
Cleanup runs during requested site reads and removes up to 64 rows
per read for pruned or missing projections after seven days of inactivity.

### Upgrading from IONITY-only to nationwide Eco-Movement coverage

**Historical upgrade only.** Do not start a status refresh for this version.

Both workers use the provider ID `ionity_ecomovement` and share its database
lease. Even a tagged candidate API sends Cloud Tasks to the stable private live
service. While that service runs the IONITY-only worker, an ordinary demand
refresh can remove other operators from the national catalogue. The total
observation count can stay constant because the worker retains withdrawn rows.
Compare the number of sites, distinct operators and usable relay EVSE UIDs with
the candidate's verified national inventory.

A point can reappear with the same status-change timestamp it had before this
withdrawal. For an `absent_from_complete_inventory` marker, the writer checks
the new national full scan against the last real report. It requires the same
source and EVSE identity and checks the order of the reported events. Older
markers reference the prior report by hash in retained snapshot history. Missing
or conflicting evidence leaves the point unconfirmed. An explicit provider
removal continues to take precedence over older observations.

Have the candidate acquire the ordinary Eco-Movement lease and publish a fresh,
complete German feed with its original timestamps. Read the active hash, full
and delta cursors, site counts and unique UID bindings from PostgreSQL. Switch
the stable task target to the new worker while it holds the lease. Verify the
effective traffic before the worker releases the lease normally. If the lease
expires first, read the active state again before retrying.

Search through the app's default endpoint. After a normal demand refresh, read
PostgreSQL again. Confirm the delta cursor advanced, the full cursor stayed
fixed, the national catalogue and UID bindings persisted, and the task released
its lease.

</details>

## Build phases

The static writer commits park-power and campus-power construction separately,
before taking the shared charging/food publication lock. Each SQL build has a
five-minute statement budget. Both functions copy only the target version into
temporary working tables, index their join keys, and collect fresh statistics.
This prevents historical-table estimates for a previously unseen version UUID
from selecting repeated scans over the entire imported country dataset.

After both phases commit, a fixed-table, parameterless security-definer function
refreshes the permanent search tables' join/filter statistics with a 60-second
statement budget. Only the worker receives execution permission; it gains TEMP
permission for its own working tables, not schema ownership or general database
administration. The final transaction checks counts, builds matches against the
currently active food version under the shared publication lock, and atomically
switches the active charging version. Food matching remains inside that lock to
preserve charging/food pair consistency. Neither build phase modifies active rows.

`static-projection-stage` logs contain a fixed stage, started/completed state and
elapsed milliseconds. They contain no provider payload, route or credentials.
The worker role also has a five-minute SQL statement deadline; a deadline aborts
the unpublished work and preserves the active version. Inspect the last started
stage without a completion when diagnosing a slow build.

## Avoiding repeated inputs

`PROVIDER_CACHE_DIRECTORY` holds a bounded cache for the Bundesnetzagentur
CSV. HTTP 304 can reuse a body only after size and hash verification. The
Swiss adapter validates a complete paginated inventory. Its static hash
ignores ordinary status and timestamp changes but detects withdrawals and
planned stations. The retained per-EVSE source payload has its own content
hash.

The dataset hashes provide the first skip check. If raw files changed, validated
records are fingerprinted independently of their order, JSON object key order,
feed envelope and fetch timestamps. Every source-record payload field, normalized
value, quality/identity field, quarantine issue and record multiplicity still
participates. Equivalent inputs reuse the active version and record the checked
raw dataset hash separately; original projection provenance is not overwritten.
Actual source-record changes still rebuild the combined corpus, preserving
cross-provider EVSE deduplication and geographic clustering.

OSM retains its existing HTTP/PBF cache. Changed country extracts still undergo
full parsing; incremental OSM processing is not introduced by this fix.

## Retaining derived search history

Every two minutes the worker attempts at most eight batches of 250 derived rows.
Each batch uses a two-second SQL deadline, a short lock deadline and a nonblocking
publication-lock attempt. It yields when publication or the database is busy.
It resumes at the saved table stage after interruption.

Keep the active version and the two most recently retired complete versions for
rollback, plus every version retired less than seven days ago. The grace period
starts at retirement, not at publication. Versions already retired at migration
receive a full new grace period because their exact retirement time is unknown.
Explicitly failed versions become eligible after seven days; a merely old
`building` version is never assumed abandoned.

Before deleting any derived rows, mark that version pruned. Its pinned search
tokens then fail explicitly instead of returning a partially deleted result. A
database constraint prevents reactivating a pruned version. Cleanup removes only
charging park/campus search rows, memberships, power projections and their food
match cache. Original version metadata, normalized observations, provider records,
quarantines, conflicts and the OSM corpus remain available for audit. This is not
a retention policy for the underlying source/audit evidence.

## Incident diagnosis and recovery

Read current activity and aggregate search diagnostics first. Distinguish an
active CPU/I/O operation from a lock wait and a stale `building` status. Never
print complete query text, bound parameters, routes or secrets. `/health` checks
process liveness; successful synthetic searches establish search health.

On 2026-09-30 the campus-power SQL ran for more than 13 hours while searches hit
the API's 15-second deadline. A separate diagnostic plan estimated one location
for a newly imported version with 134,579 locations. The location-table change
counter of 403,750 was explained by three full inserts of 134,592, 134,579 and
134,579 locations; its cumulative update and deletion counters were both zero.
These counters describe database work, not changes in the real charging network.

For a stuck build, pause the worker, cancel only the verified long-running worker
operation if it remains after disconnect, and preserve the active version. Apply
bounded statistics maintenance and verify synthetic searches before resuming a
corrected worker. Never truncate active tables or rebuild in place. Apply tested
additive migrations and the matching role initializer together. Any rollback must
select a complete version with `search_pruned_at IS NULL`.

The single-VM staging topology still shares CPU/storage resources. Query fixes,
deadlines and bounded cleanup reduce this incident mechanism; they do not provide
infrastructure failover or a general availability guarantee.

## Verified recovery on 2026-09-30

The backend changes were validated with 128 unit tests and all 21 PostGIS
integration tests on PostgreSQL 17.11/PostGIS 3.5.6. Type checking, lint and the
production build passed. The integration cases include a stale-statistics bulk
build, restricted worker permissions, unchanged-input reuse, and interrupted
retention with pinned search tokens.

The corrected backend was installed in
`/opt/nextstop/releases/20260930T145003Z`. Additive migrations used a 500 ms lock
deadline; the minimal new worker grants were committed atomically. A parallel API
on loopback port 3002 passed synthetic searches before a graceful Nginx handoff.
After the normal API on port 3000 passed the same searches, Nginx switched back
and the temporary process was removed only after its requests drained. The auth
process remained running. The worker restarted at 14:54:26 UTC.

The first complete refresh was published at 15:02:31 UTC according to its stage
completion log, approximately eight minutes after worker startup. It contained
134,587 locations, 227,279 normalized charging points, 53,895 fine parks and 50,855
campuses. Measured phases were 43.024 seconds for park power, 39.199 seconds for
campus power, 46.878 seconds for statistics and 31.957 seconds for food matches.
Synthetic public searches with and without a McDonald's filter returned HTTP 200
throughout the sampled import/build phases, with observed response times of
approximately 0.1–1.9 seconds. These samples establish successful searches during
this run; they are not a continuous availability measurement or an SLO guarantee.

This handoff was performed explicitly for the incident. The ordinary
`install-release.sh` still stops API processes during a release; it is not a
general rolling-deployment implementation.

A separate upstream OSM issue was observed during verification: the Swiss
Geofabrik endpoint redirected to `switzerland-260929.osm.pbf/` and returned HTTP
404. Cache files and permissions were intact; the OSM downloader was unchanged.
The active food corpus, published on 2026-09-29 at 05:03 UTC with 3,353 POIs, stayed
available. German conditional requests returned HTTP 304. This incident fix does
not resolve that upstream Swiss redirect.
