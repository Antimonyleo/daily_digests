"""The only operational alert: published data over 48 hours old. No networking."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path

spec = importlib.util.spec_from_file_location('live_data_alert', Path(__file__).resolve().parents[1] / 'browser/live_data_alert.py')
alert = importlib.util.module_from_spec(spec)
NOW = datetime(2026, 12, 13, 12, tzinfo=timezone.utc)


def load():
    spec.loader.exec_module(alert)
    return alert


class Reply:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def read(self):
        return json.dumps(self.payload).encode()


def issue_environment(monkeypatch):
    monkeypatch.setenv('GITHUB_TOKEN', 'fixture-private-token')
    monkeypatch.setenv('GITHUB_REPOSITORY', 'example/digest')
    monkeypatch.setenv('GITHUB_RUN_ID', '123')


def issue_transport(module, monkeypatch, existing):
    calls = []

    def request(req, timeout):
        calls.append(req)
        assert req.headers['Authorization'] == 'Bearer fixture-private-token'
        assert timeout == 10
        return Reply(existing if req.get_method() == 'GET' else {'number': 42})

    monkeypatch.setattr(module, 'urlopen', request)
    return calls


def bot_issue(module, state, number=42):
    return {'number': number, 'state': state, 'title': module.TITLE, 'body': module.MARKER,
            'user': {'login': 'github-actions[bot]', 'type': 'Bot'}}


def test_age_comes_from_the_published_snapshot(monkeypatch):
    module = load()
    generated = (NOW - timedelta(hours=50)).isoformat()
    seen = []

    def fetch(req, timeout):
        seen.append(req.full_url)
        return Reply({'generated_at': generated})

    monkeypatch.setattr(module, 'urlopen', fetch)
    assert module.live_data_age(NOW) == timedelta(hours=50)
    assert seen == [module.LIVE_SNAPSHOT]


def test_unreadable_snapshot_counts_as_stale_after_one_retry(monkeypatch):
    module = load()
    monkeypatch.setattr(module.time, 'sleep', lambda _seconds: None)
    attempts = []
    monkeypatch.setattr(module, 'urlopen', lambda req, timeout: attempts.append(req) or (_ for _ in ()).throw(OSError('down')))
    assert module.live_data_age(NOW) is None
    assert len(attempts) == 2
    monkeypatch.setattr(module, 'urlopen', lambda req, timeout: Reply({'generated_at': '2026-12-13T00:00:00'}))
    assert module.live_data_age(NOW) is None


def test_fresh_data_opens_nothing_and_closes_an_open_issue(monkeypatch):
    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(hours=47))
    calls = issue_transport(module, monkeypatch, [])
    assert module.main() == 0
    assert [req.get_method() for req in calls] == ['GET']
    calls = issue_transport(module, monkeypatch, [bot_issue(module, 'open')])
    assert module.main() == 0
    assert json.loads(calls[-1].data)['state'] == 'closed'


def test_stale_data_creates_one_public_only_issue(monkeypatch):
    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(hours=49))
    calls = issue_transport(module, monkeypatch, [])
    assert module.main() == 0
    assert [req.get_method() for req in calls] == ['GET', 'POST']
    assert calls[-1].full_url == 'https://api.github.com/repos/example/digest/issues'
    payload = json.loads(calls[-1].data)
    assert payload['title'] == module.TITLE
    assert '49 hours' in payload['body'] and 'actions/runs/123' in payload['body']
    assert 'fixture-private-token' not in json.dumps(payload)


def test_unreadable_site_is_reported_as_such(monkeypatch):
    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: None)
    calls = issue_transport(module, monkeypatch, [])
    assert module.main() == 0
    assert 'could not be read' in json.loads(calls[-1].data)['body']


def test_repeated_staleness_reopens_the_existing_issue_without_duplicates(monkeypatch):
    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(days=3))
    calls = issue_transport(module, monkeypatch, [bot_issue(module, 'closed')])
    assert module.main() == 0
    assert [req.get_method() for req in calls] == ['GET', 'PATCH']
    assert calls[-1].full_url.endswith('/issues/42')
    assert json.loads(calls[-1].data)['state'] == 'open'


def test_issue_ignores_human_spoofs_and_pull_requests(monkeypatch):
    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(days=3))
    spoof = {**bot_issue(module, 'open', 17), 'user': {'login': 'untrusted-reader', 'type': 'User'}}
    calls = issue_transport(module, monkeypatch, [spoof, {**bot_issue(module, 'open', 18), 'pull_request': {}},
                                                  bot_issue(module, 'open')])
    assert module.main() == 0
    assert calls[-1].full_url.endswith('/issues/42')


def test_missing_configuration_or_permission_error_is_visible_without_credentials(monkeypatch, capsys):
    module = load()
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(days=3))
    monkeypatch.delenv('GITHUB_TOKEN', raising=False)
    assert module.main() == 1
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'urlopen', lambda *a, **k: (_ for _ in ()).throw(OSError('fixture-private-token')))
    assert module.main() == 1
    output = capsys.readouterr().out
    assert 'issue' in output.lower() and 'fixture-private-token' not in output


def test_issue_api_retries_one_server_error_but_never_a_post(monkeypatch):
    from urllib.error import HTTPError

    module = load()
    issue_environment(monkeypatch)
    monkeypatch.setattr(module, 'live_data_age', lambda: timedelta(days=3))
    monkeypatch.setattr(module.time, 'sleep', lambda _seconds: None)
    replies = issue_transport(module, monkeypatch, [])
    inner, failures = module.urlopen, []

    def flaky_get(request, timeout):
        if not failures:
            failures.append(request)
            raise HTTPError(request.full_url, 502, 'Bad Gateway', {}, None)
        return inner(request, timeout)

    monkeypatch.setattr(module, 'urlopen', flaky_get)
    assert module.main() == 0
    assert [req.get_method() for req in replies] == ['GET', 'POST']
    posts = []

    def failing_post(request, timeout):
        if request.get_method() == 'POST':
            posts.append(request)
            raise HTTPError(request.full_url, 502, 'Bad Gateway', {}, None)
        return inner(request, timeout)

    monkeypatch.setattr(module, 'urlopen', failing_post)
    assert module.main() == 1
    assert len(posts) == 1
