"""Public source publication gates use fixture metadata only."""
import importlib.util
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location('collector_gate', Path(__file__).parents[1] / 'browser/collect_sources.py')
collector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collector)
NOW = datetime(2026, 10, 14, tzinfo=timezone.utc)


def report(at=NOW):
    return {'version': 1, 'public_only': True, 'generated_at': at.isoformat(), 'days': 21,
            'sources': {name: {'kind': kind, 'section': section, 'url': 'https://example.test/' + name,
                              'category': None, 'days': 21, 'status': 'ok', 'fetched_at': at.isoformat(),
                              'items': []}
                        for name, kind, section in [('a', 'rss', 'research'), ('b', 'rss', 'industry'),
                                                    ('c', 'arxiv', 'research'), ('d', 'rss', 'research')]}}


def empty_preprint_fields(server, days=collector.PREPRINT_DAYS):
    end = NOW.date()
    return {'server': server, 'days': days,
            'window': {'from': (end - timedelta(days=days)).isoformat(), 'to': end.isoformat()},
            'coverage': {'total_available': 0, 'fetched_count': 0, 'exhausted': True,
                         'truncated': False, 'stop_reason': 'exhausted', 'row_cap': 8000,
                         'dates': {}, 'undated': {'entries': 0, 'withdrawn': 0, 'invalid': 0}},
            'withdrawals': []}


def fail(data, names, at=NOW):
    for name in names:
        data['sources'][name].update(status='error', items=[], fetched_at=None,
                                     attempted_at=at.isoformat(), error='Network failed')


def test_browser_acceptance_reports_retained_arxiv_as_healthy():
    current, previous = report(), report()
    previous['sources']['c']['fetched_at'] = (NOW - timedelta(hours=30)).isoformat()
    fail(current, ['c'])
    snapshot = collector.prepare_publication(current, previous, event='push', now=NOW)

    validator = Path(collector.__file__).with_name('validate_received_snapshot.py')
    result = subprocess.run([sys.executable, str(validator), '--at-collection'],
                            input=json.dumps(snapshot), text=True, capture_output=True, check=True)
    evidence = json.loads(result.stdout)
    assert (evidence['sources'], evidence['healthy'], evidence['fresh']) == (4, 4, 3)
    assert evidence['retained_only'] == ['arxiv']
    assert 'arxiv' in evidence['healthy_kinds']


RECEIVED = Path(collector.__file__).with_name('validate_received_snapshot.py')


def received(snapshot, *, at_collection=False):
    """Run the browser acceptance validator on a body, as verify-browser.mjs does."""
    return subprocess.run([sys.executable, str(RECEIVED), *(['--at-collection'] if at_collection else [])],
                          input=json.dumps(snapshot), text=True, capture_output=True)


def scenario(name, now):
    """(current, previous, event) for one publication case at the release clock."""
    current, previous = report(now), report(now)
    retained = (now - timedelta(hours=30)).isoformat()
    if name == 'all-fresh':
        return current, previous, 'schedule'
    if name == 'scheduled-retained-arxiv':
        previous['sources']['c']['fetched_at'] = retained
        fail(current, ['c'], now)
    elif name == 'arxiv-missing':
        fail(current, ['c'], now)
        del previous['sources']['c']
    elif name == 'arxiv-expired':
        previous['sources']['c']['fetched_at'] = (now - timedelta(hours=49)).isoformat()
        fail(current, ['c'], now)
    elif name == 'optional-source-failure':
        for data in (current, previous):
            data['sources']['UKRI'] = {'kind': 'ukri_funding', 'section': 'opportunities', 'url': None,
                                       'category': None, 'days': 21, 'status': 'ok',
                                       'fetched_at': now.isoformat(), 'items': []}
            data['sources']['bio'] = {'kind': 'biorxiv', 'section': 'research', 'url': None,
                                      'category': None, 'status': 'ok', 'fetched_at': now.isoformat(),
                                      'items': [], **empty_preprint_fields('biorxiv')}
        for data in (current, previous):  # no retained copy: both fail outright
            fail(data, ['UKRI', 'bio'], now)
    elif name == 'low-fresh-coverage':
        fail(current, ['a', 'b', 'd'], now)
        return current, None, 'schedule'
    elif name == 'push-fallback-no-current-success':
        fail(current, list(current['sources']), now)
        return current, previous, 'push'
    return current, previous, 'schedule'


