"""Frozen with experiments/ci/source-audit.yml (not collected by pytest)."""
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]


def test_audit_workflow_is_pinned_bounded_and_scoped():
    workflow = yaml.load((ROOT / "experiments/ci/source-audit.yml").read_text(), Loader=yaml.BaseLoader)
    assert workflow["permissions"] == {"contents": "read"}
    job = workflow["jobs"]["audit"]
    assert 1 <= int(job["timeout-minutes"]) <= 60
    assert job["permissions"] == {"contents": "read", "issues": "write"}
    assert "refs/heads/main" in job["if"]
    for step in job["steps"]:
        if "uses" in step:
            assert re.search(r"@[0-9a-f]{40}$", step["uses"])
    runs = "\n".join(step.get("run", "") for step in job["steps"])
    assert "https://antimonyleo.github.io/daily_digests/" in runs
    assert "check_source_access.py" in runs and "--snapshot .source-audit/public-sources.json" in runs
    assert "assets/public-sources.json" in runs
    assert "if ! audit; then" in runs and "audit || echo" in runs, "A failure is rechecked once before alerting"
    report = next(step for step in job["steps"] if "report_failure.py" in step.get("run", ""))
    assert report["env"]["DAILYDIGEST_ALERT_MODE"] == "source-access-issue"
