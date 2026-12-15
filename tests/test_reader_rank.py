"""The website reader's JavaScript ranking must score exactly like the brew.

reader/fixtures/rank-golden.json holds fictional papers, vectors, ratings and
the scores the Python brew gives them. This test recomputes them through the real
scorer; reader/rank.test.mjs checks the JavaScript port against the same file.
Regenerate after an intended ranking change with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pytest

from dailydigest.rank import ranker
from dailydigest.rank.paper_facts import paper_facts
from dailydigest.rank.profile import negative_interest_penalties
from dailydigest.store import ItemRow
from dailydigest import votes

GOLDEN = Path(__file__).resolve().parents[1] / "reader" / "fixtures" / "rank-golden.json"
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
DIM = 16

# Fictional papers chosen to exercise every scoring branch.
PAPERS = [
    ("research", "Nature", "Programmable protein cages for enzyme delivery",
     "We report a new approach that enables cage assembly.", {"doi": "10.1038/s41586-026-00001-1"}, 1),
    ("research", "Advanced Materials", "Ionic liquid electrolytes for zinc anodes",
     "Electrolyte design improves cycling stability.", {}, 3),
    ("research", "bioRxiv", "Single-cell maps of a fictional organoid",
     "An unprecedented single-cell atlas with record efficiency.", {}, 0.5),
    ("research", "Advanced Materials", "Coatings for fictional implants",
     "A review of recent coatings.", {"work_type": "review"}, 9),
    ("research", "OpenAlex (your topics)", "Hydrogel coatings in a fictional venue",
     "We characterise hydrogel coatings.", {"venue": "Coatings"}, 9),
    ("research", "Nature Communications", "Editorial: the year in materials",
     "An editorial looking back.", {}, 20),
    ("research", "Nature Energy", "Fictional grid storage needs a new direction",
     "We argue for a new direction.", {"publication_types": ["Perspective"]}, 2),
    ("research", "Journal of Fictional Studies", "Low-impact note on lipid particles",
     "We describe lipid nanoparticles in a sponsored webinar.", {"venue": "Journal of Fictional Studies"}, 5),
    ("research", "Science", "Breakthrough: first room-temperature fictional superconductor",
     "An unprecedented breakthrough with record efficiency and a novel mechanism.", {}, 1.5),
    ("research", "ACS Nano", "Clinical trial of a fictional vaccine adjuvant",
     "A phase 2 clinical trial in patients.", {}, 4),
    ("research", "arXiv", "Fictional graph networks for electrolytes",
     "We train a graph network on simulated electrolytes.", {}, 1),
    ("industry", "Endpoints News", "Startup raises funding for a breakthrough protein design platform",
     "The company today announced a Series A.", {}, 0.1),
    ("world", "BBC News", "Opinion: why a landmark science funding bill matters",
     "An opinion piece.", {}, 2),
    ("regulatory", "FDA", "FDA approves a fictional gene therapy",
     "The agency approved the therapy today.", {}, 3),
]


def _rows():
    rows = []
    for i, (section, source, title, abstract, meta, age_days) in enumerate(PAPERS, start=1):
        rows.append(ItemRow(
            id=i, section=section, source=source, external_id=f"fx-{i}",
            url=f"https://example.org/{i}", title=title, abstract=abstract, authors="A. Writer",
            published_at=NOW - timedelta(days=age_days), metadata_json=json.dumps(meta)))
    return rows


def _unit(v):
    return (v / (np.linalg.norm(v) + 1e-9)).astype(np.float32)


def _compute(monkeypatch):
    rng = np.random.RandomState(7)
    rows = _rows()
    item_vecs = np.stack([_unit(rng.randn(DIM)) for _ in rows])
    # Interests: two core rows and one low-weight context row.
    core = _unit(rng.randn(DIM))
    profile = np.stack([core * 1.5, _unit(core + rng.randn(DIM)), _unit(rng.randn(DIM)) * 0.4])
    # Pull a few papers toward the interests so the relevance-gated venue terms fire.
    for idx, (row_i, weight) in enumerate([(0, 0.9), (1, 0.8), (8, 0.9), (2, 1.0), (7, 0.8), (3, 0.95), (10, 0.45)]):
        item_vecs[row_i] = _unit(weight * _unit(profile[idx % 2]) + (1 - weight) * item_vecs[row_i])
    neg_axes = np.stack([_unit(rng.randn(DIM)), _unit(item_vecs[9] + 0.1 * rng.randn(DIM))])
    neg_weights = np.array([1.0, 0.7], dtype=np.float32)
    ex_ids = np.arange(100, 140, dtype=np.int64)
    ex_vecs = np.stack([_unit(rng.randn(DIM)) for _ in ex_ids])
    ex_vecs[:4] = np.stack([_unit(item_vecs[i] + 0.2 * rng.randn(DIM)) for i in (0, 1, 3, 7)])
    grades = rng.choice([100, 70, 40, 10], size=len(ex_ids))
    gw = np.array([(1 if g >= 50 else -1) * max(0.05, abs(g - 50) / 50) for g in grades], np.float32)
    downweight = ["clinical trial"]

    by_id = {row.id: vec for row, vec in zip(rows, item_vecs, strict=True)}
    monkeypatch.setattr(ranker, "embed_item_rows",
                        lambda rs: np.stack([by_id[r.id] for r in rs]).astype(np.float32))
    monkeypatch.setattr(ranker, "_vote_count", lambda: len(ex_ids))
    real_fresh = ranker._freshness_penalty
    monkeypatch.setattr(ranker, "_freshness_penalty", lambda row: real_fresh(row, now=NOW))
    monkeypatch.setattr(ranker, "_research_quality_weight", lambda: 1.4)
    monkeypatch.setattr(
        votes, "knn_preference_scores",
        lambda rs, k=votes.KNN_PREFERENCE_K: votes._knn_scores(
            np.stack([by_id[r.id] for r in rs]), [r.id for r in rs], ex_ids, ex_vecs, gw, k))

    scored, features = ranker.score_items_with_features(rows, profile, downweight)
    topic = np.array([features[r.id]["topic_score"] for r, _ in scored], np.float32)
    pen = 0.8 * negative_interest_penalties(
        np.stack([by_id[r.id] for r, _ in scored]), neg_axes, topic, neg_weights, margin=0.0, strength=1.0)
    expected = sorted(
        ({"id": r.id, "topic": features[r.id]["topic_score"],
          "confidence": features[r.id]["confidence_score"],
          "preference": features[r.id]["preference_signal"],
          "score": max(0.0, float(s) - float(p))} for (r, s), p in zip(scored, pen, strict=True)),
        key=lambda e: (-e["score"], e["id"]))
    return {
        "now": NOW.isoformat(),
        "consts": {"Q": 1.4, "K": votes.KNN_PREFERENCE_K, "MIN_VOTES": votes.MIN_VOTES_FOR_LR,
                   "DOWNWEIGHT": ranker.DOWNWEIGHT_PENALTY, "RRF_K": ranker.RRF_K,
                   "NEG_W": 0.8, "NEG_MARGIN": 0.0, "PREFERENCE_WEIGHT": 0.5},
        "profile": profile.tolist(),
        "neg_axes": neg_axes.tolist(), "neg_weights": neg_weights.tolist(),
        "downweight": downweight, "signed_votes": len(ex_ids),
        "exemplars": [{"id": int(i), "vec": v.tolist(), "gw": float(w)}
                      for i, v, w in zip(ex_ids, ex_vecs, gw, strict=True)],
        "items": [{"id": r.id, "vec": by_id[r.id].tolist(), "text": ranker._item_text(r),
                   "facts": paper_facts(r)} for r in rows],
        "expected": expected,
    }


def test_python_scoring_matches_the_reader_golden_file(monkeypatch):
    data = _compute(monkeypatch)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.parent.mkdir(parents=True, exist_ok=True)
        GOLDEN.write_text(json.dumps(data, indent=1) + "\n")
    golden = json.loads(GOLDEN.read_text())
    assert [item["facts"] for item in golden["items"]] == [item["facts"] for item in data["items"]]
    assert [e["id"] for e in golden["expected"]] == [e["id"] for e in data["expected"]]
    for want, got in zip(golden["expected"], data["expected"], strict=True):
        for key in ("topic", "confidence", "preference", "score"):
            assert got[key] == pytest.approx(want[key], abs=1e-6), (want["id"], key)


def test_golden_file_exercises_every_scoring_branch(monkeypatch):
    data = _compute(monkeypatch)
    facts = [item["facts"] for item in data["items"]]
    buckets = {f["bucket"] for f in facts if f["section"] == "research"}
    assert {"published_journal", "bio_med_preprint", "unknown_journal"} <= buckets
    assert {"research", "industry", "world", "regulatory"} <= {f["section"] for f in facts}
    assert {"Review", "Perspective"} <= {f["label"] for f in facts}
    assert any(f["skip"] for f in facts) and any(f["preprint"] for f in facts)
    for section in ("research", "industry", "world", "regulatory"):
        assert any(f["novelty"] > 0 for f in facts if f["section"] == section), section
    assert any(f["promo"] > 0 for f in facts if f["section"] == "research")
    topic = {e["id"]: e["topic"] for e in data["expected"]}
    items = {item["id"]: item["facts"] for item in data["items"]}
    # A novel, highly relevant preprint is exempt from the preprint penalty.
    assert any(topic[i] >= 0.8 and f["novelty"] >= 0.5 and f["preprint"] for i, f in items.items()
               if i in topic)
    # A moderately relevant preprint takes the preprint penalty.
    assert any(0.5 < topic[i] < 0.76 and f["preprint"] for i, f in items.items() if i in topic)
    # An on-topic review or perspective in a strong journal gets no venue bonus.
    assert any(topic[i] > 0.7 and f["label"] in {"Review", "Perspective"}
               and f["bucket"] == "published_journal" for i, f in items.items() if i in topic)
    assert any(f["ctype"] in {"editorial", "commentary"} for f in facts)


def test_neighbours_of_one_grade_give_exactly_that_grade():
    """Same-grade neighbours are a true tie, not a float-noise ordering."""
    rng = np.random.default_rng(3)
    ex = rng.normal(size=(5, 16)).astype(np.float32)
    ex /= np.linalg.norm(ex, axis=1, keepdims=True)
    cand = rng.normal(size=(4, 16)).astype(np.float32)
    cand /= np.linalg.norm(cand, axis=1, keepdims=True)
    ids = np.arange(5)
    same = votes._knn_scores(cand, [None] * 4, ids, ex, np.full(5, 0.4, np.float32), 3)
    assert same[same != 0].tolist() == [np.float32(0.4)] * int((same != 0).sum())
    mixed = votes._knn_scores(cand, [None] * 4, ids, ex, np.array([1, 0.4, -0.8, 0.4, -0.2], np.float32), 5)
    assert len(set(mixed.tolist())) > 1