def bypassed(current, previous, now, event):
    """What a stale or hand-copied artifact would carry if the collector were skipped."""
    if event == 'push':  # the fallback shape, with only failed current attempts
        selected = {**previous, 'publication': {'mode': 'push-carry-forward'}}
        for name, row in selected['sources'].items():
            selected['sources'][name] = {**row, 'carried_forward': True,
                                         'latest_attempt': current['sources'][name]}
        return selected
    merged = collector.carry_forward(current, previous, now=now)
    for name, row in merged['sources'].items():
        old = (previous or {}).get('sources', {}).get(name)
        if row['status'] == 'error' and old:  # force in even expired retained records
            merged['sources'][name] = {**old, 'carried_forward': True, 'latest_attempt': row}
    return merged


@pytest.mark.parametrize('name, accepted', [
    ('all-fresh', True), ('scheduled-retained-arxiv', True), ('optional-source-failure', True),
    ('arxiv-missing', False), ('arxiv-expired', False), ('low-fresh-coverage', False),
    ('push-fallback-no-current-success', False),
])
def test_browser_gate_agrees_with_collector_at_release_clock(name, accepted):
    # Release runs validate at the current time, never at the collection time.
    now = datetime.now(timezone.utc)
    current, previous, event = scenario(name, now)
    if accepted:
        snapshot = collector.prepare_publication(current, previous, event=event, now=now)
        result = received(snapshot)
        assert result.returncode == 0, result.stderr
        evidence = json.loads(result.stdout)
        summary = collector.validate_report(snapshot, now=now)
        assert (evidence['sources'], evidence['healthy'], evidence['fresh'], evidence['carried_forward']) == (
            summary['sources'], summary['ok'], summary['fresh_ok'], summary['carried_forward'])
        assert evidence['retained_only'] == summary.get('retained_only', [])
        return
    with pytest.raises(ValueError) as rejected:
        collector.prepare_publication(current, previous, event=event, now=now)
    result = received(bypassed(current, previous, now, event))
    assert result.returncode != 0
    assert 'ValueError' in result.stderr
    if name != 'arxiv-expired':  # the browser sees the expired record itself
        assert str(rejected.value).split(':')[0] in result.stderr


def test_scheduled_retained_arxiv_is_reported_as_retained_not_fresh():
    now = datetime.now(timezone.utc)
    current, previous, _ = scenario('scheduled-retained-arxiv', now)
    snapshot = collector.prepare_publication(current, previous, event='schedule', now=now)
    assert 'publication' not in snapshot  # a strict refresh, not a push fallback
    evidence = json.loads(received(snapshot).stdout)
    assert evidence['fallback'] is False
    assert (evidence['healthy'], evidence['fresh'], evidence['carried_forward']) == (4, 3, 1)
    assert evidence['eligible'] == evidence['fresh']
    assert evidence['retained_only'] == ['arxiv']
    assert snapshot['sources']['c']['fetched_at'] == previous['sources']['c']['fetched_at']


def test_received_age_uses_original_fetch_time_not_snapshot_time():
    # A retained record keeps its first fetched_at; republishing it later in a
    # newer snapshot does not refresh it, and the browser rejects it past 48 h.
    now = datetime.now(timezone.utc)
    current, previous, _ = scenario('scheduled-retained-arxiv', now)
    snapshot = collector.prepare_publication(current, previous, event='schedule', now=now)
    snapshot['generated_at'] = now.isoformat()
    snapshot['sources']['c']['fetched_at'] = (now - timedelta(hours=48, minutes=1)).isoformat()
    result = received(snapshot)
    assert result.returncode != 0 and 'expired' in result.stderr


def test_offline_collection_clock_cannot_stand_in_for_release_freshness():
    # The fixture-replay clock accepts a snapshot at its own generated_at; the
    # release clock (no flag) rejects the same body once it has aged out.
    old = report()  # collected at NOW, weeks before any real run
    assert received(old, at_collection=True).returncode == 0
    result = received(old)
    assert result.returncode != 0 and 'expired' in result.stderr


def test_push_fallback_snapshot_is_accepted_with_retained_eligibility():
    now = datetime.now(timezone.utc)
    current, previous = report(now), report(now - timedelta(hours=30))
    fail(current, ['a', 'b', 'd'], now)
    snapshot = collector.prepare_publication(current, previous, event='push', now=now)
    result = received(snapshot)
    assert result.returncode == 0, result.stderr
    evidence = json.loads(result.stdout)
    assert evidence['fallback'] is True
    assert (evidence['healthy'], evidence['fresh'], evidence['eligible']) == (4, 0, 4)


@pytest.mark.parametrize('body', ['not json', '{"version": 1, "public_only": false, "sources": {}}'])
def test_malformed_or_non_public_body_fails_the_browser_gate(body):
    result = subprocess.run([sys.executable, str(RECEIVED)], input=body, text=True, capture_output=True)
    assert result.returncode != 0


