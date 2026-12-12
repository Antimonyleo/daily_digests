"""Independently recount a paired trial from fixture labels and raw decisions."""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path


_LABELS = ('aligned', 'off_task', 'uncertain', 'unjudged')


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _index(rows, population, name):
    indexed = {(r['profile_id'], r['url']): r for r in rows}
    if len(indexed) != len(rows) or indexed.keys() != population:
        raise ValueError(f'{name} population mismatch')
    for row in rows:
        if (type(row['eligible']) is not bool or type(row['selected']) is not bool
                or (row['selected'] and not row['eligible'])
                or (row['selected'] and type(row['selected_position']) is not int)
                or (not row['selected'] and row.get('selected_position') is not None)):
            raise ValueError(f'{name} invalid decision')
    return indexed


def _counts(labels):
    counts = Counter(labels)
    return {key: counts[key] for key in _LABELS}


def _recount(pid, rows, labels, name, report):
    chosen = sorted((r for (p, _), r in rows.items() if p == pid and r['selected']),
                    key=lambda r: r['selected_position'])
    if [r['selected_position'] for r in chosen] != list(range(1, len(chosen) + 1)):
        raise ValueError(f'{name} non-contiguous positions')
    urls = [r['url'] for r in chosen]
    ratings = [labels.get((pid, url), 'unjudged') for url in urls]
    total = {'slate_length': len(urls), **_counts(ratings)}
    first = [{'position': i + 1, 'url': url, 'label': ratings[i]} for i, url in enumerate(urls[:5])]
    first_report = report[name + '_first_session']['profiles'][pid]
    screen_met = (len(first) == 5 and ratings[:5].count('aligned') >= 4
                  and set(ratings[:5]) <= {'aligned', 'off_task'} and 'off_task' not in ratings[:3])
    screen = 'met_on_provisional_labels' if screen_met else 'not_demonstrated'
    if (total != report[name][pid] or first_report['first_slate'] != first
            or first_report['screen_target'] != screen
            or first_report['counts'] != _counts(ratings[:5])
            or first_report['selected_count'] != len(urls)):
        raise ValueError(f'{name} counts or first five disagree for {pid}')
    return urls, total


def verify_trial(fixture: Path, output: Path) -> dict:
    """Use only the standard library. Local checksums detect accidental changes."""
    corpus = json.loads(fixture.read_bytes())
    plan = json.loads((output / 'plan.json').read_bytes())
    report = json.loads((output / 'report.json').read_bytes())
    profiles = {p['id'] for p in corpus['profiles']}
    pairs = [(p['id'], item['url']) for p in corpus['profiles'] for item in p['pool']]
    population = set(pairs)
    labels = {(c['profile_id'], c['url']): c['label'] for c in corpus['cases']}
    if (len(profiles) != len(corpus['profiles']) or len(population) != len(pairs)
            or len(labels) != len(corpus['cases']) or not labels.keys() <= population
            or not set(labels.values()) <= set(_LABELS[:3])):
        raise ValueError('Invalid fixture population or judgments')
    if (plan['fixture_sha256'] != digest(fixture) or plan['profile_count'] != len(profiles)
            or plan['judgment_count'] != len(labels) or plan['release_approved'] is not False
            or report['release_approved'] is not False
            or any(plan.get(k) != v for k, v in report['plan'].items())):
        raise ValueError('Trial plan, fixture or release status mismatch')
    arms, slates = {}, {}
    result = {'release_approved': False, 'profiles': {}}
    for name in ('baseline', 'candidate'):
        raw = json.loads((output / f'{name}.json').read_bytes())
        for field in ('fixture_sha256', 'code_sha256', 'source_configuration_sha256',
                      'profile_input', 'attempt_id', 'runtime'):
            if raw[field] != plan[field] or report[field] != plan[field]:
                raise ValueError(f'{name} provenance mismatch for {field}')
        first = report[name + '_first_session']
        if (first['release_approved'] is not False or set(first['profiles']) != profiles
                or set(report[name]) != profiles):
            raise ValueError(f'{name} profile or release status mismatch')
        arms[name] = _index(raw['decisions'], population, name)
        slates[name], result[name] = {}, {}
        for pid in sorted(profiles):
            slates[name][pid], result[name][pid] = _recount(pid, arms[name], labels, name, report)
    comparison = report['comparison']
    if comparison['release_approved'] is not False or set(comparison['profiles']) != profiles:
        raise ValueError('Invalid comparison population or release status')
    for key in population:
        a, b = (arms[name][key] for name in ('baseline', 'candidate'))
        if any(a[k] != b[k] for k in ('eligible', 'stages', 'features', 'embedding_provenance')):
            raise ValueError('Paired arms disagree on upstream data')
        left, right = (dict(r['selection_trace']) for r in (a, b))
        for trace in (left, right):
            trace.pop('elapsed_seconds', None)
        cap = 'experimental_unknown_journal_cap'
        budget = left['section_budgets'].get('research', 0)
        if (left.pop(cap, None) is not None or type(right.get(cap)) is not int
                or right.pop(cap) != budget or left != right):
            raise ValueError('Paired arms disagree on fixed controls or intervention')
    for pid in sorted(profiles):
        a, b = slates['baseline'][pid], slates['candidate'][pid]
        aligned = {url for (p, url), label in labels.items() if p == pid and label == 'aligned'}
        expected = {'before': report['baseline_first_session']['profiles'][pid],
                    'after': report['candidate_first_session']['profiles'][pid],
                    'lost_aligned': sorted((aligned & set(a)) - set(b)),
                    'lost_eligible_aligned': [],
                    'lost_first_five_aligned': sorted((aligned & set(a[:5])) - set(b[:5])),
                    'added_aligned': sorted((aligned & set(b)) - set(a))}
        if comparison['profiles'][pid] != expected:
            raise ValueError(f'Incorrect paired comparison for {pid}')
        result['profiles'][pid] = {'changed': a != b, 'first_five_changed': a[:5] != b[:5],
                                   'baseline_first_five': a[:5], 'candidate_first_five': b[:5]}
    changed = sum(row['changed'] for row in result['profiles'].values())
    result.update(changed_profiles=changed, unchanged_profiles=len(profiles) - changed)
    result['sha256'] = {key: digest(output / f'{key}.json')
                        for key in ('plan', 'baseline', 'candidate', 'report')}
    recorded = output / 'verification.json'
    if recorded.exists() and result != json.loads(recorded.read_bytes()):
        raise ValueError('Recount differs from recorded verification')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture', required=True, type=Path)
    parser.add_argument('--output-dir', required=True, type=Path)
    args = parser.parse_args()
    result = verify_trial(args.fixture, args.output_dir)
    log = (args.output_dir / 'attempts.jsonl').read_text().splitlines()
    events = [json.loads(line) for line in log]
    plan = json.loads((args.output_dir / 'plan.json').read_bytes())
    if (not (args.output_dir / 'verification.json').is_file()
            or [e['status'] for e in events] != ['started', 'verified']
            or any(e['attempt_id'] != plan['attempt_id'] for e in events)
            or events[-1]['sha256'] != result['sha256']):
        raise ValueError('Missing or inconsistent verification record')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
