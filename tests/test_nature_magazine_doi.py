"""Springer Nature magazine content (news, comment, highlights) has its own DOI family.

Nature's research feed mixes papers (10.1038/s41586-...) with magazine pieces
(10.1038/d41586-...). The feed declares no genre for either, so the DOI is the
publisher's own structural signal that a piece is not a research paper.
"""
from types import SimpleNamespace

import pytest

from dailydigest.rank import source_quality as quality

TEASER = 'A rare runaway pulsar hurtles away from home, and astronomers report new measurements.'


def nature(doi=None, *, url='https://www.nature.com/articles/x', section='research', authors='Ada Lovelace', **metadata):
    if doi:
        metadata['doi'] = doi
    return SimpleNamespace(title='A rare runaway pulsar hurtles away from home', abstract=TEASER,
                           section=section, source='Nature', url=url, external_id='x', authors=authors,
                           metadata=metadata)


@pytest.mark.parametrize('doi', ['10.1038/d41586-026-03915-1', '10.1038/D41573-026-00201-7',
                                 'https://doi.org/10.1038/d41591-026-00012-3'])
def test_magazine_dois_are_news_not_research(doi):
    row = nature(doi)
    evidence = quality.research_exclusion_metadata(row)
    assert evidence['publication_types'] == ['news']
    assert evidence['publication_type_evidence'] == [
        {'field': 'doi_prefix', 'value': '10.1038/' + doi.lower().rsplit('10.1038/', 1)[1].split('-')[0]}]
    assert quality.should_skip_item(row)


def test_magazine_doi_in_the_article_url_counts_too():
    row = nature(url='https://www.nature.com/articles/d41586-026-03994-0')
    assert quality.research_exclusion_metadata(row)['publication_types'] == ['news']


@pytest.mark.parametrize('doi', ['10.1038/s41586-026-11500-9', '10.1038/s41467-026-00001-2',
                                 '10.1126/science.d41586', '10.1039/d4sc01234a'])
def test_research_papers_and_other_publishers_are_untouched(doi):
    row = nature(doi)
    assert quality.research_exclusion_metadata(row) == {}
    assert not quality.should_skip_item(row)


def test_outside_research_the_doi_changes_nothing():
    assert quality.research_exclusion_metadata(nature('10.1038/d41586-026-03915-1', section='world')) == {}


# Springer Nature research feeds list authors for every paper. An unsigned
# s-numbered item is an editorial, news piece, primer or research briefing
# (seen 2026-12-13: "Engineering life and matter with synthetic biology",
# Nature Nanotechnology, ranked first for a DNA nanotechnology reader).
@pytest.mark.parametrize('where', [{'doi': '10.1038/s41565-026-02368-x'},
                                   {'url': 'https://www.nature.com/articles/s41587-026-03001-2'}])
@pytest.mark.parametrize('authors', ['', '   ', None])
def test_unsigned_springer_nature_pieces_are_not_research(where, authors):
    row = nature(where.get('doi'), url=where.get('url', 'https://www.nature.com/articles/x'), authors=authors)
    assert quality.is_non_research_content(row)
    assert quality.should_skip_item(row)


@pytest.mark.parametrize('doi', ['10.1038/s41565-026-02368-x', '10.1039/d4sc01234a', '10.1093/nar/gkae001'])
def test_signed_papers_and_other_publishers_without_bylines_stay(doi):
    assert not quality.should_skip_item(nature(doi))
    if not doi.startswith('10.1038/'):
        # Nucleic Acids Research and RSC feeds never list authors.
        assert not quality.should_skip_item(nature(doi, authors=''))


def test_unsigned_rule_is_research_only():
    assert not quality.is_non_research_content(nature('10.1038/s41565-026-02368-x', authors='', section='world'))
