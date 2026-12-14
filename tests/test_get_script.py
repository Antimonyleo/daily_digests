"""The one-line installer (scripts/get.sh), run against a local archive and a fake uv."""
from __future__ import annotations

import os
import subprocess
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "get.sh"
pytestmark = pytest.mark.skipif(os.name == "nt", reason="POSIX installer")


def _archive(tmp_path: Path) -> Path:
    src = tmp_path / "src" / "daily_digests-main"
    (src / "scripts").mkdir(parents=True, exist_ok=True)
    (src / "pyproject.toml").write_text("[project]\nname = 'dailydigest'\n")
    start = src / "scripts" / "start.sh"
    start.write_text("#!/bin/sh\necho started > \"$HOME/started\"\n")
    start.chmod(0o755)
    out = tmp_path / "dd.tar.gz"
    with tarfile.open(out, "w:gz") as tar:
        tar.add(src, arcname="daily_digests-main")
    return out


def _run(tmp_path: Path, home: Path, **extra: str) -> subprocess.CompletedProcess[str]:
    bin_dir = home / ".local" / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    (bin_dir / "uv").write_text("#!/bin/sh\nexit 0\n")
    (bin_dir / "uv").chmod(0o755)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home),
           "DAILYDIGEST_ARCHIVE": str(_archive(tmp_path)), **extra}
    return subprocess.run(["sh", str(SCRIPT)], env=env, text=True,
                          capture_output=True, check=False)


def test_installs_into_home_adds_a_launcher_and_starts(tmp_path):
    home = tmp_path / "home"
    result = _run(tmp_path, home, XDG_DATA_HOME=str(home / ".local" / "share"))

    assert result.returncode == 0, result.stderr
    assert (home / "DailyDigest" / "pyproject.toml").is_file()
    assert (home / "started").read_text().strip() == "started"
    launcher = home / ".local" / "share" / "applications" / "dailydigest.desktop"
    if os.uname().sysname != "Darwin":
        assert f'Exec="{home}/DailyDigest/scripts/start.sh"' in launcher.read_text()


def test_running_again_keeps_the_installed_copy_and_its_data(tmp_path):
    home = tmp_path / "home"
    assert _run(tmp_path, home).returncode == 0
    data = home / "DailyDigest" / "data" / "digest.db"
    data.parent.mkdir()
    data.write_bytes(b"reader data")

    result = _run(tmp_path, home)

    assert result.returncode == 0, result.stderr
    assert "already in" in result.stdout
    assert data.read_bytes() == b"reader data"


def test_refuses_a_folder_that_is_not_dailydigest(tmp_path):
    home = tmp_path / "home"
    other = home / "DailyDigest"
    other.mkdir(parents=True)
    (other / "thesis.docx").write_text("keep me")

    result = _run(tmp_path, home)

    assert result.returncode == 1
    assert "is not DailyDigest" in result.stderr
    assert sorted(p.name for p in other.iterdir()) == ["thesis.docx"]
