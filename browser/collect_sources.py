"""Collect public configured RSS/arXiv/bioRxiv metadata for a static browser deployment.

This command never loads a reader profile, ranks articles, or uses credentials.
Run with the locked native environment; publish the output beside static assets.
Failures are retained in the manifest rather than replaced with invented items.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import time

import yaml

# Import-free, so settings stay unloaded until isolated_settings() runs.
from dailydigest.snapshot_kinds import (
    SNAPSHOT_BUNDLED_KINDS, SNAPSHOT_PAGE_KINDS, merge_catchup, validate_preprint_record, validate_venue_stop,
)

# Public funding and event listings (``dailydigest.snapshot_kinds``). They are
# identical for every reader, so the daily collection carries them whether or
# not the site allows browser (CORS) reads today. Sources marked ``local_only``
# (terms forbid public re-posting) are never collected; the website does not
# read them either.
PAGE_KINDS = set(SNAPSHOT_PAGE_KINDS)
# Bundled hand-kept lists, carried for the thin reader only (snapshot_kinds).
BUNDLED_KINDS = set(SNAPSHOT_BUNDLED_KINDS)
# Kinds whose configured, non-profile queries are reproduced from the snapshot.
# Profile-driven and author-driven sources stay live.
SNAPSHOT_KINDS = {"rss", "arxiv", "biorxiv", "openalex_venues", *PAGE_KINDS, *BUNDLED_KINDS}
# OpenAlex journal listings (PNAS, ACS, ChemRxiv). Readers ask for the newest
# 120 papers of their window (min_window_days, 4). The main snapshot holds the
# whole 5-day window, uncapped, newest first, so a reader's window is a filter
# and a prefix of it. Papers indexed after the build wait for the next one, as RSS
# papers do; readers compare no listing paper in their own browser.
VENUE_DAYS = 5
VENUE_COLLECTION_ITEMS = 1000
# Publication still requires these kinds; a preprint-server outage leaves its
# record failed (readers fetch it directly) instead of blocking RSS/arXiv.
REQUIRED_KINDS = {"rss", "arxiv"}
# bioRxiv/medRxiv posting-date window. Readers request min_window_days (4) on
# first and daily brews; 5 days covers that from a snapshot made the previous
# UTC day. Longer windows use the catch-up file below.
PREPRINT_DAYS = 5
# Collect the whole window. A direct fetch stops at 2,000 rows, oldest first;
# readers of the complete snapshot get every posting instead.
PREPRINT_COLLECTION_ROWS = 8000
# Preprints and journal listings are collected over a longer window. The main
# snapshot keeps the reader window above; the older days go to a separate
# catch-up file that only a reader returning after a longer gap downloads.
CATCHUP_DAYS = 14
CATCHUP_KINDS = {"biorxiv", "openalex_venues"}
# Journal feeds list only their newest entries: Wiley's busiest go back about a
# week, and a new Cell Reports issue replaces the last one. A research paper that
# leaves its feed stays in the snapshot until CATCHUP_DAYS old, as it stays in
# the local app's database: in the main file for RETAINED_MAIN_DAYS, then in the
# catch-up file.
RETAINED_MAIN_DAYS = 5
IDENTITY_FIELDS = ("kind", "section", "url", "category", "server", "days", "venue_ids", "openalex_types")


@contextmanager
def isolated_settings(scratch):
    """Import config outside the project with no ambient settings or secrets."""
    working_directory = Path.cwd()
    environment = dict(os.environ)
    try:
        os.chdir(scratch)
        os.environ.clear()
        # Keep temporary files in this task's scratch. No credential-bearing
        # environment values reach the legacy module-level Settings instance.
        os.environ["TMPDIR"] = str(scratch)
        from dailydigest import config

        previous_settings, previous_accessor = config.SETTINGS, config.get_settings
        settings = config.Settings.model_construct(
            profile_path=str(scratch / "unused-profile.yaml"),
            opportunity_profile_path=str(scratch / "unused-opportunities.yaml"),
            db_path=str(scratch / "unused.db"), llm_backend="extractive",
            llm_api_key="",
        )
        config.SETTINGS = settings
        config.get_settings = lambda: settings
        try:
            yield settings
        finally:
            config.SETTINGS, config.get_settings = previous_settings, previous_accessor
    finally:
        os.chdir(working_directory)
        os.environ.clear()
        os.environ.update(environment)


def public_specs(path):
    from dailydigest.models import SourceSpec

    config = yaml.safe_load(Path(path).read_text())
    return [SourceSpec.model_validate({**row, "section": section})
            for section, rows in config.items() for row in rows
            if row.get("kind") in SNAPSHOT_KINDS and not row.get("profile_driven")
            and not row.get("local_only")]


def _venue_record(adapter, spec, days):
    """A whole journal listing window, newest first, with its completeness evidence."""
    adapter.MAX_ITEMS = VENUE_COLLECTION_ITEMS
    items = adapter.fetch(spec, days=days)
    diagnostic = adapter.last_fetch_diagnostics["queries"][0]
    window = dict(part.split(":", 1) for part in diagnostic["filter"].split(",") if ":" in part)
    return {
        "window": {"from": window["from_publication_date"], "to": window["to_publication_date"]},
        "coverage": {key: diagnostic.get(key) for key in (
            "exhausted", "truncated", "stop_reason", "fetched_count", "total_available",
            "oldest_publication_date")} | {"item_cap": VENUE_COLLECTION_ITEMS},
        "items": [item.model_dump(mode="json") for item in items],
    }


def _preprint_record(adapter, spec, days):
    """Every parsed revision plus the evidence readers need to replay ``fetch``.

    Items are the adapter's own parsed rows before ``current_versions``, so a
    reader's shorter window selects revisions and withdrawals natively. Raw
    entry counts per posting date let readers detect the native row cap.
    """
    adapter.max_rows = PREPRINT_COLLECTION_ROWS
    adapter.patient = True
    adapter.fetch(spec, days=days)
    diagnostic = adapter.last_fetch_diagnostics["queries"][0]
    window_from, window_to = diagnostic["query"].split(":", 1)[1].split("/")
    dates = {key: dict(value) for key, value in adapter.last_fetch_entry_dates.items() if key}
    undated = dict(adapter.last_fetch_entry_dates.get(None) or {"entries": 0, "withdrawn": 0, "invalid": 0})
    if any(not window_from <= key <= window_to for key in dates):
        # Readers select a shorter window by posting date; entries the API
        # placed outside its interval could not be replayed exactly.
        raise RuntimeError("Preprint API returned entries outside the requested posting window")
    return {
        "server": spec.server,
        "window": {"from": window_from, "to": window_to},
        "coverage": {key: diagnostic[key] for key in (
            "total_available", "exhausted", "truncated", "stop_reason")}
        # Include notices observed outside the live row cap.
        | {"fetched_count": sum(bucket["entries"] for bucket in adapter.last_fetch_entry_dates.values()),
           "row_cap": adapter.max_rows, "dates": dict(sorted(dates.items())), "undated": undated},
        "items": [item.model_dump(mode="json") for item in adapter.last_fetch_versions],
        "withdrawals": [{"date": date, "item": item.model_dump(mode="json")} for date, item in zip(
            adapter.last_fetch_withdrawal_dates, adapter.last_fetch_withdrawals, strict=True)],
    }


def collect(specs, days=21, adapters=None, now=None):
    if adapters is None:
        from dailydigest.ingest.arxiv import ArxivSource
        from dailydigest.ingest.base import dispatch_source
        from dailydigest.ingest.biorxiv import BiorxivSource
        from dailydigest.ingest.rss import RSSSource

        from dailydigest.ingest.openalex import OpenAlexVenuesSource

        adapters = {"rss": RSSSource, "arxiv": ArxivSource, "biorxiv": BiorxivSource,
                    "openalex_venues": OpenAlexVenuesSource}
        for spec in specs:
            if spec.kind in PAGE_KINDS | BUNDLED_KINDS:
                adapters.setdefault(spec.kind, lambda spec=spec: dispatch_source(spec))
    now = now or (lambda: datetime.now(timezone.utc))
    catchup = {}

    def fetch(spec):
        window = CATCHUP_DAYS if spec.kind in CATCHUP_KINDS else days
        record = {"kind": spec.kind, "section": spec.section, "url": spec.url,
                  "category": spec.category, "days": window, "fetched_at": None}
        if spec.kind == "biorxiv":
            record["server"] = spec.server
        if spec.kind == "openalex_venues":
            record.update(venue_ids=list(spec.venue_ids or []), openalex_types=spec.openalex_types)
        try:
            adapter = adapters[spec.kind]()
            if spec.kind == "biorxiv":
                fields = _preprint_record(adapter, spec, window)
            elif spec.kind == "openalex_venues":
                fields = _venue_record(adapter, spec, window)
            else:
                fields = {"items": [item.model_dump(mode="json")
                                    for item in adapter.fetch(spec, days=window)]}
            record.update(status="ok", fetched_at=now().isoformat(), **fields)
            if spec.kind in CATCHUP_KINDS:
                record, older = split_catchup(record, MAIN_DAYS[spec.kind])
                catchup[spec.name] = older
        except Exception as exc:
            record.update(status="error", attempted_at=now().isoformat(), items=[],
                          error=f"{type(exc).__name__}: {exc}"[:500])
            if spec.kind in CATCHUP_KINDS:
                record["days"] = MAIN_DAYS[spec.kind]
        return spec.name, record

    # Publishers are independent; arXiv requests remain sequential and polite.
    rss = [spec for spec in specs if spec.kind == "rss"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        sources = dict(pool.map(fetch, rss))
    arxiv = [spec for spec in specs if spec.kind == "arxiv"]
    for index, spec in enumerate(arxiv):
        if index:
            time.sleep(3)
        name, record = fetch(spec)
        sources[name] = record
    # Both preprint servers share one API host, as do the OpenAlex listings;
    # keep each group sequential.
    for spec in (spec for spec in specs if spec.kind in {"biorxiv", "openalex_venues"}):
        name, record = fetch(spec)
        sources[name] = record
    pages = [spec for spec in specs if spec.kind in PAGE_KINDS | BUNDLED_KINDS]
    with ThreadPoolExecutor(max_workers=4) as pool:
        sources.update(dict(pool.map(fetch, pages)))
    generated = now().isoformat()
    return {"version": 1, "generated_at": generated, "days": days,
            "public_only": True, "sources": sources,
            "catchup": {"version": 1, "generated_at": generated, "days": CATCHUP_DAYS,
                        "public_only": True, "sources": catchup}}


MAIN_DAYS = {"biorxiv": PREPRINT_DAYS, "openalex_venues": VENUE_DAYS}


def _row_date(row, field):
    value = row.get(field) if field else row
    return value[:10] if isinstance(value, str) and value else None


def split_catchup(record, days):
    """Split one long collection into the reader-window record and its older rows.

    The window record is what a collection of ``days`` would hold. Older rows
    keep their positions, so a returning reader rebuilds the long record exactly
    and everyone else downloads only the recent days.
    """
    end = datetime.fromisoformat(record["window"]["to"]).date()
    start = (end - timedelta(days=days)).isoformat()

    def split(rows, field):
        recent, older, positions = [], [], []
        for index, row in enumerate(rows):
            day = _row_date(row, field)
            if day is not None and day < start:
                older.append(row)
                positions.append(index)
            else:
                recent.append(row)
        return recent, older, positions

    items, older_items, item_positions = split(record["items"], "published_at")
    tail = {"kind": record["kind"], "status": "ok", "fetched_at": record["fetched_at"], "days": record["days"],
            "window": record["window"], "coverage": record["coverage"],
            "items": older_items, "positions": item_positions}
    coverage = dict(record["coverage"])
    if record["kind"] == "biorxiv":
        withdrawals, tail["withdrawals"], tail["withdrawal_positions"] = split(
            record["withdrawals"], "date")
        coverage["dates"] = {key: value for key, value in coverage["dates"].items() if key >= start}
        fetched = sum(value["entries"] for value in [*coverage["dates"].values(), coverage["undated"]])
        coverage.update(fetched_count=fetched, total_available=fetched)
    else:
        validate_venue_stop(coverage)
        withdrawals = None
        dates = [_row_date(row, "published_at") for row in items]
        capped = coverage["stop_reason"] == "item_cap"
        if capped and (coverage.get("oldest_publication_date") or start) < start:
            capped = False  # the cap fell before this window began
        coverage.update(fetched_count=len(items), total_available=None if capped else len(items),
                        oldest_publication_date=coverage["oldest_publication_date"] if capped
                        else min(dates, default=None))
        if not capped:
            coverage.update(exhausted=True, truncated=False, stop_reason="exhausted")
    recent = {**record, "days": days, "window": {"from": start, "to": record["window"]["to"]},
              "coverage": coverage, "items": items}
    if withdrawals is not None:
        recent["withdrawals"] = withdrawals
    return recent, tail


def _snapshot_record(snapshot, name):
    sources = snapshot.get("sources") if isinstance(snapshot, dict) else None
    old = sources.get(name) if isinstance(sources, dict) else None
    if not isinstance(old, dict) or old.get("kind") != "rss" or not isinstance(old.get("items"), list):
        return None
    return old


def _earlier_rows(previous, previous_catchup, name, record):
    """Rows the last build held for this feed, if it was the same feed.

    A catch-up tail names no feed; it counts only beside a matching main record.
    """
    old = _snapshot_record(previous, name)
    if (old is None or old.get("venue_fallback") or old.get("status") != "ok"
            or any(old.get(field) != record.get(field) for field in ("section", "url", "category"))):
        return []
    tail = _snapshot_record(previous_catchup, name)
    if tail and tail.get("fetched_at", old["fetched_at"]) != old["fetched_at"]:
        tail = None
    return [*old["items"], *(tail["items"] if tail else [])]


def retain_dropped_papers(report, catchup, previous, previous_catchup=None, *, now=None):
    """Keep research papers that left their feed since the last build.

    A paper dated within CATCHUP_DAYS joins its feed's record (the newest
    RETAINED_MAIN_DAYS) or its catch-up tail (older days). Undated, malformed
    or out-of-window rows are dropped. Returns the number of papers kept.
    """
    from dailydigest.models import Item

    now = now or datetime.now(timezone.utc)
    today = now.date()
    oldest = (today - timedelta(days=CATCHUP_DAYS)).isoformat()
    recent_from = (today - timedelta(days=RETAINED_MAIN_DAYS)).isoformat()
    kept = 0
    for name, record in report.get("sources", {}).items():
        if record.get("kind") != "rss" or record.get("section") != "research" or record.get("status") != "ok":
            continue
        seen = {row.get("external_id") for row in record["items"]}
        recent, older = [], []
        for row in _earlier_rows(previous, previous_catchup, name, record):
            if not isinstance(row, dict) or row.get("external_id") in seen:
                continue
            day = _row_date(row, "published_at")
            if day is None or not oldest <= day <= today.isoformat():
                continue
            try:
                item = Item.model_validate(row)
            except ValueError:
                continue
            if item.source != name or item.section != record["section"]:
                continue
            seen.add(row["external_id"])
            (recent if day >= recent_from else older).append(row)
        # Readers whose window starts before ``from`` merge the catch-up tail.
        record["window"] = {"from": recent_from, "to": today.isoformat()}
        record["catchup_items"] = len(older)
        record["catchup_from"] = oldest
        record["items"] = [*record["items"], *recent]
        if older:
            start = len(record["items"])
            catchup[name] = {"kind": "rss", "status": "ok", "fetched_at": record["fetched_at"],
                             "days": CATCHUP_DAYS, "window": {"from": oldest, "to": today.isoformat()},
                             "items": older, "positions": list(range(start, start + len(older)))}
        kept += len(recent) + len(older)
    return kept


def validate_catchup(catchup, report, *, now=None):
    """Keep only older rows that rebuild a valid long record with the published one."""
    now = now or datetime.now(timezone.utc)
    if (not isinstance(catchup, dict) or catchup.get("version") != 1
            or catchup.get("public_only") is not True or not isinstance(catchup.get("sources"), dict)):
        raise ValueError("Invalid catch-up snapshot")
    kept = {}
    for name, tail in catchup["sources"].items():
        record = report.get("sources", {}).get(name)
        try:
            if not isinstance(record, dict) or record.get("status") != "ok":
                continue
            if _validate_record(name, merge_catchup(record, tail), now=now):
                kept[name] = tail
        except (ValueError, TypeError, KeyError):
            continue
    result = {**catchup, "sources": kept}
    decisions = catchup.get("language_decisions")
    if decisions is not None:
        from dailydigest.dedupe import language_decisions_status

        if language_decisions_status(decisions) in {"absent", "malformed"}:
            result.pop("language_decisions")
    return result


def fill_abstracts(report, get_json=None):
    """Replace journal table-of-contents citation lines with indexed abstracts.

    Feed items whose text is not a real abstract are looked up by DOI. The rest
    are asked only whether a free copy exists. Best-effort: a lookup failure leaves the feed's records exactly as fetched.
    """
    from dailydigest.abstract_fill import fill_missing_abstracts

    items = [row for record in report.get("sources", {}).values()
             if record.get("status") == "ok" and record.get("kind") == "rss"
             for row in record.get("items", [])]
    try:
        report["abstract_fill"] = fill_missing_abstracts(items, get_json, open_copies=True,
                                                         read_pages=get_json is None)
    except Exception as exc:
        report["abstract_fill"] = {"error": f"{type(exc).__name__}: {exc}"[:300]}
    return report


def _validate_venue_record(name, record, items):
    """Reject a listing that could not be filtered into a reader's window exactly."""
    from datetime import date

    window, coverage = record.get("window"), record.get("coverage")
    if (not isinstance(record.get("venue_ids"), list) or not record["venue_ids"]
            or not all(isinstance(value, str) and value for value in record["venue_ids"])
            or not isinstance(record.get("openalex_types"), str)):
        raise ValueError(f"Invalid venue listing identity: {name}")
    try:
        start, end = date.fromisoformat(window["from"]), date.fromisoformat(window["to"])
    except (TypeError, ValueError, KeyError) as exc:
        raise ValueError(f"Invalid venue listing window: {name}") from exc
    if (end - start).days != record["days"]:
        raise ValueError(f"Venue listing window does not match its days: {name}")
    if (not isinstance(coverage, dict) or type(coverage.get("item_cap")) is not int
            or len(items) > coverage["item_cap"]):
        raise ValueError(f"Invalid venue listing coverage: {name}")
    validate_venue_stop(coverage)
    dates = []
    for item in items:
        if (item.published_at is None or not item.source or item.section != record["section"]
                or not start <= item.published_at.date() <= end):
            raise ValueError(f"Venue listing item outside its window or identity: {name}")
        dates.append(item.published_at.date())
    if dates != sorted(dates, reverse=True):
        raise ValueError(f"Venue listing is not newest first: {name}")


