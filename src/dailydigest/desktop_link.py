"""Let the DailyDigest website use this desktop app, and bring its reading desk over.

The website connects to ``/link`` on the running app with a per-install key
that only the app's own "Connect browser" link hands over (in the URL
fragment, which browsers never send to a server). Only the official website
origin may call it.

"Bring over" replaces this app's reading desk with the website's: the upload is
staged, the app restarts, and before the database opens the current ``data/``
files move whole into ``data/import-backups/<time>/`` and the staged ones take
their place. Settings in ``.env`` stay this app's own.
"""
from __future__ import annotations

import base64
import os
import secrets
import shutil
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlsplit

WEBSITE_ORIGIN = "https://antimonyleo.github.io"
WEBSITE_URL = f"{WEBSITE_ORIGIN}/daily_digests/"


def website_url() -> str:
    """The official website; DD_WEBSITE_URL points a development build at this app instead."""
    return os.environ.get("DD_WEBSITE_URL") or WEBSITE_URL


def website_origin() -> str:
    parts = urlsplit(website_url())
    return f"{parts.scheme}://{parts.netloc}"
TOKEN_FILE = ".browser-link-token"
PENDING = ".import-pending"
BACKUPS = "import-backups"
READY = "READY"
# Never moved aside by an import: backups, staging, and this install's link key.
_KEEP = {PENDING, BACKUPS, "update-backups", TOKEN_FILE, "backup-folder.json"}


def _private_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def link_token(data_dir: Path) -> str:
    path = Path(data_dir) / TOKEN_FILE
    if path.is_file() and not path.is_symlink():
        token = path.read_text().strip()
        if len(token) >= 32:
            return token
    token = secrets.token_urlsafe(32)
    _private_write(path, token.encode())
    return token


def connect_url(data_dir: Path, port: int, *, bring: bool = False, reader: bool = False) -> str:
    """Open the website and connect it; with bring, it then offers to send its reading desk here."""
    endpoint = quote(f"http://127.0.0.1:{port}/link", safe="")
    site = website_url()
    if reader and not site.rstrip("/").endswith("/reader"):
        site = site.rstrip("/") + "/reader/"
    return f"{site}#connect={endpoint}&key={link_token(data_dir)}" + ("&bring=1" if bring else "")


def stage_import(data_dir: Path, snapshot: str) -> int:
    """Write the website's data files to the staging folder; READY marks it complete."""
    from .companion import validate_snapshot

    files = validate_snapshot(snapshot)["files"]
    staging = Path(data_dir) / PENDING
    if staging.exists():
        shutil.rmtree(staging)
    count = 0
    for name, value in files.items():
        path = PurePosixPath(name)
        if path.parts[0] != "data" or path.parts[1] in _KEEP:
            continue  # .env stays this app's own; never import over backups or the key.
        _private_write(staging.joinpath(*path.parts[1:]), base64.b64decode(value, validate=True))
        count += 1
    if not any(PurePosixPath(name).parts[1:] == ("digest.db",) for name in files):
        shutil.rmtree(staging)
        raise ValueError("The website's reading desk has no database to bring over.")
    _private_write(staging / READY, b"")
    return count


def apply_pending_import(data_dir: Path) -> Path | None:
    """Swap in a staged reading desk before the database opens. Safe to rerun after a crash."""
    data_dir = Path(data_dir)
    staging = data_dir / PENDING
    if not (staging / READY).is_file():
        return None
    marker = staging / "BACKUP"
    if marker.is_file():
        backup = data_dir / BACKUPS / marker.read_text().strip()
    else:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = data_dir / BACKUPS / stamp
        _private_write(marker, stamp.encode())
    backup.mkdir(mode=0o700, parents=True, exist_ok=True)
    for entry in list(data_dir.iterdir()):
        if entry.name not in _KEEP:
            os.replace(entry, backup / entry.name)
    for entry in list(staging.iterdir()):
        if entry.name not in {READY, "BACKUP"}:
            os.replace(entry, data_dir / entry.name)
    (staging / READY).unlink()
    shutil.rmtree(staging)
    return backup


def restart_soon(delay: float = 0.5) -> None:
    """Re-run this same `dd start` (without opening another tab) after the reply is sent."""
    def again() -> None:
        time.sleep(delay)
        arguments = [arg for arg in sys.argv[1:] if arg != "--no-browser"] + ["--no-browser"]
        os.execv(sys.executable, [sys.executable, "-m", "dailydigest.cli", *arguments])

    threading.Thread(target=again, daemon=True).start()


def build_app(settings, data_dir: Path):
    from .companion import create_app

    def bring_over(snapshot: str) -> dict:
        staged = stage_import(data_dir, snapshot)
        restart_soon()
        return {"ok": True, "files": staged, "restarting": True}

    return create_app(token=link_token(data_dir), allowed_origin=website_origin(),
                      settings=settings, on_state_upload=bring_over)


class LazyLinkApp:
    """Mounted at /link; builds the link app (and its key) on first use only."""

    def __init__(self, settings_factory):
        self._settings_factory = settings_factory
        self._app = None
        self._lock = threading.Lock()

    async def __call__(self, scope, receive, send):
        if self._app is None:
            with self._lock:
                if self._app is None:
                    settings = self._settings_factory()
                    self._app = build_app(settings, Path(settings.db_path).resolve().parent)
        await self._app(scope, receive, send)

