"""Lightweight source-quality and novelty heuristics for ranking.

The ranker already captures personal topic fit via embeddings and, after
enough feedback, a learned LR model. This module adds stable editorial signals:
journal/source reputation, novelty/urgency language, and promotional-language
penalties. It intentionally avoids live impact-factor lookups so daily brewing
stays local, fast, and reproducible.

Venue prestige is a source prior, not proof of an individual article's quality
or alignment. Publication exclusions and topic gates remain separate checks.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from ..models import SourceSpec
from ..publications import publication_label

RANKER_VERSION = "2026-10-22-daily-reading-order-v21"

_ARXIV_RE = re.compile(r"\barxiv\b", re.IGNORECASE)
_ARXIV_CS_RE = re.compile(r"\barxiv[\s:_\-]*cs[\s:./\-]", re.IGNORECASE)


@dataclass(frozen=True)
class SourceQuality:
    prestige_score: float
    quality_tier: str
    impact_floor: float | None = None
    promo_risk: float = 0.0
    paywalled: bool = False


# Ranking penalty applied to paywalled industry/world items so they must clear a
# higher relevance bar to appear (most can't be read without a subscription).
PAYWALL_PENALTY = 0.15


@dataclass(frozen=True)
class ScoreBreakdown:
    topic: float
    source: float
    novelty: float
    learned: float
    penalty: float
    final: float
    tags: tuple[str, ...]
    promo_penalty: float = 0.0
    access_penalty: float = 0.0
    reason_penalty: float = 0.0
    content_type: str = "article"
    freshness_tags: tuple[str, ...] = ()
    quality_tags: tuple[str, ...] = ()
    why_shown: tuple[str, ...] = ()


DEFAULT_RESEARCH_PRESTIGE = 0.42
DEFAULT_NEWS_PRESTIGE = 0.58
LOW_RESEARCH_PRESTIGE = 0.50

TOP_TIER_NAMES = {
    "nature",
    "science",
    "cell",
    "nejm",
    "the lancet",
}

HIGH_TIER_NAMES = (
    "nature biotechnology",
    "nature methods",
    "nature medicine",
    "nature nanotechnology",
    "nature materials",
    "nature chemistry",
    "nature physics",
    "nature photonics",
    "nature catalysis",
    "nature energy",
    "nature sustainability",
    "science translational medicine",
    "science immunology",
    "science robotics",
    "cell host and microbe",
    "cell stem cell",
    "cell metabolism",
    "cancer cell",
    "immunity",
    "neuron",
    "molecular cell",
    "pnas",
    "nucleic acids research",
    # Flagship physical-science journals whose real impact rivals the Nature
    # sub-journals above (ACS Nano & JACS 2yr-mean-citedness ≈ 15.6, matching
    # Nature; Nano Letters ≈ 8.4). Previously mis-tiered as merely "strong",
    # which — under score compression at the top of the research section — left
    # them just outside the cut every day despite being core venues for the
    # reader's nanoscience / self-assembly / materials field.
    "acs nano",
    "nano letters",
    "journal of the american chemical society",
)

STRONG_TIER_NAMES = (
    "nature communications",
    "nature reviews drug discovery",
    "nature reviews chemistry",
    "nature reviews materials",
    "nature reviews genetics",
    "nature reviews cancer",
    "nature reviews microbiology",
    "science advances",
    "science signaling",
    "cell reports",
    "cell chemical biology",
    "cell systems",
    "cell genomics",
    "med (cell press)",
    "chem (cell press)",
    "jacs",
    "jacs au",
    "acs catalysis",
    "acs central science",
    "acs chemical biology",
    "chemistry of materials",
    "chemical science",
    "chem. soc. rev.",
    "energy and environmental science",
    "angew. chem. int. ed.",
    "angewandte chemie",
    "angewandte chemie international edition",
    "advanced materials",
    # Exact journal identities: journals.aps.org/prl/about and jmlr.org.
    "physical review letters",
    "journal of machine learning research",
    "advanced functional materials",
    "advanced science",
    "small (wiley)",
)


def _normalize_venue_name(value: str) -> str:
    # Normalize spelling conventions only. Never drop meaningful title words:
    # Neuronal Signaling is not Neuron, and Small Ruminant Research is not Small.
    value = value.casefold().replace("&", " and ").replace(".", "")
    return " ".join(value.split())


_VENUE_ALIASES = {
    "small": "small (wiley)",
    # NLM Catalog 101235338: Small, published by Wiley-VCH in Weinheim.
    "small (weinheim an der bergstrasse, germany)": "small (wiley)",
    # NLM Catalog 9885358 uses this disambiguated title.
    "advanced materials (deerfield beach, fla)": "advanced materials",
    # NLM Catalog 101664569 / ISSN 2198-3844: exact title and abbreviation.
    "advanced science (weinheim, baden-wurttemberg, germany)": "advanced science",
    "advanced science (weinheim, baden-württemberg, germany)": "advanced science",
    "adv sci (weinh)": "advanced science",
    # NLM Catalog 0370543: uniform title and international-edition other title.
    "angewandte chemie (international ed in english)": "angewandte chemie international edition",
    "phys rev lett": "physical review letters",
    "jmlr": "journal of machine learning research",
    "chemical society reviews": "chem soc rev",
    "proceedings of the national academy of sciences": "pnas",
    "proceedings of the national academy of sciences of the united states of america": "pnas",
    "new england journal of medicine": "nejm",
    "the new england journal of medicine": "nejm",
}
_VENUE_TIERS = {
    _normalize_venue_name(name): tier
    for tier, names in (
        ("top", TOP_TIER_NAMES), ("high", HIGH_TIER_NAMES), ("strong", STRONG_TIER_NAMES),
    )
    for name in names
}


# Journals that publish very large volumes across many fields: broad-scope
# titles that accept on soundness, the largest MDPI titles, and the Frontiers
# series. Their citation averages now equal those of field flagships (2026:
# Scientific Reports 6.7, IJMS 7.1, Astronomy and Astrophysics 7.3), so a
# number cannot tell them apart. They stay "unknown": one slot per digest.
_HIGH_VOLUME_JOURNALS = frozenset({
    "scientific reports", "plos one", "heliyon", "cureus", "peerj", "f1000research",
    "royal society open science", "sage open", "ieee access", "bmj open",
    "acs omega", "rsc advances",
    "international journal of molecular sciences", "molecules", "sensors", "materials",
    "applied sciences", "sustainability", "nutrients", "cancers", "cells", "biomedicines",
    "polymers", "nanomaterials", "energies", "pharmaceutics", "pharmaceuticals",
    "journal of clinical medicine", "remote sensing", "electronics", "mathematics",
    "international journal of environmental research and public health",
    "animals", "plants", "foods", "diagnostics", "antioxidants", "microorganisms",
    "life", "processes", "water", "agronomy", "viruses", "biomolecules",
})
# Society and Elsevier journals whose titles only resemble the Frontiers series.
_NOT_FRONTIERS_SERIES = frozenset({
    "frontiers in neuroendocrinology", "frontiers in ecology and the environment",
})
_TRAILING_PLACE = re.compile(r"\s*\([^)]*\)$")


def is_high_volume_journal(name: str) -> bool:
    """Match an exact journal title, allowing PubMed's "(Basel, Switzerland)"."""
    title = _TRAILING_PLACE.sub("", _normalize_venue_name(name))
    if title in _HIGH_VOLUME_JOURNALS:
        return True
    return title.startswith("frontiers in ") and title not in _NOT_FRONTIERS_SERIES