def _validate_record(name, record, *, now):
    from dailydigest.models import Item, _VALID_SECTIONS

    if not isinstance(record, dict) or record.get("kind") not in SNAPSHOT_KINDS:
        raise ValueError(f"Invalid source record: {name}")
    if record.get("section") not in _VALID_SECTIONS:
        raise ValueError(f"Invalid source section: {name}")
    days = record.get("days")
    if type(days) is not int or not 1 <= days <= 90:
        raise ValueError(f"Invalid source window: {name}")
    if record.get("status") == "error":
        if record.get("items") != []:
            raise ValueError(f"Failed source contains items: {name}")
        return False
    if record.get("status") != "ok" or not isinstance(record.get("items"), list):
        raise ValueError(f"Invalid source status/items: {name}")
    try:
        fetched = datetime.fromisoformat(record["fetched_at"])
    except (TypeError, ValueError, KeyError) as exc:
        raise ValueError(f"Invalid source timestamp: {name}") from exc
    if fetched.tzinfo is None or not -timedelta(minutes=5) <= now - fetched <= timedelta(hours=48):
        raise ValueError(f"Source timestamp expired or invalid: {name}")
    items = [Item.model_validate(row) for row in record["items"]]
    if record["kind"] == "openalex_venues":
        # Each paper carries its journal's name, not the listing's.
        _validate_venue_record(name, record, items)
        return True
    for item in items:
        if item.source != name or item.section != record["section"]:
            raise ValueError(f"Source item identity mismatch: {name}")
    if record["kind"] == "biorxiv":
        validate_preprint_record(name, record, items)
    return True


