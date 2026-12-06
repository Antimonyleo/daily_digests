"""Journal TOC feeds without abstracts are filled by DOI from public indexes (fakes only)."""
import importlib.util
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from dailydigest.abstract_fill import (
    CROSSREF_WORKS, MIN_ABSTRACT_CHARS, OPENALEX_WORKS, fill_missing_abstracts, missing_abstract_doi,
)

SPEC = importlib.util.spec_from_file_location('collector_fill', Path(__file__).parents[1] / 'browser/collect_sources.py')
collector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collector)

ABSTRACT = ("We report a fictional catalytic platform that converts a simple scaffold into many chiral "
            "tertiary alcohols, and we show that the selectivity holds across forty substrates.")
CITATION = "Science, Volume 394, Issue 6828 , Page 1090-1095, December 2026."


def toc_item(doi, *, abstract=CITATION, title='A fictional TOC paper', **metadata):
    return {'source': 'Science', 'section': 'research', 'external_id': doi[-6:],
            'url': f'https://www.science.org/doi/abs/{doi}?af=R', 'title': title, 'abstract': abstract,
            'authors': 'A. Author', 'published_at': '2026-12-03T00:00:00+00:00',
            'metadata': {'doi': doi, **metadata}}


def inverted(text):
    index = {}
    for position, word in enumerate(text.split()):
        index.setdefault(word, []).append(position)
    return index


class FakeIndex:
    """Records requests; answers from fixed OpenAlex works and Crossref messages."""

    def __init__(self, works=(), crossref=None, fail=False):
        self.works = {work['doi'].removeprefix('https://doi.org/'): work for work in works}
        self.crossref = crossref or {}
        self.fail = fail
        self.calls = []

    def __call__(self, url, params=None):
        self.calls.append((url, params))
        if self.fail:
            raise OSError('network down')
        if url == OPENALEX_WORKS:
            requested = params['filter'].removeprefix('doi:').split('|')
            return {'results': [self.works[doi] for doi in requested if doi in self.works]}
        doi = url.removeprefix(CROSSREF_WORKS).replace('%2F', '/')
        if doi in self.crossref:
            return {'message': self.crossref[doi]}
        raise OSError('404')


def work(doi, abstract=ABSTRACT, kind='article', oa=None):
    return {'doi': f'https://doi.org/{doi}', 'type': kind,
            'abstract_inverted_index': inverted(abstract) if abstract else None, 'best_oa_location': oa}


def test_toc_citation_line_is_replaced_by_the_indexed_abstract_with_its_source():
    item = toc_item('10.1126/science.aaa0001')
    index = FakeIndex([work('10.1126/science.aaa0001', kind='review', oa={
        'is_oa': True, 'landing_page_url': 'https://repository.example/paper', 'version': 'acceptedVersion'})])
    summary = fill_missing_abstracts([item], index)
    assert item['abstract'] == ABSTRACT
    assert item['metadata']['abstract_source'] == {'name': 'OpenAlex', 'doi': '10.1126/science.aaa0001'}
    assert item['metadata']['work_type'] == 'review'
    assert item['metadata']['best_oa_location'] == {
        'is_oa': True, 'landing_page_url': 'https://repository.example/paper', 'version': 'acceptedVersion'}
    assert summary == {'missing': 1, 'filled': 1, 'open_copies': 1, 'requests': 1, 'failed_requests': 0}
    # Only the DOI is sent.
    assert index.calls == [(OPENALEX_WORKS, {'filter': 'doi:10.1126/science.aaa0001', 'per-page': '50',
                                             'select': 'doi,type,abstract_inverted_index,best_oa_location'})]


def test_items_with_real_abstracts_or_no_doi_are_never_looked_up():
    real = toc_item('10.1038/real', abstract='Abstract: ' + ABSTRACT)
    no_doi = {'source': 'News', 'section': 'industry', 'external_id': 'n1', 'url': 'https://news.example/a',
              'title': 'A teaser', 'abstract': 'Short teaser.', 'metadata': {}}
    assert missing_abstract_doi(real) is None and missing_abstract_doi(no_doi) is None
    index = FakeIndex()
    assert fill_missing_abstracts([real, no_doi], index)['missing'] == 0
    assert index.calls == [] and real['abstract'] == 'Abstract: ' + ABSTRACT


def test_crossref_fills_what_openalex_lacks_and_its_markup_is_removed():
    item = toc_item('10.1056/nejmoa0001', abstract='New England Journal of Medicine, Ahead of Print.')
    jats = '<jats:title>Abstract</jats:title><jats:p>\n  ' + ABSTRACT.replace('chiral', '<jats:italic>chiral</jats:italic>') + '</jats:p>'
    index = FakeIndex([work('10.1056/nejmoa0001', abstract=None)],
                      crossref={'10.1056/nejmoa0001': {'DOI': '10.1056/NEJMoa0001', 'abstract': jats}})
    fill_missing_abstracts([item], index)
    assert item['abstract'] == ABSTRACT
    assert item['metadata']['abstract_source']['name'] == 'Crossref'
    assert item['metadata']['work_type'] == 'article'


@pytest.mark.parametrize('answer', ['wrong-doi', 'title', 'short'])
def test_mismatched_or_unusable_answers_leave_the_feed_record_unchanged(answer):
    item = toc_item('10.1126/science.aaa0002', title='The exact fictional title of this paper')
    if answer == 'wrong-doi':
        index = FakeIndex([work('10.1126/science.other')],
                          crossref={'10.1126/science.aaa0002': {'DOI': '10.1126/science.other', 'abstract': ABSTRACT}})
        index.works['10.1126/science.aaa0002'] = work('10.1126/science.other')
    elif answer == 'title':
        index = FakeIndex([work('10.1126/science.aaa0002', abstract='The exact fictional title of this paper')])
    else:
        index = FakeIndex([work('10.1126/science.aaa0002', abstract='Too short to be an abstract.')])
    before = json.loads(json.dumps(item))
    fill_missing_abstracts([item], index)
    assert item['abstract'] == before['abstract']
    assert 'abstract_source' not in item['metadata']


