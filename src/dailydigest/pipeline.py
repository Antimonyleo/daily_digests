"""End-to-end orchestration: ingest -> rank -> summarize -> render -> send."""

from __future__ import annotations

import logging
import re
import sys
import time
import uuid
from collections import Counter
from collections.abc import Callable
from copy import deepcopy
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timezone
from typing import Any
from urllib.parse import urlsplit

from . import health
from . import votes as votes_mod
from .brew import BrewCancelled, READING_MODE_LIMITS, _digest_id, normalize_reading_mode
from .config import (
    Settings,
    get_settings,
    load_profile,
    load_sources,
    section_enabled,
    user_local_date,
)
from .dedupe import (
    cap_near_duplicates,
    candidate_identity_keys,
    dedupe_by_url,
    dedupe_ranking_candidates,
    filter_english,
    publication_version_links,
)
from .email_render import SECTION_ORDER, render_digest
from .email_send import send_digest
from .health import IngestStats
from .ingest import dispatch_source
from .models import Item
from .opportunities import CALL_TYPES, assess_opportunity, load_opportunity_profile
from .rank.profile import build_profile_matrix
from .rank.ranker import (
    ScoreFeatureMap,
    _row_feature_key,
    pick_top_per_section,
    score_items,
    score_items_with_features,
)
from .rank.source_quality import (
    LOW_RESEARCH_PRESTIGE,
    RANKER_VERSION,
    breakdown_payload,
    is_high_quality_journal_source,
    should_skip_item,
    source_bucket,
    venue_relevance_credit as venue_relevance_credit,  # compatibility export
)
from .store import (
    DigestRow,
    ItemRow,
    add_carryover_items,  # noqa: F401 - re-exported for web/tests
    carryover_item_rows,
    clear_carryover_items,
    days_since_last_digest,
    exclude_known_items,
    exclude_previously_shown,
    exclude_reviewed_items,
    init_db,
    item_metadata,
    mark_sent,
    publish_digest,
    recent_items,
    recent_viewed_facet_dates,
    session_scope,
    upsert_items,
)
from .summarize import (
    effective_summary_backend,
    summarize_items,
    summarize_items_with_provenance,
    summary_signature,
    synthesize_catch_up,
)

try:
    from .rank.profile import build_profile_matrix_with_rocchio as _build_profile_with_rocchio
except ImportError:
    _build_profile_with_rocchio = None  # type: ignore[assignment]

try:
    from .rank.profile import build_negative_centroid as _build_neg_centroid
except ImportError:
    _build_neg_centroid = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)
_ORIGINAL_SCORE_ITEMS = score_items
_ORIGINAL_SUMMARIZE_ITEMS = summarize_items


MINIMAL_RESEARCH_LIMIT = 5
# Deadline-bound sections. They are held out of the reading-mode budget so a
# funding call is never trimmed to one item — but NOT unbounded: exempting them
# outright turned "Tired" into a 19-item digest on a day with 5 grants and 5
# events, which defeats the mode. Reduced modes keep the most urgent few.
DEADLINE_SECTIONS = {"opportunities", "events"}
DEADLINE_KEEP = {"full": None, "usual": 6, "minimal": 3}

_TITLE_BLOCKLIST = re.compile(
    r"^(?:volume\s+\d|issue\s+\d|editorial\b|correspondence\b|"
    r"erratum\b|in\s+this\s+issue|table\s+of\s+contents|show\s+hn:|ask\s+hn:|"
    r"sponsored:?|webinar:|save\s+the\s+date)",
    re.IGNORECASE,
)


def _audit_item(row: ItemRow, stage: str, reason: str) -> dict[str, Any]:
    return {
        "stage": stage,
        "reason": reason,
        "item_id": int(row.id) if isinstance(row.id, int) else None,
        "source": row.source or "",
        "section": row.section or "",
        "title": row.title or "",
        "url": row.url or "",
        "source_bucket": source_bucket(row),
    }


def _quality_gate(rows: list[ItemRow]) -> tuple[list[ItemRow], list[dict[str, Any]]]:
    """Pre-filter obviously low-quality candidates before scoring.

    Drops items that are clearly not useful: very short titles, editorial
    metadata, content-farm patterns, and research items with no abstract.
    The same rules apply to sparse and busy days; a small pool is not evidence
    that editorial metadata or sponsored content is useful research.
    """
    out: list[ItemRow] = []
    drops: list[dict[str, Any]] = []
    for r in rows:
        title = (r.title or "").strip()
        abstract = (r.abstract or "").strip()
        high_quality = is_high_quality_journal_source(r)
        # Meetings and calls carry official names ("Retroviruses", "NWO Rubicon").
        official_name = (r.section or "").lower() in {"opportunities", "events"}
        if len(title) < 15 and not high_quality and not official_name:
            drops.append(_audit_item(r, "quality_gate", "short title"))
            continue
        if _TITLE_BLOCKLIST.match(title):
            drops.append(_audit_item(r, "quality_gate", "metadata or low-information title"))
            continue
        if should_skip_item(r):
            drops.append(_audit_item(r, "quality_gate", "low-information commentary or cover item"))
            continue
        if (r.section or "").lower() == "research" and len(abstract) < 30 and not high_quality:
            drops.append(_audit_item(r, "quality_gate", "thin abstract from non-protected source"))
            continue
        out.append(r)
    dropped = len(rows) - len(out)
    if dropped:
        logger.info("quality_gate: dropped %d low-quality candidates", dropped)
    return out, drops[:100]

SECTION_LABEL_PREFIX: dict[str, str] = {
    "research": "R",
    "industry": "I",
    "ai": "A",
    "regulatory": "G",
    "world": "W",
    "opportunities": "F",
    "events": "E",
}


def _section_enabled(section: str, settings: Settings | None = None) -> bool:
    """Return whether a source/digest section is enabled for this reader."""
    return section_enabled(settings or get_settings(), section)


# Type alias for the optional progress callback used by run_all().
# Stages emitted (in order): "ingest_start", "ingest_done", "dedupe_done",
# "rank_start", "rank_done", "summarize_start", "summarize_done",
# "render_done", "done".
ProgressCallback = Callable[[str, dict[str, Any]], None]


def _emit(cb: ProgressCallback | None, stage: str, payload: dict[str, Any]) -> None:
    """Best-effort progress emission; never raises."""
    if cb is None:
        return
    try:
        cb(stage, payload)
    except Exception as e:  # noqa: BLE001
        logger.warning("progress_callback failed at stage=%s: %s", stage, e)


def _deadline_sort_key(
    pair: tuple[ItemRow, float], as_of_date: date | None = None
) -> tuple[float, float]:
    """Order deadline picks by urgency, then score. Undated calls sort last."""
    row, score = pair
    if not hasattr(row, "metadata_json"):
        return (10_000.0, -float(score))
    raw = str((item_metadata(row) or {}).get("deadline") or "").strip()
    try:
        days = (date.fromisoformat(raw[:10]) - (as_of_date or user_local_date())).days
    except (ValueError, TypeError):
        days = 10_000
    return (float(days), -float(score))


def _limit_deadline_picks(
    picks: list[tuple[ItemRow, float]], mode: str, as_of_date: date | None = None
) -> list[tuple[ItemRow, float]]:
    """Keep the most urgent deadline picks for the requested reading depth.

    Never trims a deadline section to nothing: the most urgent item of each
    section is seated first (so "funding" and "events" both survive "Tired"),
    then the remaining budget goes to whatever closes soonest.
    """
    keep = DEADLINE_KEEP.get(mode)
    if keep is None or len(picks) <= keep:
        return picks
    by_urgency = sorted(picks, key=lambda pair: _deadline_sort_key(pair, as_of_date))
    reserved: list[tuple[ItemRow, float]] = []
    seen_sections: set[str] = set()
    for pair in by_urgency:
        section = pair[0].section or ""
        if section not in seen_sections:
            seen_sections.add(section)
            reserved.append(pair)
    reserved = reserved[:keep]
    reserved_keys = {_row_feature_key(row) for row, _score in reserved}
    fill = [
        pair for pair in by_urgency if _row_feature_key(pair[0]) not in reserved_keys
    ]
    return reserved + fill[: max(0, keep - len(reserved))]


def _best_per_other_section(
    ranked: list[tuple[ItemRow, float]],
) -> list[tuple[ItemRow, float]]:
    """Top-scored pick of each non-research reading section, kept in score order."""
    best: dict[str, tuple[ItemRow, float]] = {}
    for pair in ranked:
        section = pair[0].section or ""
        if section and section != "research" and section not in best:
            best[section] = pair
    return list(best.values())


def _restore_research_order(picked, ordered):
    """Preserve explicit selection priorities through balancing and truncation."""
    positions = {_row_feature_key(row): index for index, (row, _) in enumerate(ordered)
                 if (row.section or "") == "research"}
    research = iter(sorted(
        [pair for pair in picked if (pair[0].section or "") == "research"],
        key=lambda pair: positions.get(_row_feature_key(pair[0]), len(ordered)),
    ))
    return [next(research) if (row.section or "") == "research" else (row, score)
            for row, score in picked]


def apply_reading_mode(
    picked: list[tuple[ItemRow, float]], reading_mode: str, *, as_of_date: date | None = None,
    preserve_research_order: bool = False,
) -> list[tuple[ItemRow, float]]:
    """Limit an already-qualified slate to today's requested reading depth.

    This runs after normal relevance gates, section caps, source balancing, and
    exploration. It can remove lower-ranked picks but never adds a candidate or
    changes a score. ``full`` preserves the existing configured digest.

    Funding calls and events (``DEADLINE_SECTIONS``) are held out of the budget
    entirely — the reading mode is about how much *reading* the reader is up
    for, not about how many deadlines they are willing to miss.
    """
    mode = normalize_reading_mode(reading_mode)
    deadline_picks = [
        pair for pair in picked if (pair[0].section or "") in DEADLINE_SECTIONS
    ]
    reading_picks = [
        pair for pair in picked if (pair[0].section or "") not in DEADLINE_SECTIONS
    ]
    ranked = sorted(reading_picks, key=lambda pair: pair[1], reverse=True)
    if preserve_research_order:
        ranked = _restore_research_order(ranked, picked)

    def finish(selected):
        result = sorted(selected, key=lambda pair: pair[1], reverse=True)
        return _restore_research_order(result, picked) if preserve_research_order else result

    kept_deadline = _limit_deadline_picks(deadline_picks, mode, as_of_date)
    trimmed_deadline = len(kept_deadline) != len(deadline_picks)
    deadline_picks = kept_deadline
    if mode == "minimal":
        research = [pair for pair in ranked if (pair[0].section or "") == "research"]
        selected = research[:MINIMAL_RESEARCH_LIMIT] + _best_per_other_section(ranked)
        return finish(selected + deadline_picks)

    limit = READING_MODE_LIMITS[mode]
    if limit is None or len(reading_picks) <= limit:
        # Nothing was cut, so preserve the caller's ordering exactly.
        if not trimmed_deadline:
            return picked
        return finish(reading_picks + deadline_picks)
    # Scores are NOT comparable across sections: a research pick fuses to ~1.0
    # while a strong news pick tops out near 0.5. A plain global top-N therefore
    # kept only research and silently emptied every other section the reader had
    # enabled. Seat the best pick of each other section first (the same guarantee
    # ``minimal`` makes), then spend the remaining budget by score.
    reserved = _best_per_other_section(ranked)[:limit]
    reserved_keys = {_row_feature_key(row) for row, _score in reserved}
    remaining = limit - len(reserved)
    fill = [
        pair for pair in ranked if _row_feature_key(pair[0]) not in reserved_keys
    ][: max(0, remaining)]
    return finish(reserved + fill + deadline_picks)