def validate_report(report, *, now=None, min_fresh_fraction=0.5, allow_carry_forward=False):
    """Validate records and fresh coverage, or an explicitly allowed push fallback.

    Empty but successfully fetched feeds are valid. Push fallback still requires
    current successes and complete prior coverage; it does not reset record age.
    """
    now = now or datetime.now(timezone.utc)
    if (not isinstance(report, dict) or report.get("version") != 1
            or report.get("public_only") is not True
            or not isinstance(report.get("sources"), dict) or not report["sources"]):
        raise ValueError("Public source coverage is empty or invalid")
    sources = report["sources"]
    healthy = {name for name, row in sources.items() if _validate_record(name, row, now=now)}
    fresh = {name for name in healthy if not sources[name].get("carried_forward")}
    publication = report.get("publication")
    if publication is not None and not isinstance(publication, dict):
        raise ValueError("Invalid public source publication metadata")
    fallback = allow_carry_forward and (publication or {}).get("mode") == "push-carry-forward"
    if fallback:
        # A push may preserve an earlier validated publication, but cannot turn
        # an entirely failed collection into a successful refresh. These are
        # the actual current attempt records, not refreshed old timestamps.
        attempted_ok = set()
        for name, row in sources.items():
            attempt = row.get("latest_attempt")
            if not row.get("carried_forward") or not isinstance(attempt, dict):
                raise ValueError("Push carry-forward requires current attempt records")
            if any(row.get(field) != attempt.get(field) for field in IDENTITY_FIELDS):
                raise ValueError("Push carry-forward attempt configuration mismatch")
            if _validate_record(name, attempt, now=now) and not attempt.get("carried_forward"):
                attempted_ok.add(name)
        if not attempted_ok:
            raise ValueError("Public source coverage has no fresh successes in the current collection")
    eligible = healthy if fallback else fresh
    if len(eligible) < max(1, math.ceil(len(sources) * min_fresh_fraction)):
        raise ValueError(f"Public source coverage too low: {len(eligible)}/{len(sources)} "
                         + ("retained successes" if fallback else "fresh successes"))
    retained_only = set()
    for field in ("kind", "section"):
        # Optional snapshot kinds may fail without blocking publication; their
        # readers see the failed record and fetch those sources directly.
        # A required kind or section may be covered by a retained record that
        # is still valid (under 48 hours, original fetched_at), so one upstream
        # outage such as export.arxiv.org does not discard every fresh record.
        configured = {row[field] for row in sources.values() if row["kind"] in REQUIRED_KINDS}
        covered = {sources[name][field] for name in healthy}
        if configured - covered:
            raise ValueError(f"Public source coverage missing {field}: {sorted(configured - covered)}")
        if not fallback:
            retained_only |= configured - {sources[name][field] for name in fresh}
    substitutes = sorted(name for name in fresh if sources[name].get("venue_fallback"))
    summary = {"sources": len(sources), "ok": len(healthy), "fresh_ok": len(fresh) - len(substitutes),
               "carried_forward": len(healthy - fresh)}
    if substitutes:
        summary["openalex_fallback"] = substitutes
    if retained_only:
        summary["retained_only"] = sorted(retained_only)
    if "language_decisions" in report:
        # Optional accelerator. Another rule version is valid but ignored by
        # readers; a malformed map indicates a collector bug and is rejected.
        from dailydigest.dedupe import language_decisions_status

        status = language_decisions_status(report["language_decisions"], max_entries=sum(
            len(row["items"]) for row in sources.values() if row.get("status") == "ok"))
        if status in {"absent", "malformed"}:  # an explicit null is not "absent"
            raise ValueError("Invalid public source language decisions")
        summary["language_decisions"] = status
    return summary


