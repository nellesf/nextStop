# Historical charging-stop regressions

The [scenario inputs](../../scripts/historical-simulator/scenarios.json) use
public test coordinates. The [site expectations](../../backend/tests/historical-sites.ts)
pin operator, address, grouping, qualifying EVSE count and carriageway independently
of current occupancy. These fixtures never control the app or backend.

## Required profiles

Every live replay includes both Munich West to Mönchengladbach searches.

| Scenario | Minimum power | Driving distance | Minimum points | Minimum free | Stop selection |
| --- | ---: | --- | ---: | --- | --- |
| A8Preferred | 250 kW | 100–150 km | 4 | Off | EnBW, JET or EWE Go with nearby alternatives |
| A8McDonalds | 300 kW | 50–100 km | 2 | 4 | McDonald's |

A full replay covers 49 scenarios. The original 44 include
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
300 kW with at least two points and at least two eligible for the free filter.

## Reproduction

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

Run from the repository root with the [development prerequisites](../development.md).
The offline Node tests exercise the evidence checks without sending searches.
The simulator uses the committed iOS tree with a test-only overlay in a temporary
directory. Set `SIMULATOR_UDID` to an available local iOS simulator.

```sh
(cd backend && node --import tsx --test tests/unit/historical-availability.test.ts)
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --all
```

The commands above perform no live acceptance. Live mode needs a working
[Staging simulator sign-in](../development.md#connected-debug-simulator-search),
MapKit and an authorized Staging deployment. Start `ios/start-simulator-auth-broker.sh`
in another terminal and keep it open during the live run. This exercises the
simulator authentication path. On-device App Attest requires separate evidence.
Check the [operator page pilot budget](charging-refresh.md#operator-page-pilot)
before a live run. A search can produce several model requests. Successful
operator results alone do not prove that the model ran. Check the anonymous
API usage diagnostics separately. Preserve the same budget across deployments.
The owner's manual iPhone allowance is never available to a test runner.
Use broker credentials for Simulator and scripted API tests. For physical
automation use the current internal test build with
`NEXTSTOP_AUTOMATED_TEST=1` and the `2-automated` review header. Never
automate a manual session or an older device build without this opt-down.
If the automation budget is exhausted, use offline fixtures and record live
replay as deferred until the owner authorizes additional slots.

For a focused live replay, or for the full serial replay, select one command.

```sh
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --live --also Merklingen250 Merklingen300
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --live --all
```

The runner prints the private temporary directory containing the test log,
XCTest result bundle and completed live results. It invokes the evidence
check automatically. To repeat the check on
an existing full run without spending any further API calls, set
`JOURNEY_JSON` to the absolute path of its local `journey.json` and run

```sh
(cd backend && node --import tsx tests/historical-run.ts "$JOURNEY_JSON")
```

For an existing focused run append `--only Merklingen250 Merklingen300`
or the scenario names requested in that run. Both required profiles and
every additional recorded search are still checked. A focused pass covers
only that selection.

## Checking the seven operators

The [fixed list](../../backend/tests/historical-operators.ts) contains
95 distinct operator and address groups. These comprise 32 EnBW, 18 IONITY,
15 Shell Recharge, 12 EWE Go, 10 Allego, 5 Aral pulse (including BP Europa)
and 3 JET groups. EWE Go HOCHTIEF Ladepartner is a separate operator. An
operator row with several installation addresses counts once. Address order
and equivalent street abbreviations are immaterial. A different house number
or an incomplete set of addresses cannot satisfy a comparison.

This focused selection uses 31 searches including the two mandatory profiles.
It covers the addresses found across past runs if MapKit and the active
filters still produce the same stops. It makes no claim about current
occupancy or the full 49-scenario regression.

```sh
python3 scripts/historical-simulator/run.py --simulator "$SIMULATOR_UDID" --live --also \
  ShellKaiserdamm A9South350 MunichA8MG TripAugsburg MunichA9 Friedberg150 \
  FaustPreferred50x4 CircleIngolstadt A1North A1South A96East A96West \
  LichtendorfEast300 LichtendorfWest300 FastnedHildesheim SieverstedtSouth \
  EONAvus CCStadthagen JETLaupheim CircleIdstein CircleSaarbruecken \
  EONFuerstenwalde CircleSuhl CircleAlsfeld EONKarlsfeld TripBurgau TripKM240 TripKM400 TripKM528
```

For more reliable coverage, append `Gersthofen` for EWE Go on Dieselstraße,
`Jettingen` if the restaurant filter may exclude that park, `Merklingen400`
for a second power threshold and `FaustWest50x4` for the unrestricted
Ingolstadt search. Confirm a corrected low-power site with a new qualifying search.
For example, excluding Aral pulse at Fauststraße 3 at 300 kW only verifies
the exclusion. Its 50 kW status needs separate evidence.

The checker prints separate tables for the fixed 95, further locations of
these seven operators and other operators. Each location counts once per
run. “Always complete” requires valid operator evidence and zero unknowns at
every appearance. A single hidden gap or invalid reading stays visible after
a later success. Hidden gaps are a subset of unknowns. Invalid evidence can
overlap both categories. The checker lists missing comparison sites, even
in a focused run. A full run fails for any missing comparison site. Keep
results from different builds separate.

## Reading failures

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
