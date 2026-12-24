# Historical charging-stop regressions

The [scenario inputs](../../scripts/historical-simulator/scenarios.json) use
public test coordinates. The [site expectations](../../backend/tests/historical-sites.ts)
pin operator, address, grouping, qualifying EVSE count and carriageway independently
of current occupancy. These fixtures never control the app or backend.

## Required profiles

Every connected replay includes both Munich West to Mönchengladbach profiles.
The current app performs static searches. The saved minimum of four free
points on the second profile is a compatibility check. It must remain on
the saved profile and be absent from the ride and the candidate request.
There are no occupancy requests or free-point decisions.

| Scenario | Minimum power | Driving distance | Minimum points | Saved minimum free | Stop selection |
| --- | ---: | --- | ---: | --- | --- |
| A8Preferred | 250 kW | 100–150 km | 4 | Off | EnBW, JET, EWE Go, Aral pulse or Vattenfall with nearby alternatives |
| A8McDonalds | 300 kW | 50–100 km | 2 | 4 | McDonald's |

Use `--also A8PreferredWide` to repeat the first search at 50–150 km.
This verifies the wider inclusive driving range and operator grouping.
At Seligweiler the static test expects 20 Tesla points at 250 kW.
The [register fixture](../../backend/tests/fixtures/seligweiler.ts) has
16 further points rated at 150 kW. Archived live runs require 36 after
the [power correction](../adr/0022-german-live-and-park-availability.md#single-register-pin-and-a-direct-publisher-owner-decision-2026-12-20).

A full static replay covers 50 scenarios. The original 44 include
Merklingen at four thresholds, Friedberg, Augsburg, Gersthofen, Nersingen,
Seligweiler, Jettingen, the two A8 Autostrom sides, the A9 stops and
Ingolstadt. Separate positive and negative checks cover the equipment
correction at Aral in Fauststraße. Opposite routes test the Eifel,
Lechwiesen, Lichtendorf and Köschinger Forst service areas. The Berlin
AVUS route has a separate four-point profile for Shell Kaiserdamm 34.
It preserves the original two-point E.ON case if nearer parks displace
Shell from the first five results.

Five additional scenarios keep the older test drives reproducible.
`FaustPreferred50x4` uses the preferred-provider filter in Ingolstadt at
50 kW. The original `FaustWest50x4` remains unchanged. `TripBurgau`,
`TripKM240`, `TripKM400` and `TripKM528` start 95, 240, 400 and 528 km
along the current Munich West to Mönchengladbach route. The last checkpoint
uses the recorded distance from Munich. Its remaining distance can change
with MapKit routing. Each checkpoint searches the next 50–100 km at
300 kW with at least two points. The profiles retain their historical free minimum of two.

## Reproduction

Run from the repository root with the [development prerequisites](../development.md).
The offline Node tests exercise the evidence checks without sending searches.
The simulator uses the committed iOS tree with a test-only overlay in a temporary
directory. Set `SIMULATOR_UDID` to an available local iOS simulator.

```sh
(cd backend && node --import tsx --test tests/unit/historical-availability.test.ts)
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --all
```

Offline validation checks the inputs and test harness. For a connected
search, `--live` enables real Staging and MapKit requests. First verify
that the static-only backend is deployed to Staging. Start
`ios/start-simulator-auth-broker.sh` in another terminal for
[Simulator sign-in](../development.md#connected-debug-simulator-search).
Keep the broker running through the test. This does not test device App Attest.

The collector rejects availability endpoints and review headers before
sending the request. Each candidate page must omit both availability
contexts, live timestamps, stale readings, voltage hints and corrections.
The compatibility availability object must mark every point unknown.
The collector sums the static candidate counts for each confirmed operator
across the surviving parks. The app must display those exact counts, with
no status, citations or voltage hints. The checker verifies rank, distance,
operator order, groups, minimum points, totals and the expected public sites.
Investigate any mismatch before changing an expectation.

For a focused connected replay, or for the full serial replay, select one command.

```sh
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --live --also A8PreferredWide
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --live --all
```

The runner prints the private temporary directory containing the test log,
XCTest result bundle and completed static results. It invokes the evidence
check automatically. To repeat the check on
an existing full run without sending any further requests, set
`JOURNEY_JSON` to the absolute path of its local `journey.json` and run

```sh
(cd backend && node --import tsx tests/historical-run.ts --static "$JOURNEY_JSON")
```

For an existing focused run append `--only A8PreferredWide`
or the scenario names requested in that run. Both required profiles and
every additional recorded search are still checked. A focused pass covers
only that selection.

## Archived occupancy runs

Archived results require the original live checks. Omit `--static` in the
Node command for older evidence. It requires the complete 49 scenarios
unless `--only` is used. Static results cannot pass the occupancy check
and archived occupancy results cannot pass the static check.

The Augsburg Ost partial-status regression covers six IONITY CCS points.
The register lists two with exact IDs at Mühlhauser Str. 51c and four
under the site name with house number zero. At 14:21 UTC
on 2026-12-21 the publisher reported three available, two occupied and an
explicit unknown for `DE*IOY*E211003`. Replay both possible anchors with
`cd backend && node --import tsx --test tests/unit/preferred-augsburg.test.ts tests/unit/preferred-named-site.test.ts`.
The tests simulate hosted web answers. A live 4/6 counter for the verified
site resolves the aggregate without assigning the sixth point a state.
A current individual reading can also complete the count. The five known
readings survive a failed lookup, an expired report, a 3/5 subtotal or a
report for a different point.

### Checking the seven operators

The [fixed list](../../backend/tests/historical-operators.ts) contains
95 distinct operator and address groups. These comprise 32 EnBW, 18 IONITY,
15 Shell Recharge, 12 EWE Go, 10 Allego, 5 Aral pulse (including BP Europa)
and 3 JET groups. EWE Go HOCHTIEF Ladepartner is a separate operator. An
operator row with several installation addresses counts once. Address order
and equivalent street abbreviations are immaterial. A different house number
or an incomplete set of addresses cannot satisfy a comparison.

The checker prints separate tables for the fixed 95, further locations of
these seven operators and other operators. Each location counts once per
run. “Always complete” requires valid operator evidence and zero unknowns at
every appearance. A single hidden gap or invalid reading stays visible after
a later success. Hidden gaps are a subset of unknowns. Invalid evidence can
overlap both categories. The checker lists missing comparison sites, even
in a focused run. A full run fails for any missing comparison site. Keep
results from different builds separate.

### Reading archived failures

The scenario audit still checks all operators, including any LEW gaps.
It independently checks routing, park membership and grouping in addition
to the operator evidence summarized above.

- A missing scenario, missing expected site, empty list, interrupted
  search, transport failure, timeout or changed snapshot fails acceptance.
  Investigate real routing, occupancy and catalog changes before updating
  an expectation. A valid empty result still cannot demonstrate coverage.
- The collector compares the final API responses for the same selected
  operator and park members against the app's fixed snapshot. The checker
  verifies each operator's visible number, text, counts and both park totals.
  A comparison with a later publisher reading can differ as vehicles move.
- The app's free minimum counts free and unknown points. The separate coverage
  check flags **every unknown**, including partial gaps hidden in a displayed
  total. A fully occupied park with complete reports has zero unknowns.
  Report gaps by operator, address and number of affected EVSEs to the owner
  and request direction before changing any matching or filtering rule.
- Keep simulator evidence local. When adding a complaint, add public inputs
  and an independent expected site, power group or exclusion. Do not copy
  personal routes, credentials, raw provider responses or live free counts
  into the repository.
