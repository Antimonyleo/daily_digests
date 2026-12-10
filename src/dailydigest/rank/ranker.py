"""Cosine + LR ranker with downweight penalties and per-section caps.

The public callable :func:`score_items` is the single entry point used by
the pipeline. Internally it routes between the cosine baseline and the
hybrid cosine+LR scorer when an :class:`LRRanker` and >=30 votes are
available.
"""

from __future__ import annotations

import logging
import math
from collections.abc import Mapping
from datetime import UTC
from pathlib import Path
from threading import Lock
from typing import Any

import numpy as np

from ..store import ItemRow, item_metadata
from .embedding_cache import embed_item_rows, item_text
from .source_quality import (
    RANKER_VERSION,
    _research_quality_weight,
    is_high_quality_journal_source,
    is_low_impact_research,
    is_preprint_source,
    is_published_journal_source,
    is_unlisted_journal,
    publication_date_is_known,
    quality_adjusted_score,
    should_skip_item,
    source_bucket,
    source_diversity_key,
)

logger = logging.getLogger(__name__)

DOWNWEIGHT_PENALTY = 0.20
# Reciprocal Rank Fusion constant. Larger = flatter weighting of rank position.
RRF_K = 60

ScoreFeatureMap = dict[int, dict[str, Any]]


def _minmax(x: np.ndarray) -> np.ndarray:
    lo, hi = float(x.min()), float(x.max())
    if hi > lo:
        # No epsilon in the denominator: the branch guarantees hi > lo, and a
        # trailing 1e-6 would stop the max element from ever reaching 1.0, subtly
        # shifting how many items clear absolute gates like adaptive_size_bar.
        return (x - lo) / (hi - lo)
    return np.full_like(x, 0.5)


def _rank_desc(values: np.ndarray) -> np.ndarray:
    """Return zero-based average ranks; equal signals receive equal influence."""
    values = np.asarray(values)
    if values.ndim != 1 or not np.isfinite(values).all():
        raise ValueError("Ranking signals must be finite one-dimensional arrays")
    _unique, inverse, counts = np.unique(-values, return_inverse=True, return_counts=True)
    starts = np.cumsum(counts) - counts
    return (starts + (counts - 1) / 2.0)[inverse]


def _fuse_scores(
    qa: np.ndarray, lr_score: np.ndarray, *, preference_weight: float = 0.5
) -> np.ndarray:
    """Fuse quality and preference rankings with tie-aware weighted RRF.

    No usable preference contrast means no learned ordering: return the original
    quality scores, preserving their scale. With two active legs the normalized
    result is an ordering score, never an absolute quality or probability.
    ``preference_weight`` is an offline experiment control; 1 is a diagnostic
    preference-only arm that does not retain quality/avoidance ordering priors.
    """
    qa = np.asarray(qa, dtype=np.float32)
    preference = np.asarray(lr_score, dtype=np.float32)
    if qa.ndim != 1 or not np.isfinite(qa).all():
        raise ValueError("Quality scores must be a finite one-dimensional array")
    if not np.isfinite(preference_weight) or not 0.0 <= preference_weight <= 1.0:
        raise ValueError("preference_weight must be finite and between 0 and 1")
    if (
        not qa.size
        or preference_weight == 0.0
        or preference.shape != qa.shape
        or not np.isfinite(preference).all()
        or np.ptp(preference) == 0.0
    ):
        return qa.copy()
    r_qa = _rank_desc(qa)
    r_preference = _rank_desc(preference)
    fused = (
        (1.0 - preference_weight) / (RRF_K + r_qa + 1)
        + preference_weight / (RRF_K + r_preference + 1)
    )
    return _minmax(fused.astype(np.float32)).astype(np.float32)


def _scored_sort_key(pair: tuple[ItemRow, float]) -> tuple:
    """Break final score ties by persistent identity, not retrieval order."""
    row, score = pair
    row_id = getattr(row, "id", None)
    if isinstance(row_id, int):
        identity = (0, row_id)
    else:
        identity = (1, *(str(value) if isinstance(value, str) else "" for value in (
            getattr(row, "external_id", None), getattr(row, "url", None),
            getattr(row, "source", None), getattr(row, "title", None),
        )))
    return (-score, identity)


def _lr_weights_path() -> Path:
    from ..config import get_settings
    return Path(get_settings().db_path).parent / "lr_ranker.npz"


def _current_feature_schema() -> tuple[str, int]:
    from ..votes import LR_FEATURE_DIM, LR_FEATURE_SCHEMA_VERSION

    return LR_FEATURE_SCHEMA_VERSION, LR_FEATURE_DIM


def _npz_scalar(data: Any, key: str) -> Any:
    value = np.asarray(data[key])
    if value.size == 0:
        raise ValueError(f"{key} is empty")
    return value.reshape(-1)[0]


def _schema_version_from_npz(data: Any, key: str = "feature_schema_version") -> str:
    version = _npz_scalar(data, key)
    if isinstance(version, bytes):
        return version.decode("utf-8")
    return str(version)


def _item_text(row: ItemRow) -> str:
    return item_text(row)


# --------------------------------------------------------------------------- #
# LR ranker
# --------------------------------------------------------------------------- #


