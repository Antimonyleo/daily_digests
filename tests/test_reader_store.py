"""The website reader imports the old site's reading desk as the brew read it,
and hands the desktop app a database the app reads the same way.

A fictional old-site desk is written with the app's own store (store.py
schema): papers, ratings with reason chips, digests with two brew runs, viewed
impressions, an e-mailed digest, known, saved, tracked and pinned papers,
cached vectors, profile.yaml, ui_prefs.json and .env. Its tables are dumped
to reader/fixtures/store-import.json together with what the app reads from
them at a fixed time: the latest ratings, which papers count as shown, the
pins the next brew evaluates, topic-coverage dates and identity keys.
reader/store.test.mjs imports the dump through a fake SQL reader and checks
the history brewDigest receives against that. Here, the same import runs in
node, its "bring over to the app" rows go into a real SQLite file, and the
app's own readers must see the original desk again.

The real sql.js path (loading it and reading/writing a file with it) is not
exercised: node tests have no sql.js. Regenerate the fixture with
DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest
import yaml

from tests.reader_golden import assert_matches_golden

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "store-import.json"
NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
TODAY = NOW.date().isoformat()
DIM = 384
TABLES = ["items", "votes", "feedback_events", "vote_reasons", "digests", "digest_items", "digest_item_features",
          "impressions", "email_digest_items", "known_items", "bookmarks", "interested_items", "carryover_items",
          "item_embeddings", "tea_deck_days"]


class _Meta(type):
    def __instancecheck__(cls, obj):
        return isinstance(obj, datetime)


class _Frozen(datetime, metaclass=_Meta):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)


def _freeze(monkeypatch):
    from dailydigest import store
    from dailydigest.rank import near_dup

    from dailydigest import web

    monkeypatch.setattr(store, "datetime", _Frozen)
    monkeypatch.setattr(near_dup, "datetime", _Frozen)
    monkeypatch.setattr(web, "_digest_id", lambda: TODAY)


def item_key(source, external_id):
    return hashlib.sha256(f"{source}\n{external_id}".encode()).hexdigest()[:20]


def _utc(value):
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


# (source, section, external_id, url, title, abstract, published days ago, metadata)
PAPERS = [
    ("Nature", "research", "nat-1", "https://www.nature.com/articles/s41586-026-01234-5?utm_source=rss#main",
     "Lipid nanoparticle mRNA delivery to the lung", "Inhaled lipid nanoparticles deliver mRNA.", 1, {}),
    ("arXiv q-bio.BM", "research", "2612.01234v2", "https://arxiv.org/abs/2612.01234v2",
     "Protein binder design with diffusion", "A generative model proposes binders.", 2, {}),
    ("bioRxiv", "research", "10.1101/2026.12.01.000123", "https://www.biorxiv.org/content/10.1101/2026.12.01.000123v1",
     "DNA origami enzyme cascades", "Origami scaffolds place enzyme pairs.", 3,
     {"doi": "10.1101/2026.12.01.000123", "published_doi": "https://doi.org/10.1038/S41565-026-0001-X"}),
    ("PubMed (your topics)", "research", "41234567", "https://pubmed.ncbi.nlm.nih.gov/41234567/",
     "Colloidal self-assembly of patchy particles (Adv. Mater. 12/2026)", "Patchy colloids self-assemble.", 4,
     {"venue": "Advanced Materials"}),
    ("Gamma Letters", "research", "gl-5", "https://Gamma.example/a/5;jsessionid=XYZ?b=2&a=1&utm_medium=x&fbclid=q",
     "Erratum: binder figure legends", "Correction to figure legends of the binder paper.", 5, {}),
    ("PLOS ONE", "research", "plos-6", "https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0300001",
     "Tumor oncology screening at scale", "A cancer screening cohort.", 6, {}),
    ("Biz Wire", "industry", "biz-7", "https://biz.example/news/caf%C3%A9-funding/?utm_campaign=z",
     "Company funding round for lipid carriers", "A company raised funding.", 1, {}),
    ("World Desk", "world", "world-8", "https://world.example/a/8", "Crypto token news this week",
     "Coverage of bitcoin token prices.", 2, {}),
    ("Grants.gov", "opportunities", "grant-9", "https://grants.example/view?id=9",
     "Nanomedicine research grant", "Funding for nanomedicine.", None,
     {"official_id": "rfa-ca-26-001", "deadline": "2027-01-15"}),
    ("Fictional Society", "events", "event-10", "https://society.example/meetings",
     "Annual Colloids Meeting", "The society's annual meeting.", None,
     {"record_type": "event", "event_start": "2027-03-02"}),
    ("Nature", "research", "nat-11", "https://doi.org/10.1038/s41586-026-09999-9",
     "Protein enzyme coatings for nanoparticles", "Designed enzymes stabilise surfaces.", 8, {}),
    ("Advanced Materials", "research", "am-12", "https://onlinelibrary.wiley.com/doi/full/10.1002/adma.202600001",
     "Soft colloidal crystals", "Programmable soft crystals.", 12, {}),
    ("Nature", "research", "nat-13", "https://www.nature.com/articles/s41586-026-07777-7",
     "An older rated paper", "Rated long ago.", 90, {}),
    ("Gamma Letters", "research", "gl-14", "https://gamma.example/a/14", "Unrelated pool paper",
     "Never shown or rated.", 1, {}),
]
FACET = "protein binder design"


def _vector(text):
    seed = int(hashlib.sha256(text.encode()).hexdigest()[:8], 16)
    vec = np.random.default_rng(seed).standard_normal(DIM).astype(np.float32)
    return vec / np.linalg.norm(vec)


def build_old_desk(monkeypatch):
    """Write the fictional desk through the app's store; returns item ids by external id."""
    from dailydigest import store
    from dailydigest.rank.embedding_cache import _serialize, _text_hash, item_text
    from dailydigest.rank import embed
    from dailydigest.rank.source_quality import source_bucket
    from dailydigest.store import (
        BookmarkRow, CarryoverItemRow, DigestItemFeatureRow, DigestItemRow, DigestRow, EmailDigestItemRow,
        FeedbackEventRow, ImpressionRow, InterestedItemRow, ItemEmbeddingRow, ItemRow, KnownItemRow,
        TeaDeckDayRow, VoteReasonRow, VoteRow,
    )

    monkeypatch.setattr(embed, "_resolved_backend_name", lambda: "browser-onnx")
    model = embed.active_embedding_signature()
    store.init_db()
    ago = lambda days, hours=0: NOW - timedelta(days=days, hours=hours)  # noqa: E731
    ids = {}
    with store.session_scope() as s:
        for n, (source, section, ext, url, title, abstract, days, metadata) in enumerate(PAPERS):
            row = ItemRow(source=source, section=section, external_id=ext, url=url, title=title, abstract=abstract,
                          authors="Ada Byron", published_at=None if days is None else ago(days),
                          fetched_at=ago(days or 3, 2), metadata_json=json.dumps(metadata),
                          summary="A cached summary." if n == 0 else "")
            s.add(row)
            s.flush()
            ids[ext] = row.id
        i = ids.__getitem__
        # Ratings, oldest first; one paper re-rated (feedback log keeps both).
        ratings = [("nat-13", 1, 100, ago(80)), ("nat-1", 1, 70, ago(1, 1)), ("2612.01234v2", -1, 10, ago(1, 2)),
                   ("plos-6", -1, 25, ago(5)), ("biz-7", 0, 40, ago(1, 3)), ("world-8", -1, 10, ago(1, 3)),
                   ("gl-5", 0, 40, ago(4))]
        for ext, value, grade, when in ratings:
            s.add(VoteRow(item_id=i(ext), value=value, grade=grade, created_at=when))
            s.add(FeedbackEventRow(item_id=i(ext), value=value, grade=grade, recorded_at=when))
        s.add(FeedbackEventRow(item_id=i("nat-1"), value=-1, grade=10, recorded_at=ago(2)))
        for ext, reasons in [("plos-6", ["off_topic"]), ("biz-7", ["access_friction"]), ("world-8", ["promotional"]),
                             ("gl-5", ["low_quality", "duplicate"])]:
            s.add(VoteReasonRow(item_id=i(ext), reasons_json=json.dumps(reasons)))
        # Digests: yesterday (brewed twice), six days ago, and forty days ago.
        days = {"y": 1, "w": 6, "t": 10, "old": 40}
        digests = {name: ago(n).date().isoformat() for name, n in days.items()}
        for name, count in (("y", 4), ("w", 2), ("t", 1), ("old", 1)):
            s.add(DigestRow(id=digests[name], created_at=ago(days[name]), item_count=count))
        slates = {"y": ["nat-1", "2612.01234v2", "biz-7", "grant-9"], "w": ["10.1101/2026.12.01.000123", "world-8"],
                  "t": ["plos-6"], "old": ["nat-13"]}
        prefix = {"research": "R", "industry": "I", "world": "W", "opportunities": "F"}
        rows = {r.external_id: r for r in s.query(ItemRow)}
        for name, slate in slates.items():
            counters = {}
            for ext in slate:
                section = next(p[1] for p in PAPERS if p[2] == ext)
                counters[section] = counters.get(section, 0) + 1
                label = f"{prefix[section]}{counters[section]}"
                s.add(DigestItemRow(digest_id=digests[name], item_id=i(ext), item_label=label, score=0.7,
                                    created_at=ago(days[name])))
                s.add(DigestItemFeatureRow(digest_id=digests[name], item_id=i(ext), item_label=label, final_score=0.7,
                                           features_json=json.dumps({"source_bucket": source_bucket(rows[ext]),
                                                                     "contribution_claims": []})))
        # Yesterday's first run showed (and the reader viewed) a paper the rebrew dropped.
        first, latest = ago(1), ago(1) + timedelta(hours=1)
        s.add(ImpressionRow(run_id="run-y1", digest_id=digests["y"], item_id=i("am-12"), section="research",
                            position=0, final_score=0.6, selected=True, viewed=True, primary_facet="colloidal self-assembly",
                            primary_facet_score=0.9, topic_score=0.8, created_at=first))
        for pos, ext in enumerate(slates["y"]):
            section = next(p[1] for p in PAPERS if p[2] == ext)
            s.add(ImpressionRow(run_id="run-y2", digest_id=digests["y"], item_id=i(ext), section=section, position=pos,
                                final_score=0.7, selected=True, viewed=True,
                                primary_facet=FACET if ext == "2612.01234v2" else "Lipid Nanoparticle mRNA delivery"
                                if ext == "nat-1" else "", primary_facet_score=0.8 if section == "research" else None,
                                topic_score=0.75, created_at=latest))
        s.add(ImpressionRow(run_id="run-y2", digest_id=digests["y"], item_id=i("gl-14"), section="research",
                            position=9, final_score=0.4, selected=False, viewed=False, primary_facet="",
                            primary_facet_score=None, topic_score=0.3, created_at=latest))
        for pos, ext in enumerate(slates["w"]):
            s.add(ImpressionRow(run_id="run-w", digest_id=digests["w"], item_id=i(ext), section="research", position=pos,
                                final_score=0.7, selected=True, viewed=ext != "world-8",
                                primary_facet="dna origami scaffolds", primary_facet_score=0.7, topic_score=0.7,
                                created_at=ago(6)))
        s.add(EmailDigestItemRow(run_id="mail-1", item_label="R3", digest_id=digests["w"], item_id=i("nat-11"),
                                 sent_at=ago(5)))
        s.add(KnownItemRow(item_id=i("grant-9"), created_at=ago(1)))
        s.add(BookmarkRow(item_id=i("am-12"), created_at=ago(3)))
        s.add(BookmarkRow(item_id=i("nat-13"), created_at=ago(70)))
        s.add(InterestedItemRow(item_id=i("event-10"), created_at=ago(2)))
        s.add(InterestedItemRow(item_id=i("grant-9"), created_at=ago(1)))
        # Pip's ledger: two days' decks share a card, which keeps its later day.
        s.add(TeaDeckDayRow(day=ago(2).date().isoformat(), notes_json=json.dumps(["Lab joke — one", "Tiny fact — two"])))
        s.add(TeaDeckDayRow(day=ago(1).date().isoformat(), notes_json=json.dumps(["Lab joke — one", "From your brew — ünï"])))
        s.add(CarryoverItemRow(item_id=i("nat-11"), pinned_digest_id=digests["y"], created_at=ago(1)))
        s.add(CarryoverItemRow(item_id=i("am-12"), pinned_digest_id=TODAY, created_at=ago(0, 1)))
        # Vectors: current, another backend's, and one for an old text.
        rows = {r.external_id: r for r in s.query(ItemRow)}
        for ext in ("nat-1", "2612.01234v2", "nat-13", "world-8", "gl-14"):
            text = item_text(rows[ext])
            s.add(ItemEmbeddingRow(item_id=i(ext), model=model, text_hash=_text_hash(text), dim=DIM,
                                   vector=_serialize(_vector(text))))
        s.add(ItemEmbeddingRow(item_id=i("plos-6"), model=model.replace("BAAI", "Other"), text_hash=_text_hash(item_text(rows["plos-6"])),
                               dim=DIM, vector=_serialize(_vector("x"))))
        s.add(ItemEmbeddingRow(item_id=i("biz-7"), model=model, text_hash=_text_hash("an earlier text"), dim=DIM,
                               vector=_serialize(_vector("y"))))
    return ids, model, digests


