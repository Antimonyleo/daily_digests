"""Build profile vectors from a Profile."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

import numpy as np

from ..models import PLACEHOLDER_BIO, Profile
from .embed import active_embedding_signature, embed_texts, pin_cached_embedding_backend

logger = logging.getLogger(__name__)

_SENT_RE = re.compile(r"(?<=[.!?;])\s+|\n+")

# --- Facet attribution / topic-priority (P1 + P3) -------------------------- #
# A matched core interest must reach this cosine to be named the "primary" facet;
# below it the item has no clear facet (primary="").
_PRIMARY_FACET_MIN_SIM = 0.32
# Secondaries must be within this margin of the primary sim, and above this floor.
_SECONDARY_MARGIN = 0.06
_SECONDARY_MIN_SIM = 0.30
_MAX_SECONDARIES = 2
# Default normalized priority for keywords absent from profile.topic_priorities.
_DEFAULT_PRIORITY = 0.5


def _topic_priority_bonus_scale() -> float:
    """Read the topic-priority bonus scale from settings (safe fallback).

    Mirrors ``source_quality._research_quality_weight`` — a small nudge scale
    added to the FINAL ordering score only, never the relevance gate.
    """
    try:
        from ..config import get_settings

        return float(get_settings().topic_priority_bonus_scale)
    except Exception:  # noqa: BLE001
        return 0.06


# Convenience constant mirroring the settings default; the live value is read via
# _topic_priority_bonus_scale() so env overrides take effect.
TOPIC_PRIORITY_BONUS_SCALE = 0.06

# Down-weight applied to context ("keep-me-informed") interest facets relative to
# core research keywords (weight 1.0). At 0.45 a context-only cosine match of
# ~0.9 becomes ~0.40 — below the research relevance floor — so peripheral topics
# no longer take research slots, while still contributing weakly and driving
# retrieval + the news sections.
CONTEXT_FACET_WEIGHT = 0.45


def _merged_interest_weights(profile: Profile) -> dict[str, float]:
    weights: dict[str, float] = {}
    for source in (profile.facet_weights, profile.interest_weights):
        for key, value in (source or {}).items():
            text = str(key).strip()
            if not text:
                continue
            try:
                weights[text] = float(value)
            except (TypeError, ValueError):
                logger.warning("Ignoring non-numeric profile interest weight for %r", text)
    return weights


def _clip_weight(value: float) -> float:
    # Keep user weights useful without letting one typo dominate the embedding
    # matrix or flip signs.
    return max(0.05, min(3.0, float(value)))


def _profile_parts_with_weights(
    profile: Profile, *, include_anchors: bool = False,
) -> tuple[list[str], list[float]]:
    """Collect bio sentences, keywords, and weighted facets as query inputs."""
    parts: list[str] = []
    weights: list[float] = []
    interest_weights = _merged_interest_weights(profile)
    interest_lc = {key.lower(): _clip_weight(value) for key, value in interest_weights.items()}

    if profile.bio.strip() and profile.bio.strip() != PLACEHOLDER_BIO:
        sentences = _SENT_RE.split(profile.bio.strip())
        for sentence in sentences:
            text = sentence.strip()
            if any(char.isalpha() for char in text):
                parts.append(text)
                weights.append(1.5)  # bio sentences carry more context than individual keywords

    seen = {p.lower() for p in parts}
    canonical = getattr(profile, "canonical_facets", None) or {}
    configured = {name.casefold(): spec for name, spec in canonical.items()}
    keywords = list(profile.keywords)
    keyword_names = {keyword.casefold() for keyword in keywords}
    for name, spec in canonical.items():
        substantive_anchors = [anchor for anchor in spec.anchors if include_anchors
                               if anchor.strip().casefold() != name.strip().casefold()]
        if name.casefold() not in keyword_names and (
                spec.aliases or spec.description or substantive_anchors):
            # Older profiles can retain more specific retrieval keywords while
            # editing a distinct visible facet. Explicit reader detail must
            # still affect relevance in that case, as one additional interest.
            keywords.append(name)
    for keyword in keywords:
        text = keyword.strip() if keyword else ""
        if not text:
            continue
        spec = configured.get(text.casefold())
        detail = _clean_facet_texts(
            [getattr(spec, "description", ""),
             *(getattr(spec, "anchors", []) if include_anchors else []),
             *getattr(spec, "aliases", [])[:3]]
        ) if spec is not None else []
        # One semantic row per interest: adding synonyms must not add extra
        # top-k votes or silently strengthen an interest's relative priority.
        parts.append("; ".join(_clean_facet_texts([text, *detail])))
        weights.append(interest_lc.get(text.lower(), 1.0))
        seen.add(text.lower())

    # Context ("keep-me-informed") interests are embedded as LOW-weight facets so
    # they contribute to relevance only weakly. _multi_cosine applies the row
    # weight (clamped to <=1) post-cosine, so a match on a context-only term can't
    # win the top-1/max the way a core-keyword match can. They still drive
    # retrieval (see profile_search_terms) and the news/industry sections.
    for keyword in getattr(profile, "context_keywords", None) or []:
        text = keyword.strip() if keyword else ""
        if not text or text.lower() in seen:
            continue
        parts.append(text)
        weights.append(interest_lc.get(text.lower(), CONTEXT_FACET_WEIGHT))
        seen.add(text.lower())

    for text, weight in interest_weights.items():
        if text.lower() in seen:
            continue
        parts.append(text)
        weights.append(_clip_weight(weight))

    # Preserve representative text, including short titles and non-Latin goals.
    # Row weights above one do not boost _multi_cosine: it bounds each row to
    # unit cosine. Examples supply semantic content, not guaranteed precedence.
    from ..store import resolve_paper_examples
    examples, _ = resolve_paper_examples(getattr(profile, "seed_works", None) or [])
    for work in examples:
        text = str(work).strip()
        if any(char.isalpha() for char in text):
            parts.append(text)
            weights.append(2.0)
    return parts, weights


def _profile_parts(profile: Profile) -> list[str]:
    """Collect bio sentences and keywords as separate embedding inputs."""
    parts, _weights = _profile_parts_with_weights(profile)
    return parts


def build_profile_matrix(profile: Profile, *, mode: str = "legacy") -> np.ndarray:
    """Return [N, D] matrix: one L2-normalized query embedding per bio sentence / keyword.

    Enables OR-style cosine scoring (top-k-mean) so a user with diverse interests
    (e.g. drug discovery AND climate science) matches either topic well instead of
    getting a blended centroid that misses both. ``canonical`` and ``additive``
    are opt-in offline ablation modes using detailed facet descriptions; the
    serving default remains ``legacy``. ``detailed`` includes explicit anchors
    in relevance rows. It remains an offline experiment: fixed-pool evaluation
    found lost positives when these richer queries used the existing thresholds.
    """
    if mode not in {"legacy", "detailed", "canonical", "additive"}:
        raise ValueError("Profile mode must be legacy, detailed, canonical, or additive")
    if mode in {"canonical", "additive"}:
        anchors, _labels = build_core_facet_matrix(profile)
        if anchors.size:
            if mode == "canonical":
                return anchors.copy()
            static = build_profile_matrix(profile)
            # A zero fallback row is not a semantic facet to include in top-k.
            if not np.any(static):
                return anchors.copy()
            return np.vstack([static, anchors]).astype(np.float32)
    parts, weights = _profile_parts_with_weights(profile, include_anchors=mode == "detailed")
    if not parts:
        logger.warning(
            "Profile has no bio sentences or keywords; "
            "ranking will use prestige-only. "
            "Add bio text or keywords to your profile.yaml."
        )
        return np.zeros((1, 384), dtype=np.float32)
    vecs = embed_texts(parts, is_query=True)  # [N, 384], L2-normalized
    result = (vecs * np.asarray(weights, dtype=np.float32).reshape(-1, 1)).astype(
        np.float32,
        copy=False,
    )
    if np.allclose(result, 0):
        import logging
        logging.getLogger(__name__).error(
            "Profile matrix is all zeros — check that bio and keywords are non-empty. "
            "All items will score equally and ranking will be arbitrary."
        )
    return result


def query_aware_cosine(vecs: np.ndarray, profile_mat: np.ndarray) -> np.ndarray:
    """Attention-weighted cosine: weight profile rows by their similarity to each item.

    Instead of treating all profile rows equally, this weights each profile row by
    how similar the item is to that row. This means 'for a CRISPR paper, weight the
    CRISPR keyword row more.' Captures the NRMS/attention insight cheaply.

    Falls back to uniform weighting when profile_mat has 1 row.
    """
    if profile_mat.ndim == 1 or profile_mat.shape[0] == 1:
        # Single row: standard cosine
        flat = profile_mat.reshape(-1).astype(np.float32)
        norms_v = np.linalg.norm(vecs, axis=1, keepdims=True)
        norms_p = float(np.linalg.norm(flat)) + 1e-9
        return ((vecs / (norms_v + 1e-9)) @ (flat / norms_p)).astype(np.float32)

    # Compute similarity matrix: (n_items, n_profile_rows)
    vecs_n = vecs / (np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-9)
    prof_n = profile_mat / (np.linalg.norm(profile_mat, axis=1, keepdims=True) + 1e-9)
    sims = (vecs_n @ prof_n.T).astype(np.float32)  # (n_items, n_rows)

    # Softmax attention weights per item over profile rows
    exp_sims = np.exp(sims * 3.0)  # temperature=3 sharpens attention
    attn = exp_sims / (exp_sims.sum(axis=1, keepdims=True) + 1e-9)

    # Weighted profile vector per item
    weighted_profiles = attn @ prof_n  # (n_items, embed_dim)
    # Final cosine between item and its attention-weighted profile
    cos = (vecs_n * weighted_profiles).sum(axis=1).astype(np.float32)
    return cos


def negative_interest_penalties(
    item_vectors: np.ndarray,
    negative_axes: np.ndarray,
    topic_scores: np.ndarray,
    weights: np.ndarray,
    *,
    margin: float = 0.0,
    strength: float = 0.8,
) -> np.ndarray:
    """Penalize negative matches only to the extent they exceed core relevance.

    Inputs are item [N,D] and negative-interest [M,D] vectors, N topic scores,
    and M nonnegative weights. Weights scale each axis's excess similarity after
    comparison with the topic score; scaling cosine before that comparison can
    silently disable even a strong negative match. Zero vectors provide no
    evidence, and empty batches or absent negative axes produce zero penalties.
    """
    items = np.asarray(item_vectors, dtype=np.float64)
    axes = np.asarray(negative_axes, dtype=np.float64)
    topics = np.asarray(topic_scores, dtype=np.float64)
    axis_weights = np.asarray(weights, dtype=np.float64)
    if items.ndim != 2 or items.shape[1] == 0:
        raise ValueError("item vectors must have shape [N,D] with positive D")
    if axes.ndim == 1 and axes.size == 0:
        axes = axes.reshape(0, items.shape[1])
    if axes.ndim != 2 or axes.shape[1] != items.shape[1]:
        raise ValueError("negative axes must have shape [M,D] matching item vectors")
    if topics.shape != (len(items),) or axis_weights.shape != (len(axes),):
        raise ValueError("topic scores and weights must align with items and negative axes")
    if not all(np.isfinite(array).all() for array in (items, axes, topics, axis_weights)):
        raise ValueError("negative-interest inputs must be finite")
    if (axis_weights < 0).any():
        raise ValueError("negative-interest weights must be nonnegative")
    if not np.isfinite(margin) or not np.isfinite(strength) or margin < 0 or strength < 0:
        raise ValueError("margin and strength must be finite and nonnegative")
    if not len(items) or not len(axes) or strength == 0:
        return np.zeros(len(items), dtype=np.float64)

    def normalize(rows):
        # Rescale first so finite large vectors cannot overflow their L2 norm.
        scale = np.max(np.abs(rows), axis=1, keepdims=True)
        scaled = np.divide(rows, scale, out=np.zeros_like(rows), where=scale > 0)
        norm = np.linalg.norm(scaled, axis=1, keepdims=True)
        return np.divide(scaled, norm, out=np.zeros_like(rows), where=norm > 0), scale[:, 0] > 0

    unit_items, valid_items = normalize(items)
    unit_axes, valid_axes = normalize(axes)
    similarities = np.clip(unit_items @ unit_axes.T, -1.0, 1.0)
    excess = np.maximum(0.0, similarities - topics[:, None] - margin)
    excess *= valid_items[:, None] & valid_axes[None, :]
    return strength * np.max(excess * axis_weights[None, :], axis=1)


def build_negative_centroid(profile: Profile) -> np.ndarray | None:
    """Return a normalized negative-interest centroid, or None if not configured.

    Items whose embeddings are similar to this centroid will receive a penalty
    proportional to the similarity magnitude.
    """
    neg_interests = getattr(profile, "negative_interests", None) or {}
    neg_parts = [text.strip() for text in neg_interests.keys() if text.strip()]
    if not neg_parts:
        return None
    try:
        vecs = embed_texts(neg_parts, is_query=True)  # [M, 384]
        centroid = vecs.mean(axis=0)
        norm = np.linalg.norm(centroid)
        if norm < 1e-6:
            return None
        return (centroid / norm).astype(np.float32)
    except Exception:
        logger.warning("build_negative_centroid: embedding failed")
        return None


def build_negative_vectors(profile: Profile) -> list[np.ndarray]:
    """Return individual embedding vectors for each negative interest.

    Unlike build_negative_centroid (which averages), this returns per-topic vectors
    so the penalty can use max(cos(item, neg_i)) instead of cos(item, mean(neg)).
    """
    neg = getattr(profile, "negative_interests", None) or {}
    if not neg:
        return []
    texts = list(neg.keys())
    if not texts:
        return []
    try:
        vecs = embed_texts(texts, is_query=True)
        norms = np.linalg.norm(vecs, axis=1, keepdims=True)
        normalized = vecs / (norms + 1e-9)
        return [normalized[i] for i in range(len(normalized))]
    except Exception:
        return []


def get_negative_interest_weights(profile: Profile) -> list[float]:
    """Return weights for each negative interest vector, in same order as build_negative_vectors."""
    neg = getattr(profile, "negative_interests", None) or {}
    return [float(v) for v in neg.values()]


def build_profile_vector(profile: Profile) -> np.ndarray:
    """Mean of L2-normalized embeddings of [bio, *keywords], re-normalized.

    Kept for backward compatibility; new pipeline code uses build_profile_matrix.
    """
    parts = _profile_parts(profile)
    if not parts:
        logger.warning(
            "Profile has no bio sentences or keywords; "
            "ranking will use prestige-only. "
            "Add bio text or keywords to your profile.yaml."
        )
        return np.zeros(384, dtype=np.float32)
    vecs = embed_texts(parts, is_query=True)  # already L2-normalized, shape [N, D]
    mean = vecs.mean(axis=0)
    norm = np.linalg.norm(mean)
    if norm > 0:
        mean = mean / norm
    return mean.astype(np.float32, copy=False)


# --------------------------------------------------------------------------- #
# Facet attribution (P1) + topic-priority axis (P3)
# --------------------------------------------------------------------------- #

# This is a single-user application, so only the active profile needs to stay in
# memory. Keeping older profile versions would grow without bound after settings
# edits and could reuse vectors produced by a different embedding model.
_CORE_FACET_CACHE: dict[
    tuple[str, tuple[tuple[str, tuple[str, ...]], ...]],
    tuple[np.ndarray, list[str]],
] = {}


def _clean_facet_texts(texts: list[object]) -> list[str]:
    """Return distinct, non-empty anchor texts while retaining input order."""
    result: list[str] = []
    seen: set[str] = set()
    for value in texts:
        text = str(value).strip() if value is not None else ""
        key = text.casefold()
        if text and key not in seen:
            result.append(text)
            seen.add(key)
    return result


def _facet_definitions(profile: Profile) -> list[tuple[str, list[str]]]:
    """Return attribution labels and semantic texts for each canonical facet.

    Canonical facets are opt-in.  Keeping the legacy keyword fallback matters
    for existing profiles and means retrieval configuration is untouched.
    """
    canonical = getattr(profile, "canonical_facets", None) or {}
    definitions: list[tuple[str, list[str]]] = []
    if canonical:
        for raw_label, spec in canonical.items():
            label = str(raw_label).strip()
            if not label:
                continue
            anchors = list(getattr(spec, "anchors", None) or [])
            aliases = list(getattr(spec, "aliases", None) or [])
            # Prefer the specific descriptions over the concise user-visible
            # name: a name such as "RNA nanotechnology" is often too broad to
            # be an attribution vector by itself. Fall back to the name only
            # for a minimally configured facet.
            texts = _clean_facet_texts([getattr(spec, "description", ""), *anchors, *aliases]) or [label]
            if texts:
                definitions.append((label, texts))
        return definitions

    for keyword in profile.keywords or []:
        text = str(keyword).strip() if keyword else ""
        if text:
            definitions.append((text, [text]))
    return definitions


def build_core_facet_matrix(profile: Profile) -> tuple[np.ndarray, list[str]]:
    """Embed each canonical core interest as a unit query row.

    Returns ``(matrix [K, D], labels)`` where each row is L2-normalized and
    ``labels[i]`` is its user-visible name. When ``canonical_facets`` is
    absent, retains the former one-row-per-keyword behavior.
    """
    definitions = _facet_definitions(profile)
    if not definitions:
        return np.zeros((0, 0), dtype=np.float32), []
    definitions_key = tuple((label, tuple(texts)) for label, texts in definitions)
    key = (active_embedding_signature(is_query=True), definitions_key)
    cached = _CORE_FACET_CACHE.get(key)
    if cached is not None:
        pin_cached_embedding_backend()
        return cached
    flat_texts = [text for _label, texts in definitions for text in texts]
    vecs = embed_texts(flat_texts, is_query=True)
    key = (active_embedding_signature(is_query=True), definitions_key)
    rows: list[np.ndarray] = []
    offset = 0
    for _label, texts in definitions:
        facet_vecs = vecs[offset : offset + len(texts)]
        offset += len(texts)
        unit = facet_vecs / np.clip(
            np.linalg.norm(facet_vecs, axis=1, keepdims=True), 1e-9, None
        )
        centroid = unit.mean(axis=0)
        rows.append(centroid / max(float(np.linalg.norm(centroid)), 1e-9))
    matrix = np.asarray(rows, dtype=np.float32)
    labels = [label for label, _texts in definitions]
    result = (matrix, labels)
    _CORE_FACET_CACHE.clear()
    _CORE_FACET_CACHE[key] = result
    return result


def _normalized_priorities(profile: Profile, labels: list[str] | None = None) -> dict[str, float]:
    """Normalize relative priorities so the top configured value maps to 1.0.

    Empty/degenerate input yields an empty dict (callers then fall back to the
    moderate default for every facet, making the bonus a harmless constant).
    Canonical facet priorities take precedence; legacy ``topic_priorities`` are
    used as a fallback by canonical name or alias.
    """
    legacy: dict[str, float] = {}
    legacy_lookup: dict[str, float] = {}
    for key, value in (getattr(profile, "topic_priorities", None) or {}).items():
        text = str(key).strip()
        if not text:
            continue
        try:
            fval = float(value)
        except (TypeError, ValueError):
            logger.warning("Ignoring non-numeric topic_priority for %r", text)
            continue
        legacy[text] = fval
        legacy_lookup[text.casefold()] = fval

    canonical = getattr(profile, "canonical_facets", None) or {}
    raw: dict[str, float] = {}
    if canonical:
        allowed = {label.casefold() for label in labels or []}
        for raw_label, spec in canonical.items():
            label = str(raw_label).strip()
            if not label or (allowed and label.casefold() not in allowed):
                continue
            explicit = getattr(spec, "priority", None)
            if explicit is not None:
                raw[label] = float(explicit)
                continue
            aliases = list(getattr(spec, "aliases", None) or [])
            candidates = [label, *aliases]
            matched = [
                legacy_lookup[text.casefold()]
                for text in candidates
                if text.casefold() in legacy_lookup
            ]
            if matched:
                raw[label] = max(matched)
    else:
        raw = legacy
    if not raw:
        return {}
    max_raw = max(raw.values())
    if max_raw <= 0:
        return {}
    return {label: val / max_raw for label, val in raw.items()}


@dataclass(frozen=True)
class AttributionContext:
    """Prebuilt inputs for facet attribution, constructed once per run."""

    matrix: np.ndarray  # [K, D], unit rows
    labels: list[str]
    priorities: dict[str, float]  # normalized 0..1 (top interest = 1.0)


@dataclass(frozen=True)
class ItemAttribution:
    """Per-item facet attribution result."""

    primary: str = ""
    secondaries: list[str] = field(default_factory=list)
    # Raw cosine against the winning canonical-facet vector. This is distinct
    # from the overall profile topic score used by the relevance gate.
    primary_score: float = 0.0
    priority: float = 0.0
    priority_bonus: float = 0.0

    @property
    def primary_facet_score(self) -> float:
        """Explicit alias for callers persisting this as a feature payload."""
        return self.primary_score


def build_attribution_context(profile: Profile) -> AttributionContext | None:
    """Build an :class:`AttributionContext`, or ``None`` when no core keywords."""
    matrix, labels = build_core_facet_matrix(profile)
    if not labels or matrix.size == 0:
        return None
    return AttributionContext(
        matrix=matrix,
        labels=labels,
        priorities=_normalized_priorities(profile, labels),
    )


def attribute_items(
    item_vecs: np.ndarray, ctx: AttributionContext
) -> list[ItemAttribution]:
    """Attribute each item vector to the core interest(s) it best matches.

    ``item_vecs`` is ``[N, D]`` (rows need not be normalized — cosine is computed
    against the unit facet rows). Returns one :class:`ItemAttribution` per row,
    aligned to the input order.
    """
    n = int(item_vecs.shape[0]) if item_vecs.ndim == 2 else 0
    if n == 0 or ctx is None or ctx.matrix.size == 0:
        return [ItemAttribution() for _ in range(max(0, n))]

    scale = _topic_priority_bonus_scale()
    vecs = np.asarray(item_vecs, dtype=np.float32)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    unit = vecs / np.clip(norms, 1e-9, None)
    sims = (unit @ ctx.matrix.T.astype(np.float32)).astype(np.float32)  # [N, K]

    out: list[ItemAttribution] = []
    labels = ctx.labels
    for row in sims:
        primary_idx = int(np.argmax(row))
        primary_sim = float(row[primary_idx])
        if primary_sim < _PRIMARY_FACET_MIN_SIM:
            out.append(ItemAttribution())
            continue
        primary = labels[primary_idx]
        sec_floor = max(primary_sim - _SECONDARY_MARGIN, _SECONDARY_MIN_SIM)
        # Candidate secondaries: other facets at/above the floor, highest first.
        cand = [
            (float(row[i]), i)
            for i in range(len(labels))
            if i != primary_idx and float(row[i]) >= sec_floor
        ]
        cand.sort(key=lambda t: t[0], reverse=True)
        secondaries = [labels[i] for _sim, i in cand[:_MAX_SECONDARIES]]
        priority = float(ctx.priorities.get(primary, _DEFAULT_PRIORITY))
        priority_bonus = float(scale * priority)
        out.append(
            ItemAttribution(
                primary=primary,
                secondaries=secondaries,
                primary_score=primary_sim,
                priority=priority,
                priority_bonus=priority_bonus,
            )
        )
    return out


def append_learned_profile(
    static_mat: np.ndarray, learned_vector: np.ndarray | None, vote_count: int
) -> np.ndarray:
    """Pure deployment-equivalent Rocchio composition for train-only replay.

    This preserves the historical *row-mass* ramp, not a bounded score influence.
    In particular, the first vote is suppressed, the second can append a row,
    and large static matrices can give that row full cosine weight by vote 3.
    """
    if vote_count <= 0 or learned_vector is None:
        return static_mat.copy()
    learned = np.asarray(learned_vector, dtype=np.float32)
    if (
        static_mat.ndim != 2
        or learned.shape != (static_mat.shape[1],)
        or not np.isfinite(learned).all()
    ):
        return static_mat.copy()
    norm = float(np.linalg.norm(learned))
    if not np.isfinite(norm) or norm < 1e-6:
        return static_mat.copy()
    gamma = min(0.25, vote_count / 60.0)
    if gamma < 0.02:
        return static_mat.copy()
    learned_weight = gamma * static_mat.shape[0] / (1.0 - gamma)
    learned_row = ((learned / norm) * learned_weight).reshape(1, -1)
    return np.vstack([static_mat, learned_row]).astype(np.float32)


# --- Learned-profile artifact validation ----------------------------------- #
# Every rejection carries one explicit reason so a brew can recover the derived
# file and report what happened, instead of silently ranking on static topics.
LEARNED_PROFILE_MISSING = "missing"
LEARNED_PROFILE_STALE_SEMANTICS = "stale_semantics_version"
LEARNED_PROFILE_STALE_REASONS = "stale_reasons_signature"
LEARNED_PROFILE_STALE_VOTES = "stale_votes_signature"
LEARNED_PROFILE_CORRUPT = "corrupt"
LEARNED_PROFILE_INCOMPATIBLE_EMBEDDING = "incompatible_embedding"
LEARNED_PROFILE_FEEDBACK_UNREADABLE = "feedback_unreadable"
# The normal static state: no rating currently teaches topic preference.
LEARNED_PROFILE_NO_TOPIC_VOTES = "no_topic_votes"
# Reasons a rebuild from canonical votes can repair. Unreadable feedback is not
# one of them: the rebuild reads the same reasons file and would fail too.
REBUILDABLE_LEARNED_PROFILE_REASONS = frozenset({
    LEARNED_PROFILE_MISSING,
    LEARNED_PROFILE_STALE_SEMANTICS,
    LEARNED_PROFILE_STALE_REASONS,
    LEARNED_PROFILE_STALE_VOTES,
    LEARNED_PROFILE_CORRUPT,
    LEARNED_PROFILE_INCOMPATIBLE_EMBEDDING,
})


@dataclass(frozen=True)
class LearnedProfileState:
    """Result of validating ``learned_profile.npz`` against current feedback.

    ``reason`` is ``None`` only when ``vector`` may be used. Inspection is
    read-only and never loads an encoder.
    """

    reason: str | None
    detail: str = ""
    vector: np.ndarray | None = None
    vote_count: int = 0
    embedding_model: str = ""

    @property
    def usable(self) -> bool:
        return self.reason is None


def current_embedding_model() -> str:
    """Configured document-model name; a load-free, backend-independent identity."""
    from .embed import _embed_config

    return _embed_config()[0]


def _npz_text(data, key: str) -> str | None:
    if key not in data.files:
        return None
    values = np.asarray(data[key]).reshape(-1)
    return str(values[0]) if values.size else None


def inspect_learned_profile(path=None, *, expected_dim: int | None = None) -> LearnedProfileState:
    """Validate the learned profile file and return why it cannot be used, if so.

    Order matters: an unreadable file is ``corrupt`` before any signature is
    compared; policy, reason and vote signatures are checked before the vector
    shape, so a stale file is reported as stale even if it also mismatches.
    """
    from pathlib import Path

    from .. import votes as votes_mod

    learned_path = Path(path) if path is not None else votes_mod._learned_profile_path()
    if not learned_path.exists():
        return LearnedProfileState(LEARNED_PROFILE_MISSING, "learned profile file is missing")
    try:
        with np.load(learned_path, allow_pickle=False) as data:
            vector = np.asarray(data["profile"], dtype=np.float32).copy()
            count_raw = np.asarray(data["vote_count"]).reshape(-1)
            vote_count = int(count_raw[0]) if count_raw.size else -1
            version = _npz_text(data, "feedback_semantics_version")
            reasons_sig = _npz_text(data, "feedback_reasons_signature")
            votes_sig = _npz_text(data, "feedback_votes_signature")
            model = _npz_text(data, "embedding_model") or ""
    except Exception as exc:  # noqa: BLE001 - any unreadable artifact is corrupt
        return LearnedProfileState(LEARNED_PROFILE_CORRUPT, f"learned profile file is unreadable: {exc}")
    if vector.ndim != 1 or vector.size == 0 or not np.isfinite(vector).all() or vote_count < 0:
        return LearnedProfileState(LEARNED_PROFILE_CORRUPT, "learned profile vector is malformed")
    if version != votes_mod.FEEDBACK_SEMANTICS_VERSION:
        return LearnedProfileState(
            LEARNED_PROFILE_STALE_SEMANTICS,
            f"built with feedback policy {version or 'unknown'}, expected "
            f"{votes_mod.FEEDBACK_SEMANTICS_VERSION}",
        )
    try:
        current_reasons = votes_mod.feedback_reasons_signature()
        current_votes = votes_mod.feedback_votes_signature()
    except Exception as exc:  # noqa: BLE001 - feedback state, not the artifact, failed
        return LearnedProfileState(LEARNED_PROFILE_FEEDBACK_UNREADABLE, f"feedback state is unreadable: {exc}")
    if reasons_sig != current_reasons:
        return LearnedProfileState(LEARNED_PROFILE_STALE_REASONS, "feedback reasons changed since the build")
    if votes_sig != current_votes:
        return LearnedProfileState(LEARNED_PROFILE_STALE_VOTES, "ratings changed since the build")
    current_model = current_embedding_model()
    if model and model != current_model:
        return LearnedProfileState(
            LEARNED_PROFILE_INCOMPATIBLE_EMBEDDING,
            f"built with embedding model {model}, current model is {current_model}",
        )
    if expected_dim is not None and vector.shape != (int(expected_dim),):
        return LearnedProfileState(
            LEARNED_PROFILE_INCOMPATIBLE_EMBEDDING,
            f"learned vector has {vector.shape[0]} dimensions, profile has {int(expected_dim)}",
        )
    if vote_count == 0 or float(np.linalg.norm(vector)) < 1e-6:
        return LearnedProfileState(LEARNED_PROFILE_NO_TOPIC_VOTES, "no rating teaches topic preference")
    return LearnedProfileState(None, "", vector=vector, vote_count=vote_count, embedding_model=model)


def build_profile_matrix_with_rocchio(
    profile: Profile, vote_count: int = 0, *, state_out: dict | None = None
) -> np.ndarray:
    """Build the default static profile and append the local learned direction.

    Read-only: a rejected file is preserved for an explicit brew-time recovery.
    ``state_out`` receives ``reason`` (``None`` when the learned row was
    eligible) and ``detail`` so a caller can report the state it actually used,
    plus ``static_rows``: the leading rows that are the static profile.
    """
    static_mat = build_profile_matrix(profile)
    if state_out is not None:
        state_out.update(reason=LEARNED_PROFILE_NO_TOPIC_VOTES, detail="no ratings",
                         static_rows=int(static_mat.shape[0]))
    if vote_count <= 0:
        return static_mat
    try:
        expected_dim = int(static_mat.shape[1]) if static_mat.ndim == 2 else None
        state = inspect_learned_profile(expected_dim=expected_dim)
        if state_out is not None:
            state_out.update(reason=state.reason, detail=state.detail)
        if not state.usable:
            log = logger.info if state.reason in {
                LEARNED_PROFILE_NO_TOPIC_VOTES, LEARNED_PROFILE_MISSING,
            } else logger.warning
            log("Ignoring learned profile (%s): %s", state.reason, state.detail)
            return static_mat
        # Practical negatives remain raw ratings but do not increase the
        # strength of a direction learned from fewer informative ratings.
        return append_learned_profile(static_mat, state.vector, state.vote_count)
    except Exception as e:
        logger.warning("build_profile_matrix_with_rocchio: failed: %s", e)
        if state_out is not None:
            state_out.update(reason=LEARNED_PROFILE_CORRUPT, detail=str(e))
        return static_mat
