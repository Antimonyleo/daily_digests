"""Prepare an offline blinded reader study; never infer that people took it.

Public packets contain no arm assignments, prior labels, or scores. The separate
analyst manifest freezes selection membership and population denominators.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
from itertools import combinations, zip_longest
import json
from pathlib import Path

from .cold_start_evaluation import evaluate_first_slate, review_packet

LABELS = ('useful', 'transferable', 'off_task', 'unsure')
ROLES = ('undergraduate', 'graduate', 'technician', 'faculty', 'industry', 'other')


def _hash(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                    separators=(',', ':')).encode()).hexdigest()


def _stratum(row: dict) -> str:
    stages = row.get('stages', {})
    if not isinstance(stages, dict):
        raise ValueError('Invalid decision stages')
    failed = None
    for gate in ('identity_dedupe', 'quality_gate', 'topic_gate', 'within_day_dedupe'):
        key = 'after_' + gate
        if key not in stages:
            continue
        passed = stages[key]
        if type(passed) is not bool or (failed and passed) or (row['eligible'] and not passed):
            raise ValueError(f'Invalid or contradictory stage {key}')
        if not passed and not failed:
            failed = gate
    if stages.get('after_within_day_dedupe', row['eligible']) != row['eligible']:
        raise ValueError('Final stage contradicts eligibility')
    return 'eligible' if row['eligible'] else failed or 'unknown'


def _sample(groups: dict, seed: int, limit: int) -> dict:
    # Round-robin across nonempty groups, preserving the total per-profile budget.
    order = ('eligible', 'topic_gate', 'quality_gate', 'within_day_dedupe',
             'identity_dedupe', 'mixed', 'unknown')
    queues = {key: sorted(groups[key], key=lambda cid: _hash([seed, cid]))
              for key in order if key in groups}
    sampled = {k: [] for k in queues}
    for row in zip_longest(*queues.values()):
        for key, cid in zip(queues, row, strict=True):
            if cid is not None and limit:
                sampled[key].append(cid)
                limit -= 1
        if not limit:
            break
    return {k: {'population': len(ids), 'sampled_ids': sampled[k],
                'inclusion_probability': len(sampled[k]) / len(ids)} for k, ids in queues.items()}


def _comparisons(slates: dict) -> list[dict]:
    results = []
    for left, right in combinations(slates, 2):
        a, b = slates[left], slates[right]
        changed = sum(a[pid] != b[pid] for pid in a)
        results.append({'baseline': left, 'candidate': right, 'changed_profiles': changed,
                        'unchanged_profiles': len(a) - changed,
                        'first_five_changed': sum(a[pid][:5] != b[pid][:5] for pid in a)})
    return results


def prepare_study(corpus: dict, arms: dict[str, list[dict]], *, missed_per_profile: int = 3,
                  profile_input: str = 'provided', include_all: bool = False, seed: int = 0) -> tuple[dict, dict]:
    """Take all top fives, differing picks, and a stratified sample of omissions.

    Input profiles must be the same across arms. Different input experiments need
    separate studies; otherwise readers would judge against an ambiguous goal.
    """
    if type(seed) is not int:
        raise ValueError('Seed must be an integer')
    if type(include_all) is not bool:
        raise ValueError('include_all must be boolean')
    if not arms or type(missed_per_profile) is not int or missed_per_profile < 0:
        raise ValueError('Arms and a nonnegative integer omission sample are required')
    # Validate all decisions but never use corpus judgments in sample selection.
    unlabeled = {**corpus, 'cases': []}
    for rows in arms.values():
        evaluate_first_slate(unlabeled, rows)
    cases = review_packet(unlabeled, profile_input=profile_input)['cases']
    by_pair = {(c['profile_id'], c['article']['url']): c for c in cases}
    reasons = {case['id']: set() for case in cases}
    for rows in arms.values():
        for row in rows:
            cid = by_pair[row['profile_id'], row['url']]['id']
            reasons[cid].add(_stratum(row))
    included = set()
    populations = {}
    arm_slates = {}
    for name, rows in arms.items():
        arm_slates[name] = {}
        for profile in corpus['profiles']:
            pid = profile['id']
            selected = sorted((r for r in rows if r['profile_id'] == pid and r['selected']),
                              key=lambda r: r['selected_position'])
            ids = [by_pair[pid, r['url']]['id'] for r in selected]
            arm_slates[name][pid] = ids
            included.update(ids[:5])
    for profile in corpus['profiles']:
        pid = profile['id']
        selected_any = {cid for slates in arm_slates.values() for cid in slates[pid]}
        omitted = [c for c in cases if c['profile_id'] == pid and c['id'] not in selected_any]
        for positions in zip_longest(*(slates[pid] for slates in arm_slates.values())):
            if len(set(positions)) > 1:
                included.update(cid for cid in positions if cid is not None)
        groups = {}
        for case in omitted:
            gates = reasons[case['id']]
            key = next(iter(gates)) if len(gates) == 1 else 'mixed'
            groups.setdefault(key, []).append(case['id'])
        strata = _sample(groups, seed, len(omitted) if include_all else missed_per_profile)
        sample = [cid for group in strata.values() for cid in group['sampled_ids']]
        included.update(sample)
        populations[pid] = {'candidate_count': len(profile['pool']),
                            'outside_all_slates': len(omitted), 'omissions_sampled': len(sample),
                            'omission_strata': strata}
    if include_all:
        included.update(c['id'] for c in cases)
    public_cases = [{k: c[k] for k in ('id', 'profile_id', 'intent', 'topic_intents',
                                      'article')}
                    for c in cases if c['id'] in included]
    if not public_cases:
        raise ValueError('Study needs at least one selected or sampled candidate')
    packet = {'schema_version': 1, 'status': 'awaiting_readers', 'profile_input': profile_input,
              'labels': list(LABELS), 'roles': list(ROLES), 'cases': public_cases}
    manifest = {'schema_version': 1,
                'corpus_without_judgments_sha256': _hash(unlabeled),
                'decisions_sha256': {name: _hash(rows) for name, rows in arms.items()},
                'arm_slates': arm_slates, 'populations': populations,
                'seed': seed, 'comparisons': _comparisons(arm_slates),
                'sample_policy': ('Every captured candidate' if include_all else
                                  'First five, changed ranks and stratified omissions'),
                'evidence': corpus.get('evaluation_provenance',
                                       'Reused development corpus; human responses pending; not an untouched holdout'),
                'release_approved': False}
    packet['manifest_sha256'] = _hash(manifest)
    packet['study_id'] = _hash(packet)
    manifest['study_id'] = packet['study_id']
    return packet, manifest


def analyze_responses(packet: dict, manifest: dict, responses: list[dict]) -> dict:
    """Keep each reader's utility judgments and uncertainty separate.

    Roles and independence are self-reported. Skips and disagreement never turn
    into negative labels. This does not measure unobserved retrieval misses.
    """
    unsigned = {k: v for k, v in packet.items() if k != 'study_id'}
    if packet.get('study_id') != _hash(unsigned) or manifest.get('study_id') != packet['study_id']:
        raise ValueError('Study identity mismatch')
    if packet.get('manifest_sha256') != _hash({k: v for k, v in manifest.items() if k != 'study_id'}):
        raise ValueError('Analyst manifest identity mismatch')
    cases = {c['id']: c for c in packet['cases']}
    readers, results, ratings = set(), [], {}
    for response in responses:
        if not isinstance(response, dict) or not isinstance(response.get('reader'), str):
            raise ValueError('Invalid reader submission')
        if not isinstance(response.get('judgments'), list):
            raise ValueError('Expected a list of judgments')
        reader = response.get('reader', '').strip()
        if (type(response.get('schema_version')) is not int or response['schema_version'] != 1
                or response.get('study_id') != packet['study_id']
                or not reader or reader in readers or response.get('role') not in ROLES
                or type(response.get('independent')) is not bool):
            raise ValueError('Invalid, duplicate, or mismatched reader submission')
        readers.add(reader)
        judgments = {}
        for row in response['judgments']:
            if not isinstance(row, dict) or not isinstance(row.get('id'), str):
                raise ValueError('Invalid judgment')
            cid, label = row.get('id'), row.get('label')
            if cid not in cases or cid in judgments or label not in LABELS:
                raise ValueError('Unknown, duplicate, or invalid judgment')
            judgments[cid] = label
            ratings.setdefault(cid, []).append(label)
        profile_results, omissions = {}, {}
        for pid, population in manifest['populations'].items():
            profile_results[pid] = {}
            omissions[pid] = {}
            for gate, group in population.get('omission_strata', {}).items():
                counts = Counter(judgments.get(cid, 'unjudged') for cid in group['sampled_ids'])
                omissions[pid][gate] = {key: counts[key] for key in (*LABELS, 'unjudged')}
            for arm, slates in manifest['arm_slates'].items():
                top = slates[pid][:5]
                counts = Counter(judgments.get(cid, 'unjudged') for cid in top)
                positives = counts['useful']
                unknown = counts['unsure'] + counts['unjudged']
                profile_results[pid][arm] = {
                    'first_five_counts': {key: counts[key] for key in (*LABELS, 'unjudged')},
                    'selected_count': len(slates[pid]),
                    'direct_usefulness_bounds': ([positives / len(top), (positives + unknown) / len(top)]
                                                 if top else [None, None]),
                    'sampled_useful_outside_slate': sum(
                        label == 'useful' and cases[cid]['profile_id'] == pid and cid not in slates[pid]
                        for cid, label in judgments.items()),
                    'screen_target': ('met_for_this_reader' if len(top) == 5 and positives >= 4 and not unknown
                                      and all(judgments.get(cid) in {'useful', 'transferable'}
                                              for cid in top[:3]) else 'not_demonstrated'),
                    'population': population,
                }
        paired = []
        for pair in manifest.get('comparisons', []):
            profiles = {}
            for pid, arms in profile_results.items():
                a, b = (arms[pair[k]]['first_five_counts'] for k in ('baseline', 'candidate'))
                complete = all(sum(c.values()) == 5 and not c['unsure'] and not c['unjudged']
                               for c in (a, b))
                profiles[pid] = {'first_five_useful_delta': b['useful'] - a['useful'] if complete else None}
            paired.append({**pair, 'profiles': profiles})
        results.append({'reader': reader, 'role': response['role'],
                        'paired': paired, 'omissions': omissions,
                        'independent_self_report': response['independent'],
                        'judged_count': len(judgments), 'profiles': profile_results})
    return {'status': 'responses_received' if readers else 'awaiting_readers',
            'comparisons': manifest.get('comparisons', []),
            'reader_count': len(readers), 'readers': results,
            'disagreement_count': sum(len(set(labels)) > 1 for labels in ratings.values()),
            'release_approved': False,
            'limits': ['Self-reported readers and expertise; independence unverified',
                       manifest['evidence'], 'No unobserved retrieval recall or retention evidence']}


def render_study(packet: dict, *, language: str = 'zh') -> str:
    if language not in ('en', 'zh'):
        raise ValueError('Unknown study language')
    module = Path(__file__).resolve()
    template = module.parents[1] / 'templates/reader_study_offline.html.j2'
    if not template.is_file():
        template = module.parents[3] / 'templates/reader_study_offline.html.j2'
    from jinja2 import Environment, FileSystemLoader, select_autoescape
    env = Environment(loader=FileSystemLoader(template.parent), autoescape=select_autoescape(['j2']))
    return env.get_template(template.name).render(
        packet=packet, t=lambda en, zh: en if language == 'en' else zh)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    prepare = sub.add_parser('prepare')
    prepare.add_argument('--fixture', type=Path, required=True)
    prepare.add_argument('--arm', action='append', required=True, help='NAME=report.json')
    prepare.add_argument('--output', type=Path, required=True, help='New output directory')
    prepare.add_argument('--profile-input', default='provided')
    prepare.add_argument('--missed-per-profile', type=int, default=3)
    prepare.add_argument('--language', choices=('zh', 'en'), default='zh')
    prepare.add_argument('--seed', type=int, default=0)
    prepare.add_argument('--all-candidates', action='store_true', help='Rate the entire captured pool')
    analyze = sub.add_parser('analyze')
    analyze.add_argument('--study', type=Path, required=True)
    analyze.add_argument('--response', type=Path, action='append', default=[])
    analyze.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    if args.command == 'prepare':
        corpus = json.loads(args.fixture.read_text())
        arms = {}
        for value in args.arm:
            name, path = value.split('=', 1)
            report = json.loads(Path(path).read_text())
            if not name or name in arms or report.get('profile_input') != args.profile_input:
                raise ValueError('Distinct arm names and identical profile input required')
            expected = hashlib.sha256(args.fixture.read_bytes()).hexdigest()
            if report.get('fixture_sha256') != expected:
                raise ValueError('Arm fixture hash mismatch')
            arms[name] = report['decisions']
        packet, manifest = prepare_study(corpus, arms, missed_per_profile=args.missed_per_profile,
                                         profile_input=args.profile_input, include_all=args.all_candidates,
                                         seed=args.seed)
        args.output.mkdir(parents=True, exist_ok=False)
        for name, value in [('packet', packet), ('analyst-manifest', manifest)]:
            (args.output / f'{name}.json').write_text(json.dumps(value, ensure_ascii=False, indent=2))
        (args.output / 'index.html').write_text(render_study(packet, language=args.language))
    else:
        packet = json.loads((args.study / 'packet.json').read_text())
        manifest = json.loads((args.study / 'analyst-manifest.json').read_text())
        responses = [json.loads(path.read_text()) for path in args.response]
        report = analyze_responses(packet, manifest, responses)
        with args.output.open('x') as output:
            output.write(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
