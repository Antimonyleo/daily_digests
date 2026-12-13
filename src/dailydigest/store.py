from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import sys
import uuid
import zlib
from collections.abc import Iterable
from contextlib import closing, contextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    and_,
    case,
    create_engine,
    delete,
    event,
    func,
    or_,
    select,
    text,
    true,
    update,
)
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import DeclarativeBase, Session, relationship, sessionmaker

from .config import ensure_data_dir
from .models import Item
from .publications import article_doi, normalize_doi, recorded_version_links, version_dois


def mark_private_state_changed(path: str | Path) -> None:
    """Notify browser persistence about writes performed by native SQLite APIs."""
    sys.audit("dailydigest.private_write", str(path))


class Base(DeclarativeBase):
    pass


@dataclass(frozen=True)
class SavedItem:
    item_id: int
    title: str
    url: str
    source: str
    section: str
    summary: str
    published_at: datetime | None
    saved_at: datetime
    metadata: dict | None = None


@dataclass(frozen=True)
class BookmarkChange:
    item_ids: list[int]
    saved: bool
    can_undo: bool = False
    revisions: dict[int, str] = field(default_factory=dict)
    refresh_required: bool = False


class ResearchWithdrawalRow(Base):
    """Strong identifiers survive item pruning and notices seen before a paper."""

    __tablename__ = "research_withdrawals"
    identity_key = Column(String, primary_key=True)


class ItemRow(Base):
    __tablename__ = "items"

    id = Column(Integer, primary_key=True)
    source = Column(String, nullable=False, index=True)
    section = Column(String, nullable=False, index=True)
    external_id = Column(String, nullable=False)
    url = Column(String, nullable=False)
    title = Column(Text, nullable=False)
    abstract = Column(Text, default="")
    authors = Column(Text, default="")
    published_at = Column(DateTime(timezone=True), index=True)
    fetched_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), index=True)

    summary = Column(Text, default="")
    summary_signature = Column(String)
    summary_backend = Column(String)
    score = Column(Float)
    digest_id = Column(String, index=True)
    item_label = Column(String)  # e.g., "R3"
    metadata_json = Column(Text, nullable=False, default="{}")

    __table_args__ = (UniqueConstraint("source", "external_id", name="uq_source_external"),)


class OpportunitySnapshotRow(Base):
    """Immutable material versions of structured opportunity/event details."""

    __tablename__ = "opportunity_snapshots"

    id = Column(Integer, primary_key=True)
    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    details_hash = Column(String, nullable=False)
    details_json = Column(Text, nullable=False)
    observed_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    item = relationship("ItemRow")

    __table_args__ = (
        UniqueConstraint("item_id", "details_hash", name="uq_opportunity_snapshot"),
    )


class VoteReasonRow(Base):
    """Reasons attached to an item's current rating (formerly data/vote_reasons.json)."""

    __tablename__ = "vote_reasons"

    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), primary_key=True)
    reasons_json = Column(Text, nullable=False)


class VoteRow(Base):
    __tablename__ = "votes"

    id = Column(Integer, primary_key=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    value = Column(Integer, nullable=False)  # sign of the preference: +1 / 0 / -1
    # Preference strength as a percentage (0-100) from the 4-level feedback:
    # must-read 100, relevant 70, hmmm 40, not-for-me 10. Nullable for legacy rows
    # (mapped from `value` when absent). `value` stays the coarse sign for the LR.
    grade = Column(Integer, nullable=True)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")

    # UNIQUE on item_id enforces "latest vote wins" semantics in
    # ``votes.record_votes``. ``init_db`` safely deduplicates legacy tables and
    # creates the equivalent unique index before normal writes begin.
    __table_args__ = (
        UniqueConstraint("item_id", name="uq_votes_item_id"),
        CheckConstraint("value IN (-1, 0, 1)", name="ck_vote_value"),
    )


class FeedbackEventRow(Base):
    """Append-only preference events; historical votes are never fabricated."""

    __tablename__ = "feedback_events"

    id = Column(Integer, primary_key=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    value = Column(Integer, nullable=False)
    grade = Column(Integer, nullable=True)
    recorded_at = Column(
        DateTime(timezone=True), nullable=False,
        default=lambda: datetime.now(timezone.utc), index=True,
    )
    __table_args__ = (
        CheckConstraint("value IN (-1, 0, 1)", name="ck_feedback_event_value"),
    )


class BookmarkRow(Base):
    __tablename__ = "bookmarks"

    id = Column(Integer, primary_key=True)
    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    item = relationship("ItemRow")

    __table_args__ = (UniqueConstraint("item_id", name="uq_bookmarks_item_id"),)


class BookmarkRemovalRow(Base):
    """The last reversible Saved removal for this item, separate from active bookmarks."""
    __tablename__ = "bookmark_removals"

    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), primary_key=True)
    bookmark_id = Column(Integer, index=True)
    saved_at = Column(DateTime(timezone=True))
    action = Column(String, nullable=False, index=True)


class TeaDeckDayRow(Base):
    """One day's Pip deck, so the reader never meets the same card twice soon.

    Without this the deck was a pure function of the date over a fixed bank, so
    it cycled: 57 cards drawn 15 at a time meant every card had reappeared by
    day 5 and the rotation then repeated forever. Recording what was served lets
    the picker choose the LEAST RECENTLY SHOWN cards, which cycles the whole
    bank before repeating anything. It also pins the deck for a given day so
    reloading the page does not reshuffle Pip mid-tea-break.
    """

    __tablename__ = "tea_deck_days"

    day = Column(String, primary_key=True)
    notes_json = Column(Text, nullable=False)


class KnownItemRow(Base):
    """Items the reader manually flagged as already known / handled.

    Only an explicit click writes here. Funding calls stay open for weeks and
    form a standing shortlist that prior display never retires (see
    ``exclude_previously_shown``), so without a manual "I've seen this" signal
    the same grant keeps returning.
    """

    __tablename__ = "known_items"

    id = Column(Integer, primary_key=True)
    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    item = relationship("ItemRow")

    __table_args__ = (UniqueConstraint("item_id", name="uq_known_items_item_id"),)


class InterestedItemRow(Base):
    """Funding, calls and events the reader marked Interested, to track deadlines.

    Only an explicit click writes here. Tracking is independent of any one
    digest: a tracked call keeps its deadline on the page after it stops being
    selected, and even after it is marked known.
    """

    __tablename__ = "interested_items"

    id = Column(Integer, primary_key=True)
    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    item = relationship("ItemRow")

    __table_args__ = (UniqueConstraint("item_id", name="uq_interested_items_item_id"),)


class CarryoverItemRow(Base):
    """Reading-mode overflow the reader chose to re-run against tomorrow's pool.

    A qualified pick trimmed by "Usual"/"Tired" normally gets at most one more
    chance before its publication date leaves the candidate window. "Save for
    tomorrow" pins it here; the next brew injects it into the pool for ONE more
    full evaluation alongside the fresh papers, then the entry is consumed.
    """

    __tablename__ = "carryover_items"

    id = Column(Integer, primary_key=True)
    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    # The digest the reader pinned FROM. A same-day re-brew (the Refresh button
    # runs the pipeline again under the same digest id) would otherwise spend the
    # pin against the identical candidate pool, lose the identical reading-mode
    # trim, and clear it — so the promised extra pass never happened.
    pinned_digest_id = Column(String, index=True)
    created_at = Column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )

    item = relationship("ItemRow")

    __table_args__ = (UniqueConstraint("item_id", name="uq_carryover_item_id"),)


class ItemEmbeddingRow(Base):
    __tablename__ = "item_embeddings"

    id = Column(Integer, primary_key=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    model = Column(String, nullable=False)
    text_hash = Column(String, nullable=False)
    dim = Column(Integer, nullable=False)
    vector = Column(LargeBinary, nullable=False)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")

    __table_args__ = (UniqueConstraint("item_id", "model", name="uq_item_embedding_item_model"),)


class ItemEnrichmentRow(Base):
    """Cached OpenAlex enrichment (citations + venue impact) per item.

    Written only by the retired citation enrichment. The table stays in the
    schema so existing databases need no migration; nothing reads it now.
    """

    __tablename__ = "item_enrichment"

    item_id = Column(
        Integer,
        ForeignKey("items.id", ondelete="CASCADE"),
        primary_key=True,
    )
    cited_by_count = Column(Integer)
    venue_impact = Column(Float)
    venue = Column(String)
    fetched_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")


class DigestRow(Base):
    __tablename__ = "digests"

    id = Column(String, primary_key=True)  # e.g., "2026-05-04"
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))
    item_count = Column(Integer, default=0)
    sent_at = Column(DateTime(timezone=True))


