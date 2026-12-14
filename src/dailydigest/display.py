"""Display helpers shared by the reading pages: section names, reasons and safe links."""

from __future__ import annotations

from urllib.parse import urlsplit

_ALLOWED_LINK_SCHEMES = {"http", "https"}

# Content types that are NOT primary research get a visible badge so a Nature
# Reviews piece is not silently mistaken for a primary-research slot. Plain
# "research"/"article" (and other non-mapped types) render no badge.
_CONTENT_TYPE_LABELS: dict[str, str] = {
    "review": "Review",
    "method": "Method",
    "dataset": "Dataset",
    "clinical": "Clinical",
}


def content_type_label(content_type: str | None) -> str:
    """Map a source_quality content_type to a short badge, or "" for none."""
    return _CONTENT_TYPE_LABELS.get(str(content_type or "").strip().lower(), "")


def _is_high_profile(source_bucket_value: str | None, tags: list[str]) -> bool:
    """A published-journal venue or an explicit prestige/quality tag."""
    if str(source_bucket_value or "") == "published_journal":
        return True
    lowered = {str(t or "").strip().lower().replace(" ", "_") for t in tags}
    return "high_quality_source" in lowered


def reason_line(
    primary_facet: str | None,
    *,
    high_profile: bool = False,
    journal: str | None = None,
    why_shown: list[str] | None = None,
    tags: list[str] | None = None,
) -> str:
    """Build a compact, human-readable "why shown" reason line.

    ``Shown for {primary_facet}`` with an optional ``· high-profile journal``
    (or the journal name) suffix. When ``primary_facet`` is empty, fall back to
    the first ``why_shown`` entry, then the first tag; otherwise return "" so the
    caller omits the line rather than rendering "Shown for .".
    """
    facet = str(primary_facet or "").strip()
    if facet:
        line = f"Shown for {facet}"
    else:
        fallback = ""
        for candidate in list(why_shown or []) + list(tags or []):
            text = str(candidate or "").replace("_", " ").strip()
            if text:
                fallback = text
                break
        if not fallback:
            return ""
        line = f"Shown for {fallback}"
    if high_profile:
        venue = str(journal or "").strip()
        line += f" · {venue}" if venue else " · high-profile journal"
    return line


SECTION_META: dict[str, dict[str, str]] = {
    "research": {"title": "Research", "emoji": "🧬"},
    "industry": {"title": "Industry", "emoji": "💊"},
    "ai": {"title": "AI Tools & Methods", "emoji": "🤖"},
    "regulatory": {"title": "Clinical & Regulatory", "emoji": "📋"},
    "world": {"title": "World", "emoji": "🌍"},
    "opportunities": {"title": "Funding & Opportunities", "emoji": "💰"},
    "events": {"title": "Events & Calls", "emoji": "📅"},
}

SECTION_ORDER = [
    "research",
    "opportunities",
    "events",
    "industry",
    "ai",
    "regulatory",
    "world",
]


def safe_url(url: str | None) -> str:
    raw = (url or "").strip()
    try:
        parsed = urlsplit(raw)
        _ = parsed.port
    except ValueError:
        return "#"
    if parsed.scheme.lower() in _ALLOWED_LINK_SCHEMES and parsed.hostname:
        return raw
    return "#"