def _known_venue_tier(value: str) -> str | None:
    normalized = _normalize_venue_name(value)
    return _VENUE_TIERS.get(_VENUE_ALIASES.get(normalized, normalized))

REPOSITORY_PATTERNS = (
    "biorxiv",
    "medrxiv",
    "arxiv",
    "openalex",
    "pubmed",
)

# Preprint servers that identify themselves by name. Kept separate from
# REPOSITORY_PATTERNS (which also covers the PubMed/OpenAlex databases) because
# only these may pre-empt the low-impact venue flag: a preprint server's
# mean-citedness is low by construction, but unpublished is not the same as
# trivial. Without them, ChemRxiv/SSRN/Research Square fell through to the
# prestige floor and were bucketed as trivial journals.
PREPRINT_SERVER_PATTERNS = (
    "arxiv",
    "biorxiv",
    "medrxiv",
    "chemrxiv",
    "ssrn",
    "research square",
    "researchsquare",
    "preprints.org",
    "osf preprints",
    "authorea",
)

CREDIBLE_NEWS_PATTERNS = (
    "stat news",
    "endpoints",
    "fiercebiotech",
    "genetic engineering",
    "biopharma dive",
    "bbc",
    "al jazeera",
    "mit technology review",
)

HIGH_NOVELTY_TERMS = (
    "first-in-class",
    "first in class",
    "breakthrough",
    "pivotal phase 3",
    "phase 3",
    "phase iii",
    "approved",
    "approval",
    "survival benefit",
    "clinically meaningful",
    "practice-changing",
    "landmark",
    "curative",
    "resolved structure",
    "de novo",
    "single-cell atlas",
    # Domain-neutral advance markers so a physical-science / biomolecular-design
    # result (self-assembly, photonics, protein design) gets fair novelty credit
    # instead of the previous clinical-only vocabulary, which starved this
    # reader's field of novelty and skewed the bonus toward the very clinical
    # content they set as negative interests.
    "first demonstration",
    "record efficiency",
    "unprecedented",
    "orders of magnitude",
    "first realization",
    "long-sought",
)

MODERATE_NOVELTY_TERMS = (
    "clinical trial",
    "trial results",
    "efficacy",
    "safety",
    "fda",
    "ema",
    "crispr",
    "base editing",
    "prime editing",
    "rna therapy",
    "gene therapy",
    "drug discovery",
    "new mechanism",
    "novel",
)

PROMOTIONAL_TERMS = (
    "sponsored",
    "sponsored content",
    "webinar",
    "white paper",
    "whitepaper",
    "partner content",
    "advertorial",
    "commercial launch",
    "product launch",
    "available now",
    "showcase",
    "booth",
    "register now",
    "pleased to announce",
    "today announced",
    "announces the launch",
    "ai discovery platform",
)

ACCESS_FRICTION_TERMS = (
    "sign up",
    "signup",
    "log in",
    "login",
    "subscribe",
    "subscription required",
    "requires subscription",
    "member-only",
    "members only",
    "membership required",
    "purchase access",
)

CONTENT_TYPE_TERMS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("editorial", ("editorial", "opinion", "viewpoint", "perspective", "news and views", "news & views")),
    ("commentary", ("commentary", "correspondence", "letter to the editor", "research highlight", "research highlights")),
    ("podcast", ("podcast",)),
    ("review", ("review", "primer", "overview")),
    ("clinical", ("clinical trial", "trial results", "phase 3", "phase iii", "approval", "approved")),
    ("method", ("method", "methods", "protocol", "platform", "assay")),
    ("dataset", ("dataset", "atlas")),
    ("structure", ("structure", "cryo-em")),
)

def _any_term(terms: tuple[str, ...]) -> str:
    return "(?:" + "|".join(re.escape(term) for term in terms) + ")"


# One pattern per label. Built per paper and per term, these were most of the
# time spent preparing a ranking.
_GENRE_TITLE_PREFIX = tuple(
    (label, re.compile(r"^(?:a\s+)?" + _any_term(terms) + r"(?:\s*[:—–-]|\s+(?:of|on)\b|\s*$)",
                       re.IGNORECASE))
    for label, terms in CONTENT_TYPE_TERMS[:4])
_TOPIC_WORDS = tuple((label, re.compile(r"\b" + _any_term(terms) + r"\b"))
                     for label, terms in CONTENT_TYPE_TERMS[4:])

METHOD_OR_RESULT_TERMS = (
    "method",
    "methods",
    "protocol",
    "platform",
    "screen",
    "assay",
    "dataset",
    "atlas",
    "structure",
    "cryo-em",
    "single-cell",
    "approved",
    "approval",
    "efficacy",
    "survival",
    "mechanism",
)

SKIP_PATTERNS = (
    re.compile(r"^\s*issue\s+(?:publication\s+information|editorial\s+masthead)\s*$", re.IGNORECASE),
    re.compile(r"^\s*introducing\s+our\s+authors\s*$", re.IGNORECASE),
    re.compile(r"\bfront\s+cover\b", re.IGNORECASE),
    re.compile(r"\binside\s+cover\b", re.IGNORECASE),
    re.compile(r"\bback\s+cover\b", re.IGNORECASE),
    re.compile(r"\bcover\s+(picture|image|profile|feature|art|story)\b", re.IGNORECASE),
)

# Front-matter / non-primary-research content that high-impact journal RSS feeds
# (Nature, Nature Biotechnology, Science, …) publish alongside real papers. These
# ride the journal's prestige into the research section despite not being primary
# research. Matched on the TITLE (structural markers), so genuine papers whose
# abstract merely mentions e.g. "correction" are unaffected.
NON_RESEARCH_TITLE_PATTERNS = (
    re.compile(r"^\s*author\s+correction\b", re.IGNORECASE),
    # Bare "Correction of errors ..." can name an original engineering result.
    re.compile(r"^\s*correction(?:\s+to\b|\s*[:.]|\s*$)", re.IGNORECASE),
    re.compile(r"^\s*publisher\s+correction\b", re.IGNORECASE),
    re.compile(r"^\s*erratum\b", re.IGNORECASE),
    re.compile(r"^\s*retraction(\s+note)?\b", re.IGNORECASE),
    re.compile(r"^\s*addendum\b", re.IGNORECASE),
    re.compile(r"^\s*editorial\b[:.]?", re.IGNORECASE),
    re.compile(r"\bnews\s*(&|and)\s*views\b", re.IGNORECASE),
    re.compile(r"\bresearch\s+highlights?\b", re.IGNORECASE),
    re.compile(r"\bnews\s+(feature|in\s+brief|round[\s-]?up)\b", re.IGNORECASE),
    re.compile(r"\bnews\s+from\s+around\s+the\s+world\b", re.IGNORECASE),
    re.compile(r"^\s*in\s+this\s+issue\b", re.IGNORECASE),
    re.compile(r"^\s*(this\s+(week|month)\s+in|the\s+week\s+in)\b", re.IGNORECASE),
    re.compile(r"^\s*(technology\s+feature|toolbox|outlook|the\s+last\s+word)\b", re.IGNORECASE),
    re.compile(r"\bpodcast\b", re.IGNORECASE),
    # Career-advice columns (Nature/Science Careers) — first-person Q&A and
    # "how to ... your career/research" advice. High-precision: these phrasings
    # never occur in a primary-research title.
    re.compile(r"\bhow\s+do\s+i\b", re.IGNORECASE),
    re.compile(r"\bfuture[\s-]?proof\b", re.IGNORECASE),
    re.compile(r"\bjob\s+interviews?\b", re.IGNORECASE),
    re.compile(r"\bmentorship\b", re.IGNORECASE),
    re.compile(r"\brecipe\s+for\s+success\b", re.IGNORECASE),
    re.compile(r"\bwork[\s–-]life\b", re.IGNORECASE),
    re.compile(r"\ba\s+day\s+in\s+the\s+life\b", re.IGNORECASE),
    re.compile(
        r"\bhow\s+to\s+(write|get|land|choose|ace|survive|balance|manage|make|build|network|negotiate)\b.*"
        r"\b(job|career|cv|r[eé]sum[eé]|manuscript|paper|research|lab|grant|postdoc|ph\.?d|supervisor|mentor)\b",
        re.IGNORECASE,
    ),
    # News-desk items that ride a research journal's feed (politics/legal, not
    # science). Research-section only, so these markers won't hit real papers.
    re.compile(r"\b(criminal|smuggling|fraud)\s+charges\b", re.IGNORECASE),
    re.compile(r"\b(political|public)\s+(uproar|outcry|backlash)\b", re.IGNORECASE),
    re.compile(r"\bindicted\b", re.IGNORECASE),
)


