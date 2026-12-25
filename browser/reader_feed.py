"""Build the website reader's daily feed from the public source snapshot.

The thin website ranks in plain JavaScript and runs no Python. Everything that
does not depend on the reader is decided here, once a day, by the brew's own
code: the native adapters replay the snapshot over the longest window a reader
can ask for, the native ingest filters and stores the items, and each item
carries its paper facts, its window date and its place in the shared vectors.

Duplicate copies of one paper (another source, a preprint and its journal
version) are joined by the brew's ``dedupe_ranking_candidates``. Which copy
survives depends on which copies are inside a reader's window, so each group
lists its survivors for every window that changes the group's membership; the
reader looks up its own. Nothing here reads a profile, rating or setting, and no
request leaves the machine: a source the snapshot cannot answer fails.
"""

from __future__ import annotations

import argparse
from concurrent.futures import Future
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile

FEED_VERSION = 1
# The longest candidate window the snapshot answers: its preprint and journal
# listing catch-up (collect_sources.CATCHUP_DAYS). A brew may ask for up to
# Settings.max_backfill_days (21); the website caps a longer gap at this.
MAX_DAYS = 14
# Every reader's window (min_window_days, 4) plus up to two days of snapshot
# age; older items go to the catch-up file.
MAIN_DAYS = 6
SECTIONS = ("research", "industry", "ai", "regulatory", "world", "opportunities", "events")
# Funding calls and events: every brew re-fetches the open records, so they are
# always in a reader's window (store.recent_items, upsert_items).
DEADLINE_SECTIONS = frozenset({"opportunities", "events"})
# recent_items() accepts publication dates up to a day ahead (timezone skew).
FUTURE_SKEW = timedelta(days=1)

_HERE = Path(__file__).resolve().parent


class _SerialExecutor:
    """One source at a time, as in the website: the snapshot loads once."""

    def __init__(self, max_workers=None):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def submit(self, function, *args, **kwargs):
        future = Future()
        try:
            future.set_result(function(*args, **kwargs))
        except Exception as exc:  # noqa: BLE001 - delivered through the future
            future.set_exception(exc)
        return future


