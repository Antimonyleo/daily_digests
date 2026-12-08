"""Article identity and completed contributions survive incidental wording."""
from types import SimpleNamespace

import pytest

from dailydigest.ingest import rss
from dailydigest.rank import source_quality as quality


def _entry_metadata(entry):
    return rss._entry_metadata(entry)


def row(title="Programmable DNA assemblies", abstract=None, **metadata):
    return SimpleNamespace(
        title=title, abstract=abstract or "We develop a programmable DNA assembly method and evaluate its experimental performance.",
        source="Nature", section="research", metadata=metadata, id=1, url="https://example.test/paper",
    )


@pytest.mark.parametrize("title", [
    "Correction of sequence errors in programmable DNA assemblies",
    "Correction of protein design biases using experimental measurements",
])
def test_error_correction_research_remains_eligible(title):
    from dailydigest.pipeline import _quality_gate

    article = row(title)
    assert not quality.should_skip_item(article)
    assert _quality_gate([article])[0] == [article]


@pytest.mark.parametrize("metadata", [
    {"is_retracted": True}, {"publication_types": ["Retracted Publication"]},
    {"publication_types": ["Editorial"]}, {"publication_types": ["News"]},
    {"publication_types": ["Published Erratum"]}, {"work_type": "correction"},
])
def test_explicit_publication_exclusions_reach_serving_quality_gate(metadata):
    from dailydigest.pipeline import _quality_gate

    article = row(**metadata)
    assert quality.is_non_research_content(article)
    assert quality.should_skip_item(article)
    assert _quality_gate([article])[0] == []


def test_malformed_or_topical_metadata_does_not_exclude_primary_research():
    for metadata in [{"is_retracted": "false"}, {"publication_types": "Editorial"},
                     {"publication_types": [None, {"genre": "Editorial"}]},
                     {"work_type": "journal-article"}]:
        assert not quality.should_skip_item(row(**metadata))
