# Routing and candidate search

Status: Accepted on 2026-08-13; candidate identity and Apple-place matching
amended through 2026-08-21; passenger-car access amended on 2026-08-24; CarPlay
native-place handoff amended on 2026-09-07; Apple-confirmed operator eligibility
and minimum-EVSE rechecks approved by the owner on 2026-10-02 (ADR 0010).

## Canonical routing rule

MapKit is the sole source for the user-selected route and actual automobile
distance to a candidate navigation coordinate. The backend does not run a second
router in the MVP because different road graphs/options could rank a different
“next five” than Apple Maps.

## End-to-end algorithm

On iPhone, choosing “Suche starten” starts this entire algorithm as one
user action. Re-entering an already prepared view does not implicitly refresh its
stable snapshot; retry and refresh remain explicit after an error or result.

1. Obtain a current location only after explicit in-use authorization.
2. Resolve the destination to an `MKMapItem`.
3. Request automobile directions with alternate routes disabled; use the selected
   `MKRoute.polyline` and record the routing options.
4. Validate and serialize the detailed polyline as a GeoJSON LineString. Reject
   invalid coordinates, degenerate lines, excessive point counts, and routes
   outside the supported region.
5. Obtain or reuse a memory-only short-lived search token. Supported physical
   devices prove the installation through App Attest; a Debug Simulator may use
   only the loopback/IAP broker. The App Attest key exchange is separate from the
   route request and never carries route, profile, or destination data.
6. Send the route plus ride criteria to the backend. Do not send profile name,
   saved destination text, favorites, account ID, or a persistent device ID in the
   search payload.
7. Backend chooses the search entity before any filter or pagination. Select a
   bounded `ChargingCampus` per stable campus ID by default. A selected chain
   or `nearPreferredOperators = true` selects complete-link `ChargingPark` rows.
   These options are mutually exclusive.
8. The static publication has already removed exact, evidence-backed operators
   known to forbid passenger cars before clustering, counting, and navigation
   coordinate derivation. Backend selects the entity's precomputed power
   projection, then applies the entity-wide minimum qualifying EVSE count, the
   exact 5,000 m route-corridor predicate, and the safe origin bound against its
   power-filtered navigation coordinate. A bounding box may prefilter but is never
   the final corridor predicate. For food mode, the 700 m broad cache compares the
   POI with the fine park's base navigation coordinate; the candidate query then
   applies the exact inclusive 500 m check against the power-filtered fine-park
   navigation coordinate and returns the selected restaurant plus attribution.
   In preferred-operator mode, keep fine parks with at least one qualifying
   EVSE within the inclusive 500 m radius of an eligible preferred location.
   Measure to each park's power-filtered navigation point. Defer the requested
   counts to the combined stop. See [ADR 0023](../adr/0023-preferred-operator-stops.md).
9. iOS requests MapKit automobile directions from the current location to each
   candidate navigation coordinate in bounded batches behind a shared rolling
   request gate. In campus mode it applies safe lower-bound stopping after
   every batch, counting only campuses that have also passed Apple confirmation
   and the minimum-EVSE recheck below. In both grouped modes it scans every candidate
   within the selected maximum distance, calculates its exact distance and collects
   complete groups before any charger lookup. Do not freeze an early
   top-five restaurant set or skip later restaurants: subsequent operator/fine-park
   removal can change which restaurants qualify and their representative distances.
   `MKRoute.distance` becomes `actualDrivingDistanceMeters` and includes the
   departure from the main route.
   Candidate enrichment uses a distance-only application interface: a finite,
   non-negative MapKit distance (including zero) does not require a valid corridor
   polyline or travel time. Full route geometry remains mandatory in step 3 for
   the destination route. Both operations and their retries use the same request
   gate within the route planner.
10. Discard exact distances outside the selected range.
11. If a food chain is selected, require the backend-provided OSM match. Opening
    information is optional and not a predicate.
12. With food, assemble the complete original group by stable restaurant POI ID.
    For preferred operators, recalculate the eligible circles after the driving
    range check and resolve overlaps once per park. In campus mode, use the
    complete power-qualified campus. Freeze the original
    representative, operator lookups and member navigation/evidence coordinates as
    the scope for matching, cache reuse and handoff, even if some operators or fine
    parks are later removed from the display.
13. Sequentially resolve each exact operator with the existing bounded Apple charger
    matcher. Retain and count only operators with an unambiguous native match.
    Recheck the selected minimum EVSE count per campus or per restaurant-matched
    fine park. In preferred-operator mode rebuild circles with confirmed anchors,
    confirm smaller groups again and check the combined minimum. Discard units
    below it. Lookup failure or throttling yields a retryable search error;
    cancellation stops the search. Neither outcome is a confirmed no-match.
