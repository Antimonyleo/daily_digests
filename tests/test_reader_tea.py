"""Pip's tea break in the website reader draws the decks the app draws.

reader/tea.mjs ports tea_break.py and tea_live.py. This writes what the app
produces for fictional inputs to reader/fixtures/tea-golden.json, and
reader/tea.test.mjs replays the same inputs:

* the bank rotation helpers (_daily_pick, _shuffle, _least_recently_shown,
  _compose_deck) and the date-derived fallback deck;
* generated_jokes over many days, with and without exclusions;
* brew_observations for digests with a full funnel, an older funnel, no
  funnel and nothing at all, read from a real app database;
* corpus_observations over research papers fetched in two windows, with the
  topics _watched_topics reads from a profile;
* daily_tea_deck over three weeks of reading days, recording decks in the
  app's own tea_deck_days table, including a deck composed before the brew
  and replaced once the brew lands, a reload, a refresh and a preview.

Regenerate with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "tea-golden.json"
NOW = datetime(2026, 12, 15, 9, 30, tzinfo=UTC)
DAYS = ["2026-12-15", "2026-12-16", "2027-01-01", "2024-02-29", "2001-01-01"]


class _FrozenDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)


def _pure():
    from dailydigest import tea_break as t
    from dailydigest import tea_live as live

    sample = [*t._TEA_FACTS[:4], *t._TEA_JOKES[:5], "From your brew — a card"]
    last_shown = {note: f"2026-12-{10 + i % 5:02d}" for i, note in enumerate(t._TEA_JOKES[:60])}
    last_shown.update({note: "2026-12-01" for note in t._TEA_FACTS[:20]})
    out = {"days": []}
    for day_text in DAYS:
        day = date.fromisoformat(day_text)
        jokes = t._daily_pick(t._TEA_JOKES, t.DAILY_JOKES, day, "joke")
        facts = t._daily_pick(t._TEA_FACTS, t.DAILY_FACTS, day, "fact")
        out["days"].append({
            "day": day_text,
            "jokes": jokes, "facts": facts,
            "shuffle": t._shuffle(sample, day, "joke-order"),
            "compose": list(t._compose_deck(jokes, facts, day)),
            "compose_short": list(t._compose_deck(jokes[:3], facts[:2], day)),
        })
    out["least_recently_shown"] = {
        "last_shown": last_shown,
        "jokes": t._least_recently_shown(t._TEA_JOKES, 12, last_shown, "joke"),
        "facts": t._least_recently_shown(t._TEA_FACTS, 5, last_shown, "fact"),
        "none": t._least_recently_shown(t._TEA_FACTS, 0, last_shown, "fact"),
    }
    generated = []
    start = date(2026, 1, 1)
    for offset in range(0, 400, 7):
        day = start + timedelta(days=offset)
        generated.append({"day": day.isoformat(), "count": 2, "exclude": [], "jokes": live.generated_jokes(2, day)})
    day = date(2026, 12, 15)
    first = live.generated_jokes(30, day)
    generated.append({"day": day.isoformat(), "count": 30, "exclude": [], "jokes": first})
    generated.append({"day": day.isoformat(), "count": 4, "exclude": first[:3], "jokes": live.generated_jokes(4, day, set(first[:3]))})
    generated.append({"day": day.isoformat(), "count": 0, "exclude": [], "jokes": live.generated_jokes(0, day)})
    out["generated"] = generated
    return out


def _brew(monkeypatch):
    """brew_observations for four digests in a real app database."""
    from dailydigest import store, tea_live
    from dailydigest.store import DigestAuditRow, DigestItemRow, DigestRow, ItemRow, VoteRow

    monkeypatch.setattr(tea_live, "datetime", _FrozenDateTime)
    store.init_db()
    ago = lambda days, hours=0: (NOW - timedelta(days=days, hours=hours)).replace(tzinfo=None)  # noqa: E731
    scenarios = {
        "2026-12-15": {
            "funnel": {"window_days": 4, "recent_items": 900, "recent_research_items": 1234, "after_cross_source_dedupe": 400,
                       "after_cross_day_near_dup": 388, "cross_day_near_dup_drops": [{"max_similarity": 0.9149}, {"max_similarity": 0.61}],
                       "after_quality_gate": 350, "quality_gate_drops": [{"id": 1}]},
            "missed": [{"source": "Science", "score": 0.6123}, {"source": "Nature Chemistry", "score": 0.7125},
                       {"source": "Cell", "score": 0.7125}],
            "slate": [("R1", "Nature", 3, 5), ("R2", "Nature", 1, 0), ("I1", "Biz Wire", 0, 2), ("R3", "Cell Reports", None, 0)],
        },
        "2026-12-14": {
            "funnel": {"window_days": 1, "recent_items": 10, "cross_day_near_dup_drops": [{"max_similarity": 0.125}],
                       "quality_gate_drops": [{"id": 1}, {"id": 2}, {"id": 3}]},
            "missed": [],
            "slate": [("R1", "bioRxiv", 0, 20), ("R2", "arXiv", 1, 0), ("R3", "PubMed", 2, 0), ("R4", "Nature", 0, 3)],
        },
        "2026-12-13": {"funnel": None, "missed": [], "slate": [("R1", "Nature", None, 0), ("F1", "Grants.gov", None, 0)]},
        "2026-12-12": {"funnel": None, "missed": [], "slate": []},
    }
    out = []
    with store.session_scope() as s:
        n = 0
        for digest_id, spec in scenarios.items():
            s.add(DigestRow(id=digest_id, created_at=ago(0), item_count=len(spec["slate"])))
            if spec["funnel"] is not None:
                s.add(DigestAuditRow(digest_id=digest_id, audit_type="candidate_funnel", payload_json=json.dumps(spec["funnel"])))
            for miss in spec["missed"]:
                s.add(DigestAuditRow(digest_id=digest_id, audit_type="missed_top_journals", payload_json=json.dumps(miss)))
            for label, source, days, hours in spec["slate"]:
                n += 1
                section = "research" if label.startswith("R") else "industry" if label.startswith("I") else "opportunities"
                row = ItemRow(source=source, section=section, external_id=f"tea-{n}", url=f"https://example.org/{n}",
                              title=f"Paper {n}", published_at=None if days is None else ago(days, hours), fetched_at=ago(0))
                s.add(row)
                s.flush()
                s.add(DigestItemRow(digest_id=digest_id, item_id=row.id, item_label=label, score=0.5))
        s.flush()
        for row, value in zip(s.query(ItemRow).order_by(ItemRow.id).limit(3), (1, -1, 0), strict=True):
            s.add(VoteRow(item_id=row.id, value=value, grade=50))
    with store.session_scope() as s:
        votes = s.query(VoteRow).count()
        for digest_id, spec in scenarios.items():
            rows = s.query(DigestItemRow).filter(DigestItemRow.digest_id == digest_id).order_by(DigestItemRow.id).all()
            research = []
            for di in rows:
                if di.item_label.startswith("R"):
                    item = s.get(ItemRow, di.item_id)
                    research.append({"source": item.source,
                                     "published_at": item.published_at.replace(tzinfo=UTC).isoformat() if item.published_at else None})
            out.append({"digest_id": digest_id,
                        "input": {"funnel": spec["funnel"], "slate": len(rows), "research": research,
                                  "missed": spec["missed"], "voteTotal": votes},
                        "expected": tea_live.brew_observations(digest_id)})
    return out


TOPIC_PROFILE = {"bio": "A fictional reader.", "keywords": ["ignored when facets exist"],
                 "canonical_facets": {"RNA nano": {"aliases": ["siRNA", "mRNA", "RNA-nano"]},
                                      "Protein design": {"aliases": ["binder design", "de novo protein"]},
                                      "DNA origami": {"aliases": []},
                                      "Colloids": {"aliases": ["colloidal"]},
                                      "Ünïcode topic": {"aliases": ["Straße"]}}}
KEYWORD_PROFILE = {"bio": "A fictional reader.", "keywords": ["lipid nanoparticle", "protein binder design", "", "Self-Assembly"]}


def _corpus(monkeypatch, tmp_path):
    from dailydigest import config, store, tea_live
    from dailydigest.config import Profile
    from dailydigest.store import ItemRow

    monkeypatch.setattr(tea_live, "datetime", _FrozenDateTime)
    store.init_db()
    long_title = ("A very long title about colloidal crystals that keeps going and going with many many words "
                  "so that Pip has to count them all")
    titles_now = (["siRNA delivery with lipids", "mRNA vaccine particles", "RNA-nano carriers in vivo", "RNA nano scaffolds",
                   "Binder design at scale", "De novo protein switches", "DNA origami boxes", "Colloidal glass",
                   "Straße der Ünïcode topic", long_title, "Unrelated paper"])
    titles_before = ["siRNA one", "mRNA two", "RNA nano three", "RNA nano four", "RNA nano five", "RNA nano six", "siRNA again", "mRNA again",
                     "Binder design old", "de novo protein old", "binder design again"]
    sources_now = ["Nature", "Nature", "Nature", "Cell", "Cell", "bioRxiv", "bioRxiv", "bioRxiv", "Science", "PNAS", "Nature"]
    cases = []

    def items(rows):
        with store.session_scope() as s:
            s.query(ItemRow).delete()
            for n, (source, section, title, hours) in enumerate(rows):
                s.add(ItemRow(source=source, section=section, external_id=f"c-{n}", url=f"https://example.org/c{n}",
                              title=title, fetched_at=(NOW - timedelta(hours=hours)).replace(tzinfo=None)))
        return [{"section": section, "source": source, "title": title,
                 "first_seen": (NOW - timedelta(hours=hours)).isoformat()} for source, section, title, hours in rows]

    full = ([(src, "research", t, 2 + 8 * i) for i, (src, t) in enumerate(zip(sources_now, titles_now, strict=True))]
            + [("Nature", "research", t, 100 + 2 * i) for i, t in enumerate(titles_before)]
            + [("Biz Wire", "industry", "RNA nano company news", 5), ("Nature", "research", "Future paper", -5),
               ("Nature", "research", "Ancient paper", 400)])
    for name, profile, rows, kwargs in [
        ("facets", TOPIC_PROFILE, full, {}),
        ("keywords", KEYWORD_PROFILE, [("Gamma", "research", "Lipid nanoparticle protein binder design", 1),
                                       ("Delta", "research", "self assembly of lipid nanoparticle", 3),
                                       ("Gamma", "research", "SELF-ASSEMBLY rules", 4)], {}),
        ("truncated", TOPIC_PROFILE, full, {"limit": 6}),
        ("window", TOPIC_PROFILE, full, {"window_days": 2}),
        ("empty", TOPIC_PROFILE, [("Nature", "research", "Old", 200)], {}),
    ]:
        feed = items(rows)
        monkeypatch.setattr(config, "load_profile", lambda profile=profile: Profile(**profile))
        topics = tea_live._watched_topics()
        cases.append({"name": name, "profile": profile, "topics": [[label, list(p)] for label, p in topics], "items": feed,
                      "window_days": kwargs.get("window_days", 4), "limit": kwargs.get("limit", 6000),
                      "expected": tea_live.corpus_observations(**kwargs)})
    return cases


BREW = {"a": ["From your brew — first brew card", "From your brew — second brew card", "From your brew — third brew card"],
        "b": ["From your brew — first brew card", "From your brew — a new card"]}
CORPUS = ["From the feed — one", "From the feed — two", "From the feed — three"]


def _sequence(monkeypatch):
    """Three weeks of reading days through the app's own deck and ledger."""
    from dailydigest import store, tea_break, tea_live

    store.init_db()
    current = {"brew": [], "corpus": []}
    monkeypatch.setattr(tea_live, "brew_observations", lambda digest_id: list(current["brew"]))
    monkeypatch.setattr(tea_live, "corpus_observations", lambda: list(current["corpus"]))
    steps = [("2026-12-15", [], CORPUS, False, True), ("2026-12-15", [], CORPUS, False, True),
             ("2026-12-15", BREW["a"], CORPUS, False, True), ("2026-12-15", BREW["a"], [], False, True),
             ("2026-12-15", BREW["b"], CORPUS, True, True), ("2026-12-16", [], [], False, False),
             ("2026-12-16", [], CORPUS[:1], False, True)]
    day = date(2026, 12, 17)
    for n in range(18):
        steps.append(((day + timedelta(days=n)).isoformat(), BREW["a"] if n % 3 else [], CORPUS if n % 2 else [], n % 5 == 4, True))
    out = []
    for day_text, brew, corpus, refresh, record in steps:
        current.update(brew=brew, corpus=corpus)
        deck = tea_break.daily_tea_deck(date.fromisoformat(day_text), refresh=refresh, record=record)
        out.append({"day": day_text, "brew": brew, "corpus": corpus, "refresh": refresh, "record": record, "deck": list(deck)})
    days = sorted({step[0] for step in steps})
    return {"steps": out, "last_shown": store.tea_note_last_shown(),
            "decks": {d: store.tea_deck_for_day(d) for d in days if store.tea_deck_for_day(d) is not None}}


