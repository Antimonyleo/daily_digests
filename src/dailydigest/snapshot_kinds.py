"""Source kinds the browser deployment's daily public snapshot carries, and how
its catch-up file rebuilds a longer preprint or journal-listing record.

Kept free of top-level imports so build tools can read it before settings are loaded.
"""

# Public funding and event listings that are identical for every reader: they
# take no profile and ignore the look-back window. The browser deployment's
# daily snapshot carries them, so a site that changes or drops its CORS headers
# does not break browser brews; readers fall back to a direct fetch when the
# snapshot record is missing, failed or stale. Sources marked ``local_only``
# are still never collected.
SNAPSHOT_PAGE_KINDS = frozenset({
    "ukri_funding", "snsf_funding", "embl_events", "embo_events", "isscr_events",
    "keystone_events", "cshl_events", "nature_conferences", "wellcome_cs_events",
    "crs_events", "febs_events", "eci_events", "faseb_src_events",
})

# Hand-kept fellowships, awards and meetings bundled with the app
# (``dailydigest/curated``). The snapshot carries a copy for the thin reader,
# which runs no Python and gets their public vectors from it. The Pyodide site
# reads its bundled YAML as before: browser/network.py replays only the page
# kinds above, so it never counts these twice.
SNAPSHOT_BUNDLED_KINDS = frozenset({"curated_calls", "curated_events"})


def _merge_rows(recent, older, positions):
    """Interleave older rows back at their recorded positions."""
    total = len(recent) + len(older)
    if (not isinstance(positions, list) or len(positions) != len(older)
            or any(type(value) is not int for value in positions)
            or positions != sorted(set(positions)) or (positions and not 0 <= positions[0] <= positions[-1] < total)):
        raise ValueError("Invalid catch-up positions")
    slots, recent_rows, older_rows = set(positions), iter(recent), iter(older)
    return [next(older_rows) if index in slots else next(recent_rows) for index in range(total)]


def merge_catchup(record, tail):
    """The long record a returning reader replays, rebuilt from both files."""
    if (not isinstance(tail, dict) or tail.get("kind") != record.get("kind")
            or tail.get("fetched_at") != record.get("fetched_at")
            or not isinstance(tail.get("items"), list)):
        raise ValueError("Catch-up record does not belong to this collection")
    if record["kind"] == "rss" and "catchup_items" in record:
        if (record["catchup_items"] != len(tail["items"])
                or tail.get("window") != {"from": record["catchup_from"], "to": record["window"]["to"]}):
            raise ValueError("Incomplete RSS catch-up record")
    # Feeds keep their record's (absent) coverage; listings carry their own.
    coverage = record.get("coverage") if record["kind"] == "rss" else tail["coverage"]
    merged = {**record, "days": tail["days"], "window": tail["window"], "coverage": coverage,
              "items": _merge_rows(record["items"], tail["items"], tail.get("positions"))}
    if coverage is None:
        merged.pop("coverage")
    if record["kind"] == "biorxiv":
        if not isinstance(tail.get("withdrawals"), list):
            raise ValueError("Catch-up record does not belong to this collection")
        merged["withdrawals"] = _merge_rows(record["withdrawals"], tail["withdrawals"],
                                            tail.get("withdrawal_positions"))
    return merged


def validate_venue_stop(coverage):
    """Only a proved end or a bounded item cap can support window replay."""
    reason = coverage.get("stop_reason")
    if (reason not in ("exhausted", "item_cap")
            or coverage.get("exhausted") is not (reason == "exhausted")
            or coverage.get("truncated") is not (reason == "item_cap")):
        raise ValueError(f"Incomplete venue listing: {reason}")


def _count(value):
    return type(value) is int and value >= 0


def validate_preprint_record(name, record, items):
    """Reject preprint evidence that could not reproduce the native adapter."""
    from collections import Counter
    from datetime import date

    from .models import Item
    from .publications import normalize_doi

    server, window, coverage = record.get("server"), record.get("window"), record.get("coverage")
    if not isinstance(server, str) or not server:
        raise ValueError(f"Invalid preprint server: {name}")
    try:
        start, end = date.fromisoformat(window["from"]), date.fromisoformat(window["to"])
    except (TypeError, ValueError, KeyError) as exc:
        raise ValueError(f"Invalid preprint window: {name}") from exc
    if (end - start).days != record["days"]:
        raise ValueError(f"Preprint window does not match its days: {name}")
    if (not isinstance(coverage, dict) or type(coverage.get("exhausted")) is not bool
            or type(coverage.get("truncated")) is not bool
            or not _count(coverage.get("fetched_count")) or not _count(coverage.get("row_cap"))
            or not (coverage.get("total_available") is None or _count(coverage["total_available"]))
            or not isinstance(coverage.get("dates"), dict) or not isinstance(coverage.get("undated"), dict)):
        raise ValueError(f"Invalid preprint coverage: {name}")
    buckets = {**coverage["dates"], None: coverage["undated"]}
    for key, counts in buckets.items():
        if key is not None:
            try:
                day = date.fromisoformat(key)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"Invalid preprint coverage date: {name}") from exc
            if not start <= day <= end:
                raise ValueError(f"Preprint coverage outside its window: {name}")
        if (not isinstance(counts, dict) or set(counts) != {"entries", "withdrawn", "invalid"}
                or not all(_count(value) for value in counts.values())
                or counts["withdrawn"] + counts["invalid"] > counts["entries"]):
            raise ValueError(f"Invalid preprint coverage counts: {name}")
    if sum(counts["entries"] for counts in buckets.values()) != coverage["fetched_count"]:
        raise ValueError(f"Preprint coverage counts disagree with fetched entries: {name}")
    for item in items:
        if item.published_at is not None and not start <= item.published_at.date() <= end:
            raise ValueError(f"Preprint item outside its window: {name}")
    live = Counter(item.published_at.date().isoformat() if item.published_at else None
                   for item in items)
    withdrawn = Counter()
    notices = []
    seen = set()
    if not isinstance(record.get("withdrawals"), list):
        raise ValueError(f"Invalid preprint withdrawals: {name}")
    for row in record["withdrawals"]:
        if not isinstance(row, dict) or "date" not in row or row["date"] not in buckets:
            raise ValueError(f"Invalid preprint withdrawal date: {name}")
        notice = Item.model_validate(row.get("item"))
        doi = normalize_doi(notice.metadata.get("doi"))
        key = row["date"], doi
        if (notice.source != name or notice.section != record["section"]
                or notice.metadata.get("is_retracted") is not True
                or not doi or notice.external_id != doi or key in seen):
            raise ValueError(f"Preprint withdrawal identity mismatch: {name}")
        seen.add(key)
        notices.append((row["date"], notice))
        withdrawn[row["date"]] += 1
    if withdrawn != Counter({day: counts["withdrawn"] for day, counts in buckets.items()}):
        raise ValueError(f"Preprint withdrawals disagree with daily counts: {name}")
    if live != Counter({day: counts["entries"] - counts["invalid"] - counts["withdrawn"]
                        for day, counts in buckets.items()}):
        raise ValueError(f"Preprint items disagree with coverage counts: {name}")
    return notices
