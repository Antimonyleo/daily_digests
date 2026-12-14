"""Morning digest jobs: file contents, OS commands, and on/off round trips (no real scheduler)."""
from __future__ import annotations

import plistlib
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET

import pytest

from dailydigest import schedule


class FakeRun:
    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = ""):
        self.calls: list[list[str]] = []
        self.result = (returncode, stdout, stderr)

    def __call__(self, args, **_kwargs):
        self.calls.append(list(args))
        code, out, err = self.result
        return subprocess.CompletedProcess(args, code, out, err)


@pytest.mark.parametrize("platform", ["mac", "linux"])
def test_turning_on_then_off_leaves_nothing_behind(tmp_path, platform):
    home, root, run = tmp_path / "home", tmp_path / "DailyDigest", FakeRun()

    schedule.enable(7, root=root, home=home, platform=platform, run=run)
    assert schedule.current_hour(home=home, platform=platform, run=run) == 7
    schedule.enable(9, root=root, home=home, platform=platform, run=run)
    assert schedule.current_hour(home=home, platform=platform, run=run) == 9

    schedule.disable(home=home, platform=platform, run=run)
    assert schedule.current_hour(home=home, platform=platform, run=run) is None
    assert [p for p in home.rglob("*") if p.is_file()] == []


def test_mac_job_runs_this_install_at_the_hour(tmp_path):
    job = plistlib.loads(schedule.launch_agent(tmp_path, 7))
    assert job["ProgramArguments"] == [sys.executable, "-m", "dailydigest.cli", "brew"]
    assert job["WorkingDirectory"] == str(tmp_path)
    assert job["EnvironmentVariables"] == {"DD_APP_ROOT": str(tmp_path)}
    assert job["StartCalendarInterval"] == {"Hour": 7, "Minute": 0}


def test_linux_timer_catches_up_after_sleep(tmp_path):
    service, timer = schedule.systemd_units(tmp_path, 7)
    assert "OnCalendar=*-*-* 07:00:00" in timer and "Persistent=true" in timer
    assert f'ExecStart="{sys.executable}" "-m" "dailydigest.cli" "brew"' in service


@pytest.mark.skipif(shutil.which("systemd-analyze") is None, reason="needs systemd-analyze")
def test_linux_units_pass_systemd_verification(tmp_path):
    root = tmp_path / "Daily Digest"
    root.mkdir()
    service, timer = schedule.systemd_units(root, 7)
    (tmp_path / f"{schedule.UNIT}.service").write_text(service)
    (tmp_path / f"{schedule.UNIT}.timer").write_text(timer)

    result = subprocess.run(
        ["systemd-analyze", "--user", "verify", str(tmp_path / f"{schedule.UNIT}.timer")],
        capture_output=True, text=True, check=False,
    )

    assert result.returncode == 0, result.stderr


def test_windows_task_catches_up_and_runs_this_install(tmp_path):
    task = ET.fromstring(schedule.task_xml(tmp_path, 7).split("?>", 1)[1])
    ns = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
    assert task.find(".//t:StartBoundary", ns).text.endswith("T07:00:00")
    assert task.find(".//t:StartWhenAvailable", ns).text == "true"
    assert task.find(".//t:Command", ns).text == sys.executable
    assert task.find(".//t:WorkingDirectory", ns).text == str(tmp_path)


def test_windows_uses_task_scheduler(tmp_path):
    run = FakeRun()
    schedule.enable(7, root=tmp_path, home=tmp_path, platform="windows", run=run)
    assert run.calls[0][:5] == ["schtasks", "/Create", "/F", "/TN", schedule.TASK]

    query = FakeRun(stdout="<Task><StartBoundary>2000-01-01T07:00:00</StartBoundary></Task>")
    assert schedule.current_hour(home=tmp_path, platform="windows", run=query) == 7
    assert schedule.current_hour(home=tmp_path, platform="windows", run=FakeRun(1)) is None


def test_a_refusing_scheduler_is_reported(tmp_path):
    with pytest.raises(schedule.ScheduleError, match="systemctl failed: Failed to connect to bus"):
        schedule.enable(7, root=tmp_path, home=tmp_path, platform="linux",
                        run=FakeRun(1, stderr="Failed to connect to bus"))


def test_rejects_an_impossible_hour(tmp_path):
    with pytest.raises(ValueError):
        schedule.enable(24, root=tmp_path, home=tmp_path, platform="linux", run=FakeRun())
