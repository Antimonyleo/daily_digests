"""Release failures must surface without granting build jobs deploy privileges."""
from pathlib import Path
import re

import pytest
import yaml


@pytest.mark.parametrize('file, job', [('ci.yml', 'browser-unit'), ('browser-pages.yml', 'build')])
def test_browser_dependencies_are_installed_before_runtime_tests(file, job):
    root = Path(__file__).resolve().parents[1]
    workflow = yaml.load((root / '.github/workflows' / file).read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs'][job]['steps']
    installs = [(i, step) for i, step in enumerate(steps) if 'npm ci' in step.get('run', '')]
    assert len(installs) == 1, 'The Pyodide bytecode test requires the locked Node dependencies'
    index, install = installs[0]
    assert install.get('working-directory') == 'prototypes/browser-compute'
    assert '--ignore-scripts' in install['run']
    tests = [i for i, step in enumerate(steps) if 'node --test' in step.get('run', '')]
    assert tests and index < min(tests), 'A clean runner must install Pyodide before importing its tests'


def test_dependency_advisories_block_checks_and_publication():
    root = Path(__file__).resolve().parents[1]
    for file, job in [('ci.yml', 'browser-unit'), ('browser-pages.yml', 'build')]:
        workflow = yaml.load((root / '.github/workflows' / file).read_text(), Loader=yaml.BaseLoader)
        steps = workflow['jobs'][job]['steps']
        audits = [(i, step) for i, step in enumerate(steps) if 'npm audit ' in step.get('run', '')]
        assert len(audits) == 1
        index, audit = audits[0]
        assert audit.get('continue-on-error', 'false') == 'false'
        assert '--audit-level=moderate' in audit['run']
        if file == 'browser-pages.yml':
            build = next(i for i, step in enumerate(steps) if 'python browser/build.py' in step.get('run', ''))
            assert index < build


def test_release_permissions_checks_and_failure_reporting():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    assert workflow['permissions'] == {'contents': 'read', 'actions': 'read'}
    jobs = workflow['jobs']
    assert jobs['deploy']['needs'] == 'build'
    assert jobs['deploy']['permissions'] == {'pages': 'write', 'id-token': 'write'}
    assert 'permissions' not in jobs['build']
    assert set(jobs) == {'collect', 'build', 'keep-schedule', 'deploy', 'live-data'}
    assert any('pytest' in step.get('run', '') for step in jobs['build']['steps'])
    for job in jobs.values():
        for step in job['steps']:
            if 'uses' in step:
                assert re.search(r'@[0-9a-f]{40}$', step['uses'])


def test_collection_has_its_own_budget_and_only_passes_public_snapshots_to_build():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(),
                         Loader=yaml.BaseLoader)
    collect = workflow['jobs']['collect']
    build = workflow['jobs']['build']
    assert build['needs'] == 'collect'
    assert 'if' not in collect and 'permissions' not in collect
    steps = collect['steps']
    assert steps[0]['with']['ref'] == '${{ github.sha }}'
    run = next(i for i, step in enumerate(steps) if 'collect_sources.py' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/upload-artifact@'))
    assert run < upload
    for filename in ('previous-public-sources.json', 'previous-public-sources-catchup.json'):
        path = f'browser/.build-cache/{filename}'
        assert f'--output {path} ' in steps[run - 1]['run'] and path in steps[run]['run']
    for step in (steps[run], steps[upload]):
        assert 'if' not in step and step.get('continue-on-error', 'false') == 'false'
    artifact = steps[upload]['with']
    assert artifact['if-no-files-found'] == 'error'
    assert artifact['path'].splitlines() == ['public-snapshot/public-sources.json',
                                             'public-snapshot/public-sources-catchup.json']
    assert all(path in steps[run]['run'] for path in artifact['path'].splitlines())
    steps = build['steps']
    download = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/download-artifact@'))
    assert steps[download]['with'] == {'name': artifact['name'], 'path': 'browser/.build-cache'}
    assert 'if' not in steps[download] and steps[download].get('continue-on-error', 'false') == 'false'
    assert download < next(i for i, step in enumerate(steps) if 'python browser/build.py' in step.get('run', ''))


def test_release_exercises_both_browser_kernels_before_upload():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    runs = '\n'.join(step.get('run', '') for step in steps)
    assert 'prototypes/browser-compute/browser.test.mjs' in runs
    assert 'node browser/verify-browser.mjs' in runs
    acceptance = next(i for i, step in enumerate(steps) if 'node browser/verify-browser.mjs' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/upload-pages-artifact@'))
    assert acceptance < upload
    # Acceptance must use the served project subpath.
    assert steps[acceptance].get("env", {}).get("DAILYDIGEST_BROWSER_URL") == "http://127.0.0.1:8767/daily_digests/"


def test_release_runs_one_end_to_end_check_on_generated_fixtures():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    runs = '\n'.join(step.get('run', '') for step in steps)
    assert runs.count('node browser/verify-') == 1
    fixtures = next(i for i, step in enumerate(steps) if 'browser/make_test_fixture.py' in step.get('run', ''))
    e2e = next(i for i, step in enumerate(steps) if 'node browser/verify-browser.mjs' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/upload-pages-artifact@'))
    assert fixtures < e2e < upload
    assert steps[e2e].get('continue-on-error', 'false') == 'false'


def test_live_data_alert_runs_after_every_refresh_with_only_issue_permission():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    job = workflow['jobs']['live-data']
    assert job['needs'] == ['build', 'deploy']
    assert job['permissions'] == {'contents': 'read', 'issues': 'write'}
    # always(): a failed build must still let the age check run.
    assert 'always()' in job['if']
    assert "github.event_name == 'schedule'" in job['if']
    [step] = [step for step in job['steps'] if 'live_data_alert.py' in step.get('run', '')]
    assert step['continue-on-error'] == 'true'
    assert 'secrets.GITHUB_TOKEN' in step['env']['GITHUB_TOKEN']


def test_scheduled_runs_keep_the_schedules_enabled_with_only_that_permission():
    root = Path(__file__).resolve().parents[1] / '.github/workflows'
    workflow = yaml.load((root / 'browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    job = workflow['jobs']['keep-schedule']
    assert job['permissions'] == {'actions': 'write'}
    assert "github.event_name == 'schedule'" in job['if'] and "refs/heads/main" in job['if']
    assert 'needs' not in job  # a failed build must not stop the keep-alive
    [step] = job['steps']
    assert step['continue-on-error'] == 'true' and 'uses' not in step
    scheduled = {path.name for path in root.glob('*.yml')
                 if 'schedule' in yaml.load(path.read_text(), Loader=yaml.BaseLoader)['on']}
    assert scheduled == {'browser-pages.yml'}
    assert 'workflows/browser-pages.yml/enable' in step['run']


def test_public_comparison_cache_is_restored_before_static_build():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    restore = next(i for i, step in enumerate(steps) if 'fetch_public_embeddings.py' in step.get('run', ''))
    build = next(i for i, step in enumerate(steps) if 'python browser/build.py' in step.get('run', ''))
    assert restore < build


def test_every_ci_job_has_a_bounded_timeout():
    root = Path(__file__).resolve().parents[1]
    for name in ('browser-pages.yml', 'ci.yml'):
        workflow = yaml.load((root / '.github/workflows' / name).read_text(), Loader=yaml.BaseLoader)
        for job in workflow['jobs'].values():
            assert 1 <= int(job['timeout-minutes']) <= 60


def test_pages_uses_event_commit_and_checks_browser_tree_before_bootstrap():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    assert {'push', 'schedule', 'workflow_dispatch'} <= workflow['on'].keys()
    assert 'pull_request' not in workflow['on']
    steps = workflow['jobs']['build']['steps']
    checkout = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/checkout@'))
    assert steps[checkout]['with']['ref'] == '${{ github.sha }}'
    guard = next(i for i, step in enumerate(steps) if 'test -f browser/build.py' in step.get('run', ''))
    bootstrap = next(i for i, step in enumerate(steps) if 'uv sync' in step.get('run', ''))
    assert checkout < guard < bootstrap


def test_pull_requests_run_browser_unit_checks_without_publishing():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
    assert 'pull_request' in workflow['on']
    job = workflow['jobs']['browser-unit']
    assert 'if' not in job
    assert not job.get('permissions', {}).get('pages')
    steps = job['steps']
    assert any(step.get('with', {}).get('node-version') == '24' for step in steps)
    runs = '\n'.join(step.get('run', '') for step in steps)
    assert 'node --test --test-isolation=none browser/*.test.mjs' in runs
    assert 'prototypes/browser-compute/browser.test.mjs' in runs
    assert 'collect_sources.py' not in runs


def test_only_main_can_publish_or_update_production_refresh_incidents():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    assert set(workflow['on']['push']['branches']) == {'main'}
    assert 'if' not in workflow['jobs']['build']
    for name in ('deploy', 'live-data'):
        assert "github.ref == 'refs/heads/main'" in workflow['jobs'][name]['if']


def test_scheduled_refresh_skips_code_checks_only_after_this_commit_passed_on_push():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    scope = next(step for step in steps if step.get('id') == 'scope')
    assert 'event=push&status=success' in scope['run'] and 'github.sha' in scope['run']
    assert 'full=true' in scope['run']
    gated = "steps.scope.outputs.full == 'true'"
    for marker in ('pytest', 'node --test'):
        step = next(step for step in steps if marker in step.get('run', ''))
        assert gated in step.get('if', ''), marker
    # verify-browser.mjs reads the acceptance fixtures, so they are always prepared.
    # The dependency audit always runs so a new advisory surfaces on the next refresh.
    steps = steps + workflow['jobs']['collect']['steps']
    for marker in ('npm audit ', 'collect_sources.py', 'python browser/build.py', 'make_test_fixture.py', 'verify-browser.mjs'):
        step = next(step for step in steps if marker in step.get('run', ''))
        assert 'if' not in step, marker


def test_reader_feed_is_built_from_this_snapshot_and_its_published_vectors():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    build = next(i for i, step in enumerate(steps) if 'python browser/build.py' in step.get('run', ''))
    feed = next(i for i, step in enumerate(steps) if 'browser/reader_feed.py' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if 'upload-pages-artifact' in step.get('uses', ''))
    assert build < feed < upload, 'vectors are published by build.py; the feed points into them'
    run = steps[feed]['run']
    assert 'browser/dist/assets/public-embeddings.json' in run and '--previous' in run
    assert 'rm -f browser/dist/assets/reader-feed' in run, 'a failed build must not publish a partial feed'