14. If a free-EVSE minimum is set, check the power-qualified EVSEs of the confirmed
    operators together per campus, per restaurant-matched fine park or across
    the whole preferred-operator group. Check the nearest candidates
    first, up to the number of open slots. Wait for a pending lookup when the
    unknown EVSEs can decide the outcome. Count reported free plus remaining
    unknown EVSEs after that lookup. Replace rejected parks before publishing
    results. See [ADR 0022](../adr/0022-german-live-and-park-availability.md).
15. Rebuild restaurant groups from surviving fine parks and aggregate only their
    confirmed operators. Use the nearest surviving fine park's actual distance for
    the restaurant's displayed distance and ordering. Keep its original complete
    matching scope separate from these reduced display/count values. Use the
    nearest surviving member for preferred-operator groups too. Each surviving
    campus retains its existing actual navigation distance.
16. Sort matches only by actual driving distance ascending, with the stable campus,
    fine-park, or restaurant identity as a non-user-visible deterministic tie-breaker.
17. Return the first five qualifying stops. If fewer exist, return
    fewer. If pagination is not exhausted and correctness cannot yet be proven,
    request the next batch.

### Starting at a charging campus

The Fastned Plech regression starts at the campus navigation coordinate
`49.664160, 11.470720` with 100–150 km, 200 kW, at least eight EVSEs, and no food
filter. MapKit successfully returns zero meters and two identical polyline points
for the start campus. Requiring a full `RoutePolyline` for that candidate rejects
the response before the minimum-distance filter can discard it and turns it into
an unresolved routing failure that blocks later results.

Extract candidate distances independently of corridor geometry and preserve a
confirmed zero in the ride-local cache. The normal range filter then excludes the
start campus. A missing MapKit route remains unresolved; proximity or equal
coordinates never synthesize a zero distance. Regression tests also cover short
positive distances, invalid distances, strict main-route geometry, and the shared
retry/request-gate path.

## Correct pagination and stopping

The backend returns candidates ordered by a conservative lower bound, not a final
rank. The client may stop only when:

- the candidate snapshot is exhausted; or
- in campus mode, at least five Apple-confirmed, minimum-count-qualified campuses
  exist and every unprocessed candidate's provable lower bound is greater than the
  fifth surviving match's actual driving distance; or
- the lower bound exceeds the selected range maximum and ordering guarantees all
  later lower bounds are no smaller.

Both grouped modes need all original groups before matching. Later fine parks
can contribute evidence and counts to an existing group, and Apple confirmation
can remove earlier operators or fine parks. The maximum-distance lower bound
still terminates either search safely. In campus mode one row represents the whole
campus, so the shortcut remains correct after confirmation and count rechecking.

Straight-line origin-to-candidate-navigation distance is a safe lower bound for
road distance. Preliminary route progress is useful for batching but is not, by
itself, a proof
of actual driving distance. iPhone and CarPlay share one rolling request budget for
ride preparation, candidate distances, and their retries. When MapKit reports
`MKError.loadingThrottled`, the gate pauses new directions requests for its
60-second window. One waiting request then tests recovery. The others resume
when MapKit stops reporting the throttle. A second throttle fails the affected search so the
driver never sees an incomplete ranking. Cancelling a search also cancels its
wait. Later searches can retry after the cooldown.

## PostGIS strategy

- Store fine-park and campus search navigation coordinates as
  `geography(Point, 4326)` with GiST indexes.
- Materialize power-filtered fine-park and campus rows for every supported minimum
  power option during atomic projection publication. Campus rows deduplicate EVSEs
  across all constituent fine parks before deriving total/operator counts and the
  minimum-count decision. A multicolumn GiST index starts with the projection ID
  and power threshold before applying the spatial predicate, so retained snapshot
  versions do not expand the current search.
- Treat the 700 m base-navigation fine-park/POI relation only as a completeness
  prefilter. Both base and power-filtered navigation coordinates are member/access
  locations in a <=200 m-diameter fine park, so every exact <=500 m match is
  retained. Campus rows never enter the restaurant join.
- Parse request route as valid `geography(LineString, 4326)`.
- Use `ST_DWithin(powerCandidate.navigationGeog, route.geog, 5000)` for the final
  corridor predicate.
- Use `ST_DWithin(powerCandidate.navigationGeog, origin.geog, maximumDistance)` as
  a safe early lower-bound rejection; final actual driving-distance filtering
  remains on-device.
- Use `ST_Distance` only after `ST_DWithin` narrows the indexed candidate set.
- Use geography `ST_LineLocatePoint`/`ST_LineSubstring` and length only for
  preliminary progress. Never expose it as driving distance.

PostGIS documents that `ST_DWithin` supports geography and uses spatial indexes,
whereas distance/buffer-only patterns are less suitable:
<https://postgis.net/documentation/tips/st-dwithin/>.

