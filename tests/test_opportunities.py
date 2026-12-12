from __future__ import annotations

from datetime import date

import pytest
import yaml

from dailydigest.models import Item


def _profile_payload() -> dict:
    return {
        "description": (
            "I am a postdoctoral researcher at a nonprofit university working "
            "on RNA nanotechnology and therapeutic delivery."
        ),
        "career_stage": "postdoctoral researcher",
        "institution_type": "nonprofit university",
        "country": "United States",
        "applicant_role": "fellow or co-investigator",
        "opportunity_types": ["fellowship", "travel_support"],
        "event_types": ["conference", "workshop"],
        "event_regions": ["North America", "online"],
        "event_formats": ["in_person", "online"],
        "requires_travel_support": True,
        "minimum_lead_days": 14,
    }


def test_opportunity_profile_round_trips_from_private_yaml(tmp_path):
    from dailydigest.opportunities import load_opportunity_profile

    path = tmp_path / "opportunities.yaml"
    path.write_text(yaml.safe_dump(_profile_payload(), sort_keys=False))

    profile = load_opportunity_profile(path)

    assert profile.career_stage == "postdoctoral researcher"
    assert profile.opportunity_types == ["fellowship", "travel_support"]
    assert profile.minimum_lead_days == 14


def test_opportunity_profile_accepts_structured_fields_without_legacy_description():
    from dailydigest.opportunities import OpportunityProfile

    payload = _profile_payload()
    payload.pop("description")

    profile = OpportunityProfile(**payload)

    assert profile.description == ""


def test_default_deadline_clock_uses_reader_local_date(monkeypatch):
    from dailydigest import opportunities as opportunities_mod
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**_profile_payload()).model_copy(
        update={"minimum_lead_days": 2}
    )
    monkeypatch.setattr(
        opportunities_mod, "user_local_date", lambda: date(2026, 8, 23)
    )

    result = assess_opportunity(
        {"status": "open", "deadline": "2026-08-25"}, profile
    )

    assert result.actionable is True


def test_opportunity_metadata_updates_and_keeps_immutable_change_history():
    from dailydigest.store import (
        ItemRow,
        item_metadata,
        opportunity_history,
        recent_items,
        session_scope,
        upsert_items,
    )

    first = Item(
        source="Grants.gov",
        section="opportunities",
        external_id="GRANT-1",
        url="https://grants.gov/opportunity/1",
        title="RNA delivery research grant",
        abstract="Supports research on RNA delivery systems.",
        metadata={
            "opportunity_type": "grant",
            "status": "open",
            "deadline": "2026-10-01",
            "amount_min": 100000,
            "amount_max": 500000,
            "currency": "USD",
            "official": True,
        },
    )
    assert upsert_items([first]) == 1
    row = next(row for row in recent_items(days=2) if row.external_id == "GRANT-1")
    assert item_metadata(row)["deadline"] == "2026-10-01"
    assert len(opportunity_history(int(row.id))) == 1

    # Re-verifying identical details is idempotent in immutable history.
    reverified = first.model_copy(
        update={"metadata": {**first.metadata, "verified_at": "2026-08-11T08:00:00Z"}}
    )
    assert upsert_items([reverified]) == 0
    assert len(opportunity_history(int(row.id))) == 1

    changed = first.model_copy(update={"metadata": {**first.metadata, "deadline": "2026-10-15"}})
    assert upsert_items([changed]) == 0

    updated = next(row for row in recent_items(days=2) if row.external_id == "GRANT-1")
    assert item_metadata(updated)["deadline"] == "2026-10-15"
    assert [entry["deadline"] for entry in opportunity_history(int(row.id))] == [
        "2026-10-01",
        "2026-10-15",
    ]

    with session_scope() as session:
        stored = session.get(ItemRow, int(row.id))
        stored.summary = "Summary of the old opportunity text."
        stored.summary_signature = "old-signature"
        stored.summary_backend = "api"

    renamed = changed.model_copy(
        update={"title": "Updated RNA delivery research grant"}
    )
    assert upsert_items([renamed]) == 0
    refreshed = next(r for r in recent_items(days=2) if r.external_id == "GRANT-1")
    assert refreshed.summary == ""
    assert refreshed.summary_signature is None
    assert refreshed.summary_backend is None