@pytest.mark.parametrize('names', [('a', 'b', 'c', 'd'), ('a', 'b', 'd'), ('c',), ('b',)])
def test_degraded_collection_is_rejected_before_replacing_output(tmp_path, names):
    data = report()
    fail(data, names)
    output = tmp_path / 'public.json'
    output.write_text('previous good snapshot')
    with pytest.raises(ValueError, match='coverage'):
        collector.publish(data, output, now=NOW)
    assert output.read_text() == 'previous good snapshot'
    assert not output.with_suffix('.json.pending').exists()


def test_genuinely_empty_successful_feeds_are_healthy(tmp_path):
    data = report()
    collector.publish(data, tmp_path / 'public.json', now=NOW)
    assert collector.validate_report(data, now=NOW)['fresh_ok'] == 4


@pytest.mark.parametrize('mutation', [
    lambda row: row.update(fetched_at=NOW.replace(tzinfo=None).isoformat()),
    lambda row: row.update(fetched_at=(NOW + timedelta(hours=1)).isoformat()),
    lambda row: row.update(items=[{'source': 'wrong', 'section': 'research', 'external_id': '1',
                                 'url': 'https://example.test/item', 'title': 'Wrong source'}]),
    lambda row: row.update(items='not a list'),
    lambda row: row.update(days=0),
])
def test_malformed_ok_record_cannot_pass_publication(tmp_path, mutation):
    data = report()
    mutation(data['sources']['a'])
    with pytest.raises(ValueError):
        collector.publish(data, tmp_path / 'public.json', now=NOW)
    assert not (tmp_path / 'public.json').exists()


def test_partial_failure_carries_only_matching_recent_good_record():
    previous, current = report(), report()
    original = (NOW - timedelta(hours=30)).isoformat()
    previous['sources']['d']['fetched_at'] = original
    fail(current, ['d'])
    merged = collector.carry_forward(current, previous, now=NOW)
    row = merged['sources']['d']
    assert row['status'] == 'ok' and row['carried_forward'] is True
    assert row['fetched_at'] == original
    assert row['latest_attempt']['error'] == 'Network failed'
    assert current['sources']['d']['status'] == 'error'
    assert collector.validate_report(merged, now=NOW)['fresh_ok'] == 3


@pytest.mark.parametrize('change', ['expired', 'mismatch', 'malformed'])
def test_carryforward_rejects_expired_changed_or_malformed_records(change):
    previous, current = report(), report()
    fail(current, ['d'])
    if change == 'expired':
        previous['sources']['d']['fetched_at'] = (NOW - timedelta(hours=49)).isoformat()
    elif change == 'mismatch':
        previous['sources']['d']['url'] = 'https://changed.test/rss'
    else:
        previous['sources']['d']['items'] = [{}]
    assert collector.carry_forward(current, previous, now=NOW)['sources']['d']['status'] == 'error'


def test_carryforward_cannot_mask_total_current_collection_failure():
    current = report()
    fail(current, list(current['sources']))
    merged = collector.carry_forward(current, report(), now=NOW)
    with pytest.raises(ValueError, match='coverage'):
        collector.validate_report(merged, now=NOW)


def test_fixture_manifest_must_not_contain_empty_config():
    data = report()
    data['sources'] = {}
    with pytest.raises(ValueError, match='coverage'):
        collector.validate_report(data, now=NOW)


def empty_venue_fields(spec):
    start = (NOW - timedelta(days=21)).date().isoformat()
    return {'venue_ids': list(spec.venue_ids), 'openalex_types': spec.openalex_types,
            'window': {'from': start, 'to': NOW.date().isoformat()},
            'coverage': {'exhausted': True, 'truncated': False, 'stop_reason': 'exhausted',
                         'fetched_count': 0, 'total_available': 0, 'oldest_publication_date': None,
                         'item_cap': 1000}}


def test_every_actual_configured_public_source_section_can_publish(tmp_path):
    sources = collector.public_specs(Path(__file__).parents[1] / 'config/sources.yaml')
    data = {'version': 1, 'public_only': True, 'generated_at': NOW.isoformat(), 'days': 21,
            'sources': {spec.name: {'kind': spec.kind, 'section': spec.section,
                                   'url': spec.url, 'category': spec.category,
                                   'days': 21, 'status': 'ok', 'fetched_at': NOW.isoformat(),
                                   'items': [], **(empty_preprint_fields(spec.server)
                                                   if spec.kind == 'biorxiv' else {}),
                                   **(empty_venue_fields(spec) if spec.kind == 'openalex_venues' else {})}
                        for spec in sources}}
    summary = collector.publish(data, tmp_path / 'actual-source-shapes.json', now=NOW)
    assert summary['fresh_ok'] == len(sources)
    # Both preprint servers are covered; medRxiv is kept. Journal listings
    # ride in the snapshot; profile-driven and author-driven sources stay live.
    assert {spec.server for spec in sources if spec.kind == 'biorxiv'} == {'biorxiv', 'medrxiv'}
    assert not any(spec.profile_driven for spec in sources)
    # Funding and event pages without CORS access ride along as optional kinds.
    assert {spec.kind for spec in sources} == {'rss', 'arxiv', 'biorxiv', 'openalex_venues', *collector.PAGE_KINDS,
                                               *collector.BUNDLED_KINDS}
    assert {row['section'] for row in data['sources'].values()} >= {'research', 'industry', 'ai', 'regulatory', 'world'}


