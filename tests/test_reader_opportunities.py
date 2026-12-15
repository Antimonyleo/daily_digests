"""The website reader judges funding calls and events exactly like the brew.

reader/fixtures/opportunities-golden.json holds fictional opportunity profiles,
records and days, with what src/dailydigest computes for them: the profile as
validated, eligibility (opportunities.assess_opportunity), the card facts
(opportunity_display), the sources and call routing a reader's sections and
country give (pipeline._fetched_sources, _route_calls), the funding/events
coverage gate (pipeline.ingest_all), the relevance nudge
(_apply_opportunity_profile_relevance) and the selection with its deadline
exemption from the reading amount (_filter_actionable_opportunities through
apply_reading_mode). reader/opportunities.test.mjs checks the JavaScript port
against the same file. Regenerate with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import dataclasses
import importlib.util
import json
import os
import random
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import numpy as np
import yaml

from dailydigest import opportunities, pipeline
from dailydigest.config import Settings
from dailydigest.models import Item, SourceSpec
from dailydigest.opportunities import (
    OpportunityProfile, assess_opportunity, country_code, funding_regions, opportunity_display, serves_reader,
)
from dailydigest.rank.paper_facts import paper_facts
from dailydigest.rank.ranker import pick_top_per_section
from dailydigest.store import ItemRow

from tests.reader_golden import assert_matches_golden

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "opportunities-golden.json"
_spec_file = importlib.util.spec_from_file_location("reader_feed_for_opportunities", ROOT / "browser" / "reader_feed.py")
reader_feed = importlib.util.module_from_spec(_spec_file)
_spec_file.loader.exec_module(reader_feed)

AS_OF = date(2026, 12, 10)
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)


def _day(offset: int) -> str:
    return (AS_OF + timedelta(days=offset)).isoformat()


# ---- Profiles -------------------------------------------------------------------

BASE = {"career_stage": "Postdoctoral researcher", "institution_type": "University",
        "country": "United States", "applicant_role": "Principal investigator"}
PROFILES = {
    "us": {**BASE, "opportunity_types": ["grant", "fellowship"], "event_types": ["conference", "workshop"],
           "event_regions": ["North America", "online"], "event_formats": [], "minimum_lead_days": 7},
    "de": {**BASE, "country": "Germany", "institution_type": "Nonprofit research institute",
           "event_regions": ["Europe"], "event_formats": ["in_person", "hybrid"], "minimum_lead_days": 14},
    "gov": {**BASE, "country": "Atlantis", "institution_type": "Government laboratory", "minimum_lead_days": 0},
    "company": {**BASE, "institution_type": "Small company", "country": "U.S.A."},
    "uk": {**BASE, "country": "UK", "event_regions": ["uk", "asia"]},
}

# Raw profile mappings as a reader might save them, valid and invalid.
PROFILE_INPUTS = [
    PROFILES["us"],
    {**BASE, "opportunity_types": "grant, fellowship,,grant", "minimum_lead_days": "21",
     "requires_travel_support": "yes", "citizenship_or_residency": 12, "description": "  Notes  "},
    {**BASE, "event_types": ["x", " y ", 3, True, None, ""], "event_regions": {"a": 1}, "minimum_lead_days": 7.0,
     "requires_travel_support": 0, "extra_field": "ignored"},
    {**BASE, "minimum_lead_days": "1_0", "event_formats": ("online",)},
    {**BASE, "minimum_lead_days": 7.5},
    {**BASE, "minimum_lead_days": 366},
    {**BASE, "minimum_lead_days": -1},
    {**BASE, "requires_travel_support": "maybe"},
    {**BASE, "country": " G "},
    {k: v for k, v in BASE.items() if k != "country"},
    {**BASE, "country": None},
    {**BASE, "applicant_role": "x" * 161},
    {**BASE, "minimum_lead_days": True},
    ["not", "a", "mapping"],
    "just text",
]


def _profile_result(data):
    if not isinstance(data, dict):
        return {"error": True}
    try:
        return {"profile": OpportunityProfile(**data).model_dump()}
    except Exception:  # noqa: BLE001 - only validity is compared; pydantic wording is not ported
        return {"error": True}


# ---- Eligibility ------------------------------------------------------------------

GRANT_TAGS = ["Public and State controlled institutions of higher education"]
ASSESS_CASES = [
    # (profile, metadata)
    ("us", {"status": "closed", "deadline": _day(30)}),
    ("us", {"status": "Cancelled"}),
    ("us", {"deadline": _day(-1)}),
    ("us", {"deadline": _day(3)}),
    ("us", {"deadline": _day(7), "opportunity_type": "grant"}),
    ("gov", {"deadline": _day(0)}),
    ("us", {"deadline": "20261231"}),
    ("us", {"deadline": "2026-W51-1"}),
    ("us", {"deadline": "2026-W50"}),
    ("us", {"deadline": "2026-12"}),
    ("us", {"deadline": "2026-02-30"}),
    ("us", {"deadline": "soon"}),
    ("us", {"deadline": "2026-12-12T09:00:00Z"}),
    ("us", {"expires": _day(-2)}),
    ("us", {"expires": _day(20), "opportunity_type": "Research Grant"}),
    ("us", {"opportunity_type": "prize"}),
    ("us", {"opportunity_type": "Cooperative Agreement"}),
    ("us", {"opportunity_type": "Career Development Award"}),
    ("us", {"opportunity_type": "travel_support"}),
    ("us", {"record_type": "event", "event_start": _day(-3)}),
    ("us", {"record_type": "event", "event_start": _day(2)}),
    ("us", {"record_type": "event", "event_start": _day(40), "event_type": "Conference",
            "location": "Boston, United States"}),
    ("us", {"record_type": "event", "event_type": "Lecture series", "location": "Boston"}),
    ("us", {"record_type": "event", "event_type": "workshop", "location": "Indiana, USA"}),
    ("us", {"record_type": "event", "event_type": "workshop", "location": "Lyon, France"}),
    ("us", {"record_type": "event", "event_type": "workshop", "location": "Lyon, France", "format": "online"}),
    ("uk", {"record_type": "event", "location": "Fukuoka, Japan"}),
    ("uk", {"record_type": "event", "location": "Leeds, UK"}),
    ("uk", {"record_type": "event", "location": "Hyderabad, India"}),
    ("de", {"record_type": "event", "format": "online", "location": "Heidelberg"}),
    ("de", {"record_type": "event", "format": "hybrid", "location": "Heidelberg, Germany"}),
    ("de", {"record_type": "event", "format": "in_person", "location": "Kyoto"}),
    ("de", {"record_type": "Event", "location": ""}),
    ("de", {"applicant_regions": ["us"]}),
    ("de", {"applicant_regions": ["EU"]}),
    ("de", {"applicant_regions": ["international", "us"]}),
    ("de", {"applicant_regions": "us"}),
    ("de", {"applicant_regions": []}),
    ("gov", {"applicant_regions": ["us"]}),
    ("de", {"eligibility_description": "Applicants must be domestic only."}),
    ("de", {"eligibility_description": "Eligibility: U.S. only; see the notice"}),
    ("de", {"eligibility_description": "Applicants are not domestic only; foreign institutions may apply."}),
    ("de", {"eligibility_description": "united states only\n"}),
    ("us", {"eligibility_description": "Applicants must be domestic only."}),
    ("us", {}),
    ("us", {"eligibility_tags": ["Unrestricted (i.e., open to any type of entity)"], "official": True}),
    ("us", {"eligibility_tags": ["Unrestricted"], "official": "true"}),
    ("de", {"eligibility_tags": ["All applicant types"], "official": True}),
    ("us", {"eligibility_tags": ["Others (see text field entitled \"Additional Information\")"], "official": True}),
    ("us", {"eligibility_tags": ["Other"], "official": True}),
    ("us", {"eligibility_tags": GRANT_TAGS, "official": True}),
    ("us", {"eligibility_tags": GRANT_TAGS}),
    ("de", {"eligibility_tags": GRANT_TAGS, "official": True}),
    ("de", {"eligibility_tags": ["Nonprofits having a 501(c)(3) status with the IRS, other than institutions of "
                                 "higher education"], "official": True}),
    ("gov", {"eligibility_tags": ["State governments"], "official": True}),
    ("company", {"eligibility_tags": ["Small businesses"], "official": True}),
    ("company", {"eligibility_tags": ["Individuals"], "official": True}),
    ("company", {"eligibility_tags": ["Native American tribal governments"], "official": True}),
    ("us", {"eligibility_tags": ["Small businesses", "For profit organizations"], "official": True}),
    ("us", {"eligibility_tags": "Individuals"}),
    ("us", {"eligibility_tags": [" ", None]}),
    ("us", {"status": None, "record_type": None, "deadline": None, "opportunity_type": ""}),
]

# ---- Card facts ---------------------------------------------------------------------

DISPLAY_CASES = [
    # (profile or None, section, metadata)
    ("us", "opportunities", {"amount_min": 50000, "amount_max": 50000, "currency": "USD", "deadline": _day(40),
                             "status": "open", "official": True, "eligibility_tags": GRANT_TAGS}),
    ("us", "opportunities", {"amount_min": 1000, "amount_max": 250000.5, "currency": "gbp", "status": "forecasted"}),
    ("us", "opportunities", {"amount_max": 2500.5, "currency": "EUR"}),
    ("us", "opportunities", {"amount_min": 1234.5, "currency": "JPY"}),
    ("us", "opportunities", {"amount_min": 3.5, "amount_max": True}),
    ("us", "opportunities", {"amount_min": "5000"}),
    ("us", "opportunities", {"expires": _day(90)}),
    ("us", "opportunities", {"status": "recurring"}),
    ("us", "opportunities", {"status": "open_for_submissions", "deadline": "Rolling"}),
    (None, "opportunities", {"record_type": "call", "official": "yes", "deadline": _day(60)}),
    ("de", "events", {"event_start": _day(30), "event_end": _day(32), "location": "Heidelberg, Germany",
                      "format": "in_person", "official": True}),
    ("de", "events", {"event_start": _day(30), "event_end": _day(30), "format": "hybrid"}),
    ("de", "events", {"record_type": "event", "event_start": _day(30)}),
    ("de", "events", {"record_type": "call", "opportunity_type": "fellowship", "deadline": _day(20)}),
    ("us", "events", {"record_type": "event", "event_start": _day(3), "event_type": "conference"}),
    (None, "", {}),
]

# ---- Sources, routing and selection ----------------------------------------------

SPECS = [
    {"name": "Fictional Grants Office", "kind": "grants_gov", "section": "opportunities", "applicant_regions": ["us"]},
    {"name": "Fictional Career Awards", "kind": "nih_guide", "section": "opportunities", "calls": True,
     "applicant_regions": ["us"]},
    {"name": "Fictional EU Calls", "kind": "eu_funding", "section": "opportunities", "applicant_regions": ["eu"]},
    {"name": "Fictional Mobility Fellowships", "kind": "eu_funding", "section": "opportunities", "calls": True,
     "applicant_regions": ["international"]},
    {"name": "Fictional Curated Calls", "kind": "curated_calls", "section": "opportunities", "calls": True},
    {"name": "Fictional Society Meetings", "kind": "events_rss", "section": "events"},
    {"name": "Fictional Curated Events", "kind": "curated_events", "section": "events"},
    {"name": "Fictional Biotech Wire", "kind": "rss", "section": "industry"},
]
SECTION_SWITCHES = [(True, True), (True, False), (False, True), (False, False)]


def _spec(raw):
    return SourceSpec(url="https://fictional.example/feed", **raw)


def _settings(scratch: Path, profile: str | None, opportunities_on: bool, events_on: bool, **extra) -> Settings:
    path = scratch / f"opportunities-{profile}.yaml"
    if profile is not None:
        path.write_text(yaml.safe_dump(PROFILES[profile]))
    return Settings(_env_file=None, opportunity_profile_path=str(path), include_opportunities=opportunities_on,
                    include_events=events_on, **extra)


def _js_settings(s: Settings) -> dict:
    sections = ("research", "industry", "ai", "regulatory", "world", "opportunities", "events")
    return {
        "top": {k: int(getattr(s, f"top_{k}")) for k in sections},
        "min": {k: int(getattr(s, f"min_{k}")) for k in sections},
        "enabled": {k: bool(getattr(s, f"include_{k}", True)) for k in sections},
        "adaptive": bool(s.adaptive_section_sizes), "minTopicRelevance": s.min_topic_relevance,
        "minNewsQuality": s.min_news_quality, "minOpportunityRelevance": s.min_opportunity_relevance,
        "maxResearchBacklog": s.max_research_backlog, "maxPreprintFrac": s.max_preprint_research_frac,
        "maxLowImpactFrac": s.max_low_impact_research_frac, "lowImpactFloor": s.low_impact_relevance_floor,
        "finalScoreFloorFrac": s.research_final_score_floor_frac,
        "finalScoreMinKeep": s.research_final_score_min_keep,
    }


def _route_cases(monkeypatch, tmp_path):
    """Which sources a reader fetches, in which section, and where each call goes."""
    monkeypatch.setattr(pipeline, "load_sources", lambda: [_spec(raw) for raw in SPECS])
    records = [
        {"spec": 0, "metadata": {"opportunity_type": "grant"}},
        {"spec": 0, "metadata": {"opportunity_type": "Travel support"}},
        {"spec": 0, "metadata": {"opportunity_type": "fellowship", "record_type": "event"}},
        {"spec": 1, "metadata": {"opportunity_type": "career development award"}},
        {"spec": 2, "metadata": {"opportunity_type": "Prize"}},
        {"spec": 3, "metadata": {}},
        {"spec": 4, "metadata": {"record_type": "call", "applicant_regions": ["gb"]}},
        {"spec": 5, "metadata": {"record_type": "event"}},
        {"spec": 5, "metadata": {"opportunity_type": "award"}},
        {"spec": 7, "metadata": {"opportunity_type": "award"}},
    ]
    cases = []
    for profile in ("us", "de", "gov", None):
        for opportunities_on, events_on in SECTION_SWITCHES:
            s = _settings(tmp_path, profile, opportunities_on, events_on)
            fetched = {spec.name: spec.section for spec in pipeline._fetched_sources(s)}
            routed = []
            for record in records:
                raw = SPECS[record["spec"]]
                spec = next((spec for spec in pipeline._fetched_sources(s) if spec.name == raw["name"]), None)
                if spec is None:
                    routed.append(None)
                    continue
                item = Item(source=raw["name"], section=spec.section, external_id="r", url="https://x.example/r",
                            title="A fictional record", metadata=record["metadata"])
                [out] = pipeline._route_calls(spec, [item], s)
                routed.append({"section": out.section, "record_type": out.metadata.get("record_type")})
            cases.append({"profile": PROFILES.get(profile), "settings": _js_settings(s),
                          "fetched": fetched, "routed": routed})
    return {"specs": SPECS, "records": records, "cases": cases}


def _coverage_cases(monkeypatch, tmp_path):
    """pipeline.ingest_all's funding/events gate and its empty-section notice."""
    collect_sources = reader_feed._load_collect_sources()
    outcomes = [
        ("us", True, True, {0: 2, 1: 1, 2: None, 3: 0, 5: 3}),
        ("us", True, False, {0: None, 1: None, 2: 1, 3: 1, 5: 2}),
        ("de", True, False, {0: None, 1: None, 2: 1, 3: None, 5: 1}),
        ("de", True, True, {0: 1, 1: 1, 2: None, 3: None, 5: 1}),
        ("de", False, True, {3: 2, 5: None, 4: 1}),
        ("us", True, True, {0: 0, 1: 0, 2: 1, 3: 0, 5: 0}),
        ("gov", True, True, {0: 1, 1: 0, 2: 0, 3: 2, 5: None, 7: 1}),
        ("us", False, True, {1: 1, 5: 0, 7: 2}),
        ("de", False, True, {3: None, 5: None, 6: 2, 7: 1}),
    ]
    cases = []
    for number, (profile, opportunities_on, events_on, results) in enumerate(outcomes):
        counts = {SPECS[index]["name"]: results.get(index, 1) for index in range(len(SPECS))}

        class Fake:
            def fetch(self, spec, days=2, counts=counts, number=number):
                count = counts[spec.name]
                if count is None:
                    raise RuntimeError(f"{spec.name} is unreachable")
                return [Item(source=spec.name, section=spec.section, external_id=f"{spec.name}-{k}",
                             url=f"https://fictional.example/{number}/{spec.kind}/{k}",
                             title=f"Fictional {spec.section} record {k} about protein design", abstract="",
                             published_at=NOW - timedelta(days=1), metadata={"deadline": _day(60)})
                        for k in range(count)]

        scratch = tmp_path / f"coverage-{number}"
        scratch.mkdir()
        message, empty = None, []
        with collect_sources.isolated_settings(scratch) as settings, reader_feed._scratch_store(settings):
            path = scratch / "opportunities.yaml"
            path.write_text(yaml.safe_dump(PROFILES[profile]))
            settings.opportunity_profile_path = str(path)
            settings.include_opportunities, settings.include_events = opportunities_on, events_on
            monkeypatch.setattr(pipeline, "load_sources", lambda: [_spec(raw) for raw in SPECS])
            monkeypatch.setattr(pipeline, "dispatch_source", lambda spec: Fake())
            monkeypatch.setattr(pipeline, "ThreadPoolExecutor", reader_feed._SerialExecutor)
            from dailydigest import store

            store.init_db()

            def progress(stage, payload, sink=empty):
                if stage == "ingest_done":
                    sink.extend(payload["empty_deadline_sections"])
            try:
                pipeline.ingest_all(progress_callback=progress, days=2, section_settings=settings)
            except RuntimeError as exc:
                message = str(exc)
            js = _js_settings(Settings(_env_file=None, include_opportunities=opportunities_on,
                                       include_events=events_on))
        sources = {raw["name"]: {**raw, "ok": counts[raw["name"]] is not None,
                                 "items": counts[raw["name"]] or 0} for raw in SPECS}
        cases.append({"profile": PROFILES[profile], "settings": js, "sources": sources,
                      "expected": message, "empty": empty})
    return cases


