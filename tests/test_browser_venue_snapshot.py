"""OpenAlex journal listings replay from the public snapshot; fixtures only.

A fake OpenAlex works API serves one journal listing filtered by publication
date and paged by number, newest first, as api.openalex.org does. The build
collects it once; a reader's window must then equal a direct fetch.
"""

import importlib.util
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from dailydigest.ingest import openalex
from dailydigest.ingest.openalex import OpenAlexVenuesSource
from dailydigest.models import SourceSpec

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


collector = _load("venue_collector", "browser/collect_sources.py")
network = _load("venue_network", "browser/network.py")

CI_NOW = datetime(2026, 12, 9, 7, 30, tzinfo=timezone.utc)
SNAPSHOT_URL = "/assets/public-sources.json"


def listing(per_day):
    """Works per publication date, newest first; ids encode their date."""
    works = []
    for offset, count in enumerate(per_day):
        day = (CI_NOW.date() - timedelta(days=offset)).isoformat()
        for index in range(count):
            works.append({
                "id": f"https://openalex.org/W{day.replace('-', '')}{index:03d}",
                "doi": f"https://doi.org/10.1021/fixture.{day}.{index}",
                "title": f"Listing paper {day} {index}", "type": "article",
                "publication_date": day,
                "abstract_inverted_index": {"Fixture": [0], "abstract": [1]},
                "primary_location": {"source": {"display_name": "ACS Nano"}},
            })
    return works


class FakeWorksAPI:
    def __init__(self, works):
        self.works, self.calls = works, []

    def __call__(self, url, params, headers):
        self.calls.append(dict(params))
        fields = dict(part.split(":", 1) for part in params["filter"].split(","))
        start, end = fields["from_publication_date"], fields["to_publication_date"]
        matches = [work for work in self.works if start <= work["publication_date"] <= end]
        page, size = int(params["page"]), int(params["per-page"])
        return {"meta": {"count": len(matches)}, "results": matches[(page - 1) * size:page * size]}


def frozen(instant):
    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant if tz else instant.replace(tzinfo=None)

    return Frozen


def spec():
    return SourceSpec(name="ACS flagships (via OpenAlex)", kind="openalex_venues",
                      section="research", venue_ids=["S1", "S2"])


@pytest.fixture
def api(monkeypatch):
    fake = FakeWorksAPI(listing([30, 40, 35, 45, 50, 25, 60]))
    monkeypatch.setattr(openalex, "_get_json", fake)
    monkeypatch.setattr(openalex, "_repair_acs_title", lambda title, *args, **kwargs: title)
    return fake


def collect_snapshot(monkeypatch, api):
    # The build never runs inside a reader's browser wrapper.
    monkeypatch.setattr(OpenAlexVenuesSource, "fetch", getattr(
        OpenAlexVenuesSource.fetch, "_public_snapshot_original", OpenAlexVenuesSource.fetch))
    monkeypatch.setattr(openalex, "datetime", frozen(CI_NOW))
    report = collector.collect([spec()], now=lambda: CI_NOW)
    api.calls.clear()
    return report


def native(monkeypatch, at, days):
    monkeypatch.setattr(openalex, "datetime", frozen(at))
    original = getattr(OpenAlexVenuesSource.fetch, "_public_snapshot_original", OpenAlexVenuesSource.fetch)
    return original(OpenAlexVenuesSource(), spec(), days=days)


def reader(monkeypatch, report, at, days):
    monkeypatch.setattr(openalex, "datetime", frozen(at))
    network.install_public_source_fallback(SNAPSHOT_URL, loader=lambda: deepcopy(report), now=lambda: at)
    source = OpenAlexVenuesSource()
    return source.fetch(spec(), days=days), source.last_fetch_diagnostics


def dumps(items):
    return [item.model_dump(mode="json") for item in items]


def test_collected_listing_is_the_whole_window_newest_first(monkeypatch, api):
    report = collect_snapshot(monkeypatch, api)
    row = report["sources"]["ACS flagships (via OpenAlex)"]
    assert row["status"] == "ok" and row["days"] == collector.VENUE_DAYS == 5
    assert row["window"] == {"from": "2026-12-04", "to": "2026-12-09"}
    assert row["venue_ids"] == ["S1", "S2"] and row["openalex_types"] == "article"
    # 30+40+35+45+50+25 papers fall in the window; none are capped away.
    assert len(row["items"]) == 225 and row["coverage"]["exhausted"] and not row["coverage"]["truncated"]
    dates = [item["published_at"][:10] for item in row["items"]]
    assert dates == sorted(dates, reverse=True)
    assert {item["source"] for item in row["items"]} == {"ACS Nano"}
    assert collector.validate_report(report, now=CI_NOW)["fresh_ok"] == 1


