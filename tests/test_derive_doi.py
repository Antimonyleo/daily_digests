"""A record's own DOI, read from its URL, external id or stored metadata."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from dailydigest.publications import derive_doi
from dailydigest.store import ItemRow


def _item(title: str, url: str, published_at=None) -> ItemRow:
    return ItemRow(
        id=abs(hash(title)) % 100000,
        source="Test",
        section="research",
        external_id=title,
        url=url,
        title=title,
        abstract="abstract",
        published_at=published_at or datetime.now(timezone.utc),
    )


def test_derive_doi_from_url():
    row = _item("A", "https://doi.org/10.1038/s41586-024-12345-6")
    assert derive_doi(row) == "10.1038/s41586-024-12345-6"


@pytest.mark.parametrize(("url", "expected"), [
    ("https://journals.aps.org/prl/abstract/10.1103/example?ref=10.5555/cited", "10.1103/example"),
    ("https://journals.plos.org/plosone/article?id=10.1371/example&ref=10.5555/cited", "10.1371/example"),
    ("https://publisher.example/citation/10.5555/cited", None),
])
def test_article_urls_enrich_only_the_identified_paper(url, expected):
    assert derive_doi(_item("A", url)) == expected


def test_derive_doi_from_persisted_metadata():
    row = _item("A", "https://pubmed.ncbi.nlm.nih.gov/12345/")
    row.metadata_json = '{"doi":"10.1234/rna.1"}'

    assert derive_doi(row) == "10.1234/rna.1"


def test_derive_doi_none_when_absent():
    assert derive_doi(_item("A", "https://www.nature.com/articles/xyz")) is None