def test_local_only_sources_never_enter_the_public_snapshot(tmp_path):
    # The Biophysical Society's terms forbid public re-posting, and Import AI
    # refuses the collector's datacenter address; local installs still read
    # both, the public collection and website do not.
    config = Path(__file__).parents[1] / 'config/sources.yaml'
    names = {spec.name for spec in collector.public_specs(config)}
    assert 'Biophysical Society Meetings' not in names and 'Import AI (Jack Clark)' not in names
    from dailydigest.config import load_sources
    local_only = {spec.name for spec in load_sources(str(config)) if spec.local_only}
    assert local_only == {'Biophysical Society Meetings', 'Import AI (Jack Clark)'}
    custom = tmp_path / 'sources.yaml'
    custom.write_text('events:\n'
                      '  - {name: Shared, kind: crs_events, url: "https://example.test/a"}\n'
                      '  - {name: Personal, kind: crs_events, url: "https://example.test/b", local_only: true}\n')
    assert [spec.name for spec in collector.public_specs(custom)] == ['Shared']


def test_push_section_outage_reuses_previous_validated_snapshot(tmp_path):
    previous, current = report(), report()
    old_time = (NOW - timedelta(hours=30)).isoformat()
    for row in previous['sources'].values():
        row['fetched_at'] = old_time
    fail(current, ['a', 'b', 'd'])  # Too few fresh records for a refresh.
    selected = collector.prepare_publication(current, previous, event='push', now=NOW)
    assert selected['publication']['mode'] == 'push-carry-forward'
    assert 'previous' in selected['publication']['warning'].lower()
    assert all(row['fetched_at'] == old_time for row in selected['sources'].values())
    assert all(row['carried_forward'] for row in selected['sources'].values())
    assert selected['sources']['b']['latest_attempt']['status'] == 'error'
    assert selected['sources']['c']['latest_attempt']['status'] == 'ok'
    summary = collector.publish(selected, tmp_path / 'public.json', now=NOW,
                                allow_carry_forward=True)
    assert summary['ok'] == 4 and summary['fresh_ok'] == 0
    # Push fallback is not mistaken for a successful scheduled refresh.
    with pytest.raises(ValueError, match='coverage'):
        collector.validate_report(selected, now=NOW)


@pytest.mark.parametrize('event', ['schedule', 'workflow_dispatch'])
def test_refresh_section_outage_without_a_valid_retained_record_remains_strict(event):
    current, previous = report(), report()
    fail(current, ['b'])
    previous['sources']['b']['fetched_at'] = (NOW - timedelta(hours=49)).isoformat()
    for retained in (None, previous):
        with pytest.raises(ValueError, match='coverage missing section'):
            collector.prepare_publication(current, retained, event=event, now=NOW)


@pytest.mark.parametrize('event', ['schedule', 'workflow_dispatch'])
def test_refresh_keeps_fresh_records_when_one_required_section_is_only_retained(event):
    # One upstream outage (e.g. export.arxiv.org) must not discard every fresh
    # record; the retained record keeps its original age and still expires.
    current, previous = report(), report()
    old_time = (NOW - timedelta(hours=30)).isoformat()
    previous['sources']['b']['fetched_at'] = old_time
    fail(current, ['b'])
    selected = collector.prepare_publication(current, previous, event=event, now=NOW)
    assert 'publication' not in selected
    assert selected['sources']['b']['carried_forward'] is True
    assert selected['sources']['b']['fetched_at'] == old_time
    assert selected['sources']['b']['latest_attempt']['status'] == 'error'
    summary = collector.validate_report(selected, now=NOW)
    assert summary['fresh_ok'] == 3 and summary['retained_only'] == ['industry']
    with pytest.raises(ValueError, match='expired'):
        collector.validate_report(selected, now=NOW + timedelta(hours=19))


