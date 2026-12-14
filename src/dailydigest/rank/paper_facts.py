"""Facts about a paper or story that do not depend on the reader.

The daily build computes these once with the same rules the brew uses, so the
website reader can rank with plain arithmetic: venue prestige and type,
preprint status, wording signals and skip rules. Nothing here reads a profile,
a rating or a setting that a reader can change.
"""
from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from ..publications import publication_label
from .source_quality import (
    _quality_source,
    _row_section,
    content_type,
    infer_source_quality,
    is_high_quality_journal_source,
    is_low_impact_research,
    is_preprint_source,
    is_published_journal_source,
    is_unlisted_journal,
    novelty_score,
    promotional_score,
    publication_date_is_known,
    should_skip_item,
    source_bucket,
    source_diversity_key,
    venue_relevance_credit,
)

FACTS_VERSION = 1


def paper_facts(row: Any) -> dict[str, Any]:
    section = _row_section(row).lower()
    quality = infer_source_quality(_quality_source(row), section)
    published = getattr(row, "published_at", None)
    if isinstance(published, datetime):
        published = (published if published.tzinfo else published.replace(tzinfo=UTC)).isoformat()
    else:
        published = None
    return {
        "section": section,
        "bucket": source_bucket(row) if section == "research" else "",
        "prestige": round(float(quality.prestige_score), 6),
        "tier": quality.quality_tier or "",
        "paywalled": bool(quality.paywalled),
        "novelty": round(float(novelty_score(row)), 6),
        "promo": round(float(promotional_score(row)), 6),
        "label": publication_label(row) or "",
        "preprint": bool(is_preprint_source(row)),
        "ctype": content_type(row),
        "published_at": published,
        "date_known": bool(publication_date_is_known(row)),
        "skip": bool(should_skip_item(row)),
        "venue_credit": round(float(venue_relevance_credit(row)), 6),
        # Selection balance (rank/ranker.py _pick_research_balanced).
        "published": bool(is_published_journal_source(row)),
        "high_quality": bool(is_high_quality_journal_source(row)),
        "low_impact": bool(is_low_impact_research(row)),
        "unlisted": bool(is_unlisted_journal(row)),
        "source_key": source_diversity_key(row),
    }
