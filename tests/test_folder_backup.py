"""Automatic backups of the desktop app's reading desk to a folder the reader chose."""
from __future__ import annotations

import asyncio
import hashlib
import json
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import HTTPException

from dailydigest import desktop_link, folder_backup
from tests.test_ui_prefs import _web
from tests.test_web import _request, _text_payload

T0 = datetime(2026, 12, 14, 7, 0, tzinfo=timezone.utc)


@pytest.fixture
def app(monkeypatch, tmp_path):
    from dailydigest import store

    (tmp_path / "data").mkdir()
    monkeypatch.setenv("DB_PATH", str(tmp_path / "data" / "digest.db"))  # like an install: data/ apart
    from dailydigest import config

    config.get_settings.cache_clear()
    store._reset_init_for_testing()
    web = _web(monkeypatch, tmp_path)
    store.init_db()
    settings = web.get_settings()
    data = Path(settings.db_path).resolve().parent
    (data / "profile.yaml").write_text("keywords: [DNA origami]\n")
    (tmp_path / ".env").write_text("LLM_API_KEY=secret-fixture-key\n")
    return web, settings, data


def _choose(web, folder: str):
    request = _request("POST", "/backup-folder", headers={"X-CSRF-Token": web._CSRF_TOKEN},
                       json_body={"folder": folder})
    return json.loads(asyncio.run(web.backup_folder_choose(request)).body)


def test_a_chosen_folder_gets_a_verified_copy_after_each_brew_and_keeps_the_newest(app, tmp_path, monkeypatch):
    web, settings, data = app
    target = tmp_path / "Backups"
    target.mkdir()
    (target / "My notes").mkdir()  # the reader's own files are never touched
    assert _choose(web, str(target))["summary"] == "After every brew"
    monkeypatch.setattr(folder_backup, "KEEP", 2)

    for hours in range(3):
        state = folder_backup.back_up_now(settings, now=T0 + timedelta(hours=hours))
        assert state["last"]["ok"] is True

    names = sorted(path.name for path in target.iterdir())
    assert names == ["DailyDigest-20261214T080000Z.zip", "DailyDigest-20261214T090000Z.zip", "My notes"]
    assert (target / "My notes").is_dir()
    newest = target / names[1]
    assert newest.stat().st_mode & 0o077 == 0  # private to the reader
    with zipfile.ZipFile(newest) as archive:
        assert archive.testzip() is None
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["complete"] is True and manifest["credentials_included"] is False
        assert archive.read("data/profile.yaml").decode() == "keywords: [DNA origami]\n"
        assert not any(Path(name).name == ".env" for name in archive.namelist())
        assert b"secret-fixture-key" not in b"".join(archive.read(name) for name in archive.namelist())
        for relative, record in manifest["files"].items():  # same verification as a manual backup
            assert hashlib.sha256(archive.read(relative)).hexdigest() == record["sha256"]

    page = _text_payload(web.setup_get(_request("GET", "/setup")))
    assert 'id="backup-folder"' in page and "Last copy" in page and "2 copies kept" in page


def test_a_copy_interrupted_mid_way_is_cleaned_up_by_the_next_one(app, tmp_path):
    web, settings, _data = app
    target = tmp_path / "Backups"
    target.mkdir()
    _choose(web, str(target))
    (target / ".DailyDigest-20261213T070000Z.partial").mkdir()
    (target / "DailyDigest-20261213T070000Z.zip.partial").write_bytes(b"cut off")
    (target / "DailyDigest-20261213T060000Z.zip").write_bytes(b"not ours to judge")  # unreadable: kept

    assert folder_backup.back_up_now(settings, now=T0)["last"]["ok"] is True
    assert sorted(path.name for path in target.iterdir()) == [
        "DailyDigest-20261213T060000Z.zip", "DailyDigest-20261214T070000Z.zip"]


@pytest.mark.parametrize("folder,message", [
    ("relative/folder", "full path"),
    ("/no/such/dailydigest/folder", "doesn’t exist"),
])
def test_unusable_folders_are_refused_with_a_plain_reason(app, folder, message):
    web, settings, _data = app
    with pytest.raises(HTTPException) as refused:
        _choose(web, folder)
    assert refused.value.status_code == 422 and message in refused.value.detail
    assert folder_backup.load(settings)["folder"] == ""


def test_the_app_data_folder_itself_is_refused(app):
    web, _settings, data = app
    for folder in (data, data / "update-backups", data.parent):
        folder.mkdir(exist_ok=True)
        with pytest.raises(HTTPException) as refused:
            _choose(web, str(folder))
        assert "outside" in refused.value.detail


def test_a_missing_folder_is_reported_in_settings_and_never_stops_the_brew(app, tmp_path):
    web, settings, _data = app
    target = tmp_path / "Unplugged drive"
    target.mkdir()
    _choose(web, str(target))
    target.rmdir()

    state = folder_backup.back_up_now(settings, now=T0)

    assert state["last"]["ok"] is False and "doesn’t exist" in state["last"]["error"]
    view = web._backup_view()
    assert view["summary"] == "Last backup failed" and "doesn’t exist" in view["detail"]


def test_back_up_now_needs_csrf_a_folder_and_no_running_brew(app, tmp_path, monkeypatch):
    web, settings, _data = app
    with pytest.raises(HTTPException) as missing_csrf:
        web.backup_folder_now(_request("POST", "/backup-folder/now"))
    assert missing_csrf.value.status_code == 403
    headers = {"X-CSRF-Token": web._CSRF_TOKEN}
    with pytest.raises(HTTPException) as no_folder:
        web.backup_folder_now(_request("POST", "/backup-folder/now", headers=headers))
    assert no_folder.value.status_code == 409

    target = tmp_path / "Backups"
    target.mkdir()
    _choose(web, str(target))
    from dailydigest.job_lock import acquire_compute_lock
    held = acquire_compute_lock(settings.db_path)
    try:
        with pytest.raises(HTTPException) as busy:
            web.backup_folder_now(_request("POST", "/backup-folder/now", headers=headers))
        assert busy.value.status_code == 409 and "brew" in busy.value.detail
    finally:
        held.release()
    view = json.loads(web.backup_folder_now(_request("POST", "/backup-folder/now", headers=headers)).body)
    assert view["detail"].startswith("Last copy")
    assert len(list(target.glob("DailyDigest-*.zip"))) == 1

    assert _choose(web, "")["summary"] == "Off"


def test_the_website_has_no_backup_folder(app, monkeypatch):
    web, _settings, _data = app
    monkeypatch.setattr(web, "BROWSER_MODE", True)
    assert web._backup_view() is None
    assert 'id="backup-folder"' not in _text_payload(web.setup_get(_request("GET", "/setup")))
    with pytest.raises(HTTPException) as website:
        _choose(web, "/tmp")
    assert website.value.status_code == 404


def test_bringing_the_website_desk_over_keeps_the_backup_choice(app, tmp_path):
    _web_module, settings, data = app
    target = tmp_path / "Backups"
    target.mkdir()
    folder_backup.choose(str(target), settings)
    upload = json.dumps({"format": "dailydigest-browser-v1",
                         "files": {"data/digest.db": "d2Vic2l0ZQ=="}})
    desktop_link.stage_import(data, upload)
    desktop_link.apply_pending_import(data)
    assert folder_backup.load(settings)["folder"] == str(target.resolve())
