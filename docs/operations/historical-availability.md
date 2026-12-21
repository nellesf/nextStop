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

A full replay also checks the previous individual complaints, including
Merklingen at four thresholds, Friedberg, Augsburg, Gersthofen, Nersingen,
Seligweiler, Jettingen, the two A8 Autostrom sides, the A9 stops and
Ingolstadt. Separate positive and negative checks cover the equipment
correction at Aral in Fauststraße. Opposite routes test the Eifel,
Lechwiesen, Lichtendorf and Köschinger Forst service areas. The Berlin
AVUS route has a separate four-point profile for Shell Kaiserdamm 34.
It preserves the original two-point E.ON case if nearer parks displace
Shell from the first five results.

## Reproduction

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

## Reading failures

For the owner's German availability acceptance report, evaluate IONITY,
Aral pulse (including BP Europa), Shell Recharge, JET, Allego and EnBW
at the 65 comparison sites. Include a separate EWE Go breakdown. Keep
observations for other operators in the raw run, including any LEW gaps.
Report them separately from the acceptance figures. The detailed runner
still checks every displayed operator, including partially hidden gaps.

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