def dump_tables(path):
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    out = {}
    for table in TABLES:
        rows = []
        for row in connection.execute(f"SELECT * FROM {table} ORDER BY rowid"):
            rows.append({k: ({"$base64": base64.b64encode(v).decode()} if isinstance(v, bytes) else v)
                         for k, v in dict(row).items()})
        out[table] = rows
    connection.close()
    return out


def what_the_app_reads(ids, digests):
    """The app's own view of the desk at NOW, for a brew of TODAY."""
    from dailydigest import store
    from dailydigest.dedupe import candidate_identity_keys
    from dailydigest.rank.near_dup import _recently_shown_rows
    from dailydigest.rank.source_quality import content_type, source_bucket
    from dailydigest.votes import _latest_vote_values, _reasons_in

    with store.session_scope() as s:
        rows = {r.id: r for r in s.query(store.ItemRow)}
        reasons = _reasons_in(s)
        votes = {r.item_id: r for r in s.query(store.VoteRow)}
        for r in [*rows.values(), *votes.values()]:
            s.expunge(r)
    key = {i: item_key(r.source, r.external_id) for i, r in rows.items()}
    identity = {i: [k for k in candidate_identity_keys(r) if not k.startswith("title_day:")] for i, r in rows.items()}
    latest = _latest_vote_values()
    everything = list(rows.values())
    hidden_shown = {key[r.id] for r in everything} - {key[r.id] for r in store.exclude_previously_shown(
        everything, exclude_digest_id=TODAY)}
    from dailydigest import web
    from dailydigest.opportunities import opportunity_display
    from dailydigest.store import item_metadata

    tracked = []
    for view in web._tracked_items(None):
        view = dict(view)
        view["key"] = key[view.pop("id")]
        view.pop("calendar_url")
        tracked.append(view)
    facts = {key[i]: opportunity_display(item_metadata(r), None, r.section or "") for i, r in rows.items()
             if r.section in ("opportunities", "events")}
    return {
        "tea_last_shown": store.tea_note_last_shown(),
        "tracked": tracked,
        "tracked_facts": facts,
        "votes": {key[i]: {"value": value, "grade": votes[i].grade, "reasons": reasons.get(str(i), []),
                           "at": _utc(votes[i].created_at), "seq": i,
                           "record": {"source": rows[i].source, "bucket": source_bucket(rows[i]),
                                      "facts": {"ctype": content_type(rows[i])}, "identity": identity[i]}}
                  for i, value in latest.items()},
        "hidden_as_shown": sorted(hidden_shown),
        "recent_shown": {str(days): sorted({key[r.id] for r in _recently_shown_rows(days, set(), TODAY)})
                         for days in (7, 14)},
        "known": sorted([key[i], identity[i]] for i in store.known_item_ids(rows)),
        "carryover": [key[r.id] for r in store.carryover_item_rows(exclude_digest_id=TODAY)],
        "facet_history": {k: v.isoformat() for k, v in store.recent_viewed_facet_dates(
            before_digest_id=TODAY, days=7, min_primary_facet_score=0.65).items()},
        "saved": sorted(key[i] for i in store.bookmarked_item_ids(rows)),
        "interested": sorted(key[i] for i in store.interested_item_ids(rows)),
        "identity": {key[i]: identity[i] for i in rows},
        "bucket": {key[i]: source_bucket(r) for i, r in rows.items()},
        "ctype": {key[i]: content_type(r) for i, r in rows.items()},
        "digests": {d: [[key[di.item_id], di.item_label] for di in s2] for d, s2 in _digest_items(store).items()},
    }