def with_language_decisions(report):
    """Attach current-rule language decisions for every published item.

    Decisions use exactly dedupe.filter_english's sample and rule, keyed by the
    sample's sha256 and rule version. Short and failed samples are omitted.
    """
    from dailydigest.dedupe import precompute_language_decisions
    from dailydigest.models import Item

    annotated = {key: value for key, value in report.items() if key != "language_decisions"}
    items = [Item.model_validate(row) for record in report.get("sources", {}).values()
             if record.get("status") == "ok" for row in record.get("items", [])]
    decisions = precompute_language_decisions(items)
    if decisions is not None:
        annotated["language_decisions"] = decisions
    return annotated


# A copy must outlive the build, its browser checks and the deployment. The
# build rejects the whole site if one reaches 48 hours on the way.
PUBLISH_MARGIN = timedelta(hours=1)

# Journal IDs checked against the publisher's article DOIs and ISSNs.
NATURE_VENUES = {
    "Nature": "S137773608",
    "Nature Biotechnology": "S106963461",
    "Nature Catalysis": "S4210229375",
    "Nature Chemistry": "S202193212",
    "Nature Communications": "S64187185",
    "Nature Energy": "S2764528046",
    "Nature Materials": "S103895331",
    "Nature Medicine": "S203256638",
    "Nature Methods": "S127827428",
    "Nature Nanotechnology": "S7822423",
    "Nature Photonics": "S120392215",
    "Nature Physics": "S156274416",
    "Nature Reviews Cancer": "S160464432",
    "Nature Reviews Chemistry": "S4210174246",
    "Nature Reviews Drug Discovery": "S186543748",
    "Nature Reviews Genetics": "S8553189",
    "Nature Reviews Materials": "S2764917516",
    "Nature Reviews Microbiology": "S56802129",
    "Nature Sustainability": "S4210188283",
}


