"""Docker-only checks, frozen with experiments/docker (not collected by pytest)."""
import shlex
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
DOCKER = ROOT / 'experiments/docker'


def test_compose_mounts_bootstrap_read_only_and_persists_data():
    compose = yaml.safe_load((DOCKER / 'docker-compose.yml').read_text())
    service = compose['services']['dailydigest']
    assert '../../data:/app/data' in service['volumes']
    assert '../../.env:/app/.env:ro' in service['volumes']
    assert service['environment']['DD_ENV_PATH'] == 'data/.env'
    assert not any(key.startswith('LLM_') for key in service['environment'])
    assert 'USER_TZ' not in service['environment']
    assert service['ports'] == ['127.0.0.1:8765:8765']


def test_dockerfile_pins_uv_image_version():
    assert 'ghcr.io/astral-sh/uv:latest' not in (DOCKER / 'Dockerfile').read_text()


def test_container_context_excludes_private_recovery_artifacts():
    patterns = (DOCKER / 'Dockerfile.dockerignore').read_text().splitlines()
    for rule in ('dailydigest-reader-response*.json', '.settings-transaction*', '.env.*',
                 '!.env.example', '.lavish'):
        assert rule in patterns


def test_private_files_are_excluded_even_from_a_local_build(tmp_path):
    ignored = (DOCKER / 'Dockerfile.dockerignore').read_text().splitlines()
    paths = ['config/profile.yaml', '.agent-log/events.jsonl', '.update-backups/old.py',
             'config/data/private.yaml', 'config/sources.yaml', 'templates/card.html.j2',
             'src/dailydigest/web.py']
    for name in paths:
        file = tmp_path / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text('fixture')
    copied = set()
    for line in (DOCKER / 'Dockerfile').read_text().splitlines():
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