def _digest_items(store):
    with store.session_scope() as s:
        out = {}
        for di in s.query(store.DigestItemRow).order_by(store.DigestItemRow.id):
            out.setdefault(di.digest_id, []).append(di)
            s.expunge(di)
        return out


PROFILE = {
    "name": "Dr. Ada O'Neil",
    "bio": "I design lipid nanoparticle carriers for mRNA delivery to the lung. I also build DNA origami "
           "scaffolds for enzymes: cascades, #channels and more.",
    "keywords": ["lipid nanoparticle mRNA delivery", "protein binder design", "yes", "10.5", "café", "a: b",
                 "- dash", "quote'single", "emoji \U0001F600", ""],
    "context_keywords": ["biotech company funding"],
    "authors_of_interest": ["Grace Hopper"],
    "interest_weights": {"protein binder design": 1.5, "colloids": 2},
    "negative_interests": {"tumor oncology cancer": 1.0, "crypto token": 0.8},
    "topic_priorities": {"protein binder design": 1.0},
    "canonical_facets": {"RNA nano": {"aliases": ["siRNA", "mRNA"], "priority": 0.8,
                                      "description": "Delivery of nucleic acids with a long description that must "
                                                     "wrap past the eighty column limit of the dumper"}},
    "notes": "line one\nline two\n",
    "empty": [], "none": None, "flag": True, "nested": [{"a": 1, "b": [1, 2]}, [3, 4]],
}


