#!/usr/bin/env python3
"""Build operator and installation identity proofs from the complete CC0 eRound static publication.

Run manually alongside a source update. By default this fetches one fixed public
static offer. --input replays a local copy. No dynamic feed or credentials are used.
"""
import argparse
import collections
import gzip
import hashlib
import io
import json
import math
from pathlib import Path
import re
import urllib.request

OFFER = '961625658278940672'
URL = f'https://mobilithek.info/mdp-api/mdp-conn-server/v1/publication/{OFFER}/file/noauth'
MAX_WIRE = 32 * 1024 * 1024
MAX_PAYLOAD = 192 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError('incomplete or conflicting source evidence')


def bounded(stream, limit):
    data = stream.read(limit + 1)
    require(len(data) <= limit)
    return data


def german(field):
    values = {row['value'].strip() for row in field['values'] if row.get('lang') == 'de' and row.get('value')}
    require(len(values) == 1)
    return values.pop()


def ids(record, kind):
    return [entry['identifier'] for entry in record['externalIdentifier']
            if entry.get('typeOfIdentifier', {}).get('extendedValueG') == kind]


def key(raw):
    return raw.replace('*', '').upper()


def evidence(sites, autostrom_plus=False, power_groups=False):
    site_ids = collections.Counter(s['idG'] for s in sites)
    station_ids, point_ids, native_keys = collections.Counter(), collections.Counter(), collections.Counter()
    for site in sites:
        for station in site['energyInfrastructureStation']:
            station_ids.update(ids(station, 'stationIdBNetzA'))
            for item in station['refillPoint']:
                point = item.get('aegiElectricChargingPoint')
                if point:
                    point_ids[point['idG']] += 1
                    native_keys.update(key(value) for value in ids(point, 'evseId'))
    result, identified = [], []
    for site in sites:
        try:
            site_id = site['idG']
            require(re.fullmatch('[a-f0-9]{32}', site_id) and site_ids[site_id] == 1)
            stations = site['energyInfrastructureStation']
            require(0 < len(stations) <= 256 and not site.get('energyInfrastructureStationByReference'))
            equipment = []
            site_address = None
            owners = {german(station['operator']['afacAnOrganisation']['name']) for station in stations}
            require(len(owners) == 1)
            owner = owners.pop()
            if autostrom_plus:
                require(owner == 'Westfalen Weser Ladeservice GmbH')
            require(len(owner) <= 256 and not any(ord(ch) < 32 for ch in owner))
            indexed = True
            for station in stations:
                reported = ids(station, 'stationIdBNetzA')
                require(len(reported) <= 1)
                install = reported[0] if reported else ''
                require(isinstance(install, str) and (not install or re.fullmatch('[1-9][0-9]{0,15}', install)))
                indexed = indexed and bool(install and station_ids[install] == 1)
                location = station['locationReference']['locAreaLocation']
                geo = location['coordinatesForDisplay']
                lat, lon = geo['latitude'], geo['longitude']
                require(math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180)
                address = location['locLocationExtensionG']['FacilityLocation']['address']
                require(address['countryCode'] == 'DE' and re.fullmatch('[0-9]{5}', address['postcode']))
                def line(kind):
                    value, = [v['text'] for v in address['addressLine'] if v['type']['value'] == kind]
                    if autostrom_plus and kind == 'houseNumber':
                        house, = [v['value'].strip() for v in value['values'] if v.get('lang') == 'de']
                        return house
                    return german(value)
                current = (address['postcode'], german(address['city']), line('street'), line('houseNumber'))
                require(site_address is None or current == site_address)
                site_address = current
                points = []
                require(not station['refillPointByReference'] and 0 < station['numberOfRefillPoints'] == len(station['refillPoint']))
                for item in station['refillPoint']:
                    point = item['aegiElectricChargingPoint']
                    native, = ids(point, 'evseId')
                    evse = key(native)
                    if autostrom_plus:
                        require(re.fullmatch('DEAUPE[A-Z0-9]+', evse))
                    require(re.fullmatch('DE[A-Z0-9]{3}E[A-Z0-9]{1,48}', evse) and native_keys[evse] == point_ids[point['idG']] == 1)
                    require(point['numberOfConnectors'] == 1)
                    connector, = point['connector']
                    watts = connector['maxPowerAtSocket']
                    require(0 < watts <= 10_000_000 and watts % 1000 == 0)
                    ccs = point['currentType']['value'] == 'dc' and connector['connectorType']['value'] == 'iec62196T2COMBO'
                    require(ccs or (power_groups and watts <= 50_000))
                    points.append({'evse': evse, 'kw': int(watts / 1000)})
                equipment.append({'id': install, 'latitude': lat, 'longitude': lon, 'points': sorted(points, key=lambda p: p['evse'])})
                if power_groups:
                    equipment[-1]['indexed'] = bool(install and station_ids[install] == 1)
                    equipment[-1]['sourceSite'] = site_id
            require(sum(len(station['points']) for station in equipment) <= 256)
            postal, city, street, house = site_address
            # ViaFrei anchors the site on its first published station. Preserve that order.
            (result if indexed else identified).append({'id': site_id, 'operator': owner, 'postalCode': postal, 'city': city, 'street': street, 'houseNumber': house, 'stations': equipment})
        except (ValueError, KeyError, TypeError):
            continue
    return tuple(sorted(group, key=lambda s: s['id']) for group in (result, identified))


