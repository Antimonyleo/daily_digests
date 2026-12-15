"""The website reader builds its ranking inputs from a profile exactly like the brew.

reader/fixtures/embed-golden.json holds fictional profiles, the fake query
vectors the brew's embedder returned for each profile text, and the matrices
the brew built from them: static profile rows (build_profile_matrix), named
interests (build_attribution_context) and negative interests
(build_negative_vectors, get_negative_interest_weights). It also holds the
selection settings the brew reads from Settings. reader/embed.test.mjs replays
the same vectors through reader/embed.mjs. Regenerate after an intended change
with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import numpy as np

from dailydigest import pipeline
from dailydigest.config import Settings
from dailydigest.models import Profile
from dailydigest.rank import profile as profile_mod

GOLDEN = Path(__file__).resolve().parents[1] / "reader" / "fixtures" / "embed-golden.json"
DIM = 16
SECTIONS = ("research", "industry", "ai", "regulatory", "world", "opportunities", "events")

# Archived papers a reader's DOI examples resolve to (store._archived_paper_titles).
TITLES = {"10.1000/fict.001": "Fictional enzymes that digest polyester films"}

PROFILES = [
    {"bio": "General reader.", "keywords": ["protein design"]},
    {"bio": "I build enzymes; mostly for plastics.\nAlso curious about biofilms! Sometimes x.",
     "keywords": ["enzyme engineering", "Biofilms", "  ", "polymer degradation"],
     "context_keywords": ["biofilms", "wastewater policy", "science funding"],
     "interest_weights": {"Enzyme Engineering": 2.5, "microplastics": 0.3, "huge": 9},
     "facet_weights": {"polymer degradation": 0.02},
     "topic_priorities": {"enzyme engineering": 3, "Biofilms": 1},
     "negative_interests": {"tumor oncology": 1.0, "cryptocurrency trading": 0.5, "sports": 2},
     "downweight": ["bitcoin", "press release"],
     "authors_of_interest": ["Ada Byron", "Lin Wei"],
     "seed_works": ["10.1000/FICT.001", "https://doi.org/10.1000/missing.002", "doi:10.1000/fict.001.",
                    "A fictional paper title about PET hydrolases"]},
    {"bio": "", "keywords": ["RNA nanotechnology", "lipid nanoparticles"],
     "canonical_facets": {
         "RNA nanotechnology": {"description": "Self-assembling RNA structures",
                                "aliases": ["RNA origami", "rna origami", "RNA cages", "RNA tiles"],
                                "anchors": ["kissing loops"], "priority": 2},
         "Drug delivery": {"description": "Carriers that deliver nucleic acids",
                           "aliases": ["LNP"], "anchors": []},
         "Imaging": {"anchors": ["cryo-EM"]},
     },
     "topic_priorities": {"LNP": 4},
     "negative_interests": {"clinical trial outcomes": 0.8},
     "seed_works": ["A fictional paper title about RNA cages", "12345", "A fictional paper title about RNA cages"]},
    {"bio": ""},
    {"bio": "Straße und Brücken; Ölfarben. 表面化学の研究者です。", "keywords": ["Straße", "strasse", "表面化学"],
     "context_keywords": ["Ελληνικά υλικά"],
     "interest_weights": {"Ölfarben": 1.2},
     "topic_priorities": {"Straße": 0, "strasse": 0},
     "negative_interests": {"Kryptowährung": 1.5, "": 0.3},
     "authors_of_interest": ["José Núñez"]},
    {"bio": "", "keywords": ["STRASSE"],
     "canonical_facets": {"Straße": {"description": "Roads", "aliases": ["STRASSE", "roads"]},
                          "Wege": {"aliases": ["paths"]}, "Brücken": {"description": "Bridges"}},
     "topic_priorities": {"strasse": 2, "paths": 1}},
]

SETTINGS = [
    {},
    {"include_world": False, "top_ai": 0, "top_research": 0, "min_window_days": 7,
     "adaptive_section_sizes": False, "min_topic_relevance": 0.5, "include_events": True, "top_events": 2,
     "min_research": 1, "max_research_backlog": 12, "max_preprint_research_frac": 0.3},
    {"include_opportunities": True, "include_industry": False, "top_industry": 9, "min_news_quality": 0.6,
     "min_opportunity_relevance": 0.7, "low_impact_relevance_floor": 0.8, "max_low_impact_research_frac": 0.2,
     "research_final_score_floor_frac": 0.5, "research_final_score_min_keep": 5},
]


def fake_vector(text: str) -> np.ndarray:
    seed = int(hashlib.sha256(text.encode()).hexdigest()[:8], 16)
    vec = np.random.default_rng(seed).standard_normal(DIM)
    return (vec / np.linalg.norm(vec)).astype(np.float32)


def _js_settings(s: Settings) -> dict:
    return {
        "top": {k: int(getattr(s, f"top_{k}")) for k in SECTIONS},
        "min": {k: int(getattr(s, f"min_{k}")) for k in SECTIONS},
        "enabled": {k: pipeline._section_enabled(k, s) for k in SECTIONS},
        "adaptive": bool(s.adaptive_section_sizes),
        "minTopicRelevance": s.min_topic_relevance, "minNewsQuality": s.min_news_quality,
        "minOpportunityRelevance": s.min_opportunity_relevance,
        "maxResearchBacklog": s.max_research_backlog, "maxPreprintFrac": s.max_preprint_research_frac,
        "maxLowImpactFrac": s.max_low_impact_research_frac, "lowImpactFloor": s.low_impact_relevance_floor,
        "finalScoreFloorFrac": s.research_final_score_floor_frac,
        "finalScoreMinKeep": s.research_final_score_min_keep,
        "minWindowDays": s.min_window_days,
    }


def _rows(matrix) -> list[list[float]]:
    return np.asarray(matrix, dtype=np.float32).astype(np.float64).tolist()


def _compute(monkeypatch):
    vectors: dict[str, list[float]] = {}
    sides: set[bool] = set()

    def embed_texts(texts, is_query=False):
        sides.add(bool(is_query))
        rows = [fake_vector(text) for text in texts]
        for text, row in zip(texts, rows, strict=True):
            vectors[text] = row.astype(np.float64).tolist()
        return np.asarray(rows, dtype=np.float32).reshape(len(texts), DIM)

    monkeypatch.setattr(profile_mod, "embed_texts", embed_texts)
    monkeypatch.setattr(profile_mod, "_CORE_FACET_CACHE", {})
    monkeypatch.setattr(profile_mod, "pin_cached_embedding_backend", lambda: None)
    monkeypatch.setattr("dailydigest.store._archived_paper_titles",
                        lambda dois: {doi: TITLES[doi] for doi in dois if doi in TITLES})
    # Settings also read the process environment; another test's leftovers must not leak in.
    for name in Settings.model_fields:
        monkeypatch.delenv(name.upper(), raising=False)
        monkeypatch.delenv(name, raising=False)
    cases = []
    for raw in PROFILES:
        profile = Profile(**raw)
        matrix = profile_mod.build_profile_matrix(profile)
        ctx = profile_mod.build_attribution_context(profile)
        neg = profile_mod.build_negative_vectors(profile)
        cases.append({"profile": raw, "reader": {
            "profileMatrix": _rows(matrix), "staticRows": int(matrix.shape[0]),
            "facets": {"matrix": _rows(ctx.matrix) if ctx else [], "labels": list(ctx.labels) if ctx else [],
                       "priorities": dict(ctx.priorities) if ctx else {}},
            "negAxes": _rows(neg) if neg else [],
            "negWeights": profile_mod.get_negative_interest_weights(profile),
            "downweight": list(profile.downweight), "authors": list(profile.authors_of_interest),
        }})
    assert sides == {True}, "profile texts are embedded as queries"
    settings = [{"raw": raw, "js": _js_settings(Settings(_env_file=None, **raw))} for raw in SETTINGS]
    return {"dim": DIM, "titles": TITLES, "vectors": vectors, "cases": cases, "settings": settings}


def _close(a, b, tol=1e-6):
    a, b = np.asarray(a, dtype=np.float64), np.asarray(b, dtype=np.float64)
    return a.shape == b.shape and (a.size == 0 or float(np.max(np.abs(a - b))) <= tol)


def test_python_reader_inputs_match_the_reader_golden_file(monkeypatch):
    data = _compute(monkeypatch)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n")
    golden = json.loads(GOLDEN.read_text())
    for want, got in zip(golden["settings"], data["settings"], strict=True):
        assert want["raw"] == got["raw"]
        for key in want["js"].keys() | got["js"].keys():
            assert want["js"].get(key) == got["js"].get(key), (want["raw"], key)
    assert golden["titles"] == data["titles"]
    assert golden["vectors"].keys() == data["vectors"].keys()
    for want, got in zip(golden["cases"], data["cases"], strict=True):
        assert want["profile"] == got["profile"]
        w, g = want["reader"], got["reader"]
        for key in ("staticRows", "negWeights", "downweight", "authors"):
            assert w[key] == g[key], key
        assert w["facets"]["labels"] == g["facets"]["labels"]
        assert w["facets"]["priorities"] == g["facets"]["priorities"]
        for a, b in ((w["profileMatrix"], g["profileMatrix"]), (w["facets"]["matrix"], g["facets"]["matrix"]),
                     (w["negAxes"], g["negAxes"])):
            assert _close(a, b)


def test_golden_profiles_cover_the_reading_rules(monkeypatch):
    data = _compute(monkeypatch)
    readers = [case["reader"] for case in data["cases"]]
    # Placeholder bio is not embedded; an empty profile gets one zero row.
    assert readers[0]["staticRows"] == 1 and any(readers[0]["profileMatrix"][0])
    assert readers[3]["staticRows"] == 1 and not any(readers[3]["profileMatrix"][0])
    assert len(readers[3]["profileMatrix"][0]) == 384 and not readers[3]["facets"]["labels"]
    # Context keywords enter at their lower weight.
    norms = [np.linalg.norm(row) for row in readers[1]["profileMatrix"]]
    assert any(abs(n - profile_mod.CONTEXT_FACET_WEIGHT) < 1e-6 for n in norms)
    assert readers[1]["negWeights"] == [1.0, 0.5, 2.0] and len(readers[1]["negAxes"]) == 3
    assert any(set(r["facets"]["priorities"].values()) - {1.0} for r in readers)
    # A resolved DOI example contributes its archived title, at weight 2.
    assert "Fictional enzymes that digest polyester films" in data["vectors"]
    assert any(abs(n - 2.0) < 1e-6 for n in norms)
    assert "" in data["vectors"]  # an empty negative interest is still embedded by the brew
    assert data["settings"][1]["js"]["top"]["research"] == 1
    assert data["settings"][1]["js"]["enabled"]["ai"] is False
