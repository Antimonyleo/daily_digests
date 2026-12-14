"""The Settings switch that turns the operating-system morning digest on and off."""
from __future__ import annotations

import json
import re

import pytest
from fastapi import HTTPException

from dailydigest import schedule
from tests.test_web import _request, _text_payload
from tests.test_ui_prefs import _web


@pytest.fixture
def fake_os(monkeypatch, tmp_path):
    """Route the scheduler at a fake home and a recording command runner."""
    calls = []

    def run(args, **_kwargs):
        calls.append(list(args))
        import subprocess
        return subprocess.CompletedProcess(args, 0, "", "")

    home = tmp_path / "home"
    for name in ("enable", "disable", "current_hour"):
        real = getattr(schedule, name)
        monkeypatch.setattr(schedule, name, lambda *a, _real=real, **k: _real(
            *a, **{**k, "home": home, "platform": "linux", "run": run}))
    return calls


def test_switch_turns_the_job_on_moves_it_and_turns_it_off(monkeypatch, tmp_path, fake_os):
    web = _web(monkeypatch, tmp_path)
    monkeypatch.setenv("DD_APP_ROOT", str(tmp_path))
    headers = {"X-CSRF-Token": web._CSRF_TOKEN}
    page = _text_payload(web.setup_get(_request("GET", "/setup")))
    assert 'id="morning-current">Off<' in page

    on = web.schedule_save(_request("POST", "/schedule", headers=headers), enabled=True, hour=7)
    assert json.loads(on.body) == {"hour": 7}
    assert ["systemctl", "--user", "enable", "--now", "dailydigest-brew.timer"] in fake_os
    page = _text_payload(web.setup_get(_request("GET", "/setup")))
    assert "Every day at 07:00" in page
    assert re.search(r'id="morning-on"[^>]*checked', page)

    moved = web.schedule_save(_request("POST", "/schedule", headers=headers), enabled=True, hour=6)
    assert json.loads(moved.body) == {"hour": 6}

    off = web.schedule_save(_request("POST", "/schedule", headers=headers), enabled=False)
    assert json.loads(off.body) == {"hour": None}


def test_switch_needs_csrf_and_a_real_hour(monkeypatch, tmp_path, fake_os):
    web = _web(monkeypatch, tmp_path)
    with pytest.raises(HTTPException) as missing:
        web.schedule_save(_request("POST", "/schedule"), enabled=True, hour=7)
    assert missing.value.status_code == 403
    with pytest.raises(HTTPException) as bad:
        web.schedule_save(_request("POST", "/schedule", headers={"X-CSRF-Token": web._CSRF_TOKEN}),
                          enabled=True, hour=25)
    assert bad.value.status_code == 422
    assert fake_os == []


def test_a_refusing_computer_is_explained(monkeypatch, tmp_path):
    web = _web(monkeypatch, tmp_path)

    def refuse(*_a, **_k):
        raise schedule.ScheduleError("systemctl failed: Failed to connect to bus")

    monkeypatch.setattr(schedule, "enable", refuse)
    with pytest.raises(HTTPException) as refused:
        web.schedule_save(_request("POST", "/schedule", headers={"X-CSRF-Token": web._CSRF_TOKEN}),
                          enabled=True, hour=7)
    assert refused.value.status_code == 503
    assert "Failed to connect to bus" in refused.value.detail


def test_the_website_has_no_morning_switch(monkeypatch, tmp_path):
    web = _web(monkeypatch, tmp_path)
    monkeypatch.setattr(web, "BROWSER_MODE", True)
    assert 'id="morning-digest"' not in _text_payload(web.setup_get(_request("GET", "/setup")))
    with pytest.raises(HTTPException) as website:
        web.schedule_save(_request("POST", "/schedule", headers={"X-CSRF-Token": web._CSRF_TOKEN}),
                          enabled=True, hour=7)
    assert website.value.status_code == 404