class LRRanker:
    """Logistic-regression scorer over title+abstract embeddings.

    Trained on votes (+1 / -1). ``score`` returns ``predict_proba(...)[:, 1]``
    (probability of an "up" vote).
    """

    def __init__(self) -> None:
        self.coef_: np.ndarray | None = None
        self.intercept_: float | None = None
        # Per-feature standardization (z-score) fitted on the training set and
        # reapplied at inference, so every engineered feature enters the model on
        # a common scale — L2 regularization stays even and no single raw-unit
        # feature can dominate / blow up its coefficient.
        self.mean_: np.ndarray | None = None
        self.scale_: np.ndarray | None = None
        self._classes: np.ndarray | None = None
        self._sk_model = None  # cached fitted sklearn model (when available)

    # ---- training -----------------------------------------------------------

    def fit(self, X: np.ndarray, y: np.ndarray, *, persist: bool = True) -> None:
        from sklearn.linear_model import LogisticRegression
        from ..votes import FEEDBACK_SEMANTICS_VERSION, feedback_reasons_signature

        reason_signature = feedback_reasons_signature()
        X = np.asarray(X, dtype=np.float32)
        y = np.asarray(y).astype(np.int32)
        # sklearn requires at least 2 classes.
        if np.unique(y).size < 2:
            raise ValueError("LRRanker.fit needs both +1 and -1 examples")

        feature_schema_version, feature_dim = _current_feature_schema()
        actual_dim = int(X.shape[1]) if X.ndim == 2 else -1
        if actual_dim != feature_dim:
            raise ValueError(
                "LRRanker.fit expected "
                f"{feature_dim} features for schema {feature_schema_version}, "
                f"got {actual_dim}"
            )

        # Standardize features (z-score) before fitting. Guard near-constant
        # columns (std≈0) with scale=1 to avoid amplifying inference noise.
        mean = X.mean(axis=0)
        scale = X.std(axis=0)
        scale = np.where(scale < 1e-6, 1.0, scale).astype(np.float32)
        mean = mean.astype(np.float32)
        Xs = (X - mean) / scale

        # Stronger L2 than before (C=0.3, was 0.5–1.0). With the de-confounded,
        # standardized feature set this keeps coefficients bounded (~1.5) and
        # prevents the sigmoid saturation / sign-flips seen with the old v4 set.
        C = 0.3
        clf = LogisticRegression(
            C=C, max_iter=2000, class_weight="balanced", random_state=0
        )
        clf.fit(Xs, y)
        # Serve exclusively through the manual standardized path so train==serve
        # regardless of whether we scored in-process or from reloaded weights.
        self._sk_model = None
        self._classes = clf.classes_.astype(np.int32)
        self.coef_ = clf.coef_.astype(np.float32, copy=False)
        self.intercept_ = float(clf.intercept_[0])
        self.mean_ = mean
        self.scale_ = scale

        if not persist:
            # In-memory fit only (e.g. benchmarks/experiments). Never touch the
            # production model artifact.
            return

        target = _lr_weights_path()
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".npz.tmp")
        with tmp.open("wb") as f:
            np.savez(
                f,
                coef=self.coef_,
                intercept=np.asarray([self.intercept_], dtype=np.float32),
                feature_mean=self.mean_,
                feature_scale=self.scale_,
                classes=self._classes,
                feature_dim=np.asarray([feature_dim], dtype=np.int32),
                feature_schema_version=np.asarray([feature_schema_version]),
                feedback_semantics_version=np.asarray([FEEDBACK_SEMANTICS_VERSION]),
                feedback_reasons_signature=np.asarray([reason_signature]),
            )
        tmp.replace(target)
        logger.info("LRRanker: saved weights to %s", target)

    # ---- persistence --------------------------------------------------------

    def load(self) -> bool:
        path = _lr_weights_path()
        if not path.exists():
            return False
        try:
            from ..votes import FEEDBACK_SEMANTICS_VERSION, feedback_reasons_signature

            feature_schema_version, feature_dim = _current_feature_schema()
            with np.load(path, allow_pickle=False) as data:
                coef = data["coef"].astype(np.float32, copy=False)
                intercept = float(data["intercept"][0])
                classes = (
                    data["classes"].astype(np.int32)
                    if "classes" in data.files
                    else np.asarray([-1, 1], dtype=np.int32)
                )

                if "feature_schema_version" not in data.files:
                    logger.warning(
                        "LRRanker: stale weights missing feature_schema_version; "
                        "will retrain"
                    )
                    return False
                saved_schema_version = _schema_version_from_npz(data)
                if saved_schema_version != feature_schema_version:
                    logger.warning(
                        "LRRanker: stale weights (feature_schema_version=%r, "
                        "expected=%r); will retrain",
                        saved_schema_version,
                        feature_schema_version,
                    )
                    return False

                if (
                    "feedback_semantics_version" not in data.files
                    or _schema_version_from_npz(data, "feedback_semantics_version")
                    != FEEDBACK_SEMANTICS_VERSION
                ):
                    logger.warning("LRRanker: ignoring weights from an incompatible feedback policy")
                    return False

                if (
                    "feedback_reasons_signature" not in data.files
                    or _schema_version_from_npz(data, "feedback_reasons_signature")
                    != feedback_reasons_signature()
                ):
                    logger.warning("LRRanker: ignoring weights trained before feedback reasons changed")
                    return False

                if "feature_dim" not in data.files:
                    logger.warning("LRRanker: stale weights missing feature_dim; will retrain")
                    return False
                saved_dim = int(_npz_scalar(data, "feature_dim"))
                actual_dim = int(coef.shape[1] if coef.ndim > 1 else coef.shape[0])
                if saved_dim != feature_dim or actual_dim != feature_dim:
                    logger.warning(
                        "LRRanker: stale weights (dim=%d, coef_dim=%d, expected=%d); "
                        "will retrain",
                        saved_dim,
                        actual_dim,
                        feature_dim,
                    )
                    return False

                if "feature_mean" not in data.files or "feature_scale" not in data.files:
                    logger.warning(
                        "LRRanker: stale weights missing standardization params; "
                        "will retrain"
                    )
                    return False
                mean = data["feature_mean"].astype(np.float32, copy=False)
                scale = data["feature_scale"].astype(np.float32, copy=False)

            self.coef_ = coef
            self.intercept_ = intercept
            self.mean_ = mean
            self.scale_ = scale
            self._classes = classes
            self._sk_model = None
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning("LRRanker: failed to load weights: %s", e)
            return False

    # ---- inference ----------------------------------------------------------

    def decision_function(self, embeddings: np.ndarray) -> np.ndarray:
        """Raw standardized margin (logit z) for the positive class.

        Use this — NOT :meth:`score` — for *ranking*. The retrieved pool is
        pre-filtered to be relevant, so the sigmoid saturates: hundreds of items
        map to prob==1.0 (float precision) and become tied, destroying the LR's
        discrimination exactly at the top of the list. The logit is monotone with
        the probability but keeps every item distinct, so RRF can rank on it.
        """
        if self.coef_ is None or self.intercept_ is None:
            raise RuntimeError("LRRanker is not fitted; call fit() or load() first")
        # Standardize with the persisted train-set mean/scale. sklearn's binary LR
        # stores coef/intercept oriented for class_[1] (the positive class). Using
        # the standardized manual path for BOTH freshly-fit and reloaded models
        # guarantees train==serve.
        x = embeddings.astype(np.float32, copy=False)
        if self.mean_ is not None and self.scale_ is not None:
            x = (x - self.mean_) / self.scale_
        return (x @ self.coef_.reshape(-1) + np.float32(self.intercept_)).astype(
            np.float32, copy=False
        )

    def score(self, embeddings: np.ndarray) -> np.ndarray:
        """Positive-class probability (sigmoid of the margin). For DISPLAY/thresholds;
        rank with :meth:`decision_function` instead (see its docstring)."""
        z = self.decision_function(embeddings)
        prob_pos = 1.0 / (1.0 + np.exp(-z))
        return prob_pos.astype(np.float32, copy=False)


# Module-level singleton + load cache. ``None`` = not yet attempted; ``False``
# = attempted and unavailable; otherwise the loaded ranker instance.
_LR_SINGLETON: LRRanker | None | bool = None
_LR_LOCK = Lock()


