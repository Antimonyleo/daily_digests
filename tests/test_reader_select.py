"""The website reader chooses the digest exactly like the brew.

reader/fixtures/select-golden.json holds randomized fictional days (pools,
settings, catch-up windows, reading amounts) and the picks the Python brew makes
from them: gates, section sizes, research balance, final cutoff and reading
amount. reader/select.test.mjs checks the JavaScript port against the same
file. Paper facts are stored once per fictional source; each day lists only
(source, score, topic, confidence, avoided-topic penalty, deadline). Regenerate
after an intended selection change with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
import random
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from dailydigest import pipeline
from dailydigest.config import Settings
from dailydigest.rank.paper_facts import paper_facts
from dailydigest.rank.ranker import pick_top_per_section
from dailydigest.store import ItemRow

GOLDEN = Path(__file__).resolve().parents[1] / "reader" / "fixtures" / "select-golden.json"
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
AS_OF = date(2026, 12, 10)
DAYS = 80
SECTIONS = ("research", "industry", "ai", "regulatory", "world", "opportunities", "events")

# (section, source, metadata, venue flag): fictional feeds covering every bucket.
SOURCES = [
    ("research", "Nature", {}, False),
    ("research", "Science", {}, False),
    ("research", "Cell", {}, False),
    ("research", "Advanced Materials", {}, False),
    ("research", "ACS Nano", {}, False),
    ("research", "Nature Communications", {}, False),
    ("research", "Nano Letters", {}, False),
    ("research", "bioRxiv", {}, False),
    ("research", "ChemRxiv", {}, False),
    ("research", "arXiv", {}, False),
    ("research", "medRxiv", {}, False),
    ("research", "OpenAlex (your topics)", {"venue": "Journal of Fictional Studies"}, False),
    ("research", "OpenAlex (your topics)", {"venue": "Coatings"}, False),
    ("research", "OpenAlex (your topics)", {}, False),
    ("research", "PubMed (your topics)", {"venue": "Fictional Reports"}, False),
    ("research", "Advanced Science", {}, "low"),
    ("research", "OpenAlex (your topics)", {"venue": "Fictional Frontiers Letters"}, "high"),
    ("research", "PLOS ONE", {}, False),
    ("research", "Scientific Reports", {}, False),
    ("industry", "Endpoints News", {}, False),
    ("industry", "GEN", {}, False),
    ("industry", "Fictional Biotech Wire", {}, False),
    ("world", "BBC News", {}, False),
    ("world", "Reuters", {}, False),
    ("regulatory", "FDA", {}, False),
    ("ai", "Import AI", {}, False),
    ("opportunities", "Grants.gov", {}, False),
    ("events", "Fictional Society", {"record_type": "meeting"}, False),
    ("events", "Fictional Society", {"record_type": "call"}, False),
]


def _row(item_id, source_index, deadline_days=None):
    section, source, meta, flag = SOURCES[source_index]
    meta = dict(meta)
    if deadline_days is not None:
        meta["deadline"] = (AS_OF + timedelta(days=deadline_days)).isoformat()
    row = ItemRow(id=item_id, section=section, source=source, external_id=f"sel-{item_id}",
                  url=f"https://example.org/sel/{item_id}", title=f"Fictional item {item_id}",
                  abstract="A fictional abstract.", authors="A. Writer",
                  published_at=NOW - timedelta(days=1), metadata_json=json.dumps(meta))
    if flag == "low":
        row.venue_low_impact = True
    if flag == "high":
        row.venue_high_impact = True
    return row


def _settings(rng):
    pick = rng.choice
    return {
        "top_research": pick([4, 8, 12, 20]), "top_industry": pick([0, 3, 6, 7, 9]),
        "top_world": pick([2, 3, 5]), "top_events": pick([2, 5, 8]),
        "top_opportunities": pick([0, 3, 5]), "min_research": pick([0, 3, 5]),
        "min_industry": pick([0, 3]), "max_preprint_research_frac": pick([0.0, 0.3, 0.55, 0.8]),
        "max_low_impact_research_frac": pick([0.0, 0.1, 0.25]),
        "low_impact_relevance_floor": pick([0.65, 0.72, 0.8]),
        "adaptive_section_sizes": pick([True, True, True, False]),
        "research_final_score_floor_frac": pick([0.0, 0.35, 0.6]),
        "research_final_score_min_keep": pick([0, 3, 5]),
        "max_research_backlog": pick([12, 30, 40]),
        "include_opportunities": pick([True, True, False]), "include_events": pick([True, True, False]),
    }


def _day(rng, day):
    # Each day favours a few sources, so caps, quotas and per-source limits bind.
    favoured = sorted(rng.sample(range(len(SOURCES)), rng.choice([2, 4, 6])))
    lift = set(rng.sample(range(len(SOURCES)), 3))
    items = []
    for _ in range(rng.randint(10, 160)):
        src = rng.choice(favoured) if rng.random() < 0.7 else rng.randrange(len(SOURCES))
        section = SOURCES[src][0]
        score = min(1.0, rng.random() * (0.6 if src not in lift else 1.0) + (0.3 if src in lift else 0.0))
        topic = rng.uniform(0.5, 0.92) if section in ("research", "opportunities", "events") else rng.uniform(0.2, 0.7)
        deadline = rng.randint(-2, 60) if section in ("opportunities", "events") and rng.random() < 0.85 else None
        items.append([src, round(score, 6), round(topic, 6), round(rng.uniform(0.25, 0.85), 6),
                      rng.choice([0.0, 0.0, 0.0, 0.04, 0.15]), deadline])
    # Topic priority reorders qualified research without changing scores.
    order = sorted(range(len(items)), key=lambda k: -(items[k][1] + (
        rng.uniform(0, 0.15) if SOURCES[items[k][0]][0] == "research" else 0.0)))
    return {"window": rng.choice([1, 1, 1, 2, 3, 4, 7, 10]), "mode": rng.choice(["full", "usual", "minimal"]),
            "settings": _settings(rng), "items": [items[k] for k in order], "first_id": 1000 * (day + 1)}


def _src(name, **meta):
    return next(i for i, (_sec, src, m, _f) in enumerate(SOURCES) if src == name and all(
        m.get(k) == v for k, v in meta.items()))


def _fixed_days():
    """Situations random days rarely reach, each pinning one rule."""
    rng = random.Random(7)
    bio, chem, nature, grants = _src("bioRxiv"), _src("ChemRxiv"), _src("Nature"), _src("Grants.gov")
    meeting, call = _src("Fictional Society", record_type="meeting"), _src("Fictional Society", record_type="call")
    base = {"include_opportunities": True, "include_events": True}
    flood = ([[bio, round(rng.uniform(0.7, 1.0), 6), 0.85, 0.5, 0.0, None] for _ in range(40)]
             + [[chem, 0.5 + 0.01 * k, 0.8, 0.5, 0.0, None] for k in range(3)]
             + [[_src("arXiv"), round(rng.uniform(0.5, 0.7), 6), 0.8, 0.5, 0.0, None] for _ in range(10)]
             + [[_src(name), round(rng.uniform(0.0, 0.4), 6), 0.8, 0.5, 0.0, None]
                for name in ("Nature", "Science")])
    small_flood = ([[bio, round(0.95 - 0.02 * k, 6), 0.85, 0.5, 0.0, None] for k in range(10)]
                   + [[chem, 0.6, 0.8, 0.5, 0.0, None], [chem, 0.58, 0.8, 0.5, 0.0, None]]
                   + [[nature, 0.45, 0.8, 0.5, 0.0, None]])
    one_journal = [[nature, round(0.9 - 0.05 * k, 6), 0.85, 0.5, 0.0, None] for k in range(6)]
    same_deadline = ([[grants, round(rng.random(), 6), 0.8, 0.5, 0.0, 10] for _ in range(5)]
                     + [[meeting if k % 2 else call, round(rng.random(), 6), 0.8, 0.5, 0.0, 10] for k in range(8)]
                     + [[nature, 0.9, 0.85, 0.5, 0.0, None]])
    days = [
        ("catch-up preprint flood", 7, "full", {**base, "top_research": 20, "max_research_backlog": 40}, flood),
        ("one journal, five slots", 1, "full", {**base, "top_research": 5}, one_journal),
        ("small digest, one preprint server floods", 1, "full", {**base, "top_research": 4}, small_flood),
        ("deadlines on the same day", 1, "usual", {**base, "top_opportunities": 5, "top_events": 8},
         same_deadline),
    ]
    out = []
    for n, (name, window, mode, settings, items) in enumerate(days):
        items = sorted(items, key=lambda item: -item[1])
        out.append({"name": name, "window": window, "mode": mode, "settings": settings,
                    "items": items, "first_id": 900000 + 1000 * n})
    return out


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
    }


def _picks(monkeypatch, day):
    s = Settings(_env_file=None, **day["settings"])
    monkeypatch.setattr(pipeline, "get_settings", lambda: s)
    scored, features = [], {}
    for offset, (src, score, topic, confidence, negative, deadline) in enumerate(day["items"]):
        row = _row(day["first_id"] + offset, src, deadline)
        scored.append((row, score))
        features[row.id] = {"topic_score": topic, "confidence_score": confidence,
                            "negative_interest_penalty": negative}
    pickable = pipeline._filter_off_topic(scored, features)
    caps = pipeline._dynamic_section_caps(
        pickable, features, pipeline._research_ceiling_for_window(day["window"], settings=s), settings=s)
    picked = pick_top_per_section(pickable, caps, catch_up=day["window"] > 2,
                                  score_features=features, settings=s)
    picked = pipeline._restore_research_order(picked, pickable)
    picked = pipeline.apply_reading_mode(picked, day["mode"], as_of_date=AS_OF, preserve_research_order=True)
    return _js_settings(s), caps, [row.id for row, _ in picked]


def _compute(monkeypatch):
    rng = random.Random(20261214)
    days = []
    for day in [_day(rng, n) for n in range(DAYS)] + _fixed_days():
        day["js_settings"], day["caps"], day["picks"] = _picks(monkeypatch, day)
        del day["settings"]
        days.append(day)
    sources = [{"section": sec, "source": src, "meta": meta, "facts": paper_facts(_row(1, i))}
               for i, (sec, src, meta, _flag) in enumerate(SOURCES)]
    return {"as_of": AS_OF.isoformat(), "sources": sources, "days": days}


def test_python_selection_matches_the_reader_golden_file(monkeypatch):
    data = _compute(monkeypatch)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    golden = json.loads(GOLDEN.read_text())
    assert golden["sources"] == data["sources"]
    for n, (want, got) in enumerate(zip(golden["days"], data["days"], strict=True)):
        assert got["caps"] == want["caps"], n
        assert got["picks"] == want["picks"], n


def test_golden_days_cover_the_selection_rules(monkeypatch):
    data = _compute(monkeypatch)
    facts = [s["facts"] for s in data["sources"]]
    picked_kinds = set()
    for day in data["days"]:
        by_id = {day["first_id"] + k: item for k, item in enumerate(day["items"])}
        for item_id in day["picks"]:
            f = facts[by_id[item_id][0]]
            picked_kinds |= {f["bucket"] or data["sources"][by_id[item_id][0]]["section"]}
    assert {"published_journal", "bio_med_preprint", "preprint_other", "arxiv_other",
            "unknown_journal", "low_impact_journal", "industry", "events", "opportunities"} <= picked_kinds
    assert {day["mode"] for day in data["days"]} == {"full", "usual", "minimal"}
    assert any(day["window"] > 2 for day in data["days"])
    assert any(f["unlisted"] for f in facts) and any(f["low_impact"] for f in facts)
    fixed = {day["name"]: day for day in data["days"] if "name" in day}
    flood = fixed["catch-up preprint flood"]
    flood_sources = [flood["items"][i - flood["first_id"]][0] for i in flood["picks"]]
    # Catching up, preprints may take three quarters of a 40-paper section.
    assert sum(src in {_src("bioRxiv"), _src("ChemRxiv"), _src("arXiv")} for src in flood_sources) == 30
    # One slot of a small preprint quota stays open for a second server.
    small = fixed["small digest, one preprint server floods"]
    small_sources = [small["items"][i - small["first_id"]][0] for i in small["picks"]]
    assert sorted(small_sources) == sorted([_src("Nature"), _src("bioRxiv"), _src("bioRxiv"), _src("ChemRxiv")])
    # The source cap leaves two Nature papers; the three-paper minimum adds one.
    assert len(fixed["one journal, five slots"]["picks"]) == 3
