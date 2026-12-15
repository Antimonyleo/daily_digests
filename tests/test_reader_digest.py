"""End to end: the website reader's digest equals the brew's.

A fictional public snapshot goes through the daily feed build
(browser/reader_feed.py) and, separately, through the brew itself
(pipeline.run_all) with the clock fixed, the network blocked and the same
vectors. Three readers are recorded: a first visit, a return the next day with
ratings, reason chips, a shown digest, known papers and a pin, and the same
reader back after six days. reader/digest.test.mjs replays them in JavaScript.
Regenerate with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import base64
import datetime as datetime_module
import hashlib
import importlib.util
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
import yaml

from tests.reader_golden import assert_matches_golden

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "digest-golden.json"
NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
DIM = 384

spec = importlib.util.spec_from_file_location("reader_feed_for_digest", ROOT / "browser" / "reader_feed.py")
reader_feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader_feed)

# ---- Vectors: topic words plus seeded noise, rounded as the shared file is --

TOPICS = {
    "lipid": ("lipid", "nanoparticle", "mrna"),
    "protein": ("protein", "enzyme", "binder"),
    "origami": ("dna", "origami", "nucleic"),
    "colloid": ("colloid", "colloidal", "self-assembly"),
    "oncology": ("tumor", "cancer", "oncology"),
    "industry": ("company", "funding", "deal"),
    "crypto": ("crypto", "bitcoin", "token"),
}
_basis = np.linalg.qr(np.random.default_rng(7).standard_normal((DIM, len(TOPICS) + 1)))[0].T
AXES = dict(zip([*TOPICS, "general"], _basis, strict=True))


def fake_embed(text: str) -> np.ndarray:
    words = text.casefold().replace(".", " ").replace(",", " ").split()
    vec = 0.6 * AXES["general"]
    for topic, triggers in TOPICS.items():
        vec = vec + sum(words.count(word) for word in triggers) * AXES[topic]
    twin = next((word for word in words if word.startswith("[twin-")), None)
    seed = int(hashlib.sha256((twin or text).encode()).hexdigest()[:8], 16)
    vec = vec + 0.45 * np.random.default_rng(seed).standard_normal(DIM) / np.sqrt(DIM) * 4
    vec = vec / np.linalg.norm(vec)
    return vec.astype("<f2").astype(np.float32)


# ---- A fictional snapshot ---------------------------------------------------

JOURNALS = [("Nature", "https://alpha.example/rss"), ("Advanced Materials", "https://beta.example/rss"),
            ("Gamma Letters", "https://gamma.example/rss")]
LISTINGS = [("arXiv cs.LG", "cs.LG"), ("arXiv q-bio.BM", "q-bio.BM")]
NEWS = [("industry", "Biz Wire", "https://biz.example/rss"), ("world", "World Desk", "https://world.example/rss"),
        ("ai", "AI Notes", "https://ai.example/rss"), ("regulatory", "Agency News", "https://agency.example/rss")]
TOPIC_WORDS = {topic: words for topic, words in TOPICS.items()}
SHARED_TITLE = "Colloidal self-assembly of patchy particles into programmable soft crystals"
VERSION_TITLE = "Designed protein binders that assemble lipid nanoparticle coronas in serum conditions"
REVIEW_TITLE = "Protein binder design for enzyme cascades on lipid nanoparticle carriers: a review"
PAIR_TITLE = "Lipid nanoparticle carriers that deliver mrna to programmable lipid targets"


def _sources_yaml(path: Path) -> None:
    research = [{"name": name, "kind": "rss", "url": url} for name, url in JOURNALS]
    research += [{"name": name, "kind": "arxiv", "category": category} for name, category in LISTINGS]
    config = {"research": research}
    for section, name, url in NEWS:
        config.setdefault(section, []).append({"name": name, "kind": "rss", "url": url})
    path.write_text(yaml.safe_dump(config, sort_keys=False))


def _item(source, section, n, title, abstract, when, *, authors="Ada Byron; Carl Gauss", doi=None, url=None,
          metadata=None):
    metadata = {**({"doi": doi} if doi else {}), **(metadata or {})}
    slug = "".join(ch for ch in source.lower() if ch.isalnum())
    return {"source": source, "section": section, "external_id": f"{slug}-{n}",
            "url": url or f"https://{source.split()[0].lower()}.example/a/{n}", "title": title,
            "abstract": abstract, "authors": authors,
            "published_at": when.isoformat() if when else None, "metadata": metadata,
            "score": None, "digest_id": None}


def _topic_text(rng, topics):
    words = [rng.choice(TOPIC_WORDS[t]) for t in topics for _ in range(int(rng.integers(1, 3)))]
    return " ".join(words)


def build_snapshot():
    rng = np.random.default_rng(20261214)
    fetched = (NOW - timedelta(hours=2)).isoformat()
    sources = {}
    topics = list(TOPICS)
    weights = np.array([4, 4, 3, 3, 2, 1, 1], dtype=float)
    weights /= weights.sum()

    def research_text(n):
        chosen = list(rng.choice(topics, size=int(rng.integers(1, 3)), replace=False, p=weights))
        title = f"Study {n} of {_topic_text(rng, chosen)} in model systems"
        abstract = f"We report {_topic_text(rng, chosen)} results for {_topic_text(rng, chosen)} with careful controls."
        return title, abstract

    for j, (name, url) in enumerate(JOURNALS):
        items = []
        for n in range(16):
            title, abstract = research_text(f"{j}-{n}")
            when = (NOW - timedelta(days=int(rng.integers(0, 13)))).replace(hour=0, minute=0)
            items.append(_item(name, "research", n, title, abstract, when, doi=f"10.5555/{j}.{n}"))
        sources[name] = {"kind": "rss", "section": "research", "url": url, "category": None,
                         "days": 21, "fetched_at": fetched, "status": "ok", "items": items}
    nature, advmat, gamma = (sources[name]["items"] for name, _ in JOURNALS)
    day = (NOW - timedelta(days=1)).replace(hour=0, minute=0)
    # The same paper listed by two journals' feeds on one day (same-day title copy).
    advmat.append(_item("Advanced Materials", "research", 90, SHARED_TITLE,
                        "Patchy colloid self-assembly yields soft crystals with programmable symmetry.", day,
                        authors="Mira Kovacs; Ada Byron"))
    gamma.append(_item("Gamma Letters", "research", 90, SHARED_TITLE,
                       "Patchy colloidal self-assembly gives programmable soft crystals.", day,
                       authors="Mira Kovacs; Ada Byron"))
    # One DOI in two feeds: copies of one record.
    gamma.append(_item("Gamma Letters", "research", 91, "Lipid nanoparticle mRNA delivery to the lung epithelium",
                       "Inhaled lipid nanoparticle carriers deliver mrna to lung cells.", day, doi="10.5555/0.3"))
    # Journal version of an arXiv preprint (same distinctive title and authors).
    nature.append(_item("Nature", "research", 92, VERSION_TITLE,
                        "Final version: binder coatings tune protein adsorption on lipid carriers.",
                        (NOW - timedelta(hours=20)), authors="Lin Wei; Ada Byron"))
    # Near-identical texts under different titles in two journals.
    nature.append(_item("Nature", "research", 93, "Enzyme cascades on DNA origami scaffolds",
                        "Origami placement of enzyme pairs [twin-1] boosts flux.", day - timedelta(days=2)))
    advmat.append(_item("Advanced Materials", "research", 93, "DNA origami scaffolds host enzyme cascades",
                        "Scaffolded enzyme pairs on origami [twin-1] raise flux with protein binder caps.", day))
    # Quality gate: a thin abstract, an erratum, a short title, an editorial.
    gamma.append(_item("Gamma Letters", "research", 94, "Lipid nanoparticle stability in long storage", "Short.", day))
    gamma.append(_item("Gamma Letters", "research", 95, "Erratum: protein binder design in serum",
                       "Correction to the figure legends of the protein binder article.", day))
    gamma.append(_item("Gamma Letters", "research", 96, "Origami", "DNA origami folding at scale with nucleic acid staples.", day))
    nature.append(_item("Nature", "research", 97, "Editorial: the year in protein design",
                        "An editorial on protein design and enzyme engineering this year.", day))
    # A watched author.
    gamma.append(_item("Gamma Letters", "research", 98, "Colloidal gels from soft particles under shear",
                       "Soft colloid networks under shear flow show self-assembly memory.", day,
                       authors="Grace Hopper; Ada Byron"))
    # What a card shows beside the paper: a review with a graphical abstract, an
    # abstract found through a publisher page, an open manuscript, and a linked
    # News & Views (which is not a candidate of its own).
    advmat.append(_item("Advanced Materials", "research", 80, REVIEW_TITLE,
                        "We review lipid nanoparticle mrna delivery: lipid nanoparticle carriers, mrna lipid screens "
                        "and protein binder design on lipid nanoparticle carriers.", day, doi="10.5555/1.80",
                        authors="Lin Wei; Grace Hopper", metadata={
                            "publication_types": ["Review"],
                            "abstract_source": {"name": "publisher page", "host": "www.beta.example"},
                            "article_figure": {"url": "https://beta.example/figures/80.png",
                                               "kind": "graphical_abstract", "alt": "Binder corona schematic"},
                            "best_oa_location": {"is_oa": True, "version": "acceptedVersion",
                                                 "landing_page_url": "https://europepmc.example/articles/PMC80"}}))
    nature.append(_item("Nature", "research", 81, "News & Views: binders that tame the protein corona",
                        "Lipid nanoparticle carriers reach new targets, as a new journal paper shows.",
                        day, doi="10.5555/0.81", metadata={"publication_types": ["News & Views"],
                                                           "companion_of_doi": "10.5555/1.83"}))
    # A strong journal's paper known only by its title.
    nature.append(_item("Nature", "research", 82, "Lipid nanoparticle mrna delivery: lipid nanoparticle carriers for mrna",
                        "", day, metadata={"abstract_missing": {"reason": "blocked", "host": "www.alpha.example"}}))
    # A journal version (and its open copy, which is the preprint) of a preprint
    # inside every reader's window: one card, "Preprint version on …".
    advmat.append(_item("Advanced Materials", "research", 83, PAIR_TITLE,
                        "Journal version: lipid nanoparticle mrna delivery with lipid nanoparticle carriers and mrna "
                        "lipid screens.", day,
                        doi="10.5555/1.83", authors="Ines Duarte; Ada Byron", metadata={
                            "abstract_source": {"name": "OpenAlex"},
                            "best_oa_location": {"is_oa": True, "version": "submittedVersion",
                                                 "landing_page_url": "https://arxiv.org/abs/2612.83838"}}))
    # A paper eight days old, pinned "for tomorrow" by the returning reader.
    nature.append(_item("Nature", "research", 99, "Protein enzyme design for nanoparticle coatings",
                        "Designed enzyme coatings stabilise lipid nanoparticle surfaces.", NOW - timedelta(days=8)))

    for index, (name, category) in enumerate(LISTINGS):
        items = []
        for n in range(30):
            title, abstract = research_text(f"x{index}-{n}")
            when = NOW - timedelta(days=n // 3, hours=int(rng.integers(0, 20)))
            items.append(_item(name, "research", n, title, abstract, when,
                               url=f"https://arxiv.org/abs/2612.{index}{n:04d}"))
        sources[name] = {"kind": "arxiv", "section": "research", "url": None, "category": category,
                         "days": 21, "fetched_at": fetched, "status": "ok", "items": items}
    cross = "https://arxiv.org/abs/2612.77777"
    cross_title = "Diffusion models for protein binder design with enzyme constraints"
    cross_abstract = "A generative protein design model proposes binder and enzyme sequences."
    # Cross-listed: 15th in cs.LG (past a 4-day reader's 10 results), 3rd in q-bio.BM.
    for name, position in (("arXiv cs.LG", 15), ("arXiv q-bio.BM", 3)):
        listing = sources[name]["items"]
        listing.insert(position, _item(name, "research", 77, cross_title, cross_abstract,
                                       NOW - timedelta(days=2), url=cross))
    preprint = _item("arXiv q-bio.BM", "research", 78, VERSION_TITLE,
                     "Designed protein binder layers control the lipid nanoparticle corona in serum.",
                     NOW - timedelta(days=5), authors="Lin Wei; Ada Byron", url="https://arxiv.org/abs/2612.78787")
    sources["arXiv q-bio.BM"]["items"].insert(5, preprint)
    sources["arXiv q-bio.BM"]["items"].insert(1, _item(
        "arXiv q-bio.BM", "research", 83, PAIR_TITLE,
        "Preprint: lipid nanoparticle mrna delivery with lipid nanoparticle carriers and mrna lipid screens.", NOW - timedelta(days=3),
        authors="Ines Duarte; Ada Byron", url="https://arxiv.org/abs/2612.83838"))

    for section, name, url in NEWS:
        items = []
        for n in range(8):
            chosen = [rng.choice(["industry", "lipid", "crypto", "oncology"])]
            title = f"{name} report {n}: {_topic_text(rng, chosen)} news this week"
            when = NOW - timedelta(hours=int(rng.integers(1, 90)))
            items.append(_item(name, section, n, title, f"Coverage of {_topic_text(rng, chosen)} for readers.", when,
                               authors=""))
        if section == "world":
            items.append(_item(name, section, 50, "Undated briefing on lipid nanoparticle company funding",
                               "A company funding round for lipid nanoparticle work.", None, authors=""))
        sources[name] = {"kind": "rss", "section": section, "url": url, "category": None,
                         "days": 21, "fetched_at": fetched, "status": "ok", "items": items}
    return {"version": 1, "generated_at": fetched, "days": 21, "public_only": True, "sources": sources}


PROFILE = {
    "name": "", "bio": "I design lipid nanoparticle carriers. I also build DNA origami scaffolds for enzymes.",
    "keywords": ["lipid nanoparticle mRNA delivery", "protein binder design", "DNA origami nucleic scaffolds",
                 "colloidal self-assembly"],
    "context_keywords": ["biotech company funding"],
    "authors_of_interest": ["Grace Hopper"],
    "downweight": ["bitcoin"],
    "negative_interests": {"tumor oncology cancer": 1.0, "crypto token": 0.8},
    "topic_priorities": {"protein binder design": 1.0, "colloidal self-assembly": 0.3},
}


# ---- One brew with a fixed clock --------------------------------------------

class _Meta(type):
    def __instancecheck__(cls, obj):
        return isinstance(obj, datetime)


class _Frozen(datetime, metaclass=_Meta):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)

    @classmethod
    def utcnow(cls):
        return NOW.replace(tzinfo=None)


def _patch_everywhere(monkeypatch, name, original, replacement):
    for module_name, module in list(sys.modules.items()):
        if module_name.startswith("dailydigest") and getattr(module, name, None) is original:
            monkeypatch.setattr(module, name, replacement)


OLD_PAPERS = [  # rated long ago: (title words, grade, reasons)
    ("lipid nanoparticle mrna", 100, []), ("protein binder enzyme", 70, []), ("dna origami", 70, []),
    ("tumor cancer oncology", 10, []), ("crypto token", 10, []), ("colloid self-assembly", 70, []),
    ("lipid nanoparticle", 40, []), ("company funding deal", 10, ["promotional"]),
    ("protein enzyme", 100, []), ("tumor oncology", 25, ["off_topic"]),
] * 4


def _seed_history(store, rows, cold_picks, gap):
    """Ratings long ago, then yesterday's (or last week's) digest and choices."""
    from dailydigest.store import (
        CarryoverItemRow, DigestItemRow, DigestRow, ItemRow, KnownItemRow, VoteReasonRow, VoteRow,
    )

    last = NOW - timedelta(days=gap)
    digest_id = last.date().isoformat()
    picks = [rows[(p["source"], p["external_id"])] for p in cold_picks]
    by_title = {row.title: row for row in rows.values()}
    # Papers whose own rule the returning reader exercises stay out of the
    # synthetic choices: the DOI copy, the near-identical text, the journal
    # version, the watched author and the cross-listed preprint.
    protected = {("Gamma Letters", "gammaletters-91"), ("Advanced Materials", "advancedmaterials-93"),
                 ("Nature", "nature-92"), ("Gamma Letters", "gammaletters-98"),
                 ("arXiv cs.LG", "arxivcslg-77"), ("arXiv q-bio.BM", "arxivqbiobm-77"),
                 # shown below in their own right
                 ("Nature", "nature-93"), ("Nature", "nature-3"), ("arXiv q-bio.BM", "arxivqbiobm-78"),
                 # what the cards show beside a paper
                 ("Advanced Materials", "advancedmaterials-80"), ("Nature", "nature-81"), ("Nature", "nature-82"),
                 ("Advanced Materials", "advancedmaterials-83"), ("arXiv q-bio.BM", "arxivqbiobm-83")}
    recent = sorted((row for row in rows.values() if row.section == "research" and row.published_at is not None
                     and NOW - row.published_at.replace(tzinfo=timezone.utc) < timedelta(days=3)),
                    key=lambda row: row.id)
    research = [row for row in dict.fromkeys(
        [row for row in picks if row.section == "research"] + recent)
        if (row.source, row.external_id) not in protected]
    news = [row for row in picks if row.section != "research"]
    with store.session_scope() as session:
        for n, (words, grade, reasons) in enumerate(OLD_PAPERS):
            source = ("Gamma Letters", "Biz Wire", "Nature")[n % 3]
            section = "industry" if source == "Biz Wire" else "research"
            old = ItemRow(source=source, section=section, external_id=f"old-{n}", url=f"https://old.example/{n}",
                          title=f"Earlier work {n} on {words}", abstract=f"An older study of {words}.",
                          authors="Old Author", published_at=NOW - timedelta(days=90 + n),
                          metadata_json="{}")
            session.add(old)
            session.flush()
            value = 1 if grade >= 50 else (-1 if grade < 40 else 0)
            session.add(VoteRow(item_id=old.id, value=value, grade=grade,
                                created_at=NOW - timedelta(days=80 - n)))
            if reasons:
                session.add(VoteReasonRow(item_id=old.id, reasons_json=json.dumps(reasons)))
        session.add(DigestRow(id=digest_id, created_at=last, item_count=4))
        # Two papers shown last time reach the reader again under other names:
        # a near-identical text, and the journal version of a shown preprint.
        # and a paper whose DOI copy another feed lists under another title.
        shown = research[:3] + [by_title["Enzyme cascades on DNA origami scaffolds"],
                                rows[("arXiv q-bio.BM", "arxivqbiobm-78")], rows[("Nature", "nature-3")]]
        for i, row in enumerate(shown):
            session.add(DigestItemRow(digest_id=digest_id, item_id=row.id, item_label=f"R{i + 1}",
                                      score=0.5, created_at=last))
        known = research[3:4]
        for row in known:
            session.add(KnownItemRow(item_id=row.id))
        pinned = [by_title["Protein enzyme design for nanoparticle coatings"]]
        for row in pinned:
            session.add(CarryoverItemRow(item_id=row.id, pinned_digest_id=digest_id))
        rated = [(research[4], -1, 10, ["low_impact"]), (research[5], 1, 100, []),
                 (news[0], 0, 40, ["access_friction"]), (news[1], -1, 10, ["promotional"])]
        for i, (row, value, grade, reasons) in enumerate(rated):
            session.add(VoteRow(item_id=row.id, value=value, grade=grade, created_at=last + timedelta(minutes=i)))
            if reasons:
                session.add(VoteReasonRow(item_id=row.id, reasons_json=json.dumps(reasons)))
        session.commit()
        return {"digest_id": digest_id, "last": last.isoformat(),
                "shown": [(r.source, r.external_id) for r in shown],
                "known": [(r.source, r.external_id) for r in known],
                "pinned": [(r.source, r.external_id) for r in pinned]}


CARD_FIELDS = ("type_label", "publication_label", "abstract_source", "abstract_missing", "figure",
               "open_copy", "selection_note")


def _cards(digest_id, keys):
    """The digest page's cards for the brewed digest (web._load_today), by feed key."""
    from dailydigest import web

    sections, _ = web._load_today(digest_id, include_disabled_sections=True)
    cards = {}
    for section in sections:
        for entry in section["entries"]:
            card = {field: entry.get(field) for field in CARD_FIELDS}
            # "Why this pick?" and the topic-term line (source_quality._why_shown, topic_support).
            card["why_shown"] = list(entry["ranking"]["why_shown"])
            card["topic_support"] = entry["ranking"].get("topic_support")
            card["version_links"] = [{**{k: v for k, v in link.items() if k != "item_id"},
                                      "key": keys.get(link["item_id"])} for link in entry["version_links"]]
            card["related_commentaries"] = [{**{k: v for k, v in child.items() if k != "item_id"},
                                             "key": keys.get(child.get("item_id"))}
                                            for child in entry["related_commentaries"]]
            card["versions"] = [keys[item_id] for item_id in entry.get("version_item_ids", [])]
            cards[keys[int(entry["id"])]] = card
    return cards


