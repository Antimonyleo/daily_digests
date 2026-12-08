"""Local regression checks for field-neutral venue and selection policy."""
import json
from types import SimpleNamespace

import pytest

from dailydigest.rank import source_quality as quality
from dailydigest.rank.ranker import pick_top_per_section


@pytest.fixture(autouse=True)
def unconfigured_sources(monkeypatch):
    monkeypatch.setattr(quality, "_configured_sources_cached", lambda: {})


def row(iid, source, **attributes):
    return SimpleNamespace(id=iid, source=source, section="research",
                           title="A measured research result", abstract="Methods and results.",
                           metadata_json="{}", **attributes)


def settings(fraction=.1):
    return SimpleNamespace(max_preprint_research_frac=.55,
                           max_low_impact_research_frac=fraction,
                           low_impact_relevance_floor=.72, adaptive_relevance_floor=False,
                           research_final_score_floor_frac=0., research_final_score_min_keep=0)


@pytest.mark.parametrize("venue", [
    "Physical Review Letters", "Journal of Machine Learning Research",
    "Advanced materials (Deerfield Beach, Fla.)",
])
def test_cross_field_known_venues_have_exact_priors(venue):
    article = row(1, "PubMed (topics)")
    article.metadata_json = json.dumps({"venue": venue})
    assert quality.recognized_research_venue(venue) == venue
    assert quality.source_bucket(article) == "published_journal"


def test_nlm_angewandte_identity_keeps_its_curated_prior_without_spending_unknown_quota():
    # NLM Catalog 0370543 lists this uniform title and the existing canonical
    # title as the same journal: https://www.ncbi.nlm.nih.gov/nlmcatalog/0370543
    venue = "Angewandte Chemie (International ed. in English)"
    article = row(1, "PubMed (topics)")
    article.metadata_json = json.dumps({"venue": venue})
    canonical = row(2, "Angewandte Chemie International Edition")
    # Records without a venue keep the one-slot unknown budget in a short section.
    unknown = row(3, "OpenAlex (topics)")
    second_unknown = row(4, "PubMed (topics)")
    assert quality.recognized_research_venue(venue) == venue
    assert quality.infer_source_quality(venue, "research") == quality.infer_source_quality(
        canonical.source, "research")
    assert quality.source_bucket(article) == "published_journal"
    assert quality.is_high_quality_journal_source(article)
    assert quality.source_diversity_key(article) == quality.source_diversity_key(canonical)
    assert quality.quality_adjusted_score(article, .8) == pytest.approx(
        quality.quality_adjusted_score(canonical, .8))
    pool = [(unknown, .99), (article, .98), (second_unknown, .97)]
    selected = pick_top_per_section(pool, {"research": 3}, settings=settings(),
                                   score_features={i: {"topic_score": .8} for i in [1, 3, 4]})
    assert {item.id for item, _ in selected} == {1, 3}


def test_nlm_small_identity_matches_existing_wiley_journal_prior():
    # NLM Catalog 101235338 identifies this uniform title as Small, Wiley-VCH.
    venue = "Small (Weinheim an der Bergstrasse, Germany)"
    article = row(1, "PubMed (topics)")
    article.metadata_json = json.dumps({"venue": venue})
    assert quality.recognized_research_venue(venue) == venue
    assert quality.source_bucket(article) == "published_journal"
    assert quality.infer_source_quality(venue, "research") == quality.infer_source_quality(
        "Small (Wiley)", "research")
    assert quality.source_diversity_key(article) == quality.source_diversity_key(
        row(2, "Small")) == quality.source_diversity_key(row(3, "Small (Wiley)"))


@pytest.mark.parametrize("source,venue,expected", [
    ("Unlisted Computing Proceedings", None, "unknown_journal"),
    ("PubMed (topics)", "Unlisted Mathematics Journal", "unknown_journal"),
    ("PubMed (topics)", None, "unknown_journal"),
    ("OpenAlex (topics)", None, "unknown_journal"),
])
def test_missing_venue_evidence_does_not_assert_low_impact(source, venue, expected):
    article = row(1, source)
    article.metadata_json = json.dumps({"venue": venue})
    assert quality.source_bucket(article) == expected
    assert quality.venue_evidence(article)["status"] == "unknown"
    assert not quality.is_low_impact_research(article)
    assert not quality.is_high_quality_journal_source(article)
    assert quality.venue_relevance_credit(article) == 0