@pytest.mark.parametrize('previous', [None, {}])
def test_push_fallback_requires_previous_snapshot(previous):
    current = report()
    fail(current, ['b'])
    with pytest.raises(ValueError, match='previous.*unavailable|previous.*invalid'):
        collector.prepare_publication(current, previous, event='push', now=NOW)


def test_push_fallback_refuses_previous_older_than_48_hours():
    current, previous = report(), report()
    fail(current, ['b'])
    previous['sources']['b']['fetched_at'] = (NOW - timedelta(hours=49)).isoformat()
    with pytest.raises(ValueError, match='previous.*expired|previous.*invalid'):
        collector.prepare_publication(current, previous, event='push', now=NOW)


@pytest.mark.parametrize('event', ['push', 'schedule', 'workflow_dispatch'])
def test_all_error_collection_never_reuses_previous_snapshot(event):
    current = report()
    fail(current, list(current['sources']))
    with pytest.raises(ValueError, match='no fresh successes'):
        collector.prepare_publication(current, report(), event=event, now=NOW)


def test_push_fallback_cannot_claim_new_or_changed_source_coverage():
    current, previous = report(), report()
    fail(current, ['b'])
    previous['sources']['b']['url'] = 'https://changed.test/feed'
    with pytest.raises(ValueError, match='previous.*configuration'):
        collector.prepare_publication(current, previous, event='push', now=NOW)


def test_push_fallback_can_reuse_a_still_valid_previous_fallback():
    current = report()
    fail(current, ['b'])
    first = collector.prepare_publication(current, report(), event='push', now=NOW)
    second = collector.prepare_publication(current, first, event='push', now=NOW + timedelta(hours=1))
    assert second['sources']['a']['fetched_at'] == NOW.isoformat()
    assert collector.validate_report(second, now=NOW + timedelta(hours=1),
                                     allow_carry_forward=True)['ok'] == 4


def test_carryforward_flag_does_not_allow_all_error_attempts():
    selected = report()
    selected['publication'] = {'mode': 'push-carry-forward'}
    for row in selected['sources'].values():
        row['carried_forward'] = True
        row['latest_attempt'] = {**row, 'status': 'error', 'items': []}
    with pytest.raises(ValueError, match='no fresh successes'):
        collector.validate_report(selected, now=NOW, allow_carry_forward=True)


def test_push_healthy_collection_needs_no_previous_snapshot():
    selected = collector.prepare_publication(report(), None, event='push', now=NOW)
    assert 'publication' not in selected
    assert collector.validate_report(selected, now=NOW)['fresh_ok'] == 4


def test_push_fallback_at_48_hour_boundary_is_still_valid():
    current, previous = report(), report()
    fail(current, ['b'])
    for row in previous['sources'].values():
        row['fetched_at'] = (NOW - timedelta(hours=48)).isoformat()
    selected = collector.prepare_publication(current, previous, event='push', now=NOW)
    assert collector.validate_report(selected, now=NOW, allow_carry_forward=True)['ok'] == 4


@pytest.mark.parametrize('event, expected', [('push', 0), ('schedule', 1), ('workflow_dispatch', 1)])
def test_cli_wires_event_policy_without_live_collection(tmp_path, monkeypatch, capsys, event, expected):
    from contextlib import nullcontext
    import json
    import sys

    current, previous = report(), report()
    # Main uses wall-clock time; make fixture age independent of the run date.
    now = datetime.now(timezone.utc).isoformat()
    current['generated_at'] = previous['generated_at'] = now
    for data in (current, previous):
        for row in data['sources'].values():
            row['fetched_at'] = now
    fail(current, ['a', 'b', 'd'])
    previous_path = tmp_path / 'previous.json'
    previous_path.write_text(json.dumps(previous))
    output = tmp_path / 'public.json'
    output.write_text('retained old output')
    monkeypatch.setattr(collector, 'collect', lambda *args: current)
    monkeypatch.setattr(collector, 'public_specs', lambda *args: [])
    monkeypatch.setattr(collector, 'isolated_settings', lambda *args: nullcontext())
    monkeypatch.setattr(collector.tempfile, 'mkdtemp', lambda **kwargs: str(tmp_path))
    monkeypatch.setattr(sys, 'argv', ['collect_sources', '--output', str(output),
                                    '--previous', str(previous_path), '--event', event])
    assert collector.main() == expected
    logged = json.loads(capsys.readouterr().out)
    if event == 'push':
        assert logged['publication']['mode'] == 'push-carry-forward'
        assert json.loads(output.read_text())['sources']['b']['fetched_at'] == now
    else:
        assert logged['status'] == 'rejected'
        assert set(logged['failures']) == {'a', 'b', 'd'}
        assert output.read_text() == 'retained old output'


