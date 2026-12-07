# ADR 0022: German operator status and an optional park-wide availability filter

- Status: Accepted
- Date: 2026-12-07
- Owner decision: introduce a minimum number of free EVSEs in Germany and Switzerland, count unknown EVSEs toward it, and stop live lookups as soon as the closest qualifying results are established.

## Data sources

The Bundesnetzagentur register remains Germany's static source. chargecloud and Tesla Germany publish EVSE status through the German national access point. The worker first tries the materialized MobiData BW feed for the operator and falls back to its anonymous DATEX II publication. The two transports describe the same operator data. Switzerland continues to use the BFE static and live feeds. This extends [ADR 0008](0008-initial-charging-data-sources.md).

German live data joins to an exact normalized EVSE identifier that is unique across the pinned static projection. Operator names, nearby coordinates and connector counts cannot establish a match. Missing records, ambiguous identities, conflicting reports and observations outside the five-minute freshness window contribute to the unknown count. A partial delta provides evidence only for the EVSEs it explicitly describes. Each observation retains its source, source record, observed time and fetch time.

## Search and presentation

The optional minimum defaults to off for new and existing profiles and remains independent of minimum power and total EVSE count. It applies to ride drafts on both iPhone and CarPlay. The signed static candidate search still accepts the same criteria from every supported app version. This amends [ADR 0013](0013-informational-availability.md) and the timing of the optional lookup in [ADR 0019](0019-demand-driven-staging-ingestion.md).

1. Find static candidates along the actual route, apply the existing power, distance, park-size and restaurant criteria, and confirm eligible operators with the existing Apple place matcher.
2. With the optional minimum enabled, evaluate **confirmed free + unknown** across all eligible operators of one charging campus. With a restaurant selected, apply the same rule to each fine park before building the final restaurant result. Occupied, reserved and out-of-service EVSEs contribute zero. Each power-qualified, deduplicated EVSE counts once.
3. Check live status in actual driving-distance order, in batches limited by the open result slots. If a candidate fails, check the next one. Stop when five results qualify and no remaining candidate can displace the fifth. A straight-line lower bound can prove this only when it is strictly greater than the fifth driving distance. Restaurant groups may require additional static pages to establish their membership and the distance of their nearest qualifying park.
4. Report confirmed free and unknown separately. A failed or timed-out status lookup uses unknown counts. The displayed result reuses current search readings for the same candidate and operator selection. Later display updates leave the completed search and Apple navigation targets stable.

With the optional minimum off, availability remains informational and the app can request the live overlay after displaying the five results. The backend shares provider snapshots and coalesces refreshes. An upstream provider receives no candidate IDs, operator selections, route, or profile from a driver's search.

## Attribution and operations

The operator publications use CC0. The redistributed MobiData BW dataset requires attribution under Data Licence Germany – Attribution 2.0. The app credits the original publishers and relay and explains the normalization. The [charging refresh runbook](../operations/charging-refresh.md) lists the sources, delivery limits, and database checks.