_OPINION_SELF_DESCRIPTION = re.compile(
    r"(?:^|(?<=[.!?])\s+)(?P<description>In\s+this\s+opinion\s+(?:article|piece),\s+we\b)",
    re.IGNORECASE,
)
_QUOTED_PASSAGE = re.compile(
    r'''"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^']*'(?!\w)''', re.DOTALL,
)


def _self_described_opinion(row: Any) -> str | None:
    """Recognize an author's explicit sentence, never incidental/quoted words."""
    return _opinion_sentence(_safe_str(getattr(row, "abstract", "")).strip())


@lru_cache(maxsize=1 << 15)
def _opinion_sentence(abstract: str) -> str | None:
    # Several filters ask this of every abstract in a brew; read each once.
    unquoted = _QUOTED_PASSAGE.sub(" ", abstract)
    match = _OPINION_SELF_DESCRIPTION.search(unquoted)
    return match.group("description") if match else None


def research_exclusion_metadata(row: Any) -> dict[str, Any]:
    """Return explicit publication exclusions that can follow the same work's ID.

    Title heuristics deliberately stay out. Explicit abstract self-description
    carries a distinct text-evidence field, never invented publisher metadata.
    """
    if _row_section(row).lower() != "research":
        return {}
    metadata = _row_metadata(row)
    evidence: dict[str, Any] = {}
    if metadata.get("is_retracted") is True:
        evidence["is_retracted"] = True
    publication_types = metadata.get("publication_types", [])
    if not isinstance(publication_types, (list, tuple)):
        publication_types = []
    declared_types = [*publication_types, metadata.get("work_type", "")]
    non_research_types = {
        "editorial", "news", "comment", "commentary", "correction", "erratum",
        "published erratum", "retraction", "retracted publication",
        "retraction of publication", "retraction notice", "expression of concern",
        "news and views", "news & views", "opinion",
        "research highlight", "research highlights",
        # OpenAlex's type for issue front matter, such as Wiley's "Issue
        # Information" pages, which RSS feeds list alongside papers.
        "paratext",
    }
    rejected_types = sorted({
        value.strip().casefold()
        for value in declared_types
        if isinstance(value, str) and value.strip().casefold() in non_research_types
    })
    self_description = _self_described_opinion(row)
    if self_description and "opinion" not in rejected_types:
        rejected_types = sorted([*rejected_types, "opinion"])
    magazine_prefix = _magazine_doi_prefix(row, metadata)
    if magazine_prefix and "news" not in rejected_types:
        rejected_types = sorted([*rejected_types, "news"])
    if rejected_types:
        evidence["publication_types"] = rejected_types
        provenance = _publication_type_provenance(metadata, rejected_types)
        if self_description:
            record = {"field": "abstract_self_description", "value": self_description}
            if record not in provenance:
                provenance.append(record)
        if magazine_prefix:
            record = {"field": "doi_prefix", "value": magazine_prefix}
            if record not in provenance:
                provenance.append(record)
        if provenance:
            evidence["publication_type_evidence"] = provenance
    return evidence


# Springer Nature files news, comment, highlights and research briefings under
# "d"-numbered DOIs (10.1038/d41586-... for Nature); papers use s-numbered ones.
_MAGAZINE_DOI = re.compile(r"10\.1038/(d\d{5})-", re.IGNORECASE)


def _magazine_doi_prefix(row: Any, metadata: dict) -> str | None:
    from ..publications import article_doi, normalize_doi

    doi = normalize_doi(metadata.get("doi")) or article_doi(getattr(row, "url", None))
    match = _MAGAZINE_DOI.match(doi or "")
    return f"10.1038/{match[1].casefold()}" if match else None


def _publication_type_provenance(metadata: dict, declared_types) -> list[dict]:
    raw = metadata.get("publication_type_evidence", [])
    if not isinstance(raw, list):
        return []
    provenance = []
    aliases = {"news and views": "news", "news & views": "news"}
    for record in raw:
        if not isinstance(record, dict):
            continue
        field, value = record.get("field"), record.get("value")
        if field == "abstract_self_description" and isinstance(value, str):
            if "opinion" in declared_types and _OPINION_SELF_DESCRIPTION.fullmatch(value):
                entry = {"field": field, "value": value}
                if entry not in provenance:
                    provenance.append(entry)
            continue
        if isinstance(field, str) and field in {"europepmc_pub_type", "crossref_type"} and isinstance(value, str):
            normalized = " ".join(value.casefold().replace("-", " ").split())
            source, url = record.get("source"), record.get("url", "")
            trusted = (
                field == "europepmc_pub_type" and source == "Europe PMC"
                and isinstance(url, str) and url.startswith("https://europepmc.org/article/")
            ) or (
                field == "crossref_type" and source == "Crossref"
                and isinstance(url, str) and url.startswith("https://api.crossref.org/works/")
            )
            if trusted and (normalized in declared_types or aliases.get(normalized) in declared_types):
                entry = {"field": field, "value": value, "source": source, "url": url}
                if entry not in provenance:
                    provenance.append(entry)
            continue
        if not isinstance(field, str) or field not in {"dc_type", "prism_genre", "prism_section"} or not isinstance(value, str):
            continue
        normalized = " ".join(value.casefold().split())
        if normalized in declared_types or aliases.get(normalized) in declared_types:
            entry = {"field": field, "value": value}
            if entry not in provenance:
                provenance.append(entry)
    return provenance


def research_publication_metadata(row: Any) -> dict[str, Any]:
    """Preserve explicit genres and exclusions across the same work's identity.

    A richer generic Journal Article must not erase Review/Perspective/Primer.
    This is metadata preservation, not a new eligibility policy: unlike
    research_exclusion_metadata, a nonempty result need not exclude the record.
    """
    evidence = research_exclusion_metadata(row)
    if _row_section(row).lower() != "research":
        return evidence
    metadata = _row_metadata(row)
    declared = metadata.get("publication_types", [])
    if not isinstance(declared, (list, tuple)):
        declared = []
    genres = {term for _label, terms in CONTENT_TYPE_TERMS[:4] for term in terms}
    genres.update({"systematic review", "meta-analysis", "research article", "preprint"})
    types = set(evidence.get("publication_types", []))
    types.update(value.strip().casefold() for value in [*declared, metadata.get("work_type", "")]
                 if isinstance(value, str) and value.strip().casefold() in genres)
    if types:
        evidence["publication_types"] = sorted(types)
        provenance = _publication_type_provenance(metadata, types)
        if provenance:
            merged = evidence.setdefault("publication_type_evidence", [])
            for record in provenance:
                if record not in merged:
                    merged.append(record)
    return evidence


