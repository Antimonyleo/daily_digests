"""Independent listing coverage is separate from reader utility or rank."""
import pytest

from dailydigest.rank.publisher_coverage import publisher_coverage


def reference():
    return {'source': 'https://example.org/toc', 'selection': 'All research articles',
            'items': [{'doi': '10.1234/ONE', 'published_at': '2026-11-01'},
                      {'doi': '10.1234/two', 'published_at': '2026-11-10'},
                      {'doi': '10.1234/outside', 'published_at': '2026-11-11'},
                      {'doi': '10.1234/undated'}]}


def test_coverage_uses_exact_published_dois_and_inclusive_reference_dates():
    pool = [{'url': 'https://doi.org/10.1234/one'},
            {'metadata': {'doi': '10.1234/one'}},
            {'url': 'https://doi.org/10.1234/twomore'},
            {'metadata': {'doi': '10.1101/other', 'published_doi': '10.1234/two'}}]
    corpus = {'profiles': [{'id': 'a', 'pool': pool}, {'id': 'b', 'pool': []}]}
    report = publisher_coverage(corpus, reference(), '2026-11-01', '2026-11-10')
    assert report['reference_count'] == 2
    assert report['profiles']['a'] == {'matched': ['10.1234/one'], 'missing': ['10.1234/two']}
    assert len(report['profiles']['b']['missing']) == 2
    assert report['undated'] == ['10.1234/undated']
    assert report['outside_window'] == ['10.1234/outside']
    assert report['release_approved'] is False


@pytest.mark.parametrize('doi', ['https://doi.org/10.1234/one', 'bad'])
def test_coverage_rejects_invalid_or_duplicate_reference(doi):
    ref = reference()
    ref['items'][1]['doi'] = doi
    with pytest.raises(ValueError, match='DOI'):
        publisher_coverage({'profiles': [{'id': 'a', 'pool': []}]}, ref, '2026-11-01', '2026-11-10')