def get_lr_ranker() -> LRRanker | None:
    """Return a loaded LRRanker singleton, or ``None`` if weights missing."""
    global _LR_SINGLETON
    if _LR_SINGLETON is False:
        if not _lr_weights_path().exists():
            return None
        _LR_SINGLETON = None
    if isinstance(_LR_SINGLETON, LRRanker):
        return _LR_SINGLETON
    with _LR_LOCK:
        if _LR_SINGLETON is False:
            return None
        if isinstance(_LR_SINGLETON, LRRanker):
            return _LR_SINGLETON
        ranker = LRRanker()
        if ranker.load():
            _LR_SINGLETON = ranker
            return ranker
        _LR_SINGLETON = False
        return None


def reset_lr_cache() -> None:
    """Drop the cached LR ranker (used after retraining)."""
    global _LR_SINGLETON
    with _LR_LOCK:
        _LR_SINGLETON = None


def _vote_count() -> int:
    try:
        from ..votes import signed_vote_count
        return signed_vote_count()
    except Exception as e:  # noqa: BLE001
        logger.warning("ranker: failed to count votes: %s", e)
        return 0


# --------------------------------------------------------------------------- #
# Scoring
# --------------------------------------------------------------------------- #


def _multi_cosine(vecs: np.ndarray, profile_mat: np.ndarray, k: int | None = None) -> np.ndarray:
    """Score each item by 0.7*max_similarity + 0.3*top3_mean over profile facets.

    Each profile row is L2-normalized to a unit vector first, so every facet
    yields a *true* cosine in [-1, 1] regardless of its construction weight, and
    the best-matching facet (top1) rewards a specialist match over a generalist.

    Why unit-normalize rather than divide by the max row norm (the old approach):
    rows are built as ``weight × unit_vec``, and dividing every similarity by the
    single largest row norm scales down *all the other* facets. A single
    high-weight row — e.g. the Rocchio learned vector, whose weight grows to ~8.7
    as votes accumulate — would then collapse the whole score range (observed:
    a 0.47–0.71 spread crushed to 0.08–0.12), swamping topic separation under the
    venue-prestige bonus. Unit-normalizing makes each facet's weight irrelevant to
    the cosine magnitude, keeping a stable scale that downstream absolute
    thresholds (relevance floor, adaptive size bar) depend on.
    """
    row_norms = np.linalg.norm(profile_mat, axis=1, keepdims=True)
    unit = profile_mat / np.clip(row_norms, 1e-9, None)
    sims = (vecs @ unit.T.astype(np.float32)).astype(np.float32)
    # Bounded per-facet importance applied POST-cosine. Row construction weight
    # (row_norm) is clamped to <=1.0 and used as a multiplier so a *context* facet
    # (a peripheral "keep-me-informed" keyword, built at weight < 1) cannot let an
    # item win on the top-1/max purely by matching that one peripheral term —
    # while core facets (weight >= 1) keep full cosine. Clamping at 1.0 (never
    # boosting above the true cosine) preserves the absolute score scale the
    # relevance floor depends on; a high-weight row (bio, seed, Rocchio) therefore
    # behaves exactly as before (unit cosine), so this is inert for profiles with
    # no context facets.
    facet_w = np.clip(row_norms.reshape(1, -1), 0.0, 1.0).astype(np.float32)
    sims = sims * facet_w
    n = sims.shape[1]
    if n <= 1:
        return sims.max(axis=1).astype(np.float32)
    top1 = sims.max(axis=1)
    k3 = min(3, n)
    top3 = np.sort(sims, axis=1)[:, -k3:].mean(axis=1)
    return (0.7 * top1 + 0.3 * top3).astype(np.float32)


def _cosine_sim(vecs: np.ndarray, profile: np.ndarray) -> np.ndarray:
    """Dispatch to multi-vector or single-vector cosine based on profile shape."""
    if profile.ndim == 1:
        return (vecs @ profile.astype(np.float32, copy=False)).astype(np.float32)
    return _multi_cosine(vecs, profile)


def profile_relevance_scores(
    vecs: np.ndarray,
    static_mat: np.ndarray,
    *,
    learned_vector: np.ndarray | None = None,
    learned_weight: float = 0.0,
) -> np.ndarray:
    """Pure, opt-in bounded Rocchio ablation, with no model or database access.

    Callers supply unit item embeddings and the static profile. A convex score
    blend bounds the learned contribution by ``learned_weight`` independently
    of facet count. It changes score scale; replay gates must be checked before
    considering any serving change. Omitted or unusable learning stays static.
    """
    if not np.isfinite(learned_weight) or not 0.0 <= learned_weight <= 1.0:
        raise ValueError("learned_weight must be finite and between 0 and 1")
    vecs = np.asarray(vecs, dtype=np.float32)
    static_mat = np.asarray(static_mat, dtype=np.float32)
    if vecs.ndim != 2 or not np.isfinite(vecs).all():
        raise ValueError("Item embeddings must be a finite matrix")
    if static_mat.ndim not in (1, 2) or not np.isfinite(static_mat).all():
        raise ValueError("Static profile must be a finite vector or matrix")
    if static_mat.size and static_mat.shape[-1] != vecs.shape[1]:
        raise ValueError("Item and profile embedding dimensions must match")
    base = (_cosine_sim(vecs, static_mat) if static_mat.size
            else np.zeros(len(vecs), dtype=np.float32))
    if learned_vector is None or learned_weight == 0.0:
        return base
    learned = np.asarray(learned_vector, dtype=np.float32)
    if learned.shape != (vecs.shape[1],) or not np.isfinite(learned).all():
        return base
    norm = float(np.linalg.norm(learned))
    if not np.isfinite(norm) or norm < 1e-6:
        return base
    return ((1.0 - learned_weight) * base
            + learned_weight * (vecs @ (learned / norm))).astype(np.float32)


def _reason_penalty_for(row: ItemRow, reason_penalty_map: Mapping[Any, float] | None) -> float:
    """Return an optional per-item feedback penalty supplied by the caller.

    The map is intentionally plain data so qualitative reason-chip feedback can
    influence ranking without coupling this module to the feedback store.
    Primary keys are item ids; stringified ids are also accepted for JSON-loaded
    maps. ``external_id`` and ``url`` are fallback keys for tests or callers
    that rank rows before database ids exist.
    """
    if not reason_penalty_map:
        return 0.0

    candidates: list[Any] = []
    for attr in ("id", "external_id", "url"):
        value = getattr(row, attr, None)
        if isinstance(value, (int, str)) and value not in candidates:
            candidates.append(value)
            if isinstance(value, int):
                candidates.append(str(value))

    for key in candidates:
        if key not in reason_penalty_map:
            continue
        try:
            return max(0.0, min(0.30, float(reason_penalty_map[key])))
        except (TypeError, ValueError):
            return 0.0
    return 0.0