## Search filter order

The static projection build first removes exact, evidence-backed locations known
to forbid passenger cars before any park or campus clustering. It then discards
EVSEs below each supported minimum power, deduplicates, and derives count,
operators, static availability, lookup evidence, and coordinates across each fine
park and, independently, across each whole campus. A request reduces work in this
order, subject to query planning:

1. select campus rows by default or fine-park rows for either grouped mode.
   Pin the OSM projection only for restaurants.
2. supported/active projection and exact precomputed power threshold;
3. candidate-wide minimum qualifying EVSE count (one for preferred operators);
4. exact 5 km spatial predicate via GiST and safe origin/maximum-distance bound
   against the same power-filtered candidate coordinate;
5. apply the exact 500 m restaurant predicate after the broad cached POI
   prefilter or use a spatial semi-join to power-qualified preferred locations.
   Both use the power-filtered fine-park coordinate.
6. stable cursor ordering and result-page selection, with one row per campus in
   campus mode;
7. provide the signed availability context for on-demand reads when enabled.

Actual driving-distance predicates and the subsequent Apple-confirmed operator
filter remain on-device. The latter rechecks the EVSE minimum per campus,
restaurant-matched fine park or preferred-operator group
before final grouping, sorting and the five-result cap. Food proximity is exact
PostGIS geography and remains pinned across pagination with the POI projection ID;
Apple restaurant lookup is not an additional food predicate.

## Route changes and refresh

The search uses a route fingerprint and a stable candidate snapshot. It does not
continuously track/re-route or change result order. A user-initiated refresh or a
new destination creates a new route, new candidate snapshot, and new results. The
fingerprint is built from a canonical field order so semantically identical JSON
requests remain compatible across pages regardless of serializer key order.

## Apple charger eligibility and native-place matching

The owner-approved 2026-10-02 amendment runs the existing bounded charger matcher
sequentially during search, before final inclusion and the five-result cap. Only
confirmed operators count toward the rechecked minimum EVSE count. A complete
lookup with no unambiguous match removes the operator; service errors, throttling
and incomplete required passes remain unresolved and produce a retryable search
error. Cancellation propagates without publishing empty or partially filtered
results. Keep native items in memory for the current ride. Reuse confirmed
charger Place IDs on device across launches when the original group and
operator evidence still match [ADR 0010](../adr/0010-routing-and-distance.md).
An invalid ID on handoff triggers a bounded rematch. Extra requests and complete
food-group collection add latency, with no fixed SLA promised.

Restaurant Apple-place resolution remains tap-only. Its OSM identity, not Apple
lookup success, determines food eligibility.
Every charging-place candidate must have Apple's `.evCharger` category. The
primary name-based rules accept a match within 60 m of that operator's qualifying
authority location without address evidence, or within 300 m when street, house
number, and postal code or city match. These primary rules apply in both search
modes.

One catalog-specific exception is directed: an Apple place whose normalized name
is exactly `AMAG Energy Charging` may identify a requested backend operator whose
normalized name is exactly `Autosense`. Only that direction may be within an
inclusive 100 m of a qualifying authority lookup for the requested operator
itself. The reverse direction, equal operator/place names, plain `AMAG`, and every
other AMAG business receive no 100 m exception. No other operator or general group
coordinate can supply that evidence. The candidate must have `.evCharger`,
matching postal code or normalized city, and a stable Place ID. All category-only
and filtered natural-language center requests must complete, and both complete
passes must resolve the same one stable Place ID. In food mode, the charger must
also be within 500 m of the exact grouping restaurant POI. The ordinary 60 m
direct, 300 m exact-address, and 60 m group-fallback rules remain unchanged.

Within either the original power-qualified no-food `ChargingCampus` or one complete
original restaurant-centered group, a local fallback may accept a charger that fails
both primary rules. Its address must share the postal code or normalized city of
the requested operator's qualifying authority evidence. Without food, its
coordinate must be within 60 m of any qualifying campus location and no restaurant
distance applies. With food, it must be within 60 m of any power-qualified location
in a member fine park assigned to the exact current restaurant POI and within
500 m geodesic distance of that POI. A different operator's location is spatial
evidence only; the Apple place itself must still match the requested operator.

Search centers are deliberately narrower than the raw evidence set. Both modes
include the original group's representative navigation coordinate and the requested
operator's authority lookup coordinates. A restaurant group also includes the
deterministic navigation coordinate of every member fine park assigned to the
exact restaurant POI. No-food uses the selected campus navigation coordinate plus
the operator lookups and does not add member-fine-park centers. Deduplicate the
ordered center list with a 75 m minimum separation. Power-qualified raw locations
remain evidence for the <=60 m rule but do not each trigger a MapKit request.