# Springer Nature research feeds list authors for every paper; an unsigned
# s-numbered item is an editorial, news piece, primer or research briefing.
_SPRINGER_NATURE_ARTICLE_DOI = re.compile(r"10\.1038/s\d", re.IGNORECASE)


def _unsigned_springer_nature_piece(row: Any) -> bool:
    if _safe_str(getattr(row, "authors", "")).strip():
        return False
    from ..publications import article_doi, normalize_doi

    doi = normalize_doi(_row_metadata(row).get("doi")) or article_doi(getattr(row, "url", None))
    return bool(_SPRINGER_NATURE_ARTICLE_DOI.match(doi or ""))


def is_non_research_content(row: Any) -> bool:
    """Return True for research-feed editorial metadata and non-research titles."""
    if _row_section(row).lower() != "research":
        return False
    if research_exclusion_metadata(row) or _unsigned_springer_nature_piece(row):
        return True
    title = _safe_str(getattr(row, "title", "")).strip()
    if not title:
        return False
    return any(p.search(title) for p in NON_RESEARCH_TITLE_PATTERNS)


def _safe_str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _row_text(row: Any) -> str:
    title = _safe_str(getattr(row, "title", ""))
    abstract = _safe_str(getattr(row, "abstract", ""))
    return f"{title} {abstract}".strip()


@dataclass(frozen=True)
class _TextSignals:
    """Word and pattern matches in one title and abstract."""

    empty: bool
    skip_pattern: bool
    method_or_result: bool
    has_digit: bool
    high_novelty_hits: int
    moderate_novelty_hits: int
    topic_word: str | None
    promotional_hits: int
    access_friction_hits: int


@lru_cache(maxsize=1 << 15)
def _text_signals(title: str, abstract: str) -> _TextSignals:
    # The skip filter, novelty, genre and promotion checks each scanned the
    # same text, and ranking repeats the skip filter; scan each paper once.
    text = f"{title} {abstract}".strip()
    text_lc = text.lower()
    return _TextSignals(
        empty=not text_lc,
        skip_pattern=any(pattern.search(text) for pattern in SKIP_PATTERNS),
        method_or_result=any(term in text_lc for term in METHOD_OR_RESULT_TERMS),
        has_digit=any(ch.isdigit() for ch in text_lc),
        high_novelty_hits=sum(1 for term in HIGH_NOVELTY_TERMS if term in text_lc),
        moderate_novelty_hits=sum(1 for term in MODERATE_NOVELTY_TERMS if term in text_lc),
        topic_word=next(
            (label for label, pattern in _TOPIC_WORDS if pattern.search(text_lc)), None
        ),
        promotional_hits=sum(1 for term in PROMOTIONAL_TERMS if term in text_lc),
        access_friction_hits=sum(1 for term in ACCESS_FRICTION_TERMS if term in text_lc),
    )


def _row_signals(row: Any) -> _TextSignals:
    return _text_signals(
        _safe_str(getattr(row, "title", "")), _safe_str(getattr(row, "abstract", ""))
    )


def _row_source(row: Any) -> str:
    return _safe_str(getattr(row, "source", ""))


def _row_metadata(row: Any) -> dict[str, Any]:
    metadata = getattr(row, "metadata", None)
    if isinstance(metadata, dict):
        return metadata
    raw = getattr(row, "metadata_json", "")
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def display_source(row: Any) -> str:
    """Show an aggregator paper's actual venue when the ingest record has it."""
    venue = _safe_str(getattr(row, "venue_name", "")).strip()
    if not venue:
        venue = _safe_str(_row_metadata(row).get("venue")).strip()
    return venue or _row_source(row)


def _quality_source(row: Any) -> str:
    source = _row_source(row)
    source_lc = source.lower()
    if _row_section(row).lower() == "research" and (
        "pubmed" in source_lc or "openalex" in source_lc
    ):
        return display_source(row)
    return source


def source_diversity_key(row: Any) -> str:
    """Count exact journal aliases together, without merging publisher families."""
    source = _quality_source(row)
    normalized = _normalize_venue_name(source)
    if _known_venue_tier(source) is not None:
        if normalized == "angew chem int ed":
            return "angewandte chemie international edition"
        return _VENUE_ALIASES.get(normalized, normalized)
    if source != _row_source(row) and is_unlisted_journal(row):
        # A named journal counts as itself when a topic search delivered it.
        # Under the search's name, every unlisted journal shared its two slots.
        return normalized
    return _row_source(row).strip().lower()


def _row_section(row: Any) -> str:
    return _safe_str(getattr(row, "section", ""))


def publication_date_is_known(row: Any) -> bool:
    """An update/fetch timestamp is not evidence of publication age."""
    return _row_metadata(row).get("publication_date_source") not in {"updated", "fetched"}


def _clip(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, value))


def _configured_sources() -> dict[str, SourceSpec]:
    try:
        from ..config import load_sources

        return {s.name.lower(): s for s in load_sources()}
    except Exception:
        return {}


@lru_cache(maxsize=1)
def _configured_sources_cached() -> dict[str, SourceSpec]:
    return _configured_sources()


def _tier_to_prestige(tier: str | None, section: str) -> float | None:
    if not tier:
        return None
    tier_lc = tier.lower().strip()
    if tier_lc in {"top", "elite"}:
        return 0.98
    if tier_lc in {"high", "flagship"}:
        return 0.88
    if tier_lc in {"strong", "reputable"}:
        return 0.74
    if tier_lc in {"repository", "preprint"}:
        return 0.55
    if tier_lc == "aggregator":
        return 0.34
    if tier_lc == "trusted-news":
        return 0.72
    if tier_lc == "news":
        return DEFAULT_NEWS_PRESTIGE
    if tier_lc == "self-published":
        return 0.42
    if tier_lc == "low":
        return 0.35
    return DEFAULT_RESEARCH_PRESTIGE if section == "research" else DEFAULT_NEWS_PRESTIGE


def infer_source_quality(source: str, section: str) -> SourceQuality:
    """Return stable quality metadata for a configured or ad-hoc source."""
    source_lc = source.lower().strip()
    section_lc = section.lower().strip()

    configured = _configured_sources_cached().get(source_lc)
    if configured is not None:
        prestige = configured.prestige_score
        if prestige is None:
            prestige = _tier_to_prestige(configured.quality_tier, section_lc)
        inferred = _infer_source_quality_by_name(source_lc, section_lc)
        return SourceQuality(
            prestige_score=_clip(float(prestige if prestige is not None else inferred.prestige_score)),
            quality_tier=configured.quality_tier or inferred.quality_tier,
            impact_floor=configured.impact_floor if configured.impact_floor is not None else inferred.impact_floor,
            promo_risk=_clip(
                float(
                    configured.promo_risk
                    if configured.promo_risk is not None
                    else inferred.promo_risk
                )
            ),
            paywalled=bool(getattr(configured, "paywalled", False)),
        )

    return _infer_source_quality_by_name(source_lc, section_lc)


def recognized_research_venue(venue_name: str | None) -> str | None:
    """Return ``venue_name`` when it names a known top/high/strong research venue.

    Used to *upgrade* aggregator-sourced items (OpenAlex/PubMed) to their real
    journal identity so an ACS Nano or Nature paper arriving via a topic search is
    scored as the prestigious venue it is, not as a generic aggregator hit. Returns
    None for unknown/low-impact venues so their aggregator attribution is kept.
    """
    if not venue_name:
        return None
    if _known_venue_tier(venue_name) is not None:
        return venue_name
    return None