def _row_feature_key(row: ItemRow) -> int:
    row_id = getattr(row, "id", None)
    return int(row_id) if isinstance(row_id, int) else id(row)


def _downweight_hit(row: ItemRow, downweight_terms: list[str]) -> bool:
    from ..text_matching import contains_term

    return any(contains_term(_item_text(row), term) for term in downweight_terms if term)


def _feature_payload(
    row: ItemRow,
    *,
    topic_score: float,
    learned_score: float,
    hybrid_score: float,
    final_score: float,
    reason_penalty: float,
    downweight_penalty: float,
    scoring_mode: str,
    primary_facet: str = "",
    secondary_facets: list[str] | None = None,
    primary_facet_score: float = 0.0,
    topic_priority: float = 0.0,
    topic_priority_bonus: float = 0.0,
) -> dict[str, Any]:
    return {
        "ranker_version": RANKER_VERSION,
        "topic_score": float(topic_score),
        "learned_score": float(learned_score),
        "hybrid_score": float(hybrid_score),
        "final_score": float(final_score),
        "rank_score": float(final_score),
        "confidence_score": float(final_score),
        "quality_score": float(final_score),
        "preference_signal": 0.0,
        "preference_weight": 0.0,
        "preference_informative": False,
        "reason_penalty": float(reason_penalty),
        "downweight_penalty": float(downweight_penalty),
        "source_bucket": source_bucket(row),
        "scoring_mode": scoring_mode,
        # Facet attribution (P1) — CONTRACT keys, always present.
        "primary_facet": str(primary_facet or ""),
        "secondary_facets": list(secondary_facets or []),
        "primary_facet_score": float(primary_facet_score),
        "topic_priority": float(topic_priority),
        "topic_priority_bonus": float(topic_priority_bonus),
    }


def _cosine_score_items(
    items: list[ItemRow],
    profile_vec: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
) -> list[tuple[ItemRow, float]]:
    """Cosine baseline: embed title+abstract, score against profile.

    ``profile_vec`` may be a 1-D centroid (shape [D]) or a 2-D matrix (shape
    [N, D]) from :func:`build_profile_matrix`.  The 2-D path uses top-k-mean
    cosine for OR-style multi-interest matching.
    """
    items = [item for item in items if not should_skip_item(item)]
    if not items:
        return []

    vecs = embed_item_rows(items)
    if profile_vec.size == 0 or vecs.size == 0:
        sims = np.zeros(len(items), dtype=np.float32)
    else:
        sims = _cosine_sim(vecs, profile_vec)

    final, _features = _apply_quality_adjustments_with_features(
        items,
        sims,
        downweight_terms,
        reason_penalty_map,
        learned_scores=np.zeros(len(items), dtype=np.float32),
        hybrid_scores=sims,
        scoring_mode="cosine",
    )
    scored = list(zip(items, final, strict=True))
    scored.sort(key=_scored_sort_key)
    return scored


def _freshness_penalty(row: Any) -> float:
    """Return a score penalty based on item age, with per-section decay curves."""
    from datetime import datetime
    published = getattr(row, "published_at", None)
    if not isinstance(published, datetime):
        return 0.0  # unknown date — don't guess from fetched_at
    ref = published if published.tzinfo is not None else published.replace(tzinfo=UTC)
    now = datetime.now(UTC)
    age_days = max(0.0, (now - ref).total_seconds() / 86400)
    age_hours = age_days * 24
    section = str(getattr(row, "section", "") or "").lower()

    if section == "research":
        if not publication_date_is_known(row):
            return 0.0
        # Academic papers stay fresh for weeks; bonus for very new papers
        if age_days < 2.0:
            return -0.05  # freshness bonus
        return min(0.08, max(0.0, (age_days - 2.0) / 28.0) * 0.08)
    elif section in ("world", "industry"):
        # Breaking-news bonus for items published < 6 hours ago
        if age_hours < 6.0:
            return -0.04
        # News decays fast — HN-style gravity
        return min(0.20, ((age_hours / 72.0) ** 1.5) * 0.20)
    elif section == "regulatory":
        # Regulatory updates stay relevant longer than news
        return min(0.10, max(0.0, (age_days - 1.0) / 90.0) * 0.10)
    else:
        # Default: gentle linear ramp
        return min(0.10, max(0.0, (age_days - 1.5) * 0.010))


def _attribute_or_none(
    vecs: np.ndarray, attribution: Any | None, n_items: int
) -> list[Any] | None:
    """Compute per-item facet attributions aligned to ``items``, or None.

    Returns None (fully backward-compatible: no bonus, default feature keys) when
    no attribution context is supplied or item vectors are unavailable.
    """
    if attribution is None:
        return None
    if vecs is None or getattr(vecs, "size", 0) == 0 or vecs.shape[0] != n_items:
        return None
    try:
        from .profile import attribute_items

        return attribute_items(vecs, attribution)
    except Exception as e:  # noqa: BLE001
        logger.warning("facet attribution failed: %s", e)
        return None


def _apply_quality_adjustments_with_features(
    items: list[ItemRow],
    base_scores: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
    *,
    learned_scores: np.ndarray,
    hybrid_scores: np.ndarray,
    scoring_mode: str,
    facet_attr: list[Any] | None = None,
) -> tuple[list[float], ScoreFeatureMap]:
    texts = [_item_text(r) for r in items]
    terms_lc = [t.lower() for t in downweight_terms if t and t.strip()]
    quality_weight = _research_quality_weight()
    result: list[float] = []
    features: ScoreFeatureMap = {}
    for idx, (row, base, learned, hybrid, _txt) in enumerate(zip(
        items,
        base_scores,
        learned_scores,
        hybrid_scores,
        texts,
        strict=True,
    )):
        reason_penalty = _reason_penalty_for(row, reason_penalty_map)
        quality_score = quality_adjusted_score(row, float(base), quality_weight=quality_weight)
        score = quality_score - reason_penalty
        freshness_pen = _freshness_penalty(row)
        score -= freshness_pen  # negative value = bonus (score increases)
        downweight_penalty = (
            DOWNWEIGHT_PENALTY
            if terms_lc and _downweight_hit(row, terms_lc)
            else 0.0
        )
        if downweight_penalty:
            score -= downweight_penalty
        # Topic priority is persisted here, but applied later as a selection-order
        # preference in the pipeline. Keeping it out of this score ensures it
        # cannot change low-impact eligibility or the final-score cutoff.
        attr = facet_attr[idx] if facet_attr is not None and idx < len(facet_attr) else None
        priority_bonus = float(getattr(attr, "priority_bonus", 0.0)) if attr is not None else 0.0
        score_float = max(0.0, min(1.0, float(score)))
        result.append(score_float)
        features[_row_feature_key(row)] = _feature_payload(
            row,
            topic_score=float(base),
            learned_score=float(learned),
            hybrid_score=float(hybrid),
            final_score=score_float,
            reason_penalty=float(reason_penalty),
            downweight_penalty=float(downweight_penalty),
            scoring_mode=scoring_mode,
            primary_facet=str(getattr(attr, "primary", "") or "") if attr is not None else "",
            secondary_facets=list(getattr(attr, "secondaries", []) or []) if attr is not None else [],
            primary_facet_score=float(getattr(attr, "primary_score", 0.0)) if attr is not None else 0.0,
            topic_priority=float(getattr(attr, "priority", 0.0)) if attr is not None else 0.0,
            topic_priority_bonus=priority_bonus,
        )
        features[_row_feature_key(row)]["quality_adjustment"] = float(quality_score - base)
        features[_row_feature_key(row)]["freshness_penalty"] = float(freshness_pen)
    return result, features