def neighbouring_pins(sites, candidates):
    # Keep a superset of the 200 m competition radius at German latitudes.
    # The worker calculates the exact geodesic distance to both sets of pins.
    def legal(value):
        words = re.sub(r'[^\w]+', ' ', value.lower()).strip()
        return re.sub(r'( (gmbh|mbh|ag|co|kg|kgaa|und|inc|llc|ltd))+$', '', words)
    claims = []
    for site in sites:
        require(site['energyInfrastructureStation'] and not site.get('energyInfrastructureStationByReference'))
        for station in site['energyInfrastructureStation']:
            geo = station['locationReference']['locAreaLocation']['coordinatesForDisplay']
            lat, lon = geo['latitude'], geo['longitude']
            require(math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180)
            owner = legal(german(station['operator']['afacAnOrganisation']['name']))
            claims.append((site['idG'], owner, lat, lon))
    result = {}
    for site in candidates:
        owner = legal(site['operator'])
        near = set()
        for source_id, other, lat, lon in claims:
            if source_id == site['id'] or source_id in site.get('lowerSites', ()) or not (other in ('', 'unknown', 'unbekannt', owner) or
                    other.startswith(owner + ' ') or owner.startswith(other + ' ')):
                continue
            if any(abs(st['latitude'] - lat) < 0.003 and abs(st['longitude'] - lon) < 0.006 for st in site['stations']):
                near.add((lat, lon))
        if near:
            result[site['id']] = [{'latitude': lat, 'longitude': lon} for lat, lon in sorted(near)]
    return result


