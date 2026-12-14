"""Copy the reading desk to a folder the reader chose, after every brew.

The desktop app only. A copy goes to ``<folder>/DailyDigest-<UTC time>`` and
the newest ``KEEP`` copies stay; older copies made here are removed only after
the new one verifies. Saved keys (``.env``) are never copied. The choice and
the last result live in ``data/backup-folder.json``; a failure is recorded
there and never stops a brew.
"""
from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

STATE_FILE = "backup-folder.json"
KEEP = 10
_NAME = re.compile(r"DailyDigest-\d{8}T\d{6}Z")

logger = logging.getLogger(__name__)


def _data_dir(settings: Any) -> Path:
    return Path(settings.db_path).resolve().parent


def load(settings: Any) -> dict:
    """The chosen folder ("" when off) and the last result, if any."""
    try:
        state = json.loads((_data_dir(settings) / STATE_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"folder": "", "last": None}
    if not isinstance(state, dict) or not isinstance(state.get("folder"), str):
        return {"folder": "", "last": None}
    return {"folder": state["folder"], "last": state.get("last") if isinstance(state.get("last"), dict) else None}


def _save(settings: Any, state: dict) -> None:
    path = _data_dir(settings) / STATE_FILE
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def check_folder(folder: str, settings: Any) -> Path:
    """Accept an existing, writable folder outside the app's data; raise ValueError otherwise."""
    text = folder.strip()
    path = Path(os.path.expanduser(text))
    if not text or not path.is_absolute():
        raise ValueError("Enter the full path of a folder, for example ~/Documents/DailyDigest backups.")
    if not path.is_dir():
        raise ValueError("That folder doesn’t exist. Create it first, then try again.")
    resolved = path.resolve()
    data_dir = _data_dir(settings)
    if resolved == data_dir or resolved.is_relative_to(data_dir) or data_dir.is_relative_to(resolved):
        raise ValueError("Choose a folder outside DailyDigest’s own data folder.")
    if not os.access(resolved, os.W_OK):
        raise ValueError("DailyDigest can’t write to that folder.")
    return resolved


def choose(folder: str, settings: Any) -> dict:
    """Turn backups on for ``folder`` ("" turns them off). Keeps the last result."""
    state = load(settings)
    state["folder"] = str(check_folder(folder, settings)) if folder.strip() else ""
    _save(settings, state)
    return state


def _ours(path: Path) -> bool:
    return not path.is_symlink() and path.is_dir() and bool(_NAME.fullmatch(path.name))


def back_up_now(settings: Any, *, now: datetime | None = None) -> dict:
    """Make one copy if a folder is chosen; record and return the result. Never raises."""
    from .backup import back_up_reader

    state = load(settings)
    if not state["folder"]:
        return state
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    last: dict[str, Any] = {"at": (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")}
    try:
        folder = check_folder(state["folder"], settings)
        copied = back_up_reader(folder, f"DailyDigest-{stamp}", settings, keep=KEEP, ours=_ours)
        if copied is None:
            last.update(ok=False, error="Nothing to back up yet.")
        else:
            last.update(ok=True, path=str(copied))
    except FileExistsError:
        last.update(ok=True, path=str(Path(state["folder"]) / f"DailyDigest-{stamp}"))
    except (OSError, ValueError) as exc:
        logger.warning("folder backup failed: %s", exc)
        last.update(ok=False, error=str(exc) if isinstance(exc, ValueError) else
                    f"Could not write the backup ({type(exc).__name__}).")
    state["last"] = last
    try:
        _save(settings, state)
    except OSError as exc:
        logger.warning("could not record the folder backup result: %s", exc)
    return state
