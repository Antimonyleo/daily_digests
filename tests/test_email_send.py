from __future__ import annotations

import sys


def test_send_digest_returns_false_when_resend_raises(monkeypatch, tmp_path):
    from dailydigest import config as config_mod
    from dailydigest import email_send

    monkeypatch.setenv("DB_PATH", str(tmp_path / "digest.db"))
    monkeypatch.setenv("RESEND_API_KEY", "test-key")
    monkeypatch.setenv("DIGEST_TO", "hao@example.com")
    config_mod.reload_settings()
    email_send.SETTINGS = config_mod.SETTINGS

    class _Emails:
        @staticmethod
        def send(_payload, options):
            raise RuntimeError("boom")

    monkeypatch.setitem(sys.modules, "resend", type("FakeResend", (), {"Emails": _Emails, "api_key": ""}))

    assert email_send.send_digest("<p>x</p>", "Subject", dry_run=False) is False


def test_retry_after_accepted_email_has_one_logical_delivery(monkeypatch):
    from types import SimpleNamespace
    from dailydigest import email_send

    calls, accepted = [], set()

    def send(params, options=None):
        key = (options or {}).get("idempotency_key")
        calls.append(key)
        accepted.add(key if key else f"unkeyed-{len(calls)}")
        if len(calls) == 1:
            raise TimeoutError("timeout after simulated acceptance")
        return {"id": "fixture"}

    monkeypatch.setitem(sys.modules, "resend", SimpleNamespace(Emails=SimpleNamespace(send=send)))
    monkeypatch.setattr(
        email_send,
        "get_settings",
        lambda: SimpleNamespace(
            resend_api_key="fixture",
            digest_from="from@example.invalid",
            digest_to="to@example.invalid",
            reply_to_email="",
        ),
    )
    monkeypatch.setattr(email_send._send_with_retry.retry, "sleep", lambda _: None)
    result = email_send.send_digest("fixture", "DailyDigest 2026-12-11 [run:fixture]")
    assert result and len(calls) == 2 and calls[0] and len(accepted) == 1
    assert email_send.send_digest("fixture", "DailyDigest 2026-12-11 [run:fixture]")
    assert len(accepted) == 1
    assert email_send.send_digest("fixture", "DailyDigest 2026-12-11 [run:new]")
    assert len(accepted) == 2
