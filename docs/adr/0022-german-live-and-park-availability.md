# ADR 0022: German operator status and an optional park-wide availability filter

- Status: Accepted
- Date: 2026-12-07
- Owner decision: introduce a minimum number of free EVSEs in Germany and Switzerland, count unknown EVSEs toward it, and stop evaluating additional parks once the closest qualifying results are established.

## Static searches from 2026-12-23

The owner disabled all live occupancy searches, including OpenAI. This
supersedes the pilot, per-search site reads, live power checks, scheduled
status polling, inline readings and free-point filter described below.
Keep static imports, equipment evidence, expiry cleanup and attributions.
iPhone and CarPlay hide the free minimum and discard it only in the ride
copy. Show full qualifying counts without status, citations or the voltage
hint formerly derived from site readings.

The v1 candidate response marks every qualifying point unknown and omits
both availability contexts. Do not query status snapshots or accept a
continuation from the previous search mode. Keep the existing unavailable
endpoint behavior (404). Private workers validate and acknowledge older
tasks without executing them. Prior pilot reservations remain intact.

The following sections document previous decisions for historical builds.

## Hosted-only Staging searches

On 2026-12-21 the owner selected hosted ChatGPT web research as the sole
availability source for seven operators. This decision supersedes the
feed-first procedure below when the Staging pilot is enabled.

- Use the signed static register to select parks and power-qualified EVSEs.
  Do not dispatch relay power reviews, direct site reads, ViaFrei, Swiss
  status lookups, bulk refreshes or API alternatives. Preserve static
  locations and the existing unknown and free-minimum rules for all operators.
- The API and worker both enforce the exact operator list in
  [researchWebBrand](../../backend/src/domain/research-brands.ts).
  Include EnBW, JET, EWE Go, IONITY, Aral pulse (including BP Europa SE),
  Shell Recharge and Allego. No other operators enter model requests.
- Reuse the hosted tool, public register facts, per-search receipt lifetime,
  address, power, direction and citation checks below. Keep separate keys
  for web-only results and for automated versus manual use. Only accept current
  web evidence. Never combine it with feed states or fall back to earlier
  counts. Where the register cannot establish an unambiguous single site,
  accept only verifiable individual reports on matching public EVSE IDs.
- The owner raised the existing cumulative automation ceiling to 500,
  preserving the 160 previously reserved calls. Keep the existing manual
  device allowance independent. Production and scheduled imports are unchanged.

## Search-scoped site reads

On 2026-12-18 the owner chose targeted live reads for every new search.
For Cloud Run staging this supersedes the shared snapshot, delta, status
cooldown and previous-report fallback rules below and in ADR 0019. Keep
the VM and production transports compatible during rollout.

On 2026-12-19 the owner chose local verification during search. The
following rules replace the monthly German catalogue downloads and their
40-day lifetime in the original site-read policy.

- Import the German register, its conflict and quarantine information, the
  Swiss list and food data on their existing schedules. Do not fetch a
  national operator catalogue as part of this import. Retain the last
  complete structural receipts, including their original dates. Require
  admission within 48 hours of publication for inventory proofs. Existing
  explicit reviews, carriageway pairs, additional cable claims, issuer
  changes and geographic exceptions retain their separate evidence rules.
  A bounded result never certifies a nationwide absence of conflicts.
- For an unassigned operator without a dedicated ViaFrei lookup, use the
  worker to search the five approved MobiData sources in one request. Use
  a public register pin. A 400 m radius includes competitors up to 200 m
  beyond a proposed site. Reject a partial page or more than 100 locations.
  Accept one complete operator publication with matching civic address,
  postcode, municipality, operator and at most 200 m separation from each
  register installation. Check the full equipment, including outlets below
  the power filter, and reserve each identified EVSE before matching the
  remaining outlets as a set. Require the same connector standards and a
  common connector reaching the same maximum. The isolated-site and
  lower-rated accessory exceptions below also apply to local discovery.
  A smaller published inventory requires the additional proof below.
  Reject conflicting identities,
  competing sites, incomplete evidence or unproven cable arrangements.
- Read observations from the same bounded response on success. Schema 33
  stores the verified structural inventory, its public anchor, register
  fingerprint and verification time. Only the worker updates this binding.
  It never stores availability there. Check retained claims, conflicts and
  quarantine across the pinned register on reuse. A subsequent search
  requests a fresh location response and verifies the structural hash.
  Recheck a changed or removed location in the same search when possible.
  Throttling and transport failures leave the status unknown. A correction
  replaces only the proposal against which it was verified.
- Anonymous register slots receive no synthetic EVSE identifiers. Count only
  a power group whose membership, including any unknown remainder,
  exactly equals the qualified register set. No fallback may add counts to another observation or revise capacity
  on the fly. Capacity corrections require independent evidence and a new
  static projection as described below.
- Resolve confirmed operators on the selected parks after static filtering.
  Query MobiData by public location ID for all outlets there. Keep only the
  qualified identities when counting. ViaFrei uses verified public sites
  and equipment groups. BFE supplies status by individual EVSE, grouped in
  private jobs of at most 64 public register locations per candidate and
  operator. Store the static Swiss addressing tuple during import. A previous
  projection may still need a directory lookup. No search calls a nationwide
  status feed or creates a fallback task for one.
- Pin a fresh random nonce in the signed initial search and retain it across
  pages. Only a separate hash per public target goes to the private queue.
  Repeated polls and task deliveries share that key within the search.
  Never expose a route or nonce to an upstream source. The read-only API
  and private worker exchange normalized observations using short-lived
  unlogged rows in schema 32. They expire for reads after 160 seconds, are
  excluded from backup data and are pruned on subsequent work. This keeps
  the earliest replies available through the final poll for a batch.
- A new search requests fresh status even after an unknown result or an
  outage. Respect publisher throttling. Failure, ambiguity and missing
  readings yield unknown. German status-change timestamps still describe
  the event, not the fetch. The publisher may lag behind the physical site.
  Keep the source's freshness flag on each receipt.
- On 2026-12-21 the owner approved a five-minute limit on the publication
  of a whole realtime feed. For each MobiData publisher, compare
  `realtime_data_updated_at` with the time the site worker evaluates the
  response. Accept exactly five minutes. Even an active source with no
  reported errors can have stopped updating. For an older publication,
  keep verified inventory, identities and event times but treat all its
  states as unknown. Apply this to direct reads, local discovery and a
  second inventory lookup during research. The age of an individual
  EVSE's last change remains irrelevant on a current feed.
- Send remaining gaps to the existing hosted review below. An expired
  publication cannot confirm a count via an API choice. Require independent
  current evidence or leave the gap unknown. Keep ViaFrei's explicit
  freshness flags and the Swiss response clock for their respective
  protocols. A receipt timestamp cannot establish publisher freshness.

### Optional Staging availability review