def _relevance_cases(monkeypatch):
    """The relevance nudge: up to 0.10 for closeness to the opportunity profile."""
    from dailydigest.rank import embed, embedding_cache

    rng = np.random.default_rng(1210)
    query = rng.normal(size=8).astype(np.float32)
    sections = ["opportunities", "events", "research", "opportunities", "events", "industry"]
    vectors = rng.normal(size=(len(sections), 8)).astype(np.float32)
    vectors[0] = query * 3  # as close as it gets
    vectors[3] = -query  # the far side: no nudge
    scores = [float(np.float32(x)) for x in (0.95, 0.4, 0.7, 0.62, 0.0, 0.5)]
    rows = [ItemRow(id=k + 1, section=section, source="Fictional", external_id=f"rel-{k}",
                    url=f"https://fictional.example/rel/{k}", title="A fictional record", abstract="")
            for k, section in enumerate(sections)]
    by_id = {row.id: vectors[k] for k, row in enumerate(rows)}
    monkeypatch.setattr(embed, "embed_texts", lambda texts, is_query=False: query[None, :].copy())
    monkeypatch.setattr(embedding_cache, "embed_item_rows",
                        lambda rows: np.stack([by_id[row.id] for row in rows]))
    features: dict = {}
    profile = OpportunityProfile(**PROFILES["us"])
    adjusted = pipeline._apply_opportunity_profile_relevance(list(zip(rows, scores, strict=True)), features, profile)
    return {"context": " ".join(part for part in (
        profile.career_stage, profile.institution_type, profile.country, profile.applicant_role,
        " ".join(profile.opportunity_types), " ".join(profile.event_types), " ".join(profile.event_regions),
        " ".join(profile.event_formats)) if part),
        "query": query.tolist(), "items": [{"id": row.id, "section": row.section, "vec": by_id[row.id].tolist(),
                                            "score": score} for row, score in zip(rows, scores, strict=True)],
        "expected": [score for _, score in adjusted],
        "similarity": {str(key): value["opportunity_profile_score"] for key, value in features.items()}}