def _fallback(monkeypatch):
    from dailydigest import store, tea_break

    def broken(*args, **kwargs):
        raise RuntimeError("store unavailable")

    monkeypatch.setattr(store, "tea_deck_for_day", broken)
    return {d: list(tea_break.daily_tea_deck(date.fromisoformat(d))) for d in DAYS}


def generate(monkeypatch, tmp_path):
    return {"now": NOW.isoformat(), "pure": _pure(), "brew": _brew(monkeypatch), "corpus": _corpus(monkeypatch, tmp_path),
            "sequence": _sequence(monkeypatch), "fallback": _fallback(monkeypatch)}


def test_reader_tea_golden(monkeypatch, tmp_path):
    golden = generate(monkeypatch, tmp_path)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        GOLDEN.write_text(json.dumps(golden, ensure_ascii=False, separators=(",", ":")) + "\n")
    assert golden == json.loads(GOLDEN.read_text())


def test_golden_covers_every_card_kind():
    golden = json.loads(GOLDEN.read_text())
    brew = [card for case in golden["brew"] for card in case["expected"]]
    for phrase in ("Pip considered", "near-copy", "shown the door", "nearest miss", "different sources", "supplied",
                   "went online", "graded"):
        assert any(phrase in card for card in brew), phrase
    assert any(case["expected"] == [] for case in golden["brew"])
    corpus = [card for case in golden["corpus"] for card in case["expected"]]
    for phrase in ("shows up", "Mentions of", "alone posted", "exactly one paper", "longest title", "In a sample", "title sample"):
        assert any(phrase in card for card in corpus), phrase
    steps = golden["sequence"]["steps"]
    assert steps[0]["deck"] == steps[1]["deck"] and steps[2]["deck"] != steps[1]["deck"], "a pre-brew deck is replaced once"
    assert any(not step["record"] for step in steps)


def test_node_replays_the_golden():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run([node, "--test", "--test-isolation=none", "reader/tea.test.mjs"], cwd=ROOT, capture_output=True,
                            text=True, timeout=120, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
