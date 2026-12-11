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
    assert jobs['notify-failure']['needs'] == ['build', 'deploy']
    condition = jobs['notify-failure']['if']
    assert 'always()' in condition and "needs.build.result == 'failure'" in condition
    assert "needs.deploy.result == 'failure'" in condition
    assert any('pytest' in step.get('run', '') for step in jobs['build']['steps'])
    for job in jobs.values():
        for step in job['steps']:
            if 'uses' in step:
                assert re.search(r'@[0-9a-f]{40}$', step['uses'])


def test_release_exercises_both_browser_kernels_before_upload():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    runs = '\n'.join(step.get('run', '') for step in steps)
    assert 'prototypes/browser-compute/browser.test.mjs' in runs
    assert 'node browser/verify-browser.mjs' in runs
    assert 'node browser/verify-semantic.mjs' in runs
    acceptance = next(i for i, step in enumerate(steps) if 'node browser/verify-semantic.mjs' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/upload-pages-artifact@'))
    assert acceptance < upload
    # Both kernels must use the served project subpath, including the matcher
    # whose standalone default differs from the full browser acceptance tool.
    assert steps[acceptance].get("env", {}).get("DAILYDIGEST_BROWSER_URL") == "http://127.0.0.1:8767/daily_digests/"


def test_release_runs_daily_flow_with_generated_not_local_history_fixtures():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    fixtures = next(i for i, step in enumerate(steps) if 'browser/make_test_fixture.py' in step.get('run', ''))
    daily = next(i for i, step in enumerate(steps) if 'node browser/verify-daily-release.mjs' in step.get('run', ''))
    upload = next(i for i, step in enumerate(steps) if step.get('uses', '').startswith('actions/upload-pages-artifact@'))
    assert fixtures < daily < upload
    assert steps[daily]['env']['DAILYDIGEST_BREW_SITE'] == 'browser/dist'
    assert steps[daily]['env']['DAILYDIGEST_BREW_FIXTURES'] == '.full-review/browser-launch-2026-10-13'
    assert steps[daily].get('continue-on-error', 'false') == 'false'
    settings = next(i for i, step in enumerate(steps) if 'node browser/verify-settings-priorities.mjs' in step.get('run', ''))
    assert settings < upload


def test_recurring_issue_is_scoped_to_strict_refreshes_and_its_own_permissions():
    workflow = yaml.load((Path(__file__).resolve().parents[1]/'.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    job = workflow['jobs']['refresh-status']
    assert job['needs'] == ['build', 'deploy']
    assert job['permissions'] == {'contents': 'read', 'issues': 'write'}
    assert "github.event_name == 'schedule'" in job['if']
    assert "github.event_name == 'workflow_dispatch'" in job['if']
    assert "needs.deploy.result == 'success'" in job['if']
    report = next(step for step in job['steps'] if 'report_failure.py' in step.get('run', ''))
    assert report['env']['DAILYDIGEST_ALERT_MODE'] == 'github-issue'
    assert 'secrets.GITHUB_TOKEN' in report['env']['GITHUB_TOKEN']
    assert 'needs.build.result' in report['env']['DAILYDIGEST_REFRESH_RESULT']


def test_scheduled_runs_keep_the_schedules_enabled_with_only_that_permission():
    root = Path(__file__).resolve().parents[1] / '.github/workflows'
    workflow = yaml.load((root / 'browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    job = workflow['jobs']['keep-schedule']
    assert job['permissions'] == {'actions': 'write'}
    assert "github.event_name == 'schedule'" in job['if'] and "refs/heads/main" in job['if']
    assert 'needs' not in job  # a failed build must not stop the keep-alive
    [step] = job['steps']
    assert step['continue-on-error'] == 'true' and 'uses' not in step
    scheduled = {name for name in ('browser-pages.yml', 'source-audit.yml')
                 if 'schedule' in yaml.load((root / name).read_text(), Loader=yaml.BaseLoader)['on']}
    assert scheduled == {'browser-pages.yml', 'source-audit.yml'}
    assert all('workflows/${workflow}/enable' in step['run'] and name in step['run'] for name in scheduled)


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
    assert any('verify-guide-backup.mjs' in step.get('run', '') for step in steps)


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
    for name in ('deploy', 'notify-failure', 'refresh-status'):
        assert "github.ref == 'refs/heads/main'" in workflow['jobs'][name]['if']


def test_scheduled_refresh_skips_code_checks_only_after_this_commit_passed_on_push():
    workflow = yaml.load((Path(__file__).resolve().parents[1] / '.github/workflows/browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    steps = workflow['jobs']['build']['steps']
    scope = next(step for step in steps if step.get('id') == 'scope')
    assert 'event=push&status=success' in scope['run'] and 'github.sha' in scope['run']
    assert 'full=true' in scope['run']
    gated = "steps.scope.outputs.full == 'true'"
    for marker in ('pytest', 'node --test', 'verify-pip.mjs', 'verify-guide-backup.mjs',
                   'verify-daily-release.mjs', 'verify-tab-handoff.mjs', 'verify-article-figure.mjs'):
        step = next(step for step in steps if marker in step.get('run', ''))
        assert gated in step.get('if', ''), marker
    # verify-browser.mjs reads the acceptance fixtures, so they are always prepared.
    # The dependency audit always runs so a new advisory surfaces on the next refresh.
    for marker in ('npm audit ', 'collect_sources.py', 'python browser/build.py', 'make_test_fixture.py', 'verify-browser.mjs'):
        step = next(step for step in steps if marker in step.get('run', ''))
        assert 'if' not in step, marker


def test_issue_bookkeeping_cannot_fail_a_run():
    root = Path(__file__).resolve().parents[1] / '.github/workflows'
    pages = yaml.load((root / 'browser-pages.yml').read_text(), Loader=yaml.BaseLoader)
    audit = yaml.load((root / 'source-audit.yml').read_text(), Loader=yaml.BaseLoader)
    for steps in (pages['jobs']['refresh-status']['steps'], audit['jobs']['audit']['steps']):
        report = next(step for step in steps if 'report_failure.py' in step.get('run', ''))
        assert report['continue-on-error'] == 'true'
    run = next(step for step in audit['jobs']['audit']['steps'] if step.get('id') == 'audit')['run']
    assert 'rm -f .source-audit/report.json' in run and '|| return 1' in run