@pytest.mark.parametrize("hours_later,days", [(0, 4), (0, 1), (0, 2), (6, 4), (20, 3)])
def test_reader_window_equals_a_direct_fetch_of_the_same_listing(monkeypatch, api, hours_later, days):
    report = collect_snapshot(monkeypatch, api)
    at = CI_NOW + timedelta(hours=hours_later)
    expected = native(monkeypatch, at, days)
    api.calls.clear()
    replayed, diagnostics = reader(monkeypatch, report, at, days)
    assert dumps(replayed) == dumps(expected)
    assert api.calls == []  # served from the snapshot, no OpenAlex request
    assert diagnostics["transport"] == "public_snapshot"
    query, = diagnostics["queries"]
    assert query["returned_count"] == len(expected) and query["item_cap"] == OpenAlexVenuesSource.MAX_ITEMS


def test_next_day_reader_sees_only_what_the_build_collected(monkeypatch, api):
    report = collect_snapshot(monkeypatch, api)
    api.works = listing([12]) + api.works  # papers indexed after the build
    at = CI_NOW + timedelta(hours=20)
    replayed, _ = reader(monkeypatch, report, at, 4)
    assert not any("2026-12-10" in item.published_at.isoformat() for item in replayed)
    assert len(replayed) == OpenAlexVenuesSource.MAX_ITEMS


def test_window_longer_than_the_snapshot_fetches_directly(monkeypatch, api):
    report = collect_snapshot(monkeypatch, api)
    replayed, diagnostics = reader(monkeypatch, report, CI_NOW, 9)
    assert diagnostics["transport"] == "direct" and "too short" in diagnostics["snapshot_error"]
    assert api.calls and dumps(replayed) == dumps(native(monkeypatch, CI_NOW, 9))


def test_capped_collection_answers_only_windows_it_provably_covers(monkeypatch, api):
    monkeypatch.setattr(collector, "VENUE_COLLECTION_ITEMS", 160)
    report = collect_snapshot(monkeypatch, api)
    coverage = report["sources"]["ACS flagships (via OpenAlex)"]["coverage"]
    assert coverage["truncated"] and coverage["stop_reason"] == "item_cap"
    assert coverage["oldest_publication_date"] == "2026-12-05"
    # The reader's newest 120 end on 12-06, after the oldest collected date.
    replayed, diagnostics = reader(monkeypatch, report, CI_NOW, 4)
    assert diagnostics["transport"] == "public_snapshot"
    assert dumps(replayed) == dumps(native(monkeypatch, CI_NOW, 4))
    # 130 stop inside 12-06: the reader's 120th paper shares that date, and
    # the papers of a shared date may be ordered differently by the API.
    for cap in (130, 100):
        monkeypatch.setattr(collector, "VENUE_COLLECTION_ITEMS", cap)
        short = collect_snapshot(monkeypatch, api)
        api.calls.clear()
        replayed, diagnostics = reader(monkeypatch, short, CI_NOW, 4)
        assert diagnostics["transport"] == "direct" and "truncated" in diagnostics["snapshot_error"]
        assert api.calls
    monkeypatch.setattr(collector, "VENUE_COLLECTION_ITEMS", 100)
    short = collect_snapshot(monkeypatch, api)
    api.calls.clear()
    replayed, diagnostics = reader(monkeypatch, short, CI_NOW, 4)
    assert diagnostics["transport"] == "direct" and "truncated" in diagnostics["snapshot_error"]
    assert api.calls


def test_changed_journal_list_fetches_directly(monkeypatch, api):
    report = collect_snapshot(monkeypatch, api)
    report["sources"]["ACS flagships (via OpenAlex)"]["venue_ids"] = ["S1"]
    _, diagnostics = reader(monkeypatch, report, CI_NOW, 4)
    assert diagnostics["transport"] == "direct" and "configuration mismatch" in diagnostics["snapshot_error"]


@pytest.mark.parametrize("defect", ["order", "outside", "coverage", "identity"])
def test_listing_that_could_not_replay_exactly_is_not_published(monkeypatch, api, defect):
    report = collect_snapshot(monkeypatch, api)
    row = report["sources"]["ACS flagships (via OpenAlex)"]
    if defect == "order":
        row["items"][0], row["items"][-1] = row["items"][-1], row["items"][0]
    elif defect == "outside":
        row["items"][-1]["published_at"] = "2026-11-01T00:00:00Z"
    elif defect == "coverage":
        row["coverage"]["stop_reason"] = "page_overlap"
    else:
        row["venue_ids"] = []
    with pytest.raises(ValueError, match="Venue listing|venue listing"):
        collector.validate_report(report, now=CI_NOW)


