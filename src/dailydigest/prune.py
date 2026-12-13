"""Bounded retention maintenance for local state."""

from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import load_settings
from .store import prune as _prune
from .store import prune_old_digests as _prune_digests


def prune_old_digests() -> int:
    """Delete digest metadata older than retention_days. Returns count deleted."""
    settings = load_settings()
    return _prune_digests(settings.retention_days)


def prune_vote_reasons() -> int:
    """Remove rating reasons for items that no longer exist. Returns how many."""
    from sqlalchemy import delete, select

    from .store import ItemRow, VoteReasonRow, init_db, session_scope

    init_db()
    with session_scope() as s:
        result = s.execute(delete(VoteReasonRow).where(VoteReasonRow.item_id.not_in(select(ItemRow.id))))
        return int(result.rowcount or 0)


def prune_previews(days: int) -> int:
    """Remove generated HTML previews older than the retention window."""
    settings = load_settings()
    preview_dir = Path(settings.db_path).expanduser().resolve().parent
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    removed = 0
    for path in preview_dir.glob("digest-*.html"):
        try:
            modified = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
            if modified < cutoff:
                path.unlink()
                removed += 1
        except FileNotFoundError:
            continue
    return removed


def run_maintenance() -> dict[str, int]:
    """Prune dependent history first, then unreferenced items and previews."""
    settings = load_settings()
    digests = _prune_digests(settings.retention_days)
    items = _prune(settings.retention_days)
    reasons = prune_vote_reasons()
    previews = prune_previews(settings.retention_days)
    return {
        "digests": digests,
        "items": items,
        "vote_reasons": reasons,
        "previews": previews,
    }