def nature_fallbacks(sources, previous, *, now):
    """Only fill failed Nature feeds whose copy carry_forward let go. Never merge two editions of a journal."""
    from dailydigest.ingest.openalex import OpenAlexVenuesSource
    from dailydigest.models import SourceSpec
    from dailydigest.publications import derive_doi

    seen = None
    for name, venue in NATURE_VENUES.items():
        failed = sources.get(name, {})
        if failed.get("status") != "error" or failed.get("kind") != "rss" or failed.get("section") != "research":
            continue
        old = _snapshot_record(previous, name)
        if (not old or not str(failed.get("url")).startswith("https://www.nature.com/")
                or any(old.get(k) != failed.get(k) for k in IDENTITY_FIELDS)):
            continue
        # Keep the original RSS clock through multiple fallback or failed builds.
        stamp = old.get("rss_fetched_at") or old.get("fetched_at")
        try:
            if now + PUBLISH_MARGIN - datetime.fromisoformat(stamp) <= timedelta(hours=48):
                continue
        except (ValueError, TypeError):
            continue
        failed["rss_fetched_at"] = stamp
        spec = SourceSpec(name="OpenAlex", kind="openalex_venues", section="research", venue_ids=[venue])
        try:
            papers = OpenAlexVenuesSource().fetch(spec, days=failed["days"])
        except Exception as exc:
            failed["venue_error"] = str(exc)[:300]
            continue
        if seen is None:
            seen = {derive_doi(item) for row in sources.values() for item in row.get("items", [])}
        # Retain the identity of an already saved or rated RSS paper, never its old contents.
        prior_ids = {derive_doi(row): row["external_id"] for row in old["items"]
                     if isinstance(row, dict) and row.get("external_id")}
        items = []
        for paper in papers:
            doi = derive_doi(paper)
            # The index spells one journal "Nature reviews. Cancer".
            if not doi or doi in seen or paper.source.replace(".", "").casefold() != name.casefold():
                continue
            seen.add(doi)
            items.append({**paper.model_dump(mode="json"), "source": name,
                          "external_id": prior_ids.get(doi, paper.external_id)})
        if items:
            sources[name] = {**{k: failed[k] for k in IDENTITY_FIELDS if k in failed},
                             "status": "ok", "items": items, "fetched_at": now.isoformat(),
                             "venue_fallback": venue, "rss_fetched_at": stamp, "latest_attempt": failed}