def test_cli_retained_warning_does_not_claim_the_site_was_published(tmp_path, monkeypatch, capsys):
    # The collector runs before the build and browser gate; on Dec 2 and Dec 4
    # it logged "published" in runs whose deployment was then skipped.
    from contextlib import nullcontext

    now = datetime.now(timezone.utc)
    current, previous = report(now), report(now)
    previous['sources']['c']['fetched_at'] = (now - timedelta(hours=30)).isoformat()
    fail(current, ['c'], now)
    (tmp_path / 'previous.json').write_text(json.dumps(previous))
    monkeypatch.setattr(collector, 'collect', lambda *args: current)
    monkeypatch.setattr(collector, 'public_specs', lambda *args: [])
    monkeypatch.setattr(collector, 'isolated_settings', lambda *args: nullcontext())
    monkeypatch.setattr(collector.tempfile, 'mkdtemp', lambda **kwargs: str(tmp_path))
    monkeypatch.setattr(sys, 'argv', ['collect_sources', '--output', str(tmp_path / 'public.json'),
                                    '--previous', str(tmp_path / 'previous.json'), '--event', 'schedule'])
    assert collector.main() == 0
    warning = next(line for line in capsys.readouterr().err.splitlines() if 'No fresh records' in line)
    assert 'arxiv' in warning and 'published' not in warning
    assert 'accepted' in warning and 'original fetch' in warning


def test_malformed_previous_publication_metadata_is_rejected_cleanly():
    current, previous = report(), report()
    fail(current, ['a', 'b', 'd'])
    previous['publication'] = 'not an object'
    with pytest.raises(ValueError, match='previous.*invalid'):
        collector.prepare_publication(current, previous, event='push', now=NOW)


@pytest.mark.parametrize('degraded', [True, False])
def test_cli_warns_below_eighty_percent_fresh_without_rejecting_valid_coverage(
    tmp_path, monkeypatch, capsys, degraded
):
    from contextlib import nullcontext
    import json
    import sys

    current = report()
    now = datetime.now(timezone.utc).isoformat()
    current['generated_at'] = now
    for row in current['sources'].values():
        row['fetched_at'] = now
    if degraded:
        fail(current, ['d'])  # Three of four fresh; both kinds and all sections remain.
    output = tmp_path / 'public.json'
    monkeypatch.setattr(collector, 'collect', lambda *_args: current)
    monkeypatch.setattr(collector, 'public_specs', lambda *_args: [])
    monkeypatch.setattr(collector, 'isolated_settings', lambda *_args: nullcontext())
    monkeypatch.setattr(collector.tempfile, 'mkdtemp', lambda **_kwargs: str(tmp_path))
    monkeypatch.setattr(sys, 'argv', ['collect_sources', '--output', str(output), '--event', 'schedule'])

    assert collector.main() == 0
    captured = capsys.readouterr()
    logged = json.loads(captured.out)
    assert logged['fresh_ok'] == (3 if degraded else 4)
    assert output.is_file()
    if degraded:
        assert '::warning::' in captured.err
        assert '3/4' in captured.err and '80%' in captured.err
        assert logged['freshness_warning']
    else:
        assert not captured.err
        assert logged['freshness_warning'] is None


ENGLISH_ABSTRACT = ('This study presents a programmable DNA origami scaffold that assembles protein '
                    'cargo with nanometre precision and improved yield across buffers. ') * 3
FRENCH_ABSTRACT = ('Cette étude présente une nouvelle méthode de recherche pour assembler des protéines '
                   'avec une amélioration importante de la précision et du rendement. ') * 3


def report_with_items():
    data = report()
    data['sources']['a']['items'] = [
        {'source': 'a', 'section': 'research', 'external_id': key, 'url': f'https://example.test/{key}',
         'title': title, 'abstract': abstract}
        for key, title, abstract in [('en', 'A scaffold', ENGLISH_ABSTRACT),
                                     ('fr', 'Une méthode', FRENCH_ABSTRACT),
                                     ('short', 'Perovskite solar cells', '')]]
    return data


def test_language_decisions_are_optional_and_absent_is_backward_compatible():
    data = report_with_items()
    assert 'language_decisions' not in collector.validate_report(data, now=NOW)