OPPORTUNITIES_YAML = yaml.safe_dump({
    "career_stage": "postdoc", "institution_type": "university", "country": "Germany", "applicant_role": "PI",
    "opportunity_types": ["grant", "fellowship", "grant"], "event_types": "conference, workshop", "event_regions": None,
    "minimum_lead_days": "14", "requires_travel_support": "yes", "unknown_key": 1}, sort_keys=False)
OPPORTUNITY_CASES = [
    "career_stage: postdoc\n",
    "",
    "- a list\n",
    "career_stage: ' postdoc '\ninstitution_type: university\ncountry: DE\napplicant_role: PI\n",
    "career_stage: x\ninstitution_type: university\ncountry: DE\napplicant_role: PI\n",
    "career_stage: postdoc\ninstitution_type: university\ncountry: DE\napplicant_role: PI\nminimum_lead_days: 400\n",
    "career_stage: postdoc\ninstitution_type: university\ncountry: DE\napplicant_role: PI\nminimum_lead_days: true\n"
    "requires_travel_support: 0\nevent_formats:\n- online\n- ' hybrid '\n- ''\n- online\nopportunity_types: 5\n",
    "career_stage: postdoc\ninstitution_type: university\ncountry: DE\napplicant_role: PI\nrequires_travel_support: maybe\n",
    "career_stage: postdoc\ninstitution_type: university\ncountry: DE\napplicant_role: PI\nminimum_lead_days: '7.0'\n"
    "description: A fictional lab.\ncitizenship_or_residency: EU\nevent_regions:\n- Europe\n- null\n",
]


def _opportunity_profile(text):
    """What opportunities.load_opportunity_profile reads from the file, or None where it refuses."""
    from dailydigest.opportunities import OpportunityProfile

    data = yaml.safe_load(text) or {}
    if not isinstance(data, dict):
        return None
    try:
        return OpportunityProfile(**data).model_dump()
    except Exception:  # noqa: BLE001 - the app refuses the profile
        return None


def yaml_cases():
    """yaml.safe_dump outputs the JS reader must read as PyYAML does."""
    rng = np.random.default_rng(5)
    words = ["lipid", "nanoparticle", "yes", "no", "null", "1.5", "a:b", "x: y", "#tag", "it's", '"quoted"',
             "café", "naïve", "\U0001F9EC", "tab\there", "new\nline", "  lead", "trail ", "-", "- item", "{x}", "[y]",
             "~", "0", "0x1F", "2026-12-10", "%", "@at", "`tick`", "!bang", "&anchor", "*star"]
    cases = [PROFILE]
    for _ in range(25):
        value = {}
        for k in range(int(rng.integers(1, 6))):
            kind = int(rng.integers(0, 4))
            text = " ".join(rng.choice(words, size=int(rng.integers(1, 30))))
            if kind == 0:
                value[f"k{k} {rng.choice(words)}"] = text
            elif kind == 1:
                value[f"list{k}"] = [" ".join(rng.choice(words, size=int(rng.integers(1, 8)))) for _ in range(3)]
            elif kind == 2:
                value[f"map{k}"] = {str(rng.choice(words)): float(rng.integers(0, 100)) / 10 for _ in range(3)}
            else:
                value[f"n{k}"] = int(rng.integers(-5, 5))
        cases.append(value)
    out = []
    for case in cases:
        for unicode in (False, True):
            text = yaml.safe_dump(case, sort_keys=False, allow_unicode=unicode)
            assert yaml.safe_load(text) == case
            out.append([text, case])
    return out