def carry_forward(report, previous, *, now=None):
    """Retain only compatible validated records without changing their age."""
    now = now or datetime.now(timezone.utc)
    merged = deepcopy(report)
    if (not isinstance(previous, dict) or previous.get("version") != 1
            or previous.get("public_only") is not True
            or not isinstance(previous.get("sources"), dict)):
        return merged
    for name, failed in merged["sources"].items():
        old = previous["sources"].get(name)
        if failed.get("status") != "error" or not isinstance(old, dict) or old.get("venue_fallback"):
            continue
        if any(old.get(field) != failed.get(field) for field in IDENTITY_FIELDS):
            continue
        try:
            valid = _validate_record(name, old, now=now + PUBLISH_MARGIN)
        except (ValueError, TypeError):
            continue
        if valid:
            merged["sources"][name] = {**deepcopy(old), "carried_forward": True,
                                       "latest_attempt": deepcopy(failed)}
    return merged


def carry_forward_catchup(catchup, report, previous_catchup):
    """Give each carried-forward record the older days collected with it.

    A tail belongs to its record by fetched_at; validate_catchup checks the pair.
    """
    tails = previous_catchup.get("sources") if isinstance(previous_catchup, dict) else None
    if not isinstance(tails, dict):
        return
    for name, record in report["sources"].items():
        tail = tails.get(name)
        if record.get("carried_forward") and isinstance(tail, dict) and tail.get("fetched_at") == record.get("fetched_at"):
            catchup[name] = deepcopy(tail)


