"""Research papers that leave their journal feed stay in the public snapshot.

Fixture data only: no feed, publisher or model service is contacted.
"""
import importlib.util
import json
import sys
from contextlib import nullcontext
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from dailydigest.models import SourceSpec

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


collector = _load("collector_retained", "browser/collect_sources.py")
network = _load("network_retained", "browser/network.py")

NOW = datetime(2026, 12, 10, 14, 0, tzinfo=timezone.utc)
FEED = SourceSpec(name="Small (Wiley)", kind="rss", url="https://example.test/small")


def paper(key, age_days, *, source=FEED.name, section="research"):
    published = (NOW - timedelta(days=age_days)).isoformat() if age_days is not None else None
    return {"source": source, "section": section, "external_id": key,
            "url": f"https://example.test/{key}", "title": f"Paper {key} on battery materials",
            "abstract": "We report a cathode.", "published_at": published}


def record(items, *, at=NOW, section="research", url=FEED.url):
    return {"kind": "rss", "section": section, "url": url, "category": None, "days": 21,
            "status": "ok", "fetched_at": at.isoformat(), "items": items}


def snapshot(sources, at=NOW):
    return {"version": 1, "public_only": True, "generated_at": at.isoformat(), "days": 21,
            "sources": sources}


def retained(current, previous, previous_catchup=None):
    report = snapshot({FEED.name: record(current)})
    catchup = {}
    kept = collector.retain_dropped_papers(report, catchup, previous, previous_catchup, now=NOW)
    return report["sources"][FEED.name], catchup.get(FEED.name), kept


def keys(rows):
    return [row["external_id"] for row in rows]


def test_papers_that_left_the_feed_stay_until_fourteen_days_old():
    yesterday = NOW - timedelta(days=1)
    previous = snapshot({FEED.name: record(
        [paper("in-feed", 1), paper("recent", 2), paper("older", 8),
         paper("expired", 15), paper("undated", None)], at=yesterday)}, yesterday)
    previous_catchup = {"version": 1, "public_only": True, "sources": {FEED.name: {
        "kind": "rss", "items": [paper("kept-before", 12), paper("recent", 2)]}}}
    row, tail, kept = retained([paper("new", 0), paper("in-feed", 1)], previous, previous_catchup)

    # The feed's own entries keep their order; recent leavers follow them.
    assert keys(row["items"]) == ["new", "in-feed", "recent"]
    assert row["window"] == {"from": "2026-12-05", "to": "2026-12-10"}
    # Older leavers go to the catch-up file only, and are never duplicated.
    assert keys(tail["items"]) == ["older", "kept-before"]
    assert tail["positions"] == [3, 4] and tail["fetched_at"] == row["fetched_at"]
    assert tail["window"] == {"from": "2026-11-26", "to": "2026-12-10"}
    assert kept == 3
    # The long record rebuilt from both files still validates.
    merged = collector.merge_catchup(row, tail)
    assert keys(merged["items"]) == ["new", "in-feed", "recent", "older", "kept-before"]
    assert collector._validate_record(FEED.name, merged, now=NOW)
    assert collector._validate_record(FEED.name, row, now=NOW)


@pytest.mark.parametrize("change", ["url", "section", "malformed", "other source"])
def test_only_valid_rows_of_the_same_feed_are_kept(change):
    old = record([paper("left", 2)], at=NOW - timedelta(days=1))
    if change == "url":
        old["url"] = "https://example.test/moved"
    elif change == "section":
        old["section"] = old["items"][0]["section"] = "industry"
    elif change == "malformed":
        old["items"][0]["url"] = None
    else:
        old["items"][0]["source"] = "Another journal"
    row, tail, kept = retained([paper("new", 0)], snapshot({FEED.name: old}))
    assert keys(row["items"]) == ["new"] and tail is None and kept == 0


def test_news_feeds_and_first_builds_are_unchanged():
    news = record([paper("story", 1, section="world")], section="world")
    report = snapshot({"World": news, FEED.name: record([paper("new", 0)])})
    previous = deepcopy(report)
    previous["sources"]["World"]["items"].append(paper("old story", 2, section="world"))
    assert collector.retain_dropped_papers(report, {}, previous, now=NOW) == 0
    assert keys(report["sources"]["World"]["items"]) == ["story"]
    assert "window" not in report["sources"]["World"]
    assert collector.retain_dropped_papers(snapshot({FEED.name: record([])}), {}, None, now=NOW) == 0


def reader(monkeypatch, main, tails, days):
    """A browser reader replaying the feed; counts catch-up downloads."""
    from dailydigest.ingest.rss import RSSSource

    def direct(self, spec, days=2):
        raise RuntimeError("CORS blocked")

    monkeypatch.setattr(RSSSource, "fetch", direct)
    downloads = []

    def load_catchup():
        downloads.append(True)
        if isinstance(tails, Exception):
            raise tails
        return deepcopy(tails)

    network.install_public_source_fallback(
        "/assets/public-sources.json", loader=lambda: deepcopy(main),
        catchup_loader=load_catchup, now=lambda: NOW)
    source = RSSSource()
    return keys(item.model_dump(mode="json") for item in source.fetch(FEED, days=days)), downloads