def _interest_coverage_audit(snapshot: dict) -> list[dict]:
    """Report best-match attribution without inventing missing supply counts."""
    profile = snapshot.get("profile") or {}
    names = list(profile.get("canonical_facets") or {}) or list(profile.get("keywords") or [])
    rows = []
    for name in names:
        attributed = [candidate for candidate in snapshot.get("candidates", [])
                      if str(candidate.get("features", {}).get("primary_facet", "")).casefold() == name.casefold()]
        rejected = Counter(str(candidate.get("first_rejected_stage") or "selection budget")
                           for candidate in attributed if not candidate.get("selected"))
        queries = []
        searches = []
        for source in snapshot.get("source_health", []):
            for diagnostic in (source.get("diagnostics") or {}).get("queries", []):
                # An OR query can be acknowledged as shared work, but its total
                # must never become an individual interest's result count.
                if str(diagnostic.get("interest", diagnostic.get("query", ""))).casefold() == name.casefold():
                    status = ("not run" if diagnostic.get("attempted") is False else
                              "failed" if diagnostic.get("failure") else
                              "limited" if diagnostic.get("truncated") else "completed")
                    queries.append(status)
                    count = diagnostic.get("returned_count")
                    search = {"source": source.get("source") or "Source",
                              "query": str(diagnostic.get("query") or ""), "status": status,
                              "returned_count": count if status in {"completed", "limited"}
                              and type(count) is int and count >= 0 else None}
                    provider_warnings = diagnostic.get("warnings")
                    if isinstance(provider_warnings, dict):
                        labels = {"quotedphrasesnotfound": "Quoted phrase not found",
                                  "phrasesignored": "Ignored phrase"}
                        messages = [f"{labels[key]}: {message}" if key in labels else message
                                    for key, group in provider_warnings.items()
                                    if isinstance(group, list) for message in group
                                    if isinstance(message, str) and message.strip()]
                        if messages:
                            search["warnings"] = list(dict.fromkeys(messages))
                    searches.append(search)
        rows.append({"title": name, "candidates": len(attributed),
                     "eligible": sum(bool(candidate.get("eligible")) for candidate in attributed),
                     "queries": queries, "searches": searches, "rejections": dict(rejected),
                     "explanation": "Counts show scored papers attributed to this interest, not all retrieved papers. Unscored rejections and shared searches cannot establish an individual supply count."})
    return rows