def _infer_source_quality_by_name(source_lc: str, section_lc: str) -> SourceQuality:
    if section_lc == "research":
        if "openalex" in source_lc:
            return SourceQuality(0.34, "aggregator", None)
        if is_arxiv_cs_source(source_lc):
            return SourceQuality(0.56, "repository", None)
        venue_tier = _known_venue_tier(source_lc)
        if venue_tier == "top":
            return SourceQuality(0.99, "top", 7.0)
        if venue_tier == "high":
            return SourceQuality(0.90, "high", 7.0)
        if venue_tier == "strong":
            return SourceQuality(0.76, "strong", 7.0)
        if any(
            pattern in source_lc
            for pattern in (*REPOSITORY_PATTERNS, *PREPRINT_SERVER_PATTERNS)
        ):
            return SourceQuality(0.56, "repository", None)
        return SourceQuality(DEFAULT_RESEARCH_PRESTIGE, "unknown", None)

    if any(pattern in source_lc for pattern in CREDIBLE_NEWS_PATTERNS):
        return SourceQuality(0.72, "trusted-news", None)
    if "press release" in source_lc or "company" in source_lc:
        return SourceQuality(0.42, "self-published", None, promo_risk=0.35)
    return SourceQuality(DEFAULT_NEWS_PRESTIGE, "news", None)


def novelty_score(row: Any) -> float:
    signals = _row_signals(row)
    if signals.empty:
        return 0.0

    high_hits = signals.high_novelty_hits
    moderate_hits = signals.moderate_novelty_hits

    high_contrib = min(0.75, high_hits * 0.24)
    # Hype words ("breakthrough", "landmark", "practice-changing") overlap with
    # promotional language and are easily gamed. Only let them count fully when
    # the text also carries structured substance — a method/result signal or
    # numbers. Substance-free hype is halved so marketing copy cannot masquerade
    # as a high-novelty result.
    has_substance = signals.method_or_result or signals.has_digit
    if high_hits > 0 and not has_substance:
        high_contrib *= 0.5
    score = high_contrib + min(0.35, moderate_hits * 0.08)

    # Reviews can be valuable, but they are usually less urgent than primary
    # results unless they include clearly novel or clinical terms.
    source_lc = _row_source(row).lower()
    title_lc = _safe_str(getattr(row, "title", "")).lower()
    if ("review" in source_lc or re.search(r"\breview\b", title_lc)) and high_hits == 0:
        score -= 0.12

    return _clip(score)


def promotional_score(row: Any) -> float:
    signals = _row_signals(row)
    source_quality = infer_source_quality(_quality_source(row), _row_section(row))
    if signals.empty:
        return _clip(source_quality.promo_risk)

    hits = signals.promotional_hits
    access_hits = signals.access_friction_hits
    score = min(0.75, hits * 0.22) + min(0.35, access_hits * 0.14)
    score += source_quality.promo_risk
    return _clip(score)


def access_friction_score(row: Any) -> float:
    text_lc = _row_text(row).lower()
    if not text_lc:
        return 0.0
    hits = sum(1 for term in ACCESS_FRICTION_TERMS if term in text_lc)
    return _clip(min(0.35, hits * 0.14))


def is_arxiv_cs_source(row_or_source) -> bool:
    """Use a declared arXiv CS category or the conventional feed name."""
    source = (
        row_or_source
        if isinstance(row_or_source, str)
        else (getattr(row_or_source, "source", None) or "")
    )
    if _ARXIV_CS_RE.search(source):
        return True
    configured = _configured_sources_cached().get(source.lower())
    return bool(configured and configured.kind.strip().casefold() == "arxiv"
                and (configured.category or "").strip().casefold().startswith("cs."))


_UPLOAD_REPOSITORY_DOI = re.compile(r"10\.(?:5281/zenodo|6084/m9\.figshare)\.", re.IGNORECASE)


def _is_repository_upload(row: Any, metadata: dict, venue_lc: str) -> bool:
    from ..publications import article_doi, normalize_doi

    if "zenodo" in venue_lc or "figshare" in venue_lc:
        return True
    doi = normalize_doi(metadata.get("doi")) or article_doi(getattr(row, "url", None))
    return bool(doi and _UPLOAD_REPOSITORY_DOI.match(doi))


def source_bucket(row: Any) -> str:
    """Return a coarse source class for final digest balancing."""
    source_lc = _row_source(row).lower()
    section = _row_section(row).lower()
    if section != "research":
        return section or "other"
    # Aggregator rows (OpenAlex/PubMed) hide the real venue behind the feed
    # name. When the ingest record carries the venue, classify by it exactly
    # as if that venue had arrived through a direct feed.
    is_aggregator = "openalex" in source_lc or "pubmed" in source_lc
    venue = display_source(row) if is_aggregator else ""
    if venue == _row_source(row):
        venue = ""
    quality_source = venue or _row_source(row)
    quality_source_lc = quality_source.lower()
    # Preprint servers classify themselves. They must be matched BEFORE the
    # venue-impact flag below: a preprint server's OpenAlex mean-citedness is
    # low by construction (bioRxiv scores ~0.30), so honoring the flag here
    # relabeled every enriched preprint a "trivial journal" and squeezed it into
    # the low-impact quota instead of the preprint budget — even though
    # the reader's own votes rate bioRxiv (0.27 hit rate) above most journals
    # they are shown. A preprint is unpublished, not trivial.
    if is_arxiv_cs_source(quality_source_lc):
        return "arxiv_cs"
    # A whole word, so SocArXiv, EarthArXiv and PsyArXiv count as other servers.
    if _ARXIV_RE.search(quality_source_lc):
        return "arxiv_other"
    if "biorxiv" in quality_source_lc or "medrxiv" in quality_source_lc:
        return "bio_med_preprint"
    if any(pattern in quality_source_lc for pattern in PREPRINT_SERVER_PATTERNS):
        return "preprint_other"

    # Feed adapter type and explicit publication metadata outrank journal names
    # and impact flags. Custom feed names must still use the preprint budget.
    configured = _configured_sources_cached().get(source_lc)
    kind = (configured.kind if configured else "").strip().casefold()
    if kind == "arxiv":
        return "arxiv_other"
    if kind in {"biorxiv", "medrxiv"}:
        return "bio_med_preprint"
    metadata = _row_metadata(row)
    # Zenodo and Figshare accept any upload (market reports, slides, data) and
    # OpenAlex types them "preprint". They are unscreened venues, not servers.
    if _is_repository_upload(row, metadata, quality_source_lc):
        return "unknown_journal"
    publication_types = metadata.get("publication_types", [])
    if not isinstance(publication_types, (list, tuple)):
        publication_types = []
    if any(isinstance(value, str) and value.strip().casefold() == "preprint"
           for value in [*publication_types, metadata.get("work_type", "")]):
        return "preprint_other"

    # Live venue-impact enrichment (when enabled) can flag an item whose actual
    # publication venue is low impact, or verify that an unlisted venue is
    # materially high impact. Honor both flags ahead of the name-based policy so
    # the low-impact frequency cap applies to the former and the latter is not
    # capped merely for missing the curated lists. The preprint servers above
    # already returned, so this can no longer relabel them (PubMed shares their
    # "repository" tier, so tier cannot separate the two — only the explicit
    # source match can).
    if getattr(row, "venue_low_impact", False) is True:
        return "low_impact_journal"
    if (getattr(row, "venue_high_impact", False) is True
            and not is_high_volume_journal(quality_source)):
        return "published_journal"

    if is_aggregator and not venue:
        # Missing publication evidence is uncertainty, even on a trusted index.
        return "unknown_journal"

    quality = infer_source_quality(quality_source, section)
    if quality.quality_tier in {"top", "high", "strong"}:
        return "published_journal"
    # Catch remaining preprint servers (ChemRxiv, SSRN, Research Square, …)
    # that aren't matched by the explicit string checks above.
    if quality.quality_tier in {"repository", "preprint"}:
        return "preprint_other"
    # Absence from the curated table is uncertainty, not measured low impact.
    # Selection bounds unknown venues separately and requires strong topic fit.
    if quality.quality_tier == "unknown":
        return "unknown_journal"
    if quality.prestige_score < LOW_RESEARCH_PRESTIGE:
        return "low_impact_journal"
    return "other_research"