def generate(monkeypatch, tmp_path):
    from dailydigest import store
    from dailydigest.rank.paper_facts import paper_facts
    from dailydigest.rank.source_quality import source_bucket
    from dailydigest.dedupe import candidate_identity_keys

    _freeze(monkeypatch)
    ids, model, digests = build_old_desk(monkeypatch)
    expected = what_the_app_reads(ids, digests)
    store._ENGINE.dispose()
    tables = dump_tables(os.environ["DB_PATH"])
    # Today's feed lists one rated paper: its record is exact, not rebuilt.
    with store.session_scope() as s:
        row = s.query(store.ItemRow).filter_by(external_id="nat-1").one()
        feed_item = {"key": item_key(row.source, row.external_id), "section": row.section, "source": row.source,
                     "title": row.title, "abstract": row.abstract, "authors": row.authors, "url": row.url,
                     "published_at": _utc(row.published_at), "window_date": _utc(row.published_at),
                     "first_seen": _utc(row.fetched_at), "metadata": json.loads(row.metadata_json),
                     "facts": paper_facts(row), "bucket": source_bucket(row), "quality_ok": True,
                     "identity": [k for k in candidate_identity_keys(row) if not k.startswith("title_day:")],
                     "rep_score": 0.5, "seq": 1, "vector": [0, 3]}
    env = ('LLM_BACKEND="api"\nLLM_MODEL="gpt-4o-mini"\nLLM_API_KEY="sk-test-not-real"\nINCLUDE_WORLD="false"\n'
           'TOP_RESEARCH="9"\nMIN_TOPIC_RELEVANCE="0.7"\nUSER_TZ="Europe/Berlin"\nZOTERO_API_KEY="zot-test"\n')
    files = {"data/profile.yaml": yaml.safe_dump(PROFILE, sort_keys=False),
             "data/ui_prefs.json": json.dumps({"theme": "dark", "density": "compact"}),
             "data/opportunities.yaml": OPPORTUNITIES_YAML, ".env": env,
             "data/vote_reasons.json": json.dumps({str(ids["world-8"]): ["off_topic"], str(ids["nat-13"]): []})}
    vectors = {item_key(r[0], r[2]): None for r in PAPERS}
    for entry in tables["item_embeddings"]:
        external = next(ext for ext, i in ids.items() if i == entry["item_id"])
        source = next(p[0] for p in PAPERS if p[2] == external)
        vectors[item_key(source, external)] = entry
    return {
        "now": NOW.isoformat(), "digest_id": TODAY, "vector_model": model,
        "files": files, "tables": tables, "feed_items": [feed_item],
        "expected": {**expected, "profile": PROFILE, "opportunity_profile": _opportunity_profile(OPPORTUNITIES_YAML),
                     "vectors": sorted(item_key(p[0], p[2]) for p in PAPERS if p[2] in ("nat-1", "2612.01234v2", "nat-13", "world-8"))},
        "yaml_cases": yaml_cases(),
        "opportunity_cases": [[text, _opportunity_profile(text)] for text in OPPORTUNITY_CASES],
    }


def _comparable(value):
    return json.loads(json.dumps(value, sort_keys=True))


def test_reader_store_import_golden(monkeypatch, tmp_path):
    golden = generate(monkeypatch, tmp_path)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        GOLDEN.write_text(json.dumps(golden, sort_keys=True, separators=(",", ":")) + "\n")
    assert_matches_golden(golden, json.loads(GOLDEN.read_text()))


def test_fixture_covers_the_hard_cases():
    golden = json.loads(GOLDEN.read_text())
    expected = golden["expected"]
    identity = [k for keys in expected["identity"].values() for k in keys]
    for prefix in ("doi:", "pmid:", "arxiv:", "url:", "opportunity:", "event:"):
        assert any(k.startswith(prefix) for k in identity), prefix
    assert any("@" in k for k in identity if k.startswith("url:")), "an event's start date keeps meetings apart"
    assert expected["carryover"] and len(golden["tables"]["carryover_items"]) > len(expected["carryover"])
    assert expected["facet_history"], "viewed latest-run facets"
    assert set(expected["recent_shown"]["14"]) > set(expected["recent_shown"]["7"])
    assert any(v["reasons"] for v in expected["votes"].values())


APP_DDL_TABLES = {"tea_deck_days", "items", "votes", "feedback_events", "vote_reasons", "bookmarks", "known_items", "interested_items",
                  "carryover_items", "digests", "digest_items", "digest_item_features", "impressions",
                  "email_digest_items"}