SELECTION_SOURCES = ["Fictional Grants Office", "Fictional Career Awards", "Fictional EU Calls",
                     "Fictional Society Meetings", "Fictional Curated Calls"]


def _selection_record(rng, n):
    source = rng.randrange(len(SELECTION_SOURCES))
    md: dict = {}
    if source == 3:
        md = {"record_type": "event", "event_start": _day(rng.randint(-5, 90)),
              "event_type": rng.choice(["conference", "workshop", "Summer school", ""]),
              "location": rng.choice(["Boston, USA", "Heidelberg, Germany", "Kyoto, Japan", ""]),
              "format": rng.choice(["in_person", "online", "hybrid", ""])}
        if rng.random() < 0.6:
            md["deadline"] = _day(rng.randint(-3, 60))
    else:
        md = {"opportunity_type": rng.choice(["grant", "fellowship", "award", "prize", "Research Grant",
                                              "travel support", ""]),
              "status": rng.choice(["open", "open", "open", "forecasted", "closed"]),
              "official": rng.random() < 0.7}
        if rng.random() < 0.85:
            md["deadline"] = _day(rng.randint(-3, 120))
        if rng.random() < 0.3:
            md["eligibility_tags"] = rng.choice([GRANT_TAGS, ["Unrestricted"], ["Small businesses"], ["Others"]])
        if source == 4:
            md["applicant_regions"] = rng.choice([["us"], ["de", "eu"], ["international"], []])
    return {"source": source, "metadata": md, "score": round(rng.uniform(0.2, 1.0), 6),
            "topic": round(rng.uniform(0.45, 0.9), 6), "negative": rng.choice([0.0, 0.0, 0.05, 0.2])}