def test_known_flag_retires_an_active_standing_opportunity():
    """A manual "I know this" wins over the standing-shortlist policy."""
    from dailydigest.store import (
        exclude_known_items,
        exclude_previously_shown,
        recent_items,
        set_item_known,
        upsert_items,
        write_digest,
    )

    item = Item(
        source="Grants.gov",
        section="opportunities",
        external_id="KNOWN-1",
        url="https://grants.gov/opportunity/known",
        title="RNA research opportunity",
        abstract="Support for RNA research and technology development.",
        metadata={"status": "open", "deadline": "2026-10-01", "official": True},
    )
    upsert_items([item])
    row = next(r for r in recent_items(days=2) if r.external_id == "KNOWN-1")
    write_digest("2026-08-11", [("F1", int(row.id), 0.9)])
    assert exclude_previously_shown([row]) == [row]

    set_item_known(int(row.id), True)

    assert exclude_known_items(exclude_previously_shown([row])) == []


def test_assessment_filters_ineligible_closed_and_too_soon_items():
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(
        description=(
            "I am a postdoctoral researcher at a US university working on RNA "
            "nanotechnology and colloidal self-assembly."
        ),
        career_stage="postdoctoral researcher",
        institution_type="university",
        country="United States",
        applicant_role="principal investigator or co-investigator",
        opportunity_types=["grant", "fellowship"],
        minimum_lead_days=7,
    )
    base = {
        "status": "open",
        "opportunity_type": "grant",
        "deadline": "2026-09-15",
        "official": True,
        "eligibility_tags": ["Public and State controlled institutions of higher education"],
    }

    likely = assess_opportunity(base, profile, today=date(2026, 8, 10))
    assert likely.actionable is True
    assert likely.eligibility == "likely"

    cooperative = assess_opportunity(
        {**base, "opportunity_type": "cooperative_agreement"},
        profile,
        today=date(2026, 8, 10),
    )
    assert cooperative.actionable is True

    unrestricted = assess_opportunity(
        {**base, "eligibility_tags": ["Unrestricted (open to any type of entity)"]},
        profile,
        today=date(2026, 8, 10),
    )
    assert unrestricted.actionable is True
    assert unrestricted.eligibility == "likely"

    non_us_profile = profile.model_copy(update={"country": "Germany"})
    domestic_only = assess_opportunity(
        {
            **base,
            "eligibility_description": "Applicants must be domestic only.",
        },
        non_us_profile,
        today=date(2026, 8, 10),
    )
    assert domestic_only.actionable is False
    assert "country" in domestic_only.reason

    wrong_institution = assess_opportunity(
        {**base, "eligibility_tags": ["Small businesses"]},
        profile,
        today=date(2026, 8, 10),
    )
    assert wrong_institution.actionable is False
    assert wrong_institution.eligibility == "unlikely"

    too_soon = assess_opportunity(
        {**base, "deadline": "2026-08-12"}, profile, today=date(2026, 8, 10)
    )
    assert too_soon.actionable is False
    assert "lead time" in too_soon.reason

    closed = assess_opportunity({**base, "status": "closed"}, profile, today=date(2026, 8, 10))
    assert closed.actionable is False

    event = {
        "record_type": "event",
        "status": "open",
        "event_type": "workshop",
        "format": "in_person",
        "location": "EMBL Heidelberg",
        "deadline": "2026-09-15",
    }
    profile_with_region = profile.model_copy(
        update={
            "event_types": ["workshop"],
            "event_formats": ["in_person"],
            "event_regions": ["North America"],
        }
    )
    outside_region = assess_opportunity(event, profile_with_region, today=date(2026, 8, 10))
    assert outside_region.actionable is False
    assert "location" in outside_region.reason


def test_unofficial_opportunity_never_gets_affirmative_eligibility():
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**_profile_payload())
    result = assess_opportunity(
        {
            "status": "open",
            "official": False,
            "opportunity_type": "fellowship",
            "deadline": "2026-10-15",
            "eligibility_tags": ["Unrestricted (open to any type of entity)"],
        },
        profile,
        today=date(2026, 8, 10),
    )

    assert result.actionable is True
    assert result.eligibility == "unknown"
    assert "official" in result.reason