@pytest.fixture
def published():
    yesterday = NOW - timedelta(days=1)
    previous = snapshot({FEED.name: record([paper("recent", 2), paper("older", 9)], at=yesterday)}, yesterday)
    report = snapshot({FEED.name: record([paper("new", 0)])})
    catchup = {"version": 1, "public_only": True, "days": 14, "sources": {}}
    collector.retain_dropped_papers(report, catchup["sources"], previous, now=NOW)
    return report, collector.validate_catchup(catchup, report, now=NOW)


def test_daily_reader_gets_recent_leavers_without_the_catch_up_file(monkeypatch, published):
    report, catchup = published
    assert reader(monkeypatch, report, catchup, 4) == (["new", "recent"], [])


def test_returning_reader_also_gets_older_leavers(monkeypatch, published):
    report, catchup = published
    assert reader(monkeypatch, report, catchup, 10) == (["new", "recent", "older"], [True])


def test_dropped_paper_moves_to_catchup_after_day_five_and_expires_after_day_fourteen(monkeypatch):
    # NOW is day six, when a returning reader needs the catch-up file.
    published_at = NOW - timedelta(days=6)
    previous = snapshot({FEED.name: record([paper("leaver", 6)], at=published_at)}, published_at)
    tail = None
    for age in range(1, 16):
        at = published_at + timedelta(days=age)
        report = snapshot({FEED.name: record([], at=at)}, at)
        catchup = {**snapshot({}, at), "days": collector.CATCHUP_DAYS}
        collector.retain_dropped_papers(report, catchup["sources"], previous, tail, now=at)
        tail = collector.validate_catchup(catchup, report, now=at)
        assert keys(report["sources"][FEED.name]["items"]) == (["leaver"] if age <= 5 else [])
        older = tail["sources"].get(FEED.name, {}).get("items", [])
        assert keys(older) == (["leaver"] if 6 <= age <= 14 else [])
        if age == 6:
            assert reader(monkeypatch, report, tail, 10) == (["leaver"], [True])
        previous = report


@pytest.mark.parametrize("tails", [RuntimeError("404"), {"version": 1, "public_only": True, "sources": {}}])
def test_unavailable_catch_up_file_leaves_the_main_feed(monkeypatch, published, tails):
    report, _ = published
    assert reader(monkeypatch, report, tails, 10) == (["new", "recent"], [True])


def test_cli_keeps_leavers_from_both_previous_files(tmp_path, monkeypatch, capsys):
    now = datetime.now(timezone.utc)
    current = snapshot({FEED.name: record([], at=now)}, now)
    current["sources"][FEED.name]["items"] = [{**paper("new", 0), "published_at": now.isoformat()}]
    current["catchup"] = {"version": 1, "generated_at": now.isoformat(), "days": 14,
                          "public_only": True, "sources": {}}
    previous = snapshot({FEED.name: record([{**paper("recent", 0), "published_at": (now - timedelta(days=2)).isoformat()}],
                                           at=now - timedelta(days=1))}, now)
    previous_catchup = {"version": 1, "public_only": True, "sources": {FEED.name: {
        "kind": "rss", "items": [{**paper("older", 0), "published_at": (now - timedelta(days=9)).isoformat()}]}}}
    for name, data in (("previous.json", previous), ("previous-catchup.json", previous_catchup)):
        (tmp_path / name).write_text(json.dumps(data))
    monkeypatch.setattr(collector, "collect", lambda *args: current)
    monkeypatch.setattr(collector, "public_specs", lambda *args: [])
    monkeypatch.setattr(collector, "isolated_settings", lambda *args: nullcontext())
    monkeypatch.setattr(collector, "fill_abstracts", lambda report: report)
    monkeypatch.setattr(collector.tempfile, "mkdtemp", lambda **kwargs: str(tmp_path))
    monkeypatch.setattr(sys, "argv", [
        "collect_sources", "--output", str(tmp_path / "public.json"), "--event", "schedule",
        "--previous", str(tmp_path / "previous.json"),
        "--previous-catchup", str(tmp_path / "previous-catchup.json"),
        "--catchup-output", str(tmp_path / "catchup.json")])
    assert collector.main() == 0
    assert json.loads(capsys.readouterr().out)["retained_papers"] == 2
    main = json.loads((tmp_path / "public.json").read_text())
    assert keys(main["sources"][FEED.name]["items"]) == ["new", "recent"]
    tail = json.loads((tmp_path / "catchup.json").read_text())["sources"][FEED.name]
    assert keys(tail["items"]) == ["older"]


