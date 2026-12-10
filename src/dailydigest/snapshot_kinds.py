"""Source kinds the browser deployment's daily public snapshot carries, and how
its catch-up file rebuilds a longer preprint or journal-listing record.

Kept free of imports so build tools can read it before settings are loaded.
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
            or tail.get("fetched_at") != record.get("fetched_at") or record.get("carried_forward")
            or not isinstance(tail.get("items"), list)):
        raise ValueError("Catch-up record does not belong to this collection")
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