@pytest.mark.parametrize(
    "tags",
    [["Unrestricted (open to any type of entity)"], ["Private institutions of higher education"]],
)
@pytest.mark.parametrize(
    "eligibility_text",
    ["", "Applicants must have research experience.", "Foreign institutions are not eligible."],
)
def test_foreign_country_eligibility_is_not_inferred_from_applicant_type(tags, eligibility_text):
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**{**_profile_payload(), "country": "Germany"})
    result = assess_opportunity(
        {
            "official": True,
            "eligibility_tags": tags,
            "eligibility_description": eligibility_text,
        },
        profile,
    )

    assert result.eligibility != "likely"


@pytest.mark.parametrize(
    "eligibility_text",
    ["Applicants must be domestic only.", "Domestic only; foreign institutions are not eligible."],
)
def test_unrestricted_applicant_types_do_not_override_domestic_only_restriction(eligibility_text):
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**{**_profile_payload(), "country": "Germany"})
    result = assess_opportunity(
        {
            "official": True,
            "eligibility_tags": ["Unrestricted (open to any type of entity)"],
            "eligibility_description": eligibility_text,
        },
        profile,
    )

    assert result.actionable is False
    assert result.eligibility == "unlikely"


@pytest.mark.parametrize(
    "eligibility_text",
    [
        "Eligibility is not domestic only; foreign institutions may apply.",
        "Applicants are not limited to U.S. only.",
        "There is no domestic only requirement; foreign institutions may apply.",
    ],
)
def test_negated_country_restrictions_remain_unknown(eligibility_text):
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**{**_profile_payload(), "country": "Germany"})
    result = assess_opportunity(
        {
            "official": True,
            "eligibility_tags": ["Unrestricted (open to any type of entity)"],
            "eligibility_description": eligibility_text,
        },
        profile,
    )

    assert result.actionable is True
    assert result.eligibility == "unknown"


def test_event_date_must_leave_enough_lead_time():
    from dailydigest.opportunities import OpportunityProfile, assess_opportunity

    profile = OpportunityProfile(**_profile_payload())
    event = {
        "record_type": "event",
        "status": "open",
        "official": True,
        "event_type": "workshop",
        "format": "online",
        "event_start": "2026-08-15",
    }

    result = assess_opportunity(event, profile, today=date(2026, 8, 10))

    assert result.actionable is False
    assert "lead time" in result.reason


def test_event_section_is_not_treated_as_an_opportunity_without_record_type(monkeypatch):
    import json
    from types import SimpleNamespace

    from dailydigest import pipeline as pipeline_mod
    from dailydigest.opportunities import OpportunityProfile

    profile = OpportunityProfile(**_profile_payload())
    row = SimpleNamespace(
        id=1,
        section="events",
        metadata_json=json.dumps(
            {
                "status": "open",
                "official": True,
                "event_type": "workshop",
                "format": "online",
                "event_start": "2026-08-01",
            }
        ),
    )
    monkeypatch.setattr(pipeline_mod, "user_local_date", lambda: date(2026, 8, 10))

    kept = pipeline_mod._filter_actionable_opportunities([(row, 0.8)], profile)

    assert kept == []