FUNNEL_FIELDS = ("window_days", "recent_research_items", "after_cross_source_dedupe", "after_cross_day_near_dup",
                 "after_quality_gate")


def _funnel(digest_id, keys):
    """The brew's candidate_funnel audit: the counts and drop lists the tea deck reads, by feed key."""
    from dailydigest.store import load_digest_audit

    [funnel] = load_digest_audit(digest_id, "candidate_funnel")

    def keyed(entry):
        out = {k: v for k, v in entry.items() if k not in {"item_id", "matched_item_id"}}
        out["key"] = keys.get(entry["item_id"])
        if "matched_item_id" in entry:
            out["matched_key"] = keys.get(entry["matched_item_id"])
        return out

    return {**{field: funnel[field] for field in FUNNEL_FIELDS},
            "cross_day_near_dup_drops": [keyed(e) for e in funnel["cross_day_near_dup_drops"]],
            "quality_gate_drops": [keyed(e) for e in funnel["quality_gate_drops"]]}


def _audit(digest_id, name, keys):
    from dailydigest.store import load_digest_audit

    return [{**{k: v for k, v in entry.items() if k != "item_id"}, "key": keys.get(entry["item_id"])}
            for entry in load_digest_audit(digest_id, name)]


def brew(monkeypatch, tmp_path, snapshot, sources_path, *, gap=None, cold_picks=None, mode="full"):
    collect_sources = reader_feed._load_collect_sources()
    scratch = tmp_path / f"brew-{gap}-{mode}"
    scratch.mkdir()
    profile_path = scratch / "profile.yaml"
    profile_path.write_text(yaml.safe_dump(PROFILE))
    out = {}
    with collect_sources.isolated_settings(scratch) as settings, reader_feed._scratch_store(settings):
        settings.sources_path = str(sources_path)
        settings.profile_path = str(profile_path)
        settings.user_tz = "UTC"
        settings.include_opportunities = settings.include_events = False
        from dailydigest import pipeline, store
        from dailydigest.dedupe import candidate_identity_keys
        from dailydigest.ingest.arxiv import ArxivSource
        from dailydigest.rank import embed, embedding_cache, profile as profile_mod
        from dailydigest.rank.source_quality import content_type, source_bucket
        from dailydigest.votes import _reasons_in

        def embed_texts(texts, is_query=False):
            return np.asarray([fake_embed(text) for text in texts], dtype=np.float32).reshape(len(texts), DIM)

        _patch_everywhere(monkeypatch, "embed_texts", embed.embed_texts, embed_texts)
        monkeypatch.setattr(datetime_module, "datetime", _Frozen)
        _patch_everywhere(monkeypatch, "datetime", datetime, _Frozen)
        monkeypatch.setattr(ArxivSource, "MAX_RESULTS", 5)
        monkeypatch.setattr(pipeline, "ThreadPoolExecutor", reader_feed._SerialExecutor)
        captured = {}
        original_score = pipeline._score_items_for_pipeline

        def score(items, profile_vec, downweight, attribution=None):
            captured["pool"] = sorted(reader_feed.item_key(row) for row in items)
            captured["profile"] = np.asarray(profile_vec, dtype=np.float32)
            captured["facets"] = attribution
            return original_score(items, profile_vec, downweight, attribution=attribution)

        original_labels = pipeline._assign_labels

        def labels(picked):
            captured["picks"] = [{"source": row.source, "external_id": row.external_id, "section": row.section}
                                 for row, _ in picked]
            return original_labels(picked)

        original_gate = pipeline._filter_off_topic

        def gate(pickable, features):
            captured["scores"] = {
                reader_feed.item_key(row): [round(float(value), 6) for value in (
                    score, features[row.id]["topic_score"], features[row.id].get("negative_interest_penalty", 0.0),
                    features[row.id]["confidence_score"])]
                for row, score in pickable}
            return original_gate(pickable, features)

        monkeypatch.setattr(pipeline, "_filter_off_topic", gate)
        monkeypatch.setattr(pipeline, "_score_items_for_pipeline", score)
        monkeypatch.setattr(pipeline, "_assign_labels", labels)
        store.init_db()
        history = None
        if gap is not None:
            with reader_feed._snapshot_only_adapters(snapshot, None, NOW):
                pipeline.ingest_all(days=max(gap + 1, 4), section_settings=settings)
            with store.session_scope() as session:
                rows = {(r.source, r.external_id): r for r in session.query(store.ItemRow)}
                for row in rows.values():
                    session.expunge(row)
            history = _seed_history(store, rows, cold_picks, gap)
        with reader_feed._snapshot_only_adapters(snapshot, None, NOW):
            pipeline.run_all(reading_mode=mode)
        with store.session_scope() as session:
            keys = {row.id: reader_feed.item_key(row) for row in session.query(store.ItemRow)}
        today = NOW.date().isoformat()
        out["overflow"] = _audit(today, "reading_mode_overflow", keys)
        out["not_shown"] = _audit(today, "missed_top_journals", keys)
        out["cards"] = _cards(today, keys)
        out["funnel"] = _funnel(today, keys)
        out["pool"] = captured["pool"]
        out["picks"] = captured["picks"]
        out["scores"] = captured["scores"]
        out["profile"] = captured["profile"]
        out["facets"] = captured["facets"]
        prof = pipeline.load_profile()
        out["neg_axes"] = np.asarray(profile_mod.build_negative_vectors(prof), dtype=np.float32)
        out["neg_weights"] = list(profile_mod.get_negative_interest_weights(prof))
        out["static_rows"] = len(profile_mod.build_profile_matrix(prof))
        if history is not None:
            with store.session_scope() as session:
                reasons = {int(k): v for k, v in _reasons_in(session).items()}
                by_id = {r.id: r for r in session.query(store.ItemRow)}

                def record(row):
                    return {"source": row.source, "bucket": source_bucket(row), "facts": {"ctype": content_type(row)},
                            "identity": [k for k in candidate_identity_keys(row) if not k.startswith("title_day:")]}

                votes = []
                for vote in session.query(store.VoteRow).order_by(store.VoteRow.id):
                    row = by_id[vote.item_id]
                    when = vote.created_at if vote.created_at.tzinfo else vote.created_at.replace(tzinfo=timezone.utc)
                    votes.append({"key": reader_feed.item_key(row), "value": vote.value, "grade": vote.grade,
                                  "reasons": reasons.get(vote.item_id, []), "at": when.isoformat(),
                                  "seq": vote.item_id, "record": record(row),
                                  "text": embedding_cache.item_text(row)})
                keyed = {(r.source, r.external_id): r for r in by_id.values()}
                history.update(
                    votes=votes,
                    shown=[{"key": reader_feed.item_key(keyed[k]), "section": keyed[k].section,
                            "identity": record(keyed[k])["identity"]} for k in history["shown"]],
                    known=[{"key": reader_feed.item_key(keyed[k]), "identity": record(keyed[k])["identity"]}
                           for k in history["known"]],
                    pinned=[reader_feed.item_key(keyed[k]) for k in history["pinned"]])
        out["history"] = history
    return out


