"""The website reader reads a profile exactly like the brew.

reader/fixtures/profile-golden.json holds fictional profiles with the texts and
weights the brew embeds, their named interests and priorities, plus facet
attribution and topic-priority ordering on fixed vectors. reader/profile.test.mjs
checks the JavaScript port against the same file. Regenerate after an intended
change with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
import random
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np

from dailydigest import pipeline
from dailydigest.models import Profile
from dailydigest.rank import profile as profile_mod
from dailydigest.store import ItemRow, resolve_paper_examples

GOLDEN = Path(__file__).resolve().parents[1] / "reader" / "fixtures" / "profile-golden.json"
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)

PROFILES = [
    {"bio": "General reader.", "keywords": ["protein design"]},
    {"bio": "I build enzymes; mostly for plastics.\nAlso curious about biofilms! Sometimes x.",
     "keywords": ["enzyme engineering", "Biofilms", "  ", "polymer degradation"],
     "context_keywords": ["biofilms", "wastewater policy"],
     "interest_weights": {"Enzyme Engineering": 2.5, "microplastics": 0.3, "huge": 9},
     "facet_weights": {"polymer degradation": 0.02},
     "topic_priorities": {"enzyme engineering": 3, "Biofilms": 1}},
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
     "seed_works": ["A fictional paper title about RNA cages", "12345"]},
    {"bio": "Straße and STRASSE; Ölfarben.", "keywords": ["Straße", "strasse"],
     "topic_priorities": {"Straße": 0, "strasse": 0}},
    {"bio": "", "keywords": ["STRASSE"],
     "canonical_facets": {"Straße": {"description": "Roads", "aliases": ["STRASSE", "roads"]},
                          "Wege": {"aliases": ["paths"]}, "Brücken": {"description": "Bridges"}},
     "topic_priorities": {"strasse": 2, "paths": 1}},
]


def _facet_case(rng, profile: Profile, labels):
    k = len(labels)
    dim = 12
    # Orthonormal interests, so a paper midway between all of them is close to each.
    matrix = np.linalg.qr(rng.standard_normal((dim, k)))[0].T.astype(np.float32)
    ctx = profile_mod.AttributionContext(matrix=matrix, labels=labels,
                                         priorities=profile_mod._normalized_priorities(profile, labels))
    vecs = rng.standard_normal((30, dim)).astype(np.float32)
    # Some papers sit close to one interest, some between two.
    for i in range(0, 30, 3):
        vecs[i] = matrix[i % k] * 3 + vecs[i] * 0.4
    for i in range(1, 30, 5):
        vecs[i] = (matrix[i % k] + matrix[(i + 1) % k]) * 2 + vecs[i] * 0.3
    for i in range(2, 30, 9):
        vecs[i] = matrix.sum(axis=0) * 2 + vecs[i] * 0.1
    if k >= 2:
        # A weak match (0.34) whose runner-up (0.31) clears only the absolute floor.
        rest = rng.standard_normal(dim)
        rest -= matrix.T @ (matrix @ rest)
        rest /= np.linalg.norm(rest)
        vecs[29] = 0.34 * matrix[0] + 0.31 * matrix[1] + np.sqrt(1 - 0.34**2 - 0.31**2) * rest
    attributions = profile_mod.attribute_items(vecs, ctx)
    return matrix, ctx, vecs, attributions


def _ordering(monkeypatch, rng, attributions, history):
    rows = [ItemRow(id=i + 1, section="research" if i % 7 else "industry", source="Nature",
                    external_id=str(i), url=f"https://example.org/{i}", title="t") for i in range(len(attributions))]
    scored = sorted(((row, rng.random()) for row in rows), key=lambda p: -p[1])
    features = {}
    for row, _ in scored:
        a = attributions[row.id - 1]
        features[row.id] = {"primary_facet": a.primary, "primary_facet_score": a.primary_score,
                            "topic_priority": a.priority, "topic_priority_bonus": a.priority_bonus}
    monkeypatch.setattr(pipeline, "recent_viewed_facet_dates", lambda **_kw: history)

    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW

    monkeypatch.setattr(pipeline, "datetime", _Clock)
    ordered = pipeline._apply_topic_selection_preferences(scored, features, digest_id="d")
    bonuses = {str(row.id): features[row.id]["selection_order_bonus"] for row, _ in scored
               if "selection_order_bonus" in features[row.id]}
    return scored, [row.id for row, _ in ordered], bonuses


def _compute(monkeypatch):
    rng = np.random.default_rng(11)
    prng = random.Random(11)
    monkeypatch.setattr(profile_mod, "_topic_priority_bonus_scale", lambda: 0.06)
    monkeypatch.setattr("dailydigest.store._archived_paper_titles", lambda dois: {})
    cases = []
    for raw in PROFILES:
        profile = Profile(**raw)
        parts, weights = profile_mod._profile_parts_with_weights(profile)
        examples, _missing = resolve_paper_examples(list(profile.seed_works))
        definitions = profile_mod._facet_definitions(profile)
        labels = [label for label, _ in definitions]
        case = {"profile": raw, "examples": examples, "parts": parts, "weights": weights,
                "definitions": [[label, texts] for label, texts in definitions],
                "priorities": profile_mod._normalized_priorities(profile, labels)}
        if labels:
            matrix, ctx, vecs, attributions = _facet_case(rng, profile, labels)
            history = {fold: NOW - timedelta(days=d) for fold, d in
                       zip([label.casefold() for label in labels[1:]], [3, 10], strict=False)}
            scored, order, bonuses = _ordering(monkeypatch, prng, attributions, history)
            case.update({
                "matrix": matrix.tolist(), "vectors": vecs.tolist(),
                "attributions": [{"primary": a.primary, "secondaries": a.secondaries,
                                  "primaryScore": a.primary_score, "priority": a.priority,
                                  "priorityBonus": a.priority_bonus} for a in attributions],
                "scored": [{"id": row.id, "section": row.section, "score": score} for row, score in scored],
                "history": {k: v.isoformat() for k, v in history.items()},
                "order": order, "bonuses": bonuses,
            })
        cases.append(case)
    return {"now": NOW.isoformat(), "cases": cases}


def test_python_profile_reading_matches_the_reader_golden_file(monkeypatch):
    data = _compute(monkeypatch)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(data, indent=1) + "\n")
    golden = json.loads(GOLDEN.read_text())
    for want, got in zip(golden["cases"], data["cases"], strict=True):
        for key in ("parts", "weights", "definitions", "priorities", "examples", "order", "bonuses"):
            assert got.get(key) == want.get(key), key
        for a, b in zip(want.get("attributions", []), got.get("attributions", []), strict=True):
            assert (a["primary"], a["secondaries"]) == (b["primary"], b["secondaries"])
            assert abs(a["primaryScore"] - b["primaryScore"]) < 1e-6


def test_golden_profiles_cover_the_reading_rules(monkeypatch):
    data = _compute(monkeypatch)
    cases = data["cases"]
    assert cases[0]["parts"] == ["protein design"]          # placeholder bio ignored
    assert len(cases[1]["parts"]) > len(cases[1]["profile"]["keywords"])
    attributions = [a for case in cases for a in case.get("attributions", [])]
    assert any(a["secondaries"] for a in attributions) and any(not a["primary"] for a in attributions)
    assert any(case.get("order") != [s["id"] for s in case.get("scored", [])] for case in cases)
