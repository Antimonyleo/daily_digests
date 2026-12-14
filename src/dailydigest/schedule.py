"""Morning digest as an operating-system job, so no DailyDigest window is needed.

macOS uses a LaunchAgent, Linux a systemd user timer, Windows a Task Scheduler
task. Each runs ``dd brew`` for this install at the chosen hour while the
reader is logged in, and catches up after the computer wakes. The job itself
is the only record of the schedule: turning it off removes it.
"""
from __future__ import annotations

import os
import plistlib
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from xml.sax.saxutils import escape

LABEL = "io.github.antimonyleo.dailydigest.brew"
UNIT = "dailydigest-brew"
TASK = "DailyDigest morning digest"

Run = Callable[..., subprocess.CompletedProcess]


class ScheduleError(RuntimeError):
    """The operating system refused or lacks a usable scheduler."""


def _platform() -> str:
    return {"darwin": "mac", "win32": "windows"}.get(sys.platform, "linux")


def brew_command() -> list[str]:
    """This install's own interpreter, so the job uses the same code and data."""
    return [sys.executable, "-m", "dailydigest.cli", "brew"]


def _paths(home: Path) -> dict[str, Path]:
    return {
        "plist": home / "Library" / "LaunchAgents" / f"{LABEL}.plist",
        "service": home / ".config" / "systemd" / "user" / f"{UNIT}.service",
        "timer": home / ".config" / "systemd" / "user" / f"{UNIT}.timer",
    }


def launch_agent(root: Path, hour: int) -> bytes:
    log = str(root / "data" / "morning-digest.log")
    return plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": brew_command(),
        "WorkingDirectory": str(root),
        "EnvironmentVariables": {"DD_APP_ROOT": str(root)},
        "StartCalendarInterval": {"Hour": hour, "Minute": 0},
        "StandardOutPath": log,
        "StandardErrorPath": log,
    })


def systemd_units(root: Path, hour: int) -> tuple[str, str]:
    command = " ".join(f'"{part}"' for part in brew_command())
    service = (
        "[Unit]\nDescription=DailyDigest morning digest\n\n"
        "[Service]\nType=oneshot\n"
        f'WorkingDirectory={root}\nEnvironment="DD_APP_ROOT={root}"\nExecStart={command}\n'
    )
    timer = (
        "[Unit]\nDescription=DailyDigest morning digest\n\n"
        f"[Timer]\nOnCalendar=*-*-* {hour:02d}:00:00\nPersistent=true\n\n"
        "[Install]\nWantedBy=timers.target\n"
    )
    return service, timer


def task_xml(root: Path, hour: int) -> str:
    program, *arguments = brew_command()
    args = " ".join(f'"{part}"' for part in arguments)
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><CalendarTrigger><StartBoundary>2000-01-01T{hour:02d}:00:00</StartBoundary>
    <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers>
  <Settings><StartWhenAvailable>true</StartWhenAvailable><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT1H</ExecutionTimeLimit></Settings>
  <Actions><Exec><Command>{escape(program)}</Command><Arguments>{escape(args)}</Arguments>
    <WorkingDirectory>{escape(str(root))}</WorkingDirectory></Exec></Actions>
</Task>
"""


def _check(result: subprocess.CompletedProcess, what: str) -> None:
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise ScheduleError(f"{what} failed: {detail[-1] if detail else 'no details'}")


def enable(hour: int, *, root: Path, home: Path | None = None, platform: str | None = None,
           run: Run = subprocess.run) -> None:
    if not 0 <= hour <= 23:
        raise ValueError("hour must be 0-23")
    home, platform = home or Path.home(), platform or _platform()
    paths = _paths(home)
    (root / "data").mkdir(parents=True, exist_ok=True)
    if platform == "mac":
        paths["plist"].parent.mkdir(parents=True, exist_ok=True)
        domain = f"gui/{os.getuid()}"
        run(["launchctl", "bootout", domain, str(paths["plist"])], capture_output=True, text=True)
        paths["plist"].write_bytes(launch_agent(root, hour))
        _check(run(["launchctl", "bootstrap", domain, str(paths["plist"])],
                   capture_output=True, text=True), "launchctl")
    elif platform == "linux":
        service, timer = systemd_units(root, hour)
        paths["service"].parent.mkdir(parents=True, exist_ok=True)
        paths["service"].write_text(service)
        paths["timer"].write_text(timer)
        _check(run(["systemctl", "--user", "daemon-reload"], capture_output=True, text=True),
               "systemctl")
        _check(run(["systemctl", "--user", "enable", "--now", f"{UNIT}.timer"],
                   capture_output=True, text=True), "systemctl")
    else:
        xml = root / "data" / "morning-digest-task.xml"
        xml.write_text(task_xml(root, hour), encoding="utf-16")
        _check(run(["schtasks", "/Create", "/F", "/TN", TASK, "/XML", str(xml)],
                   capture_output=True, text=True), "schtasks")


def disable(*, home: Path | None = None, platform: str | None = None,
            run: Run = subprocess.run) -> None:
    home, platform = home or Path.home(), platform or _platform()
    paths = _paths(home)
    if platform == "mac":
        if paths["plist"].exists():
            run(["launchctl", "bootout", f"gui/{os.getuid()}", str(paths["plist"])],
                capture_output=True, text=True)
            paths["plist"].unlink()
    elif platform == "linux":
        if paths["timer"].exists():
            run(["systemctl", "--user", "disable", "--now", f"{UNIT}.timer"],
                capture_output=True, text=True)
        for key in ("timer", "service"):
            paths[key].unlink(missing_ok=True)
        run(["systemctl", "--user", "daemon-reload"], capture_output=True, text=True)
    else:
        result = run(["schtasks", "/Delete", "/F", "/TN", TASK], capture_output=True, text=True)
        if result.returncode and "cannot find" not in (result.stderr or "").lower():
            _check(result, "schtasks")


def current_hour(*, home: Path | None = None, platform: str | None = None,
                 run: Run = subprocess.run) -> int | None:
    """The scheduled hour, or None when no morning digest is scheduled."""
    home, platform = home or Path.home(), platform or _platform()
    paths = _paths(home)
    if platform == "mac":
        if not paths["plist"].is_file():
            return None
        return int(plistlib.loads(paths["plist"].read_bytes())["StartCalendarInterval"]["Hour"])
    if platform == "linux":
        if not paths["timer"].is_file():
            return None
        found = re.search(r"OnCalendar=\*-\*-\* (\d{2}):", paths["timer"].read_text())
        return int(found.group(1)) if found else None
    result = run(["schtasks", "/Query", "/TN", TASK, "/XML"], capture_output=True, text=True)
    if result.returncode:
        return None
    found = re.search(r"<StartBoundary>[^<]*T(\d{2}):", result.stdout)
    return int(found.group(1)) if found else None
