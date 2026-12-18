# ADR 0008: Initial charging data sources

- Status: Accepted
- Date: 2026-08-13

## Context

The vertical slice needs at least one real, free, legally usable source without
prematurely integrating all of Europe. Authority and live-data behavior both need
proof.

## Decision

First ingest Germany's official Bundesnetzagentur static register, which validates
German route relevance and the required unknown-availability behavior. Add
Switzerland's official `ich-tanke-strom` static/live API immediately next. Then
prioritize Netherlands DOT-NL, France IRVE, Norway NOBIL, and UK open OCPI/registry.
Use Open Charge Map only as an open-data-filtered attributed supplement.

## Swiss source amendment, 2026-12-18

The owner approved replacing both Swiss OICP files with the official
[ich-tanke-strom REST API](https://www.bfe.admin.ch/de/ich-tanke-strom-api).
The [federal notice of December 16](https://www.geo.admin.ch/de/neue-daten-16122026)
confirms withdrawal of the JSON downloads. Keep the existing provider ID and
use [BFE's OCPI Locations and EVSE Status modules](https://github.com/SFOE/ichtankestrom_Documentation/blob/main/How%20to%20query%20ich%20tanke%20strom.md).
Each complete static import replaces the previous Swiss inventory, including
withdrawals. Never union it with the old files. Use the status module for
availability under [ADR 0019](0019-demand-driven-staging-ingestion.md).

Access is public and requires no API key. Attribute the data to
`Bundesamt für Energie BFE, ich-tanke-strom.ch`. The BFE requires prior consent
for commercial use. The owner's decision covers the technical migration only.

## Alternatives

- Switzerland first: demonstrates live availability sooner but does not cover the
  likely first German journeys.
- Open Charge Map first: broad reach, but mixed licenses/community authority and
  weaker live guarantees complicate the foundation.

## Consequences

The first slice intentionally has unknown German availability and limited country
coverage. The UI must handle that honestly. Provider expansion is incremental and
each source needs a license/quality review.