# ---- Coverage: when the brew stops instead of publishing a partial digest ----

COVERAGE_PERSONAL = [{"name": "PubMed (your topics)", "kind": "pubmed", "profile_driven": True},
                     {"name": "OpenAlex (your topics)", "kind": "openalex", "profile_driven": True},
                     {"name": "OpenAlex (your authors)", "kind": "openalex_authors"}]
COVERAGE_CASES = [
    # (name, days, top_research, news on, {search: number of results, or None if it fails})
    ("every source answers", 14, 12, True, {"PubMed (your topics)": 2, "OpenAlex (your topics)": 2,
                                            "OpenAlex (your authors)": 0}),
    ("every personal search failed", 4, 12, True, {"PubMed (your topics)": None, "OpenAlex (your topics)": None,
                                                   "OpenAlex (your authors)": 0}),
    ("a short window and empty searches", 4, 12, True, {"PubMed (your topics)": 0, "OpenAlex (your topics)": None,
                                                        "OpenAlex (your authors)": 0}),
    ("duplicate addresses leave too few", 4, 12, True, {"PubMed (your topics)": 3, "OpenAlex (your topics)": 2,
                                                        "OpenAlex (your authors)": 0}),
    ("a larger research section asks for more", 6, 15, True, {"PubMed (your topics)": 2,
                                                               "OpenAlex (your topics)": 0,
                                                               "OpenAlex (your authors)": None}),
    ("news switched off", 4, 12, False, {"PubMed (your topics)": 3, "OpenAlex (your topics)": 3,
                                         "OpenAlex (your authors)": 1}),
]