def test_published_language_decisions_match_the_runtime_filter(tmp_path):
    from dailydigest.dedupe import filter_english, language_rule_version, language_sample_key
    from dailydigest.models import Item
    import json

    annotated = collector.with_language_decisions(report_with_items())
    decisions = annotated['language_decisions']
    assert decisions['rule_version'] == language_rule_version()
    items = [Item.model_validate(row) for row in annotated['sources']['a']['items']]
    # Short text is decided by length alone and is not stored.
    assert decisions['allowed'] == {language_sample_key((it.title + ' ' + it.abstract).strip()):
                                    it.external_id == 'en' for it in items if it.external_id != 'short'}
    assert ([it.external_id for it in filter_english(items, decisions)]
            == [it.external_id for it in filter_english(items)] == ['en', 'short'])
    summary = collector.publish(annotated, tmp_path / 'public.json', now=NOW)
    assert summary['language_decisions'] == 'current'
    assert json.loads((tmp_path / 'public.json').read_text())['language_decisions'] == decisions
    # Re-annotation replaces, never merges with, an earlier map.
    stale = {**annotated, 'language_decisions': {'rule_version': 'old', 'allowed': {'0' * 64: False}}}
    assert collector.with_language_decisions(stale)['language_decisions'] == decisions


def test_other_rule_version_is_valid_but_reported_as_ignored():
    data = report_with_items()
    data['language_decisions'] = {'rule_version': 'english-filter-r0', 'allowed': {'0' * 64: True}}
    assert collector.validate_report(data, now=NOW)['language_decisions'] == 'version-mismatch'


@pytest.mark.parametrize('decisions', [
    None, [], 'map', {'allowed': {}}, {'rule_version': 1, 'allowed': {}},
    {'rule_version': 'v', 'allowed': []},
    {'rule_version': 'v', 'allowed': {'not-a-sha': True}},
    {'rule_version': 'v', 'allowed': {'0' * 64: 'yes'}},
    {'rule_version': 'v', 'allowed': {f'{index:064x}': True for index in range(4)}},  # > items
])
def test_malformed_language_decisions_cannot_publish(tmp_path, decisions):
    data = report_with_items()
    data['language_decisions'] = decisions
    with pytest.raises(ValueError, match='language decisions'):
        collector.publish(data, tmp_path / 'public.json', now=NOW)
    assert not (tmp_path / 'public.json').exists()


def test_cli_publishes_language_decisions(tmp_path, monkeypatch, capsys):
    from contextlib import nullcontext
    import json
    import sys

    current = report_with_items()
    now = datetime.now(timezone.utc).isoformat()
    current['generated_at'] = now
    for row in current['sources'].values():
        row['fetched_at'] = now
    output = tmp_path / 'public.json'
    monkeypatch.setattr(collector, 'collect', lambda *_args: current)
    monkeypatch.setattr(collector, 'public_specs', lambda *_args: [])
    monkeypatch.setattr(collector, 'isolated_settings', lambda *_args: nullcontext())
    monkeypatch.setattr(collector.tempfile, 'mkdtemp', lambda **_kwargs: str(tmp_path))
    monkeypatch.setattr(sys, 'argv', ['collect_sources', '--output', str(output), '--event', 'schedule'])
    assert collector.main() == 0
    assert json.loads(capsys.readouterr().out)['language_decisions'] == 'current'
    assert len(json.loads(output.read_text())['language_decisions']['allowed']) == 2


def test_failed_optional_page_sources_do_not_withhold_the_snapshot(tmp_path):
    data = report()
    data['sources']['UKRI'] = {'kind': 'ukri_funding', 'section': 'opportunities', 'url': None, 'category': None,
                               'days': 21, 'status': 'error', 'attempted_at': NOW.isoformat(), 'items': [],
                               'error': 'RuntimeError: listing changed'}
    summary = collector.validate_report(data, now=NOW)
    assert summary['ok'] == len(data['sources']) - 1


def test_every_page_kind_is_snapshot_wrapped_and_audited():
    """A page kind collected server-side must also be read from the snapshot in
    browsers and probed by the CORS audit; the three lists move together."""
    from dailydigest.ingest.base import dispatch_source
    from dailydigest.models import SourceSpec

    network_spec = importlib.util.spec_from_file_location(
        'browser_network_page_kinds', Path(__file__).parents[1] / 'browser/network.py')
    network = importlib.util.module_from_spec(network_spec)
    network_spec.loader.exec_module(network)
    network.install_public_source_fallback('/assets/public-sources.json', loader=lambda: {'sources': {}})
    audit = (Path(__file__).parents[1] / 'browser/source-audit.mjs').read_text(encoding='utf-8')
    for kind in collector.PAGE_KINDS:
        adapter = dispatch_source(SourceSpec(name=kind, kind=kind, section='events'))
        assert hasattr(type(adapter).fetch, '_public_snapshot_original'), kind
        assert f"case '{kind}':" in audit, kind
    # The bundled lists ride along for the thin reader; this site reads its own
    # copy, so a snapshot record never adds a second one.
    for kind in collector.BUNDLED_KINDS:
        adapter = dispatch_source(SourceSpec(name=kind, kind=kind, section='events'))
        assert not hasattr(type(adapter).fetch, '_public_snapshot_original'), kind
        assert f"case '{kind}':" in audit, kind