def test_a_lookup_failure_changes_nothing_and_is_counted():
    items = [toc_item(f'10.1126/science.f{i}') for i in range(3)]
    before = json.loads(json.dumps(items))
    summary = fill_missing_abstracts(items, FakeIndex(fail=True))
    assert items == before
    assert summary['filled'] == 0 and summary['failed_requests'] == summary['requests'] == 4


def test_feed_declared_type_and_open_copy_are_kept():
    item = toc_item('10.1126/science.aaa0003', work_type='editorial',
                    best_oa_location={'is_oa': True, 'landing_page_url': 'https://feed.example/own'})
    index = FakeIndex([work('10.1126/science.aaa0003', kind='article', oa={
        'is_oa': True, 'landing_page_url': 'https://other.example/copy'})])
    fill_missing_abstracts([item], index)
    assert item['metadata']['work_type'] == 'editorial'
    assert item['metadata']['best_oa_location']['landing_page_url'] == 'https://feed.example/own'


def test_dois_are_batched_fifty_per_openalex_request_and_shared_copies_fill_together():
    items = [toc_item(f'10.1126/sciadv.b{i:03d}') for i in range(120)]
    items.append(toc_item('10.1126/sciadv.b000'))  # The same paper in a second feed.
    index = FakeIndex([work(f'10.1126/sciadv.b{i:03d}') for i in range(120)])
    summary = fill_missing_abstracts(items, index)
    sizes = [len(params['filter'].split('|')) for url, params in index.calls if url == OPENALEX_WORKS]
    assert sizes == [50, 50, 20]
    assert summary['filled'] == 121 and all(item['abstract'] == ABSTRACT for item in items)


def test_collector_fills_only_successful_rss_records_and_still_validates():
    now = datetime.now(timezone.utc)
    record = lambda kind, items, status='ok': {
        'kind': kind, 'section': 'research', 'url': f'https://example.test/{kind}', 'category': None,
        'days': 21, 'status': status, 'fetched_at': now.isoformat() if status == 'ok' else None, 'items': items}
    science = toc_item('10.1126/science.aaa0004')
    arxiv = {**toc_item('10.48550/arxiv.2612.00001'), 'source': 'arXiv', 'abstract': ''}
    report = {'version': 1, 'public_only': True, 'generated_at': now.isoformat(), 'days': 21,
              'sources': {'Science': record('rss', [science]), 'arXiv': record('arxiv', [arxiv])}}
    index = FakeIndex([work('10.1126/science.aaa0004'), work('10.48550/arxiv.2612.00001')])
    collector.fill_abstracts(report, index)
    assert report['sources']['Science']['items'][0]['abstract'] == ABSTRACT
    assert report['sources']['arXiv']['items'][0]['abstract'] == ''
    assert report['abstract_fill']['filled'] == 1
    assert collector.validate_report(report)['fresh_ok'] == 2


def test_collector_records_an_unexpected_fill_error_without_failing(monkeypatch):
    import dailydigest.abstract_fill as module

    report = {'sources': {'Science': {'kind': 'rss', 'status': 'ok', 'items': [toc_item('10.1126/x.1')]}}}

    def broken(items, get_json=None):
        raise RuntimeError('boom')

    monkeypatch.setattr(module, 'fill_missing_abstracts', broken)
    collector.fill_abstracts(report)
    assert report['abstract_fill'] == {'error': 'RuntimeError: boom'}
    assert report['sources']['Science']['items'][0]['abstract'] == CITATION


def test_filled_item_replaces_a_stored_citation_line_and_renders_with_its_source(tmp_path, monkeypatch):
    from dailydigest import store, web
    from dailydigest.models import Item
    from tests.test_web import _request

    profile = tmp_path / 'profile.yaml'
    profile.write_text('name: Ada\nbio: Researcher.\nkeywords: []\ndownweight: []\n')
    monkeypatch.setattr(web, '_get_profile_path', lambda: profile)
    monkeypatch.setattr(web, '_digest_id', lambda: '2026-12-05')
    store.init_db()
    stale = toc_item('10.1126/science.aaa0005')
    store.upsert_items([Item.model_validate(stale)])
    filled = toc_item('10.1126/science.aaa0005')
    fill_missing_abstracts([filled], FakeIndex([work('10.1126/science.aaa0005', oa={
        'is_oa': True, 'landing_page_url': 'https://repository.example/aaa0005', 'version': 'acceptedVersion'})]))
    store.upsert_items([Item.model_validate(filled)])
    with store.session_scope() as session:
        row = session.query(store.ItemRow).one()
        assert row.abstract == ABSTRACT
        assert json.loads(row.metadata_json)['abstract_source']['name'] == 'OpenAlex'
        row.digest_id, row.score, row.item_label = '2026-12-05', .8, 'R1'
        session.add(store.DigestRow(id='2026-12-05', item_count=1))
    html = web.index(_request()).body.decode()
    assert 'Abstract <span class="abstract-source">via OpenAlex</span>' in html
    assert 'forty substrates' in html
    assert 'Read accepted manuscript' in html and 'https://repository.example/aaa0005' in html
    assert 'Title only; fit needs checking' not in html
    assert 'Volume 394' not in html
    assert len(ABSTRACT) >= MIN_ABSTRACT_CHARS