def _node(script):
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run([node, "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True,
                            timeout=120, check=False)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_bring_over_schema_is_the_apps(tmp_path):
    from dailydigest import store

    store.init_db()
    store._ENGINE.dispose()
    connection = sqlite3.connect(os.environ["DB_PATH"])
    app = {sql for (sql,) in connection.execute(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name IN (%s)" % ",".join("?" * len(APP_DDL_TABLES)),
        sorted(APP_DDL_TABLES))}
    connection.close()
    ours = set(_node("import('./reader/backup.mjs').then((m) => console.log(JSON.stringify(m.APP_SCHEMA)))"))
    assert ours == app


BRING_OVER = """
import { readFileSync } from 'node:fs';
import { openStore, memoryAdapter } from './reader/store.mjs';
import { importOldSnapshot, rowsDatabase, OLD_SNAPSHOT_FORMAT } from './reader/import-old.mjs';
import { exportForApp } from './reader/backup.mjs';
const golden = JSON.parse(readFileSync('reader/fixtures/store-import.json', 'utf8'));
const files = Object.fromEntries(Object.entries({ ...golden.files, 'data/digest.db': 'SQLite format 3' })
  .map(([name, text]) => [name, Buffer.from(text).toString('base64')]));
const store = openStore(memoryAdapter());
await importOldSnapshot(store, JSON.stringify({ format: OLD_SNAPSHOT_FORMAT, files }), {
  openDatabase: () => rowsDatabase(golden.tables),
  feedItems: golden.feed_items, now: Date.parse(golden.now), vectorModels: [golden.vector_model] });
let statements;
const { snapshot } = await exportForApp(store, { createDatabase: async (s) => { statements = s; return new Uint8Array([1]); } });
console.log(JSON.stringify({ statements, files: Object.keys(JSON.parse(snapshot).files),
  profile: Buffer.from(JSON.parse(snapshot).files['data/profile.yaml'], 'base64').toString() }));
"""


def test_bring_over_reads_back_as_the_same_desk(monkeypatch, tmp_path):
    """The app opens the reader's database and sees the desk the old site had."""
    from dailydigest import config, store

    golden = json.loads(GOLDEN.read_text())
    out = _node(BRING_OVER)
    assert sorted(out["files"]) == ["data/digest.db", "data/opportunities.yaml", "data/profile.yaml", "data/ui_prefs.json"]
    assert yaml.safe_load(out["profile"]) == golden["expected"]["profile"]
    path = tmp_path / "brought.db"
    connection = sqlite3.connect(path)
    for sql, params in out["statements"]:
        connection.execute(sql, params)
    connection.commit()
    connection.close()
    store._ENGINE and store._ENGINE.dispose()
    monkeypatch.setenv("DB_PATH", str(path))
    config.get_settings.cache_clear()
    store._reset_init_for_testing()
    _freeze(monkeypatch)
    store.init_db()
    ids = {}
    with store.session_scope() as s:
        for row in s.query(store.ItemRow):
            ids[row.external_id] = row.id
    seen = what_the_app_reads(ids, None)
    expected = golden["expected"]
    for name in ("hidden_as_shown", "recent_shown", "known", "carryover", "facet_history", "saved", "interested",
                 "identity", "digests", "tea_last_shown", "tracked", "tracked_facts"):
        want = expected[name]
        if name == "identity":
            want = {k: v for k, v in want.items() if k in seen["identity"]}
        assert _comparable(seen[name]) == _comparable(want), name
    # Ratings: the same values, grades, times and reasons. The reader keeps
    # reasons from the old vote_reasons.json the app had not yet folded in.
    got = {k: {f: v[f] for f in ("value", "grade", "at")} for k, v in seen["votes"].items()}
    assert got == {k: {f: v[f] for f in ("value", "grade", "at")} for k, v in expected["votes"].items()}
    for k, v in expected["votes"].items():
        assert set(v["reasons"]) <= set(seen["votes"][k]["reasons"])
    # Papers nobody rated, saved or saw stay behind.
    assert "gl-14" not in ids


REAL_SQLJS = """
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import { sqlJsOpenDatabase, readOldTables, SQLJS } from './reader/import-old.mjs';
import { sqlJsCreateDatabase } from './reader/backup.mjs';
// The page adds a <script> tag; here the same file runs as a classic script
// (in node, sql.js reaches for require and __dirname; a browser never does).
globalThis.require = createRequire(import.meta.url);
globalThis.__dirname = process.cwd();
const document = { createElement: () => ({}), head: { append(script) {
  const path = new URL(script.src).pathname;
  if (script.integrity !== SQLJS.scriptIntegrity) throw new Error('script loaded without its pin');
  vm.runInThisContext(readFileSync(path, 'utf8'), { filename: path });
  script.onload();
} } };
const fetcher = async (url) => { const b = readFileSync(new URL(url).pathname);
  return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; };
const options = { base: new URL('file://' + process.cwd() + '/reader/').href, document, fetcher, crypto: webcrypto };
const db = await sqlJsOpenDatabase(readFileSync(process.env.OLD_DB), options);
const tables = readOldTables(db);
db.close();
const bytes = await sqlJsCreateDatabase([['CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB, s TEXT)', []],
  ['INSERT INTO t (v, s) VALUES (?, ?)', [new Uint8Array([1, 2, 255]), 'ü']]], options);
const out = JSON.stringify(tables, (k, v) => v instanceof Uint8Array ? { $base64: Buffer.from(v).toString('base64') } : v);
console.log(JSON.stringify({ tables: JSON.parse(out), created: Buffer.from(bytes).toString('base64') }));
"""


def test_real_sqljs_reads_the_old_desk_and_writes_the_apps(monkeypatch, tmp_path):
    """The vendored, pinned sql.js reads every table as sqlite3 does."""
    generate(monkeypatch, tmp_path)
    expected = dump_tables(os.environ["DB_PATH"])
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    result = subprocess.run([node, "--input-type=module", "-e", REAL_SQLJS], cwd=ROOT, capture_output=True,
                            text=True, timeout=120, check=False, env={**os.environ, "OLD_DB": os.environ["DB_PATH"]})
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout)
    assert out["tables"] == expected
    created = tmp_path / "created.db"
    created.write_bytes(base64.b64decode(out["created"]))
    connection = sqlite3.connect(created)
    assert connection.execute("SELECT v, s FROM t").fetchall() == [(bytes([1, 2, 255]), "ü")]
    connection.close()