First perform the bounded category-only `.evCharger` searches across those
centers. A primary operator-specific match retains its existing best-match
behavior and may return immediately. Otherwise accept one unambiguous fallback
match after the complete category pass. A failed center makes the pass incomplete
and disables that uniqueness-dependent fallback while a primary match remains
eligible. If that pass has no secure match,
including an ambiguous set of qualifying candidates, perform a second bounded
natural-language search for the requested operator with the same centers,
`.evCharger` filter, and evidence scope. Keep the fully validated pass sets
separate. When the category set is empty, require exactly one stable Place ID in
the natural-language set. When the category set is ambiguous, require exactly one
stable Place ID in the intersection of both sets. Never issue a broad, unfiltered,
or out-of-scope fallback search. Apply the same identity, locality, and distance
rules, including the food-only 500 m restaurant-distance condition. The
second-pass fallback additionally requires every center in both passes to have
completed successfully.

In a restaurant result, any power-qualified location in a member fine park assigned
to the exact grouping restaurant POI may provide spatial evidence. A different
operator's location never provides operator identity. If the applicable rules do
not yield one unambiguous stable Apple place after a complete lookup, remove that
operator from displayed counts and recheck eligibility. Preserve all original
power-qualified group locations as matching evidence even when their operators
or fine parks are later removed. Do not narrow that scope for cached handoff or
widen it to a different group.

After the name-based rules, a unique native charger within 100 m may serve as
the operator's navigation target. The app checks the requested operator's own
register locations, competing nearby chargers and operators, locality, and
the food-distance limit. A reviewed association of register lookups and an
Apple Place ID may resolve an ambiguous site. Power and availability come
from the backend. See [ADR 0010](../adr/0010-routing-and-distance.md#site-level-navigation-when-names-differ).

The 2026-08-20 Wertheim regression fixes the intended boundary: Apple's Tesla
place was 211.5 m from the Tesla authority point, 257.2 m from the exact grouping
McDonald's, and 57.2 m from a power-qualified location of another member fine park
in that restaurant group.

The 2026-08-21 Zuchwil regression fixes the catalog-alias boundary: the Apple
`AMAG Energy Charging` place (observed stable ID `IE82B5E47B23E56E7`) was about
78 m from the requested `Autosense` authority lookup and about 51 m from the exact
grouping McDonald's. It is accepted only through the explicit alias and the same
single ID from both complete passes; the restaurant distance is additional
evidence and does not replace the authority-only 100 m predicate.

## Apple Maps handoff

On iPhone and CarPlay, open a confirmed operator using the same bounded
native-place matcher and confirmed charger IDs, preserving the
original complete lookup scope. Resolve the restaurant only when its action is
selected. Open either native Apple place by stable Place ID. In CarPlay,
“Ladeanbieter wählen” first opens a list of the current result's exact-name operators and aggregated EVSE
counts; selecting a row reuses or resolves only that confirmed operator with its
original matching scope.
“Zum Restaurant” is available only for a matched restaurant and resolves that
exact restaurant. The user starts navigation from Apple Maps. Neither action
automatically starts directions or inserts a restaurant waypoint before the
original destination.

If a cached place cannot be opened, or re-resolution on tap fails, retain the
current snapshot and show a localized error. The same applies to a restaurant
that cannot be matched on tap. Do not fall back to a campus coordinate, substitute
another result, or open the restaurant for a selected operator. The displayed
driving distance remains the search result's MapKit distance to its power-filtered
candidate navigation coordinate; place matching does not recalculate or relabel it.

Cancel pending CarPlay place resolution when the ride/search changes, another
place action starts, or the scene disconnects. Before opening Maps or presenting
errors, verify that the original source screen and selected POI are still current.
The app does not render maneuvers or request the navigation entitlement.

## Error mapping

- no/denied location: explain on iPhone how to grant permission; CarPlay shows a
  concise unavailable state;
- reduced accuracy: request temporary full accuracy only when route/corridor
  correctness requires it and provide clear purpose text;
- destination not found: offer Siri/recent/favorite/profile paths again;
- directions unavailable: retry or change destination;
- backend/partial provider error: use only valid non-expired cached projection and
  label degraded freshness, otherwise retry;
- food provider unavailable: do not claim zero matches; show a retryable POI error;
- confirmed no unambiguous Apple charger: remove only that operator, recheck each
  campus/fine park's EVSE minimum and continue with later eligible candidates;
- Apple charger lookup failure, throttling or incomplete required pass: show a
  retryable search error, never convert it to a confirmed absence or partial result;
- cancellation: stop pending work and publish no empty/partially filtered result;
- no matches: show explicit filter-relaxation actions; change only the selected
  filter after user interaction.