def _network_module():
    spec = importlib.util.spec_from_file_location("browser_network_feed", _HERE / "network.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@contextmanager
def _scratch_store(settings):
    """A private database and settings for this build; restores what was open.

    Modules that imported ``get_settings`` by name keep their own reference, so
    each loaded one is pointed at the build's settings too.
    """
    from dailydigest import pipeline, store  # noqa: F401 - loaded before the swap
    from dailydigest.rank.source_quality import _configured_sources_cached

    # Venue facts read the configured sources once per process; read this
    # build's, and leave none of them behind.
    _configured_sources_cached.cache_clear()
    saved = store._ENGINE, store._SessionLocal, store._INITIALIZED
    store._ENGINE, store._SessionLocal, store._INITIALIZED = None, None, False
    accessors = {name: module.get_settings for name, module in list(sys.modules.items())
                 if name.startswith("dailydigest") and callable(getattr(module, "get_settings", None))}
    for name in accessors:
        sys.modules[name].get_settings = lambda: settings
    try:
        yield
    finally:
        if store._ENGINE is not None:
            store._ENGINE.dispose()
        store._ENGINE, store._SessionLocal, store._INITIALIZED = saved
        _configured_sources_cached.cache_clear()
        for name, accessor in accessors.items():
            sys.modules[name].get_settings = accessor


@contextmanager
def _snapshot_only_adapters(snapshot, catchup, now, listing_order=None):
    """Adapters answer from the snapshot alone; a direct fetch is an error.

    ``listing_order`` receives each arXiv listing's order: a brew asks arXiv
    for a number of results that grows with its window, so a reader keeps the
    first ones of a listing, not every paper in its dates.
    """
    from dailydigest.ingest.arxiv import ArxivSource
    from dailydigest.ingest.base import source_class
    from dailydigest.ingest.biorxiv import BiorxivSource
    from dailydigest.ingest.openalex import OpenAlexVenuesSource
    from dailydigest.ingest.rss import RSSSource
    from dailydigest.snapshot_kinds import SNAPSHOT_BUNDLED_KINDS, SNAPSHOT_PAGE_KINDS

    classes = (RSSSource, ArxivSource, BiorxivSource, OpenAlexVenuesSource,
               *(source_class(kind) for kind in sorted(SNAPSHOT_PAGE_KINDS | SNAPSHOT_BUNDLED_KINDS)))
    saved = {cls: cls.fetch for cls in classes}

    def offline(self, spec, days=2):
        raise RuntimeError(f"{spec.name} is not in the public snapshot; the feed build makes no requests")

    try:
        for cls in classes:
            cls.fetch = offline
        _network_module().install_public_source_fallback(
            "assets/public-sources.json", loader=lambda: deepcopy(snapshot),
            catchup_loader=(lambda: deepcopy(catchup)) if catchup is not None else None,
            on_catchup=lambda: None, now=lambda: now, extra_kinds=SNAPSHOT_BUNDLED_KINDS)
        replay = ArxivSource.fetch

        def ordered(self, spec, days=2):
            items = replay(self, spec, days=days)
            if listing_order is not None:
                for position, item in enumerate(items):
                    listing_order.setdefault((item.source, item.external_id), position)
            return items

        ArxivSource.fetch = ordered
        yield
    finally:
        for cls, fetch in saved.items():
            cls.fetch = fetch


def _utc(value):
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def item_key(row) -> str:
    """Stable across builds and the old site's database: source and its own id."""
    raw = f"{row.source}\n{row.external_id}".encode()
    return hashlib.sha256(raw).hexdigest()[:20]


def window_date(row, first_seen, fetched=None):
    """The date recent_items() filters on: publication date, else first sighting.

    A funding call or event is refreshed by every brew that fetches it again
    (store.upsert_items sets its fetch time), so it dates from this build.
    """
    published = _utc(row.published_at)
    if (row.section or "") in DEADLINE_SECTIONS:
        return fetched or first_seen
    return first_seen if published is None else published


def _keep_address_copies(items):
    """dedupe_by_url's metadata sharing, without dropping later copies."""
    from dailydigest.dedupe import _preserve_preprint_publication_links, _preserve_research_exclusions

    _preserve_preprint_publication_links(items)
    _preserve_research_exclusions(items)
    return list(items)


def address_key(row):
    """dedupe_by_url's key: the canonical address, plus an event's start date."""
    from dailydigest.dedupe import _event_start_suffix, canonicalize_url
    from dailydigest.store import item_metadata

    canon = canonicalize_url(row.url or "")
    return canon + _event_start_suffix(row, item_metadata(row)) if canon else ""


def _components(rows):
    """Groups that dedupe could join: shared identity key or version title."""
    from dailydigest.dedupe import candidate_identity_keys, publication_version_title_key

    parent = list(range(len(rows)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    owner = {}
    for index, row in enumerate(rows):
        keys = list(candidate_identity_keys(row))
        if title := publication_version_title_key(row):
            keys.append("version_title:" + title)
        for key in keys:
            if key in owner:
                parent[find(index)] = find(owner[key])
            else:
                owner[key] = index
    groups = {}
    for index in range(len(rows)):
        groups.setdefault(find(index), []).append(index)
    return list(groups.values())


def _survivors(rows, members, dates):
    """For each window that changes membership, the copies dedupe keeps.

    Returns [(threshold, [(index, deduped row)])], newest threshold first: a
    reader whose cutoff is at or before ``threshold`` and after the next one
    sees exactly the members dated at or after ``threshold``.
    """
    from dailydigest.dedupe import dedupe_ranking_candidates

    out = []
    for threshold in sorted({dates[index] for index in members}, reverse=True):
        subset = [index for index in members if dates[index] >= threshold]
        copies = [deepcopy(rows[index]) for index in subset]
        origin = {id(copy): index for copy, index in zip(copies, subset, strict=True)}
        out.append((threshold, [(origin[id(kept)], kept) for kept in dedupe_ranking_candidates(copies)]))
    return out


def _peers(rows, keys):
    """Per row, the other rows the brew treats as the same work by title.

    ``title``: a same-day title copy that feedback on the other row also hides
    (store._exclude_identity_siblings). ``version``: a preprint/journal pair
    that shares one research seat for two weeks (rank/near_dup.py).
    """
    from dailydigest.dedupe import _title_copy_evidence, are_publication_versions
    from dailydigest.dedupe import publication_version_title_key

    title, version = [set() for _ in rows], [set() for _ in rows]
    by_title, by_version = {}, {}
    for index, row in enumerate(rows):
        for key in keys[index]:
            if key.startswith("title_day:"):
                by_title.setdefault(key, []).append(index)
        if name := publication_version_title_key(row):
            by_version.setdefault(name, []).append(index)
    for index, row in enumerate(rows):
        for key in keys[index]:
            for other in by_title.get(key, ()):
                if other != index and _title_copy_evidence(row, keys[index], [rows[other]]):
                    title[index].add(other)
    for members in by_version.values():
        for index in members:
            version[index].update(other for other in members
                                  if other != index and are_publication_versions(rows[index], rows[other]))
    return title, version


# A recorded version link as the reader needs it: the linked paper by its feed
# key, not by this build's row number (dedupe.version_link).
LINK_FIELDS = ("source", "venue", "doi", "url", "is_preprint", "publication_label", "retraction", "relation")


def _reader_links(links, keys):
    return [{"key": keys.get(link.get("item_id")), **{field: link.get(field) for field in LINK_FIELDS}}
            for link in links]


def _companions(rows, keys):
    """Linked commentaries per paper, as web._load_today lists them."""
    from dailydigest.publications import companion_entries
    from dailydigest.store import _publication_companion_rows, session_scope

    with session_scope() as session:
        candidates = _publication_companion_rows(session)
        for row in candidates:
            session.expunge(row)
    found = companion_entries(rows, candidates)
    return {parent: [{"title": entry["title"], "url": entry["url"], "publication_label": entry["publication_label"],
                      "key": keys.get(entry["item_id"])} for entry in entries]
            for parent, entries in found.items()}


def _companion_keys():
    """Durable keys of linked commentaries (store.exclude_publication_companions)."""
    from dailydigest.dedupe import candidate_identity_keys
    from dailydigest.publications import is_companion
    from dailydigest.store import _publication_companion_rows, session_scope

    keys = set()
    with session_scope() as session:
        for row in _publication_companion_rows(session):
            if is_companion(row):
                try:
                    keys.update(key for key in candidate_identity_keys(row)
                                if key.startswith(("doi:", "pmid:", "arxiv:", "url:")))
                except ValueError:
                    pass
    return sorted(keys)


def _supply_by_days(specs, settings):
    """What each source returns for every reader window, for the brew's coverage gates.

    pipeline.ingest_all stops a brew whose research supply is short or comes
    from too few provider families, before and after duplicate addresses and
    non-English papers are dropped. The supply depends on the window (arXiv's
    result count, bioRxiv's and journal listings' dates), so each source is
    replayed for every window a reader can ask for: index ``days - 1``.
    """
    from dailydigest import pipeline
    from dailydigest.dedupe import _language_sample, dedupe_by_url, filter_english, withdrawal_keys
    from dailydigest.store import observed_withdrawal_keys

    english = {}

    def is_english(item):
        sample = _language_sample(item)
        if sample not in english:
            english[sample] = bool(filter_english([item]))
        return english[sample]

    supply = {spec.name: {"ok": [], "items": [], "research": [], "english": []} for spec in specs}
    distinct = []
    for days in range(1, MAX_DAYS + 1):
        fetched, notices = [], []
        for spec in specs:
            source = None
            try:
                source = pipeline.dispatch_source(spec)
                items, ok = source.fetch(spec, days=days), True
            except Exception:  # noqa: BLE001 - a failed source is a real state
                items, ok = [], False
            notices.extend(deepcopy(getattr(source, "last_fetch_withdrawals", []) or []))
            fetched.append((spec, items, ok))
        # This window's own withdrawal notices; a reader's older ones are unknown here.
        withdrawn = observed_withdrawal_keys(notices)
        everything = []
        for spec, items, ok in fetched:
            if withdrawn:
                items = [item for item in items
                         if item.section != "research" or withdrawn.isdisjoint(withdrawal_keys(item))]
            items = pipeline._route_calls(spec, items, settings)
            everything.extend(items)
            entry = supply[spec.name]
            entry["ok"].append(ok)
            entry["items"].append(len(items))
            entry["research"].append(sum((item.section or "research") == "research" for item in items))
            entry["english"].append(sum(is_english(item) for item in items))
        kept = [item for item in dedupe_by_url(everything) if is_english(item)]
        distinct.append(sum((item.section or "research") == "research" for item in kept))
    return supply, distinct


def _vector_index(manifests):
    """Text hash -> [manifest number, row]: where the shared vector lives."""
    where = {}
    for number, path in enumerate(manifests):
        for row, value in enumerate(json.loads(Path(path).read_text()).get("hashes", [])):
            where.setdefault(value, [number, row])
    return where


def _record(row, deduped, *, first_seen, when, vectors, companions=(), regions=(), spec=None):
    from dailydigest.article_figure import display_figure
    from dailydigest.dedupe import _candidate_representative_score, candidate_identity_keys
    from dailydigest.pipeline import _quality_gate
    from dailydigest.rank.embedding_cache import _text_hash, item_text
    from dailydigest.rank.paper_facts import paper_facts
    from dailydigest.rank.source_quality import source_bucket
    from dailydigest.store import item_metadata

    published = _utc(row.published_at)
    record = {
        "key": item_key(row),
        # The app and the DOI lookups recognise a paper by its source's own id.
        "external_id": row.external_id or "",
        # Storage order in this build, as a brew's row id: it breaks score ties.
        "seq": int(row.id),
        "section": row.section or "",
        "source": row.source or "",
        "title": row.title or "",
        "abstract": row.abstract or "",
        "authors": row.authors or "",
        "url": row.url or "",
        "published_at": published.isoformat() if published else None,
        "first_seen": first_seen.isoformat(),
        "window_date": when.isoformat(),
        "metadata": item_metadata(deduped),
        "facts": paper_facts(deduped),
        # Every section's kind of source, for reason-chip penalties.
        "bucket": source_bucket(deduped),
        "quality_ok": not (drops := _quality_gate([deduped])[1]),
        # The gate's reason as the brew's quality_gate_drops audit records it.
        "quality_reason": drops[0]["reason"] if drops else None,
        # Durable keys only; same-day title copies are listed as peers.
        "identity": [key for key in candidate_identity_keys(row) if not key.startswith("title_day:")],
        "rep_score": round(float(_candidate_representative_score(deduped)), 6),
        "vector": vectors.get(_text_hash(item_text(row))),
    }
    # Card extras the app shows from the paper's own stored record (web._load_today).
    if figure := display_figure(item_metadata(row)):
        record["figure"] = figure
    if companions:
        record["companions"] = list(companions)
    if (row.section or "") in DEADLINE_SECTIONS:
        if record["metadata"].get("record_type") == "call":
            # A fellowship or award: Events & Calls when the reader shows it,
            # else Funding (pipeline._route_calls). Built with Events on.
            record["call"] = True
        if regions:
            # The source's applicant regions (pipeline._reader_sources); a
            # call's own regions stay in its metadata.
            record["source_regions"] = list(regions)
    # An index can list a paper under a journal's name. Freshness follows
    # the source that collected it, just as routing does for calls.
    if spec and spec != row.source:
        record["spec"] = spec
    return record


SPEC_FIELDS = ("name", "kind", "section", "category", "quality_tier", "prestige_score", "impact_floor",
               "promo_risk", "paywalled", "profile_driven", "local_only", "query", "openalex_types",
               "polite_email")
# What a funding or event source adds: how far ahead it reads, whom it serves,
# whether it lists fellowships and awards, and where a browser reads it.
DEADLINE_SPEC_FIELDS = ("url", "endpoint", "condition", "lookahead_days", "applicant_regions", "calls")
# Funding sources the website fetches from the browser (CORS-open official APIs).
BROWSER_FUNDING_KINDS = frozenset({"grants_gov", "nih_guide", "eu_funding"})


def _personal(spec) -> bool:
    """Searches the website runs itself from the reader's profile."""
    return not getattr(spec, "local_only", False) and (
        (getattr(spec, "profile_driven", False) and spec.kind in {"pubmed", "openalex"})
        or spec.kind == "openalex_authors")


def _fetch_mode(spec, snapshot_kinds) -> str:
    """Where a reader's copy of a source comes from.

    ``snapshot``: in this feed. ``browser``: fetched by the website itself
    (personal searches, the funding APIs). ``bundled``: lists shipped with the
    app that this snapshot does not carry. ``local``: installed app only
    (terms forbid the public snapshot).
    """
    from dailydigest.pipeline import BUNDLED_SOURCE_KINDS

    if getattr(spec, "local_only", False):
        return "local"
    if spec.kind in snapshot_kinds and not getattr(spec, "profile_driven", False):
        return "snapshot"
    if spec.kind in BUNDLED_SOURCE_KINDS:
        return "bundled"
    return "browser"


def _source_specs(configured, stored, snapshot, catchup, snapshot_kinds=frozenset()):
    """The configured sources' public fields, in the brew's fetch order.

    A personal search's ``seq_after`` is the last row stored from a source
    fetched before it, so its results take the brew's storage order (ties).
    Rows are matched to their source through the snapshot: journal-venue
    sources store papers under each journal's name.
    """
    origin = {}
    for document in (snapshot, catchup or {}):
        for name, entry in (document.get("sources") or {}).items():
            for item in entry.get("items") or ():
                origin.setdefault((item.get("source"), item.get("external_id")), name)
    position = {spec.name: index for index, spec in enumerate(configured)}
    last = {}
    for row in stored:
        index = position.get(origin.get((row.source, row.external_id), row.source))
        if index is not None:
            last[index] = max(last.get(index, 0), int(row.id))
    out = []
    for index, spec in enumerate(configured):
        section = getattr(spec, "section", None) or "research"
        public = {"section": section}
        fields = SPEC_FIELDS + (DEADLINE_SPEC_FIELDS if section in DEADLINE_SECTIONS else ())
        for field in fields:
            value = getattr(spec, field, None)
            if value is not None and field != "section":
                public[field] = list(value) if isinstance(value, tuple) else value
        if section in DEADLINE_SECTIONS:
            public["fetch"] = _fetch_mode(spec, snapshot_kinds)
        if _personal(spec) or public.get("fetch") == "browser":
            public["seq_after"] = max((seq for before, seq in last.items() if before < index), default=0)
        out.append(public)
    return out


def _item_specs(snapshot, catchup):
    """(source, external id) -> the name of the snapshot record (source spec) it came in."""
    out = {}
    for document in (snapshot, catchup or {}):
        for name, entry in (document.get("sources") or {}).items():
            for item in entry.get("items") or ():
                out.setdefault((item.get("source"), item.get("external_id")), name)
    return out


def _deadline_snapshot_error(spec, snapshot):
    """Why the snapshot holds no usable copy of a funding or event source, if so."""
    if (getattr(spec, "section", None) or "") not in DEADLINE_SECTIONS:
        return None
    record = (snapshot.get("sources") or {}).get(spec.name)
    if not record:
        return f"Public source snapshot missing for {spec.name}"
    if record.get("status") != "ok":
        return str(record.get("error") or f"Public source snapshot failed for {spec.name}")[:500]
    return None


def _source_supply(name, configured, supply):
    from dailydigest.pipeline import _research_source_family

    spec = next((spec for spec in configured if spec.name == name), None)
    if spec is None or name not in supply:
        return {}
    return {"section": getattr(spec, "section", None) or "research", "family": _research_source_family(spec),
            "by_days": supply[name]}


def build_feed(snapshot, catchup=None, *, now, sources_path, vector_manifests=(), previous=()):
    """The reader feed for ``now``; raises if the brew's own coverage gates fail.

    ``previous`` holds the last build's main and catch-up files: an item first
    seen then keeps that date, as it keeps its fetch time in a reader's database.
    """
    collect_sources = _load_collect_sources()
    first_seen_before = {item["key"]: datetime.fromisoformat(item["first_seen"])
                         for document in previous for item in (document or {}).get("items", [])
                         if isinstance(item, dict) and isinstance(item.get("first_seen"), str)}
    vectors = _vector_index(vector_manifests)
    vector_files = [json.loads(Path(path).read_text()).get("sha256") for path in vector_manifests]
    sources_path = Path(sources_path).resolve()  # before settings move to scratch
    with tempfile.TemporaryDirectory(prefix="dailydigest-reader-feed-") as scratch:
        with collect_sources.isolated_settings(Path(scratch)) as settings, _scratch_store(settings):
            settings.sources_path = str(sources_path)
            # Every section, Events on: a fellowship or award lands in Events &
            # Calls and is marked a call, which a reader without Events moves
            # to Funding (pipeline._route_calls). No reader country applies.
            settings.include_opportunities = settings.include_events = True
            settings.publication_enrichment = False
            from dailydigest import pipeline
            from dailydigest.ingest.arxiv import ArxivSource
            from dailydigest.store import ItemRow, exclude_publication_companions, init_db, session_scope

            init_db()
            fetched, executor = pipeline._fetched_sources, pipeline.ThreadPoolExecutor
            by_url = pipeline.dedupe_by_url
            stats, listing_order, configured, unavailable = [], {}, [], {}
            try:
                # Only what the snapshot carries. Personal searches and watched
                # authors belong to the reader; the website runs them itself.
                def snapshot_sources(section_settings=None):
                    configured[:] = fetched(section_settings)
                    out = []
                    for spec in configured:
                        if (spec.kind not in collect_sources.SNAPSHOT_KINDS
                                or spec.profile_driven or spec.local_only):
                            continue
                        if (error := _deadline_snapshot_error(spec, snapshot)) is not None:
                            # Whether a funding or event source matters depends on
                            # the reader's country and sections, so its failure is
                            # the reader's coverage decision, not every reader's.
                            unavailable[spec.name] = error
                            continue
                        out.append(spec)
                    return out

                pipeline._fetched_sources = snapshot_sources
                pipeline.ThreadPoolExecutor = _SerialExecutor
                # Which copy of an address a brew stores depends on what its
                # window fetched (arXiv cross-lists); keep all, the reader picks.
                pipeline.dedupe_by_url = _keep_address_copies
                with _snapshot_only_adapters(snapshot, catchup, now, listing_order):
                    pipeline.ingest_all(days=MAX_DAYS, section_settings=settings, stats_out=stats)
                    supply, distinct = _supply_by_days(snapshot_sources(settings), settings)
            finally:
                pipeline._fetched_sources, pipeline.ThreadPoolExecutor = fetched, executor
                pipeline.dedupe_by_url = by_url
            with session_scope() as session:
                stored = list(session.query(ItemRow).order_by(ItemRow.id))
                for row in stored:
                    session.expunge(row)
            first_seen = {row.id: first_seen_before.get(item_key(row), now) for row in stored}
            cutoff = now - timedelta(days=MAX_DAYS)
            dated = []
            for row in stored:
                when = window_date(row, first_seen[row.id], now)
                published = _utc(row.published_at)
                if (row.section or "") not in SECTIONS or when < cutoff:
                    continue
                if (row.section or "") not in DEADLINE_SECTIONS and published is not None \
                        and published > now + FUTURE_SKEW:
                    continue
                dated.append((when, row))
            # recent_items(): newest first by publication date, else fetch time.
            dated.sort(key=lambda pair: (-(_utc(pair[1].published_at) or pair[0]).timestamp(), pair[1].id))
            rows = exclude_publication_companions([row for _, row in dated])
            when = {row.id: window for window, row in dated}
            dates = [when[row.id] for row in rows]

            from dailydigest.dedupe import candidate_identity_keys, publication_version_links

            title_peers, version_peers = _peers(rows, [candidate_identity_keys(row) for row in rows])
            keys = {row.id: item_key(row) for row in stored}
            item_specs = _item_specs(snapshot, catchup)
            regions = {spec.name: list(spec.applicant_regions) for spec in configured
                       if getattr(spec, "applicant_regions", None)}
            companions = _companions(rows, keys)
            records, groups = [None] * len(rows), {}
            for members in _components(rows):
                survivors = _survivors(rows, members, dates)
                full = dict(survivors[-1][1])
                kept_rows = {index: row for _, kept in survivors for index, row in kept}
                for index in members:
                    # Facts of the copy dedupe keeps from the whole group, as a
                    # reader with the longest window ranks it.
                    deduped = full.get(index, kept_rows.get(index, rows[index]))
                    fetched_by = item_specs.get((rows[index].source, rows[index].external_id))
                    records[index] = _record(rows[index], deduped, first_seen=first_seen[rows[index].id],
                                             when=dates[index], vectors=vectors,
                                             companions=companions.get(rows[index].id, ()),
                                             spec=fetched_by, regions=regions.get(fetched_by, ()))
                if len(members) > 1:
                    group = f"g{len(groups)}"
                    for index in members:
                        records[index]["group"] = group
                    entries = []
                    for threshold, kept in survivors:
                        entry = [threshold.isoformat(), [records[index]["key"] for index, _ in kept]]
                        # The other versions a kept copy links to in this window
                        # ("Preprint version on …" / "Also published in …").
                        links = {records[index]["key"]: _reader_links(found, keys) for index, copy in kept
                                 if (found := publication_version_links(copy))}
                        if links:
                            entry.append(links)
                        entries.append(entry)
                    groups[group] = {
                        "members": [[records[index]["key"], dates[index].isoformat()] for index in members],
                        "survivors": entries,
                    }
            addresses = [address_key(row) for row in rows]
            counts = {}
            for key in addresses:
                if key:
                    counts[key] = counts.get(key, 0) + 1
            for index, record in enumerate(records):
                if counts.get(addresses[index], 0) > 1:
                    # A brew stores the first fetched copy of an address only.
                    record["address"] = addresses[index]
                if (position := listing_order.get((rows[index].source, rows[index].external_id))) is not None:
                    record["listing_rank"] = position
                for field, peers in (("title_peers", title_peers), ("version_peers", version_peers)):
                    if peers[index]:
                        record[field] = sorted(records[other]["key"] for other in peers[index])
            return {
                "version": FEED_VERSION, "public_only": True,
                "source_specs": _source_specs(configured, stored, snapshot, catchup,
                                              frozenset(collect_sources.SNAPSHOT_KINDS)),
                "generated_at": now.isoformat(), "snapshot_generated_at": snapshot.get("generated_at"),
                "max_days": MAX_DAYS, "sections": list(SECTIONS),
                # A reader of `days` keeps an arXiv listing's first
                # min(per_two_days * ceil(days / 2), max) papers (browser/network.py).
                "arxiv_results": {"per_two_days": ArxivSource.MAX_RESULTS, "max": 400},
                "vectors": vector_files,
                "sources": {**{stat.source: {"ok": stat.ok, "items": stat.items, "error": stat.error,
                                             **_source_supply(stat.source, configured, supply)}
                               for stat in stats},
                            **{name: {"ok": False, "items": 0, "error": error}
                               for name, error in unavailable.items()}},
                # English research papers left after duplicate addresses, per window.
                "distinct_research": distinct,
                "companion_keys": _companion_keys(),
                "items": records, "groups": groups,
            }


def split_feed(feed, main_days=MAIN_DAYS):
    """The recent days every reader needs, and the older days for a long gap.

    Items keep their pool order: the catch-up items follow the main ones.
    """
    start = (datetime.fromisoformat(feed["generated_at"]) - timedelta(days=main_days)).isoformat()
    main = [item for item in feed["items"] if item["window_date"] >= start]
    older = [item for item in feed["items"] if item["window_date"] < start]
    # Funding calls and events date from this build, so they are always in the
    # main file; one with an old posting date sorts among older papers.
    dated = [item for item in feed["items"] if item["section"] not in DEADLINE_SECTIONS]
    if dated != [item for item in main if item["section"] not in DEADLINE_SECTIONS] + older:
        raise ValueError("Feed items are not in window order")
    if any(item["section"] in DEADLINE_SECTIONS for item in older):
        raise ValueError("A funding call or event is missing from the main feed")
    header = {key: value for key, value in feed.items() if key not in {"items", "groups"}}
    return ({**header, "main_from": start, "catchup_items": len(older), "items": main, "groups": feed["groups"]},
            {"version": FEED_VERSION, "public_only": True, "generated_at": feed["generated_at"],
             "main_from": start, "items": older})


def publish_recent_vectors(main, manifests, output):
    """Copy existing f16 rows in recent feed order. Keep the original references for long gaps."""
    if not manifests or not main["items"]:
        return
    matrices = []
    signature = None
    row_bytes = 384 * 2
    for path, checksum in zip(manifests, main["vectors"], strict=True):
        info = json.loads(path.read_text())
        if (info.get("version") != 1 or info.get("public_only") is not True
                or info.get("dtype") != "float16-le" or info.get("dimension") != 384
                or info.get("file") != f"public-embeddings-{checksum[:20]}.f16"
                or not info.get("signature") or (signature and info["signature"] != signature)):
            return
        signature = info["signature"]
        source = path.parent / info["file"]
        if not source.is_file():
            return
        raw = source.read_bytes()
        if len(raw) != info["bytes"] or len(raw) != row_bytes * len(info["hashes"]) or hashlib.sha256(raw).hexdigest() != checksum:
            return
        matrices.append(memoryview(raw))
    refs = [item["vector"] for item in main["items"]]
    if len(refs) * row_bytes >= sum(len(matrices[m]) for m in {m for m, _ in refs}):
        return
    packed = b"".join(matrices[m][r * row_bytes:(r + 1) * row_bytes] for m, r in refs)
    checksum = hashlib.sha256(packed).hexdigest()
    name = f"reader-vectors-{checksum[:20]}.f16"
    (output / name).write_bytes(packed)
    main["recent_vectors"] = {"file": name, "sha256": checksum, "bytes": len(packed), "signature": signature,
                              "version": 1, "public_only": True, "dimension": 384, "dtype": "float16-le"}


def _load_collect_sources():
    spec = importlib.util.spec_from_file_location("browser_collect_sources_feed", _HERE / "collect_sources.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, required=True)
    parser.add_argument("--catchup", type=Path)
    parser.add_argument("--sources", default="config/sources.yaml")
    parser.add_argument("--vectors", type=Path, action="append", default=[],
                        help="Public vector manifests, main file first")
    parser.add_argument("--previous", type=Path, action="append", default=[],
                        help="The last build's feed files, for first-seen dates")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--catchup-output", type=Path, required=True)
    parser.add_argument("--now", help="ISO time to build for (default: now)")
    args = parser.parse_args()
    snapshot = json.loads(args.snapshot.read_text())
    catchup = json.loads(args.catchup.read_text()) if args.catchup else None
    previous = [json.loads(path.read_text()) for path in args.previous if path.exists()]
    now = datetime.fromisoformat(args.now) if args.now else datetime.now(timezone.utc)
    feed = build_feed(snapshot, catchup, now=now, sources_path=args.sources,
                      vector_manifests=args.vectors, previous=previous)
    missing = sum(item["vector"] is None for item in feed["items"])
    if args.vectors and missing:
        # The reader cannot score a paper without its vector; publishing such a
        # feed would fail every brew that reaches it.
        print(f"{missing} of {len(feed['items'])} papers have no public vector", file=sys.stderr)
        return 1
    main, older = split_feed(feed)
    publish_recent_vectors(main, args.vectors, args.output.parent)
    # Publish collection times with the main file. A retained source can be
    # much older than this build, even when all of its items are usable.
    for name, stat in main["sources"].items():
        record = snapshot["sources"].get(name, {})
        if stat["ok"] and record.get("fetched_at"):
            stat["fetched_at"] = record["fetched_at"]
            if record.get("venue_fallback"):
                stat["venue_fallback"] = record["venue_fallback"]
            if record.get("carried_forward"):
                stat["carried_forward"] = True
    for document, path in ((older, args.catchup_output), (main, args.output)):
        temporary = path.with_suffix(path.suffix + ".part")
        temporary.write_text(json.dumps(document, separators=(",", ":"), ensure_ascii=False) + "\n")
        temporary.replace(path)
    failed = {name: stat["error"] for name, stat in feed["sources"].items() if not stat["ok"]}
    print(json.dumps({"output": str(args.output), "items": len(feed["items"]), "main_items": len(main["items"]),
                      "groups": len(feed["groups"]),
                      "with_vector": sum(item["vector"] is not None for item in feed["items"]),
                      "failed_sources": failed}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