def is_unlisted_journal(row: Any) -> bool:
    """Return True for a named venue that the curated lists do not cover.

    Repository uploads and aggregator records without a venue are also
    "unknown", but they carry no evidence of being a journal at all.
    High-volume journals keep the single unknown slot.
    """
    if source_bucket(row) != "unknown_journal":
        return False
    source = _row_source(row)
    source_lc = source.lower()
    venue = source
    if "openalex" in source_lc or "pubmed" in source_lc:
        venue = display_source(row)
        if not venue or venue == source:
            return False
    if is_high_volume_journal(venue):
        return False
    return not _is_repository_upload(row, _row_metadata(row), venue.lower())


def is_low_impact_research(row: Any) -> bool:
    """Return True for observed or configured low-impact research venues."""
    return source_bucket(row) == "low_impact_journal"


def venue_evidence(row: Any) -> dict[str, str]:
    """Describe source evidence without changing conservative selection buckets."""
    meaning = "Venue-level evidence only; not verified article quality or reader relevance"
    if _row_section(row).lower() != "research":
        status = "not_applicable"
    elif is_preprint_source(row):
        status = "preprint"
    elif getattr(row, "venue_low_impact", False) is True:
        status = "observed_low_impact"
    elif getattr(row, "venue_high_impact", False) is True:
        status = "observed_high_impact"
    elif infer_source_quality(_quality_source(row), "research").quality_tier in {"top", "high", "strong", "low"}:
        status = "source_prior"
    else:
        status = "unknown"
    evidence = {"status": status, "meaning": meaning}
    observation = getattr(row, "enrichment_evidence", None)
    if isinstance(observation, dict):
        for source, target in (("status", "observation_status"),
                               ("observed_at", "observed_at"),
                               ("refresh_status", "refresh_status")):
            value = observation.get(source)
            if isinstance(value, str) and value:
                evidence[target] = value
    return evidence


def is_preprint_source(row: Any) -> bool:
    return source_bucket(row) in {"arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"}


def is_published_journal_source(row: Any) -> bool:
    return source_bucket(row) == "published_journal"


def is_high_quality_journal_source(row: Any) -> bool:
    if _row_section(row).lower() != "research":
        return False
    if source_bucket(row) != "published_journal":
        return False
    quality = infer_source_quality(_quality_source(row), "research")
    return quality.quality_tier in {"top", "high", "strong"}


def content_type(row: Any) -> str:
    """Prefer declared publication genre; scientific task words are not genres."""
    metadata = _row_metadata(row)
    declared = metadata.get("publication_types", [])
    if not isinstance(declared, (list, tuple)):
        declared = []
    declared = {value.strip().casefold() for value in [*declared, metadata.get("work_type", "")]
                if isinstance(value, str)}
    if _self_described_opinion(row):
        return "editorial"
    genre_terms = CONTENT_TYPE_TERMS[:4]
    for label, terms in genre_terms:
        if declared.intersection(terms) or (label == "commentary" and "comment" in declared):
            return label
    if declared.intersection({"systematic review", "meta-analysis"}):
        return "review"
    title = _safe_str(getattr(row, "title", "")).strip()
    # Publisher genre prefixes are structural; an incidental abstract reference
    # to "a new perspective" or oligonucleotide primers must not penalize a paper.
    if not declared.intersection({"article", "journal article", "research article"}):
        for label, pattern in _GENRE_TITLE_PREFIX:
            if pattern.match(title):
                return label
    topic_word = _row_signals(row).topic_word
    if topic_word:
        return topic_word
    return "research" if _row_section(row).lower() == "research" else "article"


def should_skip_item(row: Any) -> bool:
    """Return True for feed entries that should not enter ranking at all."""
    from ..publications import is_companion

    if is_companion(row):
        return True
    section = (getattr(row, "section", None) or "").lower()
    title = (getattr(row, "title", None) or "").strip()
    if not title:
        return True
    if section == "research":
        signals = _row_signals(row)
        title_lc = title.lower()
        if title_lc in {
            "issue publication information",
            "issue editorial masthead",
            "introducing our authors",
        }:
            return True
        if signals.skip_pattern:
            return True
        # News / News & Views / highlights / corrections / editorials that ride a
        # journal's prestige into the research section but are not primary research.
        if is_non_research_content(row):
            return True
        is_commentary = content_type(row) in {"editorial", "commentary", "podcast"}
        has_new_information = novelty_score(row) >= 0.24 or signals.method_or_result
        if is_commentary and not has_new_information:
            return True
    return False


def _reason_tags(
    row: Any,
    source_quality: SourceQuality,
    novelty: float,
    promo: float,
    access: float,
    learned: float,
) -> tuple[str, ...]:
    tags: list[str] = []
    section = _row_section(row).lower()
    tier = source_quality.quality_tier
    if (is_high_quality_journal_source(row) if section == "research" else tier in {"top", "high", "strong"}):
        tags.append("High-quality source")
    elif is_preprint_source(row) or tier in {"repository", "preprint"}:
        tags.append("Preprint / repository")
    elif tier == "aggregator":
        tags.append("Aggregator source")
    elif tier == "trusted-news":
        tags.append("Trusted news")
    elif section == "research" and venue_evidence(row)["status"] == "unknown":
        tags.append("Venue quality unverified")

    if novelty >= 0.55:
        tags.append("High novelty")
    elif novelty >= 0.24:
        tags.append("Fresh signal")

    if section == "regulatory":
        tags.append("Regulatory update")
    # NOTE: ``learned`` is the LR sigmoid, but the LR is trained on pairwise
    # feature *differences*, so its absolute probability saturates ~0.99 for
    # nearly every item (liked or not) and carries no discriminative signal on
    # real data. Ranking correctly uses the LR *margin* (relative), but this
    # per-item scalar has no run-level context to gate on, so we do not surface
    # a "matches learned preferences" label here — it would be misleading.
    if promo >= 0.35:
        tags.append("Promo risk")
    if access >= 0.14:
        tags.append("Access friction")
    if is_arxiv_cs_source(row):
        tags.append("arXiv CS")
    return tuple(tags[:5])


def _quality_tags(source_quality: SourceQuality, promo: float, access: float, row: Any) -> tuple[str, ...]:
    tags: list[str] = []
    tier = source_quality.quality_tier
    if (is_high_quality_journal_source(row) if _row_section(row).lower() == "research" else tier in {"top", "high", "strong"}):
        tags.append("high_quality_source")
    elif is_preprint_source(row) or tier in {"repository", "preprint"}:
        tags.append("preprint_repository")
    elif tier == "aggregator":
        tags.append("aggregator_source")
    elif tier == "trusted-news":
        tags.append("trusted_news")
    elif _row_section(row).lower() == "research" and venue_evidence(row)["status"] == "unknown":
        tags.append("unknown_venue")
    if promo >= 0.35:
        tags.append("promo_risk")
    if access >= 0.14:
        tags.append("access_friction")
    if is_arxiv_cs_source(row):
        tags.append("arxiv_cs")
    return tuple(tags)


