"""Funding calls and events in the shared reader feed (browser/reader_feed.py).

A fictional snapshot: one journal, one funder page (a grant posted long ago,
a fellowship, a grant posted "tomorrow") and two event pages, plus the
direct funding APIs a browser fetches itself. No network, fixed clock.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
FETCHED = (NOW - timedelta(hours=2)).isoformat()

spec = importlib.util.spec_from_file_location("reader_feed_for_feed", ROOT / "browser" / "reader_feed.py")
reader_feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader_feed)

FUNDER_URL = "https://funder.example/opportunity/feed/"
EVENTS_URL = "https://meetings.example/wp-json/events"
COURSES_URL = "https://courses.example/listing"

SOURCES = {
    "research": [{"name": "Journal of Examples", "kind": "rss", "url": "https://journal.example/rss"}],
    "opportunities": [
        {"name": "Grants.gov", "kind": "grants_gov", "profile_driven": True, "lookahead_days": 180,
         "applicant_regions": ["us"]},
        {"name": "EU Funding & Tenders", "kind": "eu_funding", "lookahead_days": 270, "applicant_regions": ["eu"]},
        {"name": "Example Research Council", "kind": "ukri_funding", "url": FUNDER_URL, "lookahead_days": 270,
         "applicant_regions": ["gb"]},
    ],
    "events": [
        {"name": "Grants.gov (fellowships and career awards)", "kind": "grants_gov", "calls": True,
         "lookahead_days": 270, "query": "postdoctoral fellowship|career development award",
         "applicant_regions": ["us"]},
        {"name": "MSCA Postdoctoral Fellowships", "kind": "eu_funding", "calls": True,
         "condition": "msca_fellowships", "lookahead_days": 365, "applicant_regions": ["international"]},
        {"name": "Fellowships and awards", "kind": "curated_calls", "calls": True, "endpoint": "calls.yaml",
         "lookahead_days": 365},
        {"name": "Example Meetings", "kind": "embl_events", "url": EVENTS_URL, "lookahead_days": 365},
        {"name": "Example Courses", "kind": "keystone_events", "url": COURSES_URL, "lookahead_days": 365},
        {"name": "Example Society Meetings", "kind": "biophysics_events", "local_only": True,
         "url": "https://society.example/events", "lookahead_days": 365},
    ],
}


def _item(source, section, external_id, title, abstract, published, metadata):
    return {"source": source, "section": section, "external_id": external_id,
            "url": f"https://{external_id}.example/page", "title": title, "abstract": abstract,
            "authors": "", "published_at": published.isoformat() if published else None,
            "metadata": metadata, "score": None, "digest_id": None}


def _grant(n, title, published, kind="grant"):
    return _item("Example Research Council", "opportunities", f"erc-{n}", title,
                 "Example Funder · open to research organisations.", published, {
                     "opportunity_type": kind, "status": "open", "official": True, "verified_at": FETCHED,
                     "funder": "Example Funder", "open_date": "2026-11-01", "deadline": "2027-02-17",
                     "deadline_timezone": "Europe/London",
                     "deadlines": [{"type": "application", "date": "2027-02-17", "timezone": "Europe/London"}],
                     "currency": "GBP", "eligibility": "", "eligibility_tags": [], "eligibility_description": "",
                     "official_id": str(n)})


def _event(source, n, title, start):
    return _item(source, "events", f"{source.split()[1].lower()}-{n}", title,
                 "A workshop on enzyme cascades and protein design.", None, {
                     "record_type": "event", "event_type": "conference", "status": "open", "official": True,
                     "verified_at": FETCHED, "event_start": start, "event_end": start, "deadline": "2027-01-31",
                     "deadline_timezone": "", "deadlines": [{"type": "abstract", "date": "2027-01-31"}],
                     "location": "Example City, Exampleland", "format": "hybrid", "organizer": source,
                     "official_id": str(n)})


def _record(name, kind, section, url, items, status="ok"):
    return {"kind": kind, "section": section, "url": url, "category": None, "days": 21, "fetched_at": FETCHED,
            "status": status, "items": items}


def snapshot(*, events_failed=False, curated=True, extra_papers=()):
    paper = {**_item("Journal of Examples", "research", "jex-1", "Protein binder design in serum",
                     "Designed binders keep their fold in serum.", NOW - timedelta(days=1), {"doi": "10.5555/1"})}
    grants = [
        _grant(1, "Enzyme engineering responsive mode", NOW - timedelta(days=40)),
        _grant(2, "Early career research fellowships 2027", NOW - timedelta(days=3), kind="fellowship"),
        # Funders date some postings ahead; an open call is still current.
        _grant(3, "Protein design pilot awards", NOW + timedelta(days=5)),
    ]
    meetings = [_event("Example Meetings", 1, "Enzyme cascades workshop", "2027-05-04"),
                _event("Example Meetings", 2, "Protein design conference", "2027-09-14")]
    courses = [_event("Example Courses", 1, "Lipid carriers course", "2027-03-01")]
    # A hand-kept scheme from the bundled lists (ingest/curated.py's shape).
    scheme = _item("Fellowships and awards", "events", "curated-example-fellowship",
                   "Example Foundation independent fellowship", "Five years of salary and research costs.", None, {
                       "record_type": "call", "opportunity_type": "fellowship", "status": "recurring",
                       "official": True, "verified_at": "2026-11-20T00:00:00+00:00", "funder": "Example Foundation",
                       "deadline": None, "deadline_timezone": "", "deadlines": [], "eligibility": "",
                       "eligibility_tags": [], "eligibility_description": "Within eight years of the PhD.",
                       "applicant_regions": ["gb", "eu"], "host_countries": ["gb"], "cycle": "annual",
                       "official_id": "example-fellowship"})
    status = "error" if events_failed else "ok"
    return {"version": 1, "generated_at": FETCHED, "days": 21, "public_only": True, "sources": {
        "Journal of Examples": _record("Journal of Examples", "rss", "research", "https://journal.example/rss",
                                       [paper, *extra_papers]),
        "Example Research Council": _record("Example Research Council", "ukri_funding", "opportunities",
                                            FUNDER_URL, grants),
        "Example Meetings": _record("Example Meetings", "embl_events", "events", EVENTS_URL,
                                    [] if events_failed else meetings, status),
        "Fellowships and awards": {**_record("Fellowships and awards", "curated_calls", "events", None, [scheme]),
                                   **({} if curated else {"status": "error", "items": [],
                                                          "error": "missing"})},
        "Example Courses": {**_record("Example Courses", "keystone_events", "events", COURSES_URL,
                                      [] if events_failed else courses, status),
                            **({"error": "HTTP 503 from courses.example"} if events_failed else {})},
    }}


def _build(tmp_path, **kwargs):
    path = tmp_path / "sources.yaml"
    path.write_text(yaml.safe_dump(SOURCES, sort_keys=False))
    return reader_feed.build_feed(snapshot(**kwargs), None, now=NOW, sources_path=path), path


def test_funding_and_events_are_in_the_feed_as_a_brew_stores_them(tmp_path):
    feed, _ = _build(tmp_path)
    by_title = {item["title"]: item for item in feed["items"]}
    assert feed["sections"] == ["research", "industry", "ai", "regulatory", "world", "opportunities", "events"]

    old = by_title["Enzyme engineering responsive mode"]
    assert old["section"] == "opportunities" and "call" not in old
    # Every brew re-fetches an open call: it dates from this build, not its posting.
    assert old["window_date"] == NOW.isoformat()
    assert old["published_at"] == (NOW - timedelta(days=40)).isoformat()
    assert old["source_regions"] == ["gb"]
    assert old["metadata"]["deadlines"] == [{"type": "application", "date": "2027-02-17",
                                             "timezone": "Europe/London"}]
    assert old["metadata"]["deadline"] == "2027-02-17" and old["metadata"]["status"] == "open"
    assert "Protein design pilot awards" in by_title, "a call posted ahead stays in the feed"

    # A fellowship is a call: Events & Calls, which a reader without Events moves to Funding.
    fellowship = by_title["Early career research fellowships 2027"]
    assert fellowship["section"] == "events" and fellowship["call"] is True
    assert fellowship["metadata"]["record_type"] == "call"
    assert fellowship["source_regions"] == ["gb"]

    event = by_title["Enzyme cascades workshop"]
    assert event["section"] == "events" and "call" not in event and "source_regions" not in event
    assert event["published_at"] is None and event["window_date"] == NOW.isoformat()
    assert {k: event["metadata"][k] for k in ("record_type", "event_start", "event_end", "format", "location")} == {
        "record_type": "event", "event_start": "2027-05-04", "event_end": "2027-05-04", "format": "hybrid",
        "location": "Example City, Exampleland"}
    assert feed["sources"]["Example Research Council"]["ok"] is True
    assert feed["sources"]["Example Meetings"]["section"] == "events"

    # The bundled lists come through the snapshot, with their own regions.
    scheme = by_title["Example Foundation independent fellowship"]
    assert scheme["section"] == "events" and scheme["call"] is True and "source_regions" not in scheme
    assert scheme["metadata"]["applicant_regions"] == ["gb", "eu"]
    assert scheme["metadata"]["status"] == "recurring" and scheme["window_date"] == NOW.isoformat()


def test_funding_and_events_always_land_in_the_main_file(tmp_path):
    feed, _ = _build(tmp_path)
    main, older = reader_feed.split_feed(feed)
    deadline = {item["key"] for item in feed["items"] if item["section"] in reader_feed.DEADLINE_SECTIONS}
    assert len(deadline) == 7
    assert deadline <= {item["key"] for item in main["items"]}
    assert not any(item["section"] in reader_feed.DEADLINE_SECTIONS for item in older["items"])


def test_source_specs_list_what_a_browser_fetches_itself(tmp_path):
    feed, _ = _build(tmp_path)
    specs = {spec["name"]: spec for spec in feed["source_specs"]}
    paper_seq = max(item["seq"] for item in feed["items"] if item["section"] == "research")
    assert specs["Grants.gov"] == {
        "section": "opportunities", "name": "Grants.gov", "kind": "grants_gov", "paywalled": False,
        "profile_driven": True, "local_only": False, "openalex_types": "article", "lookahead_days": 180,
        "applicant_regions": ["us"], "calls": False, "fetch": "browser", "seq_after": paper_seq}
    assert specs["EU Funding & Tenders"]["fetch"] == "browser"
    assert specs["EU Funding & Tenders"]["applicant_regions"] == ["eu"]
    calls = specs["Grants.gov (fellowships and career awards)"]
    assert (calls["section"], calls["calls"], calls["fetch"]) == ("events", True, "browser")
    assert calls["query"] == "postdoctoral fellowship|career development award"
    msca = specs["MSCA Postdoctoral Fellowships"]
    assert (msca["condition"], msca["applicant_regions"], msca["lookahead_days"]) == (
        "msca_fellowships", ["international"], 365)
    assert specs["Fellowships and awards"]["fetch"] == "snapshot"
    assert specs["Fellowships and awards"]["endpoint"] == "calls.yaml"
    assert specs["Example Research Council"]["fetch"] == "snapshot"
    assert specs["Example Research Council"]["url"] == FUNDER_URL
    assert "seq_after" not in specs["Example Research Council"]
    assert specs["Example Meetings"]["fetch"] == "snapshot"
    assert specs["Example Society Meetings"]["fetch"] == "local"
    # Research sources keep their old shape.
    assert set(specs["Journal of Examples"]) <= {"section", *reader_feed.SPEC_FIELDS}


def test_failed_event_pages_do_not_fail_every_readers_feed(tmp_path):
    feed, _ = _build(tmp_path, events_failed=True)
    assert feed["sources"]["Example Courses"] == {"ok": False, "items": 0, "error": "HTTP 503 from courses.example"}
    assert feed["sources"]["Example Meetings"]["ok"] is False
    assert any(item["section"] == "research" for item in feed["items"])
    assert any(item["section"] == "opportunities" for item in feed["items"])
    # The funder's fellowship is still a call; only the event pages are missing.
    assert sorted(item["title"] for item in feed["items"] if item["section"] == "events") == [
        "Early career research fellowships 2027", "Example Foundation independent fellowship"]


def test_a_missing_bundled_list_is_reported_not_read_from_the_app(tmp_path):
    feed, _ = _build(tmp_path, curated=False)
    assert feed["sources"]["Fellowships and awards"] == {"ok": False, "items": 0, "error": "missing"}
    assert not any(item["source"] == "Fellowships and awards" for item in feed["items"])


def _text_hash(item):
    title, abstract = item["title"].strip(), item["abstract"].strip()
    return hashlib.sha256((f"{title}. {abstract}" if abstract else title).encode()).hexdigest()


def test_cli_requires_a_vector_for_every_funding_call_and_event(tmp_path, monkeypatch, capsys):
    """public_embeddings.public_texts covers every ok snapshot item: these included."""
    document = snapshot()
    texts = [item for record in document["sources"].values() for item in record["items"]]
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(document))
    sources_path = tmp_path / "sources.yaml"
    sources_path.write_text(yaml.safe_dump(SOURCES, sort_keys=False))

    def run(hashes):
        manifest = tmp_path / "vectors.json"
        manifest.write_text(json.dumps({"sha256": "0" * 64, "hashes": hashes}))
        monkeypatch.setattr(sys, "argv", [
            "reader_feed.py", "--snapshot", str(snapshot_path), "--sources", str(sources_path),
            "--vectors", str(manifest), "--output", str(tmp_path / "feed.json"),
            "--catchup-output", str(tmp_path / "older.json"), "--now", NOW.isoformat()])
        return reader_feed.main()

    without_event = [_text_hash(item) for item in texts if item["title"] != "Lipid carriers course"]
    assert run(without_event) == 1
    assert "1 of 8 papers have no public vector" in capsys.readouterr().err
    assert run([_text_hash(item) for item in texts]) == 0
    main = json.loads((tmp_path / "feed.json").read_text())
    assert all(item["vector"] for item in main["items"])
    assert sum(item["section"] in reader_feed.DEADLINE_SECTIONS for item in main["items"]) == 7


def test_every_funding_call_and_event_names_its_source_spec(tmp_path):
    """The reader finds an item's source by ``item.spec ?? item.source``: a routed
    fellowship must lead back to the funder's spec, whose section and regions
    decide whether this reader keeps it."""
    feed, _ = _build(tmp_path)
    specs = {spec["name"]: spec for spec in feed["source_specs"]}
    deadline = [item for item in feed["items"] if item["section"] in reader_feed.DEADLINE_SECTIONS]
    for item in deadline:
        assert item.get("spec", item["source"]) in specs, item["title"]
    fellowship = next(item for item in deadline if item["title"] == "Early career research fellowships 2027")
    assert specs[fellowship.get("spec", fellowship["source"])]["section"] == "opportunities"
    assert specs[fellowship.get("spec", fellowship["source"])]["calls"] is False


def test_an_item_named_after_another_source_carries_its_spec():
    document = {"sources": {
        "Fellowships and awards": {"items": [{"source": "Example Foundation", "external_id": "curated-a"},
                                             {"source": "Fellowships and awards", "external_id": "curated-b"}]}}}
    older = {"sources": {"Example Meetings": {"items": [{"source": "Example Meetings", "external_id": "m-1"}]}}}
    assert reader_feed._item_specs(document, older) == {
        ("Example Foundation", "curated-a"): "Fellowships and awards",
        ("Fellowships and awards", "curated-b"): "Fellowships and awards",
        ("Example Meetings", "m-1"): "Example Meetings"}


def test_record_names_its_spec_only_when_the_item_names_another(monkeypatch):
    from types import SimpleNamespace

    def record(source, spec):
        row = SimpleNamespace(id=1, source=source, section="events", external_id="x", url="https://x.example/a",
                              title="Example fellowship", abstract="", authors="", published_at=None,
                              metadata_json=json.dumps({"record_type": "call"}))
        return reader_feed._record(row, row, first_seen=NOW, when=NOW, vectors={}, spec=spec, regions=["gb"])

    named = record("Example Foundation", "Fellowships and awards")
    assert named["spec"] == "Fellowships and awards" and named["source_regions"] == ["gb"]
    assert "spec" not in record("Fellowships and awards", "Fellowships and awards")


def test_each_record_carries_the_quality_gate_reason_the_brew_audits(tmp_path):
    """quality_reason is pipeline._quality_gate's audit reason (quality_gate_drops[].reason)."""
    day = NOW - timedelta(days=1)
    papers = [
        _item("Journal of Examples", "research", "jex-2", "Lipid carriers for inhaled delivery", "Short.", day,
              {"doi": "10.5555/2"}),
        _item("Journal of Examples", "research", "jex-3", "Editorial: the year in protein design",
              "An editorial on protein design and enzyme engineering this year.", day, {"doi": "10.5555/3"}),
    ]
    feed, _ = _build(tmp_path, extra_papers=papers)
    by_title = {item["title"]: item for item in feed["items"]}
    thin, editorial = by_title["Lipid carriers for inhaled delivery"], by_title["Editorial: the year in protein design"]
    assert (thin["quality_ok"], thin["quality_reason"]) == (False, "thin abstract from non-protected source")
    assert (editorial["quality_ok"], editorial["quality_reason"]) == (False, "metadata or low-information title")
    for item in feed["items"]:
        assert (item["quality_reason"] is None) == item["quality_ok"], item["title"]
    # Funding calls and events with short official names pass the gate.
    assert by_title["Enzyme cascades workshop"]["quality_reason"] is None