def test_structured_profile_affects_only_opportunity_ordering(monkeypatch):
    import numpy as np

    from dailydigest.opportunities import OpportunityProfile
    from dailydigest.pipeline import _apply_opportunity_profile_relevance
    from dailydigest.rank.ranker import _row_feature_key
    from dailydigest.store import ItemRow

    profile = OpportunityProfile(
        description=(
            "I am a postdoctoral researcher developing RNA nanotechnology at "
            "a university and seeking relevant research support."
        ),
        career_stage="postdoctoral researcher",
        institution_type="university",
        country="United States",
        applicant_role="fellow or co-investigator",
    )
    matching = ItemRow(
        id=1,
        source="Official",
        section="opportunities",
        external_id="match",
        url="https://example.org/match",
        title="RNA nanotechnology fellowship",
    )
    unrelated = ItemRow(
        id=2,
        source="Official",
        section="opportunities",
        external_id="other",
        url="https://example.org/other",
        title="Unrelated fellowship",
    )
    research = ItemRow(
        id=3,
        source="Journal",
        section="research",
        external_id="paper",
        url="https://example.org/paper",
        title="Research paper",
    )
    embedded_queries = []

    def fake_embed_texts(texts, is_query=True):
        embedded_queries.extend(texts)
        return np.array([[1.0, 0.0]], dtype=np.float32)

    monkeypatch.setattr(
        "dailydigest.rank.embed.embed_texts",
        fake_embed_texts,
    )
    monkeypatch.setattr(
        "dailydigest.rank.embedding_cache.embed_item_rows",
        lambda rows: np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32),
    )
    features = {}

    adjusted = _apply_opportunity_profile_relevance(
        [(matching, 0.5), (unrelated, 0.5), (research, 0.5)], features, profile
    )

    assert adjusted[0][1] == pytest.approx(0.6)
    assert adjusted[1][1] == pytest.approx(0.5)
    assert adjusted[2][1] == pytest.approx(0.5)
    assert features[_row_feature_key(matching)]["opportunity_profile_score"] == 1.0
    assert "postdoctoral researcher" in embedded_queries[0]
    assert "United States" in embedded_queries[0]


def _reader(institution, country="United States"):
    from dailydigest.opportunities import OpportunityProfile

    return OpportunityProfile(**{**_profile_payload(), "institution_type": institution, "country": country,
                                 "opportunity_types": [], "minimum_lead_days": 0})


@pytest.mark.parametrize("institution, tag", [
    ("government lab", "Native American tribal governments (Federally recognized)"),
    ("government research institute", "Public and State controlled institutions of higher education"),
    ("government research institute", "State governments"),
    ("nonprofit research institute", "Private institutions of higher education"),
    ("university", "Nonprofits having a 501(c)(3) status with the IRS, other than institutions of higher education"),
])
def test_applicant_types_naming_another_type_are_not_affirmative(institution, tag):
    from dailydigest.opportunities import assess_opportunity

    metadata = {"status": "open", "official": True, "eligibility_tags": [tag]}
    assert assess_opportunity(metadata, _reader(institution)).eligibility != "likely"


@pytest.mark.parametrize("institution, tag", [
    ("university", "Public and State controlled institutions of higher education"),
    ("nonprofit research institute", "Nonprofits having a 501(c)(3) status with the IRS, other than institutions of higher education"),
    ("small company", "Small businesses"),
])
def test_matching_official_applicant_type_is_still_likely(institution, tag):
    from dailydigest.opportunities import assess_opportunity

    metadata = {"status": "open", "official": True, "eligibility_tags": [tag]}
    assert assess_opportunity(metadata, _reader(institution)).eligibility == "likely"


@pytest.mark.parametrize("country", ["U.S.A.", "America", "usa"])
def test_any_us_spelling_keeps_domestic_only_calls(country):
    from dailydigest.opportunities import assess_opportunity

    metadata = {"status": "open", "eligibility_description": "U.S. only."}
    assert assess_opportunity(metadata, _reader("university", country)).actionable


def test_expired_announcement_without_a_deadline_is_not_actionable():
    from dailydigest.opportunities import assess_opportunity

    metadata = {"status": "open", "deadline": None, "expires": "2026-10-30"}
    result = assess_opportunity(metadata, _reader("university"), today=date(2026, 11, 3))
    assert not result.actionable and "expired" in result.reason
    assert assess_opportunity(metadata, _reader("university"), today=date(2026, 10, 30)).actionable


@pytest.mark.parametrize("country", ["United States (US)", "Unknown location", "United States", "Canada"])
def test_unknown_country_is_not_proof_of_foreign_status(country):
    from dailydigest.opportunities import assess_opportunity, funding_regions

    reader = _reader("university", country)
    metadata = {"status": "open", "official": True, "eligibility_description": "U.S. only."}
    result = assess_opportunity(metadata, reader)
    assert result.actionable is (country != "Canada")
    if country == "Unknown location":
        assert funding_regions(country) is None and result.eligibility == "unknown"
    elif country != "Canada":
        assert funding_regions(country) == {"us"}
