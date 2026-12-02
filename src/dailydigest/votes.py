"""Vote ingestion + dataset assembly for the LR ranker.

Parses CLI vote strings like ``"+R3 R7 -I5 W1"``, resolves the labels
against the most recent (or specified) digest, and persists votes to the
``votes`` table. Also exposes :func:`vote_dataset` which materializes the
embedding-based training matrix used by :class:`rank.ranker.LRRanker`.
"""

from __future__ import annotations

import json
import hashlib
import logging
import os
import re
import sys
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, Iterable

from sqlalchemy import func, select

from .store import (
    DigestItemRow, DigestRow, EmailDigestItemRow, FeedbackEventRow, ItemRow, VoteRow, init_db, session_scope,
)

if TYPE_CHECKING:
    import numpy as np

logger = logging.getLogger(__name__)


def embed_item_rows(rows):
    """Indirection kept as the test/runtime injection seam for item embeddings."""
    from .rank.embedding_cache import embed_item_rows as embed
    return embed(rows)


_TOKEN_RE = re.compile(r"^([+-]?)([A-Za-z]+)(\d+)$")
ALLOWED_REASONS = {
    "off_topic",
    "low_impact",
    "promotional",
    "already_known",
    "too_technical",
    "not_urgent",
    "access_friction",
    "duplicate",
    "too_contextual",
    "low_quality",
}
REASON_PENALTIES = {
    "off_topic": 0.12,
    "low_impact": 0.10,
    "promotional": 0.14,
    "already_known": 0.08,
    "too_technical": 0.04,
    "not_urgent": 0.07,
    "access_friction": 0.08,
    "duplicate": 0.10,
    "too_contextual": 0.08,
    "low_quality": 0.10,
}
_NON_SEMANTIC_REASONS = {
    "already_known", "not_urgent", "duplicate", "access_friction", "low_quality",
    "low_impact", "promotional", "too_technical",
}
# Training-policy provenance, independent of the unchanged feature dimensions.
FEEDBACK_SEMANTICS_VERSION = "reason-aware-v2"
_GENERALIZED_REASON_HALF_LIFE_DAYS = 60.0
_GOOD_VOTE_COUNTER_SIGNAL = 0.14
_SOURCE_GENERALIZATION_CAP = 0.12
_BUCKET_GENERALIZATION_CAP = 0.06
_CONTENT_GENERALIZATION_CAP = 0.045

# Author matching now respects byline boundaries and Unicode names. Existing
# weights used the older feature meaning, so preserve but do not reuse them.
LR_FEATURE_SCHEMA_VERSION = "lr_ranker_preference_affinity_author_boundaries_v7"
# De-confounded feature set (v5). The previous v4 set included the raw source
# quality family (prestige, source_bucket) and three cosine×X interaction terms.
# Those (a) DOUBLE-COUNT venue quality, which is already applied deterministically
# in the quality-adjustment + OpenAlex-enrichment layer, and (b) are strongly
# collinear with `cosine_similarity`. On a skewed, self-selected vote history that
# produced blown-up, sign-flipped coefficients (source_bucket ≈ −3.8 "journals
# bad", age ≈ +1.1 "older better") that saturated the sigmoid and injected an
# essentially random off-field ordering into the RRF fusion. v5 keeps only signals
# the profile-cosine and quality layer do NOT already encode, and the model is
# trained on STANDARDIZED features (see LRRanker.fit) so L2 stays even and bounded.
LR_FEATURE_NAMES = (
    "cosine_similarity",
    "novelty_score",
    "promotional_score",
    "access_friction_score",
    "cosine_x_freshness",
    "author_match",
    "pos_affinity",
    "neg_affinity",
)
LR_FEATURE_DIM = len(LR_FEATURE_NAMES)


def _as_utc(value: object) -> datetime | None:
    if not isinstance(value, datetime):
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _first_timestamp(*values: object) -> datetime | None:
    for value in values:
        timestamp = _as_utc(value)
        if timestamp is not None:
            return timestamp
    return None


def _recency_decay(timestamp: datetime | None, now: datetime) -> float:
    if timestamp is None:
        return 1.0
    age_days = max(0.0, (now - timestamp).total_seconds() / 86400)
    return 0.5 ** (age_days / _GENERALIZED_REASON_HALF_LIFE_DAYS)


def _add_capped_signal(target: dict[str, float], key: str, delta: float, cap: float) -> None:
    if not key:
        return
    target[key] = max(0.0, min(cap, target.get(key, 0.0) + delta))


def is_semantic_vote(value: int, reasons: Iterable[str]) -> bool:
    """Whether a rating teaches topic preference rather than a practical issue.

    Positive and unexplained negative ratings retain their existing meaning.
    A negative explained solely by access, difficulty, timing, repetition, or article quality
    does not establish dislike of related research. Mixed topic reasons still do.
    Raw ratings and their item/source penalties are retained independently.
    """
    valid = {reason for reason in reasons if isinstance(reason, str) and reason in ALLOWED_REASONS}
    return value == 1 or (value == -1 and (not valid or not valid.issubset(_NON_SEMANTIC_REASONS)))