def _selection_days(monkeypatch, tmp_path):
    """Funding and events chosen from fictional pools, as run_all does."""
    rng = random.Random(20261210)
    monkeypatch.setattr(pipeline, "user_local_date", lambda now=None: AS_OF)
    monkeypatch.setattr(opportunities, "user_local_date", lambda now=None: AS_OF)
    monkeypatch.setattr(pipeline, "load_sources", lambda: [_spec(raw) for raw in SPECS])
    research = [ItemRow(id=90 + k, section="research", source="Nature", external_id=f"res-{k}",
                        url=f"https://fictional.example/res/{k}", title=f"Fictional paper {k}",
                        abstract="A fictional abstract.", published_at=NOW - timedelta(days=1), metadata_json="{}")
                for k in range(3)]
    research_facts = paper_facts(research[0])
    days = []
    for n in range(48):
        profile = rng.choice(["us", "de", "gov", "uk"])
        opportunities_on, events_on = rng.choice(SECTION_SWITCHES[:3])
        mode = rng.choice(["full", "usual", "minimal"])
        s = _settings(tmp_path, profile, opportunities_on, events_on,
                      top_opportunities=rng.choice([2, 3, 5]), top_events=rng.choice([1, 2, 5]),
                      top_research=3, min_research=0, top_industry=0, top_ai=0, top_regulatory=0, top_world=0)
        monkeypatch.setattr(pipeline, "get_settings", lambda s=s: s)
        records = [_selection_record(rng, k) for k in range(rng.randint(4, 24))]
        fetched = {spec.name: spec for spec in pipeline._fetched_sources(s)}
        scored, features = [], {}
        for k, record in enumerate(records):
            name = SELECTION_SOURCES[record["source"]]
            spec = fetched.get(name)
            if spec is None:
                continue
            item = Item(source=name, section=spec.section, external_id=f"d{n}-{k}", url="https://x.example/d",
                        title="A fictional record", metadata=record["metadata"])
            [item] = pipeline._route_calls(spec, [item], s)
            row = ItemRow(id=1000 * (n + 1) + k, section=item.section, source=name, external_id=item.external_id,
                          url=item.url, title=item.title, abstract="", metadata_json=json.dumps(item.metadata))
            scored.append((row, record["score"]))
            features[row.id] = {"topic_score": record["topic"], "confidence_score": record["score"],
                                "negative_interest_penalty": record["negative"]}
        for k, row in enumerate(research):
            scored.append((row, 0.9 - 0.1 * k))
            features[row.id] = {"topic_score": 0.8, "confidence_score": 0.9 - 0.1 * k,
                                "negative_interest_penalty": 0.0}
        scored.sort(key=lambda pair: -pair[1])
        profile_model = OpportunityProfile(**PROFILES[profile])
        pickable = pipeline._filter_actionable_opportunities(scored, profile_model)
        actionable = [row.id for row, _ in pickable]
        pickable = pipeline._filter_off_topic(pickable, features)
        caps = pipeline._dynamic_section_caps(
            pickable, features, pipeline._research_ceiling_for_window(1, settings=s), settings=s)
        picked = pick_top_per_section(pickable, caps, catch_up=False, score_features=features, settings=s)
        picked = pipeline._restore_research_order(picked, pickable)
        qualified = [row.id for row, _ in picked]
        picked = pipeline.apply_reading_mode(picked, mode, as_of_date=AS_OF, preserve_research_order=True)
        days.append({
            "profile": PROFILES[profile], "settings": _js_settings(s), "mode": mode, "first_id": 1000 * (n + 1),
            "records": records, "actionable": actionable, "qualified": qualified,
            "picks": [{"id": row.id, "section": row.section,
                       "display": opportunity_display(json.loads(row.metadata_json), profile_model, row.section)
                       if row.section in {"opportunities", "events"} else None} for row, _ in picked],
        })
    return {"sources": SELECTION_SOURCES, "research_facts": research_facts, "days": days}