def _cosine_score_items_with_features(
    items: list[ItemRow],
    profile_vec: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
    attribution: Any | None = None,
    prepare_quality=None,
) -> tuple[list[tuple[ItemRow, float]], ScoreFeatureMap]:
    items = [item for item in items if not should_skip_item(item)]
    if not items:
        return [], {}

    vecs = embed_item_rows(items)
    if profile_vec.size == 0 or vecs.size == 0:
        sims = np.zeros(len(items), dtype=np.float32)
    else:
        sims = _cosine_sim(vecs, profile_vec)

    if prepare_quality is not None:
        prepare_quality(items, sims)
    facet_attr = _attribute_or_none(vecs, attribution, len(items))
    final, features = _apply_quality_adjustments_with_features(
        items,
        sims,
        downweight_terms,
        reason_penalty_map,
        learned_scores=np.zeros(len(items), dtype=np.float32),
        hybrid_scores=sims,
        scoring_mode="cosine",
        facet_attr=facet_attr,
    )
    scored = list(zip(items, final, strict=True))
    scored.sort(key=_scored_sort_key)
    return scored, features


def score_items_lr(
    items: list[ItemRow],
    profile_vec: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
    attribution: Any | None = None,
) -> list[tuple[ItemRow, float]]:
    """Hybrid scorer without the feature snapshots.

    Delegates to :func:`score_items_with_features` rather than repeating the
    fusion. The two used to carry separate copies of the same blend, so a change
    to one could silently diverge from the other and only one was under test.
    """
    scored, _features = score_items_with_features(
        items,
        profile_vec,
        downweight_terms,
        reason_penalty_map,
        attribution=attribution,
    )
    return scored


def score_items_with_features(
    items: list[ItemRow],
    profile_vec: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
    attribution: Any | None = None,
    *,
    preference_weight: float = 0.5,
    prepare_quality=None,
) -> tuple[list[tuple[ItemRow, float]], ScoreFeatureMap]:
    """Score items and return per-row feature snapshots keyed by item id/id(row)."""
    if not items:
        return [], {}

    from ..config import get_settings, resolve_scoring_mode
    from ..votes import MIN_VOTES_FOR_LR

    mode = resolve_scoring_mode(get_settings())
    if mode == "cosine" or _vote_count() < MIN_VOTES_FOR_LR:
        # That path drops skipped entries itself; doing it here too ran every
        # text rule twice.
        return _cosine_score_items_with_features(
            items,
            profile_vec,
            downweight_terms,
            reason_penalty_map,
            attribution=attribution,
            prepare_quality=prepare_quality,
        )

    items = [item for item in items if not should_skip_item(item)]
    if not items:
        return [], {}

    vecs = embed_item_rows(items)
    if profile_vec.size == 0 or vecs.size == 0:
        cosine = np.zeros(len(items), dtype=np.float32)
    else:
        cosine = _cosine_sim(vecs, profile_vec)

    if prepare_quality is not None:
        prepare_quality(items, cosine)

    try:
        if mode == "hybrid_lr":
            lr = get_lr_ranker()
            if lr is None:
                raise RuntimeError("SCORING_MODE=hybrid_lr but no trained weights")
            from ..votes import _build_item_features

            matrix = _build_item_features(
                items,
                profile_vec if profile_vec.ndim == 2 else profile_vec.reshape(1, -1),
            )
            fusion_signal = lr.decision_function(matrix)
            display = lr.score(matrix)
        else:
            from ..votes import knn_preference_scores

            fusion_signal = knn_preference_scores(items)
            # Display/uncertainty scale: [-1, 1] -> [0, 1]. NOTE this is NOT a
            # calibrated probability and its median sits near 0.33, so 0.5 is not
            # a "no signal" midpoint (see the exploration-slot note in pipeline).
            display = ((fusion_signal + 1.0) / 2.0).astype(np.float32)
        fusion_signal = np.asarray(fusion_signal, dtype=np.float32)
        display = np.asarray(display, dtype=np.float32)
        if (
            fusion_signal.shape != (len(items),)
            or display.shape != (len(items),)
            or not np.isfinite(fusion_signal).all()
            or not np.isfinite(display).all()
        ):
            raise ValueError("Preference scorer returned invalid or non-finite signals")
    except Exception as e:  # noqa: BLE001
        logger.warning("%s scoring failed (%s); falling back to cosine", mode, e)
        return _cosine_score_items_with_features(
            items,
            profile_vec,
            downweight_terms,
            reason_penalty_map,
            attribution=attribution,
        )

    facet_attr = _attribute_or_none(vecs, attribution, len(items))
    # Apply quality adjustments on raw cosine so calibrated thresholds remain meaningful
    final, features = _apply_quality_adjustments_with_features(
        items,
        cosine,  # raw cosine, not normalized blend
        downweight_terms,
        reason_penalty_map,
        # Display/uncertainty scale: [-1, 1] -> [0, 1], 0.5 = no vote signal.
        learned_scores=display,
        hybrid_scores=cosine,
        scoring_mode=mode,
        facet_attr=facet_attr,
    )
    # Fuse the quality-adjusted ranking with the learned ranking. Judge modes on
    # head metrics (nDCG, P@K, must-read recall), not full-list pairwise accuracy
    # alone, which once hid a head-of-list regression.
    preference_informative = bool(np.ptp(fusion_signal) > 0.0)
    blended_rank = _fuse_scores(
        np.array(final, dtype=np.float32), fusion_signal,
        preference_weight=preference_weight,
    ).tolist()
    # Update features to record the hybrid blend
    for i, (row, _) in enumerate(zip(items, blended_rank, strict=True)):
        key = _row_feature_key(row)
        if key in features:
            features[key]["confidence_score"] = float(final[i])
            features[key]["preference_signal"] = float(fusion_signal[i])
            features[key]["preference_weight"] = float(preference_weight)
            features[key]["preference_informative"] = preference_informative
            features[key]["rank_score"] = float(blended_rank[i])
            features[key]["hybrid_score"] = float(blended_rank[i])
            features[key]["final_score"] = float(blended_rank[i])
            features[key]["scoring_mode"] = mode
    scored = list(zip(items, blended_rank, strict=True))
    scored.sort(key=_scored_sort_key)
    return scored, features


