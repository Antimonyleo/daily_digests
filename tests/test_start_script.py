from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "start.sh"
pytestmark = pytest.mark.skipif(
    os.name == "nt", reason="Bash launcher tests run on Linux/macOS; Windows has PowerShell tests."
)


def test_start_script_fails_clearly_when_uv_missing(tmp_path):
    env = os.environ.copy()
    env["PATH"] = "/usr/bin:/bin"
    env["HOME"] = str(tmp_path)

    result = subprocess.run(
        [str(SCRIPT)],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 1
    assert "DailyDigest needs uv" in result.stderr


def test_start_script_runs_uv_sync_then_dd_start_with_no_browser(tmp_path):
    log = tmp_path / "uv.log"
    fake_uv = tmp_path / "uv"
    fake_uv.write_text(
        "#!/usr/bin/env bash\n"
        "printf '%s\\n' \"$*\" >> \"$UV_LOG\"\n"
        "exit 0\n"
    )
    fake_uv.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = f"{tmp_path}:/usr/bin:/bin"
    env["UV_LOG"] = str(log)
    env["NO_BROWSER"] = "1"
    env["HOST"] = "127.0.0.1"
    env["PORT"] = "9999"

    result = subprocess.run(
        [str(SCRIPT)],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0
    assert log.read_text().splitlines() == [
        "sync --frozen --no-dev --inexact",
        "run --no-sync dd start --host 127.0.0.1 --port 9999 --no-browser",
    ]


def test_start_script_finds_uv_in_home_when_launched_from_an_app_menu(tmp_path):
    """App-menu launchers skip shell profiles, so ~/.local/bin is not on PATH."""
    bin_dir = tmp_path / ".local" / "bin"
    bin_dir.mkdir(parents=True)
    log = tmp_path / "uv.log"
    fake_uv = bin_dir / "uv"
    fake_uv.write_text("#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> \"$UV_LOG\"\n")
    fake_uv.chmod(0o755)
    env = os.environ.copy()
    env.update(PATH="/usr/bin:/bin", HOME=str(tmp_path), UV_LOG=str(log), NO_BROWSER="1")

    result = subprocess.run([str(SCRIPT)], cwd=ROOT, env=env, text=True,
                            capture_output=True, check=False)

    assert result.returncode == 0, result.stderr
    assert "dd start" in log.read_text()