def generate(monkeypatch, tmp_path):
    monkeypatch.setattr(opportunities, "user_local_date", lambda now=None: AS_OF)
    models = {name: OpportunityProfile(**data) for name, data in PROFILES.items()}
    assess = [{"profile": profile, "metadata": metadata,
               "expected": dataclasses.asdict(assess_opportunity(metadata, models[profile], today=AS_OF))}
              for profile, metadata in ASSESS_CASES]
    display = [{"profile": profile, "section": section, "metadata": metadata,
                "expected": opportunity_display(metadata, models[profile] if profile else None, section)}
               for profile, section, metadata in DISPLAY_CASES]
    names = ["United States", "U.S.A.", "usa", " The  Netherlands ", "DE", "de", "zz", "Türkiye", "Atlantis",
             "", "Korea", "u.k.", "Holland", "united states (us)", "GB", "Canada", "Japan"]
    countries = [{"name": name, "code": country_code(name),
                  "regions": sorted(regions) if (regions := funding_regions(name)) is not None else None}
                 for name in names]
    serves = [{"applicant": applicant, "reader": reader,
               "expected": serves_reader(applicant, set(reader) if reader is not None else None)}
              for applicant, reader in [(["us"], ["de", "eu"]), (["EU"], ["de", "eu"]), (["international"], ["us"]),
                                        ([], ["us"]), (None, ["us"]), (["us"], None), (["", " "], ["us"]),
                                        ("us", ["u"]), (["gb", "ch"], ["ch"])]]
    return {
        "as_of": AS_OF.isoformat(),
        "profiles": PROFILES,
        "profile_inputs": [{"input": data, **_profile_result(data)} for data in PROFILE_INPUTS],
        "assess": assess, "display": display, "countries": countries, "serves": serves,
        "routing": _route_cases(monkeypatch, tmp_path),
        "coverage": _coverage_cases(monkeypatch, tmp_path),
        "relevance": _relevance_cases(monkeypatch),
        "selection": _selection_days(monkeypatch, tmp_path),
    }