def upload(iid):
    article = row(iid, f"Venue {iid}")
    article.metadata_json = json.dumps({"doi": f"10.5281/zenodo.{iid}"})
    return article


UNSCREENED = {
    "measured low": lambda i: row(i, f"Venue {i}", venue_low_impact=True),
    "repository upload": upload,
}


@pytest.mark.parametrize("cap", range(1, 13))
@pytest.mark.parametrize("fraction", [0., .1])
@pytest.mark.parametrize("kind", UNSCREENED)
def test_small_digest_unscreened_or_low_allowance_is_bounded_and_zero_is_absolute(cap, fraction, kind):
    pool = [(UNSCREENED[kind](i), .95) for i in range(1, cap + 3)]
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    picked = pick_top_per_section(pool, {"research": cap}, settings=settings(fraction),
                                  score_features=features)
    expected = min(cap, max(1, int(cap * fraction))) if fraction > 0 else 0
    assert len(picked) == expected


@pytest.mark.parametrize("cap", range(1, 13))
def test_short_section_fills_with_unlisted_journals_and_zero_stays_absolute(cap):
    # An astronomy reader's journals are absent from the curated lists. With
    # one slot for all of them, a seven-paper digest showed one paper.
    pool = [(row(i, f"Venue {i}"), .95) for i in range(1, cap + 3)]
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    filled = pick_top_per_section(pool, {"research": cap}, settings=settings(),
                                  score_features=features)
    assert len(filled) == cap
    assert not pick_top_per_section(pool, {"research": cap}, settings=settings(0),
                                    score_features=features)


def test_short_section_fill_keeps_the_topic_floor_and_skips_uploads_and_missing_venues():
    indexed = row(2, "OpenAlex (topics)")
    indexed.metadata_json = json.dumps({"venue": "Unlisted Astronomy Journal"})
    pool = [(row(1, "Unlisted Journal A"), .99), (indexed, .98),
            (row(3, "Unlisted Journal Below Floor"), .97), (upload(4), .96),
            (row(5, "PubMed (topics)"), .95), (row(6, "Measured weak", venue_low_impact=True), .94),
            (row(7, "Second weak", venue_low_impact=True), .93)]
    features = {article.id: {"topic_score": .8} for article, _ in pool}
    features[3]["topic_score"] = .71
    picked = pick_top_per_section(pool, {"research": 7}, settings=settings(),
                                  score_features=features)
    assert sorted(article.id for article, _ in picked) == [1, 2, 6]


def test_topic_search_counts_each_unlisted_journal_under_its_own_name():
    # Every paper from a personalized search shares the search's name. Counted
    # under it, three journals had the two slots one source may take.
    def found(iid, venue=None):
        article = row(iid, "OpenAlex (your topics)")
        article.metadata_json = json.dumps({"venue": venue} if venue else {})
        return article

    pool = [(found(1, "Astronomy and Astrophysics"), .95), (found(2, "Astronomy and Astrophysics"), .94),
            (found(3, "Astronomy and Astrophysics"), .93), (found(4, "The Open Journal of Astrophysics"), .92),
            (found(5, "Monthly Notices of the Royal Astronomical Society"), .91),
            (found(6, "Zenodo"), .90), (found(7), .89)]
    assert quality.source_diversity_key(pool[0][0]) == "astronomy and astrophysics"
    assert quality.source_diversity_key(pool[5][0]) == "openalex (your topics)"
    assert quality.source_diversity_key(pool[6][0]) == "openalex (your topics)"
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    picked = pick_top_per_section(pool, {"research": 7}, settings=settings(),
                                  score_features=features)
    # Two per journal, as for any listed journal; the upload and the record
    # without a venue stay outside the fill.
    assert sorted(article.id for article, _ in picked) == [1, 2, 4, 5]


HIGH_VOLUME = ["Scientific Reports", "PloS one", "Molecules (Basel, Switzerland)",
               "International Journal of Molecular Sciences", "Frontiers in Immunology"]