def test_failed_listing_is_recorded_and_carried_forward_with_its_identity(monkeypatch, api):
    good = collect_snapshot(monkeypatch, api)
    monkeypatch.setattr(openalex, "_get_json", lambda *args: (_ for _ in ()).throw(TimeoutError("slow")))
    failed = collector.collect([spec()], now=lambda: CI_NOW + timedelta(hours=8))
    row = failed["sources"]["ACS flagships (via OpenAlex)"]
    assert row["status"] == "error" and row["items"] == [] and row["venue_ids"] == ["S1", "S2"]
    merged = collector.carry_forward(failed, good, now=CI_NOW + timedelta(hours=8))
    assert merged["sources"]["ACS flagships (via OpenAlex)"]["carried_forward"] is True


def test_configured_listings_are_collected_into_the_snapshot():
    config = ROOT / "config/sources.yaml"
    names = {spec.name for spec in collector.public_specs(config) if spec.kind == "openalex_venues"}
    assert {"ACS flagships (via OpenAlex)", "ChemRxiv (via OpenAlex)", "PNAS (via OpenAlex)"} <= names


def catchup_reader(monkeypatch, report, at, days, *, catchup=None):
    """A reader whose site also serves the catch-up file; counts its downloads."""
    downloads, signals = [], []
    tails = report["catchup"] if catchup is None else catchup

    def load_catchup():
        downloads.append(at)
        if isinstance(tails, Exception):
            raise tails
        return deepcopy(tails)

    monkeypatch.setattr(openalex, "datetime", frozen(at))
    main = {key: value for key, value in report.items() if key != "catchup"}
    network.install_public_source_fallback(
        SNAPSHOT_URL, loader=lambda: deepcopy(main), catchup_loader=load_catchup,
        on_catchup=lambda: signals.append(True), now=lambda: at)
    source = OpenAlexVenuesSource()
    return source.fetch(spec(), days=days), source.last_fetch_diagnostics, downloads, signals


@pytest.fixture
def long_api(monkeypatch):
    fake = FakeWorksAPI(listing([12, 9, 7, 11, 8, 10, 6, 13, 9, 7, 12, 5, 8, 10, 9, 11, 7]))
    monkeypatch.setattr(openalex, "_get_json", fake)
    monkeypatch.setattr(openalex, "_repair_acs_title", lambda title, *args, **kwargs: title)
    return fake


def test_collection_splits_recent_days_from_the_catch_up_file(monkeypatch, long_api):
    report = collect_snapshot(monkeypatch, long_api)
    row = report["sources"]["ACS flagships (via OpenAlex)"]
    tail = report["catchup"]["sources"]["ACS flagships (via OpenAlex)"]
    assert row["days"] == 5 and row["window"] == {"from": "2026-12-04", "to": "2026-12-09"}
    assert tail["days"] == collector.CATCHUP_DAYS == 14
    assert tail["window"] == {"from": "2026-11-25", "to": "2026-12-09"}
    # Every reader downloads only the recent days; no paper is in both files.
    assert {item["published_at"][:10] for item in row["items"]} == {
        (CI_NOW.date() - timedelta(days=offset)).isoformat() for offset in range(6)}
    assert all(item["published_at"][:10] < "2026-12-04" for item in tail["items"])
    assert len(row["items"]) + len(tail["items"]) == sum(
        [12, 9, 7, 11, 8, 10, 6, 13, 9, 7, 12, 5, 8, 10, 9])
    assert collector.validate_report({k: v for k, v in report.items() if k != "catchup"}, now=CI_NOW)


@pytest.mark.parametrize("hours_later,days", [(0, 6), (0, 9), (0, 14), (20, 8), (20, 13)])
def test_returning_reader_replays_the_catch_up_file_exactly(monkeypatch, long_api, hours_later, days):
    report = collect_snapshot(monkeypatch, long_api)
    at = CI_NOW + timedelta(hours=hours_later)
    expected = native(monkeypatch, at, days)
    long_api.calls.clear()
    replayed, diagnostics, downloads, signals = catchup_reader(monkeypatch, report, at, days)
    assert dumps(replayed) == dumps(expected)
    assert long_api.calls == [] and diagnostics["transport"] == "public_snapshot"
    assert diagnostics["snapshot_window_days"] == 14
    assert len(downloads) == 1 and signals == [True]


def test_daily_reader_never_downloads_the_catch_up_file(monkeypatch, long_api):
    report = collect_snapshot(monkeypatch, long_api)
    replayed, diagnostics, downloads, signals = catchup_reader(monkeypatch, report, CI_NOW, 4)
    assert dumps(replayed) == dumps(native(monkeypatch, CI_NOW, 4))
    assert diagnostics["transport"] == "public_snapshot" and downloads == [] and signals == []


def test_window_beyond_the_catch_up_file_fetches_directly(monkeypatch, long_api):
    report = collect_snapshot(monkeypatch, long_api)
    replayed, diagnostics, _, _ = catchup_reader(monkeypatch, report, CI_NOW, 15)
    assert diagnostics["transport"] == "direct" and "too short" in diagnostics["snapshot_error"]
    assert dumps(replayed) == dumps(native(monkeypatch, CI_NOW, 15))


