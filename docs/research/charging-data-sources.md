# Free charging data source research

Initial research: 2026-08-13. German and Swiss authority feeds checked on 2026-08-15.
Swiss OCPI REST contract and BFE usage terms checked on 2026-12-18.
German operator availability checked on 2026-12-07.
“Free/open” here is a technical screening, not legal advice. Re-check terms,
attribution, caching, and redistribution before enabling a provider.

**Current scope (2026-12-24).** Search uses the German register and Swiss
Locations inventory for charging data. Live occupancy, direct power reviews,
cached status reads and OpenAI research are disabled. The preferred-operator
filter includes Aral pulse and Vattenfall through static operator matching.
It is independent of the former pilot's list of research domains.

## Optional Staging operator page research

**Historical pilot only.** The following design and operator list do not
apply to the current version. There are no device or automated model calls.

<details>
<summary>Archived research scope and evidence requirements</summary>

The hosted-only Staging pilot sends up to 20 selected public stations in one
[Responses API web search request](https://developers.openai.com/api/docs/guides/tools-web-search)
per round. The remaining worker time (up to 59 seconds) and 12 hosted actions
are shared across the round. The worker suggests operator domains and
validated station links. It can reuse a reviewed Shell, JET or EWE Go
station page or derive a link from a JET address or Shell number. The hosted tool
can also search public maps such as Ladestopp and PUMP for a station or
individual EVSE. The app and backend never fetch those pages during a
search. Third-party sites may use the same underlying feed.

The [operator list](../../backend/src/domain/research-brands.ts) limits
hosted research to the first seven operators below, through Allego.
The last column describes feed-based deployments outside this pilot.
All remaining rows have static coverage only during the pilot.

| German operator | Preferred search hosts | Prior feed or matching limitation |
| --- | --- | --- |
| JET | www.jet.de | Monta via ViaFrei |
| EWE Go | www.ewe-go.de | EWE Go via MobiData |
| EnBW | www.enbw.com | EnBW via MobiData |
| IONITY | www.ionity.eu, maps.ionity.eu | Eco-Movement |
| Aral pulse | www.aral.de, tankstelle.aral.de | Eco-Movement |
| Shell Recharge | find.shell.com | Eco-Movement |
| Allego | www.allego.eu | Eco-Movement |
| LEW Natur | www.lew.de | vaylens via ViaFrei |
| Plenitude On The Road | www.eniplenitude.de | Eco-Movement, with separate cable identities |
| Fastned | — | Eco-Movement |
| E.ON Drive Infrastructure | — | Eco-Movement and Ampeco via ViaFrei |
| Numbat | — | A static entry alone provides no status |
| Tesla Germany | — | Tesla via MobiData |
| Pfalzwerke | — | eRound via ViaFrei |
| Circle K | — | Eco-Movement, with checks for shared cables |
| Autostrom plus | — | eRound via ViaFrei |

Examples include [JET Günzburg](https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39)
and [Shell Jettingen](https://find.shell.com/de/fuel/10024964-jettingen-scheppach-robert).
A verified API option with a complete status set may supply the count.
Public IDs in an incomplete inventory can guide the search for individual
readings. A web update requires an opened HTTPS page and a matching
supplied EVSE ID or a station-level free fraction at the verified address.
Changed site totals require evidence for every CCS power group. A search
snippet alone is insufficient. A dynamic page may expose no reading and
the model can misread a counter or receive a cached page.
[ADR 0022](../adr/0022-german-live-and-park-availability.md#optional-staging-availability-review)
defines the validation and filtering rules. Confirm website access, reuse,
attribution and privacy terms before wider use. Open-data feed licenses
cover only the respective feed data.

</details>

## Regulatory and European access layer

EU Regulation 2023/1804 (AFIR), Article 20, requires operators to expose specified
static and dynamic charging data through free/unrestricted APIs and Member States
to make it accessible through National Access Points. It requires the European
Commission to establish CEAP by **2026-12-31**. The 2025 delegated/implementing
rules address common API, format, frequency, quality, and future CEAP scalability.

Primary sources:

- [AFIR consolidated text / Article 20](https://eur-lex.europa.eu/legal-content/en/ALL/?uri=CELEX%3A02023R1804-20260108)
- [Regulation (EU) 2023/1804](https://eur-lex.europa.eu/eli/reg/2023/1804/oj/eng)
- [Delegated Regulation (EU) 2025/645](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A32025R0645)
- [Commission announcement of the 2025 interoperability rules](https://transport.ec.europa.eu/news-events/news/commission-enhances-interoperability-and-transparency-of-alternative-fuels-infrastructure-data-2025-04-11_en)
- [EU list of National Access Points](https://transport.ec.europa.eu/transport-themes/smart-mobility/road/its-directive-and-action-plan/national-access-points_en)
- [NAPCORE National Access Point directory](https://napcore.eu/description-naps/national-access-point/)

### CEAP status

No official production CEAP gateway/API was located on 2026-08-13. Official 2025
material still describes technical recommendations and a gateway to be established
by December 2026.

- [EU Publications: CEAP — From concept to implementation](https://op.europa.eu/en/publication-detail/-/publication/132a219e-f3f5-11ef-b7db-01aa75ed71a1/language-en)

Decision: implement national/official providers now and keep CEAP behind the same
provider interface. Validate it rather than switching automatically when a portal
appears.

## Screened provider sources

The table records source capabilities and evaluation decisions. All dynamic
integrations in the table are inactive in this version.

| Coverage | Source | Data/capability | Access/license findings | MVP position |
|---|---|---|---|---|
| EU | Country NAPs through AFIR/NAPCORE directory | Heterogeneous static/dynamic metadata/API catalogs | Statutory open access; protocols and operational quality vary | Discovery layer and country-by-country adapters |
| Germany | Bundesnetzagentur Ladesäulenregister | Authoritative static locations, EVSE/power data; downloadable CSV | Official public register; no useful live availability in the register | Active static inventory |
| Germany | chargecloud and Tesla Germany via Mobilithek or MobiData BW | Dynamic EVSE status for a subset of register points | Operator data CC0. MobiData BW relay under DL-DE/BY 2.0 with attribution. See [ADR 0022](../adr/0022-german-live-and-park-availability.md). | Implemented for exact EVSE matches |
| Germany | EWE Go and EnBW via MobiData BW | German EWE and EBW EVSE status | EWE uses CC0, EnBW AG uses CC BY 4.0. Relay under DL-DE/BY 2.0. | Exact EVSE matches and reviewed complete site inventories |
| Germany | [Eco-Movement via MobiData BW](https://mobilithek.info/offers/955166494396665856) | Last reported EVSE status for all operators at published German locations, including IONITY, Fastned, Aral pulse, Shell Recharge, Circle K and E.ON Drive Germany | Eco-Movement CC BY 4.0, relay under DL-DE/BY 2.0. | Unique register EVSE identities and verified operator inventories. Coverage depends on source reports and register matches. |
| Germany | Monta ApS via Mobilithek and ViaFrei | JET Strom site availability | [Status, CC0 1.0](https://mobilithek.info/offers/963870983660167168) and [inventory, Open Data (freie Nutzung)](https://mobilithek.info/offers/963836072152719360) | Targeted fallback for the full power-qualified JET site. |
| Germany | Ampeco Ltd. via Mobilithek and ViaFrei | E.ON Drive Infrastructure (EDRI) site availability | [Status, Open Data (freie Nutzung)](https://mobilithek.info/offers/972842599324557312) and [inventory, CC0 1.0](https://mobilithek.info/offers/972837891969273856) | Targeted fallback for the full power-qualified EDRI site. |
| Germany | vaylens GmbH via Mobilithek and ViaFrei | LEW Natur site availability | [Status](https://mobilithek.info/offers/979364650281549824) and [inventory](https://mobilithek.info/offers/979363267193040896), CC0 1.0 | On-demand isolated site with verified operator, equipment, address and static source ID. |
| Germany | Hamburger Energienetze GmbH / eRound via Mobilithek and ViaFrei | Site availability for operators with verified eRound inventories, including Pfalzwerke and autostrom plus | [Status](https://mobilithek.info/offers/961629419076456448) and [inventory](https://mobilithek.info/offers/961625658278940672), CC0 1.0 | Bind anonymous availability to confirmed installations or their complete exact EVSE inventories. Differing addresses and autostrom plus sites managed by Westfalen Weser require verification against the current national static publication. A reported power group serves every minimum that selects the same independently identified EVSEs and ratings. |
| France | data.gouv.fr national IRVE base | Large consolidated static CSV/GeoJSON and APIs | Licence Ouverte / Open Licence | Early authority provider after vertical slice |
| Netherlands | NDW DOT-NL | AFIR charging data, locations and dynamic status; OCPI/DATEX/GeoJSON access evolves | Official NAP platform managed for the ministry; open-data downloads/API | High-priority live provider |
| Norway | NOBIL / Enova | Broad Norway/Sweden static and real-time data | Free registered API; CC BY 3.0 NO/NLOD references | High-priority non-EU provider |
| Switzerland | [BFE `ich-tanke-strom`](https://www.bfe.admin.ch/de/ich-tanke-strom-api) | OCPI REST Locations and EVSE Status | Public, attribution required, prior BFE consent for commercial use | Active Locations inventory only |
| UK | National Charge Point Registry + operator OCPI feeds | Registry claims a real-time view; UK rules mandate OCPI reference and availability data | OGL; public machine-readable data free of charge | High-priority adapter; audit registry coverage vs operator endpoints |
| Europe/world | Open Charge Map | Supplemental community/aggregated locations | Free key; records have mixed licensing; `opendata=true` required for open-only results | Fallback/gap analysis, never silently mix non-open records |

## EU-27 discovery inventory

The Commission's October 2025 NAP inventory lists the following discovery portals.
These links establish the national access path; they do **not** by themselves prove
that an AFIR charging dataset/API is complete or production-ready. Each country
still needs the adapter audit described below.

| Member State | National discovery portal from the Commission inventory |
|---|---|
| Austria | <https://www.mobilitydata.gv.at/> |
| Belgium | <https://www.transportdata.be/en/> |
| Bulgaria | <https://www.mtitc.government.bg/en/category/294/national-access-points-transport-related-data> |
| Croatia | <https://www.promet-info.hr/> |
| Cyprus | <https://www.traffic4cyprus.org.cy/> |
| Czechia | <http://registr.dopravniinfo.cz/en/> |
| Denmark | <https://nap.vd.dk/> |
| Estonia | <https://tarktee.mnt.ee/> |
| Finland | <https://www.finap.fi/> / <https://www.digitraffic.fi/> |
| France | <https://transport.data.gouv.fr/> |
| Germany | <https://mobilithek.info/> |
| Greece | <https://www.nap.gov.gr/> |
| Hungary | <https://napportal.kozut.hu/> |
| Ireland | <https://data.gov.ie/> |
| Italy | <https://www.cciss.it/> |
| Latvia | <https://www.transportdata.gov.lv/> |
| Lithuania | <https://maps.eismoinfo.lt/> |
| Luxembourg | <https://data.public.lu/en/> |
| Malta | <https://geoservices.transport.gov.mt/egis> |
| Netherlands | <https://ntm.ndw.nu/> plus charging-specific DOT-NL |
| Poland | <https://dane.gov.pl/en/dataset/1739> |
| Portugal | <https://nap-portugal.imt-ip.pt/nap/home> |
| Romania | <https://pna.cestrin.ro/> |
| Slovakia | <https://www.zjazdnost.sk/> |
| Slovenia | National Traffic Management Centre NAP (see Commission inventory) |
| Spain | <https://nap.mitma.es/> / <https://nap.dgt.es/> |
| Sweden | <https://www.trafficdata.se/> |

Source: [European Commission ITS national-access-point inventory (October 2025 PDF)](https://transport.ec.europa.eu/document/download/963c997d-efd9-40ae-a38b-5d4b935bdfcf_en?filename=its-national-access-points.pdf).

For each country before implementation: locate the AFIR dataset/API, confirm EVSE
semantics and static/dynamic fields, test authentication/rate limits/pagination,
record license and attribution, measure freshness/completeness, and only then enable
the adapter. The inventory is a discovery mechanism, not a single harmonized feed.

### Primary source links

- Germany: [Bundesnetzagentur E-Mobilität and CSV](https://www.bundesnetzagentur.de/DE/Fachthemen/ElektrizitaetundGas/E-Mobilitaet/start.html)
- France: [National IRVE dataset](https://www.data.gouv.fr/datasets/base-nationale-des-irve-infrastructures-de-recharge-pour-vehicules-electriques)
- Netherlands: [DOT-NL](https://english.ndw.nu/dataportals/dot-nl),
  [consumer API documentation](https://docs.ndw.nu/data-uitwisseling/interface-beschrijvingen/dafne-api/dafne_api_consumer_pull/)
- Norway: [NOBIL government catalog entry](https://data.norge.no/en/datasets/90c256d6-72f5-3261-ac37-250f65930df2/nobil-ladestasjoner-for-elbiler),
  [NOBIL description](https://info.nobil.no/om)
- Switzerland: [BFE API and terms](https://www.bfe.admin.ch/de/ich-tanke-strom-api),
  [official OCPI REST documentation](https://github.com/SFOE/ichtankestrom_Documentation/blob/main/How%20to%20query%20ich%20tanke%20strom.md),
  [withdrawal of the old downloads](https://www.geo.admin.ch/de/neue-daten-16122026)
- UK: [National Charge Point Registry](https://www.data.gov.uk/dataset/1ce239a6-d720-4305-ab52-17793fedfac3/national-charge-point-registry),
  [Public Charge Point Regulations guidance](https://www.gov.uk/government/publications/the-public-charge-point-regulations-2023-guidance/public-charge-point-regulations-2023-guidance)
- Supplemental: [Open Charge Map API](https://www.openchargemap.org/develop/api)

## Prioritization strategy

This historical roadmap predates the suspension of live occupancy searches.
Only the German and Swiss static charging imports are active.

1. Implement Bundesnetzagentur static ingestion to prove official bulk import,
   normalization, EVSE counting, unknown availability, PostGIS search, and source
   metadata on routes relevant to the initial German UI.
2. Add Switzerland `ich-tanke-strom` immediately to prove live status joins and a
   non-EU adapter, or reverse these two if live behavior is prioritized over German
   relevance.
3. Add Netherlands DOT-NL (live AFIR/OCPI) and France IRVE (large official corpus).
4. Add Norway NOBIL and UK registry/operator OCPI.
5. Expand EU country coverage through the NAP directory based on route demand and
   measured data quality; use Open Charge Map only as attributed open-only fallback.
6. Shadow-test CEAP against national sources after its production launch, then make
   it preferred per country only when coverage/freshness are at least equivalent.

## Gaps and risks

- AFIR compliance does not itself prove API discoverability, uptime, field
  completeness, or common semantics at every NAP.
- Location/station/cabinet/EVSE/connector meanings differ and must be mapped per
  source before counts are trusted.
- UK open data is decentralized by operator under OCPI even though the government
  registry can simplify access; completeness needs measurement.
- “Live” must have source-specific freshness and status mapping. Stale occupied or
  available values must become unknown rather than remain indefinitely actionable.
- Some open sources require registration/API keys. Secrets remain server-side and
  terms must permit caching/redistribution.
- A complete EU-27 endpoint/field audit belongs to provider rollout, not the first
  vertical slice. The NAP catalog supplies discovery while adapters remain isolated.

## Implemented German and Swiss authority feeds

The Bundesnetzagentur adapter discovers the most recent dated CSV link on the
official Ladesäulenkarte page rather than hard-coding a release URL. It accepts
only the allowlisted HTTPS data host and filename pattern, with byte, content-type,
schema, timeout, date, and SHA-256 validation. The source page labels the download
as CC BY 4.0 and requires attribution as `bundesnetzagentur.de`. Each numbered
`SteckertypenN` / `EVSE-IDN` block is one EVSE; semicolon-separated connector
types inside that block do not increase the count. Static register rows always
normalize to unknown, non-live availability.

### Historical German availability checks

These observations document earlier experiments. Current imports and searches
do not request these feeds or use their cached statuses.

On 2026-12-07, the implemented adapter retrieved current chargecloud observations
from the MobiData BW relay and a Tesla status delta directly from Mobilithek,
both without credentials. A register match establishes only that a point can be
identified. Its status requires a reported state for that EVSE. Targeted
MobiData reads require a realtime publication at most five minutes old per
publisher. The last state change of an EVSE can still be days old. Expired
publications supply only structural evidence for follow-up research.
The [charging refresh runbook](../operations/charging-refresh.md) records
the publications, attribution, and delivery limits.

At 11:35 UTC on 2026-12-07 the public EWE relay returned 151 German EVSEs with
fresh status timestamps. By 11:36 UTC the most recent EWE point update at the
reviewed Reichertshofen site was already ten minutes old. The source catalogue
reported the last dynamic import for EnBW at 11:13 UTC on 2026-12-06 and for
Eco-Movement at 07:23 UTC on 2026-12-07. The initial five-minute policy therefore showed these stops as unknown. The three public OCPI sources require no key.
Their Mobilithek anonymous DATEX download URLs returned HTTP 403 on this check.

On 2026-12-08 the EnBW OCPI location in Ingolstadt supplied two 150 kW and two
300 kW CCS EVSEs. Germany's register lists the same complete inventory at
Eriagstraße 13 without individual EVSE IDs. This is a reference case for
automatic operator inventory matching. The nearby Numbat entries only had
static MobiData records. A static entry alone cannot establish occupancy.
[EnBW location 309618](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/309618).

Checks on 2026-12-09 found eight 400 kW Circle K points in Nettetal and four
175 kW points in Alsfeld. In Alsfeld the relay lists five cable IDs. Two
of these identify CCS and CHAdeMO on the same Spirii outlet, consistent with
the four physical EVSEs and the connector combinations in the German register.
In Heuchelheim the two 400 kW E.ON Drive Germany EVSEs have identifiers in
both datasets. [Nettetal](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/345698),
[Alsfeld](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/316755),
[Heuchelheim](https://api.mobidata-bw.de/ocpdb/api/public/ocpi/3.0/locations/358253).

On the same date, the ViaFrei MCP returned operator site totals for JET in
Laupheim (Monta) and EDRI in Karlsfeld (Ampeco). ViaFrei flagged the JET
observation as stale. These are spot checks. The provider publishes counts by
site, so a count for a mixed-power site cannot answer a query that selects
only its higher-power EVSEs. ViaFrei offers rate-limited, account-free access
during its setup phase. The pilot worker used its public MCP without Monta
credentials or a direct Mobilithek subscription.
[ViaFrei access and source directory](https://viafrei.de/de/connect),
[charging tool contract](https://viafrei.de/de/developers).

### Static import sample

The complete combined shadow import on 2026-08-15 used the current 2026-07-28
German CSV plus the current Swiss static feed. It produced 133,206 valid
locations, 224,995 normalized EVSE observations, 53,571 active fine charging parks,
1,068 quarantined source rows, and 181 explicit coordinate conflicts. Conflicting
observations remain distinct and are recorded for review rather than silently
merged.

### Switzerland

The [BFE REST API](https://www.bfe.admin.ch/de/ich-tanke-strom-api) provides
public infrastructure data without authentication. Attribute the data to
`Bundesamt für Energie BFE, ich-tanke-strom.ch`. Commercial use requires
prior consent from BFE. The authority's API access terms apply independently
of technical integration.

The [Locations and EVSE Status contract](https://github.com/SFOE/ichtankestrom_Documentation/blob/main/How%20to%20query%20ich%20tanke%20strom.md)
distinguishes the public EVSE ID from the CPO's opaque UID. The adapter checks
both directions of the mapping between the normalized EVSE ID and the tuple
of issuing country, party, location ID and EVSE UID. Duplicate claims cannot
supply a reading. Each EVSE contributes once regardless of connector count.
Use the explicit connector power in watts when supplied. If absent, use the
[OCPI electrical ratings](https://github.com/ocpi/ocpi/blob/2.3.0/release/core/mod_locations.asciidoc)
for the stated power type.

The worker imports the Locations inventory and excludes removed and planned
points. It does not query the EVSE Status module or infer occupancy from
Locations. The former status adapter counted only `AVAILABLE` as free. It
required a direct check for points missing from a delta and expired readings
five minutes after the response, independent of the CPO's last change.
See the [refresh runbook](../operations/charging-refresh.md#swiss-ocpi-refresh).

In an offline replay of the December 18, 2026 public samples, the four
Locations pages contained 3,791 locations and 9,512 EVSE entries. After
excluding 421 removed, two planned and ten Liechtenstein entries, 8,968
Swiss EVSEs passed validation and 111 went to quarantine. All 213 changes
in a separate five-minute sample matched a unique OCPI identity. Of those,
212 joined the search projection. One Type 2 point had no power rating and
reported zero amperes. This sample measures the adapter against a particular
publication. It does not establish national coverage.

### German register transport

The Bundesnetzagentur also announces a daily REST JSON/XML interface, but its OpenAPI
material is currently supplied on request rather than through an anonymously
reproducible public contract. The public versioned CSV remains the first adapter;
the provider boundary allows replacing its transport after that interface is
reviewed.
