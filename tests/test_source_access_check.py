"""The daily browser source audit fails only on sources the website cannot reach."""
import importlib.util
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("check_source_access", ROOT / "browser/check_source_access.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def test_snapshot_feeds_and_bundled_lists_are_not_direct_sources():
    direct = check.direct_sources(ROOT / "config/sources.yaml")
    carried = check.snapshot_sources(ROOT / "config/sources.yaml")
    kinds = {source.kind for source in direct.values()}
    assert "Grants.gov" in direct and "EU Funding & Tenders" in direct
    assert not kinds & {"rss", "arxiv", "curated_calls", "curated_events"}
    assert all(source.profile_driven for source in direct.values() if source.kind == "biorxiv")
    # Public event listings ride in the snapshot, so a CORS change upstream
    # (EMBL sent two Access-Control-Allow-Origin values) cannot break them.
    assert {"EMBL Events", "EMBO Events", "Nature Conferences", "Keystone Symposia"} <= set(carried)
    assert not set(direct) & set(carried)
    # The website never reads local-only sources, so they cannot fail its check.
    for name in ("Biophysical Society Meetings", "Import AI (Jack Clark)"):
        assert name not in direct and name not in carried
    # The thin reader gets the bundled lists only from the snapshot.
    assert {carried[name].kind for name in ("Fellowships and awards", "Flagship meetings")} == {
        "curated_calls", "curated_events"}


def test_a_bundled_list_needs_its_snapshot_record():
    """Nothing probes a bundled list directly, so only its record keeps it reachable."""
    specs = {"Fellowships and awards": _carried("Fellowships and awards", "curated_calls"),
             "Flagship meetings": _carried("Flagship meetings", "curated_events")}
    snapshot = {"sources": {"Fellowships and awards": _record(specs["Fellowships and awards"])}}
    failures, missing, _aging, _busy = check.judge({"results": []}, {}, specs, snapshot, now=NOW)
    assert [name for name, *_ in failures] == ["Flagship meetings"] and missing == []
    assert "not in the snapshot; direct read not probed" in failures[0][1]


def test_unreadable_or_unprobed_direct_source_fails(tmp_path, monkeypatch):
    direct = {"Grants.gov": object(), "EMBO Events": object(), "NIH Guide": object()}
    report = {"results": [
        {"name": "Grants.gov", "section": "opportunities", "outcome": "cors_blocked", "error": "Failed to fetch"},
        {"name": "EMBO Events", "section": "events", "outcome": "readable_http_success", "status": 200},
        {"name": "Nature", "section": "research", "outcome": "cors_blocked"},
    ]}
    failures, missing, aging, busy = check.judge(report, direct)
    assert [name for name, *_ in failures] == ["Grants.gov"] and missing == ["NIH Guide"] and aging == []
    clean = {"results": [{"name": name, "section": "x", "outcome": "readable_http_success"} for name in direct]}
    assert check.judge(clean, direct) == ([], [], [], [])


def test_busy_upstream_is_reported_but_a_real_block_still_fails():
    # A readable 429 or 5xx proves the browser path works (run 41207406391
    # failed on OpenAlex 429 from GitHub's shared runner addresses).
    direct = {name: object() for name in ("OpenAlex", "EU", "NIH", "Gone", "Slow")}
    report = {"results": [
        {"name": "OpenAlex", "section": "x", "outcome": "readable_rate_limit", "status": 429},
        {"name": "EU", "section": "x", "outcome": "readable_http_error", "status": 503},
        {"name": "NIH", "section": "x", "outcome": "cors_blocked"},
        {"name": "Gone", "section": "x", "outcome": "readable_http_error", "status": 404},
        {"name": "Slow", "section": "x", "outcome": "timeout"},
    ]}
    failures, missing, aging, busy = check.judge(report, direct)
    assert sorted(name for name, *_ in failures) == ["Gone", "NIH", "Slow"]
    assert [name for name, *_ in busy] == ["EU", "OpenAlex"]
    # A carried source without a usable record still fails, however busy upstream is.
    carried = {"EMBL Events": _carried("EMBL Events", "embl_events")}
    busy_read = {"results": [{"name": "EMBL Events", "section": "events",
                              "outcome": "readable_rate_limit", "status": 429}]}
    failures, _, _, busy = check.judge(busy_read, {}, carried, None, now=NOW)
    assert [name for name, *_ in failures] == ["EMBL Events"] and busy == []


NOW = datetime(2026, 11, 1, 12, tzinfo=timezone.utc)


def _carried(name, kind="rss"):
    from dailydigest.models import SourceSpec

    return SourceSpec(name=name, kind=kind, section="events" if kind != "rss" else "research",
                      url=f"https://example.org/{kind}")


def _record(spec, hours=2, **fields):
    return {"kind": spec.kind, "section": spec.section, "url": spec.url, "category": None,
            "status": "ok", "fetched_at": (NOW - timedelta(hours=hours)).isoformat(), "items": [], **fields}


def test_snapshot_sources_need_a_usable_record_or_a_direct_read():
    specs = {name: _carried(name, kind) for name, kind in [
        ("EMBL Events", "embl_events"), ("PNAS", "rss"), ("eLife", "rss"), ("Old", "rss"),
        ("Moved", "rss"), ("Aging", "rss"), ("Absent", "rss")]}
    snapshot = {"sources": {
        "EMBL Events": _record(specs["EMBL Events"]),
        "PNAS": {**_record(specs["PNAS"]), "status": "error", "items": [], "error": "RuntimeError: 403"},
        "eLife": {**_record(specs["eLife"]), "status": "error", "items": [], "error": "RuntimeError: 406"},
        "Old": _record(specs["Old"], hours=49),
        "Moved": {**_record(specs["Moved"]), "url": "https://example.org/former"},
        "Aging": _record(specs["Aging"], hours=30, carried_forward=True),
    }}
    blocked = {"outcome": "cors_blocked", "error": "Failed to fetch"}
    report = {"results": [{"name": name, "section": spec.section, **blocked} for name, spec in specs.items()]}
    # A failed record still works when the browser can read the feed itself.
    report["results"][2] = {"name": "eLife", "section": "research", "outcome": "readable_http_success"}
    failures, missing, aging, _busy = check.judge(report, {}, specs, snapshot, now=NOW)
    reasons = {name: outcome for name, outcome, *_ in failures}
    assert set(reasons) == {"PNAS", "Old", "Moved", "Absent"} and missing == []
    assert "collection failed: RuntimeError: 403" in reasons["PNAS"] and "cors_blocked" in reasons["PNAS"]
    assert "expired" in reasons["Old"] and "does not match" in reasons["Moved"]
    assert "not in the snapshot" in reasons["Absent"]
    assert aging == ["Aging"]


def test_unreadable_snapshot_fails_every_source_without_a_direct_read(tmp_path, capsys):
    report = tmp_path / "report.json"
    report.write_text(json.dumps({"origin": "https://example.org", "generatedAt": NOW.isoformat(), "results": [
        {"name": name, "section": "x", "outcome": "readable_http_success"}
        for name in check.direct_sources(ROOT / "config/sources.yaml")]}))
    summary = tmp_path / "summary.md"
    assert check.main([str(report), "--snapshot", str(tmp_path / "absent.json"), "--summary", str(summary)]) == 1
    text = summary.read_text()
    assert "the published snapshot could not be read" in text
    assert "- EMBL Events: snapshot unavailable; direct read not probed" in text
    # Without a snapshot argument the check judges direct sources only.
    assert check.main([str(report)]) == 0