@pytest.mark.parametrize("problem", ["missing", "unavailable", "other collection", "positions"])
def test_unusable_catch_up_file_falls_back_to_a_direct_fetch(monkeypatch, long_api, problem):
    report = collect_snapshot(monkeypatch, long_api)
    catchup = deepcopy(report["catchup"])
    tail = catchup["sources"]["ACS flagships (via OpenAlex)"]
    if problem == "missing":
        catchup["sources"] = {}
    elif problem == "unavailable":
        catchup = OSError("404")
    elif problem == "other collection":
        tail["fetched_at"] = (CI_NOW - timedelta(hours=8)).isoformat()
    else:
        tail["positions"] = tail["positions"][:-1]
    long_api.calls.clear()
    replayed, diagnostics, _, signals = catchup_reader(monkeypatch, report, CI_NOW, 8, catchup=catchup)
    assert diagnostics["transport"] == "direct" and long_api.calls
    assert dumps(replayed) == dumps(native(monkeypatch, CI_NOW, 8))
    if problem == "unavailable":
        assert "404" in diagnostics["catchup_error"] and signals == []


def test_catch_up_file_is_published_only_for_records_from_its_collection(monkeypatch, long_api, tmp_path):
    report = collect_snapshot(monkeypatch, long_api)
    catchup = report.pop("catchup")
    output = tmp_path / "public-sources-catchup.json"
    summary = collector.publish_catchup(catchup, report, output, now=CI_NOW)
    assert summary == {"sources": 1, "items": len(catchup["sources"]["ACS flagships (via OpenAlex)"]["items"])}
    import json

    assert json.loads(output.read_text())["sources"].keys() == {"ACS flagships (via OpenAlex)"}
    retained = deepcopy(report)
    retained["sources"]["ACS flagships (via OpenAlex)"].update(
        carried_forward=True, fetched_at=(CI_NOW - timedelta(hours=8)).isoformat())
    assert collector.publish_catchup(catchup, retained, output, now=CI_NOW) == {"sources": 0, "items": 0}


@pytest.mark.parametrize("same_collection", [True, False])
def test_carried_forward_listing_keeps_the_catch_up_days_collected_with_it(
        monkeypatch, long_api, tmp_path, same_collection):
    import json

    good = collect_snapshot(monkeypatch, long_api)
    previous_catchup = good.pop("catchup")
    if not same_collection:
        previous_catchup["sources"]["ACS flagships (via OpenAlex)"]["fetched_at"] = (
            CI_NOW - timedelta(hours=8)).isoformat()
    later = CI_NOW + timedelta(hours=8)
    expected = native(monkeypatch, later, 10)
    monkeypatch.setattr(openalex, "_get_json", lambda *args: (_ for _ in ()).throw(TimeoutError("slow")))
    failed = collector.collect([spec()], now=lambda: later)
    catchup = failed.pop("catchup")
    assert catchup["sources"] == {}
    report = collector.carry_forward(failed, good, now=later)
    collector.carry_forward_catchup(catchup["sources"], report, previous_catchup)
    output = tmp_path / "public-sources-catchup.json"
    summary = collector.publish_catchup(catchup, report, output, now=later)
    assert summary["sources"] == (1 if same_collection else 0)

    monkeypatch.setattr(openalex, "_get_json", long_api)
    long_api.calls.clear()
    replayed, diagnostics, downloads, _ = catchup_reader(
        monkeypatch, report, later, 10, catchup=json.loads(output.read_text()))
    assert dumps(replayed) == dumps(expected) and len(downloads) == 1
    if same_collection:
        assert diagnostics["transport"] == "public_snapshot" and long_api.calls == []
    else:
        assert diagnostics["transport"] == "direct" and long_api.calls


@pytest.mark.parametrize("capped", [False, True])
def test_venue_overlap_must_not_be_relabelled_complete(monkeypatch, capped):
    if capped:
        monkeypatch.setattr(collector, "VENUE_COLLECTION_ITEMS", 201)
    works = listing([204 if capped else 201])
    api = FakeWorksAPI(works)

    def shifted(url, params, headers):
        result = api(url, params, headers)
        if int(params["page"]) == 2:
            result["results"][0] = works[199]
        return result

    monkeypatch.setattr(openalex, "_get_json", shifted)
    monkeypatch.setattr(openalex, "_repair_acs_title", lambda title, *a, **kw: title)
    report = collect_snapshot(monkeypatch, api)
    name = spec().name
    row = report["sources"][name]
    assert row["status"] == "error" and "page_overlap" in row["error"]
    assert name not in report["catchup"]["sources"]
