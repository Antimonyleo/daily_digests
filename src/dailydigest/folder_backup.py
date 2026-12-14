"""Copy the reading desk to a folder the reader chose, after every brew.

The desktop app only. Each copy is one file, ``<folder>/DailyDigest-<UTC time>.zip``,
holding the same layout and ``manifest.json`` as a manual backup; zipping
roughly halves the size and suits synced folders. The newest ``KEEP`` copies
stay; older copies made here are removed only after the new one verifies.
Saved keys (``.env``) are never copied. The choice and the last result live in
``data/backup-folder.json``; a failure is recorded there and never stops a brew.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

STATE_FILE = "backup-folder.json"
KEEP = 10
_NAME = re.compile(r"DailyDigest-\d{8}T\d{6}Z\.zip")
# Left behind only if the app stopped mid-copy; removed by the next copy.
_PARTIAL = re.compile(r"\.DailyDigest-\d{8}T\d{6}Z\.partial|DailyDigest-\d{8}T\d{6}Z\.zip\.partial")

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
    return not path.is_symlink() and path.is_file() and bool(_NAME.fullmatch(path.name))


def _complete_zip(path: Path) -> bool:
    """A readable zip whose manifest says the copy completed."""
    try:
        with zipfile.ZipFile(path) as archive:
            return json.loads(archive.read("manifest.json")).get("complete") is True
    except (OSError, ValueError, KeyError, zipfile.BadZipFile):
        return False


def copies(folder: str | Path) -> list[Path]:
    """This app's copies in ``folder``, oldest first."""
    try:
        return sorted(path for path in Path(folder).iterdir() if _ours(path))
    except OSError:
        return []


def _zip_copy(folder: Path, stamp: str, settings: Any) -> Path | None:
    """Copy, verify, and zip the reading desk to ``folder/DailyDigest-<stamp>.zip``."""
    from .backup import back_up_reader

    for leftover in folder.iterdir():  # an earlier copy interrupted mid-way
        if _PARTIAL.fullmatch(leftover.name) and not leftover.is_symlink():
            shutil.rmtree(leftover) if leftover.is_dir() else leftover.unlink()
    final = folder / f"DailyDigest-{stamp}.zip"
    if final.exists():
        raise FileExistsError(final)
    staged = back_up_reader(folder, f".DailyDigest-{stamp}.partial", settings, keep=KEEP,
                            ours=lambda path: False)
    if staged is None:
        return None
    partial = folder / f"DailyDigest-{stamp}.zip.partial"
    try:
        descriptor = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as stream, \
                zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for path in sorted(staged.rglob("*")):
                if path.is_file() and not path.is_symlink():
                    archive.write(path, path.relative_to(staged).as_posix())
        with zipfile.ZipFile(partial) as archive:
            if archive.testzip() is not None:
                raise ValueError("Could not verify the zipped backup")
        if not _complete_zip(partial):
            raise ValueError("Could not verify the zipped backup")
        os.replace(partial, final)
    finally:
        shutil.rmtree(staged, ignore_errors=True)
        partial.unlink(missing_ok=True)
    for stale in [path for path in copies(folder) if path < final][:-(KEEP - 1) or None]:
        if _complete_zip(stale):
            stale.unlink()
    return final


def back_up_now(settings: Any, *, now: datetime | None = None) -> dict:
    """Make one copy if a folder is chosen; record and return the result. Never raises."""
    state = load(settings)
    if not state["folder"]:
        return state
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    last: dict[str, Any] = {"at": (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")}
    try:
        folder = check_folder(state["folder"], settings)
        copied = _zip_copy(folder, stamp, settings)
        if copied is None:
            last.update(ok=False, error="Nothing to back up yet.")
        else:
            last.update(ok=True, path=str(copied), size=copied.stat().st_size)
    except FileExistsError:
        last.update(ok=True, path=str(Path(state["folder"]) / f"DailyDigest-{stamp}.zip"))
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