def test_bundled_lists_are_collected_from_the_app_files_without_requests(monkeypatch):
    from dailydigest.models import SourceSpec

    monkeypatch.setattr('dailydigest.ingest.curated._today', lambda: NOW.date())
    specs = [SourceSpec(name='Fellowships and awards', kind='curated_calls', section='events', calls=True,
                        endpoint='calls.yaml', lookahead_days=365),
             SourceSpec(name='Flagship meetings', kind='curated_events', section='events',
                        endpoint='meetings.yaml', lookahead_days=548)]
    snapshot = collector.collect(specs, now=lambda: NOW)
    for spec in specs:
        record = snapshot['sources'][spec.name]
        assert record['status'] == 'ok' and record['kind'] == spec.kind and record['section'] == 'events'
        assert record['items'] and all(item['source'] == spec.name for item in record['items'])
    calls = snapshot['sources']['Fellowships and awards']['items']
    assert all(item['metadata']['record_type'] == 'call' for item in calls)
    assert collector.validate_report(snapshot, now=NOW)['fresh_ok'] == 2


def test_a_retained_copy_outlives_the_build_that_publishes_it():
    # On 2026-12-27 a copy passed collection and reached 48 hours minutes later,
    # so the build rejected the whole site.
    current, previous, _ = scenario('scheduled-retained-arxiv', NOW)
    name = 'c'
    for age, kept in [(timedelta(hours=46, minutes=59), True), (timedelta(hours=47, minutes=57), False)]:
        previous['sources'][name]['fetched_at'] = (NOW - age).isoformat()
        merged = collector.carry_forward(current, previous, now=NOW)
        assert bool(merged['sources'][name].get('carried_forward')) is kept
        for minutes in (0, 10, 59):  # collection, build and browser checks
            collector._validate_record(name, merged['sources'][name], now=NOW + timedelta(minutes=minutes))


def test_nature_fallback_only_near_expiry_preserves_rss_error_and_unique_journal_dois(monkeypatch):
    from dailydigest.ingest.openalex import OpenAlexVenuesSource
    from dailydigest.models import Item

    name = 'Nature Materials'
    record = dict(kind='rss', section='research', url='https://www.nature.com/nmat.rss',
                  days=21, category=None, items=[])
    old = dict(record, status='ok', fetched_at=(NOW - timedelta(hours=47)).isoformat())
    old['items'] = [{'url': 'https://doi.org/10.1038/paper', 'external_id': 'original-rss-id'}]
    previous = {'sources': {name: old}}
    failed = dict(record, status='error', error='HTTP 503', fetched_at=None)
    sources = {name: failed.copy(), 'Other': {'items': [{'url': 'https://doi.org/10.1038/taken'}]}}
    calls = []

    def listing(self, spec, days):
        calls.append((spec.venue_ids, days))
        return [Item(source=journal, section='research', url='https://doi.org/10.1038/'+doi,
                     title='Paper', external_id=doi, published_at=NOW)
                for journal, doi in [(name, 'paper'), (name, 'PAPER'), (name, 'taken'), ('Nature', 'wrong')]]

    monkeypatch.setattr(OpenAlexVenuesSource, 'fetch', listing)
    collector.nature_fallbacks(sources, previous, now=NOW)
    assert not calls
    later = NOW + timedelta(seconds=1)
    collector.nature_fallbacks(sources, previous, now=later)
    assert calls == [(['S103895331'], 21)]
    fallback = sources[name]
    assert fallback['venue_fallback'] == 'S103895331'
    assert fallback['latest_attempt']['error'] == 'HTTP 503'
    assert fallback['rss_fetched_at'] == old['fetched_at']
    assert [r['external_id'] for r in fallback['items']] == ['original-rss-id']
    recovered = {name: dict(record, status='ok', fetched_at=later.isoformat())}
    collector.nature_fallbacks(recovered, {'sources': sources}, now=later)
    assert not collector._earlier_rows({'sources': sources}, None, name, recovered[name])
    assert len(calls) == 1

    for result in [[], RuntimeError('HTTP 429')]:
        def unavailable(*args, result=result, **kwargs):
            if isinstance(result, Exception):
                raise result
            return result
        monkeypatch.setattr(OpenAlexVenuesSource, 'fetch', unavailable)
        retry = {name: failed.copy()}
        collector.nature_fallbacks(retry, {'sources': sources}, now=later)
        assert retry[name]['status'] == 'error' and not retry[name]['items']
        assert retry[name]['rss_fetched_at'] == old['fetched_at']