The owner approved extending the Staging pilot to the German operators in
[`research-brands.ts`](../../backend/src/domain/research-brands.ts).
The [source matrix](../research/charging-data-sources.md#optional-staging-operator-page-research)
lists them and their feeds. The generic `other` label still requires an
explicit operator entry. The pilot is disabled by default and unavailable
in production. Other operators and Switzerland retain their existing sources.

- Wait for five distance-qualified groups or the end of the range. Let the
  publisher requests settle first. Review missing, partial and stale results
  only. A complete feed result needs no model call. A refill checks new
  sites only. Freeze the results after filtering until explicit refresh.
- Bundle up to 20 eligible public sites into one private task per round.
  Larger batches fall back to the feeds. Sort by per-site hash to hide route
  order. Atomically claim unseen receipts. Allow one model call only
  when at least one unresolved site remains after the local checks.
  Polls and partial redeliveries reuse those receipts even after failure.
- Reuse a bounded MobiData neighbourhood for equipment and identity checks.
  Require a matching operator, postcode, a location within 200 m and no
  competing site or ambiguous carriageway. Keep public register IDs and
  source IDs separate. A partial inventory can supply distinct, locally
  checked CCS identities for research even when counts or powers differ.
  It cannot establish site capacity or assign a status to an anonymous
  register position. Count a second cable on one EVSE only once.
- On the owner's instruction, settle every conclusive local API inventory
  before requesting a model review. Require one fresh, complete inventory,
  distinct public IDs, matching CCS capacities and all available register
  identities with their powers. Apply the existing local isolation and
  direction checks. Where register IDs are missing, require a matching
  numbered civic address within 50 m, or a coincident operator pin with at
  least one matching official ID at the published address. Different labels
  at that pin must each include a house number. Use the site count only.
  Recheck the eligible point set and the signed power floor at read time.
  Keep the original API provenance and record the result as `direct_api`.
  Neither the site nor its public IDs enter the model request.
- If the acceptance tests demonstrate an incorrect API status for the
  same operator, EVSEs and observation time, switch that operator's
  availability to hosted model research only. Document the evidence and
  regression case. Missing reports, different power selections and later
  observations do not establish an incorrect status.
- Send [public station facts](../privacy/data-flow.md#optional-staging-operator-page-research)
  in one bundled Responses API request. Allow at most 12 hosted tool calls
  and use the remainder of the 60-second worker deadline across all sites
  in the request, reserving one second for publication. Include the public
  register station pin, available status change times, API fetch times and
  validated station links. Prefer the operator's own pages. The hosted tool may
  search the wider public web, including third-party charging maps, by
  address, alternative spelling or public EVSE ID. The worker never fetches
  those pages directly.
- Accept at most one decision per site. A model can select a validated API
  option by index when every outlet has a known state. It can also propose
  individual web readings against a checked inventory or exact register
  identities. Require each ID to be supplied in the request, unique in the
  updates and linked to the applicable inventory. Check the reported state
  label and require explicit CCS equipment evidence for a changed kW value.
  Keep unaffected readings where their identity is established.
- For any participating operator, ask the model to resolve ambiguous
  assignments using the most likely match supported by the public evidence.
  Keep the confidence decision separate from the availability count. Only
  an actual current report supplies that count. The following aggregate
  options require an explicit model choice and are scoped to one search.
  - A wholly replaced ID series needs an isolated matching operator,
    numbered address and complete CCS stock within 50 m. Check all old IDs
    for continued use, conflicting claims and quarantine. Preserve issuer
    validation for known ID migrations. Compare both sets with the power
    floor at read time and reject a partial selection on either side.
  - A separately proven upper CCS group needs a coincident operator pin,
    independent evidence for both named carriageways, matching fast
    equipment and no competing site. Exclude the opposite carriageway
    and all slower outlets. A lower threshold invalidates this receipt.
  - For any operator an otherwise matching numbered address with a
    hyphenated district in one locality can be reviewed within the existing
    200 m bound. Require the complete, identical single-CCS inventory,
    matching register IDs where present, and no competing site or
    directional ambiguity. The district is evidence for review only.
  - Do not offer an anonymous group as free when the separate CHAdeMO
    cable could be using the same bay. A failed inventory check at one
    operator must not suppress independent decisions for the other sites.
  - Keep missing status rows in an otherwise proven inventory as unknown
    without fabricating an observation time. An individual report can
    repair those rows only by the public ID in that inventory.
- On 2026-12-21 the owner approved search-scoped corrections in both
  directions for EnBW, JET, EWE Go, IONITY, Aral pulse, Shell Recharge and
  Allego. Allow a complete current API inventory to correct capacity after
  the model selects the most likely station. No second web counter is
  necessary. A provider without an admissible inventory still needs web
  evidence. For complete API options use an identity decision. Do not
  substitute a website count for that request.
  - Require a unique publisher, distinct reported EVSE IDs, agreement
    with every available register ID, matching CCS ratings, postcode and
    locality, and all current states. Exclude ambiguous sites, carriageways
    and accessory conflicts. Use matching numbered addresses within 50 m.
    Separate nearby addresses only when each has its own exclusive match,
    no competing pin and an independent positive model decision.
  - With no register house number require matching street within 200 m,
    two equivalent CCS connectors per anonymous register slot and a
    complete matching connector profile including AC. Only the publisher's
    distinct observed EVSEs supply the new count.
  - Recheck register membership and the signed kW threshold, then count
    each reported EVSE once. Reject incomplete evidence and reductions
    in previously known free or unavailable counts. Return the corrected
    total only to review v2 clients with the supporting public API URLs.
    Keep the static projection unchanged.
- For a web aggregate require the same unambiguous numbered station address
  and an explicit free fraction. A change to capacity or ratings requires
  exhaustive CCS groups, one per distinct rating, with equipment and free
  fraction labels. Both group totals and group free counts must sum to
  the station values. Never infer per-EVSE states from a station count.
  A second spelling supplied by one isolated API inventory is usable
  within 50 m with the same house number, postcode, CCS count and ratings.
  Accept equivalent localised Shell redirects only for the same numeric
  station on its official origin. Keep the actual opened URL.
  Require third-party station counts to name the matching operator. Prefer
  the station's charging section over unrelated update times for fuel prices.
  A fraction in an operator's availability table requires its verbatim
  heading and matching CCS rating when the cell lacks a status word.
- On 2026-12-21 the owner approved complete live station counts for verified
  sites with multiple public labels. Apply the existing named-site proof
  within 200 m, including two distinct official EVSE anchors and checks
  for conflicting keys, equipment, directions and competing locations.
  The numbered address, exact verified service-area name and single API
  address may identify that same station in the same city and postcode.
  Require the same total and the same distribution of CCS powers. For mixed
  ratings require explicit counts for each rating. Discard partial counters.
  Use the live result once as an aggregate. Never infer which point is
  occupied. A verified individual reading can still repair a missing ID.
  Preserve the existing feed states if research fails.
- Require a validated public HTTPS source URL from a completed hosted page
  action for each web report. Reject ambiguous reuse across stations.
  A search result snippet or a count of installed connectors is insufficient.
  Exclude operability and community fault reports, including the
  GoingElectric station counter, as evidence of live occupancy.
  Bind a JET operator page to the town, street and full house number in
  the station hint, accepting equivalent street abbreviations and spacing
  of a letter suffix. Use the explicit free fraction on the opened page.
  A repeated maximum rating may corroborate an unchanged single-rating
  inventory with the same count, but cannot prove a power or count change.
- Require a snapshot at most 60 seconds old with up to 10 seconds of clock
  skew. For API options use fetch time. An EVSE's last change may be older.
  For web reports use the snapshot publication time when supplied. For an
  explicitly live indicator without a time, record when the response was read.
  Supply the worker's UTC request time and snapshot age limit for comparison.
  Where all sites only need an inventory choice, the model may decide from
  the supplied API evidence without a hosted web lookup. Limit its structured
  response to station keys and option indices in that case.
  The backend cannot independently verify the extracted text or the age of
  an undated counter. The result can be wrong even when these checks pass.
- Clients opt into individual updates and corrected totals by sending
  `X-NextStop-Availability-Review: 2` on the availability request. This
  capability is separate from enabling the Staging pilot. Legacy clients
  keep their existing total. Any web result they receive must cite a single
  preferred operator host.
- Recheck the affected register set and apply the requested minimum power
  to the evidenced outlets or groups before evaluating the park. A partial
  point update must preserve the eligible total and increase the number of
  known states. Changing the total requires complete evidence for the
  resulting selection. Keep corrections scoped to this search. Never sum
  overlapping sources or apply a whole-site count to a subset. Without an
  accepted decision keep valid feed readings and leave gaps unknown. The
  park-wide free minimum, route and grouping rules remain unchanged.
- Attribute accepted web reports to the cited pages and keep feed credit
  for API selections. A third-party citation does not imply operator approval.
  Keep separate API and worker switches, the private site queue and
  short-lived receipts. Reserve a durable numbered call slot in the Staging
  bucket before each automated request. The owner extended the existing Staging
  budget to 150 cumulative calls on 2026-12-21, retaining prior usage.
  The owner then approved one further call for JET Günzburg with GPT-6.3
  Astra at maximum reasoning effort, for 151 cumulative calls.
  The owner subsequently approved 200 cumulative automated calls under
  that same budget ID. Retain all 151 prior reservations.
  See the [runbook](../operations/charging-refresh.md#operator-page-pilot).

On 2026-12-21 the owner restricted this cumulative ceiling to automated
testing. With explicit Staging opt-in, manual use of the internal iPhone
build can request a review independently of the automation ledger. Keep all
existing reservations. The only eligible session is a signed development
device session under [ADR 0015](0015-app-attest-search-authentication.md)
with the current review protocol. Automated hardware tests must opt down
to the automation limit. Keep the queue, deadlines, request size, tool
and output limits, and upstream usage controls for both paths. Neither
the public body nor the signed search context confers this permission.

### ViaFrei freshness (owner decision, 2026-12-20)

Use a ViaFrei count only when the site report and any selected power
group explicitly carry `stale: false`. Apply this rule to every publisher
before aggregating by operator and park. A flagged report contributes
neither free nor unavailable EVSEs. Keep the registered inventory and any
independently verified readings. Unresolved EVSEs remain unknown and count
toward the existing park-wide minimum. Partial display stays unchanged.

Preserve the receipt for diagnostics and finish the lookup for that search.
Do not retry a stale response while polling or substitute a previous count.
The next search may request a new reading. An old status-change timestamp
alone does not disqualify an unflagged report.

### Smaller published inventories (owner decision, 2026-12-19)

For German site lookups, a complete source response can describe fewer
physical EVSEs than the register. Use the reported subset only as evidence
of availability. Keep the full register count per power rating and leave
unreported positions unknown. For example, seven free and two unavailable
out of ten appear as nine reported EVSEs with seven free. Eight count toward
the free minimum. This rule never changes the search projection.

- For local discovery require a unique operator and location, the same civic
  address, town and unrepaired postcode, and all register pins within 200 m.
  Check competing claims, duplicate keys, quarantine and conflicting ownership
  on discovery and reuse. Reserve every official EVSE identity first. Each
  reported outlet must fit a distinct register position with the same power,
  plug standards and a shared connector at the maximum. Reuse only the
  structural binding and fetch new observations on the next search.
- For independently reported cables, retain the provider's physical grouping
  rules. At a verified Spirii site, compare distinct cabinets, allow a missing
  CCS position on a CCS-only cabinet and require every reported mixed cabinet
  to be complete. Its extra CHAdeMO cable may have a lower rating than the
  registered maximum. Check both possible wirings and count only the free
  and unavailable totals supported by both. A session on the secondary cable
  blocks the shared position even above that cable's rating.
- A ViaFrei aggregate may cover fewer EVSEs only for anonymous, homogeneous
  single-CCS JET or EDRI sites. Require one isolated publisher location,
  matching postcode, pins within 50 m, the existing address or missing-number
  proof and the 200 m competitor checks. The unfiltered and power-isolated
  responses must independently confirm the same site, CCS rating and smaller
  positive count. Keep the original aggregate and compare it with the whole
  signed register selection. Other aggregate sources retain their existing
  proof requirements.

Incomplete transmissions, ambiguous sites and conflicting IDs still cannot
certify a subset. Never combine this evidence with an overlapping observation.

### Independent transfer timeouts (2026-12-19)

The owner approved a ten-second timeout from the actual start of each
targeted status transfer and one automatic retry on timeout. This supersedes
the shared search budget. Time spent waiting for dispatch or a relay slot
does not consume the transfer timer. Include the response body. Release a
shared slot before rejoining the queue. Retry only the failed step under the
same task key. Respect cancellation, publisher backoff and evidence checks.
ViaFrei shares its one retry per site with the existing socket-loss recovery.
Swiss retries apply to an individual EVSE. Bulk imports remain separate.

The task envelope allows up to 80 seconds for admission. On 2026-12-21 the
owner extended each worker execution from 40 to 60 seconds and selected
low reasoning effort for GPT-6.3 Astra. Execution starts at dispatch and
includes metadata, validation and retries. An expired first delivery during the polling
window records a terminal unknown without calling the provider. The app
allows ten additional seconds for transport. These are failure safeguards.
A complete answer ends polling
immediately, including when a source cannot resolve a status.

### Local power evidence during search (owner decision, 2026-12-21)

A complete local MobiData publication can now establish an upward or
downward power correction during the search. This supersedes the requirement
to have the operator's national catalogue at projection build time for
these corrections. Do not fetch a national directory to qualify a site.
Keep the published physical count, register identities and original ratings.

- Reuse the geographic, food, preferred operator and carriageway predicates
  at the lowest indexed rating before final power and count qualification.
  Review CCS groups spanning the requested threshold without matching
  retained equipment, or with a relevant conflicting equipment publication.
  Use at most one bounded batch of five public anchors, prioritizing split
  groups near the start of the distance window. This order controls requests
  only. It never ranks results. ViaFrei, special wiring, capacity adjustments
  and directional evidence keep their own rules.
- A complete 400 m discovery, current register, retained claims, conflicts,
  quarantines and verified neighbouring bindings must pass the local checks.
  Require the individual or full-group evidence below. A nearby pin, a
  total or a missing key alone cannot change a rating. Persist only the
  equipment binding and its fingerprint, then verify it on the next search.
- Budget up to 12 seconds inside the 20-second candidate transport for this
  optional step. Keep the 60-second worker limit. Without timely proof keep
  the published projection. A late reply cannot retroactively change the
  selection. Recompute the affected threshold rows, qualifying locations,
  counts and navigation pins before pagination and the client-side filters.
- Reuse the same per-search site reply for occupancy. The signed snapshot
  and availability context pin public anchors. Keep a separate unlogged
  structural copy of the approved register IDs and original and effective
  ratings for up to the one-hour context lifetime. Status expires after
  160 seconds. Reject a missing pinned proof instead of silently
  changing membership between pages. Every new search uses a new reply key.

### Anonymous CCS power groups (owner decision, 2026-12-20)

In addition to the individual rule below, prefer higher or lower operator
ratings for a complete, isolated German CCS site. Use the existing verified
equipment catalogue during the projection build, before applying any power
threshold. No new bulk download or anonymous EVSE identity is required.

- Require an unambiguous operator, town, postcode, house number and street.
  Treat a space before a final German street suffix as optional for ordinary
  inventories (e.g. Nellingerstr. and Nellinger Str.). Preserve number suffixes,
  neighbouring sites, shared-cable evidence and motorway-side exclusions.
- Require the complete neighbourhood receipt, unique source IDs, pins within
  50 m, equal EVSE counts, one CCS plug per position and no competing claim
  within 200 m of either pin. Check quarantined, conflicting, stale and
  duplicate evidence. A publication must cover the register edition.
- Reserve identified EVSEs first. Retain complete equal groups. Only replace
  remaining anonymous groups if one new rating covers all their positions.
  Never split an anonymous rating group by record order. Preserve the original
  rating, connector and source evidence as well as the new site proof.
- Recheck actual membership and read status on demand. A projection correction
  alone establishes no free or occupied state. In Merklingen this makes the
  16 × 350 kW and 8 × 400 kW group selectable without transferring individual
  identifiers. A 400 kW search must use only the latter eight readings.
- When a local publisher page contains extra equipment, preserve its full
  identity, hash and conflict checks. An isolated Allego subset must have
  every registered CCS ID matched at the same pin. At an isolated Aral
  pulse site with anonymous positions, require one uniform rating on the
  complete CCS set, matching civic address and count. A municipality can
  also name its district. Additional lower-rated CHAdeMO entries do not
  contribute CCS positions. Revalidate each selection at search time before
  using the corrected ratings, including downward changes.

#### Single register pin and a direct publisher (owner decision, 2026-12-20)

For a complete anonymous CCS inventory, the two pins may be up to 200 m
apart when all of the following additional conditions hold.

- All register installations have exactly one common position and the
  same full street address as the source. No motorway-side assignment,
  conflicting identifier, other plausible site or incomplete publication
  qualifies. Keep the 50 m limit for other power corrections.
- Verify the direct publisher, operator and issuer of every EVSE. The
  entire published inventory must have one power rating. At least one
  register group must already have that rating. Require equal numbers of
  physical EVSEs and the full neighbourhood proof above.
- A direct publisher can list two equivalent CCS cables on one EVSE.
  Require distinct connector identifiers, matching power, voltage and
  current, and matching owner, operator and native EVSE identity. Preserve
  both cable identities in the equipment fingerprint and count the EVSE
  once. A change to either cable requires a fresh proof.

At Seligweiler, the two positions differ by about 76 m. The 16 register
positions rated at 150 kW and the 20 rated at 250 kW correspond to 36
published 250 kW EVSEs. A 250 kW search must select all 36 before counting
their current statuses. A 300 kW search must select none.

### Operator ratings for identified EVSEs (2026-12-19)

The owner approved an exception to register power precedence in both
directions. Use the individual connector ratings from the live provider's
verified equipment publication when the same EVSE is unambiguous. Apply the
correction before building power thresholds, including points below the
requested minimum in the register. A higher rating can admit an EVSE and a
lower rating can exclude it. Counts, navigation, availability membership and
the free-point filter must refer to the same resulting selection.

Require one exact EVSE identity on each side, matching operator and postal
code, pins within 200 m and the same unambiguous connector types. The
publication must cover the register edition or be newer. Duplicate or
quarantined claims, aggregate counts and ambiguous cable identities cannot
establish a correction. For eRound also require the same verified installation
number. Keep the original ratings, source, times and conflict evidence.

Use the existing inventory snapshot during projection construction. This
requires no extra provider requests. Re-evaluate the evidence on each build.
If proof is missing, keep the register rating. This rule changes neither
capacity nor the search-scoped status lookup. The group rules below still
apply when individual identity cannot be established.

### Qualified inventories and cable reports (2026-12-19)

The following owner decisions refine the full-site checks below. They
change which existing EVSEs receive a status. They neither increase the
number of EVSEs nor override a disputed maximum rating.

- A verified location can supply the complete CCS group meeting the signed
  minimum. Compare the sorted list of all qualifying ratings, the connector
  at each maximum, each available identity and the selected register set.
  Differences confined to slower equipment are acceptable. Ambiguous owners,
  conflicting keys, incomplete membership or an extra qualifying outlet
  invalidate the group. Never transfer an anonymous state to a specific ID.
- A separate, slower CHAdeMO report cannot add an EVSE. Reconcile all such
  cables when the register combines CCS and CHAdeMO. Without a known wiring
  assignment a missing, busy or reserved alternate prevents asserting that
  a possibly shared CCS outlet is free. Preserve confirmed blocked states.
- For a verified pair of cables, a session or reservation on either blocks
  the EVSE. Otherwise require both states and both powers. Among cables
  meeting the minimum, unanimous availability counts as free and unanimous
  outages as unavailable. An outage on a slower cable alone cannot disqualify
  a working CCS cable. Ambiguous or missing evidence stays unknown.
- For a second operator with signed carriageway evidence, recheck both
  inventory hashes, unique ownership and competing claims. Apply the same
  group proof to that operator's own members on the selected side. Request
  status only on that side.
- ViaFrei may split a vaylens site across two CCS ratings. Require distinct
  register IDs at the same pin, uniform two-outlet installations, a complete
  neighbourhood, distinct source station IDs and exact verified membership
  per rating. Combine only disjoint groups, preserve the individual receipts,
  propagate the oldest report and any stale flag. Request only the higher
  group when it alone qualifies. A group total cannot supply individual
  statuses.
- For eRound, a mixed installation group may isolate the complete highest
  CCS rating. Require the signed minimum to exceed every lower rating in
  both inventories, including slower CCS groups. Verify the pinned directory,
  all installation identities and
  claimed keys, proximity, address, operator and absence of rival claims.
  Require the exact qualifying installation list, matching equipment and
  an isolated report for that hardware group. No installation can straddle
  the two groups. Never count slower outlets with a higher group.
- When a public site is discovered on demand, reserve all exact keys even
  below the selected rating. For otherwise matching single-cable CCS groups,
  retain an exclusive lower boundary at the highest disputed power. The
  worker derives the boundary independently of the driver's filter. The API
  checks the signed minimum, exact membership and counts before using the
  receipt. A new search always re-reads the live site.

## Data sources

The Bundesnetzagentur register remains Germany's static source. chargecloud and Tesla Germany publish EVSE status through the German national access point. The worker first tries the materialized MobiData BW feed for the operator and falls back to its anonymous DATEX II publication. The two transports describe the same operator data. Switzerland uses the BFE OCPI Locations and EVSE Status modules under the owner-approved change of 2026-12-18. This extends [ADR 0008](0008-initial-charging-data-sources.md).

German live data joins to an exact normalized EVSE identifier that is unique across the pinned static projection. Operator names, nearby coordinates and connector counts cannot establish a match. Missing records, ambiguous identities and conflicting reports contribute to the unknown count. On 2026-12-07 the owner approved treating the last reported German state as current regardless of the age of its status-change timestamp. MobiData [keeps that timestamp when the state repeats](https://github.com/binary-butterfly/ocpdb/blob/c34c8ee904c6c8b222508fa088d138a440a13551/webapp/services/import_services/base_import_service.py#L103-L132). A German delta changes the EVSEs it explicitly describes; a complete inventory can withdraw missing EVSEs. A failed fetch preserves the last published German state. Swiss status expires five minutes after the BFE status response, even if a later partial refresh updates another EVSE. Each observation retains its source, source record, observed time and fetch time.

On 2026-12-07 the owner approved three additional public feeds and an aggregate for a reviewed operator's complete site inventory. EWE Go and EnBW supply their own status. Eco-Movement supplies IONITY status. The worker reads these through the MobiData BW OCPI API. Exact EVSE matches work across Germany.

On 2026-12-08 the owner extended Eco-Movement coverage to every operator in its
published German locations. Membership follows the source and station country.
New operator names and EVSE prefixes require no configuration change. The
worker credits Eco-Movement for the whole publication. When several feeds
report on the same EVSE, the existing deduplication and conflict rules apply.

The initial reviewed inventories cover EWE Go and EnBW in Reichertshofen and IONITY at Köschinger Forst Ost and West. Each review pins one upstream operator location, its full EVSE identifier set, the corresponding register installation IDs, and each installation's connector, power and point count. Current upstream inventory and the entire selected register group must still agree. Only observations corroborated at that operator location count in the aggregate. Anonymous register slots retain their original identities. Mixed or incomplete selections, changed inventories and conflicting observations fall back to the available individual evidence. Counting takes place in the existing authenticated availability request and retains its park, campus and selected-operator boundaries.

On 2026-12-08 the owner approved automatic matching of a complete operator
location across the supported German feeds. An operator's name, address or pin
alone cannot prove which power-qualified EVSEs reported a state. Compare the
complete public operator inventory with the pinned register, including points
below the requested power. Verify the operator, address, proximity, uniqueness,
and the counts for every connector and power rating. Existing individual
identities must agree. Once the full site matches, use the live keys for the
qualifying groups in the count. Anonymous register slots keep their identities.
Equivalent German street spellings include “Str.”/“Straße”, a house number at
either end of the address and whitespace before its suffix. Preserve the whole
number, suffix and range. For Aral pulse, Shell Recharge, Vattenfall InCharge and CutPower, the brand owner,
published operator, site namespace and every EVSE issuer must corroborate the
registered operator. For Allego's nonstandard register IDs such as
`DEALLEGO002996_1`, confirm the compact spelling against a unique Allego
location, power and source-native status identifier before using the reading.
For ChargePoint register identifiers that omit the E token before a seven-digit
cabinet number or use an explicit E and a hyphen before outlet 1 or 2, require a unique register claim, the
same cabinet in ChargePoint's native site ID, the matching outlet, address,
coordinates, connector and power, and a reading from the identified site.
The register retains its original spelling.

Some Shell register installations put the same cabinet number in both EVSE
fields. Apply the complete-site rule when the Shell site number and all
cabinet numbers match the original operator publication. Each cabinet must
have two distinct published EVSE IDs, two distinct outlet suffixes on the
same underlying hardware identifier, and exactly two CCS points of the same
power in both sources. Verify the complete address, the pins within 50 m,
nearby competing sites and conflicting claims on each cabinet number.
At a higher minimum power, only complete qualifying cabinets contribute.
For example, the Dortmund site at Schleefstraße 15 has eight points at
150 kW or above. Four of those points meet a 300 kW minimum. Preserve both
register slots with their original identities.
For a published German Eco-Movement site with a four-digit postcode missing
the initial zero, use the five-digit spelling in an address or exact-ID
comparison. This repaired spelling cannot establish a geographic-only match.
Incomplete, competing or contradictory evidence leaves the affected points
unknown. Apply the same rule to every operator for which the source supplies
sufficient evidence. For example, two 150 kW and two 300 kW points in Ingolstadt
allow exactly two live keys at a 300 kW minimum. A purely static location has no
reported availability.

On 2026-12-09 the owner approved a 200 m inclusive geodesic radius for this
operator inventory match. A register installation with house number zero can
also qualify when two distinct exact EVSE IDs in the selected park or campus
anchor it to the same operator site. The placeholder street must match the
anchors' register site name, and the published address must contain that name.
The operator, locality, complete equipment inventory and site uniqueness must
still agree. At Augsburg Ost this connects four anonymous installations about
164 m from the two identified IONITY points.

On 2026-12-09 the owner approved an alternative for differing addresses when
both pins are within 50 m inclusive. Verify the same legal operator, postal
code, complete physical equipment and all available point identities. Exclude
a competing site of this operator within 200 m of either pin, across the
register and the available operator publications. The full import retains
locations with insufficient equipment as negative evidence. A city name, map
code or missing house number by itself neither proves nor refutes a match.
Different spellings in the register may represent the same site when both pins
are identical, the original register site designation matches the placeholder
street and two exact EVSE IDs independently identify that same source site.
Check the register records against the content hash of the signed projection.
Keep all equipment and nearby-competitor checks in force.
Distinct motorway directions stay separate. A second publisher corroborating
the same fully identified inventory does not add capacity or occupancy.

For EVSEs with multiple cables, compare the complete set of connector types
per physical EVSE, the EVSE maximum power, and a common connector type that
reaches that maximum in both inventories. This supports the EVSE-wide minimum
power even if sources disagree on a weaker cable's rating. For anonymous points
the proof must hold for every possible pairing in the same equipment group.
On 2026-12-10 the owner approved the same comparison for all operators, including
uniquely proven 50 m geographic matches across differing civic addresses. Exact IDs
must match their own EVSE maximum, complete standard set and a common maximum-rated
standard. Remove these uniquely bound outlets before testing every possible anonymous
pair in the remaining group. A missing neighbourhood receipt, a competing site or a
conflicting address group still prevents a geographic merge. One EVSE identifier
carries one status regardless of the number of its cables.
Separate identifiers reported per cable still require evidence that they share
one physical outlet.

### Isolated sites across postcode boundaries and weaker accessories (2026-12-19)

The owner approved two additional proofs for German operator availability.
Apply them during a search, including when reusing structural evidence.
They do not change capacity, the static projection, carriageway assignment,
eligibility by maximum power or the handling of an unresolved status.

* Different valid five-digit postcodes may identify one site when every
  associated register installation lies within **10 m inclusive** of the
  publisher pin. Require the same verified operator, one consistent register
  site, all available identities, matching qualifying equipment and no
  plausible rival within 200 m of either pin. A repaired postcode cannot
  supply geographic evidence. Preserve the existing 50 m same-postcode rule
  and independent exact-address and identity checks.
* Compare the complete CCS group meeting the signed minimum. A weaker plug
  on the **same EVSE** may be absent from the other inventory only if it
  falls strictly below the minimum. Require the same CCS rating, count and
  identities. Preserve the shared-cable proof for separately reported
  statuses. Never sum plug counts. During local discovery the worker records
  the highest excluded rating without learning the user's filter. The API
  checks it against the signed request on every read.

Use the retained catalogue or bounded neighbourhood evidence. ViaFrei can
also use an isolated, homogeneous, publisher-confirmed CCS group or a
fully identified eRound inventory with current neighbourhood evidence.
Keep conflicting IDs, multiple possible owners, incomplete equipment and
unexplained aggregate connector counts unresolved. No additional public
source, location-specific exception or nationwide status request is required.

The legacy snapshot worker obtains the catalogue from bounded national OCPI downloads. It
publishes each provider's site evidence atomically with its status snapshot.
Search checks that evidence locally, using the existing signed availability
context. Swiss per-EVSE matching and the park-wide minimum retain their existing
semantics.

### Individual motorway service areas in Germany

On 2026-12-18 the owner approved checking the direction of travel for each
motorway rest area even if no corresponding site exists. The 200 m limits for
automatic pairing and clustering stay unchanged. Occupancy and operator identity
are independent of this routing decision.

At import, retain evidence on the register location when its site designation,
address supplement and street identify a motorway rest area or a directed
motorway stop. Exclude ordinary exits and locations explicitly open from both
directions. A station number after the direction is allowed. Do not infer this
from an operator or a display name. No opposite record is required.

For an unpaired candidate, the API sets `isMotorwayServiceArea` only if all
power-qualified lookup locations are marked. The app evaluates the individual
navigation coordinate on the directed MapKit route before confirming operators
or requesting occupancy. See [ADR 0010](0010-routing-and-distance.md).
Existing verified pairs keep the PostGIS direction check and opposite pin for
Apple place matching. Ordinary locations remain subject to the normal corridor,
distance and eligibility rules.

### Opposite motorway service areas in Germany

The owner approved independent availability counts and travel-direction filtering for
paired service areas on 2026-12-09. For automatic pairing, each side must have its own complementary official
site name, motorway number, distinct location and at least two nationally unique register
EVSE IDs. The authority may repeat the motorway number on just one installation at the
same named pin and civic address. Anonymous records must name that side in the register,
share its operator, municipality and postal code, lie within 200 m of that anchor,
and be nearer to it than to the opposite anchor. Both source pins must corroborate
their respective authority anchors within 50 m.
A second operator may join the same carriageway when its official location or street
names that side in the same locality, within 200 m and nearer to its own anchor. Each
operator retains its independent inventory evidence. Fine parks and campuses preserve
these memberships before all power, EVSE and restaurant filters. Germany's right-hand traffic determines which side a route can use.
The directed MapKit line must cross the segment between the opposite and selected pins
once towards its right. Ambiguous intersections and off-motorway routes yield no paired
candidate. Eligible restaurants must also lie on the selected side of that route. Apple place confirmation and navigation exclude items closer to the opposite
side or equally distant from both pins.

Counting anonymous outlets through an automatic pair additionally requires both complete operator inventories,
distinct source site IDs and EVSEs, the corresponding directional addresses, matching
connector ratings on every outlet and every available register identity. Both published
content hashes and neighbourhood receipts must still be current. A third plausible claim,
a conflicting key or a changed opposite inventory withdraws the group evidence. The
immutable register still identifies the two physical sides when live evidence is missing.

On 2026-12-10 the owner accepted two additional proofs at already established opposite service areas.
When a publisher omits the travel directions, both source coordinates must coincide with the respective register anchors. Each side must have at least two nationally unique register EVSE IDs belonging to that source site. The complete equipment, distinct source sites and the existing conflict checks on both sides still apply. A contradictory direction in either source disqualifies this proof.

For carriageway membership, an additional operator can corroborate an anonymous motorway installation through its separately named sites on both sides. A named register installation of that operator must already belong to each side. The additional record must agree on operator and postcode and lie within 50 m of both its own named register neighbour and the operator's named site. Each member must belong unambiguously to just one side. A third plausible inventory, unresolved geographic claim or conflicting direction blocks this assignment. This can resolve a misspelled municipality or a generic motorway street. Each operator's status still needs its own independent EVSE or inventory evidence.

On 2026-12-19 the owner also approved directional evidence for overlapping
neighbourhoods whose anchors are farther apart than 200 m or whose older
installations are nearer the opposite anchor. Require full inventories with
distinct globally corroborated keys, both exact source pins, consistent
directions on all installations, and matching road evidence on both sides.
A second operator may independently identify the road and sides at both
pins. In that case the source may corroborate a direction through the exact
civic address. Reject conflicting signs, competing sites and non-overlapping
neighbourhoods. The directed route still selects the side.

#### Reviewed carriageways with anonymous register slots

The static projection can also separate a pair from existing site reviews
that explicitly identify the motorway. Require exactly two complementary
side names for the same road, operator and site name. Verify every reviewed
installation against a unique active register record with the same operator,
street, house number, municipality, postal code and coordinates. Each side's
installations must be within 50 m of their anchor and closer to their own
anchor. The two anchors must be more than 50 m apart and their relative
positions must agree with the directions.

At A9 Köschinger Forst the two reviewed IONITY anchors are 221 m apart.
This explicit proof allows separation beyond the automatic 200 m pairing
limit. Apply it before clustering so a lower-power installation cannot join
the two sides. A named register street with house number zero may end in a
station number or a matching motorway designation. The existing locality,
distance and nearer-side checks still apply to additional operators.

This decision uses the register and the pinned reviews even during a feed
outage. It provides no occupancy evidence. Request only the selected side's
location and apply the existing complete reviewed inventory checks to its
response.

### Plenitude connector identities in Germany

The German register identifies individual cables with the old Be Charge or
Plenitude issuer and groups them into numbered physical EVSE slots. The
German Eco-Movement publication adds the EVSE marker and uses the Plenitude
issuer. Plenitude confirms the integration of the two brands. Require the
same six-digit cabinet number, cable suffix and connector standard for every
cable on the register EVSE. Require exact integer power except for the
secondary CHAdeMO cable on a shared outlet (owner decision, 2026-12-18).
Both sources must identify the same CCS cable at the same EVSE maximum.
Both CHAdeMO ratings must be positive and no greater than that maximum.
The difference does not change the power filter or add a physical EVSE.
Confirm the named owner
and operator, complete source location, postal code and distance within 200 m.
Every cable identity must occur once across the register and belong to just
one source location. Inactive and quarantined register records can reveal
competing identities. A charging or reserved cable occupies its physical
EVSE. Apply the qualified cable rule above to its complete report.
Unresolved points retain their register capacity. [Plenitude announcement](https://corporate.eniplenitude.com/en/media/press-release/electric-mobility/01-10-2024-Plenitude-launches-On-the-Road-the-new-identity-of-its-e-mobility-solutions).

### Circle K, E.ON and JET in Germany

On 2026-12-09 the owner requested coverage for these three brands. Circle K
and E.ON Drive Germany use the existing Eco-Movement publication. Eco-Movement
can identify Circle K as the owner and Spirii as the platform. For an automatic
Circle K inventory match, require both names, Circle K EVSE IDs and complete
matching equipment, subject to the smaller-inventory rule above.
If Spirii publishes a separate identifier for each cable,
group them by the source's cabinet ID and compare the complete profile of each
cabinet with the register installation. A cabinet can have up to two CCS
outlets sharing one additional CHAdeMO cable. Count each physical position
once. A labelled Hypercharger cabinet serial can be repeated on the two
outlets of that cabinet, or appear once on a verified one-outlet cabinet.
It must occur on only one cabinet in the group. Since 2026-12-19 an
unlabelled serial is also admissible if it matches the exact Hypercharger
format, occurs on both outlets of one cabinet and no other register location,
and the full geographic, civic address and cabinet proofs agree. It never
serves as an EVSE ID.
If the alternate cable could belong to either outlet, report only the
free and unavailable counts supported by both assignments. At the reviewed Alsfeld site, one physical
EVSE has separate CCS and CHAdeMO reports. Count it once. Apply the qualified cable rule above. E.ON Drive
Germany continues to use exact EVSE matches where available.

JET Tankstellen Deutschland and E.ON Drive Infrastructure (EDRI) can also use
site totals supplied by ViaFrei. Establish the complete operator site before
using an aggregate. Every selected EVSE must lack an individual observation.
The signed selection, register inventory and reported EVSE total for that
selection must agree. Require a unique site
within 100 m, the same address including house number, the expected operator
and source publications, and connector counts that reconcile with the total.
For EDRI, the dedicated Ampeco publication can establish the operator when its
brand field is empty. Every counted EVSE on both sides must meet the selected
power minimum. A partial selection of a reported aggregate remains unknown. Preserve the
site report as an aggregate with its own provenance. Use its free, unavailable
and unknown counts only for that operator.

On 2026-12-10 the owner approved an alternative for ViaFrei sites with a missing
or placeholder register house number. Both pins must be within 50 m, the postal
codes must agree, and the isolated operator publication must confirm the complete
physical equipment and power of the registered site. Any available register
EVSE ID needs independent corroboration. A site total alone cannot corroborate
an individual ID. Exclude a second plausible site within 200 m of either pin
in the register, including quarantined claims, and in the available publications.
An incomplete neighbourhood or a folded source row with ambiguous membership
cannot establish uniqueness. For a register-only group the ViaFrei directory
lists every member in `siteIds`. Each canonical pin must match its register
operator digest and an active installation at the same six-decimal coordinates.
Every member must be outside 200 m of all candidate and source pins. A disputed
register location also blocks this evidence. Apply each publisher's existing identity and
licence checks. Use only its site total for the verified operator.

At Berlin AVUS, the register lists two anonymous 300 kW CCS points at
Alte Allee 0. Ampeco reports the same two at the identical pin as Raststätte
Avus, A100. At Münsterland West the postal codes and equipment disagree. At
the Bremen site the Ampeco total does not confirm the six existing register IDs.
Both cases lack sufficient evidence for this alternative.

The Eco-Movement label “E.ON Drive” also occurs on records belonging to another
legal entity. For a record without a usable German pin, keep the original
publisher names. Only distinguish the legal operators when the operator and
owner labels and the issuer of every published EVSE ID support the same
identity. The German issuing registry assigns DE EDR to E.ON Drive GmbH
and DE UFC to E.ON Drive Infrastructure GmbH. An unqualified brand label
alone leaves the possible conflict unresolved.
[BDEW EVSE operator ID register](https://bdew-codes.de/Codenumbers/EMobilityId/DownloadActiveEVSECodes).

At mixed-power sites ViaFrei can publish a separate live count at a public
equipment threshold. The existing verified power-group rule applies when the
register has two or three distinct ratings and each physical EVSE has a single
CCS outlet. Request the higher equipment thresholds only when a search needs a
group, independently of the driver's chosen value. Verify the source site ID,
publisher, source time, physical outlet counts and maximum power against the
whole site and register. A minimum power selection is inclusive. A group can
also serve a lower threshold when the register and the independent source
identify every physical EVSE at the site with the same per-ID power and the
two thresholds select identical sets of (EVSE ID, kW) pairs. This rule
applies across operators. Preserve the threshold and time the source actually
reported. An additional qualifying EVSE requires its own evidence.
Retain the source hash for each group. When a group cannot be verified, the
independently verified whole-site reading still serves whole-site selections.

The dedicated EWE and EnBW publications identify their operators as
`DE*EWE` and `ENBW`. Geographic matching accepts these labels for the
registered legal operators only with the corresponding source and EVSE issuer
on every outlet. For mblty's Tank & Rast locations the legacy register issuer
`MBY` can match the current `MBT` issuer only with an unchanged, unique
station and outlet suffix, verified operator publication and complete matching
site equipment. [Operator identification](https://mblty.de/datenschutzerklaerung-tank-rast-entwicklungsgesellschaft-mbh).

On 2026-12-09 the owner approved an aggregate for EWE Go sites where the
register retains the former `DE*2GO*EMCD` outlet IDs and the dedicated EWE
publication uses the new `DE*EWE` series. Both complete inventories must
identify EWE Go at the same civic address and postcode, with matching
connectors and power for every EVSE. The pins must be within 50 m. The
current register and complete publisher catalogues must exclude a second
EWE site within 200 m of either pin. A duplicated old register ID, a
quarantined claim, or an active publisher claim on an old ID blocks the
aggregate. Use this evidence only when the power filter selects the entire
operator site. Retain the original IDs in both sources and aggregate the
source observations with their timestamps. This decision establishes no
individual correspondence between old and new identifiers.

At JET Ingolstadt the register and the operator identify Am Hochfeldweg 2a.
Monta reports the four 300 kW CCS points at 2b. Accept that spelling for
`site-894279` only when both pinned register installations, their equipment,
all coordinates and the entire reported site still agree. [JET station](https://www.jet.de/tankstellen/ingolstadt/am-hochfeldweg-2a).

At EDRI Fürstenwalde the register repeats house number 2 in the street field.
Use Rebstockstraße 2 for Ampeco site 2251 only with the four reviewed register
installations and their complete equipment. Its eight-point aggregate covers
a 150 kW selection. A separate verified Ampeco response at 300 kW can cover
the four qualifying points.

### Operator-confirmed site capacity in Germany

On 2026-12-09 the owner approved using an operator's confirmed complete
inventory for the number of EVSEs at an unambiguously matched site. The
Bundesnetzagentur register remains the starting point. Apply this rule to
each operator separately, including on campuses shared by several operators.
Keep the original register records and the evidence for the effective count.

The operator must identify its complete physical inventory. Each counted EVSE
needs a unique identity and a verified power rating. Individual status reports,
missing register identifiers, and a count of connectors alone cannot prove
site capacity. An incomplete or contradictory inventory leaves the register
count in place. A missing status for an EVSE in a confirmed inventory counts
as unknown under the existing availability rule.

Use the same effective EVSEs for the minimum power, minimum park size,
per-operator display and availability denominator. Bind the inventory to a
static projection so a search, its later pages and its availability requests
all use the same site capacity. Every static import reassesses capacity from
the evidence held locally. The import needs no national live status download.
Between imports the app checks each selected site's status on demand.

The 2026-12-19 review binds an independent operator confirmation to a
specific publisher, site ID, native ID, location, content hash and complete
set of reported IDs and ratings. The original catalogue must have a successful
neighbourhood check, with the source publication at most 48 hours old when
received. Compare the full set of register slots for the same operator
within 200 m. Require all installation IDs, record hashes, names, addresses,
coordinates, identities, connector types, ratings and multiplicities to
agree with the review. The date of a later register edition alone does not
invalidate unchanged evidence. A changed or missing row, new competitor or
conflicting ID blocks the correction. Replacing anonymous register slots and
adding distinct new EVSEs in the same step requires this complete review.
The anonymous slots never receive invented identities.

For automatic corrections from direct operator publications, carry a prior
correction forward only when its proof belongs to the active projection and
the entire set of participating register locations, register row hashes and
operator inventory hash remains identical. Otherwise require fresh evidence.

At Winterbruckenweg 66 in Friedberg the register dated 2026-11-12 contains
six IONITY installations from 2021 and six from 2024 at identical coordinates.
The [operator's network map](https://www.ionity.eu/de/netzwerk) listed six
350 kW connectors at that position on 2026-12-09. The revised operator map and
[licensed site inventory](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/328831)
now identify six 350 kW and ten 400 kW positions. Keep the six matching
identities, suppress the six anonymous older records and add the ten new
positions. The 350 kW threshold admits 16 and the 400 kW threshold admits 10.
Other operators at the campus retain their own inventories.

At Robert-Bosch-Straße 10, Jettingen-Scheppach,
[Shell site 10024964](https://find.shell.com/de/fuel/10024964-jettingen-scheppach-robert)
confirms six 300 kW CCS positions. Its site number appears in all three
register names. The [source inventory](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/322538)
identifies six EVSEs at this site. Only this verified combination supersedes
the nine anonymous register slots.

At Fauststraße 3, Ingolstadt, [Aral's installation description](https://www.aral.de/content/dam/aral/business-sites/de/global/retail/presse/pressemeldungen/2021/2021-05-05-pm-aral-pulse-ladesaeulen-rewe-ingolstadt.pdf)
confirms a 50 kW DC unit and two 22 kW AC positions. The
[source inventory](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/328482)
has five cable IDs. The [cabinet listing](https://www.goingelectric.de/stromtankstellen/Deutschland/Ingolstadt/REWE-Fauststrasse-Fauststrasse-3/55481/)
and [CITO hardware specification](https://www.compleo-charging.com/fileadmin/Documentcenter/CITO500/_D111XXXXXX__Cito_BM_500_SAM_rev05_en.pdf#page=14)
support treating the DC outlets ending in 0101 and 0102 as alternatives.
Require both to report free before confirming this one DC position free.
Count the separate AC pair ending in 0204 and 0205. The DC unit's auxiliary
AC socket ending in 0103 lacks confirmation as a usable position and stays
outside the count. No position qualifies at 300 kW.

## Search and presentation

The optional minimum defaults to off for new and existing profiles and remains independent of minimum power and total EVSE count. It applies to ride drafts on both iPhone and CarPlay. The signed static candidate search still accepts the same criteria from every supported app version. This amends [ADR 0013](0013-informational-availability.md) and the timing of the optional lookup in [ADR 0019](0019-demand-driven-staging-ingestion.md).

1. Find static candidates along the actual route, apply the existing power, distance, park-size and restaurant criteria, and confirm eligible operators with the existing Apple place matcher.
2. With the optional minimum enabled, evaluate **reported free + unknown** across all eligible operators of one charging campus. With a restaurant selected, apply the same rule to each fine park before building the final restaurant result. Occupied, reserved and out-of-service EVSEs contribute zero. Each power-qualified, deduplicated EVSE counts once.
3. With the minimum enabled, check live status in actual driving-distance order,
   in batches limited by the open result slots. Reject a park immediately if
   reported free plus unknown falls below the minimum. Fill its slot from the
   next candidates. Stop considering additional parks once five results qualify
   and no remaining candidate can displace the fifth. A straight-line lower
   bound can prove this only when it is strictly greater than the fifth driving
   distance. Restaurant groups may require additional static pages to establish
   their membership and the distance of their nearest qualifying park.
   With the minimum off, finish ranking first and request status only for the
   surviving parks in the final results. Status then has no effect on eligibility.
4. On iPhone and CarPlay, show availability alongside each operator's navigation
   option (owner decision, 2026-12-08). A restaurant result combines that
   operator's counts across qualifying parks. Reuse readings for the same
   candidate and operator. A single selected operator can use the park reading
   for that selection. For a mixed park use the verified breakdown returned
   with the total. If some status is known but its breakdown is missing or
   invalid, request the selected operators separately. Each new batch has
   its own polling window.
   Reconcile the rows before filtering. A final all-unknown total needs no
   further lookup. Never attribute a mixed park's total to an individual operator.
5. For display only (owner decision, 2026-12-18), when an operator has at least
   one known status, show only the reported EVSEs, including known unavailable
   ones, and the number reported free. Omit unknown EVSEs from that row and the
   displayed result total. Operators with no known status retain their full
   qualifying count and an unknown indicator. Sum the displayed rows
   for the park or restaurant total. The original counts still apply to all
   filters, including the free minimum, and to availability requests.
6. Show Tesla 800 V capability as an informational result hint (owner decision,
   2026-12-20). Use the existing German Tesla site response and the static
   inventory freshness limit. Require one unambiguous present EVSE with a
   single CCS2 DC cable rated at 800–1,000 V and over 250 through 500 kW.
   The power check conservatively excludes legacy 250 kW equipment. These
   are published ratings, not a measurement or a guarantee of charging speed.
   Never infer voltage from the post generation or from power alone.
   The optional `voltage800` counts cover all qualifying capable EVSEs and
   the subset with known status, including unavailable points. Use the same
   subset as the displayed operator count. Show the capable count only for
   mixed rows. Omit the hint without positive evidence. This introduces no
   filter, ranking change, extra request or change to availability.

On 2026-12-18 the owner approved a fixed availability snapshot for each
completed search on iPhone and CarPlay. Finish all availability checks before
display. If a refresh can still resolve unknown EVSEs at a park that could
qualify, wait for that update even when the confirmed free count already meets
the minimum. Follow each park's retry hint and any endpoint-wide backoff.
An unknown status with no pending update needs no further wait.

Each newly submitted batch has its own 150-second polling window. Repeated
polls for that batch use the same signed context and share the window.
New pages, replacement parks, separate operator lookups and a signed search
restart do not inherit an exhausted window. Route calculations and Apple
place checks are separate. At the deadline for a batch,
retain valid counts, treat the unresolved remainder as unknown and stop
requesting status. Preserve confirmed unavailable counts when applying the
minimum. Check observation validity during search, including Swiss expiry.
After display, keep the same counts in the list and its
details. Elapsed time, returning to the list and resuming the app trigger
neither a new read nor a change to this snapshot. The driver can refresh the
search manually to get a new snapshot.

The backend shares provider snapshots and coalesces refreshes. ViaFrei receives the coordinates of a public charging station for a bounded lookup on demand. The driver's position, route, destination, profile, candidate identifiers and filter criteria stay out of upstream requests. On 2026-12-19 the owner decided to omit the age notice and timestamp from iPhone and CarPlay results. Preserve `staleReportAt` internally for contributing observations following a failed fetch. Excluded ViaFrei observations never contribute timestamps.

On Staging a separate private Cloud Run service and queue handle at most two
site lookups concurrently (owner decision, 2026-12-18). A large catalogue
update cannot occupy either of these slots. German task names use the issue minute of the signed
search and the public refresh target. Rereading a result in a later minute
does not enqueue the same work again. Swiss data can expire mid-search and
retains the rolling task window. For Swiss demand, [ADR 0019](0019-demand-driven-staging-ingestion.md)
defines the bounded set of public EVSE keys and status requests. No search
token is included in a task.

The owner approved four search optimizations on 2026-12-18.

- Reuse a prepared read plan on each physical database connection. Bind the
  selected operators, candidate IDs, projection, power and timestamps anew.
- On Staging, the existing national queue can dispatch two jobs to one worker
  at the original rate. Jobs take turns at a shared source, including reading
  response bodies and respecting throttling. A second job for the same
  provider still needs its lease. Production keeps its single dispatch.
- Return separate pending and retry hints for each selected park. A pending
  source elsewhere in the batch cannot delay an already resolved park. Honor
  endpoint-wide throttling and each batch's deadline. Older responses retain
  their batch-level fallback.
- Read the park totals and operator counts together. Reuse an exact, complete
  breakdown for the displayed snapshot. Keep the park as the unit of eligibility.

## Attribution and operations

The chargecloud, Tesla and EWE publications use CC0. EnBW AG and Eco-Movement use CC BY 4.0. The redistributed MobiData BW dataset requires attribution under Data Licence Germany – Attribution 2.0. The app credits the original publishers and relay and explains the normalization. The [charging refresh runbook](../operations/charging-refresh.md) lists the sources, delivery limits, and database checks.

ViaFrei relays Monta's JET status under CC0 1.0 and Monta's site inventory
under Mobilithek's “Open Data (freie Nutzung)” designation. For Ampeco's EDRI
publication the status carries the open-data designation and the site inventory
uses CC0 1.0. Validate both credits and the licence metadata on each result.
The app credits the original publisher, Mobilithek and ViaFrei. [ViaFrei source directory](https://viafrei.de/de/connect).

On 2026-12-09 the owner accepted the vaylens and eRound CC0 status and inventory
feeds through ViaFrei for targeted demand reads. A LEW Natur directory entry
must identify a single vaylens site. For each eligible eRound operator, link the site's independently published
static operator identity to its complete register installations before accepting
an anonymous dynamic report.
Use isolated single-publisher status, the matching address and coordinates,
complete EVSE counts and compatible equipment. Preserve the source timestamp
and the publisher’s stale flag. Disjoint, individually proven site totals at
different addresses may contribute to the same campus and operator.

For eRound the owner approved the complete individual EVSE inventory as an
alternative when a published installation number is missing or absent from the
pinned German register. Verify every EVSE ID, its CCS equipment and power,
its installation membership, legal operator, postcode, and both sets of pins
within 50 m. Check every disputed number across the nationwide projection and
its quarantined records. Exclude competing register or publisher sites within
200 m of either set of pins, including an incomplete nearby claim. In Rösrath,
eRound reports 2778 for four installations. Eight distinct matching EVSEs
identify the site, including four 400 kW points qualifying at 300 kW.

For a differing civic address, revalidate the complete eRound static offer on
first demand for such a candidate. Share the dated publication and its SHA-256
across workers, check its version on demand after 24 hours, and download the
body once for a changed version. Read all locations to exclude competitors.
A changed version immediately retires evidence from the previous publication.
Geographic evidence expires after 48 hours. A qualifying request then reads
only the identified operator site's live counts from ViaFrei.

On 2026-12-18 the owner authorized autostrom plus via the same eRound
publication. [Westfalen Weser Ladeservice](https://medien.ww-energie.com/pressreleases/westfalen-weser-ladeservice-staerkt-ladeinfrastruktur-durch-partnerschaft-mit-autostrom-punkt-plus-3353255)
operates the backend for multiple brands. Accept its site for Autostrom plus
GmbH only when every individual `DE*AUP*` EVSE, installation membership,
CCS rating, postcode and pin satisfies the identified-site checks above.
An empty published house number is allowed with this proof. Require the
current catalogue and exclude competing sites under either operator name.
The anonymous status must identify the exact eRound site and agree with
its published address, pin and equipment. Keep the two carriageways separate.
A missing identity cannot trigger a national feed import for this operator.
Existing individual observations retain priority over an overlapping total.

On 2026-12-10 the owner approved counting the two physical outlets of an
installation even when the register repeats its EVSE ID on both slots. Each
slot must carry a different valid meter public key. An independent operator
inventory must identify the same single official installation at the same pin,
with the same legal operator, postcode, two CCS outlets and power on each
outlet. It must supply two distinct EVSE IDs, one matching the repeated ID.
Exclude competing installations within 200 m and conflicting installation,
outlet or meter identifiers, including quarantined register records. At
Offenburg the register lists both 200 kW outlets under the same ID while
eRound identifies the complete two-outlet installation. The accepted evidence
supports a two-outlet site total. It cannot attribute an individual source
EVSE ID to either of the two register slots. Revalidate the inventory for a
live count and preserve the original register and publisher evidence.