WAL_SQLJS = REAL_SQLJS.split("const db = await sqlJsOpenDatabase")[0].replace(
    "import { sqlJsOpenDatabase, readOldTables, SQLJS } from './reader/import-old.mjs';",
    "import { sqlJsOpenDatabase, readOldTables, SQLJS, applyWal } from './reader/import-old.mjs';") + """
const out = {};
for (const name of process.env.PAIRS.split(',')) {
  const db = await sqlJsOpenDatabase(applyWal(readFileSync(name + '/digest.db'), readFileSync(name + '/digest.db-wal')), options);
  out[name] = JSON.parse(JSON.stringify(readOldTables(db),
    (k, v) => v instanceof Uint8Array ? { $base64: Buffer.from(v).toString('base64') } : v));
  db.close();
}
console.log(JSON.stringify(out));
"""


def _recovered(pair: Path) -> dict:
    """What SQLite itself reads from a database and its WAL (on a copy)."""
    copy = pair.parent / (pair.name + "-sqlite")
    shutil.copytree(pair, copy)
    return dump_tables(copy / "digest.db")


def test_old_desk_changes_still_in_the_wal_come_over(monkeypatch, tmp_path):
    """The old site's snapshot carries digest.db-wal; its newest commits live only there."""
    generate(monkeypatch, tmp_path)
    source = Path(os.environ["DB_PATH"])
    live = tmp_path / "live"
    live.mkdir()
    shutil.copy(source, live / "digest.db")
    connection = sqlite3.connect(live / "digest.db", isolation_level=None)
    assert connection.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    connection.execute("PRAGMA wal_autocheckpoint=0")
    first = connection.execute("SELECT min(id) FROM items").fetchone()[0]
    connection.execute("UPDATE items SET title = title || ' (changed in the WAL)'")
    connection.execute("DELETE FROM bookmarks")
    # Grow the file past its old size: pages that exist only in the WAL.
    connection.execute("UPDATE items SET abstract = abstract || ? WHERE id = ?", ("x" * 50_000, first))
    connection.execute("DELETE FROM known_items")
    pairs = {}
    for name, cut in (("whole", 0), ("torn", 100)):
        pair = tmp_path / name
        pair.mkdir()
        shutil.copy(live / "digest.db", pair / "digest.db")
        wal = (live / "digest.db-wal").read_bytes()
        (pair / "digest.db-wal").write_bytes(wal[:len(wal) - cut] if cut else wal)
        pairs[name] = pair
    connection.close()
    # The database file alone (on its own copy: opening a pair checkpoints it).
    alone = tmp_path / "alone"
    alone.mkdir()
    shutil.copy(pairs["whole"] / "digest.db", alone / "digest.db")
    plain = dump_tables(alone / "digest.db")
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    result = subprocess.run([node, "--input-type=module", "-e", WAL_SQLJS], cwd=ROOT, capture_output=True, text=True,
                            timeout=120, check=False,
                            env={**os.environ, "PAIRS": ",".join(str(p) for p in pairs.values())})
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout)
    whole, torn = (_recovered(pairs[name]) for name in ("whole", "torn"))
    assert out[str(pairs["whole"])] == whole
    assert whole != plain and not whole["bookmarks"] and plain["bookmarks"]
    assert all(row["title"].endswith("(changed in the WAL)") for row in whole["items"])
    # A torn last frame loses only the transaction it belonged to, as in SQLite.
    assert out[str(pairs["torn"])] == torn
    assert torn["bookmarks"] == [] and torn["known_items"], "the last commit (known_items) is the torn one"


# ---------------------------------------------------------------------------
# Tracked deadlines and calendar files (reader/ics.mjs)
# ---------------------------------------------------------------------------

DEADLINES_GOLDEN = ROOT / "reader" / "fixtures" / "deadlines-golden.json"
LONG_ABSTRACT = ("Line one; with, commas\\and a backslash\r\nline two\rline three\nline four. " + "\U0001F9EC" * 3
                 + " Funding for fictional nanomedicine. " * 40)
# (section, external_id, title, url, abstract, metadata)
DEADLINE_ITEMS = [
    ("opportunities", "dl-grant", "Fictional nanomedicine grant", "https://grants.example/1", LONG_ABSTRACT,
     {"deadline": "2027-01-15", "deadlines": [{"date": "2026-12-01"}, {"date": "2027-02-01"}, {"date": None}, "bad",
                                             {"date": "2027-01-15"}],
      "amount_min": 50000, "amount_max": 250000, "currency": "usd", "status": "open"}),
    ("events", "dl-event", "Fictional Colloids Meeting", "https://society.example/m", "A meeting.",
     {"record_type": "event", "event_start": "2027-03-02", "event_end": "2027-03-05", "deadline": "2027-02-01",
      "location": "Fictional City"}),
    ("events", "dl-past", "Past fictional workshop", "https://society.example/p", "", {"event_start": "2026-11-01"}),
    ("events", "dl-span", "Fictional winter school", "javascript:alert(1)", "School; with, punctuation",
     {"record_type": "event", "event_start": "2026-12-30", "event_end": "2027-01-02"}),
    ("opportunities", "dl-call", "", "https://calls.example/c", "", {"record_type": "call", "expires": "2027-05-01"}),
    ("opportunities", "dl-recurring", "Recurring fictional fellowship", "https://calls.example/r", "",
     {"status": "recurring", "amount_max": 1000, "currency": "EUR"}),
    ("opportunities", "dl-impossible", "Impossible date call", "https://calls.example/i", "", {"deadline": "2027-02-30"}),
    ("opportunities", "dl-timed", "Timed deadline call", "https://calls.example/t", "",
     {"deadline": "2027-01-20T17:00:00Z", "amount_min": 7, "currency": "JPY"}),
    ("opportunities", "dl-basic", "Basic-format date call", "https://calls.example/b", "", {"deadline": "20270301"}),
    ("events", "dl-same", "Same-day fictional seminar", "https://society.example/s", "",
     {"record_type": "event", "event_start": "2027-04-09", "event_end": "2027-04-09", "deadline": "2027-04-01"}),
    ("research", "dl-paper", "Not an opportunity", "https://example.org/x", "", {"deadline": "2027-01-01"}),
]
DEADLINE_TODAYS = ["2026-12-10", "2027-01-20", "2027-06-01"]