def score_items(
    items: list[ItemRow],
    profile_vec: np.ndarray,
    downweight_terms: list[str],
    reason_penalty_map: Mapping[Any, float] | None = None,
) -> list[tuple[ItemRow, float]]:
    """Public scorer. Routes through hybrid LR when available, else cosine."""
    return score_items_lr(items, profile_vec, downweight_terms, reason_penalty_map)


def _pick_news_balanced(
    section_scored: list[tuple[ItemRow, float]],
    cap: int,
) -> list[tuple[ItemRow, float]]:
    """Fill a news section by score but cap any single source's share.

    A prolific feed (e.g. STAT) would otherwise take most of the section with
    near-duplicate items. Limit each source to ~1/3 of the cap (>=2) on a first
    pass, then relax to fill any remaining slots so the section is never short.
    """
    if cap <= 0 or not section_scored:
        return []
    ranked = sorted(section_scored, key=lambda t: t[1], reverse=True)
    max_per_source = max(2, math.ceil(cap / 3))
    counts: dict[str, int] = {}
    picked: list[tuple[ItemRow, float]] = []
    picked_ids: set[int] = set()

    def _key(row: ItemRow) -> str:
        return str(getattr(row, "source", "") or "").strip().lower()

    def _identity(row: ItemRow) -> int:
        # De-duplicate on the ITEM id, falling back to object identity only for
        # unsaved rows. id(row) alone silently admits the same paper twice when
        # two ItemRow objects describe one item (e.g. rows loaded in separate
        # sessions), which is exactly how a duplicate reached the research slate
        # and aborted a brew on the digest_items unique constraint.
        row_id = getattr(row, "id", None)
        return int(row_id) if isinstance(row_id, int) else id(row)

    for row, score in ranked:
        if len(picked) >= cap:
            break
        if _identity(row) in picked_ids:
            continue
        src = _key(row)
        if counts.get(src, 0) >= max_per_source:
            continue
        picked.append((row, score))
        picked_ids.add(_identity(row))
        counts[src] = counts.get(src, 0) + 1
    # Relax the per-source cap to backfill if diversity left the section short.
    if len(picked) < cap:
        for row, score in ranked:
            if len(picked) >= cap:
                break
            if _identity(row) not in picked_ids:
                picked.append((row, score))
                picked_ids.add(_identity(row))
    return picked


def pick_top_per_section(
    scored: list[tuple[ItemRow, float]],
    caps: dict[str, int],
    catch_up: bool = False,
    score_features: ScoreFeatureMap | None = None,
    *,
    settings: Any | None = None,
    selection_facts: Mapping[int, Mapping[str, Any]] | None = None,
    experimental_unknown_journal_cap: int | None = None,
) -> list[tuple[ItemRow, float]]:
    """Take up to caps[section] while protecting research source diversity.

    Research needs editorial balance, not just the top cosine/LR scores.
    Preprints across fields are allowed through when they are strong matches, but
    they cannot consume most of the research section when high-quality journal
    articles are available. ``catch_up`` relaxes that balance so a post-gap
    backlog (which the date-backfilling preprint/aggregator sources dominate)
    can fill the expanded section. When feature snapshots are available, the
    low-impact gate uses their raw topic score rather than the fused rank.
    Offline replay may supply frozen settings and per-candidate source facts.
    """
    out: list[tuple[ItemRow, float]] = []
    for section, cap in caps.items():
        if cap <= 0:
            continue
        section_scored = [(row, score) for row, score in scored if (row.section or "") == section]
        if section == "research":
            out.extend(
                _pick_research_balanced(
                    section_scored,
                    cap,
                    catch_up=catch_up,
                    score_features=score_features,
                    settings=settings,
                    selection_facts=selection_facts,
                    experimental_unknown_journal_cap=experimental_unknown_journal_cap,
                )
            )
        elif section == "events":
            out.extend(_pick_events_and_calls(section_scored, cap))
        else:
            out.extend(_pick_news_balanced(section_scored, cap))
    out.sort(key=lambda t: t[1], reverse=True)
    return out


def _pick_events_and_calls(
    section_scored: list[tuple[ItemRow, float]],
    cap: int,
) -> list[tuple[ItemRow, float]]:
    """Share Events & Calls between meetings and fellowship/award calls.

    Meeting titles name a field and match topics closely; a fellowship open to
    any life scientist matches less, so a pure score order never shows calls.
    Up to 40% of the slots (at least one of two or more) go to the best
    eligible calls; a single slot stays in score order. Unused slots return
    to meetings and the other way round.
    """
    calls, meetings = [], []
    for pair in section_scored:
        (calls if item_metadata(pair[0]).get("record_type") == "call" else meetings).append(pair)
    if not calls or not meetings or cap < 2:
        return _pick_news_balanced(section_scored, cap)
    picked_calls = _pick_news_balanced(calls, min(len(calls), max(1, math.floor(cap * 0.4))))
    picked_meetings = _pick_news_balanced(meetings, cap - len(picked_calls))
    if len(picked_calls) + len(picked_meetings) < cap:
        picked_calls = _pick_news_balanced(calls, cap - len(picked_meetings))
    return picked_meetings + picked_calls