def ingest_all(
    progress_callback: ProgressCallback | None = None,
    days: int = 2,
    section_settings: Settings | None = None,
    stats_out: list[IngestStats] | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> int:
    """Fetch all sources, dedupe + langdetect filter, upsert. Returns rows inserted.

    ``days`` is the look-back window passed to date-capable adapters so a usage
    gap can be backfilled (bounded by each API and the ranking recency window).
    """
    init_db()
    specs = _fetched_sources(section_settings)
    _emit(progress_callback, "ingest_start", {"sources": len(specs)})
    all_items: list[Item] = []
    stats: list[IngestStats] = []
    configured_research_families = {
        family
        for spec in specs
        if (getattr(spec, "section", "research") or "research") == "research"
        if (family := _research_source_family(spec))
    }
    personalized_sources = {
        str(spec.name) for spec in specs
        if bool(getattr(spec, "profile_driven", False))
        and (getattr(spec, "section", "research") or "research") == "research"
    }
    personalized_responded: set[str] = set()
    successful_research_families: set[str] = set()
    # Hand-kept lists ship with the app and always load, so they never count
    # as a provider that responded: only networked sources can keep a section.
    configured_deadline_sections = {
        str(getattr(spec, "section", "") or "")
        for spec in specs
        if str(getattr(spec, "section", "") or "") in {"opportunities", "events"}
        and getattr(spec, "kind", "") not in BUNDLED_SOURCE_KINDS
    }
    successful_deadline_sections: set[str] = set()
    nonempty_deadline_sections: set[str] = set()
    raw_research_items = 0

    groups: dict[str, list[tuple[int, Any]]] = {}
    for index, spec in enumerate(specs):
        groups.setdefault(_source_request_group(spec), []).append((index, spec))

    def _fetch_group(group: list[tuple[int, Any]]):
        results = []
        # Calls to the same upstream are deliberately sequential so bounded
        # concurrency does not become an accidental API rate-limit burst.
        for index, spec in group:
            if should_cancel is not None and should_cancel():
                raise BrewCancelled("Brew cancelled during source collection.")
            t0 = time.monotonic()
            source = None
            try:
                source = dispatch_source(spec)
                fetched = source.fetch(spec, days=days)
                duration_ms = int((time.monotonic() - t0) * 1000)
                logger.info(
                    "ingest %s: %d items (%dms)", spec.name, len(fetched), duration_ms
                )
                stat = IngestStats(
                    source=spec.name,
                    items=len(fetched),
                    ok=True,
                    duration_ms=duration_ms,
                )
            except Exception as exc:  # noqa: BLE001
                fetched = []
                duration_ms = int((time.monotonic() - t0) * 1000)
                logger.warning("ingest %s failed: %s", spec.name, exc)
                stat = IngestStats(
                    source=spec.name,
                    items=0,
                    ok=False,
                    error=f"{type(exc).__name__}: {exc}"[:200],
                    duration_ms=duration_ms,
                )
            diagnostics = getattr(source, "last_fetch_diagnostics", {})
            if isinstance(diagnostics, dict):
                stat.diagnostics = deepcopy(diagnostics)
            withdrawals = deepcopy(getattr(source, "last_fetch_withdrawals", []))
            results.append((index, spec, fetched, stat, withdrawals))
        return results

    fetched_by_index: dict[int, tuple[Any, list[Item], IngestStats, list[Item]]] = {}
    with ThreadPoolExecutor(max_workers=min(4, max(1, len(groups)))) as executor:
        futures = [executor.submit(_fetch_group, group) for group in groups.values()]
        for future in as_completed(futures):
            for index, spec, fetched, stat, withdrawals in future.result():
                fetched_by_index[index] = (spec, fetched, stat, withdrawals)

    # A request cancelled inside the final adapter can be wrapped as an ordinary
    # fetch error. Preserve cancellation before interpreting empty/failed supply.
    if should_cancel is not None and should_cancel():
        raise BrewCancelled("Brew cancelled during source collection.")

    # Restore configured order before dedupe. That keeps source precedence and
    # outputs deterministic even though independent providers fetched in parallel.
    withdrawn_notices = [notice for _, _, _, notices in fetched_by_index.values() for notice in notices]
    withdrawn_keys = {
        key for notice in withdrawn_notices
        if notice.section == "research" and notice.metadata.get("is_retracted") is True
        for key in candidate_identity_keys(notice, include_publication_links=False)
        if key.startswith(("doi:", "pmid:", "arxiv:", "url:"))
    }
    for index in range(len(specs)):
        spec, fetched, stat, withdrawals = fetched_by_index[index]
        if withdrawn_keys:
            live = [item for item in fetched if item.section != "research" or not withdrawn_keys.intersection(
                candidate_identity_keys(item, include_publication_links=False))]
            if len(live) != len(fetched):
                stat.diagnostics["withdrawn_items_excluded"] = len(fetched) - len(live)
            fetched = live
        if withdrawals:
            stat.diagnostics["withdrawals_observed"] = len(withdrawals)
        stats.append(stat)
        if stat.ok and str(spec.name) in personalized_sources:
            personalized_responded.add(str(spec.name))
        fetched = _route_calls(spec, fetched, section_settings)
        all_items.extend(fetched)
        section = str(getattr(spec, "section", "") or "")
        if (stat.ok and section in configured_deadline_sections
                and getattr(spec, "kind", "") not in BUNDLED_SOURCE_KINDS):
            successful_deadline_sections.add(section)
            if fetched:
                nonempty_deadline_sections.add(section)
        fetched_research = sum(
            1
            for item in fetched
            if (getattr(item, "section", "research") or "research") == "research"
        )
        raw_research_items += fetched_research
        family = _research_source_family(spec)
        if family and fetched_research:
            successful_research_families.add(family)

    if stats_out is not None:
        stats_out.extend(stats)
    if withdrawn_notices:
        # An observed withdrawal remains authoritative even if insufficient
        # live supply aborts publication. Notices never count as research supply.
        from .store import mark_research_withdrawn

        mark_research_withdrawn(withdrawn_notices)
    try:
        health.record(stats)
    except Exception as e:  # noqa: BLE001
        logger.warning("health.record failed: %s", e)

    empty_deadline_sections = sorted(
        successful_deadline_sections - nonempty_deadline_sections
    )
    for section in empty_deadline_sections:
        logger.info(
            "%s sources were healthy but returned no qualifying records",
            "Funding" if section == "opportunities" else "Events",
        )
    _emit(
        progress_callback,
        "ingest_done",
        {
            "sources": len(specs),
            "raw_items": len(all_items),
            "empty_deadline_sections": empty_deadline_sections,
        },
    )
    if not all_items:
        raise RuntimeError(
            "No items were retrieved from any configured source; brew stopped "
            "to avoid stale recommendations. Check network/source health and retry."
        )
    for section in sorted(configured_deadline_sections - successful_deadline_sections):
        label = "Funding" if section == "opportunities" else "Events"
        raise RuntimeError(
            f"{label} source coverage is degraded: every configured provider failed. "
            "Brew stopped so a partial slate does not replace the current digest. "
            "Check source health and retry."
        )
    if personalized_sources and not personalized_responded:
        raise RuntimeError(
            "Personalized research source coverage is degraded: every configured "
            "profile-driven research provider failed. Brew stopped so generic "
            "feeds do not replace the current personalized digest. "
            "Check source health and retry."
        )
    # A handful of results from one surviving aggregator is not a healthy
    # research scan. Require both adequate supply and two independent provider
    # families when the configured source list offers that redundancy. Optional
    # news/opportunity failures never trigger this gate. A setup with only one
    # research family must still stop if that family's research is unavailable.
    if configured_research_families:
        required_families = min(2, len(configured_research_families))
        minimum_research_supply = (
            max(10, min(int((section_settings or get_settings()).top_research), 15))
            if required_families == 2 else 1
        )
        if raw_research_items < minimum_research_supply or len(
            successful_research_families
        ) < required_families:
            families = ", ".join(sorted(successful_research_families)) or "none"
            raise RuntimeError(
                "Research source coverage is degraded: "
                f"received {raw_research_items} research items from {families}. "
                "Brew stopped so a partial slate does not replace the current digest. "
                "Check source health and retry."
            )
    deduped = dedupe_by_url(all_items)
    en_only = filter_english(deduped)
    retained = {id(item) for item in en_only}
    for stat in stats:
        source_rows = [item for item in deduped if getattr(item, 'source', None) == stat.source]
        stat.diagnostics['language_filter'] = {
            'input': len(source_rows),
            'dropped': sum(id(item) not in retained for item in source_rows),
        }
    logger.info(
        "ingest aggregate: %d raw -> %d deduped -> %d english",
        len(all_items),
        len(deduped),
        len(en_only),
    )
    _emit(
        progress_callback,
        "dedupe_done",
        {
            "raw_items": len(all_items),
            "deduped": len(deduped),
            "english": len(en_only),
            "language_dropped": len(deduped) - len(en_only),
        },
    )
    if not en_only:
        raise RuntimeError(
            "All retrieved items were removed during deduplication/language filtering; "
            "brew stopped to avoid stale recommendations."
        )
    if configured_research_families:
        english_research_items = sum(
            1
            for item in en_only
            if (getattr(item, "section", "research") or "research") == "research"
        )
        if english_research_items < minimum_research_supply:
            raise RuntimeError(
                "Research source coverage is degraded after deduplication: "
                f"only {english_research_items} distinct English research items remain. "
                "Brew stopped so a partial slate does not replace the current digest."
            )
    _fill_from_doi_indexes(en_only, specs, section_settings or get_settings())
    return upsert_items(en_only)


def _fill_from_doi_indexes(items: list[Item], specs: list[Any], settings: Settings) -> None:
    """With the reader's online-lookup opt-in, fill what journal feeds leave out.

    Feeds such as Science list a citation line where the abstract belongs, and no
    feed says whether a free copy exists. Only DOIs are sent, to OpenAlex and
    Crossref. A paper is asked about again after three days, so one indexed late
    is still filled. Best-effort: a failure leaves the feed's records as fetched.
    The website skips this because its shared collection has already done it.
    """
    if not getattr(settings, "publication_enrichment", False) or sys.platform == "emscripten":
        return
    feeds = {spec.name for spec in specs if getattr(spec, "kind", "") == "rss"}
    papers = [item for item in items if item.source in feeds and item.section == "research"]
    if not papers:
        return
    try:
        from sqlalchemy import select

        from .abstract_fill import doi_of, fill_missing_abstracts

        today = datetime.now(timezone.utc).date()
        recent: set[tuple[str, str]] = set()
        with session_scope() as session:
            stored = session.execute(select(ItemRow).where(
                ItemRow.source.in_(feeds), ItemRow.metadata_json.like('%"doi_lookup_on"%')))
            for row in stored.scalars():
                try:
                    age = (today - date.fromisoformat(str(item_metadata(row).get("doi_lookup_on")))).days
                except ValueError:
                    continue
                if 0 <= age < 3:
                    recent.add((row.source, row.external_id))
        papers = [item for item in papers if (item.source, item.external_id) not in recent]
        views = [{"title": item.title, "abstract": item.abstract, "url": item.url,
                  "external_id": item.external_id, "metadata": dict(item.metadata or {})} for item in papers]
        checked: set[str] = set()
        summary = fill_missing_abstracts(views, open_copies=True, deadline_seconds=30.0, checked=checked)
        for item, view in zip(papers, views, strict=True):
            if doi_of(view) in checked:
                view["metadata"]["doi_lookup_on"] = today.isoformat()
            item.abstract, item.metadata = view["abstract"], view["metadata"]
        logger.info("abstracts and open copies by DOI: %s", summary)
    except Exception as exc:  # noqa: BLE001
        logger.warning("abstract lookup by DOI skipped: %s", exc)


def _research_source_family(spec: Any) -> str | None:
    """Map redundant research adapters to independent provider families."""
    normalized = str(getattr(spec, "kind", "") or "").strip().lower()
    if normalized.startswith("openalex"):
        return "OpenAlex"
    if normalized == "pubmed":
        return "PubMed"
    if normalized == "biorxiv":
        return "bioRxiv/medRxiv"
    if normalized == "arxiv":
        return "arXiv"
    if normalized in {"rss", "events_rss"}:
        host = urlsplit(str(getattr(spec, "url", "") or "")).hostname
        return f"publisher:{host.lower()}" if host else None
    return None


def _fetched_sources(settings: Settings | None = None) -> list[Any]:
    """The sources a brew fetches, each in the section it fills."""
    return _reader_sources([
        spec
        for spec in (_call_section(spec, settings) for spec in load_sources())
        if spec is not None and _section_enabled(
            getattr(spec, "section", "research") or "research", settings
        )
    ], settings)


def _call_section(spec: Any, settings: Settings | None = None) -> Any:
    """Place a fellowship/award source in Events & Calls, else in funding.

    Returns None when neither section is on, so the source is not fetched.
    """
    if not getattr(spec, "calls", False):
        return spec
    for section in ("events", "opportunities"):
        if _section_enabled(section, settings):
            return spec if spec.section == section else spec.model_copy(update={"section": section})
    return None


def _route_calls(spec: Any, items: list[Item], settings: Settings | None = None) -> list[Item]:
    """Fellowships and awards are calls: list them in Events & Calls when it is on."""
    events_on = _section_enabled("events", settings)
    routed = []
    for item in items:
        metadata = getattr(item, "metadata", None)
        metadata = metadata if isinstance(metadata, dict) else {}
        is_call = getattr(item, "section", "") in {"opportunities", "events"} and metadata.get("record_type") != "event" and (
            bool(getattr(spec, "calls", False))
            or str(metadata.get("opportunity_type") or "").casefold().replace(" ", "_") in CALL_TYPES
        )
        if not is_call:
            routed.append(item)
            continue
        section = "events" if events_on else "opportunities"
        routed.append(item.model_copy(update={
            "section": section, "metadata": {**metadata, "record_type": "call"},
        }))
    return routed


# Source kinds read from files bundled with the app, with no network fetch.
BUNDLED_SOURCE_KINDS = frozenset({"curated_calls", "curated_events"})


def _reader_sources(specs: list[Any], settings: Settings | None = None) -> list[Any]:
    """Keep the funding and call sources that serve the reader's current country.

    Coverage gates then judge only these, so a reader in Germany is not told
    funding failed because a US-only service was down, and vice versa. The
    website (Pyodide) also leaves out ``local_only`` sources, whose terms allow
    personal use but not the public snapshot it would need to read them.
    """
    if sys.platform == "emscripten":
        specs = [spec for spec in specs if not getattr(spec, "local_only", False)]
    if not any(getattr(spec, "applicant_regions", None) for spec in specs):
        return specs
    from .opportunities import funding_regions, load_opportunity_profile, serves_reader

    try:
        country = load_opportunity_profile(
            (settings or get_settings()).opportunity_profile_path
        ).country
    except (OSError, ValueError):
        return specs
    regions = funding_regions(country)
    return [spec for spec in specs if serves_reader(getattr(spec, "applicant_regions", None), regions)]


def _source_request_group(spec: Any) -> str:
    """Group adapters that share an upstream provider/rate limit."""
    kind = str(getattr(spec, "kind", "") or "").strip().lower()
    if kind.startswith("openalex"):
        return "api:openalex"
    if kind == "pubmed":
        return "api:ncbi"
    if kind == "biorxiv":
        return "api:biorxiv"
    if kind == "arxiv":
        return "api:arxiv"
    if kind in {"rss", "events_rss"}:
        host = urlsplit(str(getattr(spec, "url", "") or "")).hostname or "unknown"
        return f"rss:{host.lower()}"
    return f"adapter:{kind or 'unknown'}"


_LEARNED_PROFILE_CAUSES = {
    "missing": "the file was missing",
    "stale_semantics_version": "feedback format update",
    "stale_reasons_signature": "feedback reasons changed",
    "stale_votes_signature": "ratings changed",
    "corrupt": "the file was unreadable",
    "incompatible_embedding": "embedding model changed",
    "feedback_unreadable": "saved feedback could not be read",
    "loader_unavailable": "the profile loader is not available",
    "recovery_error": "an unexpected recovery error",
}


def _learned_profile_audit(status: str, reason: str, **extra: Any) -> dict[str, Any]:
    """One ``learned_profile`` digest-audit payload (see ``_LearnedProfileRecovery``)."""
    cause = _LEARNED_PROFILE_CAUSES.get(reason, reason.replace("_", " "))
    if status == "ok":
        message = "Learned profile from your ratings is in use."
    elif status == "rebuilt":
        message = f"Learned profile rebuilt from your ratings ({cause})."
    elif status == "static":
        message = "No topic ratings yet: ranking uses your topics only."
    else:
        message = f"Learned profile unavailable ({cause}): static topics only."
    return {"status": status, "reason": reason, "message": message, **extra}


class _LearnedProfileRecovery:
    """Brew-scoped recovery of ``learned_profile.npz``; rebuilds at most once.

    The file is derived from votes, so a stale or broken one is rebuilt inside
    the user-started brew (reusing cached item vectors), never on page load.
    ``audit`` reports only what the ranking actually used: ``rebuilt`` requires
    a verified file that the profile loader then accepted.
    """

    def __init__(self, progress_callback: ProgressCallback | None, timings: dict[str, int]):
        self._progress = progress_callback
        self._timings = timings
        self.attempted = False
        self.result = None
        self.audit: dict[str, Any] = _learned_profile_audit("static", "no_topic_votes")

    def _rebuild(self, reason: str) -> None:
        from .votes import _rebuild_rocchio_profile

        self.attempted = True
        _emit(self._progress, "stage_start", {"name": "learned_profile"})
        logger.warning("learned profile rejected (%s); rebuilding from saved ratings", reason)
        result = _rebuild_rocchio_profile(keep_backup=True)
        self.result = result
        self._timings["learned_profile"] = result.duration_ms
        _emit(self._progress, "stage_done", {"name": "learned_profile", "duration_ms": result.duration_ms})
        details = {
            "duration_ms": result.duration_ms,
            "topic_votes": result.topic_votes,
            "vectors_total": result.vectors_total,
            "vectors_missing": result.vectors_missing,
        }
        if result.status == "written":
            logger.info(
                "learned profile rebuilt in %dms (%d topic votes, %s of %d vectors not cached)",
                result.duration_ms, result.topic_votes,
                "unknown" if result.vectors_missing is None else result.vectors_missing,
                result.vectors_total,
            )
            # Provisional until the loader accepts it (see ``confirm``).
            self.audit = _learned_profile_audit("rebuilt", reason, **details)
        elif result.status == "no_topic_votes":
            self.audit = _learned_profile_audit("static", "no_topic_votes")
        else:
            logger.warning("learned profile rebuild failed (%s): %s", result.failure, result.detail)
            self.audit = _learned_profile_audit(
                "unavailable", reason, failure=result.failure, **details)

    def prepare(self, vote_count: int) -> None:
        """Before scoring: validate the file and rebuild a repairable one once."""
        from .rank.profile import REBUILDABLE_LEARNED_PROFILE_REASONS, inspect_learned_profile

        if vote_count <= 0:
            return
        state = inspect_learned_profile()
        if state.usable:
            self.audit = _learned_profile_audit("ok", "current")
        elif state.reason == "no_topic_votes":
            self.audit = _learned_profile_audit("static", "no_topic_votes")
        elif state.reason in REBUILDABLE_LEARNED_PROFILE_REASONS:
            self._rebuild(state.reason)
        else:
            logger.warning("learned profile unavailable (%s): %s", state.reason, state.detail)
            self.audit = _learned_profile_audit("unavailable", state.reason or "corrupt")

    def confirm(self, profile_vec: Any, used: dict[str, Any]) -> Any:
        """After composition: report the loader's verdict; repair a dimension gap once."""
        from .rank.profile import append_learned_profile, inspect_learned_profile

        if "reason" not in used:
            return profile_vec  # a loader that does not report keeps prepare()'s verdict
        reason = used["reason"]
        status = self.audit["status"]
        if reason is None:
            if status != "rebuilt":
                self.audit = _learned_profile_audit("ok", "current")
            return profile_vec
        # This brew's rebuild found nothing to learn and wrote no file, so a
        # missing file is the expected static state, not a failure.
        nothing_to_learn = reason == "missing" and getattr(self.result, "status", None) == "no_topic_votes"
        if (reason == "no_topic_votes" or nothing_to_learn) and status != "unavailable":
            self.audit = _learned_profile_audit("static", "no_topic_votes")
            return profile_vec
        if reason == "incompatible_embedding" and not self.attempted and getattr(profile_vec, "ndim", 0) == 2:
            # Only the composed matrix knows the active dimension. The loader
            # returned the static matrix, so a verified vector can be appended.
            self._rebuild(reason)
            if self.audit["status"] != "rebuilt":
                return profile_vec
            state = inspect_learned_profile(expected_dim=int(profile_vec.shape[1]))
            if state.usable:
                return append_learned_profile(profile_vec, state.vector, state.vote_count)
            reason = state.reason or reason
        elif status == "unavailable":
            return profile_vec  # keep the more specific failure from prepare()
        extra = {k: v for k, v in self.audit.items() if k not in {"status", "reason", "message"}}
        self.audit = _learned_profile_audit("unavailable", str(reason), **extra)
        return profile_vec


def _catch_up_window(digest_id: str, backfill_days: int | None) -> int:
    """Look-back window (days) for ingest + ranking, widened after a usage gap.

    An explicit ``backfill_days`` wins. Otherwise the gap since the last digest
    of any kind (brewed or sent — so local/dry-run use counts too) sets the
    window to gap+1, floored at 2 and capped at ``max_backfill_days``. So after
    a week away the digest reaches back a week instead of only yesterday.

    The gap is counted in calendar days in the reader's timezone (see
    ``store.days_since_last_digest``): a gap of N calendar days gives N+1.
    """
    if backfill_days and backfill_days > 0:
        return backfill_days
    s = get_settings()
    cap = int(getattr(s, "max_backfill_days", 21))
    gap = days_since_last_digest(exclude_digest_id=digest_id)
    if gap < 0:
        return 2
    return max(2, min(gap + 1, cap))


def _research_ceiling_for_window(
    window_days: int, settings: Settings | None = None
) -> int:
    """Scale the research ceiling up on a catch-up run.

    After a gap, journals have accumulated a backlog of relevant papers, so the
    ceiling grows from ``top_research`` toward ``max_research_backlog`` roughly in
    proportion to the days being covered. Normal daily runs (window <= 2) are
    unchanged. News sections are NOT scaled — stale week-old news isn't wanted.
    """
    s = settings or get_settings()
    base = int(s.top_research)
    ceiling = int(getattr(s, "max_research_backlog", base))
    if window_days <= 2 or ceiling <= base:
        return base
    grown = base + base * (window_days - 2) // 2  # +~half the daily rate per extra day
    return max(base, min(grown, ceiling))


def _section_caps(
    research_ceiling: int | None = None, settings: Settings | None = None
) -> dict[str, int]:
    s = settings or get_settings()
    return {
        "research": s.top_research if research_ceiling is None else research_ceiling,
        "industry": s.top_industry if _section_enabled("industry", s) else 0,
        "ai": s.top_ai if _section_enabled("ai", s) else 0,
        "regulatory": s.top_regulatory if _section_enabled("regulatory", s) else 0,
        "world": s.top_world if _section_enabled("world", s) else 0,
        "opportunities": (
            s.top_opportunities if _section_enabled("opportunities", s) else 0
        ),
        "events": s.top_events if _section_enabled("events", s) else 0,
    }


def _dynamic_section_caps(
    scored: list[tuple[ItemRow, float]],
    features: ScoreFeatureMap,
    research_ceiling: int | None = None,
    settings: Settings | None = None,
) -> dict[str, int]:
    """Size each section to the day's supply of genuinely on-topic items.

    The cap for a section is the count of its candidates whose *topic relevance*
    (true profile cosine) clears ``min_topic_relevance``, clamped to [min_*,
    top_*]. This gates on relevance directly: off-topic-but-prestigious items
    (a high-impact paper outside the user's field) score low on topic cosine and
    are excluded outright rather than filling the section. A day with many
    on-topic items shows more; a quiet day shows fewer — never below the floor
    (digest is never empty) nor above the ceiling (cost/reading load bounded).

    Topic cosine is a stable absolute scale (a true unit cosine), so the bar is a
    fixed threshold rather than a per-run relative one. Falls back to the fused
    rank score only when a per-item topic snapshot is missing, and to fixed
    ``top_*`` caps when adaptive sizing is disabled.
    """
    s = settings or get_settings()
    maxima = _section_caps(research_ceiling=research_ceiling, settings=s)
    if not getattr(s, "adaptive_section_sizes", False):
        return maxima

    minima = {
        "research": int(getattr(s, "min_research", 0)),
        "industry": int(getattr(s, "min_industry", 0)),
        "ai": int(getattr(s, "min_ai", 0)),
        "regulatory": int(getattr(s, "min_regulatory", 0)),
        "world": int(getattr(s, "min_world", 0)),
        "opportunities": int(getattr(s, "min_opportunities", 0)),
        "events": int(getattr(s, "min_events", 0)),
    }
    topic_floor = float(getattr(s, "min_topic_relevance", 0.65))
    news_floor = float(getattr(s, "min_news_quality", 0.45))
    opportunity_floor = float(getattr(s, "min_opportunity_relevance", 0.58))

    # Count the items that clear each section's floor (research on topic cosine,
    # news on final confidence). Regulatory has no floor — it keeps its fixed cap.
    counts: dict[str, int] = {k: 0 for k in maxima}
    for row, fused in scored:
        section = row.section or ""
        feat = features.get(_row_feature_key(row), {})
        if section == "research":
            effective = dict(feat)
            effective.setdefault("topic_score", feat.get("confidence_score", fused))
            if _research_relevant(row, effective, topic_floor):
                counts[section] += 1
        elif section in ("industry", "world"):
            v = feat.get("confidence_score", fused)
            if v is not None and float(v) >= news_floor:
                counts[section] += 1
        elif section in ("opportunities", "events"):
            # Career/location fit can reorder qualified calls, but it must not
            # rescue a grant or event unrelated to the reader's research.
            v = feat.get("topic_score", fused)
            neg = float(feat.get("negative_interest_penalty", 0.0) or 0.0)
            if v is not None and float(v) - neg >= opportunity_floor:
                counts[section] += 1

    caps: dict[str, int] = {}
    for section, mx in maxima.items():
        # Regulatory and AI are exempt from the profile-relevance floors — FDA
        # actions and AI-tooling content are wanted whether or not they match the
        # biotech profile cosine — so they keep their fixed caps.
        if section in ("regulatory", "ai"):
            caps[section] = mx
        else:
            floor = min(minima.get(section, 0), mx)
            caps[section] = max(floor, min(mx, counts.get(section, 0)))
    return caps


def _apply_topic_alignment(scored, features, profile, settings, *, check_cancel=None):
    """Run the bounded local matcher before eligibility, preserving raw scores.

    An explicitly configured experimental reranker takes precedence. Failure
    propagates so an interrupted model pass cannot publish a partial digest.
    """
    if not getattr(settings, "semantic_matching", False) or getattr(settings, "contribution_reranker_path", ""):
        return scored
    from .rank.semantic_alignment import apply_topic_alignment

    return apply_topic_alignment(
        scored, features, profile, model_dir=getattr(settings, "semantic_model_dir", "") or None,
        check_cancel=check_cancel,
    )


def _research_relevant(row, feature, topic_floor, *, adaptive=True):
    """One eligibility rule shared by filtering and adaptive section counts."""
    match = feature.get("topic_alignment") or {}
    logit = match.get("logit")
    if not adaptive:
        return True
    topic = feature.get("topic_score")
    if topic is None:
        return True
    negative = float(feature.get("negative_interest_penalty", 0.0) or 0.0)
    # Quality selection still uses the original topic cosine. A strong joint
    # match may rescue only a borderline embedding miss, never a negative vote
    # preference or a low-quality-source floor.
    rescue = logit is not None and float(logit) >= 4.0 and negative == 0.0 and float(topic) >= topic_floor - .08
    # Publication reputation orders already relevant work. It cannot prove
    # personal topic fit, including when the optional model is disabled.
    return rescue or float(topic) - negative >= topic_floor


def _filter_off_topic(
    scored: list[tuple[ItemRow, float]],
    features: ScoreFeatureMap,
) -> list[tuple[ItemRow, float]]:
    """Hard-drop items that fall below their section's relevance/quality floor.

    Research is gated on topic relevance (``min_topic_relevance``, a true profile
    cosine — its abstracts cluster high). Industry/world are gated on final
    confidence (``min_news_quality``) instead, since news cosine is inherently
    lower; this is where opinion columns, paywalled "STAT+:" teasers and weak
    filler get removed so a section shrinks to what's worth reading rather than
    padding to the cap. Regulatory (FDA/EMA) is exempt — those are wanted
    regardless of how they score.

    The size cap alone only bounds the *count*; selection still fills slots by
    score, so without this gate an off-topic-but-high-prestige item could grab a
    slot it never earned. No-op when adaptive sizing is off or the relevant
    snapshot is missing (so a scoring fallback never silently empties a section).
    """
    s = get_settings()
    adaptive = bool(getattr(s, "adaptive_section_sizes", False))
    topic_floor = float(getattr(s, "min_topic_relevance", 0.65))
    news_floor = float(getattr(s, "min_news_quality", 0.45))
    opportunity_floor = float(getattr(s, "min_opportunity_relevance", 0.58))
    out: list[tuple[ItemRow, float]] = []
    for row, score in scored:
        section = row.section or ""
        feat = features.get(_row_feature_key(row), {})
        if section == "research":
            if not _research_relevant(row, feat, topic_floor, adaptive=adaptive):
                continue
        elif not adaptive:
            out.append((row, score))
            continue
        elif section in ("industry", "world"):
            c = feat.get("confidence_score")
            if c is not None and float(c) < news_floor:
                continue
        elif section in ("opportunities", "events"):
            # Subtract the negative-interest penalty here too. Research already
            # gates on (topic + venue credit - negative); opportunities gated on
            # the BARE cosine, so the reader's explicit negative interests
            # (clinical oncology, neurodegenerative pathology, clinical trial
            # outcomes) never applied to funding calls. Measured over 81 live
            # opportunities, that asymmetry passed 16 items where the symmetric
            # rule passes 7 -- the nine it removes are ultra-rare cancers, a
            # Type 1 Diabetes repository, GREGoRi clinical trials, childhood
            # cancers and Duchenne, none of them the reader's field.
            topic = feat.get("topic_score")
            neg = float(feat.get("negative_interest_penalty", 0.0) or 0.0)
            if topic is not None and float(topic) - neg < opportunity_floor:
                continue
        out.append((row, score))
    return out


def _filter_actionable_opportunities(
    scored: list[tuple[ItemRow, float]],
    opportunity_profile,
) -> list[tuple[ItemRow, float]]:
    """Drop explicitly closed, late, type-mismatched, or ineligible records."""
    if opportunity_profile is None:
        return scored
    out: list[tuple[ItemRow, float]] = []
    for row, score in scored:
        if (row.section or "") not in {"opportunities", "events"}:
            out.append((row, score))
            continue
        metadata = item_metadata(row)
        if (row.section or "") == "events" and not metadata.get("record_type"):
            metadata = {**metadata, "record_type": "event"}
        assessment = assess_opportunity(
            metadata,
            opportunity_profile,
            today=user_local_date(),
        )
        if assessment.actionable:
            out.append((row, score))
        else:
            logger.info(
                "opportunity gate: dropped item_id=%s (%s)",
                getattr(row, "id", "?"),
                assessment.reason,
            )
    return out


def _apply_opportunity_profile_relevance(
    scored: list[tuple[ItemRow, float]],
    features: ScoreFeatureMap,
    opportunity_profile,
) -> list[tuple[ItemRow, float]]:
    """Add a small section-local relevance signal from the private profile text."""
    if opportunity_profile is None:
        return scored
    indices = [
        index
        for index, (row, _score) in enumerate(scored)
        if (row.section or "") in {"opportunities", "events"}
    ]
    if not indices:
        return scored
    try:
        import numpy as np

        from .rank.embed import embed_texts
        from .rank.embedding_cache import embed_item_rows

        rows = [scored[index][0] for index in indices]
        context = " ".join(
            part
            for part in (
                opportunity_profile.career_stage,
                opportunity_profile.institution_type,
                opportunity_profile.country,
                opportunity_profile.applicant_role,
                " ".join(opportunity_profile.opportunity_types),
                " ".join(opportunity_profile.event_types),
                " ".join(opportunity_profile.event_regions),
                " ".join(opportunity_profile.event_formats),
            )
            if part
        )
        query = embed_texts([context], is_query=True)
        vectors = embed_item_rows(rows)
        if query.size == 0 or vectors.shape[0] != len(rows):
            return scored
        q = query[0] / (np.linalg.norm(query[0]) + 1e-9)
        normalized = vectors / (np.linalg.norm(vectors, axis=1, keepdims=True) + 1e-9)
        similarities = normalized @ q
        adjusted = list(scored)
        for index, similarity in zip(indices, similarities, strict=True):
            row, score = adjusted[index]
            similarity = max(0.0, min(1.0, float(similarity)))
            features.setdefault(_row_feature_key(row), {})[
                "opportunity_profile_score"
            ] = similarity
            # Section-local ordering nudge: enough to break close calls using
            # career/context fit, too small to rescue a weak semantic match.
            adjusted[index] = (row, min(1.0, float(score) + 0.10 * similarity))
        return adjusted
    except Exception as exc:  # noqa: BLE001
        logger.warning("opportunity profile relevance failed: %s", exc)
        return scored


def _apply_topic_selection_preferences(
    scored: list[tuple[ItemRow, float]],
    features: ScoreFeatureMap,
    *,
    digest_id: str,
) -> list[tuple[ItemRow, float]]:
    """Reorder qualified research candidates by small topic/coverage preferences.

    The returned tuples retain their original scores.  This matters: priority and
    coverage influence which otherwise-qualified paper is considered first, but
    never change relevance, low-impact eligibility, or final-score cutoffs.  At
    most the strongest candidate for an absent facet receives the coverage bonus;
    there are no reserved slots or daily quotas.
    """
    if not scored:
        return scored
    settings = get_settings()
    topic_floor = float(getattr(settings, "min_topic_relevance", 0.65))
    coverage_scale = float(getattr(settings, "topic_coverage_bonus_scale", 0.03))
    history = recent_viewed_facet_dates(
        before_digest_id=digest_id,
        days=7,
        min_primary_facet_score=topic_floor,
    )
    now = datetime.now(timezone.utc)

    qualified_by_facet: dict[str, tuple[int, float]] = {}
    ordering_bonus: dict[int, float] = {}
    for idx, (row, score) in enumerate(scored):
        if (row.section or "") != "research":
            continue
        feat = features.get(_row_feature_key(row), {})
        facet = str(feat.get("primary_facet", "") or "").strip()
        facet_score = float(feat.get("primary_facet_score", 0.0) or 0.0)
        if not facet or facet_score < topic_floor:
            continue
        priority_bonus = float(feat.get("topic_priority_bonus", 0.0) or 0.0)
        ordering_bonus[idx] = priority_bonus
        key = facet.casefold()
        current = qualified_by_facet.get(key)
        if current is None or float(score) > current[1]:
            qualified_by_facet[key] = (idx, float(score))

    # Do not infer missingness without any viewed history. Existing topic
    # priority still works, while coverage starts only after a real digest view.
    if history and coverage_scale > 0.0:
        for facet, (idx, _score) in qualified_by_facet.items():
            feat = features.get(_row_feature_key(scored[idx][0]), {})
            priority = float(feat.get("topic_priority", 0.0) or 0.0)
            last_seen = history.get(facet)
            if last_seen is None:
                absence_fraction = 1.0
            else:
                # Defensive normalization for custom stores/test doubles. The
                # built-in store normalizes SQLite timestamps to UTC as well.
                if last_seen.tzinfo is None:
                    last_seen = last_seen.replace(tzinfo=timezone.utc)
                age_days = max(0.0, (now - last_seen).total_seconds() / 86400.0)
                absence_fraction = min(1.0, age_days / 7.0)
            coverage_bonus = coverage_scale * priority * absence_fraction
            if coverage_bonus:
                ordering_bonus[idx] = ordering_bonus.get(idx, 0.0) + coverage_bonus
                feat["topic_coverage_bonus"] = round(coverage_bonus, 4)

    # A generic retrieval model can miss specialized terminology. Disagreement
    # lowers priority modestly; it never proves an otherwise-related paper is
    # out of scope. Incomplete text cannot support even this negative nudge.
    for idx, (row, _score) in enumerate(scored):
        if (row.section or "") != "research":
            continue
        feat = features.get(_row_feature_key(row), {})
        match = feat.get("topic_alignment") or {}
        if match.get("complete") is True and float(match.get("logit", 0.0)) < -9.5:
            ordering_bonus[idx] = ordering_bonus.get(idx, 0.0) - .06

    for idx, bonus in ordering_bonus.items():
        feat = features.get(_row_feature_key(scored[idx][0]), {})
        feat["selection_order_bonus"] = round(bonus, 4)
    return [
        pair
        for _idx, pair in sorted(
            enumerate(scored),
            key=lambda entry: float(entry[1][1]) + ordering_bonus.get(entry[0], 0.0),
            reverse=True,
        )
    ]


def _apply_semantic_reranking(scored, features, profile, settings):
    artifact = getattr(settings, 'contribution_reranker_path', '')
    model_dir = getattr(settings, 'contribution_encoder_dir', '')
    weight = float(getattr(settings, 'contribution_reranker_weight', .7))
    if (not artifact and not model_dir) or weight == 0:
        return scored
    if not artifact or not model_dir:
        raise ValueError('Contribution reranking requires both local paths')
    from .rank.semantic_rerank import LocalContributionReranker

    # A configured-model failure aborts this brew before replacing its digest.
    return LocalContributionReranker(artifact, model_dir, profile).rerank(
        scored, features, weight=weight,
    )


def _apply_contribution_ordering(scored, features, profile, settings):
    strength = float(getattr(settings, "contribution_order_strength", 0.0))
    if strength == 0.0:
        return scored
    from .rank.contribution import rerank_contributions

    return rerank_contributions(
        scored, features, getattr(profile, "canonical_facets", {}), strength=strength,
    )


def _with_publication_versions(row: ItemRow, payload: dict[str, Any]) -> dict[str, Any]:
    """Record the survivor's other publication versions with this digest entry.

    Digest features are digest-scoped, so the link reaches the reader without
    rewriting either version's stored item row.
    """
    links = publication_version_links(row)
    if links:
        payload["publication_versions"] = links
    return payload


def _annotate_research_evidence(picked, features):
    from .rank.article_evidence import assess_article_evidence
    from .rank.contribution_claims import contribution_claims

    for row, _score in picked:
        if row.section != 'research':
            continue
        feature = features.setdefault(_row_feature_key(row), {})
        feature['contribution_claims'] = contribution_claims(row.abstract or '')
        feature['article_evidence'] = assess_article_evidence(row.title or '', row.abstract or '')


def _assign_labels(
    picked: list[tuple[ItemRow, float]],
) -> list[tuple[ItemRow, float, str]]:
    """Assign R1..Rn / I1..In / G1..Gn / W1..Wn within each section, in score order."""
    counters: dict[str, int] = {}
    out: list[tuple[ItemRow, float, str]] = []
    for row, score in picked:
        prefix = SECTION_LABEL_PREFIX.get(row.section or "", "X")
        counters[prefix] = counters.get(prefix, 0) + 1
        label = f"{prefix}{counters[prefix]}"
        row.item_label = label
        out.append((row, score, label))
    return out


def _selection_reason(row: ItemRow, features: dict[str, Any]) -> str:
    bucket = str(features.get("source_bucket") or source_bucket(row))
    if row.section == "research":
        if bucket == "published_journal":
            return "protected published-journal slot"
        if bucket == "published_database":
            return "published-paper database slot"
        if bucket == "arxiv_cs":
            return "capped arXiv CS slot"
        if bucket in {"arxiv_other", "bio_med_preprint", "preprint_other"}:
            return "capped preprint slot"
        if bucket == "aggregator":
            return "capped aggregator slot"
    return "score-ranked slot"


def _build_reading_mode_overflow_audit(
    pre_mode: list[tuple[ItemRow, float]],
    shown: list[tuple[ItemRow, float]],
    features: ScoreFeatureMap,
) -> list[dict[str, Any]]:
    """Qualified picks trimmed ONLY by today's reading mode, best first.

    These items cleared every relevance/quality gate and won a section slot —
    the reader's chosen serving size is the sole reason they are not in the
    digest. Persisted so the web UI can show "N more qualified picks" and offer
    to pin them for one more evaluation tomorrow (``carryover_items``).
    """
    shown_keys = {_row_feature_key(row) for row, _score in shown}
    overflow = []
    for row, score in sorted(pre_mode, key=lambda pair: pair[1], reverse=True):
        if _row_feature_key(row) in shown_keys:
            continue
        feat = features.get(_row_feature_key(row), {})
        overflow.append(
            {
                "item_id": int(row.id) if isinstance(row.id, int) else None,
                "section": row.section or "",
                "source": row.source or "",
                "title": row.title or "",
                "url": row.url or "",
                "score": round(float(score), 4),
                "topic_score": round(
                    float(feat.get("topic_score", score) or 0.0), 4
                ),
            }
        )
    return overflow


def _build_top_journal_audit(
    scored: list[tuple[ItemRow, float]],
    picked: list[tuple[ItemRow, float]],
    score_features: dict[int, dict[str, Any]],
    cap: int = 20,
) -> list[dict[str, Any]]:
    selected_ids = {_row_feature_key(row) for row, _score in picked}
    missed: list[dict[str, Any]] = []
    for row, score in scored:
        if row.section != "research" or not is_high_quality_journal_source(row):
            continue
        key = _row_feature_key(row)
        if key in selected_ids:
            continue
        features = score_features.get(key, {})
        missed.append(
            {
                "item_id": int(row.id) if isinstance(row.id, int) else None,
                "title": row.title or "",
                "source": row.source or "",
                "url": row.url or "",
                "score": round(float(score), 4),
                "topic_score": round(float(features.get("topic_score", score) or 0.0), 4),
                "source_bucket": features.get("source_bucket") or source_bucket(row),
                "reason": (
                    "below the final cutoff after topic fit, diversity caps, "
                    "and feedback penalties"
                ),
            }
        )
        if len(missed) >= cap:
            break
    return missed


def _score_items_for_pipeline(
    items: list[ItemRow],
    profile_vec,
    downweight: list[str],
    attribution=None,
) -> tuple[list[tuple[ItemRow, float]], dict[int, dict[str, Any]]]:
    """Score with feature snapshots, falling back for tests that monkeypatch score_items."""
    try:
        reason_penalties = votes_mod.reason_penalty_map(items)
    except TypeError:
        reason_penalties = votes_mod.reason_penalty_map()
    if score_items is not _ORIGINAL_SCORE_ITEMS:
        scored = score_items(
            items,
            profile_vec,
            downweight,
            reason_penalty_map=reason_penalties,
        )
        features = {
            _row_feature_key(row): {
                "topic_score": float(score),
                "learned_score": 0.0,
                "final_score": float(score),
                "rank_score": float(score),
                "confidence_score": float(score),
                "reason_penalty": 0.0,
                "source_bucket": source_bucket(row),
                "scoring_mode": "legacy",
            }
            for row, score in scored
        }
        return scored, features
    return score_items_with_features(
        items,
        profile_vec,
        downweight,
        reason_penalty_map=reason_penalties,
        attribution=attribution,
        prepare_quality=_prepare_ranking_enrichment,
    )


def _prepare_ranking_enrichment(items, topic_scores) -> None:
    """Resolve venue evidence for potentially eligible research before scoring."""
    settings = get_settings()
    if not (getattr(settings, "citation_enrichment", False)
            or getattr(settings, "publication_enrichment", False)):
        return
    # A venue discovered by lookup can receive the strongest existing credit.
    # Keep borderline candidates until that evidence is resolved, while avoiding
    # provider calls for work that could not clear the topic gate even then.
    max_credit = float(settings.venue_relevance_credit) * (1.0 - LOW_RESEARCH_PRESTIGE)
    floor = float(settings.min_topic_relevance) - max_credit
    candidates = [row for row, topic in zip(items, topic_scores, strict=True)
                  if (row.section or "") == "research"
                  and (not settings.adaptive_section_sizes or float(topic) >= floor)]
    if getattr(settings, "publication_enrichment", False):
        from .publication_enrichment import enrich_publications
        from .store import persist_publication_metadata

        candidate_ids = {id(row) for row in candidates}
        prioritized = [row for row, _ in sorted(
            zip(items, topic_scores, strict=True), key=lambda pair: float(pair[1]), reverse=True
        ) if id(row) in candidate_ids]
        previous = {id(row): row.metadata_json for row in prioritized}
        diagnostics = enrich_publications(prioritized, settings=settings)
        changed = [row for row in prioritized if row.metadata_json != previous[id(row)]]
        if changed:
            persist_publication_metadata(changed)
        logger.info("publication metadata: %s", diagnostics)
    if not getattr(settings, "citation_enrichment", False):
        return
    try:
        from .rank.enrich import prepare_enrichment
        prepare_enrichment(candidates, settings=settings)
    except Exception as exc:  # noqa: BLE001
        logger.warning("venue evidence preparation failed: %s", exc)


def _should_write_digest(digest_id: str) -> bool:
    """Return True if `write_digest` should be called for this digest_id.

    Avoids clobbering an existing `sent_at` via SQLAlchemy `merge`. If the
    row already exists and was already sent, we skip the write entirely.
    Otherwise (missing row, or row exists but not yet sent) we proceed.
    """
    with session_scope() as s:
        row = s.get(DigestRow, digest_id)
        if row is None:
            return True
        return row.sent_at is None


def run_all(
    dry_run: bool = False,
    backfill_days: int | None = None,
    progress_callback: ProgressCallback | None = None,
    reading_mode: str = "full",
    should_cancel: Callable[[], bool] | None = None,
) -> str:
    """Run ingest + rank + summarize + render + send. Returns the digest id.

    ``backfill_days`` widens the recency window used for ranking. When omitted,
    the window is set automatically: if the last digest was N days ago,
    ``days = N + 1`` (capped by ``max_backfill_days``), so recent content is
    not missed.
    Pass an explicit value to override.

    ``reading_mode`` changes only the size of the final qualified slate:
    ``full`` keeps the configured section limits, ``usual`` keeps the best 15,
    and ``minimal`` keeps up to 5 research picks plus the best pick from every
    other non-empty section.
    """
    reading_mode = normalize_reading_mode(reading_mode)
    timings: dict[str, int] = {}
    starts: dict[str, float] = {}

    def check_cancel() -> None:
        # Only called before publication. Running fetch/encoder calls finish
        # normally; cancellation never interrupts the atomic publication.
        if should_cancel is not None and should_cancel():
            raise BrewCancelled("Brew cancelled before publication; the saved digest is unchanged.")

    def stage_start(name: str) -> None:
        starts[name] = time.monotonic()
        _emit(progress_callback, "stage_start", {"name": name})

    def stage_done(name: str) -> None:
        elapsed = max(0, int((time.monotonic() - starts[name]) * 1000))
        timings[name] = elapsed
        logger.info("brew stage %s: %dms", name, elapsed)
        _emit(progress_callback, "stage_done", {"name": name, "duration_ms": elapsed})

    check_cancel()
    init_db()

    # Idempotency check: if today's digest has already been sent and this is
    # not a dry-run, skip everything (no re-ingest, no re-render, no resend).
    # Dry-runs are always allowed to proceed so the user can preview.
    digest_id = _digest_id()
    if not dry_run:
        with session_scope() as s:
            existing = s.get(DigestRow, digest_id)
            if existing is not None and existing.sent_at is not None:
                logger.info(
                    "digest %s already sent at %s; skipping resend",
                    digest_id,
                    existing.sent_at,
                )
                return digest_id

    # Keep section choices coherent for the entire brew even if the reader
    # saves Settings in another browser tab while this run is in progress.
    section_settings = deepcopy(get_settings())
    profile = deepcopy(load_profile())
    opportunity_profile = None
    if _section_enabled("opportunities", section_settings) or _section_enabled(
        "events", section_settings
    ):
        opportunity_profile = load_opportunity_profile(
            section_settings.opportunity_profile_path
        )

    # Widen the look-back once, after any usage gap, and use it for BOTH the
    # ingest fetch window (so the backlog is actually retrieved) and the ranking
    # recency window below.
    # `window_days` measures the GAP since the last digest and drives catch-up
    # behaviour (a larger research section, the backlog briefing). `pool_days` is
    # how far back candidates are gathered, which is at least `min_window_days`
    # because feeds lag: on the live DB, 2270 recently-fetched research items
    # carried a publication date older than a 2-day window versus 1325 inside it,
    # so most of what was ingested could never be ranked.
    window_days = _catch_up_window(digest_id, backfill_days)
    pool_days = max(window_days, int(getattr(get_settings(), "min_window_days", 4)))
    if backfill_days and backfill_days > 0:
        pool_days = window_days
    if window_days > 2:
        logger.info("catch-up: widening window to %d days after usage gap", window_days)
    if pool_days != window_days:
        logger.info(
            "candidate pool reaches back %d days (catch-up window %d)",
            pool_days,
            window_days,
        )
    ingest_stats: list[IngestStats] = []
    stage_start("ingestion")
    inserted = ingest_all(
        progress_callback=progress_callback,
        days=pool_days,
        section_settings=section_settings,
        stats_out=ingest_stats,
        **({"should_cancel": should_cancel} if should_cancel is not None else {}),
    )
    logger.info("upserted %d new items", inserted)
    stage_done("ingestion")
    check_cancel()
    stage_start("calibration")

    # NOTE: there is no model to retrain. The ranker reads the vote table
    # directly at scoring time, so feedback applies at the next brew with no
    # training step. The block that used to live here gated a "retrain" on
    # `lr_ranker.npz`'s mtime — a file nothing writes any more, so the check was
    # permanently true and refit the calibrator on EVERY brew, defeating the
    # 7-day staleness gate immediately below.
    # Refit the score→probability calibrator when stale (> 7 days) so display
    # confidence tracks recent feedback. (The brew's low-impact floor is fixed on
    # raw topic scores and does not read this fit; see config.Settings.)
    try:
        from pathlib import Path as _Path

        from .rank.calibrate import fit_calibrator as _fit_calib

        from .rank.calibrate import load_calibrator as _load_calib

        _calib_path = _Path(get_settings().db_path).parent / "calibrator.json"
        # Refit when the fit is old OR unusable. A RANKER_VERSION bump makes the
        # persisted calibrator stale-by-policy, so `load_calibrator` returns None
        # while the file itself is recent — without this check the digest would
        # run uncalibrated until the file happened to age out.
        _calib_stale = (
            not _calib_path.exists()
            or (time.time() - _calib_path.stat().st_mtime) / 86400 > 7
            or _load_calib() is None
        )
        if _calib_stale and _fit_calib() is not None:
            logger.info("auto-fit score calibrator")
    except Exception as _e:  # noqa: BLE001
        logger.warning("calibrator auto-fit check failed: %s", _e)
    stage_done("calibration")
    check_cancel()

    from .rank.snapshot import build_ranking_snapshot, capture_selection_facts
    from .store import feedback_state

    feedback_before = feedback_state()
    decision_at = datetime.now(timezone.utc)
    decision_local_date = user_local_date()
    run_id = uuid.uuid4().hex

    # Use Rocchio-blended profile when available; fall back to static profile matrix.
    _vote_count_now = 0
    try:
        from .votes import signed_vote_count as _vc_now
        _vote_count_now = _vc_now()
    except Exception:  # noqa: BLE001
        pass
    learned_recovery = _LearnedProfileRecovery(progress_callback, timings)
    if _build_profile_with_rocchio is not None:
        try:
            learned_recovery.prepare(_vote_count_now)
        except Exception as _e:  # noqa: BLE001 - never block a brew on a derived file
            logger.warning("learned profile recovery failed: %s", _e)
            learned_recovery.audit = _learned_profile_audit("unavailable", "recovery_error")
        check_cancel()
    elif _vote_count_now > 0:
        learned_recovery.audit = _learned_profile_audit("unavailable", "loader_unavailable")
    stage_start("profile_encoding")
    # Leading static rows of profile_vec; the rest is the learned direction.
    # The snapshot records it so an offline first-use replay can drop the latter.
    profile_static_rows: int | None = None
    if _build_profile_with_rocchio is not None:
        _learned_used: dict[str, Any] = {}
        try:
            profile_vec = _build_profile_with_rocchio(
                profile, vote_count=_vote_count_now, state_out=_learned_used)
            profile_vec = learned_recovery.confirm(profile_vec, _learned_used)
            profile_static_rows = _learned_used.get("static_rows")
        except Exception as _e:  # noqa: BLE001
            logger.warning("Rocchio blend failed, using static profile: %s", _e)
            profile_vec = build_profile_matrix(profile)
            profile_static_rows = len(profile_vec)
            if _vote_count_now > 0:
                learned_recovery.audit = _learned_profile_audit("unavailable", "recovery_error")
    else:
        profile_vec = build_profile_matrix(profile)
        profile_static_rows = len(profile_vec)
    logger.info("ranker: profile_rows=%d votes=%d", len(profile_vec), _vote_count_now)
    stage_done("profile_encoding")
    check_cancel()

    stage_start("deduplication")
    days = pool_days
    # Do not score disabled sections from older stored rows. The zero selection
    # caps below are a second line of defence against them reaching the digest.
    recent_raw = [
        row
        for row in recent_items(days=days)
        if _section_enabled(
            (getattr(row, "section", "") or "").lower(), section_settings
        )
    ]
    # "Save for tomorrow": qualified picks the reader pinned after a reading-mode
    # trim get ONE more full evaluation alongside the fresh pool — their
    # publication date has usually left the candidate window, so without this
    # they would never be seen again. Consumed after the digest is written.
    carryover_ids_evaluated: set[int] = set()
    try:
        # Withhold pins made from THIS digest so a same-day re-brew leaves them
        # for the next real one.
        _carryover = carryover_item_rows(exclude_digest_id=digest_id)
        if _carryover:
            _have = {int(r.id) for r in recent_raw if r.id is not None}
            _extra = [
                r
                for r in _carryover
                if r.id is not None
                and int(r.id) not in _have
                and _section_enabled(
                    (getattr(r, "section", "") or "").lower(), section_settings
                )
            ]
            # Only consume a pin that actually entered the candidate pool —
            # either injected here, or already present in the fresh window. A pin
            # whose section the reader has since switched off stays pinned.
            carryover_ids_evaluated = {int(r.id) for r in _extra} | {
                int(r.id)
                for r in _carryover
                if r.id is not None and int(r.id) in _have
            }
            if _extra:
                recent_raw = recent_raw + _extra
                logger.info(
                    "carryover: re-evaluating %d saved-for-tomorrow items",
                    len(_extra),
                )
    except Exception as _e:  # noqa: BLE001
        logger.warning("carryover injection failed: %s", _e)
    from .store import exclude_publication_companions

    after_reviewed = exclude_reviewed_items(exclude_publication_companions(recent_raw))
    after_shown = exclude_previously_shown(after_reviewed, exclude_digest_id=digest_id)
    # Manual "I already know this" flags win over every re-surfacing rule above,
    # including the standing funding/events shortlist that never hides an active
    # call merely because it was shown before.
    after_shown = exclude_known_items(after_shown)
    deduped_candidates = dedupe_ranking_candidates(after_shown)   # within-set dedupe FIRST
    # Cross-day content dedupe: drop items re-surfaced from a recent digest.
    try:
        from .rank.near_dup import exclude_recent_near_duplicates

        items, near_dup_drops = exclude_recent_near_duplicates(
            deduped_candidates, exclude_digest_id=digest_id,
        )
    except Exception as _e:  # noqa: BLE001
        logger.warning("cross-day near-dup suppression failed: %s", _e)
        items, near_dup_drops = deduped_candidates, []
    after_cross_day = list(items)
    quality_rows, quality_drops = _quality_gate(items)      # then gate
    items = quality_rows
    stage_done("deduplication")
    check_cancel()
    funnel_audit = {
        "ranker_version": RANKER_VERSION,
        "language_filter_drops": sum(
            int(stat.diagnostics.get('language_filter', {}).get('dropped', 0)) for stat in ingest_stats
        ),
        "window_days": days,
        "recent_items": len(recent_raw),
        "recent_research_items": sum(
            1 for row in recent_raw if (row.section or "") == "research"
        ),
        "after_reviewed_filter": len(after_reviewed),
        "after_previously_shown_filter": len(after_shown),
        "after_cross_source_dedupe": len(deduped_candidates),
        "after_cross_day_near_dup": len(deduped_candidates) - len(near_dup_drops),
        "cross_day_near_dup_drops": near_dup_drops[:100],
        "after_quality_gate": len(items),
        "quality_gate_drops": quality_drops,
    }
    logger.info(
        "ranking %d recent items after quality gate (%d before, window=%d days)",
        len(items),
        # `quality_drops` is capped for the audit payload, so it cannot stand in
        # for the pre-gate count.
        len(deduped_candidates) - len(near_dup_drops),
        days,
    )
    _emit(progress_callback, "rank_start", {"candidates": len(items)})
    stage_start("ranking")
    try:
        from .rank.profile import build_attribution_context

        _attribution_ctx = build_attribution_context(profile)
    except Exception as _e:  # noqa: BLE001
        logger.warning("attribution context build failed: %s", _e)
        _attribution_ctx = None
    scored, score_features = _score_items_for_pipeline(
        items, profile_vec, profile.downweight, attribution=_attribution_ctx
    )
    # A bounded lookup can reveal commentary/retraction after initial gating.
    # Recheck before selection so new evidence cannot occupy a research slot.
    if getattr(section_settings, "publication_enrichment", False):
        verified_rows, publication_drops = _quality_gate([row for row, _ in scored])
        verified_ids = {id(row) for row in verified_rows}
        scored = [(row, score) for row, score in scored if id(row) in verified_ids]
        if publication_drops:
            funnel_audit["publication_metadata_drops"] = publication_drops
    scored = _apply_opportunity_profile_relevance(
        scored, score_features, opportunity_profile
    )

    # Apply negative-interest penalty when the profile has configured negative interests
    if _build_neg_centroid is not None:
        try:
            import numpy as np

            from .rank.embedding_cache import embed_item_rows as _embed_rows
            _neg_vecs = _embed_rows([row for row, _ in scored])

            _neg_scale = 1.0
            _neg_settings = section_settings
            # DISCRIMINATIVE penalty: penalize by how much an item is CLOSER to a
            # negative topic than to the reader's own profile (neg − topic). An
            # absolute similarity threshold cannot work here — bge-small scores
            # both the reader's field and off-field biomedical content ~0.6 against
            # the negative phrases, so any cut taxes everything or nothing. The
            # relative signal separates them cleanly (clinical/epi/GWAS are
            # neg-dominant; materials/design are profile-dominant).
            _neg_margin = float(getattr(_neg_settings, "negative_interest_margin", 0.0))
            _neg_w = float(getattr(_neg_settings, "negative_interest_weight", 0.80))
            # Per-item topic relevance (true profile cosine) captured at scoring.
            _neg_topic = np.array(
                [
                    float(score_features.get(_row_feature_key(row), {}).get("topic_score", 0.0) or 0.0)
                    for row, _ in scored
                ],
                dtype=np.float32,
            )

            # Try per-axis penalty (max similarity to any individual negative interest)
            _neg_sims = None
            try:
                from .rank.profile import build_negative_vectors
                _neg_axes = build_negative_vectors(profile)  # list of individual vectors
            except ImportError:
                _neg_axes = None

            if _neg_axes is not None and len(_neg_axes) > 0:
                from .rank.profile import (
                    get_negative_interest_weights,
                    negative_interest_penalties,
                )

                # Weights express penalty strength, not a different cosine
                # threshold: compare interests first, then scale the excess.
                _neg_sims = negative_interest_penalties(
                    _neg_vecs, np.asarray(_neg_axes, dtype=np.float32), _neg_topic,
                    get_negative_interest_weights(profile), margin=_neg_margin,
                    strength=1.0,  # global strength is applied below once
                )
            else:
                _neg_centroid = _build_neg_centroid(profile)
                if _neg_centroid is not None:
                    _neg_vecs_n = _neg_vecs / (np.linalg.norm(_neg_vecs, axis=1, keepdims=True) + 1e-9)
                    _neg_sims = np.maximum(
                        0.0, (_neg_vecs_n @ _neg_centroid) - _neg_topic - _neg_margin
                    )

            if _neg_sims is not None:
                # Capture penalties BEFORE creating the new scored list
                _penalty_list = []
                for i, _pair in enumerate(scored):
                    if i < len(_neg_sims):
                        raw_sim = float(_neg_sims[i])
                        penalty = (_neg_w * _neg_scale) * max(0.0, raw_sim)
                    else:
                        penalty = 0.0
                    _penalty_list.append(penalty)

                # Apply penalties to scores
                scored = [
                    (row, max(0.0, float(score) - _penalty_list[i]))
                    for i, (row, score) in enumerate(scored)
                ]

                # Update score_features using captured penalties
                for i, (row, score) in enumerate(scored):
                    key = _row_feature_key(row)
                    if key in score_features:
                        penalty = _penalty_list[i]
                        score_features[key]["negative_interest_penalty"] = round(penalty, 4)
                        score_features[key]["confidence_score"] = round(
                            max(0.0, score_features[key]["confidence_score"] - penalty), 4
                        )
                        score_features[key]["final_score"] = round(score, 4)
                scored.sort(key=lambda t: t[1], reverse=True)
        except Exception as _e:  # noqa: BLE001
            logger.warning("negative interest penalty failed: %s", _e)

    # Author/lab match boost: items whose byline matches the profile watchlist
    # are pushed up. Applied in both the cosine and hybrid paths so it works
    # before any votes exist; the learner additionally sees author_match.
    try:
        from .rank.authors import author_match_score, load_watchlist

        _watchlist = load_watchlist(profile)
        if _watchlist:
            _author_boost = 0.12
            _reboosted: list[tuple[ItemRow, float]] = []
            for row, score in scored:
                m = author_match_score(getattr(row, "authors", "") or "", _watchlist)
                if m > 0:
                    score = min(1.0, float(score) + _author_boost * m)
                    key = _row_feature_key(row)
                    if key in score_features:
                        score_features[key]["author_match"] = round(float(m), 4)
                        score_features[key]["author_boost"] = round(_author_boost * m, 4)
                        score_features[key]["final_score"] = round(float(score), 4)
                _reboosted.append((row, score))
            scored = _reboosted
            scored.sort(key=lambda t: t[1], reverse=True)
    except Exception as _e:  # noqa: BLE001
        logger.warning("author match boost failed: %s", _e)

    # Venue evidence was resolved before quality scoring. Apply strict gates
    # before the separate citation adjustment and within-day dedupe.
    pickable = _filter_actionable_opportunities(scored, opportunity_profile)
    after_actionable = list(pickable)
    pickable = _apply_topic_alignment(
        pickable, score_features, profile, section_settings, check_cancel=check_cancel,
    )
    pickable = _filter_off_topic(pickable, score_features)
    after_topic = list(pickable)

    # Optional live citation-velocity boost via OpenAlex (no-op unless enabled).
    try:
        from .rank.enrich import enrich_scored

        pickable = enrich_scored(pickable, prepared_only=True)
        for row, score in pickable:
            feature = score_features.get(_row_feature_key(row))
            if feature is not None:
                feature["final_score"] = round(float(score), 4)
                feature["source_bucket"] = source_bucket(row)
    except Exception as _e:  # noqa: BLE001
        logger.warning("citation enrichment failed: %s", _e)

    # Contribution scores choose the representative of a near-duplicate cluster.
    pickable = _apply_semantic_reranking(
        pickable, score_features, profile, section_settings,
    )

    # Within-day near-duplicate suppression (research only): among the research
    # candidates, decide which topical near-duplicates to drop so a cluster of
    # near-identical papers (e.g. five AlphaFold-benchmark variants) contributes
    # one representative to the digest instead of crowding out other interests.
    # Scoped to research deliberately — deduping across the whole cross-section
    # pool could collapse legitimately-distinct industry/world items. The decision
    # is computed here on the score-desc research subset (highest-scored item of
    # each cluster always survives) and applied to the SELECTION path below
    # (`pickable` -> `pick_top_per_section`); the full `scored` list is left intact
    # so the immutable impression/A-B log still records the complete candidate
    # pool. No-op when disabled.
    _wd_drop_research_ids: set[int] = set()
    _wd_settings = get_settings()
    if getattr(_wd_settings, "within_day_dedupe", True):
        try:
            _wd_threshold = float(
                getattr(_wd_settings, "within_day_dedupe_threshold", 0.86)
            )
            _wd_rows = [
                row
                for row, _ in pickable
                if (getattr(row, "section", "") or "") == "research"
            ]
            if len(_wd_rows) > 1:
                from .rank.embedding_cache import embed_item_rows as _wd_embed

                _wd_vecs = _wd_embed(_wd_rows)
                if (
                    getattr(_wd_vecs, "shape", (0,))[0] == len(_wd_rows)
                    and _wd_vecs.size > 0
                ):
                    _keep_idx = set(
                        cap_near_duplicates(_wd_rows, _wd_vecs, _wd_threshold)
                    )
                    _wd_drop_research_ids = {
                        id(_wd_rows[i])
                        for i in range(len(_wd_rows))
                        if i not in _keep_idx
                    }
                    if _wd_drop_research_ids:
                        logger.info(
                            "within_day_dedupe: dropped %d near-duplicate research items",
                            len(_wd_drop_research_ids),
                        )
        except Exception as _e:  # noqa: BLE001
            logger.warning("within-day near-dup suppression failed: %s", _e)

    # Note: do NOT pre-truncate `scored` to a global top-K before per-section picking;
    # a single-domain profile (e.g. biotech-heavy) starves industry/regulatory/world.
    # `pick_top_per_section` already caps per-section, so summary cost is bounded.
    # Apply the within-day near-dup decision to the selection candidates only.
    if _wd_drop_research_ids:
        pickable = [
            (row, score)
            for row, score in pickable
            if not (
                (getattr(row, "section", "") or "") == "research"
                and id(row) in _wd_drop_research_ids
            )
        ]
    pickable = _apply_topic_selection_preferences(
        pickable,
        score_features,
        digest_id=digest_id,
    )
    pickable = _apply_contribution_ordering(
        pickable, score_features, profile, section_settings,
    )
    research_ceiling = _research_ceiling_for_window(
        window_days, settings=section_settings
    )
    section_caps = _dynamic_section_caps(
        pickable, score_features, research_ceiling, settings=section_settings,
    )
    selection_facts = capture_selection_facts(recent_raw)
    picked = pick_top_per_section(
        pickable,
        section_caps,
        catch_up=window_days > 2,
        score_features=score_features,
        settings=section_settings,
        selection_facts=selection_facts,
    )

    # Active-learning exploration: swap a few low-scored picks for high-quality
    # items the learned ranker is most uncertain about. Only when enabled and the
    # LR is actually driving scores (uncertainty is meaningful).
    _explore = int(getattr(section_settings, "exploration_slots", 0) or 0)
    if _explore > 0:
        try:
            from .rank.ranker import apply_exploration
            uncertainty = {
                key: 1.0 - 2.0 * abs(float(feat.get("learned_score", 0.0)) - 0.5)
                for key, feat in score_features.items()
                if str(feat.get("scoring_mode", "")) in ("hybrid_lr", "hybrid_knn")
            }
            if uncertainty:
                # Explore only among candidates that already cleared every gate
                # (`pickable`), never the raw `scored` pool — otherwise an item the
                # topic floor, opportunity gate, or within-day dedupe deliberately
                # removed could be swapped straight back into the digest.
                picked = apply_exploration(
                    picked,
                    pickable,
                    uncertainty,
                    slots=_explore,
                    eligible=lambda row: selection_facts[int(row.id)]["is_high_quality"],
                    caps=section_caps,
                    catch_up=window_days > 2,
                    score_features=score_features,
                    settings=section_settings,
                    selection_facts=selection_facts,
                )
        except Exception as _e:  # noqa: BLE001
            logger.warning("exploration slot failed: %s", _e)

    picked = _restore_research_order(picked, pickable)
    pre_mode_picked = picked
    picked = apply_reading_mode(picked, reading_mode, as_of_date=decision_local_date,
                                preserve_research_order=True)
    from .rank.topic_support import annotate_topic_support

    annotate_topic_support(picked, score_features, profile)
    _annotate_research_evidence(picked, score_features)
    reading_mode_overflow = _build_reading_mode_overflow_audit(
        pre_mode_picked, picked, score_features
    )
    top_journal_audit = _build_top_journal_audit(scored, picked, score_features)
    labeled = _assign_labels(picked)
    ranking_snapshot = build_ranking_snapshot(
        run_id=run_id, digest_id=digest_id, decision_at=decision_at,
        decision_local_date=decision_local_date, reading_mode=reading_mode,
        candidates=recent_raw, scored=scored, eligible=pickable, labeled=labeled,
        features=score_features, section_budgets=section_caps,
        settings=section_settings, profile=profile, profile_matrix=profile_vec,
        profile_static_rows=profile_static_rows, catch_up=window_days > 2, ingest_stats=ingest_stats,
        feedback_before=feedback_before, feedback_after=feedback_state(),
        selection_facts=selection_facts,
        stages={
            "after_reviewed": after_reviewed, "after_shown_and_known": after_shown,
            "after_identity_dedupe": deduped_candidates,
            "after_cross_day_dedupe": after_cross_day, "after_quality_gate": items,
            "after_actionable_gate": [row for row, _ in after_actionable],
            "after_topic_gate": [row for row, _ in after_topic],
        },
    )
    _emit(
        progress_callback,
        "rank_done",
        {
            "candidates": len(items),
            "picked": len(labeled),
            "reading_mode": reading_mode,
            # Provisional display only, after every selection/quality gate.
            # Publication remains atomic and may still fail or be cancelled.
            "preview": [{"title": row.title or '', "url": row.url or '',
                         "source": row.source or '',
                         "topic": str(score_features.get(_row_feature_key(row), {}).get('primary_facet', ''))}
                        for row, _label, _score in labeled[:8]],
        },
    )

    stage_done("ranking")
    check_cancel()
    selected_rows = [row for row, _, _ in labeled]
    stage_start("summary")
    _emit(
        progress_callback,
        "summarize_start",
        {"items": len(selected_rows), "backend": section_settings.llm_backend},
    )
    # Summary cache: only (re)summarize items that don't already have one, so a
    # re-brew or a catch-up run doesn't re-spend the LLM budget on items already
    # summarized. Existing summaries are reused for rendering.
    selected_ids = {int(row.id) for row in selected_rows}
    expected_summary_backend = effective_summary_backend(settings=section_settings)
    expected_signatures = {
        int(row.id): summary_signature(
            row, profile, backend=expected_summary_backend, settings=section_settings
        )
        for row in selected_rows
    }
    existing_summaries = {
        int(row.id): (row.summary or "").strip()
        if row.summary_signature == expected_signatures[int(row.id)]
        else ""
        for row in selected_rows
    }
    to_summarize = [row for row in selected_rows if not existing_summaries.get(int(row.id))]
    summary_diagnostics: dict[str, Any] = {
        "cache_hits": len(selected_rows) - len(to_summarize),
        "cache_misses": len(to_summarize),
        "provider_calls": 0,
    }
    if summarize_items is not _ORIGINAL_SUMMARIZE_ITEMS:
        generated = summarize_items(to_summarize, profile=profile)
        summary_backends = {
            item_id: expected_summary_backend for item_id in generated
        }
    else:
        generated, summary_backends = summarize_items_with_provenance(
            to_summarize, profile=profile, settings=section_settings,
            diagnostics=summary_diagnostics,
            **({"should_cancel": should_cancel} if should_cancel is not None else {}),
        )
    new_summaries = {
        item_id: summary
        for item_id, summary in generated.items()
        if item_id in selected_ids
    }
    summaries = {
        rid: (new_summaries.get(rid) or existing_summaries.get(rid) or "")
        for rid in selected_ids
    }
    row_by_id = {int(row.id): row for row in to_summarize}
    new_signatures = {
        item_id: summary_signature(
            row_by_id[item_id],
            profile,
            backend=summary_backends.get(item_id, expected_summary_backend),
            settings=section_settings,
        )
        for item_id in new_summaries
        if item_id in row_by_id
    }
    _emit(progress_callback, "summarize_done", {"items": len(new_summaries)})
    stage_done("summary")
    check_cancel()

    sections: dict[str, list[tuple[ItemRow, float, str]]] = {k: [] for k in SECTION_ORDER}
    for row, score, _label in labeled:
        if row.section in sections:
            sections[row.section].append((row, score, summaries.get(int(row.id), "")))

    # Dry-runs should refresh the local preview even if today's email was
    # already sent. write_digest preserves sent_at for existing rows.
    published = False
    if dry_run or _should_write_digest(digest_id):
        def _feature(row: ItemRow) -> dict[str, Any]:
            return score_features.get(_row_feature_key(row), {})

        # Serialize the label ASSIGNED to this slate entry, not row.item_label:
        # item_label is mutated in place by _assign_labels, so if one row ever
        # appears twice the second assignment overwrites the first and BOTH
        # entries serialize the same label — surfacing as a UNIQUE violation on
        # (digest_id, item_label) that hides the real duplicate-row cause.
        _labeled_rows = [
            (label, row.id, score) for row, score, label in labeled
        ]
        _feature_rows = [
            (
                label,
                int(row.id),
                float(score),
                _with_publication_versions(row, breakdown_payload(
                    row,
                    float(_feature(row).get("topic_score", score)),
                    learned_score=float(_feature(row).get("learned_score", 0.0)),
                    reason_penalty=float(_feature(row).get("reason_penalty", 0.0)),
                    final_score=float(score),
                    rank_score=float(score),
                    confidence_score=float(
                        _feature(row).get("confidence_score", score)
                    ),
                    negative_interest_penalty=float(
                        _feature(row).get("negative_interest_penalty", 0.0)
                    ),
                    selection_reason=_selection_reason(row, _feature(row)),
                    scoring_mode=str(_feature(row).get("scoring_mode", "cosine")),
                    primary_facet=str(_feature(row).get("primary_facet", "")),
                    secondary_facets=list(
                        _feature(row).get("secondary_facets", []) or []
                    ),
                    primary_facet_score=float(
                        _feature(row).get("primary_facet_score", 0.0)
                    ),
                    topic_priority=float(_feature(row).get("topic_priority", 0.0)),
                    topic_priority_bonus=float(
                        _feature(row).get("topic_priority_bonus", 0.0)
                    ),
                    topic_coverage_bonus=float(
                        _feature(row).get("topic_coverage_bonus", 0.0)
                    ),
                    selection_order_bonus=float(
                        _feature(row).get("selection_order_bonus", 0.0)
                    ),
                    contribution_rerank=_feature(row).get("contribution_rerank"),
                    contribution_claims=_feature(row).get("contribution_claims"),
                    article_evidence=_feature(row).get("article_evidence"),
                    topic_alignment=_feature(row).get("topic_alignment"),
                    topic_support=_feature(row).get("topic_support"),
                )),
            )
            for row, score, label in labeled
        ]
        # Immutable per-run impression log: APPEND this run's slate (never
        # overwrites prior runs, unlike write_digest). This is the A/B substrate,
        # so it records more than the final slate:
        #  * For the RESEARCH section we log the scored candidate POOL (top
        #    RESEARCH_CANDIDATE_POOL_CAP by final score) with selected=True when the
        #    item made the final `labeled` slate and False otherwise — so an
        #    alternative ranker can be scored against the identical candidate set.
        #  * For the OTHER sections we log only the selected slate (selected=True),
        #    matching the prior behavior.
        # Position is the 0-based rank; within research it is the rank in the
        # score-ordered candidate pool, elsewhere the rank within the section slate.
        RESEARCH_CANDIDATE_POOL_CAP = 100
        _selected_ids = {int(row.id) for row, _s, _l in labeled}
        _impressions: list[
            tuple[str, int, int, float | None, bool, str, float | None, float | None]
        ] = []
        # Use the latest feature score: optional enrichment updates that value
        # after the original `scored` list is built.
        _research_scored = [
            (row, float(_feature(row).get("final_score", score)))
            for row, score in scored
            if (getattr(row, "section", "") or "") == "research"
        ]
        _research_scored.sort(key=lambda pair: pair[1], reverse=True)
        # Log the top-CAP research candidates by final score PLUS every selected
        # research item, even if it ranks below the cap (source balancing /
        # exploration / last-resort fill can select items past position CAP). This
        # preserves the invariant that every displayed research item has an
        # impression row with selected=True. Appended tail items keep score order.
        _research_pool = _research_scored[:RESEARCH_CANDIDATE_POOL_CAP]
        _pool_ids = {int(row.id) for row, _s in _research_pool}
        for row, score in _research_scored[RESEARCH_CANDIDATE_POOL_CAP:]:
            if int(row.id) in _selected_ids and int(row.id) not in _pool_ids:
                _research_pool.append((row, score))
                _pool_ids.add(int(row.id))
        for pos, (row, score) in enumerate(_research_pool):
            _feat = _feature(row)
            _impressions.append(
                (
                    "research",
                    int(row.id),
                    pos,
                    float(score),
                    int(row.id) in _selected_ids,
                    str(_feat.get("primary_facet", "")),
                    float(_feat.get("primary_facet_score", 0.0)),
                    float(_feat.get("topic_score", score)),
                )
            )
        # Selected non-research items, positioned within their section slate.
        _section_pos: dict[str, int] = {}
        for row, score, _label in labeled:
            section = row.section or ""
            if section == "research":
                continue  # already covered by the research candidate pool above
            pos = _section_pos.get(section, 0)
            _section_pos[section] = pos + 1
            _feat = _feature(row)
            _impressions.append(
                (
                    section,
                    int(row.id),
                    pos,
                    float(score),
                    True,
                    str(_feat.get("primary_facet", "")),
                    float(_feat.get("primary_facet_score", 0.0)),
                    float(_feat.get("topic_score", score)),
                )
            )
        _audits: dict[str, list[dict]] = {
            "missed_top_journals": top_journal_audit,
            "reading_mode_overflow": reading_mode_overflow,
            "learned_profile": [learned_recovery.audit],
            "candidate_funnel": [funnel_audit],
            "interest_coverage": _interest_coverage_audit(ranking_snapshot),
            # An ordinary same-day rebrew must clear a catch-up briefing that
            # was created by an earlier explicit backfill.
            "catch_up_synthesis": [],
            "runtime": [{"stage_durations_ms": dict(timings),
                         "summary": summary_diagnostics}],
        }
        # Catch-up briefing: only on gap runs, grouping the backlog into themes.
        catch_up_timeout = None
        if expected_summary_backend in {"api", "anthropic"}:
            catch_up_timeout = max(0.0, section_settings.llm_summary_budget_seconds
                                   - (time.monotonic() - starts["summary"]))
            if summary_diagnostics.get("provider_stopped"):
                catch_up_timeout = 0.0
        if window_days > 2:
            try:
                _synth = synthesize_catch_up(
                    selected_rows, window_days, profile=profile, settings=section_settings,
                    timeout=catch_up_timeout,
                    **({'should_cancel': should_cancel} if should_cancel is not None else {}),
                )
                if _synth:
                    _audits["catch_up_synthesis"] = [
                        {"days": window_days, "text": _synth}
                    ]
            except BrewCancelled:
                raise
            except Exception as _e:  # noqa: BLE001
                logger.warning("catch-up synthesis write failed: %s", _e)
        check_cancel()
        stage_start("publication")
        check_cancel()
        publish_digest(
            digest_id,
            _labeled_rows,
            _feature_rows,
            _impressions,
            model_version=RANKER_VERSION,
            audits=_audits,
            run_id=run_id,
            ranking_snapshot=ranking_snapshot,
            summaries={rid: text for rid, text in new_summaries.items() if text},
            summary_signatures=new_signatures,
            summary_backends=summary_backends,
        )
        published = True
        stage_done("publication")
        _emit(progress_callback, "published", {"digest_id": digest_id})
        # Refresh Pip after every successful publish, including a same-day
        # rebrew whose funnel happens to have the same counts. Comparing card
        # text alone cannot identify that a new run replaced the audit rows.
        try:
            from .tea_break import daily_tea_deck

            daily_tea_deck(date.fromisoformat(digest_id), refresh=True)
        except Exception as _e:  # noqa: BLE001 - a tea card never invalidates a brew
            logger.warning("tea deck refresh failed: %s", _e)
        # The pinned items got their promised extra evaluation in THIS ranking;
        # consume them only now that the digest is durably written, so a failed
        # brew does not silently burn the reader's "save for tomorrow".
        if carryover_ids_evaluated:
            try:
                clear_carryover_items(carryover_ids_evaluated)
            except Exception as _e:  # noqa: BLE001
                logger.warning("carryover cleanup failed: %s", _e)
    else:
        logger.info(
            "digest %s already has a sent row; skipping write_digest to preserve sent_at",
            digest_id,
        )

    health_summary: list[dict] | None = None
    try:
        summary = health.weekly_summary()
        # The sources this brew fetched: calls moved into Funding count, and
        # other countries' funders do not.
        enabled_sources = {spec.name for spec in _fetched_sources(section_settings)}
        summary = [
            row for row in summary if str(row.get("source") or "") in enabled_sources
        ]
        if summary and health.should_show(summary):
            health_summary = summary
    except Exception as e:  # noqa: BLE001
        logger.warning("health.weekly_summary failed: %s", e)

    warnings: list[str] = []
    stage_start("render")
    try:
        html = render_digest(digest_id, sections, health_summary=health_summary)
        _emit(
            progress_callback,
            "render_done",
            {"digest_id": digest_id, "html_bytes": len(html)},
        )
        subject = f"DailyDigest {digest_id} [run:{run_id}]"
        sent = send_digest(html, subject, dry_run=dry_run)
        if sent and not dry_run and section_settings.resend_api_key and section_settings.digest_to:
            mark_sent(digest_id, run_id=run_id,
                      labeled_items=[(label, int(row.id)) for row, _score, label in labeled])
        elif (not sent and not dry_run and section_settings.resend_api_key
              and section_settings.digest_to):
            warnings.append("The digest is saved locally, but email delivery was not confirmed.")
    except Exception:  # noqa: BLE001 - committed reading remains available
        if not published:
            raise
        logger.exception("Digest %s is published; preview or delivery failed", digest_id)
        warnings.append("The digest is saved locally, but preview or delivery could not complete.")
    finally:
        stage_done("render")

    total_items = sum(len(v) for v in sections.values())
    try:
        from .prune import run_maintenance

        maintenance = run_maintenance()
        if any(maintenance.values()):
            logger.info("retention maintenance: %s", maintenance)
    except Exception as e:  # noqa: BLE001
        logger.warning("retention maintenance failed: %s", e)
    result = {"digest_id": digest_id, "total_items": total_items, "dry_run": dry_run}
    if warnings:
        result["warnings"] = warnings
    _emit(progress_callback, "done", result)
    return digest_id