def test_high_volume_journals_are_recognised_by_exact_title_only():
    assert all(quality.is_high_volume_journal(name) for name in HIGH_VOLUME)
    for name in ["Cell", "Materials Today", "Advanced Materials", "Life Science Alliance",
                 "Frontiers in Neuroendocrinology", "Frontiers of Physics", "Water Research",
                 "Astronomy and Astrophysics"]:
        assert not quality.is_high_volume_journal(name)
    # None of them is on the curated lists; listing one there would be a conflict.
    assert not [name for name in quality._HIGH_VOLUME_JOURNALS
                if quality._known_venue_tier(name) is not None]


def test_high_volume_journals_keep_one_slot_in_a_short_section():
    pool = [(row(i, name), .95 - i * .01) for i, name in enumerate(HIGH_VOLUME, 1)]
    pool.append((row(9, "Unlisted Field Journal"), .80))
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    picked = pick_top_per_section(pool, {"research": 6}, settings=settings(),
                                  score_features=features)
    assert sorted(article.id for article, _ in picked) == [1, 9]


@pytest.mark.parametrize("name, expected", [
    ("Scientific Reports", "unknown_journal"),
    ("Frontiers in Immunology", "unknown_journal"),
    ("Unlisted Field Journal", "published_journal"),
])
def test_citation_lookup_cannot_promote_a_high_volume_journal(name, expected):
    assert quality.source_bucket(row(1, name, venue_high_impact=True)) == expected


def test_unlisted_journals_do_not_displace_listed_sources():
    listed = [(row(i, source), .80) for i, source in enumerate(
        ["Nature", "Science", "Cell", "Physical Review Letters"], 1)]
    unlisted = [(row(i, f"Unlisted Journal {i}"), .99) for i in range(5, 9)]
    pool = sorted(unlisted + listed, key=lambda pair: -pair[1])
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    picked = pick_top_per_section(pool, {"research": 5}, settings=settings(),
                                  score_features=features)
    assert sorted(article.id for article, _ in picked) == [1, 2, 3, 4, 5]


def test_snapshots_recorded_before_the_fill_rule_replay_their_own_selection():
    from dailydigest.rank.snapshot import capture_selection_facts

    pool = [(row(i, f"Venue {i}"), .95) for i in range(1, 5)]
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    facts = capture_selection_facts([article for article, _ in pool])
    assert all(fact["is_unlisted_journal"] for fact in facts.values())
    current = pick_top_per_section(pool, {"research": 4}, settings=settings(),
                                   score_features=features, selection_facts=facts)
    for fact in facts.values():
        del fact["is_unlisted_journal"]
    recorded = pick_top_per_section(pool, {"research": 4}, settings=settings(),
                                    score_features=features, selection_facts=facts)
    assert (len(current), len(recorded)) == (4, 1)


@pytest.mark.parametrize("base", [.55, .65, .75, .85])
def test_same_preprint_status_and_topic_get_same_penalty_across_fields(base):
    cs = row(1, "arXiv cs.LG")
    physics = row(2, "arXiv cond-mat.soft")
    biology = row(3, "bioRxiv")
    assert quality.quality_adjusted_score(cs, base) == pytest.approx(
        quality.quality_adjusted_score(physics, base))
    assert quality.quality_adjusted_score(cs, base) == pytest.approx(
        quality.quality_adjusted_score(biology, base))


def test_cs_and_other_preprints_share_selection_budget():
    journals = [(row(i, source), .8) for i, source in enumerate(
        ["Nature", "Cell", "Science", "Nature Methods", "Nature Chemistry", "Nature Physics"], 10)]
    cs = [(row(i, f"arXiv cs.{category}"), .94 - i / 100)
          for i, category in enumerate(["LG", "AI", "CV"], 1)]
    physics = [(row(i, f"arXiv {category}"), score) for (article, score), i, category in zip(
        cs, range(1, 4), ["cond-mat.soft", "physics.optics", "quant-ph"], strict=True)]
    cs_result = pick_top_per_section(cs + journals, {"research": 6}, settings=settings())
    physics_result = pick_top_per_section(physics + journals, {"research": 6}, settings=settings())
    assert [item.id for item, _ in cs_result] == [item.id for item, _ in physics_result]