class RankingSnapshotRow(Base):
    """One immutable, compressed decision snapshot per successfully published run."""

    __tablename__ = "ranking_snapshots"

    run_id = Column(String, primary_key=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    schema_version = Column(Integer, nullable=False)
    payload_zlib = Column(LargeBinary, nullable=False)
    created_at = Column(
        DateTime(timezone=True), nullable=False,
        default=lambda: datetime.now(timezone.utc), index=True,
    )


class DigestItemFeatureRow(Base):
    __tablename__ = "digest_item_features"

    id = Column(Integer, primary_key=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    item_label = Column(String)
    final_score = Column(Float)
    features_json = Column(Text, nullable=False, default="{}")
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")
    digest = relationship("DigestRow")

    __table_args__ = (UniqueConstraint("digest_id", "item_id", name="uq_digest_item_features"),)


class DigestAuditRow(Base):
    __tablename__ = "digest_audits"

    id = Column(Integer, primary_key=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    audit_type = Column(String, nullable=False, index=True)
    payload_json = Column(Text, nullable=False, default="{}")
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    digest = relationship("DigestRow")


class DigestItemRow(Base):
    __tablename__ = "digest_items"

    id = Column(Integer, primary_key=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    item_label = Column(String, nullable=False)
    score = Column(Float)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")
    digest = relationship("DigestRow")

    __table_args__ = (
        UniqueConstraint("digest_id", "item_id", name="uq_digest_items_item"),
        UniqueConstraint("digest_id", "item_label", name="uq_digest_items_label"),
    )


class EmailDigestItemRow(Base):
    """Immutable vote-label mapping for the slate of a confirmed email send."""

    __tablename__ = "email_digest_items"

    run_id = Column(String, primary_key=True)
    item_label = Column(String, primary_key=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    sent_at = Column(DateTime(timezone=True), nullable=False)


class ImpressionRow(Base):
    """Immutable, append-only log of what was shown in each brew RUN.

    Unlike ``digest_items`` (which is REPLACED on every rebrew so it always
    reflects the latest slate), this table is the permanent record: each brew
    run INSERTS a fresh set of rows keyed by ``run_id`` and never deletes or
    overwrites prior runs. This is the raw data offline evaluation and CTR
    modeling accumulate from, so it must not be clobbered by a dry-run/rebrew.
    """

    __tablename__ = "impressions"

    id = Column(Integer, primary_key=True)
    # run_id groups all rows written by one brew; a rebrew of the same digest_id
    # produces a NEW run_id, so both runs' rows coexist.
    run_id = Column(String, nullable=False, index=True)
    digest_id = Column(String, ForeignKey("digests.id", ondelete="CASCADE"), nullable=False, index=True)
    item_id = Column(Integer, ForeignKey("items.id", ondelete="CASCADE"), nullable=False, index=True)
    section = Column(String, nullable=False)
    position = Column(Integer, nullable=False)  # 0-based rank within the section
    final_score = Column(Float)
    model_version = Column(String)  # ranker_version at brew time
    # True when the item made the final digest slate; False for scored-but-unpicked
    # candidates (e.g. the research candidate pool). This makes the log an A/B
    # substrate: alternative rankers can be compared against the identical pool.
    selected = Column(Boolean, nullable=False, default=False)
    # Set later by the UI when the reader actually views the item; defaults False.
    viewed = Column(Boolean, nullable=False, default=False)
    # Per-candidate facet attribution captured at brew time, so the coverage
    # harness can attribute the UNSELECTED research pool (which is absent from
    # digest_item_features, that only records the selected slate).
    #   primary_facet: the item's dominant matched core-interest facet ("" if none).
    #   topic_score:   the raw relevance cosine the topic gate used (nullable).
    primary_facet = Column(String, default="")
    primary_facet_score = Column(Float)
    topic_score = Column(Float)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))

    item = relationship("ItemRow")
    digest = relationship("DigestRow")


class RunRow(Base):
    __tablename__ = "runs"

    id = Column(Integer, primary_key=True)
    started_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))
    finished_at = Column(DateTime(timezone=True))
    stage = Column(String)  # ingest, rank, send
    status = Column(String)  # ok, error
    detail = Column(Text)


_ENGINE = None
_ENGINE_LOCK = Lock()
_INIT_LOCK = Lock()
_INITIALIZED: bool = False
_SessionLocal = None
_SESSION_LOCK = Lock()


def _engine():
    global _ENGINE
    if _ENGINE is not None:
        return _ENGINE
    with _ENGINE_LOCK:
        if _ENGINE is not None:
            return _ENGINE
        ensure_data_dir()
        from .config import get_settings
        _ENGINE = create_engine(
            f"sqlite:///{get_settings().db_path}",
            future=True,
            connect_args={"check_same_thread": False},
        )

        @event.listens_for(_ENGINE, "connect")
        def _set_sqlite_pragma(dbapi_conn, _record):
            dbapi_conn.create_function("dd_article_doi", 1, article_doi, deterministic=True)
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA foreign_keys=ON")
            cur.execute("PRAGMA journal_mode=WAL")
            cur.execute("PRAGMA busy_timeout=5000")
            cur.close()

    return _ENGINE


def init_db() -> None:
    global _INITIALIZED
    if _INITIALIZED:
        return
    with _INIT_LOCK:
        if _INITIALIZED:
            return
        eng = _engine()
        Base.metadata.create_all(eng)
        _migrate_sqlite_schema(eng)
        _INITIALIZED = True


def _reset_init_for_testing() -> None:
    global _INITIALIZED, _ENGINE, _SessionLocal
    _INITIALIZED = False
    _ENGINE = None
    _SessionLocal = None


def _migrate_sqlite_schema(eng) -> None:
    """Add columns introduced after early local DBs were created.

    SQLite ``create_all`` creates missing tables but does not alter existing
    ones. Keep this intentionally small and additive so old local databases can
    open the web UI without manual reset.
    """
    if eng.dialect.name != "sqlite":
        return

    required_columns = {
        "items": {
            "abstract": "TEXT DEFAULT ''",
            "authors": "TEXT DEFAULT ''",
            "published_at": "DATETIME",
            "fetched_at": "DATETIME",
            "summary": "TEXT DEFAULT ''",
            "summary_signature": "VARCHAR",
            "summary_backend": "VARCHAR",
            "score": "FLOAT",
            "digest_id": "VARCHAR",
            "item_label": "VARCHAR",
            "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
        },
        "digests": {
            "created_at": "DATETIME",
            "item_count": "INTEGER DEFAULT 0",
            "sent_at": "DATETIME",
        },
        "votes": {
            "created_at": "DATETIME",
            "grade": "INTEGER",
        },
        "impressions": {
            "selected": "BOOLEAN NOT NULL DEFAULT 0",
            "viewed": "BOOLEAN NOT NULL DEFAULT 0",
            "primary_facet": "VARCHAR DEFAULT ''",
            "primary_facet_score": "FLOAT",
            "topic_score": "FLOAT",
        },
        # Added after the first carryover release; existing pins get NULL, which
        # `carryover_item_rows` treats as "pinned by an unknown digest" and still
        # injects.
        "carryover_items": {
            "pinned_digest_id": "VARCHAR",
        },
    }

    with eng.connect() as conn:
        vote_table_exists = conn.execute(
            text("SELECT 1 FROM sqlite_master WHERE type='table' AND name='votes'")
        ).first()
        duplicate_vote_groups = 0
        if vote_table_exists is not None:
            duplicate_vote_groups = int(
                conn.execute(
                    text(
                        "SELECT COUNT(*) FROM ("
                        "SELECT item_id FROM votes GROUP BY item_id HAVING COUNT(*) > 1"
                        ")"
                    )
                ).scalar_one()
            )

    # Keep one recoverable pre-migration snapshot before deleting legacy
    # duplicate vote rows. SQLite's backup API is safe with a WAL database.
    if duplicate_vote_groups:
        db_file = Path(str(eng.url.database or ""))
        backup_file = db_file.parent / "backups" / "digest-pre-v1.db"
        if db_file.exists() and not backup_file.exists():
            backup_file.parent.mkdir(parents=True, exist_ok=True)
            try:
                with closing(sqlite3.connect(db_file)) as source, closing(sqlite3.connect(backup_file)) as target:
                    source.backup(target)
            finally:
                # Closing native SQLite handles can checkpoint the source WAL
                # as well as writing the backup, outside SQLAlchemy's hooks.
                for database in (db_file, backup_file):
                    for suffix in ("", "-wal", "-journal"):
                        mark_private_state_changed(str(database) + suffix)

    with eng.begin() as conn:
        for table_name, columns in required_columns.items():
            exists = conn.execute(
                text("SELECT name FROM sqlite_master WHERE type='table' AND name=:name"),
                {"name": table_name},
            ).first()
            if exists is None:
                continue
            existing = {
                row[1]
                for row in conn.execute(text(f"PRAGMA table_info({table_name})")).all()
            }
            for column, ddl in columns.items():
                if column not in existing:
                    conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {column} {ddl}"))

        if vote_table_exists is not None:
            # Latest timestamp wins; id is the deterministic tie-breaker and
            # handles legacy rows whose created_at is NULL.
            conn.execute(
                text(
                    "DELETE FROM votes AS older WHERE EXISTS ("
                    "SELECT 1 FROM votes AS newer "
                    "WHERE newer.item_id = older.item_id AND ("
                    "COALESCE(newer.created_at, '') > COALESCE(older.created_at, '') "
                    "OR (COALESCE(newer.created_at, '') = COALESCE(older.created_at, '') "
                    "AND newer.id > older.id)))"
                )
            )
            unique_item_index = False
            for index_row in conn.execute(text("PRAGMA index_list(votes)")).all():
                if not bool(index_row[2]):
                    continue
                index_name = str(index_row[1]).replace('"', '""')
                columns = [
                    str(row[2])
                    for row in conn.execute(
                        text(f'PRAGMA index_info("{index_name}")')
                    ).all()
                ]
                if columns == ["item_id"]:
                    unique_item_index = True
                    break
            if not unique_item_index:
                conn.execute(
                    text("CREATE UNIQUE INDEX uq_votes_item_id ON votes(item_id)")
                )
        current_version = int(conn.execute(text("PRAGMA user_version")).scalar_one())
        if current_version < 1:
            conn.execute(text("PRAGMA user_version = 1"))


def session_factory():
    global _SessionLocal
    if _SessionLocal is None:
        with _SESSION_LOCK:
            if _SessionLocal is None:
                _SessionLocal = sessionmaker(bind=_engine(), expire_on_commit=False, future=True)
    return _SessionLocal


@contextmanager
def session_scope():
    s: Session = session_factory()()
    try:
        yield s
        s.commit()
    except Exception:
        s.rollback()
        raise
    finally:
        s.close()


# ---------- repo helpers ----------


def set_bookmark(item_id: int, saved: bool) -> bool:
    """Idempotently save or remove an item. False means the item does not exist."""
    return change_bookmarks([int(item_id)], saved) is not None


def _bookmark_item_key(item: ItemRow) -> str:
    """Distinguish source records even when SQLite recycles their primary key."""
    identity = json.dumps([item.id, item.source, item.external_id]).encode()
    return hashlib.blake2b(identity, digest_size=16).hexdigest()


def _bookmark_revision(item: ItemRow, bookmark: BookmarkRow, last_action: str | None) -> str:
    """Identify both the record on the card and that particular save of it."""
    stamp = bookmark.created_at.isoformat() if bookmark.created_at is not None else ""
    generation = f"{bookmark.id}/{stamp}/{last_action or ''}".encode()
    return _bookmark_item_key(item) + "." + hashlib.blake2b(generation, digest_size=16).hexdigest()


def _change_saved_work(s: Session, item_id: int, saved: bool, action: str, revisions: tuple[str, ...]) -> BookmarkChange:
    from .dedupe import group_publication_versions

    # A receipt survives on each affected item, even if pruning has since
    # deleted the displayed primary. Newly saved siblings can join the work
    # between rendering and clicking Remove.
    receipt = list(s.scalars(select(BookmarkRemovalRow).where(BookmarkRemovalRow.action == action)))
    if saved and not receipt:
        # No surviving action can establish that this numeric ID still belongs
        # to the paper on the card. An expired Undo cannot confirm any save.
        return BookmarkChange([], False, refresh_required=True)
    # SQLite may reuse a pruned item's numeric ID for an unrelated paper.
    # Once an action exists, its surviving receipts identify the original work.
    anchors = {row.item_id for row in receipt} or {item_id}
    sections = select(ItemRow.section).where(ItemRow.id.in_(anchors))
    candidates = select(ItemRow).where(ItemRow.section.in_(sections), or_(
        ItemRow.id.in_(anchors), ItemRow.id.in_(select(BookmarkRow.item_id)),
    ))
    rows = {item.id: item for item in s.scalars(candidates)}
    if not receipt:
        displayed_records = {token.partition(".")[0] for token in revisions}
        if item_id not in rows or _bookmark_item_key(rows[item_id]) not in displayed_records:
            return BookmarkChange([], False, refresh_required=True)
    work_ids = [iid for group in group_publication_versions(list(rows.values())) if anchors.intersection(group.item_ids)
                for iid in group.item_ids]
    if saved:
        for row in receipt:
            if row.bookmark_id is not None:
                s.execute(sqlite_insert(BookmarkRow).values(
                    id=row.bookmark_id, item_id=row.item_id, created_at=row.saved_at
                ).on_conflict_do_nothing(index_elements=["item_id"]))
            row.bookmark_id = row.saved_at = None
    current = s.execute(select(BookmarkRow, BookmarkRemovalRow)
                        .outerjoin(BookmarkRemovalRow, BookmarkRemovalRow.item_id == BookmarkRow.item_id)
                        .where(BookmarkRow.item_id.in_(work_ids))).all()
    keys = {bookmark.item_id: _bookmark_revision(rows[bookmark.item_id], bookmark, prior.action if prior else None)
            for bookmark, prior in current}
    # An Undo, a retry, or a stale card reports the current work. A second
    # deliberate Remove must use the revisions shown for its current versions.
    if saved or receipt or not set(keys.values()).issubset(revisions):
        can_undo = not saved and any(row.bookmark_id is not None for row in receipt)
        return BookmarkChange(work_ids, bool(current), can_undo, keys)
    for bookmark, previous in current:
        if previous is None:
            previous = BookmarkRemovalRow(item_id=bookmark.item_id)
            s.add(previous)
        previous.bookmark_id = bookmark.id
        previous.saved_at = bookmark.created_at
        previous.action = action
    if current:
        s.execute(delete(BookmarkRow).where(BookmarkRow.item_id.in_(keys)))
    return BookmarkChange(work_ids, False, bool(current))


def change_bookmarks(ids: list[int], saved: bool, action: str = "",
                     revisions: tuple[str, ...] = ()) -> BookmarkChange | None:
    """Change a work atomically. A Saved action can restore only what its own removal captured."""
    if not ids:
        return None
    init_db()
    with session_scope() as s:
        # Serialize the capture with any fresh save or Undo from another tab or process.
        s.execute(text("BEGIN IMMEDIATE"))
        if action:
            return _change_saved_work(s, ids[0], saved, action, revisions)
        existing = set(s.scalars(select(ItemRow.id).where(ItemRow.id.in_(ids))))
        if ids[0] not in existing:
            return None
        ids = [iid for iid in ids if iid in existing]
        current = {row.item_id: row for row in s.scalars(select(BookmarkRow).where(BookmarkRow.item_id.in_(ids)))}
        history = {row.item_id: row for row in s.scalars(
            select(BookmarkRemovalRow).where(BookmarkRemovalRow.item_id.in_(ids)))}
        for row in history.values():
            row.bookmark_id = row.saved_at = None
        if saved:
            missing = [iid for iid in ids if iid not in current]
            if missing:
                # SQLite can otherwise reuse a removed row ID, the tie-breaker for equal saved times.
                highest = max(s.scalar(select(func.max(BookmarkRow.id))) or 0,
                              s.scalar(select(func.max(BookmarkRemovalRow.bookmark_id))) or 0)
                s.execute(sqlite_insert(BookmarkRow), [
                    {"id": highest + offset, "item_id": iid} for offset, iid in enumerate(missing, 1)])
        elif current:
            # A fresh save can otherwise reuse the same SQLite ID and clock tick.
            generation = uuid.uuid4().hex
            for iid in current:
                if iid in history:
                    history[iid].action = generation
                else:
                    s.add(BookmarkRemovalRow(item_id=iid, action=generation))
            s.execute(delete(BookmarkRow).where(BookmarkRow.item_id.in_(current)))
        return BookmarkChange(ids, saved)


def bookmarked_item_ids(item_ids: Iterable[int]) -> set[int]:
    """Return the subset of item ids currently saved by the local reader."""
    ids = {int(item_id) for item_id in item_ids}
    if not ids:
        return set()
    init_db()
    with session_scope() as s:
        return {
            int(item_id)
            for item_id in s.execute(
                select(BookmarkRow.item_id).where(BookmarkRow.item_id.in_(ids))
            ).scalars()
        }


def set_item_known(item_id: int, known: bool) -> bool:
    """Idempotently flag/unflag an item as already known. False = no such item.

    Manual only: nothing in the pipeline writes this. A known item is dropped
    from every future digest even while it stays open and actionable.
    """
    init_db()
    with session_scope() as s:
        if s.get(ItemRow, int(item_id)) is None:
            return False
        if known:
            s.execute(
                sqlite_insert(KnownItemRow)
                .values(item_id=int(item_id))
                .on_conflict_do_nothing(index_elements=["item_id"])
            )
        else:
            s.execute(delete(KnownItemRow).where(KnownItemRow.item_id == int(item_id)))
    return True


def known_item_ids(item_ids: Iterable[int]) -> set[int]:
    """Return the subset of item ids the reader flagged as already known."""
    ids = {int(item_id) for item_id in item_ids}
    if not ids:
        return set()
    init_db()
    with session_scope() as s:
        return {
            int(item_id)
            for item_id in s.execute(
                select(KnownItemRow.item_id).where(KnownItemRow.item_id.in_(ids))
            ).scalars()
        }


def set_item_interested(item_id: int, interested: bool) -> bool:
    """Idempotently track/untrack an item's deadline. False = no such item."""
    init_db()
    with session_scope() as s:
        if s.get(ItemRow, int(item_id)) is None:
            return False
        if interested:
            s.execute(
                sqlite_insert(InterestedItemRow)
                .values(item_id=int(item_id))
                .on_conflict_do_nothing(index_elements=["item_id"])
            )
        else:
            s.execute(delete(InterestedItemRow).where(InterestedItemRow.item_id == int(item_id)))
    return True


def interested_item_ids(item_ids: Iterable[int]) -> set[int]:
    """Return the subset of item ids the reader marked Interested."""
    ids = {int(item_id) for item_id in item_ids}
    if not ids:
        return set()
    init_db()
    with session_scope() as s:
        return {
            int(item_id)
            for item_id in s.execute(
                select(InterestedItemRow.item_id).where(InterestedItemRow.item_id.in_(ids))
            ).scalars()
        }


def interested_items() -> list[ItemRow]:
    """Every tracked item, detached, oldest mark first."""
    init_db()
    with session_scope() as s:
        rows = list(s.scalars(
            select(ItemRow).join(InterestedItemRow, InterestedItemRow.item_id == ItemRow.id)
            .order_by(InterestedItemRow.created_at, InterestedItemRow.id)
        ))
        for row in rows:
            s.expunge(row)
        return rows


def exclude_known_items(rows: list[ItemRow]) -> list[ItemRow]:
    """Drop rows the reader manually flagged as known.

    Applied after ``exclude_previously_shown`` so it also overrides that
    function's standing funding/events shortlist, which never hides an active
    call merely because it was shown before.
    """
    ids = [int(r.id) for r in rows if r.id is not None]
    if not ids:
        return rows
    init_db()
    with session_scope() as s:
        known = {int(item_id) for item_id in s.execute(select(KnownItemRow.item_id)).scalars()}
    if not known:
        return rows
    return _exclude_identity_siblings(rows, known)


def _exclude_identity_siblings(
    rows: list[ItemRow], excluded_ids: set[int]
) -> list[ItemRow]:
    """Apply item-level feedback to duplicate rows from another provider."""
    if not excluded_ids:
        return rows
    from .dedupe import _title_copy_evidence, candidate_identity_keys

    # Feedback remains binding after its original provider row leaves the
    # candidate window or an earlier pipeline gate removes that row.
    with session_scope() as s:
        excluded_rows = s.execute(
            select(ItemRow).where(ItemRow.id.in_(excluded_ids))
        ).scalars().all()
    # Durable keys (DOI, PMID, arXiv, URL, notice number, event edition) name
    # one work. A same-day title alone counts only when dedupe would also join
    # the pair, so feedback never hides a reissued call, another edition or a
    # different paper that happens to share a title.
    durable: set[str] = set()
    by_title: dict[str, list[ItemRow]] = {}
    for excluded in excluded_rows:
        for key in candidate_identity_keys(excluded):
            if key.startswith("title_day:"):
                by_title.setdefault(key, []).append(excluded)
            else:
                durable.add(key)

    def is_sibling(row: ItemRow) -> bool:
        keys = candidate_identity_keys(row)
        if durable.intersection(keys):
            return True
        return any(
            _title_copy_evidence(row, keys, [excluded])
            for key in keys for excluded in by_title.get(key, ())
        )

    return [
        row
        for row in rows
        if row.id is None or (int(row.id) not in excluded_ids and not is_sibling(row))
    ]


def add_carryover_items(
    item_ids: Iterable[int], pinned_digest_id: str | None = None
) -> int:
    """Pin items for one more ranking pass at a LATER brew. Returns rows added.

    ``pinned_digest_id`` records which digest the reader pinned from so the
    pipeline can skip (and preserve) pins during a same-day re-brew.
    """
    ids = {int(item_id) for item_id in item_ids}
    if not ids:
        return 0
    init_db()
    added = 0
    with session_scope() as s:
        existing = {
            int(item_id)
            for item_id in s.execute(
                select(ItemRow.id).where(ItemRow.id.in_(ids))
            ).scalars()
        }
        for item_id in sorted(existing):
            result = s.execute(
                sqlite_insert(CarryoverItemRow)
                .values(item_id=item_id, pinned_digest_id=pinned_digest_id)
                .on_conflict_do_nothing(index_elements=["item_id"])
            )
            added += int(result.rowcount or 0)
    return added


def carryover_item_ids() -> set[int]:
    """Item ids currently pinned for the next brew."""
    init_db()
    with session_scope() as s:
        return {
            int(item_id)
            for item_id in s.execute(select(CarryoverItemRow.item_id)).scalars()
        }


def carryover_item_rows(exclude_digest_id: str | None = None) -> list[ItemRow]:
    """Return pinned items as detached rows for candidate injection.

    ``exclude_digest_id`` withholds pins made from THAT digest, so re-brewing the
    same day leaves them intact for the next real brew.
    """
    init_db()
    with session_scope() as s:
        stmt = (
            select(ItemRow)
            .join(CarryoverItemRow, CarryoverItemRow.item_id == ItemRow.id)
            .order_by(CarryoverItemRow.id)
        )
        if exclude_digest_id is not None:
            stmt = stmt.where(
                or_(
                    CarryoverItemRow.pinned_digest_id.is_(None),
                    CarryoverItemRow.pinned_digest_id != exclude_digest_id,
                )
            )
        rows = s.execute(stmt).scalars().all()
        for row in rows:
            s.expunge(row)
        return list(rows)


def clear_carryover_items(item_ids: Iterable[int]) -> None:
    """Consume pinned entries once their one extra evaluation has happened."""
    ids = {int(item_id) for item_id in item_ids}
    if not ids:
        return
    init_db()
    with session_scope() as s:
        s.execute(delete(CarryoverItemRow).where(CarryoverItemRow.item_id.in_(ids)))


def _paper_doi_fields():
    # Older feeds can supply a DOI in any of these three identity fields.
    metadata = case((func.json_valid(ItemRow.metadata_json), ItemRow.metadata_json), else_="{}")
    values = (ItemRow.external_id, ItemRow.url, func.json_extract(metadata, "$.doi"))
    return tuple(func.dd_article_doi(value) for value in values)


def _archived_paper_titles(wanted: set[str]) -> dict[str, str]:
    """Look for the DOI's own title first, then its retained edition's representative."""
    from .config import get_settings

    if not Path(get_settings().db_path).is_file():
        return {}
    init_db()
    fields = _paper_doi_fields()
    papers = (select(ItemRow.title, *fields)
              .where(ItemRow.section == "research", or_(*(field.in_(wanted) for field in fields)))
              .order_by(ItemRow.id))
    titles: dict[str, str] = {}
    with session_scope() as session:
        for title, *dois in session.execute(papers):
            if title and title.strip():
                for doi in wanted.intersection(dois):
                    titles.setdefault(doi, " ".join(title.split()))
        remaining = wanted.difference(titles)
        if not remaining:
            return titles
        features = (
            select(ItemRow.title, DigestItemFeatureRow.features_json)
            .join(DigestItemFeatureRow, DigestItemFeatureRow.item_id == ItemRow.id)
            .where(ItemRow.section == "research", DigestItemFeatureRow.features_json.contains('"publication_versions"'))
            .order_by(DigestItemFeatureRow.digest_id.desc(), ItemRow.id)
        )
        for title, payload in session.execute(features):
            if not title or not title.strip():
                continue
            for link in recorded_version_links(payload):
                for doi in remaining.intersection(version_dois(link)):
                    titles[doi] = " ".join(title.split())
                    remaining.remove(doi)
            if not remaining:
                break
    return titles


def resolve_paper_examples(entries: list[str]) -> tuple[list[str], list[str]]:
    """Return usable local paper titles or descriptions and the identifiers still missing."""
    identified = {entry: doi for entry in entries if (doi := normalize_doi(entry))}
    if not identified:
        return entries, []
    titles = _archived_paper_titles(set(identified.values()))
    resolved, missing = [], []
    for entry in entries:
        title = titles.get(identified[entry]) if entry in identified else entry
        if title is None:
            missing.append(entry)
        elif title not in resolved:
            resolved.append(title)
    return resolved, missing


def _bookmark_match(query: str):
    term = str(query or "").strip()
    if not term:
        return true()
    if doi := normalize_doi(term):
        return or_(*(field == doi for field in _paper_doi_fields()))
    fields = (ItemRow.title, ItemRow.source, ItemRow.abstract, ItemRow.summary, ItemRow.authors, ItemRow.url)
    return or_(*(column.icontains(term, autoescape=True) for column in fields))


def saved_library_rows(session: Session, query: str):
    """Keep every saved version for grouping, alongside its individual search match."""
    query_rows = (
        select(ItemRow, BookmarkRow, _bookmark_match(query), BookmarkRemovalRow.action)
        .join(BookmarkRow, BookmarkRow.item_id == ItemRow.id)
        .outerjoin(BookmarkRemovalRow, BookmarkRemovalRow.item_id == ItemRow.id)
        .order_by(BookmarkRow.created_at.desc(), BookmarkRow.id.desc())
    )
    return [(item, bookmark.created_at, match, _bookmark_revision(item, bookmark, action))
            for item, bookmark, match, action in session.execute(query_rows)]


def count_bookmarks(query: str = "") -> int:
    """Count the complete saved library, using the same search as its pages."""
    init_db()
    with session_scope() as s:
        stmt = select(func.count(BookmarkRow.id)).join(ItemRow, ItemRow.id == BookmarkRow.item_id)
        return int(s.scalar(stmt.where(_bookmark_match(query))) or 0)


def search_bookmarks(query: str = "", limit: int = 200, *, offset: int = 0) -> list[SavedItem]:
    """Return saved items newest-first, optionally matching their readable text."""
    init_db()
    with session_scope() as s:
        stmt = select(BookmarkRow, ItemRow).join(
            ItemRow, ItemRow.id == BookmarkRow.item_id
        )
        stmt = stmt.where(_bookmark_match(query))
        rows = s.execute(
            stmt.order_by(BookmarkRow.created_at.desc(), BookmarkRow.id.desc()).limit(
                max(1, min(int(limit), 500))
            ).offset(max(0, int(offset)))
        ).all()
        return [
            SavedItem(
                item_id=int(item.id),
                title=item.title or "",
                url=item.url or "",
                source=item.source or "",
                section=item.section or "",
                summary=item.summary or "",
                published_at=item.published_at,
                saved_at=bookmark.created_at,
                metadata=item_metadata(item),
            )
            for bookmark, item in rows
        ]


def _opportunity_snapshot_json(metadata: dict) -> str:
    """Canonical material details, excluding per-fetch verification timestamps."""
    stable = {key: value for key, value in metadata.items() if key != "verified_at"}
    return json.dumps(stable, sort_keys=True, separators=(",", ":"), default=str)


def _preprint_version(metadata: dict) -> int:
    value = str(metadata.get("preprint_version") or "")
    return int(value) if value.isascii() and value.isdecimal() else 0


def observed_withdrawal_keys(notices: Iterable[Item]) -> set[str]:
    from .dedupe import withdrawal_keys

    return {key for notice in notices
            if notice.section == "research" and notice.metadata.get("is_retracted") is True
            for key in withdrawal_keys(notice)}


def stored_withdrawal_keys() -> set[str]:
    init_db()
    with session_scope() as session:
        return set(session.scalars(select(ResearchWithdrawalRow.identity_key)))


def mark_research_withdrawn(notices: Iterable[Item]) -> int:
    """Apply observed withdrawals to cached strong-identity matches, retaining history.

    Notices never create recommendable rows or count toward live research supply.
    A DOI links the withdrawn preprint itself, not its separately published DOI.
    """
    from .dedupe import withdrawal_keys

    keys = observed_withdrawal_keys(notices)
    if not keys:
        return 0
    init_db()
    changed = 0
    with session_scope() as session:
        session.execute(sqlite_insert(ResearchWithdrawalRow).on_conflict_do_nothing(),
                        [{"identity_key": key} for key in sorted(keys)])
        for row in session.scalars(select(ItemRow).where(ItemRow.section == "research")):
            if keys.isdisjoint(withdrawal_keys(row)):
                continue
            metadata = item_metadata(row)
            if metadata.get("is_retracted") is True:
                continue
            row.metadata_json = json.dumps(
                {**metadata, "is_retracted": True, "preprint_type": "withdrawn"},
                sort_keys=True, separators=(",", ":"),
            )
            row.summary = ""
            row.summary_signature = None
            row.summary_backend = None
            changed += 1
    return changed


def upsert_items(items: Iterable[Item]) -> int:
    """Insert items and conservatively refresh richer metadata on duplicates."""
    init_db()
    seen_keys: set[tuple[str, str]] = set()
    inserted = 0
    # One prepared core statement for every row: building an ORM insert per
    # paper spent most of a first brew's save time compiling SQL.
    insert_item = sqlite_insert(ItemRow.__table__).on_conflict_do_nothing(
        index_elements=["source", "external_id"]
    )
    from .dedupe import withdrawal_keys

    with session_scope() as s:
        withdrawn = set(s.scalars(select(ResearchWithdrawalRow.identity_key)))
        for it in items:
            if withdrawn and it.section == "research" and not withdrawn.isdisjoint(withdrawal_keys(it)):
                continue
            key = (it.source, it.external_id)
            if key in seen_keys and not _preprint_version(it.metadata or {}):
                continue
            seen_keys.add(key)
            metadata_json = json.dumps(
                it.metadata or {}, sort_keys=True, separators=(",", ":"), default=str
            )
            result = s.execute(insert_item, {
                "source": it.source,
                "section": it.section,
                "external_id": it.external_id,
                "url": it.url,
                "title": it.title,
                "abstract": it.abstract,
                "authors": it.authors,
                "published_at": it.published_at,
                "metadata_json": metadata_json,
            })
            if result.rowcount:
                inserted += 1
                if it.section not in {"opportunities", "events"}:
                    # A new research or news row has nothing to merge; reading
                    # it back cost one query per paper on every brew.
                    continue
            row = s.execute(
                select(ItemRow).where(
                    ItemRow.source == it.source,
                    ItemRow.external_id == it.external_id,
                )
            ).scalar_one()
            if it.section in {"opportunities", "events"}:
                if not result.rowcount:
                    content_changed = (
                        row.title != it.title or row.abstract != it.abstract
                    )
                    row.url = it.url
                    row.title = it.title
                    row.abstract = it.abstract
                    row.authors = it.authors
                    row.published_at = it.published_at
                    row.metadata_json = metadata_json
                    # A fellowship call moves between Funding and Events &
                    # Calls with the reader's sections, so it stays visible when
                    # one is switched off; the row id (and its ratings) stays
                    # the same, and impressions keep the section they were
                    # shown in.
                    row.section = it.section
                    # Verification keeps open records in the candidate window;
                    # immutable snapshots below record each official version for
                    # ``opportunity_history``.
                    row.fetched_at = datetime.now(timezone.utc)
                    if content_changed:
                        row.summary = ""
                        row.summary_signature = None
                        row.summary_backend = None
                snapshot_json = _opportunity_snapshot_json(it.metadata or {})
                details_hash = hashlib.sha256(snapshot_json.encode("utf-8")).hexdigest()
                snapshot_stmt = (
                    sqlite_insert(OpportunitySnapshotRow)
                    .values(
                        item_id=int(row.id),
                        details_hash=details_hash,
                        details_json=snapshot_json,
                    )
                    .on_conflict_do_nothing(
                        index_elements=["item_id", "details_hash"]
                    )
                )
                s.execute(snapshot_stmt)
            elif not result.rowcount:
                old_metadata = item_metadata(row)
                incoming_metadata = it.metadata or {}
                old_version = _preprint_version(old_metadata)
                incoming_version = _preprint_version(incoming_metadata)
                if old_version and incoming_version and incoming_version < old_version:
                    continue
                authoritative_revision = incoming_version > old_version
                old_title = (row.title or "").strip()
                old_abstract = (row.abstract or "").strip()
                new_title = (it.title or "").strip()
                new_abstract = (it.abstract or "").strip()
                content_changed = False

                # Prefer clearly richer text, including repaired titles whose
                # word boundaries were collapsed by an upstream provider.
                if new_title and (
                    authoritative_revision or not old_title
                    or len(new_title) > len(old_title) + 5
                    or (
                        len(new_title) >= int(len(old_title) * 0.8)
                        and len(new_title.split()) > len(old_title.split())
                    )
                ):
                    content_changed = new_title != old_title
                    row.title = new_title
                if (new_abstract or authoritative_revision) and (
                    authoritative_revision or not old_abstract or len(new_abstract) > len(old_abstract) + 80
                ):
                    content_changed = content_changed or new_abstract != old_abstract
                    row.abstract = new_abstract
                if not (row.authors or "").strip() and (it.authors or "").strip():
                    row.authors = it.authors
                old_date_source = old_metadata.get("publication_date_source")
                new_date_source = incoming_metadata.get("publication_date_source")
                replace_publication_date = (
                    it.section == "research" and new_date_source == "published"
                    and old_date_source != "published" and it.published_at is not None
                )
                if (row.published_at is None or replace_publication_date) and it.published_at is not None:
                    row.published_at = it.published_at
                if (
                    (not row.url or not str(row.url).startswith(("http://", "https://")))
                    and str(it.url or "").startswith(("http://", "https://"))
                ):
                    row.url = it.url
                merged_metadata = {**old_metadata, **incoming_metadata}
                from .publications import companion_metadata

                for facts in (companion_metadata(row), companion_metadata(it)):
                    for field, values in facts.items():
                        existing = merged_metadata.get(field, [])
                        existing = list(existing) if isinstance(existing, list) else []
                        for value in values:
                            if value not in existing:
                                existing.append(value)
                        merged_metadata[field] = existing
                if it.section == "research" and old_date_source == "published" and row.published_at is not None:
                    # A later RSS update must not relabel the retained publication
                    # timestamp, even when the rest of the metadata refreshes.
                    merged_metadata["publication_date_source"] = "published"
                # Missing/generic annotations do not establish a changed record
                # identity. Keep explicit publication genres and exclusion evidence
                # while allowing unrelated metadata to refresh normally.
                from .rank.source_quality import research_publication_metadata

                publication_facts = research_publication_metadata(row)
                if publication_facts.get("is_retracted") is True:
                    merged_metadata["is_retracted"] = True
                if publication_facts.get("publication_types"):
                    types = merged_metadata.get("publication_types", [])
                    types = [value for value in types if isinstance(value, str)] if isinstance(types, list) else []
                    existing_types = {value.strip().casefold() for value in types}
                    merged_metadata["publication_types"] = types + sorted(
                        set(publication_facts["publication_types"]) - existing_types
                    )
                if publication_facts.get("publication_type_evidence"):
                    evidence = merged_metadata.get("publication_type_evidence", [])
                    evidence = list(evidence) if isinstance(evidence, list) else []
                    for claim in publication_facts["publication_type_evidence"]:
                        if claim not in evidence:
                            evidence.append(claim)
                    merged_metadata["publication_type_evidence"] = evidence
                if merged_metadata != old_metadata:
                    row.metadata_json = json.dumps(
                        merged_metadata,
                        sort_keys=True,
                        separators=(",", ":"),
                        default=str,
                    )
                from .publications import retraction_label

                if retraction_label(row) or (content_changed and authoritative_revision):
                    # Explicit corrections/withdrawals invalidate old claims
                    # immediately, even when only metadata has changed.
                    row.summary = ""
                    row.summary_signature = None
                    row.summary_backend = None
                elif content_changed:
                    # Ordinary richer feed text invalidates cache reuse, but
                    # cannot erase a previously readable summary on a failed
                    # or cancelled Brew. Publication replaces it atomically.
                    row.summary_signature = None
    return inserted


def item_metadata(row: ItemRow) -> dict:
    try:
        value = json.loads(row.metadata_json or "{}")
    except (TypeError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _publication_companion_rows(session: Session) -> list[ItemRow]:
    # Restrict deserialization to records that actually carry relationship
    # metadata. Publication dates do not constrain links to archived papers.
    return list(session.scalars(select(ItemRow).where(or_(
        ItemRow.metadata_json.contains('"companion_of_doi'),
        ItemRow.metadata_json.contains('"is-commentary-on"'),
        ItemRow.metadata_json.contains('"is-review-of"'),
    )).order_by(ItemRow.id)))


def persist_publication_metadata(rows: Iterable[ItemRow]) -> None:
    """Persist only publication evidence/cache fields, preserving all user state."""
    from .publication_enrichment import merge_publication_metadata

    init_db()
    with session_scope() as session:
        for incoming in rows:
            if incoming.id is None:
                continue
            saved = session.get(ItemRow, int(incoming.id))
            if saved is None:
                continue
            evidence = item_metadata(incoming)
            metadata = merge_publication_metadata(item_metadata(saved), evidence)
            if isinstance(evidence.get("publication_enrichment"), dict):
                metadata["publication_enrichment"] = evidence["publication_enrichment"]
            saved.metadata_json = json.dumps(metadata, sort_keys=True, separators=(",", ":"))
            from .publications import retraction_label

            if retraction_label(saved):
                saved.summary = ""
                saved.summary_signature = None
                saved.summary_backend = None


def load_publication_companions(rows: Iterable[ItemRow]) -> dict[int, list[dict]]:
    """Load evidenced companion links across dates, without merging work IDs."""
    from .publications import companion_entries

    parents = list(rows)
    if not parents:
        return {}
    init_db()
    with session_scope() as session:
        return companion_entries(parents, _publication_companion_rows(session))


def exclude_publication_companions(rows: list[ItemRow], *, session: Session | None = None) -> list[ItemRow]:
    """Also suppress generic copies of companions evidenced by an older source."""
    from .dedupe import candidate_identity_keys
    from .publications import is_companion

    if not rows:
        return []
    if session is None:
        init_db()

    def durable_keys(row):
        try:
            return {key for key in candidate_identity_keys(row)
                    if key.startswith(("doi:", "pmid:", "arxiv:", "url:"))}
        except ValueError:
            # Malformed feed URLs must not break rendering or establish a
            # guessed identity. Explicit companion metadata still applies.
            return set()

    with (nullcontext(session) if session is not None else session_scope()) as read_session:
        companion_keys = {
            key for row in _publication_companion_rows(read_session) if is_companion(row)
            for key in durable_keys(row)
        }
    return [row for row in rows if not is_companion(row)
            and not companion_keys.intersection(durable_keys(row))]


def opportunity_history(item_id: int) -> list[dict]:
    """Return immutable structured versions for one opportunity, oldest first."""
    init_db()
    with session_scope() as s:
        rows = (
            s.execute(
                select(OpportunitySnapshotRow)
                .where(OpportunitySnapshotRow.item_id == int(item_id))
                .order_by(OpportunitySnapshotRow.id.asc())
            )
            .scalars()
            .all()
        )
    history: list[dict] = []
    for row in rows:
        try:
            value = json.loads(row.details_json or "{}")
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(value, dict):
            history.append(value)
    return history


def recent_items(days: int = 2) -> list[ItemRow]:
    init_db()
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=days)
    # Publication APIs occasionally report a next-day issue date because of
    # timezone differences. Allow that small skew, but reject malformed or
    # scheduled dates months/years ahead so they do not remain "recent" forever.
    future_cutoff = now + timedelta(days=1)
    with session_scope() as s:
        rows = (
            s.execute(
                select(ItemRow)
                .where(
                    or_(
                        and_(
                            ItemRow.section.in_(("opportunities", "events")),
                            ItemRow.fetched_at >= cutoff,
                        ),
                        and_(
                            ItemRow.published_at >= cutoff,
                            ItemRow.published_at <= future_cutoff,
                        ),
                        (ItemRow.published_at.is_(None) & (ItemRow.fetched_at >= cutoff)),
                    )
                )
                .order_by(func.coalesce(ItemRow.published_at, ItemRow.fetched_at).desc())
            )
            .scalars()
            .all()
        )
        # detach for use after session close
        for r in rows:
            s.expunge(r)
        return list(rows)


def exclude_reviewed_items(rows: list[ItemRow]) -> list[ItemRow]:
    """Drop rows the user has already reviewed (voted 0 or -1).

    Up-voted (+1) items are kept so they can reappear in backfill runs and
    continue training the LR without being silently excluded.  Neutral and
    down-voted items have been explicitly dismissed and should not resurface.
    """
    ids = [int(r.id) for r in rows if r.id is not None]
    if not ids:
        return rows
    reviewed = {
        item_id
        for item_id, value in _latest_vote_values().items()
        if value != 1
    }
    if not reviewed:
        return rows
    return _exclude_identity_siblings(rows, reviewed)


def _latest_vote_values() -> dict[int, int]:
    """Return latest stored vote values, tolerating legacy duplicate rows."""
    with session_scope() as s:
        rows = s.execute(
            select(VoteRow.item_id, VoteRow.value)
            .order_by(VoteRow.item_id, VoteRow.created_at.desc(), VoteRow.id.desc())
        ).all()
    latest: dict[int, int] = {}
    for item_id, value in rows:
        iid = int(item_id)
        if iid not in latest:
            latest[iid] = int(value)
    return latest


def exclude_previously_shown(
    rows: list[ItemRow],
    days_lookback: int = 30,
    exclude_digest_id: str | None = None,
) -> list[ItemRow]:
    """Drop any row that already appeared in an earlier digest.

    A daily digest should feel fresh: once an item has been surfaced to the
    reader in a prior brew, it should not resurface — regardless of whether the
    reader voted on it. The previous "only hide explicitly-dismissed items shown
    in *sent* digests" rule failed for local usage, where brews are previewed in
    the web UI and never marked ``sent_at``; nothing was ever suppressed, so
    yesterday's items reappeared today.

    We now suppress on membership in ANY current digest, a confirmed email,
    or a viewed, selected browser impression within ``days_lookback`` (matching the 30-day item
    retention). Funding calls and events are standing, deadline-bound shortlists:
    prior display alone never hides an otherwise active call. Their actionability,
    topic, explicit feedback, and ``known`` gates still run on every brew.
    ``exclude_digest_id`` keeps re-brewing the current day from hiding items
    already shown that day.
    """
    ids = [int(r.id) for r in rows if r.id is not None]
    if not ids:
        return rows
    cutoff = datetime.now(timezone.utc) - timedelta(days=days_lookback)
    with session_scope() as s:
        stmt = (
            select(DigestItemRow.item_id)
            .join(DigestRow, DigestRow.id == DigestItemRow.digest_id)
            .where(
                DigestRow.created_at >= cutoff,
                DigestItemRow.item_id.in_(ids),
            )
        )
        if exclude_digest_id is not None:
            stmt = stmt.where(DigestItemRow.digest_id != exclude_digest_id)
        shown_ids = {int(item_id) for item_id in s.execute(stmt).scalars()}
        impression_stmt = select(ImpressionRow.item_id).where(
            ImpressionRow.created_at >= cutoff,
            ImpressionRow.selected.is_(True),
            ImpressionRow.viewed.is_(True),
            ImpressionRow.item_id.in_(ids),
        )
        if exclude_digest_id is not None:
            impression_stmt = impression_stmt.where(
                ImpressionRow.digest_id != exclude_digest_id
            )
        shown_ids.update(
            int(item_id) for item_id in s.execute(impression_stmt).scalars()
        )
        email_stmt = select(EmailDigestItemRow.item_id).where(
            EmailDigestItemRow.sent_at >= cutoff,
            EmailDigestItemRow.item_id.in_(ids),
        )
        if exclude_digest_id is not None:
            email_stmt = email_stmt.where(EmailDigestItemRow.digest_id != exclude_digest_id)
        shown_ids.update(int(item_id) for item_id in s.execute(email_stmt).scalars())
        deadline_ids = {
            int(row.id)
            for row in rows
            if row.id is not None
            and (row.section or "") in {"opportunities", "events"}
        }
        shown_ids -= deadline_ids
    if not shown_ids:
        return rows
    return [r for r in rows if r.id is None or int(r.id) not in shown_ids]


def prune(days: int) -> int:
    """Delete items older than ``days``, but preserve voted, saved, known or tracked items.

    Voted items are kept so the LR ranker retains its training signal; saved
    items are kept so the reading archive remains durable after normal
    rotation; items flagged known are kept so a re-ingested funding call still
    matches an existing row and stays suppressed; Interested items are kept so
    their deadlines stay tracked; pinned carryover items are kept
    so a promised extra ranking pass is not deleted before it happens. Retained
    impression history also protects candidates displaced by a later rebrew.
    Append-only feedback protects rated items even if a current vote is removed.
    """
    init_db()
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    with session_scope() as s:
        voted_subq = select(VoteRow.item_id).distinct().scalar_subquery()
        feedback_subq = select(FeedbackEventRow.item_id).distinct().scalar_subquery()
        bookmarked_subq = select(BookmarkRow.item_id).distinct().scalar_subquery()
        known_subq = select(KnownItemRow.item_id).distinct().scalar_subquery()
        interested_subq = select(InterestedItemRow.item_id).distinct().scalar_subquery()
        carryover_subq = (
            select(CarryoverItemRow.item_id).distinct().scalar_subquery()
        )
        digest_item_subq = select(DigestItemRow.item_id).distinct().scalar_subquery()
        email_item_subq = select(EmailDigestItemRow.item_id).distinct().scalar_subquery()
        impression_item_subq = select(ImpressionRow.item_id).distinct().scalar_subquery()
        stmt = delete(ItemRow).where(
            ItemRow.fetched_at < cutoff,
            ItemRow.id.not_in(voted_subq),
            ItemRow.id.not_in(feedback_subq),
            ItemRow.id.not_in(bookmarked_subq),
            ItemRow.id.not_in(known_subq),
            ItemRow.id.not_in(interested_subq),
            ItemRow.id.not_in(carryover_subq),
            ItemRow.id.not_in(digest_item_subq),
            ItemRow.id.not_in(email_item_subq),
            ItemRow.id.not_in(impression_item_subq),
        )
        # A retained paper's associated explanation is part of its reading
        # archive, even though the explanation never occupied a digest slot.
        from .publications import companion_entries

        companions = _publication_companion_rows(s)
        if companions:
            protected = list(s.scalars(select(ItemRow).where(or_(
                ItemRow.fetched_at >= cutoff,
                ItemRow.id.in_(voted_subq), ItemRow.id.in_(feedback_subq),
                ItemRow.id.in_(bookmarked_subq), ItemRow.id.in_(known_subq),
                ItemRow.id.in_(interested_subq),
                ItemRow.id.in_(carryover_subq), ItemRow.id.in_(digest_item_subq),
                ItemRow.id.in_(email_item_subq), ItemRow.id.in_(impression_item_subq),
            ))))
            retained_children = {
                child["item_id"] for children in companion_entries(protected, companions).values()
                for child in children if child.get("item_id") is not None
            }
            if retained_children:
                stmt = stmt.where(ItemRow.id.not_in(retained_children))
        result = s.execute(stmt)
        return result.rowcount or 0


def prune_old_digests(days: int) -> int:
    """Remove digest metadata rows older than ``days``.  Returns count deleted."""
    init_db()
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    with session_scope() as s:
        result = s.execute(delete(DigestRow).where(DigestRow.created_at < cutoff))
        return result.rowcount or 0


logger = logging.getLogger(__name__)


def _dedupe_labeled_items(digest_id: str, labeled_items: list[tuple]) -> list[tuple]:
    """Drop repeated slate entries, loudly.

    digest_items carries unique constraints on (digest_id, item_id) and
    (digest_id, item_label). A repeated entry therefore surfaced as an opaque
    autoflush IntegrityError naming neither the duplicate nor where it came
    from, and it aborted the whole brew -- a selection bug upstream cost a full
    day's digest before it was traced. Keep the first occurrence so the reader
    still gets a digest, and log the rest at ERROR so the upstream defect stays
    visible instead of being silently absorbed.
    """
    seen_ids: set[int] = set()
    seen_labels: set[str] = set()
    kept: list[tuple] = []
    dropped: list[tuple[str, int]] = []
    for item in labeled_items:
        try:
            label, item_id = str(item[0]), int(item[1])
        except (TypeError, ValueError, IndexError):
            kept.append(item)
            continue
        if item_id in seen_ids or label in seen_labels:
            dropped.append((label, item_id))
            continue
        seen_ids.add(item_id)
        seen_labels.add(label)
        kept.append(item)
    if dropped:
        logger.error(
            "digest %s: dropped %d duplicate slate entries %s -- "
            "this indicates a selection bug upstream, not a data problem",
            digest_id,
            len(dropped),
            dropped,
        )
    return kept


def write_digest(digest_id: str, labeled_items: list[tuple]) -> None:
    """Persist digest item assignments.

    ``labeled_items`` accepts ``(label, item_id)`` for backwards compatibility
    or ``(label, item_id, score)`` so ranked rows can carry their final score to
    the web/email renderers.
    """
    init_db()
    labeled_items = _dedupe_labeled_items(digest_id, labeled_items)
    with session_scope() as s:
        digest = s.get(DigestRow, digest_id)
        if digest is None:
            s.add(DigestRow(id=digest_id, item_count=len(labeled_items)))
        else:
            # Preserve sent_at while allowing dry-run reruns to refresh preview rows.
            digest.item_count = len(labeled_items)
        previous = (
            s.execute(select(ItemRow).where(ItemRow.digest_id == digest_id))
            .scalars()
            .all()
        )
        for row in previous:
            row.digest_id = None
            row.item_label = None
        for item in labeled_items:
            label, item_id = item[0], item[1]
            score = item[2] if len(item) >= 3 else None
            row = s.get(ItemRow, item_id)
            if row is not None:
                row.digest_id = digest_id
                row.item_label = label
                if score is not None:
                    row.score = float(score)
        s.execute(delete(DigestItemRow).where(DigestItemRow.digest_id == digest_id))
        for item in labeled_items:
            label, item_id = item[0], item[1]
            score = item[2] if len(item) >= 3 else None
            if s.get(ItemRow, int(item_id)) is not None:
                s.add(
                    DigestItemRow(
                        digest_id=digest_id,
                        item_id=int(item_id),
                        item_label=str(label),
                        score=float(score) if score is not None else None,
                    )
                )


def write_digest_features(
    digest_id: str,
    feature_rows: list[tuple[str, int, float, dict]],
) -> None:
    """Persist rank-feature snapshots for the local web UI.

    Each tuple is ``(label, item_id, final_score, features)``. Features are
    stored as JSON so the ranker can evolve without requiring DB migrations.
    """
    init_db()
    with session_scope() as s:
        if s.get(DigestRow, digest_id) is None:
            s.add(DigestRow(id=digest_id, item_count=len(feature_rows)))
        # A same-day rebrew replaces the slate: drop feature rows for items no
        # longer featured under this digest_id so the table does not accumulate the
        # UNION of every rebrew's candidates (which distorted offline evaluation).
        # This DELETE must run even when ``feature_rows`` is empty — an early
        # `return` before it left stale rows behind after a zero-result rebrew
        # (displayed=0 but features=1), so it runs regardless of the new slate size.
        new_ids = [int(item_id) for _, item_id, _, _ in feature_rows]
        s.execute(
            delete(DigestItemFeatureRow).where(
                DigestItemFeatureRow.digest_id == digest_id,
                DigestItemFeatureRow.item_id.notin_(new_ids),
            )
        )
        for label, item_id, final_score, features in feature_rows:
            payload = json.dumps(features or {}, sort_keys=True)
            stmt = (
                sqlite_insert(DigestItemFeatureRow)
                .values(
                    digest_id=digest_id,
                    item_id=int(item_id),
                    item_label=label,
                    final_score=float(final_score),
                    features_json=payload,
                    created_at=datetime.now(timezone.utc),
                )
                .on_conflict_do_update(
                    index_elements=["digest_id", "item_id"],
                    set_={
                        "item_label": label,
                        "final_score": float(final_score),
                        "features_json": payload,
                        "created_at": datetime.now(timezone.utc),
                    },
                )
            )
            s.execute(stmt)


def write_impressions(
    digest_id: str,
    impression_rows: list[tuple],
    model_version: str | None = None,
    run_id: str | None = None,
) -> str:
    """Append one brew RUN's impressions to the immutable impression log.

    Each tuple is ``(section, item_id, position, final_score)`` or, to log the
    scored candidate pool for A/B, ``(section, item_id, position, final_score,
    selected)`` where ``selected`` marks whether the item made the final slate.
    Two further optional elements carry per-candidate facet attribution so the
    coverage harness can measure the unselected pool:
    ``(section, item_id, position, final_score, selected, primary_facet,
    primary_facet_score, topic_score)`` — ``primary_facet`` (str, "" when
    absent) and its raw per-facet cosine are distinct from ``topic_score``, the
    overall profile relevance cosine used by the topic gate.
    When ``selected`` is omitted it defaults to True (a selected-slate row). A
    fresh ``run_id`` is minted per call (unless supplied) so a rebrew of the same
    ``digest_id`` ADDS a new run's rows rather than replacing prior runs — this
    is the append-only counterpart to ``write_digest`` (which is destructive).
    Returns the ``run_id`` used.
    """
    init_db()
    # uuid4 is fine in normal Python; callers may pass an explicit id if they
    # need a deterministic/timestamp-derived one in a restricted context.
    run_id = run_id or uuid.uuid4().hex
    with session_scope() as s:
        if s.get(DigestRow, digest_id) is None:
            s.add(DigestRow(id=digest_id, item_count=len(impression_rows)))
        now = datetime.now(timezone.utc)
        for row in impression_rows:
            section, item_id, position, final_score = row[0], row[1], row[2], row[3]
            selected = bool(row[4]) if len(row) >= 5 else True
            primary_facet = str(row[5]) if len(row) >= 6 else ""
            # Keep the prior 7-tuple contract: its final value was topic_score.
            # The new per-facet score is present only in the explicit 8-tuple.
            primary_facet_score = (
                float(row[6]) if len(row) >= 8 and row[6] is not None else None
            )
            topic_score = (
                float(row[7]) if len(row) >= 8 and row[7] is not None
                else float(row[6]) if len(row) == 7 and row[6] is not None
                else None
            )
            s.add(
                ImpressionRow(
                    run_id=run_id,
                    digest_id=digest_id,
                    item_id=int(item_id),
                    section=str(section or ""),
                    position=int(position),
                    final_score=float(final_score) if final_score is not None else None,
                    model_version=model_version,
                    selected=selected,
                    primary_facet=primary_facet,
                    primary_facet_score=primary_facet_score,
                    topic_score=topic_score,
                    created_at=now,
                )
            )
    return run_id


def mark_impressions_viewed(
    digest_id: str, visible_item_ids: Iterable[int] | None = None
) -> int:
    """Mark the LATEST run's SELECTED impression rows for ``digest_id`` as viewed.

    Called from the web digest view so the ``viewed`` flag reflects that the
    reader actually opened this digest. Only the most-recent run's rows are
    updated (older runs stay as recorded). Within that run, only ``selected``
    rows that are still visible under the reader's current section settings are
    marked viewed; hidden and unselected candidate-pool rows stay
    ``viewed=False``. Returns the number of rows updated. When
    ``visible_item_ids`` is omitted, all selected rows retain the legacy
    behavior.
    """
    visible_ids = (
        {int(item_id) for item_id in visible_item_ids}
        if visible_item_ids is not None
        else None
    )
    if visible_ids is not None and not visible_ids:
        return 0

    init_db()
    with session_scope() as s:
        latest_run = s.execute(
            select(ImpressionRow.run_id)
            .where(ImpressionRow.digest_id == digest_id)
            .order_by(ImpressionRow.created_at.desc(), ImpressionRow.id.desc())
            .limit(1)
        ).scalar_one_or_none()
        if latest_run is None:
            return 0
        conditions = [
            ImpressionRow.digest_id == digest_id,
            ImpressionRow.run_id == latest_run,
            ImpressionRow.selected.is_(True),
        ]
        if visible_ids is not None:
            conditions.append(ImpressionRow.item_id.in_(visible_ids))
        result = s.execute(
            update(ImpressionRow).where(*conditions).values(viewed=True)
        )
        return result.rowcount or 0


def recent_viewed_facet_dates(
    *,
    before_digest_id: str,
    days: int = 7,
    min_primary_facet_score: float = 0.0,
) -> dict[str, datetime]:
    """Return the latest viewed selection date for each recent research facet.

    Only the newest brew run per digest and facets at or above
    ``min_primary_facet_score`` count. This prevents an earlier, viewed rebrew
    or a weak/broad attribution from suppressing coverage for a genuine niche
    match. The helper issues SELECTs only.

    Recency is keyed on ``DigestRow.created_at``, NOT ``sent_at``: the browser
    flow never marks a digest sent, so requiring ``sent_at`` made this return {}
    for every local reader and silently disabled topic-coverage entirely. The
    ``viewed`` impression flag is already the proof that the reader opened it.
    """
    if days <= 0:
        return {}
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    with session_scope() as s:
        latest = (
            select(
                ImpressionRow.digest_id.label("digest_id"),
                func.max(ImpressionRow.created_at).label("created_at"),
            )
            .group_by(ImpressionRow.digest_id)
            .subquery()
        )
        rows = s.execute(
            select(ImpressionRow.primary_facet, DigestRow.created_at)
            .join(
                latest,
                (ImpressionRow.digest_id == latest.c.digest_id)
                & (ImpressionRow.created_at == latest.c.created_at),
            )
            .join(DigestRow, DigestRow.id == ImpressionRow.digest_id)
            .where(
                ImpressionRow.section == "research",
                ImpressionRow.selected.is_(True),
                ImpressionRow.viewed.is_(True),
                ImpressionRow.primary_facet.is_not(None),
                ImpressionRow.primary_facet != "",
                ImpressionRow.primary_facet_score.is_not(None),
                ImpressionRow.primary_facet_score >= float(min_primary_facet_score),
                DigestRow.id != before_digest_id,
                DigestRow.created_at.is_not(None),
                DigestRow.created_at >= cutoff,
            )
        ).all()
    latest_by_facet: dict[str, datetime] = {}
    for facet, viewed_at in rows:
        key = str(facet or "").casefold()
        if not key or not isinstance(viewed_at, datetime):
            continue
        # SQLite commonly round-trips timezone-aware timestamps as naive values.
        # Digest timestamps are written in UTC, so restore that contract before
        # the pipeline computes a recency age against an aware UTC `now`.
        if viewed_at.tzinfo is None:
            viewed_at = viewed_at.replace(tzinfo=timezone.utc)
        previous = latest_by_facet.get(key)
        if previous is None or viewed_at > previous:
            latest_by_facet[key] = viewed_at
    return latest_by_facet


def load_digest_features(digest_id: str) -> dict[int, dict]:
    """Return persisted rank-feature snapshots keyed by item id."""
    init_db()
    with session_scope() as s:
        rows = (
            s.execute(
                select(DigestItemFeatureRow.item_id, DigestItemFeatureRow.features_json)
                .where(DigestItemFeatureRow.digest_id == digest_id)
            )
            .all()
        )
    out: dict[int, dict] = {}
    for item_id, raw in rows:
        try:
            payload = json.loads(raw or "{}")
        except json.JSONDecodeError:
            payload = {}
        if isinstance(payload, dict):
            out[int(item_id)] = payload
    return out


def write_digest_audit(digest_id: str, audit_type: str, payloads: list[dict]) -> None:
    """Replace one audit payload set for a digest."""
    init_db()
    with session_scope() as s:
        if s.get(DigestRow, digest_id) is None:
            s.add(DigestRow(id=digest_id, item_count=0))
        s.execute(
            delete(DigestAuditRow).where(
                DigestAuditRow.digest_id == digest_id,
                DigestAuditRow.audit_type == audit_type,
            )
        )
        for payload in payloads:
            s.add(
                DigestAuditRow(
                    digest_id=digest_id,
                    audit_type=audit_type,
                    payload_json=json.dumps(payload or {}, sort_keys=True),
                )
            )


def publish_digest(
    digest_id: str,
    labeled_items: list[tuple],
    feature_rows: list[tuple[str, int, float, dict]],
    impression_rows: list[tuple],
    *,
    model_version: str | None = None,
    audits: dict[str, list[dict]] | None = None,
    run_id: str | None = None,
    ranking_snapshot: dict | None = None,
    summaries: dict[int, str] | None = None,
    summary_signatures: dict[int, str] | None = None,
    summary_backends: dict[int, str] | None = None,
) -> str:
    """Publish a slate, its reading text and measurement rows in one transaction.

    A supplied ranking snapshot must match the explicit ``run_id`` and digest.
    Reusing a snapshot run id rejects and rolls back the entire publication.
    """
    init_db()
    labeled_items = _dedupe_labeled_items(digest_id, labeled_items)
    selected_pairs = {(str(item[0]), int(item[1])) for item in labeled_items}
    selected_ids = {item_id for _label, item_id in selected_pairs}
    # Feature rows describe the displayed slate. If persistence had to remove a
    # duplicate label/item, retain no phantom feature snapshot for the row that
    # was dropped.
    feature_rows = [
        row for row in feature_rows if (str(row[0]), int(row[1])) in selected_pairs
    ]
    run_id = run_id or uuid.uuid4().hex
    snapshot_blob = None
    if ranking_snapshot is not None:
        if ranking_snapshot.get("run_id") != run_id or ranking_snapshot.get("digest_id") != digest_id:
            raise ValueError("Ranking snapshot run_id and digest_id must match publication")
        version = ranking_snapshot.get("schema_version")
        if type(version) is not int or version < 1:
            raise ValueError("Ranking snapshot requires a positive integer schema_version")
        snapshot_blob = zlib.compress(json.dumps(
            ranking_snapshot, sort_keys=True, separators=(",", ":"), allow_nan=False,
        ).encode("utf-8"))
    now = datetime.now(timezone.utc)
    with session_scope() as s:
        digest = s.get(DigestRow, digest_id)
        if digest is None:
            digest = DigestRow(id=digest_id, item_count=len(labeled_items))
            s.add(digest)
        else:
            digest.item_count = len(labeled_items)

        if snapshot_blob is not None:
            # Flush the digest before its FK child. An existing run id raises
            # IntegrityError, rolling back the slate and every measurement row.
            s.flush()
            s.add(RankingSnapshotRow(
                run_id=run_id, digest_id=digest_id,
                schema_version=ranking_snapshot["schema_version"],
                payload_zlib=snapshot_blob, created_at=now,
            ))

        previous = s.execute(
            select(ItemRow).where(ItemRow.digest_id == digest_id)
        ).scalars().all()
        for row in previous:
            row.digest_id = None
            row.item_label = None
        s.execute(delete(DigestItemRow).where(DigestItemRow.digest_id == digest_id))
        for item in labeled_items:
            label, item_id = item[0], int(item[1])
            score = item[2] if len(item) >= 3 else None
            row = s.get(ItemRow, item_id)
            if row is None:
                continue
            row.digest_id = digest_id
            row.item_label = str(label)
            if score is not None:
                row.score = float(score)
            s.add(
                DigestItemRow(
                    digest_id=digest_id,
                    item_id=item_id,
                    item_label=str(label),
                    score=float(score) if score is not None else None,
                )
            )

        _write_summaries_in_session(
            s,
            {item_id: text for item_id, text in (summaries or {}).items()
             if item_id in selected_ids},
            signatures=summary_signatures,
            backends=summary_backends,
        )

        new_feature_ids = [int(item_id) for _, item_id, _, _ in feature_rows]
        s.execute(
            delete(DigestItemFeatureRow).where(
                DigestItemFeatureRow.digest_id == digest_id,
                DigestItemFeatureRow.item_id.notin_(new_feature_ids),
            )
        )
        for label, item_id, final_score, features in feature_rows:
            payload = json.dumps(features or {}, sort_keys=True)
            s.execute(
                sqlite_insert(DigestItemFeatureRow)
                .values(
                    digest_id=digest_id,
                    item_id=int(item_id),
                    item_label=label,
                    final_score=float(final_score),
                    features_json=payload,
                    created_at=now,
                )
                .on_conflict_do_update(
                    index_elements=["digest_id", "item_id"],
                    set_={
                        "item_label": label,
                        "final_score": float(final_score),
                        "features_json": payload,
                        "created_at": now,
                    },
                )
            )

        for impression in impression_rows:
            section, item_id, position, final_score = impression[:4]
            selected = (
                bool(impression[4]) if len(impression) >= 5 else True
            ) and int(item_id) in selected_ids
            primary_facet = str(impression[5]) if len(impression) >= 6 else ""
            primary_facet_score = (
                float(impression[6])
                if len(impression) >= 8 and impression[6] is not None
                else None
            )
            topic_score = (
                float(impression[7])
                if len(impression) >= 8 and impression[7] is not None
                else float(impression[6])
                if len(impression) == 7 and impression[6] is not None
                else None
            )
            s.add(
                ImpressionRow(
                    run_id=run_id,
                    digest_id=digest_id,
                    item_id=int(item_id),
                    section=str(section or ""),
                    position=int(position),
                    final_score=(
                        float(final_score) if final_score is not None else None
                    ),
                    model_version=model_version,
                    selected=selected,
                    primary_facet=primary_facet,
                    primary_facet_score=primary_facet_score,
                    topic_score=topic_score,
                    created_at=now,
                )
            )

        for audit_type, payloads in (audits or {}).items():
            s.execute(
                delete(DigestAuditRow).where(
                    DigestAuditRow.digest_id == digest_id,
                    DigestAuditRow.audit_type == audit_type,
                )
            )
            for payload in payloads:
                s.add(
                    DigestAuditRow(
                        digest_id=digest_id,
                        audit_type=audit_type,
                        payload_json=json.dumps(payload or {}, sort_keys=True),
                        created_at=now,
                    )
                )
    return run_id


def _utc_iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def load_ranking_snapshot(run_id: str) -> dict | None:
    """Read the frozen run, never reconstruct it from mutable item metadata."""
    init_db()
    with session_scope() as s:
        row = s.get(RankingSnapshotRow, run_id)
        if row is None:
            return None
        payload = json.loads(zlib.decompress(row.payload_zlib))
    if not isinstance(payload, dict):
        raise ValueError("Ranking snapshot payload is not an object")
    return payload


def list_ranking_snapshots(*, digest_id: str | None = None, limit: int | None = None) -> list[dict]:
    """List retained run metadata without decompressing all candidate pools."""
    init_db()
    stmt = select(
        RankingSnapshotRow.run_id, RankingSnapshotRow.digest_id,
        RankingSnapshotRow.schema_version, RankingSnapshotRow.created_at,
    )
    if limit is not None:
        if limit < 1:
            raise ValueError("limit must be positive")
        stmt = stmt.order_by(RankingSnapshotRow.created_at.desc(), RankingSnapshotRow.run_id.desc()).limit(limit)
    else:
        stmt = stmt.order_by(RankingSnapshotRow.created_at, RankingSnapshotRow.run_id)
    if digest_id is not None:
        stmt = stmt.where(RankingSnapshotRow.digest_id == digest_id)
    with session_scope() as s:
        return [dict(run_id=row.run_id, digest_id=row.digest_id,
                     schema_version=row.schema_version, created_at=_utc_iso(row.created_at))
                for row in s.execute(stmt)]


def load_feedback_events(*, before: datetime | None = None) -> list[dict]:
    """Read only genuinely recorded events, optionally strictly before UTC cutoff."""
    init_db()
    stmt = (select(FeedbackEventRow, ItemRow.source, ItemRow.external_id)
            .join(ItemRow, FeedbackEventRow.item_id == ItemRow.id)
            .order_by(FeedbackEventRow.recorded_at, FeedbackEventRow.id))
    if before is not None:
        if before.tzinfo is None:
            before = before.replace(tzinfo=timezone.utc)
        stmt = stmt.where(FeedbackEventRow.recorded_at < before.astimezone(timezone.utc))
    with session_scope() as s:
        return [dict(id=row.id, item_id=row.item_id, value=row.value, grade=row.grade,
                     source=source, external_id=external_id, recorded_at=_utc_iso(row.recorded_at))
                for row, source, external_id in s.execute(stmt)]


def feedback_state() -> dict:
    """Atomically read current votes and event watermark for capture consistency.

    A single SQL statement also covers the empty-votes case, so concurrent
    writers cannot put the watermark and latest-vote rows at different instants.
    Legacy votes are a current-state baseline, not synthetic historical events.
    """
    init_db()
    latest_event = select(func.max(FeedbackEventRow.id).label("event_id")).subquery()
    stmt = (select(VoteRow, latest_event.c.event_id).select_from(latest_event)
            .outerjoin(VoteRow, true()).order_by(VoteRow.item_id))
    with session_scope() as s:
        rows = s.execute(stmt).all()
        return {
            "max_event_id": int(rows[0][1] or 0),
            "votes": [dict(item_id=row.item_id, value=row.value, grade=row.grade,
                           created_at=_utc_iso(row.created_at))
                      for row, _event_id in rows if row is not None],
        }


def load_digest_audit(digest_id: str, audit_type: str) -> list[dict]:
    """Return persisted digest audit payloads."""
    init_db()
    with session_scope() as s:
        rows = (
            s.execute(
                select(DigestAuditRow.payload_json)
                .where(
                    DigestAuditRow.digest_id == digest_id,
                    DigestAuditRow.audit_type == audit_type,
                )
                .order_by(DigestAuditRow.id)
            )
            .scalars()
            .all()
        )
    out: list[dict] = []
    for raw in rows:
        try:
            payload = json.loads(raw or "{}")
        except json.JSONDecodeError:
            payload = {}
        if isinstance(payload, dict):
            out.append(payload)
    return out


def _write_summaries_in_session(
    session: Session,
    summaries: dict[int, str],
    *,
    signatures: dict[int, str] | None = None,
    backends: dict[int, str] | None = None,
) -> None:
    for item_id, summary in summaries.items():
        row = session.get(ItemRow, int(item_id))
        if row is not None:
            row.summary = summary
            if signatures is not None:
                row.summary_signature = signatures.get(int(item_id))
            if backends is not None:
                row.summary_backend = backends.get(int(item_id))


def mark_sent(
    digest_id: str, *, run_id: str | None = None,
    labeled_items: list[tuple] | None = None,
) -> None:
    """Freeze the labels actually emailed after delivery has been confirmed.

    Explicit labels protect a send while another preview replaces the mutable
    slate. Repeated confirmation of the same run cannot change its mapping.
    Legacy callers can freeze the current slate on its first confirmed send.
    """
    init_db()
    with session_scope() as s:
        d = s.get(DigestRow, digest_id)
        if d is None:
            return
        if run_id is None and d.sent_at is not None:
            # A legacy confirmation cannot establish which of several previews
            # was sent. Preserve any earlier snapshot instead of guessing.
            return
        run_id = run_id or uuid.uuid4().hex
        if labeled_items is None:
            labeled_items = list(s.execute(select(
                DigestItemRow.item_label, DigestItemRow.item_id,
            ).where(DigestItemRow.digest_id == digest_id)).all())
            if not labeled_items:
                labeled_items = list(s.execute(select(
                    ItemRow.item_label, ItemRow.id,
                ).where(ItemRow.digest_id == digest_id, ItemRow.item_label.isnot(None))).all())
        mapping = {str(item[0]): int(item[1]) for item in labeled_items}
        if len(mapping) != len(labeled_items):
            raise ValueError('Sent email labels must be unique')
        existing = s.execute(select(EmailDigestItemRow).where(
            EmailDigestItemRow.run_id == run_id,
        )).scalars().all()
        if existing:
            if any(row.digest_id != digest_id for row in existing) or {
                row.item_label: row.item_id for row in existing
            } != mapping:
                raise ValueError('Sent email vote-label mapping is immutable')
            return
        now = datetime.now(timezone.utc)
        for label, item_id in mapping.items():
            s.add(EmailDigestItemRow(run_id=run_id, digest_id=digest_id,
                                    item_label=label, item_id=item_id, sent_at=now))
        d.sent_at = now


def digest_was_sent(digest_id: str) -> bool:
    """Return whether a digest has a confirmed email send timestamp."""
    init_db()
    with session_scope() as s:
        row = s.get(DigestRow, digest_id)
        return bool(row is not None and row.sent_at is not None)


def days_since_last_sent(exclude_digest_id: str | None = None) -> int:
    """Return calendar days since the most-recently sent digest.

    Returns -1 when no digest has been sent yet (first run).
    ``exclude_digest_id`` is typically today's digest id so we don't count
    the current run as the "last sent" baseline.
    """
    init_db()
    with session_scope() as s:
        q = select(func.max(DigestRow.sent_at)).where(DigestRow.sent_at.isnot(None))
        if exclude_digest_id:
            q = q.where(DigestRow.id != exclude_digest_id)
        last_sent = s.execute(q).scalar_one_or_none()
    if last_sent is None:
        return -1
    if last_sent.tzinfo is None:
        last_sent = last_sent.replace(tzinfo=timezone.utc)
    return max(0, (datetime.now(timezone.utc) - last_sent).days)


def days_since_last_digest(exclude_digest_id: str | None = None, *, now: datetime | None = None) -> int:
    """Return calendar days since the most-recent digest of *any* kind.

    Unlike :func:`days_since_last_sent`, this counts brewed/rendered digests
    too (``sent_at`` may be null for local or dry-run use), so the catch-up
    window works whether the digest is emailed by the cron or previewed locally.
    Returns -1 when no prior digest exists (first ever run).

    The gap is the difference between the two *calendar dates* in the reader's
    timezone (``user_tz``), not the truncated number of elapsed 24-hour periods:
    23:50 yesterday -> 00:10 today is 1, and 3 days 23 hours that crosses four
    midnights is 4. DST days of 23 or 25 hours count as one day each. A
    timestamp stored without a zone is UTC. Coverage time remains
    ``DigestRow.created_at`` (first creation of that edition).
    """
    from .config import user_local_date

    init_db()
    with session_scope() as s:
        q = select(func.max(DigestRow.created_at))
        if exclude_digest_id:
            q = q.where(DigestRow.id != exclude_digest_id)
        last = s.execute(q).scalar_one_or_none()
    if last is None:
        return -1
    if last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    current = now or datetime.now(timezone.utc)
    return max(0, (user_local_date(current) - user_local_date(last)).days)


# --------------------------------------------------------------------------- #
# Pip's tea deck
# --------------------------------------------------------------------------- #


def tea_deck_for_day(day: str) -> list[str] | None:
    """Return the deck already served for *day*, or None if there is not one."""
    init_db()
    with session_scope() as s:
        row = s.get(TeaDeckDayRow, str(day))
        if row is None:
            return None
        try:
            notes = json.loads(row.notes_json)
        except (TypeError, ValueError):
            return None
        return [str(n) for n in notes] if isinstance(notes, list) else None


def tea_note_last_shown() -> dict[str, str]:
    """Map each previously served note to the LAST day it was served."""
    init_db()
    last: dict[str, str] = {}
    with session_scope() as s:
        rows = s.execute(select(TeaDeckDayRow)).scalars().all()
        for row in rows:
            try:
                notes = json.loads(row.notes_json)
            except (TypeError, ValueError):
                continue
            if not isinstance(notes, list):
                continue
            day = str(row.day)
            for note in notes:
                note = str(note)
                if day > last.get(note, ""):
                    last[note] = day
    return last


def record_tea_deck(day: str, notes: list[str], *, keep_days: int = 400) -> None:
    """Persist the deck served for *day* and trim ancient rows."""
    init_db()
    payload = json.dumps([str(n) for n in notes])
    with session_scope() as s:
        s.execute(
            sqlite_insert(TeaDeckDayRow)
            .values(day=str(day), notes_json=payload)
            .on_conflict_do_update(index_elements=["day"], set_={"notes_json": payload})
        )
        kept = (
            s.execute(select(TeaDeckDayRow.day).order_by(TeaDeckDayRow.day.desc()))
            .scalars()
            .all()
        )
        if len(kept) > keep_days:
            s.execute(
                delete(TeaDeckDayRow).where(TeaDeckDayRow.day.in_(kept[keep_days:]))
            )