def _freshness_tags(novelty: float) -> tuple[str, ...]:
    if novelty >= 0.55:
        return ("high_novelty",)
    if novelty >= 0.24:
        return ("fresh_signal",)
    return ()


def _why_shown(
    *,
    row: Any,
    topic: float,
    learned: float,
    source_quality: SourceQuality,
    novelty: float,
    promo: float,
    access: float,
) -> tuple[str, ...]:
    reasons: list[str] = []
    if topic >= 0.65:
        reasons.append("Strong topic match")
    elif topic >= 0.45:
        reasons.append("Relevant to your profile")
    # ``learned`` (LR sigmoid) saturates ~0.99 for almost every item because the
    # LR is trained pairwise; the absolute probability is not a calibrated upvote
    # likelihood, so we intentionally do not emit a "matches your feedback"
    # reason from it. See _reason_tags for the full rationale.
    if (
        is_high_quality_journal_source(row)
        if _row_section(row).lower() == "research"
        else source_quality.quality_tier in {"top", "high", "strong", "trusted-news"}
    ):
        reasons.append("Reliable source")
    if novelty >= 0.55:
        reasons.append("High-impact new signal")
    elif novelty >= 0.24:
        reasons.append("Fresh development")
    if promo >= 0.35:
        reasons.append("Downweighted for promotional language")
    if access >= 0.14:
        reasons.append("Downweighted for access friction")
    return tuple(reasons[:5])


def score_breakdown(
    row: Any,
    base_score: float,
    learned_score: float = 0.0,
    reason_penalty: float = 0.0,
    negative_interest_penalty: float = 0.0,
) -> ScoreBreakdown:
    """Return display/debug components for a ranked item.

    ``base_score`` is the profile/topic score before quality adjustments. The
    returned components are clipped to 0..1 so they work directly as bar widths.
    """
    section = _row_section(row).lower()
    source_quality = infer_source_quality(_quality_source(row), section)
    novelty = novelty_score(row)
    promo = promotional_score(row)
    access = access_friction_score(row)
    final = quality_adjusted_score(row, base_score)
    reason_penalty = _clip(float(reason_penalty))
    negative_interest_penalty = _clip(float(negative_interest_penalty))
    if reason_penalty:
        final -= reason_penalty
    if negative_interest_penalty:
        final -= negative_interest_penalty
    penalty = _clip(promo + reason_penalty + negative_interest_penalty)
    tags = _reason_tags(row, source_quality, novelty, promo, access, learned_score)
    quality_tags = _quality_tags(source_quality, promo, access, row)
    freshness_tags = _freshness_tags(novelty)
    topic = _clip(float(base_score))
    learned = _clip(float(learned_score))
    return ScoreBreakdown(
        topic=topic,
        source=_clip(source_quality.prestige_score),
        novelty=_clip(novelty),
        learned=learned,
        penalty=penalty,
        final=_clip(float(final)),
        tags=tags,
        promo_penalty=_clip(promo),
        access_penalty=_clip(access),
        reason_penalty=reason_penalty,
        content_type=content_type(row),
        freshness_tags=freshness_tags,
        quality_tags=quality_tags,
        why_shown=_why_shown(
            row=row,
            topic=topic,
            learned=learned,
            source_quality=source_quality,
            novelty=novelty,
            promo=promo,
            access=access,
        ),
    )


def display_breakdown(row: Any) -> ScoreBreakdown:
    """Best-effort breakdown for already persisted digest rows.

    We persist the final score but not the original profile vector similarity.
    For the UI, use the final score as the topic-match proxy and recompute the
    stable source/novelty/penalty components from item metadata.
    """
    raw_score = getattr(row, "score", None)
    base = float(raw_score) if isinstance(raw_score, (int, float)) else 0.5
    breakdown = score_breakdown(row, _clip(base))
    return ScoreBreakdown(
        topic=breakdown.topic,
        source=breakdown.source,
        novelty=breakdown.novelty,
        learned=breakdown.learned,
        penalty=breakdown.penalty,
        final=base,
        tags=breakdown.tags,
        promo_penalty=breakdown.promo_penalty,
        access_penalty=breakdown.access_penalty,
        reason_penalty=breakdown.reason_penalty,
        content_type=breakdown.content_type,
        freshness_tags=breakdown.freshness_tags,
        quality_tags=breakdown.quality_tags,
        why_shown=breakdown.why_shown,
    )