@pytest.mark.parametrize("observed_low", [False, True])
def test_unknown_and_observed_weak_require_raw_topic_fit_even_during_minimum_fill(observed_low):
    article = row(1, "Unlisted Computing Proceedings", venue_low_impact=observed_low)
    selected = pick_top_per_section([(article, .99)], {"research": 3},
                                   score_features={1: {"topic_score": .71}}, settings=settings())
    assert selected == []


def test_observed_weak_keeps_its_own_budget_while_unlisted_journals_fill():
    unknown = [(row(i, f"Unlisted proceedings {i}"), .95) for i in range(1, 5)]
    weak = [(row(i, f"Measured weak {i}", venue_low_impact=True), .94) for i in range(5, 9)]
    pool = unknown + weak
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    selected = pick_top_per_section(pool, {"research": 6}, score_features=features,
                                   settings=settings())
    assert sorted(quality.source_bucket(article) for article, _ in selected) == [
        "low_impact_journal", *["unknown_journal"] * 4]


def test_uploads_and_observed_weak_have_separate_bounded_budgets():
    pool = [(upload(i), .95) for i in range(1, 5)] + [
        (row(i, f"Measured weak {i}", venue_low_impact=True), .94) for i in range(5, 9)]
    features = {article.id: {"topic_score": .9} for article, _ in pool}
    selected = pick_top_per_section(pool, {"research": 6}, score_features=features,
                                   settings=settings())
    assert [quality.source_bucket(article) for article, _ in selected] == [
        "unknown_journal", "low_impact_journal"]


def test_explicit_configured_low_tier_keeps_weak_source_penalty_and_bucket(monkeypatch):
    from dailydigest.models import SourceSpec

    monkeypatch.setattr(quality, "_configured_sources_cached", lambda: {
        "weak journal": SourceSpec(name="Weak journal", kind="rss", section="research",
                                   quality_tier="low"),
    })
    weak = row(1, "Weak journal")
    assert quality.source_bucket(weak) == "low_impact_journal"
    assert quality.quality_adjusted_score(weak, .8) < .8
    assert not quality.is_high_quality_journal_source(weak)
    assert quality.venue_relevance_credit(weak) == 0


@pytest.mark.parametrize("venue", [
    "Physical Review Letters Plus", "Journal of Machine Learning Research Applications",
    "Advanced Materials Research (Deerfield Beach, Fla.)",
    "Angewandte Chemie (International ed. in English) Research",
    "Angewandte Chemie (International ed. in French)",
    "Small Ruminant Research (Weinheim an der Bergstrasse, Germany)",
    "Small (Weinheim an der Bergstrasse, Germany) Reports",
])
def test_alias_fixes_do_not_promote_similar_titles(venue):
    assert quality.recognized_research_venue(venue) is None
    assert quality.source_bucket(row(1, venue)) == "unknown_journal"


@pytest.mark.parametrize("source", ["PubMed (topics)", "OpenAlex (topics)"])
def test_missing_venue_cannot_escape_unknown_raw_floor_or_zero_budget(source):
    article = row(1, source)
    assert not pick_top_per_section([(article, .99)], {"research": 3}, settings=settings(),
                                    score_features={1: {"topic_score": .70}})
    assert not pick_top_per_section([(article, .99)], {"research": 3}, settings=settings(0),
                                    score_features={1: {"topic_score": .99}})


@pytest.mark.parametrize("catch_up", [False, True])
@pytest.mark.parametrize("source", ["bioRxiv", "arXiv cs.LG", "ChemRxiv"])
def test_explicit_zero_preprint_quota_cannot_be_bypassed_by_fill(source, catch_up):
    controls = settings()
    controls.max_preprint_research_frac = 0
    article = row(1, source)
    assert not pick_top_per_section([(article, .99)], {"research": 3}, settings=controls,
                                    catch_up=catch_up)


def test_observed_weak_cannot_keep_high_quality_reporting():
    article = row(1, "Nature", venue_low_impact=True)
    breakdown = quality.score_breakdown(article, .8)
    assert "High-quality source" not in breakdown.tags
    assert "high_quality_source" not in breakdown.quality_tags
    assert not any("high-quality" in reason.casefold() for reason in breakdown.why_shown)