def feedback_reasons_signature(reason_data: dict | None = None) -> str:
    """Fingerprint supplied training reasons or the current persisted state."""
    if reason_data is None:
        reason_data = _load_vote_reasons()  # The reason file is replaced atomically.
    canonical = json.dumps(reason_data, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


def feedback_votes_signature(records=None) -> str:
    """Bind learned directions to canonical signs, grades and recency order.

    Rebuilders supply the same rows that produced their vector. Readers compare
    against current votes, so failed rebuilds cannot reuse obsolete directions.
    """
    if records is None:
        init_db()
        with session_scope() as session:
            records = session.execute(select(
                VoteRow.item_id, VoteRow.value, VoteRow.grade, VoteRow.created_at,
            ).order_by(VoteRow.item_id, VoteRow.created_at.desc(), VoteRow.id.desc())).all()
    canonical = {}
    for item_id, value, grade, created_at in records:
        canonical.setdefault(int(item_id), (
            int(value), grade, _as_utc(created_at).isoformat() if created_at else None,
        ))
    payload = json.dumps(canonical, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


def _load_vote_exemplars() -> tuple[tuple, tuple]:
    """Return ``(pos, neg)`` exemplar sets from signed votes, each ``(ids, unit_vecs,
    weights)``.

    These are the papers the user liked / disliked, used to compute per-item
    "looks-like-what-I-liked" and "looks-like-what-I-disliked" affinity features —
    the memory-based preference signal the aggregate features cannot express. The
    weight preserves grade intensity (``|grade-50|/50``): a "Must read" (100) or
    "Not for me" (10) counts harder than a lukewarm "Relevant" (70) / "Hmmm" (40),
    so the model learns strong preferences more sharply. Uses the latest vote per
    item, so changing a vote replaces its exemplar (idempotent).
    """
    import numpy as np
    from .store import ItemRow as _ItemRow

    with _VOTE_REASONS_LOCK:
        reason_data = _load_vote_reasons()
    init_db()
    with session_scope() as s:
        raw = s.execute(
            select(VoteRow.item_id, VoteRow.value, VoteRow.grade, _ItemRow)
            .join(_ItemRow, VoteRow.item_id == _ItemRow.id)
            .order_by(VoteRow.item_id, VoteRow.created_at.desc(), VoteRow.id.desc())
        ).all()
        seen: set[int] = set()
        pos: list[tuple[int, object, float]] = []
        neg: list[tuple[int, object, float]] = []
        for item_id, value, grade, row in raw:
            iid = int(item_id)
            if iid in seen:
                continue
            seen.add(iid)
            v = int(value)
            if not is_semantic_vote(v, reason_data.get(str(iid)) or []):
                continue
            s.expunge(row)
            g = int(grade) if grade is not None else value_to_grade(v)
            w = max(0.05, abs(g - VOTE_GRADE_NEUTRAL) / 50.0)
            (pos if v > 0 else neg).append((iid, row, w))

    def _pack(items: list[tuple[int, object, float]]):
        if not items:
            return (np.zeros(0, dtype=np.int64), np.zeros((0, 1), np.float32), np.zeros(0, np.float32))
        ids = np.array([iid for iid, _, _ in items], dtype=np.int64)
        vecs = embed_item_rows([r for _, r, _ in items]).astype(np.float32)
        vecs = vecs / (np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-9)
        ws = np.array([w for _, _, w in items], dtype=np.float32)
        return ids, vecs, ws

    return _pack(pos), _pack(neg)


def _affinity(cand_unit: np.ndarray, cand_ids, exemplars, k: int = 5) -> np.ndarray:
    """Grade-weighted top-k mean cosine of each candidate to an exemplar set.

    Excludes an exemplar with the same item_id as the candidate (leave-one-out, so
    a voted item does not match itself during training). Returns zeros if the
    exemplar set is empty.
    """
    import numpy as np
    ex_ids, ex_vecs, ex_w = exemplars
    n = cand_unit.shape[0]
    if ex_vecs.shape[0] == 0 or n == 0:
        return np.zeros(n, dtype=np.float32)
    sims = cand_unit @ ex_vecs.T  # [n_cand, n_ex]
    out = np.zeros(n, dtype=np.float32)
    for i in range(n):
        row = sims[i] * ex_w
        if cand_ids is not None and cand_ids[i] is not None:
            row = row[ex_ids != cand_ids[i]]
        if row.size == 0:
            continue
        kk = min(k, row.size)
        out[i] = float(np.sort(row)[-kk:].mean())
    return out


KNN_PREFERENCE_K = 8


def knn_preference_scores(rows: list, k: int = KNN_PREFERENCE_K) -> np.ndarray:
    """Grade-weighted k-nearest-voted-neighbour preference score per row, in [-1, 1].

    For each candidate, take the k most similar previously voted items and
    average their grade weights (+1 must-read ... −0.2 hmmm ... −0.8 not-for-me),
    weighted by similarity. Unlike the pairwise LR — which collapses grades to a
    sign and squeezes preference through 8 aggregate features — this uses the
    full graded vote memory directly, so it can separate "relevant" from
    "on-topic but boring", which is exactly the boundary the digest cutoff sits
    on. Held-out (chronological split, leakage-free): fusing this with the topic
    ranking scores 0.65–0.72 pairwise accuracy vs 0.49–0.64 for the LR fusion it
    replaces (scripts/benchmark_ranker.py).

    Leave-one-out: a voted candidate never matches its own vote. Returns zeros
    (neutral) when there are no voted exemplars or no usable embeddings.
    """
    import numpy as np
    n = len(rows)
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    (pos_ids, pos_vecs, pos_w), (neg_ids, neg_vecs, neg_w) = _load_vote_exemplars()
    ex_ids = np.concatenate([pos_ids, neg_ids])
    if ex_ids.size == 0:
        return np.zeros(n, dtype=np.float32)
    if pos_vecs.shape[0] and neg_vecs.shape[0] and pos_vecs.shape[1] != neg_vecs.shape[1]:
        return np.zeros(n, dtype=np.float32)
    ex_vecs = np.concatenate(
        [v for v in (pos_vecs, neg_vecs) if v.shape[0]], axis=0
    )
    # Signed grade weights: exemplar weights are |grade-50|/50 magnitudes.
    gw = np.concatenate([pos_w, -neg_w]).astype(np.float32)

    vecs = embed_item_rows(rows).astype(np.float32)
    if vecs.size == 0 or vecs.shape[1] != ex_vecs.shape[1]:
        return np.zeros(n, dtype=np.float32)
    cand_unit = vecs / (np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-9)

    cand_ids = [
        rid if isinstance((rid := getattr(row, "id", None)), int) else None
        for row in rows
    ]
    return _knn_scores(cand_unit, cand_ids, ex_ids, ex_vecs, gw, k)


def _knn_scores(
    cand_unit: np.ndarray,
    cand_ids: list,
    ex_ids: np.ndarray,
    ex_vecs: np.ndarray,
    gw: np.ndarray,
    k: int,
) -> np.ndarray:
    """Core kNN math, exemplars passed explicitly (leakage-free benchmarking)."""
    import numpy as np
    n = cand_unit.shape[0]
    sims = cand_unit @ ex_vecs.T
    out = np.zeros(n, dtype=np.float32)
    for i in range(n):
        srow = sims[i].copy()
        if cand_ids[i] is not None:
            srow[ex_ids == cand_ids[i]] = -1.0
        kk = min(k, srow.size)
        idx = np.argsort(srow)[-kk:]
        w = np.maximum(srow[idx], 0.0) ** 2
        denom = float(w.sum())
        if denom > 0:
            out[i] = float((w * gw[idx]).sum() / denom)
    return out


def _build_item_features(rows: list, profile_mat: np.ndarray) -> np.ndarray:
    """Build the de-confounded engineered features per item for LR train/inference.

    Feature vector (``LR_FEATURE_SCHEMA_VERSION`` / ``LR_FEATURE_DIM`` dims):
    0. cosine similarity to profile (bounded top-k-mean; same `_multi_cosine` the ranker uses)
    1. novelty score
    2. promotional score
    3. access friction score
    4. cosine × freshness (high-cosine fresh papers preferred; freshness = 1 - age_norm)
    5. author_match       (1.0 if byline matches the profile author watchlist)
    6. pos_affinity       (grade-weighted top-k cosine to UP-voted exemplars)
    7. neg_affinity       (grade-weighted top-k cosine to DOWN-voted exemplars)

    pos/neg affinity are the memory-based preference signal: the LR learns a
    positive weight on "looks like papers I liked" and a NEGATIVE weight on "looks
    like papers I disliked", so it can suppress an on-profile topic the user keeps
    rejecting (e.g. LNP delivery) while surfacing what they want (e.g. protein
    redesign) — which the aggregate topic features alone cannot express.

    Deliberately EXCLUDES prestige / source_bucket / cosine×prestige / cosine×bucket:
    venue quality is applied deterministically downstream (quality-adjustment +
    OpenAlex citation enrichment), and duplicating it here both double-counts and
    injects collinear, sign-flipped coefficients under a skewed vote history. See
    ``LR_FEATURE_NAMES`` for the full rationale.
    """
    import numpy as np
    from .rank.source_quality import (
        novelty_score as _nov,
        promotional_score as _promo,
        access_friction_score as _friction,
    )

    try:
        from .config import load_profile
        from .rank.authors import author_match_score, load_watchlist

        _watchlist = load_watchlist(load_profile())
    except Exception:  # noqa: BLE001
        _watchlist = []
        author_match_score = None  # type: ignore[assignment]

    # Use the SAME cosine the ranker/gate uses (`_multi_cosine`), which unit-
    # normalizes each profile row and clamps facet weight to <=1.0 — so the LR's
    # `cosine_similarity` feature is a true cosine in [-1, 1], consistent with the
    # topic score. The previous raw `vecs @ profile_mat.T` left rows weighted
    # (Rocchio row norm ~6), so this feature exceeded 1.0 and was dominated by the
    # single Rocchio facet — inconsistent with ranking and a driver of saturation.
    from .rank.ranker import _multi_cosine  # local import avoids an import cycle

    vecs = embed_item_rows(rows)
    if vecs.size == 0:
        cos = np.zeros(len(rows), dtype=np.float32)
        cand_unit = np.zeros((len(rows), 1), dtype=np.float32)
    else:
        cos = _multi_cosine(vecs, profile_mat if profile_mat.ndim == 2 else profile_mat.reshape(1, -1))
        cand_unit = (vecs / (np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-9)).astype(np.float32)

    # Memory-based preference affinity to liked / disliked exemplars (P2/P3).
    cand_ids = [int(rid) if isinstance((rid := getattr(r, "id", None)), int) else None for r in rows]
    pos_ex, neg_ex = _load_vote_exemplars()
    pos_aff = _affinity(cand_unit, cand_ids, pos_ex)
    neg_aff = _affinity(cand_unit, cand_ids, neg_ex)

    now = datetime.now(timezone.utc)
    features = []
    for i, row in enumerate(rows):
        # Age normalization (0=today, 1=14+ days old, 0.5=unknown)
        published = getattr(row, "published_at", None)
        if isinstance(published, datetime):
            ref = published if published.tzinfo else published.replace(tzinfo=timezone.utc)
            age_days = max(0.0, (now - ref).total_seconds() / 86400)
            age_norm = min(1.0, age_days / 14.0)
        else:
            age_norm = 0.5

        if _watchlist and author_match_score is not None:
            author_match = author_match_score(
                str(getattr(row, "authors", "") or ""), _watchlist
            )
        else:
            author_match = 0.0

        cos_val = float(cos[i])
        features.append([
            cos_val,                                    # 0. cosine
            float(_nov(row)),                           # 1. novelty
            float(_promo(row)),                         # 2. promotional
            float(_friction(row)),                      # 3. access friction
            cos_val * (1.0 - age_norm),                 # 4. cosine × freshness
            float(author_match),                        # 5. author_match
            float(pos_aff[i]),                          # 6. pos_affinity
            float(neg_aff[i]),                          # 7. neg_affinity
        ])
    if not features:
        return np.zeros((0, LR_FEATURE_DIM), dtype=np.float32)
    return np.asarray(features, dtype=np.float32)


def _learned_profile_path() -> Path:
    from .config import get_settings
    return Path(get_settings().db_path).parent / "learned_profile.npz"


# --- 4-level graded feedback ----------------------------------------------- #
# The UI collects a preference on four levels; each maps to a percentage grade.
# `value` (the coarse sign) drives the LR; `grade` drives the strength of the
# Rocchio profile pull, so "Must read" moves the profile ~2.5x harder than a
# plain "Relevant", and "Not for me" harder than "Hmmm".
VOTE_LEVELS: dict[str, int] = {"must_read": 100, "relevant": 70, "hmmm": 40, "not_for_me": 10}
VOTE_GRADE_NEUTRAL = 50


def grade_to_value(grade: int) -> int:
    """Coarse sign of a preference grade (>= neutral is positive)."""
    return 1 if int(grade) >= VOTE_GRADE_NEUTRAL else -1


def value_to_grade(value: int) -> int:
    """Map a legacy (gradeless) vote sign to a representative grade."""
    return {1: 70, 0: 40, -1: 10}.get(int(value), 40)


def grade_to_weight(grade: int) -> float:
    """Preference strength in [-1, 1], centered at the neutral grade."""
    return max(-1.0, min(1.0, (int(grade) - VOTE_GRADE_NEUTRAL) / 50.0))


# Rocchio base pull rates and recency decay. alpha=0.08 (up) / beta=0.04 (down)
# are scaled by preference strength (from ``grade``); ``decay`` weights recent
# votes more. These are applied deterministically over the canonical vote set in
# _rebuild_rocchio_profile so learned_profile.npz is reproducible from votes.
_ROCCHIO_ALPHA = 0.08
_ROCCHIO_BETA = 0.04
_ROCCHIO_DECAY = 0.995


@dataclass(frozen=True)
class RocchioRebuildResult:
    """Explicit outcome of rebuilding ``learned_profile.npz`` from votes.

    ``status`` is ``written`` only after the replaced file was re-read and its
    policy, reason and vote signatures verified; ``no_topic_votes`` means no
    canonical rating teaches topic preference (the normal static state, with
    no file); ``failed`` leaves any previous file byte-for-byte in place.
    """

    status: str
    failure: str = ""
    detail: str = ""
    topic_votes: int = 0
    vectors_total: int = 0
    vectors_missing: int | None = None
    duration_ms: int = 0
    backup_path: str | None = None

    @property
    def written(self) -> bool:
        return self.status == "written"


def _uncached_vector_count(rows: list) -> int | None:
    """How many rows the encoder must embed (cache miss); ``None`` if unknown."""
    try:
        from .rank.embed import active_embedding_signature
        from .rank.embedding_cache import _text_hash, item_text
        from .store import ItemEmbeddingRow

        ids = [int(row.id) for row in rows if isinstance(getattr(row, "id", None), int)]
        if len(ids) != len(rows):
            return None
        model = active_embedding_signature()
        cached: dict[int, str] = {}
        with session_scope() as s:
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                for item_id, text_hash in s.execute(
                    select(ItemEmbeddingRow.item_id, ItemEmbeddingRow.text_hash).where(
                        ItemEmbeddingRow.item_id.in_(chunk), ItemEmbeddingRow.model == model,
                    )
                ).all():
                    cached[int(item_id)] = text_hash
        return sum(1 for row in rows if cached.get(int(row.id)) != _text_hash(item_text(row)))
    except Exception:  # noqa: BLE001 - diagnostics only
        return None


def _learned_profile_backup_path(path: Path) -> Path:
    """The single retained copy of the file a recovery replaced."""
    return path.with_name(path.name + ".bak")


def _keep_single_backup(path: Path) -> Path:
    """Copy ``path`` to its one ``.bak`` atomically, replacing the previous backup."""
    import os
    import shutil
    import tempfile

    backup = _learned_profile_backup_path(path)
    fd, tmp_name = tempfile.mkstemp(prefix=".learned_profile.bak.", suffix=".tmp", dir=path.parent)
    os.close(fd)
    tmp = Path(tmp_name)
    try:
        shutil.copy2(path, tmp)
        tmp.replace(backup)
    finally:
        tmp.unlink(missing_ok=True)
    return backup


def _rebuild_rocchio_profile(*, keep_backup: bool = False) -> RocchioRebuildResult:
    """Rebuild the learned profile vector from scratch out of the CANONICAL votes.

    Idempotent by construction: the profile is a pure function of the *current*
    latest signed vote per item, not of the sequence of update events. Re-voting,
    changing a vote's sign, or setting a vote to neutral all produce exactly the
    profile that the resulting canonical vote set implies, because the old vector
    is discarded and recomputed every time.

    Each canonical vote pulls the profile by a grade-weighted, recency-decayed
    amount: ``rate * weight * decay**rank * vec`` where ``rank`` is the vote's
    position in newest-first order (rank 0 = most recent, full weight). ``rate``
    is ``alpha`` for up-votes and ``beta`` for down-votes; ``weight`` is the
    signed preference strength from the grade (negative for down-votes, so it
    subtracts). This preserves the original alpha/beta base rates and the 0.995
    "recent votes count more" intent while being deterministic — unlike the old
    incremental update, which added a new contribution on every event and so
    double-counted re-votes and never removed a changed/neutralized contribution.

    The new file is written to a unique temporary file, verified, then atomically
    replaces the old one; any failure removes the temporary file and leaves the
    previous artifact untouched. ``keep_backup`` (brew-time recovery) retains
    the replaced file as a single ``learned_profile.npz.bak``.

    Called outside a DB session after each vote is recorded.
    """
    import os
    import tempfile
    import time

    started = time.monotonic()

    def done(status: str, failure: str = "", detail: str = "", **fields) -> RocchioRebuildResult:
        elapsed = max(0, int((time.monotonic() - started) * 1000))
        result = RocchioRebuildResult(status, failure, detail, duration_ms=elapsed, **fields)
        if status == "failed":
            logger.warning("Rocchio rebuild failed (%s): %s", failure, detail)
        return result

    try:
        import numpy as np
        with _VOTE_REASONS_LOCK:
            reason_data = _load_vote_reasons()
        init_db()
        with session_scope() as s:
            raw = s.execute(
                select(VoteRow.item_id, VoteRow.value, VoteRow.grade, VoteRow.created_at, ItemRow)
                .join(ItemRow, VoteRow.item_id == ItemRow.id)
                .order_by(
                    VoteRow.created_at.desc(),
                    VoteRow.id.desc(),
                )
            ).all()
            seen: set[int] = set()
            canonical: list[tuple[object, int, int | None]] = []
            vote_signature = feedback_votes_signature([record[:4] for record in raw])
            for item_id, value, grade, _created_at, row in raw:
                iid = int(item_id)
                if iid in seen:
                    continue
                seen.add(iid)
                if not is_semantic_vote(int(value), reason_data.get(str(iid)) or []):
                    # Neutral or purely practical rejection: no topic pull.
                    continue
                s.expunge(row)
                canonical.append((row, int(value), grade))
    except Exception as exc:  # noqa: BLE001
        return done("failed", "feedback_unreadable", str(exc))

    path = _learned_profile_path()
    backup_path: str | None = None
    if not canonical:
        # No signed votes remain (all neutral/removed): the learned profile is
        # empty. Remove any stale file so the ranker falls back cleanly rather
        # than keeping a now-orphaned learned vector (recovery keeps it as .bak).
        if path.exists():
            try:
                if keep_backup:
                    backup_path = str(_learned_profile_backup_path(path))
                    path.replace(backup_path)
                else:
                    path.unlink()
            except OSError as exc:
                return done("failed", "write_failed", f"could not retire stale file: {exc}")
        return done("no_topic_votes", backup_path=backup_path)

    rows = [row for row, _, _ in canonical]
    missing = _uncached_vector_count(rows)
    counts = {"topic_votes": len(canonical), "vectors_total": len(rows), "vectors_missing": missing}
    try:
        vecs = embed_item_rows(rows)
    except Exception as exc:  # noqa: BLE001
        return done("failed", "encoder_unavailable", str(exc), **counts)
    vecs = np.asarray(vecs, dtype=np.float32)
    if vecs.ndim != 2 or vecs.shape[0] != len(rows) or vecs.shape[1] == 0:
        return done("failed", "missing_vectors",
                    f"encoder returned {vecs.shape[0] if vecs.ndim else 0} of {len(rows)} vectors", **counts)

    learned = np.zeros(vecs.shape[1], dtype=np.float32)
    for rank, (_, value, grade) in enumerate(canonical):
        g = grade if grade is not None else value_to_grade(value)
        weight = grade_to_weight(g)
        rate = _ROCCHIO_ALPHA if weight >= 0 else _ROCCHIO_BETA
        factor = rate * weight * (_ROCCHIO_DECAY ** rank)
        learned = learned + factor * vecs[rank]
    if not np.isfinite(learned).all():
        return done("failed", "invalid_vector", "learned vector is not finite", **counts)

    from .rank.profile import current_embedding_model, inspect_learned_profile

    tmp: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        # A unique temporary name: an interrupted or concurrent write can never
        # be mistaken for (or clobber) the published artifact.
        fd, tmp_name = tempfile.mkstemp(prefix=".learned_profile.", suffix=".npz.tmp", dir=path.parent)
        tmp = Path(tmp_name)
        with os.fdopen(fd, "wb") as handle:
            np.savez(
                handle,
                profile=learned,
                vote_count=np.array([len(canonical)], dtype=np.int32),
                feedback_semantics_version=np.array([FEEDBACK_SEMANTICS_VERSION]),
                feedback_reasons_signature=np.array([feedback_reasons_signature(reason_data)]),
                feedback_votes_signature=np.array([vote_signature]),
                embedding_model=np.array([current_embedding_model()]),
            )
            handle.flush()
            os.fsync(handle.fileno())
        staged = inspect_learned_profile(tmp, expected_dim=int(vecs.shape[1]))
        if not staged.usable and staged.reason != "no_topic_votes":
            return done("failed", "verification_failed",
                        f"new file rejected before publication ({staged.reason}): {staged.detail}", **counts)
        if keep_backup and path.exists():
            backup_path = str(_keep_single_backup(path))
        tmp.replace(path)
        tmp = None
    except Exception as exc:  # noqa: BLE001
        return done("failed", "write_failed", str(exc), backup_path=backup_path, **counts)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)

    published = inspect_learned_profile(path, expected_dim=int(vecs.shape[1]))
    if not published.usable and published.reason != "no_topic_votes":
        return done("failed", "verification_failed",
                    f"published file rejected ({published.reason}): {published.detail}",
                    backup_path=backup_path, **counts)
    return done("written", backup_path=backup_path, **counts)


def _update_rocchio(item_id: int | None = None, vote_value: int | None = None, grade: int | None = None) -> None:
    """Refresh the learned profile after a vote change.

    Kept as the vote-record entrypoint (and a stable monkeypatch target) but now
    a thin wrapper: rather than applying a per-item incremental delta (which was
    non-idempotent — re-voting or changing a vote left stale contributions), it
    rebuilds the whole learned profile from the canonical vote set via
    :func:`_rebuild_rocchio_profile`. The ``item_id`` / ``vote_value`` / ``grade``
    arguments are accepted for backward compatibility but ignored, since the
    canonical vote set already reflects the just-recorded vote.
    """
    _rebuild_rocchio_profile()


# Minimum signed (+1/-1) votes before the learned LR ranker replaces the cosine
# baseline. 30 matches the documented design and is the
# defensible floor for an 11-feature model — below it the LR over-parameterizes.
# Single source of truth: reference this constant in docs/code, do not hardcode.
MIN_VOTES_FOR_LR = 30
class _VoteReasonsLock:
    """Serialize vote_reasons.json across threads and processes.

    The web server, CLI votes and a CLI brew's maintenance all rewrite the
    file; a thread lock alone let another process write back a stale copy.
    """

    def __init__(self) -> None:
        self._thread = Lock()
        self._file = None

    def __enter__(self):
        self._thread.acquire()
        try:
            if sys.platform != "emscripten":  # one process per browser tab
                from filelock import FileLock

                path = _vote_reasons_path()
                path.parent.mkdir(parents=True, exist_ok=True)
                self._file = FileLock(str(path) + ".lock", timeout=30)
                self._file.acquire()
        except BaseException:
            self._file = None
            self._thread.release()
            raise
        return self

    def __exit__(self, *_exc) -> None:
        file_lock, self._file = self._file, None
        try:
            if file_lock is not None:
                file_lock.release()
        finally:
            self._thread.release()


_VOTE_REASONS_LOCK = _VoteReasonsLock()
_FEEDBACK_MUTATION_LOCK = Lock()


class FeedbackStateError(RuntimeError):
    """Feedback could not be read or safely persisted; explicit recovery is needed."""


def _vote_reasons_path() -> Path:
    from .config import get_settings

    return Path(get_settings().db_path).parent / "vote_reasons.json"


def _read_vote_reasons() -> tuple[dict, bytes | None]:
    path = _vote_reasons_path()
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        return {}, None
    except OSError as exc:
        raise FeedbackStateError(
            "Feedback reasons cannot be read. Restore or repair vote_reasons.json before changing feedback."
        ) from exc
    def unique_keys(pairs):
        parsed = {}
        for key, value in pairs:
            if key in parsed:
                raise ValueError("duplicate item key")
            parsed[key] = value
        return parsed

    try:
        data = json.loads(original, object_pairs_hook=unique_keys)
        if not isinstance(data, dict) or any(
            not key.isdecimal() or int(key) <= 0 or str(int(key)) != key
            or not isinstance(reasons, list)
            or any(not isinstance(reason, str) for reason in reasons)
            for key, reasons in data.items()
        ):
            raise ValueError("expected item IDs mapped to lists of reason strings")
    except (ValueError, UnicodeError) as exc:
        raise FeedbackStateError(
            "Feedback reasons are invalid. Restore or repair vote_reasons.json before changing feedback; "
            "the existing file has been preserved."
        ) from exc
    return data, original


def _load_vote_reasons() -> dict:
    return _read_vote_reasons()[0]


def _write_vote_reasons(data: dict) -> None:
    _replace_vote_reasons(json.dumps(data, indent=2, sort_keys=True).encode("utf-8"))


def _replace_vote_reasons(content: bytes) -> None:
    path = _vote_reasons_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=".vote_reasons.", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def _feedback_transaction():
    """Validate before DB changes; compensate a file change if DB commit fails.

    The process lock serializes readers of the reason file with these writes.
    SQLite and a JSON file cannot provide a crash-atomic two-resource commit;
    this preserves both originals for ordinary write/commit failures.
    """
    with _VOTE_REASONS_LOCK:
        data, original = _read_vote_reasons()
        previous = {key: list(reasons) for key, reasons in data.items()}
        written = False
        try:
            with session_scope() as session:
                yield session, data
                if data != previous:
                    _write_vote_reasons(data)
                    written = True
        except Exception as exc:
            if written:
                try:
                    if original is None:
                        _vote_reasons_path().unlink()
                    else:
                        _replace_vote_reasons(original)
                except OSError as recovery_error:
                    raise FeedbackStateError(
                        "Feedback commit and reason-file recovery failed. Stop changing feedback "
                        "and restore vote_reasons.json from backup."
                    ) from recovery_error
            raise FeedbackStateError("Feedback and reasons were not saved. Retry after checking local storage.") from exc


def parse_vote_line(line: str) -> tuple[list[str], list[str]]:
    """Parse a vote line into (up_labels, down_labels).

    Accepts forms like ``"+R3 R7 -I5 W1"``, ``"+R3 +R7 -I5"``, ``"R3 R7"``.
    Tokens without an explicit sign default to ``+``. Tokens are case-folded
    to upper-case section prefixes (e.g. ``r3`` -> ``R3``). Malformed tokens
    are logged and skipped.
    """
    up: list[str] = []
    down: list[str] = []
    if not line:
        return up, down

    current_sign = "+"
    for raw in line.strip().split():
        tok = raw.strip()
        if not tok:
            continue

        # A bare sign (rare but tolerable) sets the default for what follows.
        if tok in {"+", "-"}:
            current_sign = tok
            continue

        m = _TOKEN_RE.match(tok)
        if not m:
            logger.warning("vote: skipping malformed token %r", tok)
            continue

        sign, prefix, number = m.groups()
        sign = sign or current_sign or "+"
        label = f"{prefix.upper()}{number}"
        if sign == "-":
            down.append(label)
        else:
            up.append(label)

    return up, down


def latest_digest_id() -> str | None:
    """Return the id of the most recently created digest, or ``None``."""
    init_db()
    with session_scope() as s:
        row = s.execute(
            select(DigestRow.id).order_by(DigestRow.created_at.desc()).limit(1)
        ).first()
        if row is None:
            return None
        return row[0]


def _resolve_labels(
    s, labels: Iterable[str], digest_id: str, *, sent_only: bool = False,
    run_id: str | None = None,
) -> tuple[list[int], list[str]]:
    """Resolve labels to item ids within a digest. Returns (ids, missing)."""
    found_ids: list[int] = []
    missing: list[str] = []
    if sent_only:
        sent_runs = s.execute(select(EmailDigestItemRow.run_id).where(
            EmailDigestItemRow.digest_id == digest_id,
        ).distinct()).scalars().all()
        if run_id is None or run_id not in sent_runs:
            logger.warning(
                'Email votes require an identified sent email snapshot for digest %s; '
                'current preview labels were not used', digest_id,
            )
            return [], list(labels)
        mapping = dict(s.execute(select(
            EmailDigestItemRow.item_label, EmailDigestItemRow.item_id,
        ).where(EmailDigestItemRow.digest_id == digest_id,
                EmailDigestItemRow.run_id == run_id)).all())
        for label in labels:
            if label in mapping:
                found_ids.append(int(mapping[label]))
            else:
                missing.append(label)
        return found_ids, missing
    for label in labels:
        item_id = s.execute(
            select(DigestItemRow.item_id).where(
                DigestItemRow.digest_id == digest_id,
                DigestItemRow.item_label == label,
            )
        ).scalar_one_or_none()
        if item_id is None:
            item_id = s.execute(
                select(ItemRow.id).where(
                    ItemRow.digest_id == digest_id,
                    ItemRow.item_label == label,
                )
            ).scalar_one_or_none()
        if item_id is None:
            missing.append(label)
        else:
            found_ids.append(int(item_id))
    return found_ids, missing


def record_votes(
    line: str, digest_id: str | None = None, *, run_id: str | None = None,
    sent_only: bool = False,
) -> dict[str, int]:
    """Persist votes parsed from ``line`` against the named (or latest) digest.

    Unknown labels are logged and skipped. Returns a count dict
    ``{"up": int, "down": int, "unknown": int}``.
    """
    init_db()
    up_labels, down_labels = parse_vote_line(line)
    counts = {"up": 0, "down": 0, "unknown": 0}

    sent_only = sent_only or run_id is not None
    target_digest = digest_id or (None if sent_only else latest_digest_id())
    if target_digest is None:
        logger.warning("vote: no digest available to resolve labels against")
        counts["unknown"] = len(up_labels) + len(down_labels)
        return counts

    with _FEEDBACK_MUTATION_LOCK:
        with _feedback_transaction() as (s, reasons):
            up_ids, up_missing = _resolve_labels(s, up_labels, target_digest, sent_only=sent_only, run_id=run_id)
            down_ids, down_missing = _resolve_labels(s, down_labels, target_digest, sent_only=sent_only, run_id=run_id)
            for label in up_missing + down_missing:
                logger.warning("vote: unknown label %r in digest %s", label, target_digest)
            for item_id in up_ids:
                _upsert_vote(s, item_id, 1)
                reasons.pop(str(item_id), None)
            for item_id in down_ids:
                _upsert_vote(s, item_id, -1)
            counts.update(up=len(up_ids), down=len(down_ids), unknown=len(up_missing) + len(down_missing))
        if up_ids or down_ids:
            from .rank.ranker import reset_lr_cache

            reset_lr_cache()
            _update_rocchio()

    return counts


def record_vote_by_id(item_id: int, value: int, grade: int | None = None) -> bool:
    """Persist a single vote keyed directly by item id (label-less path).

    Used by the local web UI where each item already has its DB id. ``value`` is
    the coarse sign (+1 / 0 / -1); ``grade`` is the optional 4-level preference
    percentage (100 / 70 / 40 / 10) that scales the learned-profile pull.

    Returns True on success, False if ``item_id`` does not exist.
    """
    if value not in (-1, 0, 1):
        logger.warning("vote: rejecting out-of-range value %r for item %d", value, item_id)
        return False

    init_db()
    with _FEEDBACK_MUTATION_LOCK:
        with _feedback_transaction() as (s, reasons):
            if s.get(ItemRow, item_id) is None:
                return False
            _upsert_vote(s, item_id, value, grade)
            if value == 1:
                reasons.pop(str(int(item_id)), None)
        from .rank.ranker import reset_lr_cache

        reset_lr_cache()
        _update_rocchio(item_id, value, grade)
    return True


def clear_rating_by_id(item_id: int) -> bool:
    """Clear current preference without deleting the item or its feedback history.

    A value-zero event records the explicit clearing action, never a neutral
    canonical vote. An already-unrated item is an idempotent no-op.
    """
    init_db()
    with _FEEDBACK_MUTATION_LOCK:
        with _feedback_transaction() as (s, reasons):
            if s.get(ItemRow, item_id) is None:
                return False
            rows = s.execute(select(VoteRow).where(VoteRow.item_id == item_id)).scalars().all()
            removed_reasons = reasons.pop(str(int(item_id)), None)
            changed = bool(rows) or removed_reasons is not None
            if changed:
                from .rank.ranker import _lr_weights_path, reset_lr_cache

                # Invalidate before commit: failure must not clear the vote while
                # a derived model still teaches it. A later DB failure can leave
                # missing caches, which are safely rebuilt from canonical votes.
                reset_lr_cache()
                for path in (_learned_profile_path(), _lr_weights_path()):
                    path.unlink(missing_ok=True)
                for row in rows:
                    s.delete(row)
                s.add(FeedbackEventRow(item_id=item_id, value=0, grade=None,
                                       recorded_at=datetime.now(timezone.utc)))
        if changed:
            _update_rocchio()
    return True


def get_vote_value(item_id: int) -> int | None:
    """Return the stored vote value (+1/0/-1) for ``item_id``, or None."""
    init_db()
    with session_scope() as s:
        return s.execute(
            select(VoteRow.value)
            .where(VoteRow.item_id == item_id)
            .order_by(VoteRow.created_at.desc(), VoteRow.id.desc())
            .limit(1)
        ).scalar_one_or_none()


def _latest_vote_values(item_ids: Iterable[int] | None = None) -> dict[int, int]:
    """Return latest vote values keyed by item id.

    Older local databases can contain duplicate vote rows from before the
    UNIQUE(item_id) migration. Always order before deduping so neutral/latest
    votes are not hidden by older signed rows.
    """
    ids = [] if item_ids is None else [int(item_id) for item_id in item_ids]
    if item_ids is not None and not ids:
        return {}
    init_db()
    with session_scope() as s:
        stmt = select(VoteRow.item_id, VoteRow.value).order_by(
            VoteRow.item_id,
            VoteRow.created_at.desc(),
            VoteRow.id.desc(),
        )
        if ids:
            stmt = stmt.where(VoteRow.item_id.in_(ids))
        rows = s.execute(stmt).all()

    latest: dict[int, int] = {}
    for item_id, value in rows:
        iid = int(item_id)
        if iid in latest:
            continue
        latest[iid] = int(value)
    return latest


def record_vote_reason(item_id: int, reason: str) -> bool:
    """Persist an optional qualitative feedback reason for a non-positive vote."""
    if reason not in ALLOWED_REASONS:
        return False
    init_db()
    with _FEEDBACK_MUTATION_LOCK:
        with _feedback_transaction() as (s, data):
            if s.get(ItemRow, item_id) is None:
                return False
            value = s.execute(select(VoteRow.value).where(VoteRow.item_id == item_id)
                              .order_by(VoteRow.created_at.desc(), VoteRow.id.desc()).limit(1)).scalar()
            if value not in (-1, 0):
                return False
            key = str(int(item_id))
            reasons = list(data.get(key) or [])
            changed = reason not in reasons
            if changed:
                reasons.append(reason)
                data[key] = reasons
        if changed:
            from .rank.ranker import reset_lr_cache

            reset_lr_cache()
            _update_rocchio()
    return True


def remove_vote_reason(item_id: int, reason: str) -> bool:
    """Remove one qualitative feedback reason for an item."""
    if reason not in ALLOWED_REASONS:
        return False
    init_db()
    with _FEEDBACK_MUTATION_LOCK:
        with _feedback_transaction() as (s, data):
            if s.get(ItemRow, item_id) is None:
                return False
            key = str(int(item_id))
            previous = list(data.get(key) or [])
            reasons = [r for r in previous if r != reason]
            if reasons:
                data[key] = reasons
            else:
                data.pop(key, None)
        if reasons != previous:
            from .rank.ranker import reset_lr_cache

            reset_lr_cache()
            _update_rocchio()
    return True


def get_vote_reasons(item_id: int) -> list[str]:
    with _VOTE_REASONS_LOCK:
        data = _load_vote_reasons()
    reasons = data.get(str(int(item_id))) or []
    return [r for r in reasons if r in ALLOWED_REASONS]


def reason_penalty_map(rows: Iterable[object] | None = None) -> dict[str, float]:
    """Return penalties derived from qualitative reason chips.

    Without ``rows`` this returns exact item-id penalties for compatibility.
    With current ranking candidates, it also applies soft generalized
    penalties by source, source bucket, and content type so feedback can affect
    future articles from similar feeds.
    """
    with _VOTE_REASONS_LOCK:
        data = _load_vote_reasons()
    reasoned_ids: list[int] = []
    for key in data:
        try:
            reasoned_ids.append(int(key))
        except (TypeError, ValueError):
            continue
    latest_votes = _latest_vote_values(reasoned_ids) if reasoned_ids else {}
    valid_data = {
        str(item_id): data.get(str(item_id)) or []
        for item_id in reasoned_ids
        if latest_votes.get(item_id) in (-1, 0)
    }
    penalties: dict[str, float] = {}
    for item_id, reasons in valid_data.items():
        total = 0.0
        for reason in list(reasons or []):
            total += REASON_PENALTIES.get(str(reason), 0.0)
        if total > 0:
            penalties[str(item_id)] = min(total, 0.30)
    if rows is None or not valid_data:
        return penalties

    try:
        from .rank.source_quality import content_type, source_bucket
    except Exception as e:  # noqa: BLE001
        logger.warning("vote: could not load source-quality helpers: %s", e)
        return penalties

    init_db()
    with session_scope() as s:
        raw_reasoned_rows = s.execute(
            select(ItemRow, VoteRow.created_at)
            .outerjoin(VoteRow, VoteRow.item_id == ItemRow.id)
            .where(ItemRow.id.in_([int(item_id) for item_id in valid_data]))
            .order_by(ItemRow.id, VoteRow.created_at.desc(), VoteRow.id.desc())
        ).all()
        voted_rows: list[tuple[ItemRow, datetime | None]] = []
        seen_reasoned: set[int] = set()
        for row, vote_created_at in raw_reasoned_rows:
            row_id = int(row.id)
            if row_id in seen_reasoned:
                continue
            seen_reasoned.add(row_id)
            s.expunge(row)
            timestamp = _first_timestamp(
                vote_created_at,
                getattr(row, "fetched_at", None),
                getattr(row, "published_at", None),
            )
            voted_rows.append((row, timestamp))

        raw_vote_rows = s.execute(
            select(VoteRow.item_id, VoteRow.value, VoteRow.created_at, ItemRow)
            .join(ItemRow, VoteRow.item_id == ItemRow.id)
            .order_by(VoteRow.item_id, VoteRow.created_at.desc(), VoteRow.id.desc())
        ).all()
        good_rows: list[tuple[ItemRow, datetime | None]] = []
        seen_votes: set[int] = set()
        for item_id, value, vote_created_at, row in raw_vote_rows:
            row_id = int(item_id)
            if row_id in seen_votes:
                continue
            seen_votes.add(row_id)
            if int(value) != 1:
                continue
            s.expunge(row)
            timestamp = _first_timestamp(
                vote_created_at,
                getattr(row, "fetched_at", None),
                getattr(row, "published_at", None),
            )
            good_rows.append((row, timestamp))

    source_penalties: dict[str, float] = {}
    bucket_penalties: dict[str, float] = {}
    content_penalties: dict[str, float] = {}
    # Only PUBLISHER/FEED-INTRINSIC reasons generalize by source/bucket/content —
    # these describe the venue, not the paper. Topic/timing reasons (off_topic,
    # already_known, not_urgent) do NOT generalize by publisher: a broad-scope
    # journal (Nature) publishes across all fields, so disliking off-topic Nature
    # papers must not penalize an on-topic Nature paper (it wrongly buried the one
    # liked paper on 2026-07-22). Topic dissimilarity is now captured semantically
    # by the LR's `neg_affinity` feature instead. off_topic etc. still apply their
    # EXACT per-item penalty above.
    generalizable = {
        "low_impact",
        "promotional",
        "access_friction",
    }
    now = datetime.now(timezone.utc)
    for row, timestamp in voted_rows:
        total = 0.0
        for reason in list(valid_data.get(str(int(row.id))) or []):
            if str(reason) in generalizable:
                total += REASON_PENALTIES.get(str(reason), 0.0)
        if total <= 0:
            continue
        signal = total * _recency_decay(timestamp, now)
        source = str(row.source or "").strip().lower()
        if source:
            _add_capped_signal(
                source_penalties,
                source,
                signal * 0.35,
                _SOURCE_GENERALIZATION_CAP,
            )
        bucket = source_bucket(row)
        _add_capped_signal(
            bucket_penalties,
            bucket,
            signal * 0.20,
            _BUCKET_GENERALIZATION_CAP,
        )
        ctype = content_type(row)
        _add_capped_signal(
            content_penalties,
            ctype,
            signal * 0.15,
            _CONTENT_GENERALIZATION_CAP,
        )

    for row, timestamp in good_rows:
        signal = _GOOD_VOTE_COUNTER_SIGNAL * _recency_decay(timestamp, now)
        source = str(row.source or "").strip().lower()
        if source:
            _add_capped_signal(
                source_penalties,
                source,
                -(signal * 0.35),
                _SOURCE_GENERALIZATION_CAP,
            )
        _add_capped_signal(
            bucket_penalties,
            source_bucket(row),
            -(signal * 0.20),
            _BUCKET_GENERALIZATION_CAP,
        )
        _add_capped_signal(
            content_penalties,
            content_type(row),
            -(signal * 0.15),
            _CONTENT_GENERALIZATION_CAP,
        )

    for row in rows:
        row_id = getattr(row, "id", None)
        keys: list[str] = []
        if isinstance(row_id, int):
            keys.append(str(row_id))
        external = getattr(row, "external_id", None)
        if isinstance(external, str) and external:
            keys.append(external)
        url = getattr(row, "url", None)
        if isinstance(url, str) and url:
            keys.append(url)
        if not keys:
            continue
        exact_key = str(row_id) if isinstance(row_id, int) else None
        if exact_key is not None and exact_key in penalties:
            continue
        source = str(getattr(row, "source", "") or "").strip().lower()
        generalized = 0.0
        if source:
            generalized += source_penalties.get(source, 0.0)
        generalized += bucket_penalties.get(source_bucket(row), 0.0)
        generalized += content_penalties.get(content_type(row), 0.0)
        if generalized <= 0:
            continue
        value = min(0.30, generalized)
        for key in keys:
            penalties[key] = min(0.30, penalties.get(key, 0.0) + value)
    return penalties


def vote_counts() -> dict[str, int]:
    """Return persisted vote counts split by Good, Bad, and Neutral.

    Older local databases may predate the UNIQUE(item_id) constraint and can
    contain multiple vote rows for one item. Treat the newest row as canonical
    so the UI and LR training agree with "latest vote wins" semantics.
    """
    return _count_vote_values(_latest_vote_values())


def _count_vote_values(latest: dict[int, int]) -> dict[str, int]:
    counts = {"good": 0, "bad": 0, "neutral": 0, "signed": 0, "total": 0}
    for value in latest.values():
        if int(value) == 1:
            counts["good"] += 1
        elif int(value) == -1:
            counts["bad"] += 1
        elif int(value) == 0:
            counts["neutral"] += 1

    counts["signed"] = counts["good"] + counts["bad"]
    counts["total"] = counts["signed"] + counts["neutral"]
    return counts


def signed_vote_count() -> int:
    """Count distinct items whose *latest* vote is signed (+1/-1).

    Uses ``_latest_vote_values`` (not a COUNT aggregate) because legacy duplicate
    rows can exist and "latest vote wins" — an item whose newest vote is neutral
    must not be counted even if an older signed row remains.
    """
    init_db()
    try:
        return sum(1 for value in _latest_vote_values().values() if value in (-1, 1))
    except Exception as e:  # noqa: BLE001
        logger.warning("vote: failed to count votes: %s", e)
        return 0


def latest_vote_timestamp() -> float | None:
    """Epoch seconds of the most recent vote of any kind, or None if no votes.

    Used to detect unapplied feedback: if a vote is newer than the trained LR
    file's mtime, the model is stale regardless of its age. Votes are append-only
    (a changed vote inserts a newer row), so this catches new AND changed votes.
    """
    init_db()
    try:
        with session_scope() as s:
            newest = s.execute(select(func.max(VoteRow.created_at))).scalar()
        if newest is None:
            return None
        ts = newest if newest.tzinfo else newest.replace(tzinfo=timezone.utc)
        return ts.timestamp()
    except Exception as e:  # noqa: BLE001
        logger.warning("vote: failed to read latest vote timestamp: %s", e)
        return None


def lr_training_status() -> dict[str, object]:
    """Return lightweight preference-ranking status for web/API display.

    Each brew reads the current votes. The default graded-kNN ranker needs
    enough signed ratings and at least one example of topic preference.
    ``model_trained`` retains the API's indicator of an active preference mode.
    """
    from .config import get_settings, resolve_scoring_mode
    from .rank.calibrate import MIN_VOTES_FOR_CALIBRATION

    # Wait for local feedback changes. Reading the atomically replaced reason
    # file keeps a status request from creating or rewriting the writer's lock.
    with _FEEDBACK_MUTATION_LOCK:
        latest = _latest_vote_values()
        reasons = _load_vote_reasons()
    counts = _count_vote_values(latest)
    examples = sum(
        is_semantic_vote(value, reasons.get(str(item_id), ()))
        for item_id, value in latest.items()
    )
    signed = counts["signed"]
    remaining = max(MIN_VOTES_FOR_LR - signed, 0)
    enough_preference_votes = remaining == 0
    mode = resolve_scoring_mode(get_settings())
    preference_active = enough_preference_votes and examples > 0 and mode == "hybrid_knn"
    if enough_preference_votes and examples and mode == "hybrid_lr":
        from .rank.ranker import get_lr_ranker

        preference_active = get_lr_ranker() is not None

    total = counts["total"]
    summary = (f"{total} rating{'' if total == 1 else 's'} recorded · "
               f"{examples} {'expresses' if examples == 1 else 'express'} a topic preference.")
    if preference_active:
        message = "Preference ranking is active. New ratings apply to your next brew."
        training_status = "ready"
    elif mode == "cosine":
        message = "Topic similarity mode is selected. Preference ranking is off."
        training_status = "disabled"
    elif signed and not examples:
        message = "Ranking uses your selected topics. Rate a paper for its topic fit to teach a preference."
        training_status = "needs_votes" if remaining else "no_topic_preferences"
    elif mode == "hybrid_lr" and enough_preference_votes:
        message = "Legacy preference weights are unavailable. Ranking uses topic similarity."
        training_status = "model_missing"
    else:
        message = (f"{remaining} more rating{' is' if remaining == 1 else 's are'} "
                   "needed for preference ranking.")
        training_status = "needs_votes"
    return {
        "learning_message": f"{summary} {message}",
        "vote_counts": counts,
        "preference_examples": examples,
        "min_votes_for_lr": MIN_VOTES_FOR_LR,
        "remaining_votes_for_lr": remaining,
        # The manual action checks the score calibrator. Same-policy scores are
        # checked when it runs, so status reads need not scan all historical scores.
        "can_train": signed >= MIN_VOTES_FOR_CALIBRATION and counts["good"] > 0 and counts["bad"] > 0,
        "calibration_requirement": (
            f"Calibration needs at least {MIN_VOTES_FOR_CALIBRATION} papers scored by the current "
            "ranking version, with both positive and negative ratings."
        ),
        "model_trained": preference_active,
        "training_status": training_status,
        "ranking_status": (
            "preference_active" if preference_active else "cosine_baseline"
        ),
        "scoring_mode": mode,
        "message": message,
    }


def train_lr_ranker() -> dict[str, object]:
    """Refresh the vote-derived ranking artifacts on demand.

    The graded kNN preference memory replaced the trained LR in serving, and it
    reads the vote table directly at each brew — there is no model to fit. The
    one artifact that IS fit from votes is the Platt score calibrator (usually
    refreshed during a brew); refitting it here means a manual "update my
    ranking" click takes effect immediately instead of at the next brew. The
    name is kept for the existing web endpoint/UI contract.
    """
    status = lr_training_status()
    if not status["can_train"]:
        return {
            "ok": False,
            "trained": False,
            "reason": "needs_votes",
            "message": status["calibration_requirement"],
            "status": status,
        }

    try:
        from .rank.calibrate import fit_calibrator

        calibration = fit_calibrator()
    except Exception as e:  # noqa: BLE001
        logger.exception("calibrator refresh failed")
        status = lr_training_status()
        return {
            "ok": False,
            "trained": False,
            "reason": "training_error",
            "message": f"Could not refresh ranking calibration: {type(e).__name__}: {e}",
            "status": status,
        }

    status = lr_training_status()
    # Report honestly: a RANKER_VERSION bump leaves no same-policy rows to fit,
    # so `fit_calibrator` returns None and nothing was refreshed. Claiming
    # success there made the button look like it worked every time.
    return {
        "ok": True,
        "trained": bool(calibration),
        "calibrated_votes": int(calibration["n"]) if calibration else 0,
        "message": (
            "Calibration refreshed."
            if calibration
            else status["calibration_requirement"]
        ),
        "status": status,
    }


def _upsert_vote(s, item_id: int, value: int, grade: int | None = None) -> None:
    """Insert or update the single vote row for ``item_id``.

    Enforces "latest vote wins" semantics paired with the UNIQUE
    constraint on ``votes.item_id``. When a prior vote of the opposite
    sign exists, logs an INFO line so flip patterns are visible in the
    feedback loop.
    """
    existing_rows = (
        s.execute(
            select(VoteRow)
            .where(VoteRow.item_id == item_id)
            .order_by(VoteRow.created_at.desc(), VoteRow.id.desc())
        )
        .scalars()
        .all()
    )
    existing = existing_rows[0] if existing_rows else None
    for duplicate in existing_rows[1:]:
        s.delete(duplicate)
    now = datetime.now(timezone.utc)
    s.add(FeedbackEventRow(item_id=item_id, value=value, grade=grade, recorded_at=now))
    if existing is None:
        s.add(VoteRow(item_id=item_id, value=value, grade=grade, created_at=now))
        return
    if existing.value != value:
        logger.info(
            "flipped vote on item %d: %+d -> %+d",
            item_id,
            existing.value,
            value,
        )
    existing.value = value
    existing.grade = grade
    existing.created_at = now


def _sample_training_pairs(
    up_indices: list[int],
    down_indices: list[int],
    max_pairs: int = 300,
) -> list[tuple[int, int]]:
    """Return up to ``max_pairs`` (up, down) index pairs sampled uniformly.

    Sampling across ALL combinations avoids the fixed-order bias of the previous
    implementation, which paired the first few up-voted items with every
    down-voted item until the cap was hit and silently dropped the rest — so
    later-voted positives never influenced training.
    """
    import numpy as np
    import itertools

    n_up = len(up_indices)
    n_down = len(down_indices)
    total = n_up * n_down
    if total <= max_pairs:
        return list(itertools.product(up_indices, down_indices))
    # Sample flat pair indices directly instead of materializing the full
    # Cartesian product (which is O(n_up * n_down) memory — e.g. 250k tuples at
    # 1000 balanced votes just to keep 300).
    rng = np.random.default_rng(0)  # fixed seed → reproducible training
    chosen = rng.choice(total, size=max_pairs, replace=False)
    return [(up_indices[int(i) // n_down], down_indices[int(i) % n_down]) for i in chosen]


def vote_dataset() -> tuple[np.ndarray, np.ndarray] | None:
    """Build (X, y) for LR training using engineered features.

    Returns None if fewer than MIN_VOTES_FOR_LR informative signed votes exist.
    Uses real ItemRow objects (not SimpleNamespace) so embeddings are identical
    to what inference uses — preventing train/infer feature distribution mismatch.
    """
    import numpy as np
    with _VOTE_REASONS_LOCK:
        reason_data = _load_vote_reasons()
    init_db()
    with session_scope() as s:
        raw_rows = s.execute(
            select(VoteRow.item_id, VoteRow.value, ItemRow)
            .join(ItemRow, VoteRow.item_id == ItemRow.id)
            .order_by(VoteRow.item_id, VoteRow.created_at.desc(), VoteRow.id.desc())
        ).all()

        seen_ids: set[int] = set()
        rows: list[ItemRow] = []
        ys: list[int] = []
        for item_id, value, row in raw_rows:
            iid = int(item_id)
            if iid in seen_ids:
                continue
            seen_ids.add(iid)
            if not is_semantic_vote(int(value), reason_data.get(str(iid)) or []):
                continue
            s.expunge(row)
            rows.append(row)
            ys.append(1 if int(value) > 0 else -1)

    if len(rows) < MIN_VOTES_FOR_LR:
        return None

    try:
        from .config import load_settings
        import yaml
        from pathlib import Path
        settings = load_settings()
        profile_data = yaml.safe_load(Path(settings.profile_path).read_text(encoding="utf-8"))
        from .models import Profile
        profile = Profile(**profile_data)
        try:
            from .rank.profile import build_profile_matrix_with_rocchio
            vote_count = int(signed_vote_count())
            profile_mat = build_profile_matrix_with_rocchio(profile, vote_count)
        except Exception:
            from .rank.profile import build_profile_matrix
            profile_mat = build_profile_matrix(profile)
    except Exception as e:  # noqa: BLE001
        # Do NOT fall back to a zero profile: that silently zeroes the cosine and
        # the cosine-interaction features, training (and then serving) a corrupt
        # model that still reports model_trained=True. Abort instead so the caller
        # reports a training error and keeps the previous good weights.
        logger.error("vote_dataset: profile load failed; aborting training: %s", e)
        return None

    X = _build_item_features(rows, profile_mat)
    y = np.asarray(ys, dtype=np.float32)

    # Generate pairwise training examples (RankNet/Bradley-Terry approach).
    # For each (upvoted item, downvoted item) pair, the difference vector
    # encodes "what makes a good item better than a bad one."
    # At inference, the LR weights apply to individual feature vectors directly —
    # this is valid because the weight vector encodes gradient from bad to good.
    up_indices = [i for i, label in enumerate(ys) if label == 1]
    down_indices = [i for i, label in enumerate(ys) if label == -1]
    if up_indices and down_indices:
        all_pairs = _sample_training_pairs(up_indices, down_indices)
        pairs_X: list[np.ndarray] = []
        pairs_y: list[float] = []
        for ui, di in all_pairs:
            diff = X[ui] - X[di]
            pairs_X.append(diff)
            pairs_y.append(1.0)
            # Add reverse for class balance
            pairs_X.append(-diff)
            pairs_y.append(-1.0)
        if pairs_X:
            all_X = np.array(pairs_X, dtype=np.float32)
            all_y = np.array(pairs_y, dtype=np.float32)
            return all_X, all_y

    return X, y  # fallback: pure pointwise if not enough for pairs