def test_reader_opportunities_golden(monkeypatch, tmp_path):
    golden = generate(monkeypatch, tmp_path)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        GOLDEN.write_text(json.dumps(golden, sort_keys=True, separators=(",", ":")) + "\n")
    assert_matches_golden(golden, json.loads(GOLDEN.read_text()))


def test_golden_covers_the_hard_cases():
    golden = json.loads(GOLDEN.read_text())
    reasons = {case["expected"]["reason"] for case in golden["assess"]}
    for reason in ("status is closed", "deadline has passed", "only 3 days remain; below preferred lead time",
                   "announcement has expired", "event has passed", "type is outside preferences",
                   "format is outside preferences", "location is outside preferences",
                   "open to applicants in other countries", "country is outside eligibility",
                   "verify official eligibility", "call is open to broad applicant types",
                   "official eligibility text needs review", "institution type needs review",
                   "institution type appears eligible", "country eligibility needs review",
                   "verify eligibility on the official source", "individual eligibility needs review",
                   "institution type is not listed", "verify event requirements"):
        assert reason in reasons, reason
    # Conservative eligibility: "likely" only with an official source, for a US reader.
    for case in golden["assess"]:
        if case["expected"]["eligibility"] == "likely":
            assert case["metadata"].get("official") is True and case["profile"] in {"us", "company"}
    assert {"likely", "unknown", "unlikely"} == {case["expected"]["eligibility"] for case in golden["assess"]}
    routed = [r for case in golden["routing"]["cases"] for r in case["routed"] if r]
    assert {"events", "opportunities"} <= {r["section"] for r in routed if r["record_type"] == "call"}
    assert any(r is None for case in golden["routing"]["cases"] for r in case["routed"])
    messages = {case["expected"] for case in golden["coverage"]}
    assert None in messages and any(m and m.startswith("Funding") for m in messages)
    assert any(m and m.startswith("Events") for m in messages)
    assert any(case["empty"] for case in golden["coverage"])
    days = golden["selection"]["days"]
    assert {day["mode"] for day in days} == {"full", "usual", "minimal"}
    assert any(len(day["actionable"]) < len(day["records"]) + 3 for day in days)
    # The reading amount never trims deadlines in usual mode below DEADLINE_KEEP, and they are present.
    assert any(day["mode"] == "minimal" and sum(p["section"] != "research" for p in day["picks"]) > 1 for day in days)
    kinds = {p["display"]["kind"] for day in days for p in day["picks"] if p["display"]}
    assert kinds == {"funding", "call", "event"}
    assert len(golden["relevance"]["expected"]) == len(golden["relevance"]["items"])