def test_reader_deadlines_golden(monkeypatch):
    from fastapi import HTTPException

    from dailydigest import store, web
    from dailydigest.opportunities import opportunity_display
    from dailydigest.store import InterestedItemRow, ItemRow, item_metadata

    _freeze(monkeypatch)
    monkeypatch.setattr(web, "datetime", _Frozen)
    monkeypatch.setattr(web, "_require_local_origin", lambda request: None)
    store.init_db()
    ids = {}
    with store.session_scope() as s:
        for n, (section, ext, title, url, abstract, metadata) in enumerate(DEADLINE_ITEMS):
            row = ItemRow(source="Fictional Board (recent)", section=section, external_id=ext, url=url, title=title,
                          abstract=abstract, metadata_json=json.dumps(metadata), fetched_at=NOW)
            s.add(row)
            s.flush()
            ids[ext] = row.id
            if section != "research":
                s.add(InterestedItemRow(item_id=row.id, created_at=NOW - timedelta(minutes=50 - n)))
    records, calendars = [], []
    with store.session_scope() as s:
        rows = {r.external_id: r for r in s.query(ItemRow)}
        for section, ext, *_ in DEADLINE_ITEMS:
            row = rows[ext]
            record = {"key": item_key(row.source, ext), "source": row.source, "section": section, "title": row.title,
                      "url": row.url, "abstract": row.abstract, "metadata": item_metadata(row)}
            facts = opportunity_display(item_metadata(row), None, section) if section != "research" else None
            records.append({"record": record, "facts": facts, "at": _utc(NOW - timedelta(minutes=50 - len(records))),
                            "id": row.id,
                            "tracked_date": {today: web._tracked_date(facts, facts["kind"] == "event", item_metadata(row),
                                                                     date.fromisoformat(today))
                                             for today in DEADLINE_TODAYS} if facts else None,
                            "spans": [web._friendly_span(facts["event_dates"], None),
                                      web._friendly_span(facts["event_dates"], date(2026, 12, 10))] if facts else None})
    for _section, ext, *_ in DEADLINE_ITEMS:
        try:
            response = web.calendar_item(None, ids[ext])
            calendars.append({"key": ext, "id": ids[ext], "text": response.body.decode(),
                              "disposition": response.headers["content-disposition"]})
        except HTTPException as exc:
            calendars.append({"key": ext, "id": ids[ext], "error": exc.detail})
    views = {}
    for today in DEADLINE_TODAYS:
        monkeypatch.setattr(web, "_digest_id", lambda today=today: today)
        on_page = [{"entries": [{"id": ids["dl-event"]}]}]
        views[today] = {"tracked": web._tracked_items(None),
                        "coming": web._tracked_deadlines(on_page, date.fromisoformat(today)),
                        "coming_two": web._tracked_deadlines(on_page, date.fromisoformat(today), limit=2)}
    spans = {text: [web._friendly_span(text, None), web._friendly_span(text, date(2026, 12, 10))]
             for text in ["2026-11-03–2026-11-05", "2026-11-30–2026-12-02", "2026-12-30–2027-01-02", "2027-02-30–2027-03-01",
                          "2026-12-10", "2027-12-10", "late spring", "", "2026-11-03 – 2026-11-05"]}
    golden = {"now": NOW.isoformat(), "items": records, "calendars": calendars, "views": views, "spans": spans,
              "id_to_key": {str(ids[ext]): item_key("Fictional Board (recent)", ext) for _s, ext, *_ in DEADLINE_ITEMS}}
    golden = json.loads(json.dumps(golden))
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        DEADLINES_GOLDEN.write_text(json.dumps(golden, ensure_ascii=False, separators=(",", ":")) + "\n")
    assert golden == json.loads(DEADLINES_GOLDEN.read_text())
    calendar_texts = [c["text"] for c in golden["calendars"] if "text" in c]
    assert any("\\;" in t and "\\," in t and "\\n" in t and "\\\\" in t for t in calendar_texts)
    assert any(c.get("error") == "this item has no usable date" for c in golden["calendars"])
    assert {v["date_word"] for v in golden["views"]["2026-12-10"]["tracked"]} >= {"Closes", "Deadline", "Starts"}


def test_node_replays_the_deadlines_golden():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run([node, "--test", "--test-isolation=none", "reader/ics.test.mjs"], cwd=ROOT, capture_output=True,
                            text=True, timeout=120, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