def _pick_research_balanced(
    scored: list[tuple[ItemRow, float]],
    cap: int,
    catch_up: bool = False,
    score_features: ScoreFeatureMap | None = None,
    *,
    settings: Any | None = None,
    selection_facts: Mapping[int, Mapping[str, Any]] | None = None,
    experimental_unknown_journal_cap: int | None = None,
) -> list[tuple[ItemRow, float]]:
    # Offline, single-factor policy trial only. No application setting enables
    # this override; the serving default retains the historical unknown budget.
    if experimental_unknown_journal_cap is not None and (
        type(experimental_unknown_journal_cap) is not int
        or experimental_unknown_journal_cap < 0
    ):
        raise ValueError("Experimental unknown journal cap must be a nonnegative integer")

    def fact(row, key, fallback):
        if selection_facts is not None:
            return selection_facts[_row_feature_key(row)][key]
        return fallback(row)

    def _bucket(row):
        return fact(row, "source_bucket", source_bucket)

    def _preprint(row):
        return fact(row, "is_preprint", is_preprint_source)

    def _published(row):
        return fact(row, "is_published", is_published_journal_source)

    def _high_quality(row):
        return fact(row, "is_high_quality", is_high_quality_journal_source)

    def _low_impact(row):
        return fact(row, "is_low_impact", is_low_impact_research)

    def _unlisted_journal(row):
        if selection_facts is not None:
            # Captures made before this fact existed replay their own policy.
            return bool(selection_facts[_row_feature_key(row)].get("is_unlisted_journal", False))
        return is_unlisted_journal(row)

    def _source_key(row):
        if selection_facts is not None:
            # Older captures used raw feed names. Preserve their recorded
            # policy rather than consulting today's journal alias table.
            return selection_facts[_row_feature_key(row)].get(
                "source_diversity_key", str(getattr(row, "source", "") or "").strip().lower())
        return source_diversity_key(row)

    if not scored or cap <= 0:
        return []

    if catch_up:
        # After a usage gap the backlog is dominated by the sources that CAN
        # backfill by date (bioRxiv, arXiv, OpenAlex) — RSS journals only expose
        # their current window. Relax the source-diversity caps so on-topic
        # backlog papers actually fill the (expanded) section; relevance beats
        # editorial balance when catching up.
        max_preprints = math.ceil(cap * 0.75)
        max_aggregators = math.ceil(cap * 0.60)
        max_per_source = max(3, math.ceil(cap * 0.60))
    else:
        try:
            from ..config import get_settings as _gs

            _preprint_frac = float((settings if settings is not None else _gs()).max_preprint_research_frac)
        except Exception:  # noqa: BLE001
            _preprint_frac = 0.55
        max_preprints = max(0, min(cap, math.ceil(cap * _preprint_frac)))
        max_aggregators = max(1, math.ceil(cap * 0.10))
        max_per_source = max(2, math.ceil(cap * 0.20)) if cap >= 5 else None
    # Catch-up may relax positive budgets, but an explicit zero remains absolute.
    if catch_up:
        try:
            from ..config import get_settings as _preprint_settings

            controls = settings if settings is not None else _preprint_settings()
            if float(controls.max_preprint_research_frac) <= 0:
                max_preprints = 0
        except Exception:  # noqa: BLE001
            pass
    min_high_quality = min(math.ceil(cap * 0.20), _available(scored, _high_quality))
    min_published = min(math.ceil(cap * 0.30), _available(scored, _published))

    # Low-impact venues should appear only rarely and only when strongly on-topic.
    try:
        from ..config import get_settings

        _s = settings if settings is not None else get_settings()
        _low_impact_frac = float(_s.max_low_impact_research_frac)
        # A positive allowance permits one exceptional match in small digests.
        # Zero remains an absolute exclusion; no slot is reserved.
        max_low_impact = min(cap, max(1, int(cap * _low_impact_frac))) if _low_impact_frac > 0 else 0
        low_impact_floor = float(_s.low_impact_relevance_floor)
        # The calibrator is trained on final scores, so it is valid only for
        # legacy callers that do not provide raw topic snapshots.
        if score_features is None and getattr(_s, "adaptive_relevance_floor", False):
            from .calibrate import adaptive_relevance_floor as _adaptive_floor

            low_impact_floor = _adaptive_floor(low_impact_floor)
    except Exception:  # noqa: BLE001
        max_low_impact = max(1, cap // 6)
        low_impact_floor = 0.72

    selected: list[tuple[ItemRow, float]] = []
    selected_ids: set[int] = set()
    bucket_counts: dict[str, int] = {}
    source_counts: dict[str, int] = {}
    preprint_source_counts: dict[str, int] = {}

    def add(
        row: ItemRow,
        score: float,
        *,
        enforce_source_cap: bool = True,
        allow_preprint_overflow: bool = False,
        lift_unknown_budget: bool = False,
    ) -> bool:
        row_id = getattr(row, "id", None)
        key = int(row_id) if isinstance(row_id, int) else id(row)
        if key in selected_ids or len(selected) >= cap:
            return False
        if _preprint(row) and (
            max_preprints == 0 or not allow_preprint_overflow
            and sum(preprint_source_counts.values()) >= max_preprints
        ):
            return False
        if _low_impact(row) or _bucket(row) == "unknown_journal":
            # The frequency cap and relevance floor remain hard quality gates,
            # including during last-resort filling.
            feature = (score_features or {}).get(_row_feature_key(row), {})
            topic_score = feature.get("topic_score", score)
            if float(topic_score) < low_impact_floor:
                return False
            # Unknown evidence has its own conservative budget; it must not
            # consume the measured-low budget or become unrestricted fill.
            budget = max_low_impact
            if (_bucket(row) == "unknown_journal" and not _low_impact(row)
                    and experimental_unknown_journal_cap is not None):
                budget = min(cap, experimental_unknown_journal_cap)
            if bucket_counts.get(_bucket(row), 0) >= budget and not (
                    lift_unknown_budget and budget > 0):
                return False
        source = _source_key(row)
        if (
            enforce_source_cap
            and max_per_source is not None
            and source
            and source_counts.get(source, 0) >= max_per_source
        ):
            return False
        selected.append((row, score))
        if _preprint(row):
            # NB: use ``source``, never rebind ``key`` — ``key`` is the identity
            # used for de-duplication below. Shadowing it here registered the
            # SOURCE NAME instead of the item id, so every preprint escaped the
            # dedupe set and could be selected twice (once by the exceptional-
            # preprint pass, again by the main pass). That produced a slate with
            # a repeated row, which _assign_labels then labelled twice, and the
            # digest_items (digest_id, item_label) unique constraint rejected.
            preprint_source_counts[source] = preprint_source_counts.get(source, 0) + 1
        selected_ids.add(key)
        bucket = _bucket(row)
        bucket_counts[bucket] = bucket_counts.get(bucket, 0) + 1
        if source:
            source_counts[source] = source_counts.get(source, 0) + 1
        return True

    for predicate, target in (
        (_high_quality, min_high_quality),
        (_published, min_published),
    ):
        if target <= 0:
            continue
        while sum(1 for row, _score in selected if predicate(row)) < target:
            added = False
            for row, score in scored:
                if predicate(row) and add(row, score):
                    added = True
                    break
            if not added:
                break

    exceptional_preprint_slots = min(max_preprints, math.ceil(cap * 0.10))
    # Compute dynamic exceptional threshold from all section scores
    _all_scores = [s for _, s in scored]
    _exceptional_threshold = max(0.55, float(np.percentile(_all_scores, 90)) if len(_all_scores) >= 5 else 0.75)
    for row, score in scored:
        if len(selected) >= cap:
            break
        if not _preprint(row):
            continue
        preprint_count = sum(
            count
            for name, count in bucket_counts.items()
            if name in {"arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"}
        )
        if preprint_count >= exceptional_preprint_slots:
            break
        if score < _exceptional_threshold:
            continue
        add(row, score)

    for row, score in scored:
        if len(selected) >= cap:
            break
        bucket = _bucket(row)
        if _preprint(row):
            preprint_count = sum(
                count
                for name, count in bucket_counts.items()
                if name in {"arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"}
            )
            if preprint_count >= max_preprints:
                continue
            # Keep one preprint slot open for a SECOND server. bioRxiv posts an
            # order of magnitude more than ChemRxiv or cond-mat.soft, so it
            # filled the entire preprint quota every day and equally relevant
            # work from the other repositories never appeared — measured: their
            # best items scored 0.752/0.753 against the day's best 0.792, all
            # well clear of the relevance floor, and neither was selected.
            source_name = _source_key(row)
            if (
                max_preprints >= 2
                and preprint_source_counts.get(source_name, 0)
                >= max(1, max_preprints - 1)
            ):
                continue
        if bucket == "aggregator" and bucket_counts.get(bucket, 0) >= max_aggregators:
            continue
        add(row, score)

    if len(selected) < cap:
        for row, score in scored:
            if len(selected) >= cap:
                break
            if _preprint(row) or _bucket(row) == "aggregator":
                continue
            add(row, score)

    # Safety valve: only use preprints/aggregators as final fill when the section
    # has no non-preprint items at all (e.g., a purely arXiv research feed).
    all_limited = all(
        _preprint(row) or _bucket(row) == "aggregator"
        for row, _ in scored
    )
    if len(selected) < cap and all_limited:
        for row, score in scored:
            if len(selected) >= cap:
                break
            add(row, score, allow_preprint_overflow=True)

    # A section still short after every listed source has had its turn takes
    # named journals that the curated lists do not cover. Outside the listed
    # fields most real journals are "unknown", so one slot left a reader with
    # one pick. The topic floor still applies; uploads, records without a venue
    # and measured-low venues keep their budgets, and a zero budget stays zero.
    if len(selected) < cap and experimental_unknown_journal_cap is None:
        for row, score in scored:
            if len(selected) >= cap:
                break
            if _unlisted_journal(row) and not _low_impact(row):
                add(row, score, lift_unknown_budget=True)

    # Last resort: fill only up to a small hard minimum while relaxing source
    # diversity. Quality gates remain absolute; a short section is preferable to
    # padding it with low-impact work below the configured floor.
    hard_min = min(3, cap)
    if len(selected) < hard_min:
        for row, score in scored:
            if len(selected) >= hard_min:
                break
            add(row, score, enforce_source_cap=False, allow_preprint_overflow=all_limited)

    return _apply_final_score_cutoff(selected, settings=settings)


def _apply_final_score_cutoff(
    selected: list[tuple[ItemRow, float]],
    *,
    settings: Any | None = None,
) -> list[tuple[ItemRow, float]]:
    """Drop research picks the learned model scored near the bottom.

    Section sizing gates on TOPIC cosine, but slots are then filled by FINAL
    fused score — so a high-topic, high-prestige paper the model learned the
    reader dislikes (near-zero final score) could still pad the section. This
    enforces a floor on the FINAL score: keep items scoring at least
    ``frac`` of the section's top pick, dropping the rest.

    RELATIVE (fraction of the top) rather than absolute: the fused score is RRF
    min-maxed to [0,1] PER RUN, so the top is ~1.0 and the bottom ~0.0 every
    run — a fixed absolute cut would drift day to day. A hard-minimum keeps the
    strongest N picks regardless so the gate never empties the section.
    """
    if not selected:
        return selected
    try:
        from ..config import get_settings

        s = settings if settings is not None else get_settings()
        frac = float(getattr(s, "research_final_score_floor_frac", 0.0))
        min_keep = int(getattr(s, "research_final_score_min_keep", 3))
    except Exception:  # noqa: BLE001
        return selected
    if frac <= 0.0:
        return selected

    ranked = sorted(selected, key=lambda t: t[1], reverse=True)
    top = float(ranked[0][1])
    if top <= 0.0:
        # Degenerate run (all scores collapsed to 0): keep the hard-minimum so the
        # digest is never empty, rather than dropping everything against a 0 floor.
        return ranked[: max(0, min_keep)] if min_keep else ranked
    floor = frac * top
    kept = [(row, score) for row, score in ranked if float(score) >= floor]
    if len(kept) < min_keep:
        # Never drop below the hard-minimum of top-ranked items.
        kept = ranked[: min(min_keep, len(ranked))]
    return kept


def _available(scored: list[tuple[ItemRow, float]], predicate) -> int:
    return sum(1 for row, _score in scored if predicate(row))


def apply_exploration(
    picked: list[tuple[ItemRow, float]],
    candidates: list[tuple[ItemRow, float]],
    uncertainty: Mapping[int, float],
    *,
    slots: int,
    eligible,
    caps: Mapping[str, int] | None = None,
    catch_up: bool = False,
    score_features: ScoreFeatureMap | None = None,
    settings: Any | None = None,
    selection_facts: Mapping[int, Mapping[str, Any]] | None = None,
) -> list[tuple[ItemRow, float]]:
    """Swap the lowest-scored picked research items for high-uncertainty ones.

    Active learning: surfacing the items the learned ranker is least sure about
    (uncertainty near 1.0) yields the most informative votes. Only research items
    are touched, and only ``eligible`` (high-quality) unselected candidates are
    eligible. Serving callers supply the frozen selection controls so every
    proposed swap must still satisfy the actual picker, including source caps
    and final-score floors. Invalid candidates do not consume exploration slots.
    """
    if slots <= 0:
        return picked

    picked_keys = {_row_feature_key(row) for row, _ in picked}
    pool = [
        (row, score)
        for row, score in candidates
        if (row.section or "") == "research"
        and _row_feature_key(row) not in picked_keys
        and eligible(row)
        and _row_feature_key(row) in uncertainty
    ]
    if not pool:
        return picked
    # Most-uncertain first.
    pool.sort(key=lambda t: uncertainty[_row_feature_key(t[0])], reverse=True)

    # Lowest-scored research picks are the replacement candidates.
    research_idx = [i for i, (row, _) in enumerate(picked) if (row.section or "") == "research"]
    research_idx.sort(key=lambda i: picked[i][1])  # ascending score

    out = list(picked)
    swapped = 0
    for candidate in pool:
        if swapped >= min(slots, len(research_idx)):
            break
        proposal = list(out)
        proposal[research_idx[swapped]] = candidate
        if caps is not None:
            checked = pick_top_per_section(
                proposal, dict(caps), catch_up=catch_up, score_features=score_features,
                settings=settings, selection_facts=selection_facts,
            )
            # Reuse the serving constraints instead of maintaining a second
            # approximation of quality/frequency/source/final-score rules.
            expected = {_row_feature_key(row) for row, _ in proposal}
            accepted = {_row_feature_key(row) for row, _ in checked}
            if len(checked) != len(proposal) or accepted != expected:
                continue
        out = proposal
        swapped += 1
    return out
