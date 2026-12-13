"""Open one public issue only when the published data is over 48 hours old.

A single failed refresh is not an alert: the next scheduled run usually
succeeds. Never include profiles, logs or credentials.
"""
import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError
from urllib.request import Request, urlopen

LIVE_SNAPSHOT = 'https://antimonyleo.github.io/daily_digests/assets/public-sources.json'
STALE_AFTER = timedelta(hours=48)
TITLE = 'DailyDigest live data is more than 48 hours old'
MARKER = '<!-- dailydigest-live-data-alert-v1 -->'


def live_data_age(now=None):
    """Age of the published snapshot, or None when it cannot be read."""
    now = now or datetime.now(timezone.utc)
    url = os.environ.get('DAILYDIGEST_LIVE_SNAPSHOT', LIVE_SNAPSHOT)
    for attempt in range(2):
        try:
            with urlopen(Request(url, headers={'Cache-Control': 'no-cache'}), timeout=30) as response:
                generated = datetime.fromisoformat(json.loads(response.read())['generated_at'])
            if generated.tzinfo is None:
                return None
            return now - generated
        except (OSError, ValueError, KeyError, TypeError):
            if attempt:
                return None
            time.sleep(10)


def stale_body(age):
    if age is None:
        return ('The published source snapshot could not be read, so readers may not be '
                'getting fresh papers. Check that the site is up and the latest refresh run.')
    hours = int(age.total_seconds() // 3600)
    return (f'The published papers were collected {hours} hours ago. Scheduled refreshes '
            'have not published new data for over 48 hours, so readers see an aging digest. '
            'The run log names the failing step.\n\n'
            'This issue is reused while the data stays stale and closes itself once fresh '
            'data is live again.')


def report_issue(result, body=''):
    """Maintain one public operational issue; never attach logs or reader state."""
    repository = os.environ.get('GITHUB_REPOSITORY', '')
    token = os.environ.get('GITHUB_TOKEN', '')
    run_id = os.environ.get('GITHUB_RUN_ID', '')
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', repository) or not token or not run_id.isdigit() or result not in {'success', 'failure'}:
        print('::warning::The live-data issue is not configured. Check the workflow token and public run metadata.')
        return 1
    endpoint = f'https://api.github.com/repos/{repository}/issues'

    def api(url, method='GET', payload=None):
        request = Request(url, method=method,
                          data=json.dumps(payload).encode() if payload is not None else None,
                          headers={'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
                                   'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json'})
        for attempt in range(2):
            # One retry for a brief GitHub API outage; 4xx answers are final.
            try:
                with urlopen(request, timeout=10) as response:
                    return json.loads(response.read())
            # A retried POST could open a duplicate issue; GET and PATCH are safe.
            except HTTPError as exc:
                if attempt or exc.code < 500 or method == 'POST':
                    raise
            except OSError:
                if attempt or method == 'POST':
                    raise
            time.sleep(5)

    try:
        page, existing = 1, None
        while existing is None:
            issues = api(f'{endpoint}?state=all&sort=updated&direction=desc&per_page=100&page={page}')
            if not isinstance(issues, list):
                raise ValueError('Invalid GitHub response')
            existing = next((row for row in issues if 'pull_request' not in row
                             and (row.get('user') or {}).get('login') == 'github-actions[bot]'
                             and (row.get('user') or {}).get('type') == 'Bot'
                             and row.get('title') == TITLE and MARKER in (row.get('body') or '')), None)
            if existing or len(issues) < 100:
                break
            page += 1
        run_url = f'https://github.com/{repository}/actions/runs/{run_id}'
        if result == 'success':
            if existing and existing.get('state') == 'open':
                api(f'{endpoint}/{existing["number"]}', 'PATCH', {
                    'state': 'closed', 'body': f'{MARKER}\n\nFresh data is live again.\n\n[Latest refresh run]({run_url})'})
            print('Live data is fresh; no open issue.')
            return 0
        payload = {'title': TITLE, 'body': f'{MARKER}\n\n{body}\n\n[Latest refresh run]({run_url})'}
        if existing:
            api(f'{endpoint}/{existing["number"]}', 'PATCH', {**payload, 'state': 'open'})
        else:
            api(endpoint, 'POST', payload)
        print('Live-data issue updated.')
        return 0
    except (OSError, ValueError, KeyError, TypeError):
        print('::warning::The live-data issue could not be updated. Check Actions and repository issue permissions.')
        return 1


def main():
    age = live_data_age()
    stale = age is None or age > STALE_AFTER
    print('Live data age:', 'unreadable' if age is None else f'{age.total_seconds() / 3600:.1f} h')
    return report_issue('failure' if stale else 'success', stale_body(age) if stale else '')


if __name__ == '__main__':
    raise SystemExit(main())