def prepare_publication(report, previous=None, *, event="schedule", now=None):
    """Keep refreshes strict; partial push outages may retain the previous site.

    The push escape hatch publishes only the previous validated records, with
    their original fetched_at. It never substitutes a partially refreshed slate
    or allows a collection with no genuine current successes.
    """
    now = now or datetime.now(timezone.utc)
    if event not in {"push", "schedule", "workflow_dispatch"}:
        raise ValueError(f"Unknown publication event: {event}")
    sources = report.get("sources", {}) if isinstance(report, dict) else {}
    fresh = {name for name, row in sources.items()
             if _validate_record(name, row, now=now) and not row.get("carried_forward")}
    if not fresh:
        raise ValueError("Public source coverage has no fresh successes in the current collection")
    merged = carry_forward(report, previous, now=now)
    try:
        validate_report(merged, now=now)
        return merged
    except ValueError:
        if event != "push":
            raise
    try:
        validate_report(previous, now=now, allow_carry_forward=True)
    except (ValueError, TypeError) as exc:
        raise ValueError(f"Push fallback previous snapshot unavailable, expired, or invalid: {exc}") from exc
    if set(previous["sources"]) != set(sources) or any(
        any(old.get(field) != sources[name].get(field)
            for field in IDENTITY_FIELDS)
        for name, old in previous["sources"].items()
    ):
        raise ValueError("Push fallback previous snapshot configuration does not match current sources")
    selected = deepcopy(previous)
    selected["publication"] = {
        "mode": "push-carry-forward",
        "attempted_at": report.get("generated_at"),
        "warning": "Partial collection outage: this code deployment retains the previous validated "
                   "source snapshot. Original source timestamps are unchanged; a refresh is still needed.",
    }
    for name, old in selected["sources"].items():
        old["carried_forward"] = True
        old["latest_attempt"] = deepcopy(sources[name])
    validate_report(selected, now=now, allow_carry_forward=True)
    return selected