def _coverage_sources(path):
    config = {"research": [{"name": "Gamma Letters", "kind": "rss", "url": "https://gamma.example/rss"},
                           {"name": "arXiv cs.LG", "kind": "arxiv", "category": "cs.LG"}, *COVERAGE_PERSONAL],
              "industry": [{"name": "Biz Wire", "kind": "rss", "url": "https://biz.example/rss"}]}
    path.write_text(yaml.safe_dump(config, sort_keys=False))


def _coverage_snapshot():
    fetched = (NOW - timedelta(hours=2)).isoformat()
    day = NOW - timedelta(days=1)
    gamma = [_item("Gamma Letters", "research", n, f"Gamma study {n} of lipid nanoparticle delivery in mice",
                   "Lipid nanoparticle results.", day) for n in range(4)]
    # A journal listing the same address as the newest arXiv paper.
    gamma[3]["url"] = "https://arxiv.org/abs/2612.00000"
    arxiv = [_item("arXiv cs.LG", "research", n, f"Preprint {n} on protein binder design models",
                   "Protein binder models.", NOW - timedelta(days=n // 3, hours=1),
                   url=f"https://arxiv.org/abs/2612.{n:05d}") for n in range(30)]
    biz = [_item("Biz Wire", "industry", n, f"Biz Wire report {n} on company funding", "Company funding.",
                 NOW - timedelta(hours=5), authors="") for n in range(3)]
    entry = {"days": 21, "fetched_at": fetched, "status": "ok"}
    return {"version": 1, "generated_at": fetched, "days": 21, "public_only": True, "sources": {
        "Gamma Letters": {**entry, "kind": "rss", "section": "research", "url": "https://gamma.example/rss",
                          "category": None, "items": gamma},
        "arXiv cs.LG": {**entry, "kind": "arxiv", "section": "research", "url": None, "category": "cs.LG",
                        "items": arxiv},
        "Biz Wire": {**entry, "kind": "rss", "section": "industry", "url": "https://biz.example/rss",
                     "category": None, "items": biz}}}


def _search_results(name, count):
    slug = "".join(ch for ch in name.lower() if ch.isalnum())
    results = [_item(name, "research", n, f"{name} result {n} on protein binder design", "Binder design.",
                     NOW - timedelta(days=1), url=f"https://{slug}.example/w/{n}") for n in range(count)]
    if name.startswith("OpenAlex (your topics)") and results:
        results[0]["url"] = "https://gamma.example/a/1"  # the journal's own paper
    return results


def coverage_cases(monkeypatch, tmp_path):
    """The brew's coverage decision for a reader's window and searches (pipeline.ingest_all)."""
    from dailydigest import pipeline
    from dailydigest.ingest.arxiv import ArxivSource
    from dailydigest.ingest.openalex import OpenAlexAuthorsSource, OpenAlexSource
    from dailydigest.ingest.pubmed import PubMedSource
    from dailydigest.models import Item

    snapshot = _coverage_snapshot()
    sources_path = tmp_path / "coverage-sources.yaml"
    _coverage_sources(sources_path)
    monkeypatch.setattr(ArxivSource, "MAX_RESULTS", 2)
    feed = reader_feed.build_feed(snapshot, None, now=NOW, sources_path=sources_path)
    for item in feed["items"]:
        item["vector"] = None
    collect_sources = reader_feed._load_collect_sources()
    cases = []
    for number, (name, days, top_research, news, outcomes) in enumerate(COVERAGE_CASES):
        found = {source: _search_results(source, count) if count is not None else None
                 for source, count in outcomes.items()}

        def search(self, spec, days=2, *_args, found=found, **_kwargs):
            if found[spec.name] is None:
                raise RuntimeError(f"{spec.name} is unreachable")
            return [Item.model_validate(result) for result in found[spec.name]]

        for cls in (PubMedSource, OpenAlexSource, OpenAlexAuthorsSource):
            monkeypatch.setattr(cls, "fetch", search)
        scratch = tmp_path / f"coverage-{number}"
        scratch.mkdir()
        message = None
        with collect_sources.isolated_settings(scratch) as settings, reader_feed._scratch_store(settings):
            settings.sources_path = str(sources_path)
            settings.include_opportunities = settings.include_events = False
            settings.publication_enrichment = False
            settings.top_research = top_research
            settings.include_industry = news
            monkeypatch.setattr(pipeline, "ThreadPoolExecutor", reader_feed._SerialExecutor)
            from dailydigest import store

            store.init_db()
            try:
                with reader_feed._snapshot_only_adapters(snapshot, None, NOW):
                    pipeline.ingest_all(days=days, section_settings=settings)
            except RuntimeError as exc:
                message = str(exc)
        stats = [{"source": source, "ok": results is not None, "items": len(results or [])}
                 for source, results in found.items()]
        personal = [{"url": result["url"], "section": result["section"]}
                    for results in found.values() for result in results or []]
        cases.append({"name": name, "days": days, "top_research": top_research, "news": news,
                      "personal_stats": stats, "personal": personal, "expected": message})
    return {"feed": feed, "cases": cases}


# Fictional texts for rank/topic_support.py: word order, stems, aliases, a
# longer topic spread over the title, a Japanese topic, the first other interest
# the text names, and no evidence at all.
SUPPORT_PROFILE = {
    "keywords": ["induced proximity", "lattice protein folding", "polymer brushes"],
    "canonical_facets": {
        "induced proximity": {"aliases": ["molecular glue", "PROTAC degraders", "ternary complexes", "bifunctional"]},
        "lattice protein folding": {"aliases": []},
        "polymer brushes": {"aliases": ["grafted chains"]},
        "細胞の分化": {"aliases": []},
    },
}
SUPPORT_CASES = [
    ("induced proximity", "Proximity-induced signalling in yeast", "We study proximity-induced signals."),
    ("induced proximity", "Inducing proximities between enzymes", "Short text."),
    ("induced proximity", "A new glue", "Molecular glues recruit targets! They act fast."),
    ("induced proximity", "Bifunctional binders", "Bifunctional binders work well."),
    ("lattice protein folding", "Folding of proteins", "On a cubic lattice, folded proteins are counted."),
    ("lattice protein folding", "Proteins on lattices", ""),
    ("細胞の分化", "幹細胞の分化を制御する", ""),
    ("induced proximity", "Grafted chains swell", "Dense grafted chains stretch in good solvent."),
    ("polymer brushes", "Unrelated title", "Nothing here mentions the topic."),
    ("", "Untitled", "No topic."),
]
STEM_WORDS = ("caresses ponies ties caress cats feed agreed disabled matting mating meeting milling messing "
              "meetings happy sky skies dying lying tying news innings outing canning herring earring proceed "
              "exceed succeed generously communism universal arsenal hopping hoping filing luxuriating "
              "conditional rational valency hesitancy digitizer operator feudalism decisiveness hopefulness "
              "callousness formality sensibility sensitivity analogous geology archeologist electricity "
              "goodness revival allowance inference airliner gyroscopic adjustable defensible irritant "
              "replacement adjustment dependent adoption homologous effective bowdlerize activate yield "
              "enjoy says boys cried gas this kiwis bus bleed singly early only idly gently ugly atlas cosmos "
              "bias andes howe pastes generalization nanoparticles self-assembly scaffolds degraders").split()


# Fictional items for source_quality._why_shown: novelty, promotion, access
# friction and a trusted news source, beside the brewed cards' own reasons.
WHY_CASES = [
    ("Fictional Letters", "research", "A breakthrough phase 3 result",
     "Pivotal phase 3 trial results show 42% efficacy.", 0.7),
    ("Reuters", "industry", "Sponsored webinar on carriers", "Subscribe to read; sponsored content, white paper.", 0.5),
    ("STAT News", "regulatory", "FDA safety update", "FDA notes efficacy and safety data.", 0.3),
    ("Biz Wire", "industry", "Log in to view", "Members only report.", 0.46),
]


def why_cases():
    """score_breakdown's why_shown for the fictional items, with the feed facts the reader gets."""
    from dailydigest.models import Item
    from dailydigest.rank.paper_facts import paper_facts
    from dailydigest.rank.source_quality import score_breakdown

    cases = []
    for number, (source, section, title, abstract, topic) in enumerate(WHY_CASES):
        row = Item.model_validate(_item(source, section, 90 + number, title, abstract, NOW - timedelta(days=1)))
        cases.append({"record": {"section": section, "title": title, "abstract": abstract, "facts": paper_facts(row)},
                      "topic": topic, "expected": list(score_breakdown(row, topic).why_shown)})
    return cases


def support_cases():
    """rank/topic_support.py on the fictional texts, through annotate_topic_support."""
    from dailydigest.models import Profile
    from dailydigest.rank.topic_support import _stem, annotate_topic_support

    profile = Profile.model_validate({"bio": "", **SUPPORT_PROFILE})
    cases = []
    for number, (topic, title, abstract) in enumerate(SUPPORT_CASES):
        row = SimpleNamespace(id=number, section="research", title=title, abstract=abstract)
        features = {number: {"primary_facet": topic}}
        annotate_topic_support([(row, 0.5)], features, profile)
        cases.append({"topic": topic, "title": title, "abstract": abstract,
                      "expected": features[number]["topic_support"]})
    return {"profile": SUPPORT_PROFILE, "cases": cases, "stems": {word: _stem(word) for word in STEM_WORDS},
            "why_cases": why_cases()}


def _f16(vec):
    return base64.b64encode(np.asarray(vec, dtype="<f2").tobytes()).decode()


def generate(monkeypatch, tmp_path):
    snapshot = build_snapshot()
    sources_path = tmp_path / "sources.yaml"
    _sources_yaml(sources_path)
    monkeypatch.setattr(sys.modules["dailydigest.ingest.arxiv"].ArxivSource, "MAX_RESULTS", 5)
    feed = reader_feed.build_feed(snapshot, None, now=NOW, sources_path=sources_path)
    for item in feed["items"]:
        item["vector"] = None  # the test supplies vectors by key
    cold = brew(monkeypatch, tmp_path, snapshot, sources_path)
    readers = [("first visit", None, "full", cold)]
    # Returning readers; two read less, and what the reading mode leaves out is listed.
    for gap, mode in ((1, "full"), (1, "minimal"), (6, "usual")):
        name = f"back after {gap} day(s)" + ("" if mode == "full" else f", {mode} reading")
        readers.append((name, gap, mode,
                        brew(monkeypatch, tmp_path, snapshot, sources_path, gap=gap, cold_picks=cold["picks"],
                             mode=mode)))
    vectors = {item["key"]: _f16(fake_embed(
        f"{item['title'].strip()}. {item['abstract'].strip()}" if item["abstract"].strip() else item["title"].strip()))
        for item in feed["items"]}
    scenarios = []
    for name, gap, mode, result in readers:
        history = result["history"]
        if history:
            for vote in history["votes"]:
                vectors.setdefault(vote["key"], _f16(fake_embed(vote.pop("text"))))
        facets = result["facets"]
        scenarios.append({
            "name": name, "gap": gap, "mode": mode, "history": history,
            "reader": {"profile": np.asarray(result["profile"], dtype=np.float64).tolist(),
                       "static_rows": result["static_rows"],
                       "facets": {"matrix": np.asarray(facets.matrix, dtype=np.float64).tolist(),
                                  "labels": list(facets.labels), "priorities": dict(facets.priorities)},
                       "neg_axes": result["neg_axes"].astype(np.float64).tolist(), "neg_weights": result["neg_weights"],
                       "downweight": PROFILE["downweight"], "authors": PROFILE["authors_of_interest"]},
            "expected": {"pool": result["pool"], "scores": result["scores"],
                         "picks": [reader_feed.item_key(SimpleNamespace(**p)) for p in result["picks"]],
                         "overflow": result["overflow"], "not_shown": result["not_shown"],
                         "cards": result["cards"], "funnel": result["funnel"]},
        })
    return {"now": NOW.isoformat(), "feed": feed, "vectors": vectors, "scenarios": scenarios,
            "profile": {"keywords": PROFILE["keywords"], "canonical_facets": PROFILE.get("canonical_facets", {})},
            "coverage": coverage_cases(monkeypatch, tmp_path), "topic_support": support_cases()}


@pytest.fixture
def frozen_modules_restored():
    """Modules first imported during a brew bound the fixed clock or fake
    vectors by name; give later tests the real ones back."""
    from dailydigest.rank import embed

    real_embed = embed.embed_texts
    yield
    for name, module in list(sys.modules.items()):
        if not name.startswith("dailydigest"):
            continue
        if getattr(module, "datetime", None) is _Frozen:
            module.datetime = datetime
        fake = getattr(module, "embed_texts", None)
        if fake is not real_embed and getattr(fake, "__qualname__", "").startswith("brew."):
            module.embed_texts = real_embed


def test_reader_digest_golden(monkeypatch, tmp_path, frozen_modules_restored):
    golden = generate(monkeypatch, tmp_path)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        GOLDEN.write_text(json.dumps(golden, sort_keys=True, separators=(",", ":")) + "\n")
    stored = json.loads(GOLDEN.read_text())
    assert_matches_golden(golden, stored)


def test_golden_covers_the_hard_cases():
    golden = json.loads(GOLDEN.read_text())
    items = golden["feed"]["items"]
    assert any(item.get("listing_rank", 0) >= 10 and item.get("address") for item in items), "cross-list past cap"
    assert any(item.get("title_peers") for item in items)
    assert any(item.get("version_peers") for item in items)
    assert golden["feed"]["groups"]
    assert any(not item["quality_ok"] for item in items)
    assert any(item["published_at"] is None for item in items)
    by_title = {item["title"]: item for item in items}
    twins = [by_title[title] for title in ("Enzyme cascades on DNA origami scaffolds",
                                           "DNA origami scaffolds host enzyme cascades")]
    a, b = (fake_embed(f"{t['title']}. {t['abstract']}") for t in twins)
    assert 0.93 <= float(a @ b) < 0.99, "near-duplicate texts must be near, not identical"
    assert any(scenario["expected"]["scores"] and any(v[2] > 0 for v in scenario["expected"]["scores"].values())
               for scenario in golden["scenarios"]), "negative interests must bite"
    first, back, _, week = (scenario["expected"] for scenario in golden["scenarios"])
    assert first["picks"] and back["picks"] and week["picks"]
    assert set(first["picks"]) != set(back["picks"]), "history must change the digest"
    assert len(week["pool"]) > len(back["pool"]), "a longer gap widens the pool"
