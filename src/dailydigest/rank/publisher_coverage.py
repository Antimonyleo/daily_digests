"""Compare captured pools with a separately frozen publisher listing, offline."""
from __future__ import annotations

import argparse
from datetime import date
import hashlib
import json
from pathlib import Path

from ..publications import article_doi, normalize_doi


def publisher_coverage(corpus: dict, reference: dict, start: str, end: str) -> dict:
    """Match the published record itself, without credit for related preprints."""
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if first > last or not reference.get('source') or not reference.get('selection'):
        raise ValueError('Provide an inclusive window, publisher source and selection rule')
    seen, expected, outside, undated = set(), set(), [], []
    for item in reference['items']:
        doi = normalize_doi(item.get('doi'))
        if not doi or doi in seen:
            raise ValueError('Publisher DOIs must be valid and unique')
        seen.add(doi)
        if not item.get('published_at'):
            undated.append(doi)
        elif first <= date.fromisoformat(item['published_at']) <= last:
            expected.add(doi)
        else:
            outside.append(doi)
    if not expected:
        raise ValueError('No dated reference articles in this window')
    profiles = {}
    for entry in corpus['profiles']:
        if entry['id'] in profiles:
            raise ValueError('Duplicate profile')
        captured = {article_doi((row.get('metadata') or {}).get('doi'))
                    or article_doi(row.get('external_id')) or article_doi(row.get('url'))
                    for row in entry['pool']}
        profiles[entry['id']] = {'matched': sorted(expected & captured),
                                 'missing': sorted(expected - captured)}
    return {'source': reference['source'], 'selection': reference['selection'],
            'window': [start, end], 'reference_count': len(expected), 'profiles': profiles,
            'outside_window': outside, 'undated': undated, 'release_approved': False,
            'scope': 'Exact DOI coverage of the supplied listing only. Reader utility is unmeasured.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture', type=Path, required=True)
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    fixture, reference = args.fixture.read_bytes(), args.reference.read_bytes()
    report = publisher_coverage(json.loads(fixture), json.loads(reference), args.start, args.end)
    report.update(fixture_sha256=hashlib.sha256(fixture).hexdigest(),
                  reference_sha256=hashlib.sha256(reference).hexdigest())
    with args.output.open('x', encoding='utf-8') as output:
        json.dump(report, output, indent=2)


if __name__ == '__main__':
    main()