def test_published_feed_keeps_collection_time_and_marks_a_retained_source(tmp_path, monkeypatch):
    document = snapshot()
    earlier = (NOW - timedelta(hours=30)).isoformat()
    document["sources"]["Example Meetings"].update(fetched_at=earlier, carried_forward=True)
    path = tmp_path / "sources.yaml"
    path.write_text(yaml.safe_dump(SOURCES, sort_keys=False))
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(document))
    output = tmp_path / "feed.json"
    monkeypatch.setattr(sys, "argv", [
        "reader_feed.py", "--snapshot", str(snapshot_path), "--sources", str(path),
        "--output", str(output), "--catchup-output", str(tmp_path / "older.json"), "--now", NOW.isoformat()])
    assert reader_feed.main() == 0
    feed = json.loads(output.read_text())
    assert feed["sources"]["Example Meetings"]["fetched_at"] == earlier
    assert feed["sources"]["Example Meetings"]["carried_forward"] is True
    assert not feed["sources"]["Example Courses"].get("carried_forward")


def test_recent_vectors_copy_original_rows_in_feed_order(tmp_path):
    paths = []
    vectors = []
    for i in range(2):
        raw = bytes([i + 1]) * 768 + bytes([i + 3]) * 768
        checksum = hashlib.sha256(raw).hexdigest()
        vectors.append(checksum)
        path = tmp_path / f"m{i}.json"
        filename = f"public-embeddings-{checksum[:20]}.f16"
        (tmp_path / filename).write_bytes(raw)
        path.write_text(json.dumps(dict(version=1, public_only=True, dtype="float16-le", dimension=384,
                                        signature="model", file=filename, sha256=checksum, bytes=len(raw),
                                        hashes=["a", "b"])))
        paths.append(path)
    main = {"vectors": vectors, "items": [{"vector": [1, 1]}, {"vector": [0, 0]}]}
    reader_feed.publish_recent_vectors(main, paths, tmp_path)
    packed = main["recent_vectors"]
    assert packed["signature"] == "model" and "hashes" not in packed
    assert (tmp_path / packed["file"]).read_bytes() == b"\x04" * 768 + b"\x01" * 768
    assert main["items"][0]["vector"] == [1, 1]
    # Damaged input must never acquire a valid checksum under a new name.
    (tmp_path / json.loads(paths[0].read_text())["file"]).write_bytes(b"X" * 1536)
    fresh = {"vectors": vectors, "items": main["items"]}
    reader_feed.publish_recent_vectors(fresh, paths, tmp_path)
    assert "recent_vectors" not in fresh
