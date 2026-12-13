"""Private exports and agent logs never enter version control."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_private_exports_and_agent_logs_are_git_ignored():
    patterns = (ROOT / '.gitignore').read_text().splitlines()
    assert 'dailydigest-reader-response*.json' in patterns
    assert '.agent-log/' in patterns
