"""The website's connection to the desktop app, and bringing the website's reading desk over."""
from __future__ import annotations

import base64
import json
import os
import stat
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from dailydigest import desktop_link


def _snapshot(files: dict[str, bytes]) -> str:
    return json.dumps({"format": "dailydigest-browser-v1",
                       "files": {name: base64.b64encode(data).decode() for name, data in files.items()}})


def _desk(data, **files):
    data.mkdir(parents=True, exist_ok=True)
    for name, text in files.items():
        (data / name).write_text(text)


def test_bringing_over_replaces_the_desk_and_keeps_the_old_one(tmp_path):
    data = tmp_path / "data"
    _desk(data, **{"digest.db": "app db", "digest.db-wal": "app wal", "profile.yaml": "app topics"})
    token = desktop_link.link_token(data)
    upload = _snapshot({"data/digest.db": b"website db", "data/profile.yaml": b"website topics",
                        ".env": b"LLM_BACKEND=api\n", f"data/{desktop_link.TOKEN_FILE}": b"x" * 40})

    assert desktop_link.stage_import(data, upload) == 2
    assert (data / "digest.db").read_text() == "app db"  # nothing changes until restart

    backup = desktop_link.apply_pending_import(data)

    assert (data / "digest.db").read_text() == "website db"
    assert (data / "profile.yaml").read_text() == "website topics"
    assert not (data / "digest.db-wal").exists()
    assert sorted(p.name for p in backup.iterdir()) == ["digest.db", "digest.db-wal", "profile.yaml"]
    assert (backup / "digest.db").read_text() == "app db"
    assert desktop_link.link_token(data) == token
    assert not (tmp_path / ".env").exists()
    assert not (data / desktop_link.PENDING).exists()
    assert desktop_link.apply_pending_import(data) is None


def test_an_interrupted_swap_finishes_on_the_next_start(tmp_path, monkeypatch):
    data = tmp_path / "data"
    _desk(data, **{"digest.db": "app db", "profile.yaml": "app topics"})
    desktop_link.stage_import(data, _snapshot({"data/digest.db": b"website db",
                                               "data/profile.yaml": b"website topics"}))
    real_replace, moves = os.replace, []

    def crash_after_first_move(source, target):
        moves.append(source)
        if len(moves) == 2:
            raise OSError("power cut")
        real_replace(source, target)

    monkeypatch.setattr(desktop_link.os, "replace", crash_after_first_move)
    with pytest.raises(OSError):
        desktop_link.apply_pending_import(data)
    monkeypatch.setattr(desktop_link.os, "replace", real_replace)

    backup = desktop_link.apply_pending_import(data)

    assert (data / "digest.db").read_text() == "website db"
    assert sorted(p.read_text() for p in backup.iterdir()) == ["app db", "app topics"]
    assert len(list((data / desktop_link.BACKUPS).iterdir())) == 1


def test_an_upload_without_a_database_is_refused_and_nothing_is_staged(tmp_path):
    data = tmp_path / "data"
    _desk(data, **{"digest.db": "app db"})
    with pytest.raises(ValueError, match="no database"):
        desktop_link.stage_import(data, _snapshot({"data/profile.yaml": b"topics"}))
    assert not (data / desktop_link.PENDING).exists()
    assert desktop_link.apply_pending_import(data) is None


def test_the_key_is_private_long_and_only_in_the_url_fragment(tmp_path):
    data = tmp_path / "data"
    url = desktop_link.connect_url(data, 8765)
    token = desktop_link.link_token(data)
    assert len(token) >= 32
    assert url.startswith("https://antimonyleo.github.io/daily_digests/#connect=")
    assert desktop_link.connect_url(data, 8765, reader=True) == url.replace("/#connect=", "/reader/#connect=")
    assert url.split("#", 1)[1].endswith(f"&key={token}")
    if os.name != "nt":
        assert stat.S_IMODE((data / desktop_link.TOKEN_FILE).stat().st_mode) == 0o600


@pytest.fixture
def client(monkeypatch, tmp_path):
    from dailydigest import config, web

    monkeypatch.setenv("DB_PATH", str(tmp_path / "data" / "digest.db"))
    config.reload_settings()
    monkeypatch.setattr(web, "_LINK", desktop_link.LazyLinkApp(lambda: config.get_settings()))
    return TestClient(web.app, base_url="http://127.0.0.1:8765"), tmp_path / "data", web


def test_only_the_website_with_the_key_may_connect(client):
    test, data, _web = client
    origin = {"Origin": desktop_link.WEBSITE_ORIGIN}

    assert test.request("GET", "/link/health", headers={"Origin": "https://evil.example"}).status_code == 403
    assert test.request("GET", "/link/health", headers=origin).status_code == 401
    token = desktop_link.link_token(data)
    response = test.request("GET", "/link/health", headers={**origin, "X-DailyDigest-Token": token})
    assert response.status_code == 200
    assert response.json()["capabilities"]["state"] is True


def test_bring_over_stages_and_restarts(client, monkeypatch):
    test, data, _web = client
    restarts = []
    monkeypatch.setattr(desktop_link, "restart_soon", lambda: restarts.append(True))
    headers = {"Origin": desktop_link.WEBSITE_ORIGIN, "X-DailyDigest-Token": desktop_link.link_token(data)}

    response = test.put("/link/state", headers=headers,
                        json={"snapshot": _snapshot({"data/digest.db": b"website db"})})

    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True, "files": 1, "restarting": True}
    assert restarts == [True]
    assert (data / desktop_link.PENDING / desktop_link.READY).is_file()


def test_the_website_itself_has_no_link(client, monkeypatch):
    test, _data, web = client
    monkeypatch.setattr(web, "BROWSER_MODE", True)
    assert test.request("GET", "/link/health", headers={"Origin": desktop_link.WEBSITE_ORIGIN}).status_code == 404


def test_settings_offer_to_connect_the_website_and_bring_its_desk_here(monkeypatch, tmp_path):
    from tests.test_ui_prefs import _web
    from tests.test_web import _request, _text_payload

    web = _web(monkeypatch, tmp_path)
    page = _text_payload(web.setup_get(_request("GET", "/setup")))
    data = Path(web.get_settings().db_path).resolve().parent
    key = desktop_link.link_token(data)
    assert '/daily_digests/reader/#connect=http' in page
    assert '/daily_digests/#connect=http' in page
    assert '#connect=http%3A%2F%2F127.0.0.1%3A' in page
    assert f"&amp;key={key}&amp;bring=1\"" in page and f"&amp;key={key}\"" in page

    monkeypatch.setattr(web, "BROWSER_MODE", True)
    website = _text_payload(web.setup_get(_request("GET", "/setup")))
    assert "#connect=" not in website and 'id="website-link"' not in website
