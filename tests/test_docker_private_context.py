"""Interrupted private writes must never enter the container image context."""
from pathlib import Path

import pytest


@pytest.mark.parametrize('filename', ['.gitignore', '.dockerignore'])
def test_reader_study_exports_are_excluded_from_release_contexts(filename):
    patterns = (Path(__file__).parents[1] / filename).read_text().splitlines()
    assert 'dailydigest-reader-response*.json' in patterns


def test_container_context_excludes_private_recovery_artifacts():
    patterns = (Path(__file__).parents[1] / '.dockerignore').read_text().splitlines()
    assert '.settings-transaction*' in patterns
    assert '.env.*' in patterns
    assert '!.env.example' in patterns
    assert '.lavish' in patterns


def test_private_files_are_excluded_even_from_a_local_build(tmp_path):
    import shlex

    root = Path(__file__).parents[1]
    assert '.agent-log/' in (root / '.gitignore').read_text().splitlines()
    ignored = (root / '.dockerignore').read_text().splitlines()
    paths = ['config/profile.yaml', '.agent-log/events.jsonl', '.update-backups/old.py',
             'config/data/private.yaml', 'config/sources.yaml', 'templates/card.html.j2',
             'src/dailydigest/web.py']
    for name in paths:
        file = tmp_path / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text('fixture')
    # Expand the actual local COPY inputs against a synthetic build tree.
    copied = set()
    for line in (root / 'Dockerfile').read_text().splitlines():
        if not line.startswith('COPY ') or '--from=' in line:
            continue
        for pattern in shlex.split(line)[1:-1]:
            for path in tmp_path.glob(pattern.rstrip('/') or '.'):
                for file in ([path] if path.is_file() else path.rglob('*')):
                    if file.is_file():
                        copied.add(file.relative_to(tmp_path).as_posix())
    for name in paths[:4]:
        assert any(name == rule or name.startswith(rule + '/') for rule in ignored if rule)
    assert copied == set(paths[4:])