def breakdown_payload(
    row: Any,
    base_score: float,
    learned_score: float = 0.0,
    reason_penalty: float = 0.0,
    *,
    final_score: float | None = None,
    rank_score: float | None = None,
    confidence_score: float | None = None,
    negative_interest_penalty: float = 0.0,
    selection_reason: str | None = None,
    scoring_mode: str | None = None,
    primary_facet: str = "",
    secondary_facets: list[str] | None = None,
    primary_facet_score: float = 0.0,
    topic_priority: float = 0.0,
    topic_priority_bonus: float = 0.0,
    topic_coverage_bonus: float = 0.0,
    selection_order_bonus: float = 0.0,
    contribution_claims: dict[str, Any] | None = None,
    article_evidence: dict[str, Any] | None = None,
    topic_support: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Return a JSON-serializable rank explanation for persistence/UI."""
    breakdown = score_breakdown(
        row,
        base_score,
        learned_score=learned_score,
        reason_penalty=reason_penalty,
        negative_interest_penalty=negative_interest_penalty,
    )
    display_score = float(final_score if final_score is not None else breakdown.final)
    confidence = float(confidence_score if confidence_score is not None else display_score)
    payload = {
        "ranker_version": RANKER_VERSION,
        "score": round(display_score, 4),
        "rank_score": round(float(rank_score if rank_score is not None else display_score), 4),
        "confidence_score": round(confidence, 4),
        "topic": round(float(breakdown.topic), 4),
        "source": round(float(breakdown.source), 4),
        "novelty": round(float(breakdown.novelty), 4),
        "learned": round(float(breakdown.learned), 4),
        "penalty": round(float(breakdown.penalty), 4),
        "promo_penalty": round(float(breakdown.promo_penalty), 4),
        "access_penalty": round(float(breakdown.access_penalty), 4),
        "reason_penalty": round(float(breakdown.reason_penalty), 4),
        "negative_interest_penalty": round(float(negative_interest_penalty), 4),
        "content_type": breakdown.content_type,
        "source_bucket": source_bucket(row),
        "venue_evidence": venue_evidence(row),
        "selection_reason": selection_reason or "",
        "scoring_mode": scoring_mode or "cosine",
        "tags": list(breakdown.tags),
        "quality_tags": list(breakdown.quality_tags),
        "freshness_tags": list(breakdown.freshness_tags),
        "why_shown": list(breakdown.why_shown),
        # Facet attribution (which core interest the item matched) + the
        # ordering-only topic-priority nudge. Persisted so the coverage harness,
        # web/email UI ("Shown for …"), and A/B log can all read the interest a
        # paper was surfaced for. Defaults keep this inert for legacy callers.
        "primary_facet": str(primary_facet or ""),
        "secondary_facets": list(secondary_facets or []),
        "primary_facet_score": round(float(primary_facet_score), 4),
        "topic_priority": round(float(topic_priority), 4),
        "topic_priority_bonus": round(float(topic_priority_bonus), 4),
        "topic_coverage_bonus": round(float(topic_coverage_bonus), 4),
        "selection_order_bonus": round(float(selection_order_bonus), 4),
    }
    if contribution_claims is not None:
        payload["contribution_claims"] = dict(contribution_claims)
    if article_evidence is not None:
        payload["article_evidence"] = dict(article_evidence)
    if topic_support is not None:
        payload["topic_support"] = dict(topic_support)
    return payload


def _research_quality_weight() -> float:
    """Return the configured venue-quality weight (1.0 = legacy tie-breaker)."""
    try:
        from ..config import get_settings

        return float(get_settings().research_quality_weight)
    except Exception:  # noqa: BLE001
        return 1.4


def _venue_relevance_credit_coeff() -> float:
    try:
        from ..config import get_settings

        return float(get_settings().venue_relevance_credit)
    except Exception:  # noqa: BLE001
        return 0.10


def venue_relevance_credit(row: Any) -> float:
    """Topic-relevance credit granted to a high-quality research venue at the gate.

    This configured venue prior allows a slightly lower raw cosine at the
    ``min_topic_relevance`` floor. It is not evidence of semantic alignment or
    article validity. Returns ``coeff * prestige_excess``
    for research items (0 for news/preprints/aggregators, whose prestige_excess is
    small or zero), where ``prestige_excess = prestige - LOW_RESEARCH_PRESTIGE``.

    The credit is intentionally small so it only rescues *borderline* top-venue
    work (cosine just under the floor); a genuinely off-topic prestigious paper
    still fails the gate.
    """
    if _row_section(row).lower() != "research":
        return 0.0
    if source_bucket(row) != "published_journal":
        return 0.0
    quality = infer_source_quality(_quality_source(row), "research")
    # Preprints/aggregators do not get venue relevance credit even if their
    # nominal prestige sits above the low-impact line — the credit is a
    # peer-reviewed-venue signal.
    if quality.quality_tier not in {"top", "high", "strong"}:
        return 0.0
    prestige_excess = max(quality.prestige_score - LOW_RESEARCH_PRESTIGE, 0.0)
    return _venue_relevance_credit_coeff() * prestige_excess


def quality_adjusted_score(
    row: Any, base_score: float, *, quality_weight: float | None = None
) -> float:
    """Blend topic fit with stable quality, novelty, and promo signals.

    Quality weighting (``research_quality_weight``, ``Q``) controls how much
    venue reputation matters. High-quality *and* relevant work is rewarded via a
    quality×relevance interaction term, while low-impact venues take a penalty
    that — unlike the legacy version — does not fully fade at high relevance, so
    a low-impact paper does not rank alongside strong-venue work merely for being
    on-topic. Novelty wording alone cannot waive the low-impact penalty.

    The returned score is clipped to [0, 1] so the absolute thresholds that gate
    selection downstream (``adaptive_size_bar``, the exceptional-preprint cutoff)
    operate on a stable, bounded scale. ``low_impact_relevance_floor`` is not
    among them: it gates on the raw ``topic_score`` snapshot, not this score.
    A caller scoring many rows passes ``quality_weight`` once instead of
    re-reading Settings for every paper.
    """
    section = _row_section(row).lower()
    source_quality = infer_source_quality(_quality_source(row), section)
    novelty = novelty_score(row)
    promo = promotional_score(row)
    base = float(base_score)

    if section == "research":
        Q = _research_quality_weight() if quality_weight is None else quality_weight
        bucket = source_bucket(row)
        # Eligibility and scoring must agree: explicit low-impact evidence and
        # preprint identity veto a journal prior, even if its name/configuration
        # would otherwise assign a prestigious tier.
        prestige_excess = (
            max(source_quality.prestige_score - LOW_RESEARCH_PRESTIGE, 0.0)
            if bucket == "published_journal" else 0.0
        )
        # Venue quality is applied ONLY as a RELEVANCE-GATED interaction: a
        # high-impact venue amplifies work that is already on-topic, but grants
        # little/no lift below the relevance band. Within that band the configured
        # venue prior can invert raw-topic ordering; it does not establish that
        # either paper is useful or scientifically sound.
        #
        # The prior formula added a relevance-INDEPENDENT source_bonus
        # (0.18·Q·prestige_excess, up to ~+0.13 unconditionally), which lifted
        # off-niche Nature/Angew papers (base≈0.69) above the reader's on-field
        # preprints (base≈0.78) — a direct topic inversion. The gate ramps from 0 at
        # the retrieval floor (~0.68) to full by ~0.80, exactly across the band where
        # research items cluster, so it discriminates where it matters.
        rel_gate = max(0.0, min(1.0, (float(base) - 0.68) / 0.12))
        # Explicit secondary literature retains its relevance and other quality
        # checks; a journal reputation bonus does not make it a new research result.
        if publication_label(row) in {"Review", "Perspective", "News & Views",
                                      "Research Highlight", "Commentary", "Editorial", "News"}:
            prestige_excess = 0.0
        quality_relevance = 0.36 * Q * prestige_excess * rel_gate
        score = base + quality_relevance + (0.08 * novelty) - (0.35 * promo)
        low_prestige = (
            bucket == "low_impact_journal"
            or (bucket != "published_journal"
                and source_quality.prestige_score < LOW_RESEARCH_PRESTIGE)
        )
        exceptional = base >= 0.80 and novelty >= 0.50
        if low_prestige:
            # Relevance-scaled component fades as the paper gets more on-topic, but
            # a larger persistent residual (0.10, was 0.05) keeps a low-impact venue
            # meaningfully below comparable strong-venue work even when it is highly
            # on-topic — so "low-impact even if quite related" stays infrequent and
            # low in the ordering, not shoulder-to-shoulder with flagship papers.
            smooth = max(0.0, min(1.0, (0.82 - base) / 0.32))
            residual = 0.10
            score -= Q * 0.16 * smooth + residual
        # Preprints (bioRxiv, ChemRxiv, SSRN, …) have not been peer-reviewed.
        # Apply a mild penalty so a peer-reviewed paper with similar topic fit
        # is preferred. Fades to zero at high base scores so a highly relevant
        # preprint can still surface over a weakly matched journal paper.
        # The same publication status receives the same penalty across fields.
        if is_preprint_source(row) and not exceptional:
            preprint_smooth = max(0.0, min(1.0, (0.76 - base) / 0.26))
            score -= 0.15 * preprint_smooth
        # Penalize editorial/commentary pieces that aren't primary research
        ctype = content_type(row)
        if ctype in {"editorial", "commentary"} and not exceptional:
            score -= 0.10
        return _clip(score)

    if section in {"industry", "world"}:
        score = base + (0.06 * source_quality.prestige_score) + (0.14 * novelty) - (0.45 * promo)
        # Smooth low-prestige penalty for self-published industry sources.
        quality_tier_val = source_quality.quality_tier or ""
        if quality_tier_val in ("self-published", "low") and base < 0.72:
            smooth = max(0.0, min(1.0, (0.72 - base) / 0.24))
            score -= 0.12 * smooth
        # Opinion / editorial / commentary pieces ("Opinion:", "Perspective")
        # carry little hard news — push them below straight reporting.
        if content_type(row) in {"editorial", "commentary"}:
            score -= 0.12
        # Paywalled sources must be more relevant to earn a slot.
        if source_quality.paywalled:
            score -= PAYWALL_PENALTY
        return _clip(score)

    if section == "regulatory":
        # FDA/EMA items often contain "today announced", "approved", "pleased to
        # announce" — all promo-flagged but editorially legitimate. Use a light
        # 0.15× penalty rather than the full 0.45× applied to industry.
        score = base + (0.06 * source_quality.prestige_score) + (0.10 * novelty) - (0.15 * promo)
        if source_quality.paywalled:
            score -= PAYWALL_PENALTY
        return _clip(score)

    return _clip(base + (0.06 * source_quality.prestige_score) + (0.10 * novelty) - (0.15 * promo))