def separated_groups(sites, baseline):
    """Keep the one homogeneous high-power site, including every lower-rated claim at that address."""
    owners = {s['operator'] for s in baseline}
    existing = {s['id'] for s in baseline}
    indexed, identified = evidence(sites, power_groups=True)
    addresses = collections.defaultdict(list)
    for site in indexed + identified:
        if site['operator'] in owners:
            addresses[tuple(site[k] for k in ('operator', 'postalCode', 'city', 'street', 'houseNumber'))].append(site)
    candidates = []
    for records in addresses.values():
        high, low = [], []
        for site in records:
            maximum = max(p['kw'] for s in site['stations'] for p in s['points'])
            (high if maximum > 50 else low).append(site)
        if len(high) != 1:
            continue
        main, = high
        stations = main['stations'] + [s for site in low for s in site['stations']]
        ratings = {p['kw'] for s in stations for p in s['points'] if p['kw'] > 50}
        # Never partition one installation or turn a second plausible fast site into a neighbour exception.
        if (len(ratings) != 1 or min(ratings) < 100 or
                any(len({p['kw'] > 50 for p in s['points']}) != 1 for s in stations) or
                not any(s['points'][0]['kw'] <= 50 for s in stations)):
            continue
        if not low and main['id'] in existing:
            continue
        candidates.append({**main, 'stations': stations, 'lowerSites': sorted(r['id'] for r in low)})
    neighbours = neighbouring_pins(sites, candidates)
    return sorted((s for s in candidates if s['id'] not in neighbours), key=lambda s: s['id'])


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--input', type=Path, help='local gzipped or uncompressed copy of the complete public static offer')
    cli.add_argument('--autostrom-plus', action='store_true', help='extract only individually identified DE*AUP outlets operated through Westfalen Weser')
    cli.add_argument('--power-groups', action='store_true', help='extract verified mixed sites with a separate fast CCS inventory')
    cli.add_argument('--output', type=Path)
    args = cli.parse_args()
    if args.power_groups and not args.output:
        args.output = Path(__file__).with_name('eround-power-groups.generated.json')
    if not args.output:
        args.output = Path(__file__).with_name('eround-autostrom.generated.json' if args.autostrom_plus else 'eround-directory.generated.json')
    if args.input:
        with args.input.open('rb') as stream:
            data = bounded(stream, MAX_PAYLOAD)
    else:
        with urllib.request.urlopen(urllib.request.Request(URL, headers={'Accept-Encoding': 'gzip'}), timeout=30) as stream:
            require(stream.geturl() == URL)
            data = bounded(stream, MAX_WIRE)
    if data.startswith(b'\x1f\x8b'):
        require(len(data) <= MAX_WIRE)
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            data = bounded(stream, MAX_PAYLOAD)
    publication = json.loads(data)['payload']['aegiEnergyInfrastructureTablePublication']
    require(publication['publicationCreator'] == {'country': 'DE', 'nationalIdentifier': 'DE-NAP-eRound'})
    require(publication['headerInformation']['informationStatus']['value'] == 'real')
    require(publication['headerInformation']['confidentiality']['value'] == 'noRestriction')
    tables = publication['energyInfrastructureTable']
    table_ids = sorted(t['idG'] for t in tables)
    require(table_ids and len(set(table_ids)) == len(tables) and not publication.get('energyInfrastructureTableByReference'))
    require(all(not t.get('energyInfrastructureSiteByReference') for t in tables))
    sites = [s for table in tables for s in table['energyInfrastructureSite']]
    require(0 < len(sites) <= 100_000)
    directory, identified = evidence(sites, args.autostrom_plus)
    require(directory)
    metadata = {'source': URL, 'license': 'CC0-1.0', 'publishedAt': publication['publicationTime'],
                'sourceSHA256': hashlib.sha256(data).hexdigest(), 'tableIds': table_ids}
    # One row per site keeps reviews and subsequent source updates small.
    compact = lambda x: json.dumps(x, separators=(',', ':'), ensure_ascii=False)
    if args.power_groups:
        require(not args.autostrom_plus)
        baseline = json.loads(Path(__file__).with_name('eround-directory.generated.json').read_text(encoding='utf-8'))
        require(baseline['tableIds'] == table_ids and baseline['source'] == URL)
        groups = separated_groups(sites, baseline['sites'] + baseline['identifiedSites'])
        require(groups)
        args.output.write_text(compact(metadata)[:-1] + ',"sites":[\n' + ',\n'.join(map(compact, groups)) + '\n]}\n', encoding='utf-8')
        return
    contents = compact(metadata)[:-1] + ',"sites":[\n' + ',\n'.join(map(compact, directory)) + '\n],"identifiedSites":[\n'
    contents += ',\n'.join(map(compact, identified)) + '\n],"neighbours":'
    contents += compact(neighbouring_pins(sites, directory + identified)) + '}\n'
    args.output.write_text(contents, encoding='utf-8')


if __name__ == '__main__':
    main()