def test_cli_carries_a_failed_feed_forward_with_its_catch_up_days(tmp_path, monkeypatch, capsys):
    now = datetime.now(timezone.utc)
    other = SourceSpec(name="eLife", kind="rss", url="https://example.test/elife")
    then = now - timedelta(hours=3)
    window = lambda days: {"from": (then.date() - timedelta(days=days)).isoformat(), "to": then.date().isoformat()}  # noqa: E731
    current = snapshot({FEED.name: {**record([], at=now), "items": [{**paper("new", 0), "published_at": now.isoformat()}]},
                        other.name: {"kind": "rss", "section": "research", "url": other.url, "category": None,
                                     "days": 21, "fetched_at": None, "status": "error", "items": [],
                                     "attempted_at": now.isoformat(), "error": "RuntimeError: 406"}}, now)
    current["catchup"] = {"version": 1, "generated_at": now.isoformat(), "days": 14, "public_only": True, "sources": {}}
    elife = lambda key, days: {**paper(key, 0, source=other.name), "url": f"https://example.test/e/{key}",  # noqa: E731
                               "published_at": (then - timedelta(days=days)).isoformat()}
    previous = snapshot({FEED.name: record([], at=then),
                         other.name: {**record([elife("recent", 1)], at=then, url=other.url), "window": window(5)}}, then)
    previous_catchup = {"version": 1, "public_only": True, "sources": {other.name: {
        "kind": "rss", "status": "ok", "fetched_at": then.isoformat(), "days": 14, "window": window(14),
        "items": [elife("older", 9)], "positions": [1]}}}
    for name, data in (("previous.json", previous), ("previous-catchup.json", previous_catchup)):
        (tmp_path / name).write_text(json.dumps(data))
    monkeypatch.setattr(collector, "collect", lambda *args: current)
    monkeypatch.setattr(collector, "public_specs", lambda *args: [])
    monkeypatch.setattr(collector, "isolated_settings", lambda *args: nullcontext())
    monkeypatch.setattr(collector, "fill_abstracts", lambda report: report)
    monkeypatch.setattr(collector.tempfile, "mkdtemp", lambda **kwargs: str(tmp_path))
    monkeypatch.setattr(sys, "argv", [
        "collect_sources", "--output", str(tmp_path / "public.json"), "--event", "schedule",
        "--previous", str(tmp_path / "previous.json"),
        "--previous-catchup", str(tmp_path / "previous-catchup.json"),
        "--catchup-output", str(tmp_path / "catchup.json")])
    assert collector.main() == 0
    main = json.loads((tmp_path / "public.json").read_text())
    assert main["sources"][other.name]["carried_forward"] is True
    tails = json.loads((tmp_path / "catchup.json").read_text())["sources"]
    assert tails[other.name] == previous_catchup["sources"][other.name]
    merged = collector.merge_catchup(main["sources"][other.name], tails[other.name])
    assert keys(merged["items"]) == ["recent", "older"]


def test_lost_rss_catchup_is_visible_to_the_reader(monkeypatch):
    from dailydigest.ingest.rss import RSSSource
    from dailydigest import health

    yesterday = NOW - timedelta(days=1)
    old = snapshot({FEED.name: record([paper("old", 9)], at=yesterday)}, yesterday)
    main = snapshot({FEED.name: record([paper("new", 0)])})
    tails = {}
    collector.retain_dropped_papers(main, tails, old, now=NOW)
    assert len(tails[FEED.name]["items"]) == 1

    def offline():
        raise RuntimeError("catch-up file unavailable")

    monkeypatch.setattr(RSSSource, "fetch", RSSSource.fetch)
    network.install_public_source_fallback(
        "/fixture", loader=lambda: main, catchup_loader=offline, now=lambda: NOW
    )
    source = RSSSource()
    items = source.fetch(FEED, days=10)
    diagnostics = source.last_fetch_diagnostics
    monkeypatch.setattr(
        health,
        "_load_existing",
        lambda path: {
            "latest": [
                {
                    "ok": True,
                    "items": len(items),
                    "source": FEED.name,
                    "diagnostics": diagnostics,
                }
            ]
        },
    )
    status = health.coverage_summary()["rows"][0]["status"]
    assert status == "Limited results"
    assert diagnostics["snapshot_window_days"] == 5
    assert "unavailable" in diagnostics["catchup_error"]


@pytest.mark.parametrize("condition", ["empty", "mismatched", "short"])
def test_rss_empty_tail_differs_from_unusable_tail(monkeypatch, published, condition):
    from dailydigest.ingest.rss import RSSSource

    main, tails = published
    if condition == "empty":
        main = snapshot({FEED.name: record([paper("new", 0)])})
        collector.retain_dropped_papers(main, {}, None, now=NOW)
        tails["sources"].clear()
    elif condition == "mismatched":
        tails["sources"][FEED.name]["fetched_at"] = "another build"
    else:
        tails["sources"][FEED.name].update(items=[], positions=[])
    network.install_public_source_fallback(
        "/fixture", loader=lambda: main, catchup_loader=lambda: tails, now=lambda: NOW)
    source = RSSSource()
    assert source.fetch(FEED, days=10)[0].external_id == "new"
    diagnostics = source.last_fetch_diagnostics
    if condition == "empty":
        assert "catchup_error" not in diagnostics
        assert diagnostics["snapshot_window_days"] == 14
    else:
        assert diagnostics["truncated"] and diagnostics["catchup_error"]
        assert diagnostics["requested_from"] == "2026-11-30"
        assert diagnostics["available_from"] == "2026-12-05"