def publish(report, output, *, now=None, allow_carry_forward=False):
    summary = validate_report(report, now=now, allow_carry_forward=allow_carry_forward)
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".pending")
    temporary.write_text(json.dumps(report, ensure_ascii=False) + "\n")
    os.replace(temporary, output)
    return summary


def publish_catchup(catchup, report, output, *, now=None):
    """Write the older days that match the published records; optional, never blocking."""
    output = Path(output)
    try:
        catchup = validate_catchup(with_language_decisions(catchup), report, now=now)
        temporary = output.with_suffix(output.suffix + ".pending")
        temporary.write_text(json.dumps(catchup, ensure_ascii=False) + "\n")
        os.replace(temporary, output)
        return {"sources": len(catchup["sources"]),
                "items": sum(len(tail["items"]) for tail in catchup["sources"].values())}
    except (ValueError, TypeError, KeyError, OSError) as exc:
        output.unlink(missing_ok=True)
        return {"error": f"{type(exc).__name__}: {exc}"[:300]}


def _read_json(path):
    if not path or not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (ValueError, OSError):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sources", default="config/sources.yaml")
    parser.add_argument("--output", required=True)
    parser.add_argument("--days", type=int, default=21, choices=range(1, 91))
    parser.add_argument("--previous", type=Path, help="Previous public snapshot for validated partial carryforward")
    parser.add_argument("--previous-catchup", type=Path,
                        help="Previous catch-up file, for research papers that left their feed")
    parser.add_argument("--catchup-output", type=Path,
                        help="Where to write the older preprint and journal-listing days")
    parser.add_argument("--event", choices=("push", "schedule", "workflow_dispatch"),
                        default="workflow_dispatch", help="Push deployments may retain a recent validated snapshot")
    args = parser.parse_args()
    sources_path, output = Path(args.sources).resolve(), Path(args.output).resolve()
    scratch = Path(tempfile.mkdtemp(prefix="dailydigest-public-sources-"))
    with isolated_settings(scratch):
        report = collect(public_specs(sources_path), args.days)
        catchup = report.pop("catchup", None)
        report = fill_abstracts(report)
    try:
        previous, previous_catchup = (_read_json(path) for path in (args.previous, args.previous_catchup))
        if catchup is not None:
            # After the abstract fill: kept papers were filled when first seen.
            report["retained_papers"] = retain_dropped_papers(
                report, catchup["sources"], previous, previous_catchup)
        report = prepare_publication(report, previous, event=args.event)
        # Run after the ordinary release checks and 48-hour carry-forward.
        with isolated_settings(scratch):
            nature_fallbacks(report["sources"], previous, now=datetime.now(timezone.utc))
        report = with_language_decisions(report)
        if catchup is not None:
            carry_forward_catchup(catchup["sources"], report, previous_catchup)
        summary = publish(report, output, allow_carry_forward=args.event == "push")
        if args.catchup_output and catchup is not None:
            summary["catchup"] = publish_catchup(catchup, report, args.catchup_output)
    except ValueError as exc:
        print(json.dumps({"status": "rejected", "error": str(exc), "failures": {
            name: source.get("error") for name, source in report.get("sources", {}).items()
            if source.get("status") != "ok"}}))
        return 1
    failures = {name: source["error"] for name, source in report["sources"].items()
                if source["status"] != "ok"}
    if summary.get("retained_only"):
        print("::warning::No fresh records for " + ", ".join(summary["retained_only"])
              + "; accepted for publication with their retained records, which expire 48 hours "
              "after their original fetch. The site updates only if the build and browser checks pass.",
              file=sys.stderr)
    freshness_warning = None
    if summary["fresh_ok"] / summary["sources"] < 0.8:
        freshness_warning = (
            f'Fresh public source coverage is {summary["fresh_ok"]}/{summary["sources"]}, '
            'below 80%. Publication passed the minimum coverage gate; '
            'inspect failed sources and retained snapshot ages.'
        )
        print(f"::warning::{freshness_warning}", file=sys.stderr)
    print(json.dumps({"output": str(output), **summary, "failures": failures,
                      "freshness_warning": freshness_warning,
                      "publication": report.get("publication"),
                      "abstract_fill": report.get("abstract_fill"),
                      "retained_papers": report.get("retained_papers")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
