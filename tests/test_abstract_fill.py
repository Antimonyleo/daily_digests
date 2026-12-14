"""Journal TOC feeds without abstracts are filled by DOI from public indexes (fakes only)."""
import importlib.util
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from dailydigest.abstract_fill import (
    CROSSREF_WORKS, EUROPE_PMC, MIN_ABSTRACT_CHARS, OPENALEX_WORKS, fill_missing_abstracts, missing_abstract_doi,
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

    def __init__(self, works=(), crossref=None, fail=False, europe_pmc=None):
        self.works = {work['doi'].removeprefix('https://doi.org/'): work for work in works}
        self.crossref = crossref or {}
        self.europe_pmc = europe_pmc or {}
        self.fail = fail
        self.calls = []

    def __call__(self, url, params=None):
        self.calls.append((url, params))
        if self.fail:
            raise OSError('network down')
        if url == OPENALEX_WORKS:
            requested = params['filter'].removeprefix('doi:').split('|')
            return {'results': [self.works[doi] for doi in requested if doi in self.works]}
        if url == EUROPE_PMC:
            asked = [term.removeprefix('DOI:"').removesuffix('"') for term in params['query'].split(' OR ')]
            return {'resultList': {'result': [{'doi': doi.upper(), 'abstractText': self.europe_pmc[doi]}
                                              for doi in asked if doi in self.europe_pmc]}}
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
    # One OpenAlex batch, Crossref per DOI, one Europe PMC batch tried twice; no
    # reason is recorded for a paper whose lookups failed.
    assert summary['filled'] == 0 and summary['failed_requests'] == summary['requests'] == 6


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


def test_open_copies_are_added_to_papers_whose_feed_already_has_an_abstract():
    copy = {'is_oa': True, 'version': 'acceptedVersion', 'landing_page_url': 'https://repository.example/1'}
    own = 'Abstract: ' + ABSTRACT
    paywalled = toc_item('10.1021/jacs.c0001', abstract=own)
    unindexed = toc_item('10.1021/jacs.c0002', abstract=own)
    declared = toc_item('10.1021/jacs.c0003', abstract=own,
                        best_oa_location={'is_oa': True, 'landing_page_url': 'https://feed.example/own'})
    index = FakeIndex([work('10.1021/jacs.c0001', abstract='A different indexed abstract. ' + ABSTRACT,
                            kind='review', oa=copy)], crossref={'10.1021/jacs.c0002': {'DOI': '10.1021/jacs.c0002'}})
    checked = set()
    summary = fill_missing_abstracts([paywalled, unindexed, declared], index, open_copies=True, checked=checked)
    assert paywalled['metadata'] == {'doi': '10.1021/jacs.c0001', 'best_oa_location': copy}
    assert paywalled['abstract'] == own  # The feed's abstract and article type stay.
    assert 'best_oa_location' not in unindexed['metadata']
    assert declared['metadata']['best_oa_location']['landing_page_url'] == 'https://feed.example/own'
    assert [(url, params['select']) for url, params in index.calls] == [(OPENALEX_WORKS, 'doi,best_oa_location')]
    assert checked == {'10.1021/jacs.c0001', '10.1021/jacs.c0002'}
    assert summary == {'missing': 0, 'filled': 0, 'open_copies': 1, 'requests': 1, 'failed_requests': 0}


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

    def broken(items, get_json=None, **options):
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


def _local_fill(monkeypatch, *, enabled=True, index=None):
    """Run the local app's fill step on one Science item and one arXiv item."""
    from types import SimpleNamespace

    import dailydigest.abstract_fill as module
    from dailydigest import pipeline
    from dailydigest.models import Item

    index = index if index is not None else FakeIndex([work('10.1126/science.aaa0006')])
    monkeypatch.setattr(module, 'http_get_json', lambda: index)
    science = Item.model_validate(toc_item('10.1126/science.aaa0006'))
    arxiv = Item.model_validate({**toc_item('10.48550/arxiv.2612.00002'), 'source': 'arXiv', 'abstract': ''})
    specs = [SimpleNamespace(name='Science', kind='rss'), SimpleNamespace(name='arXiv', kind='arxiv')]
    pipeline._fill_from_doi_indexes([science, arxiv], specs, SimpleNamespace(publication_enrichment=enabled))
    return science, arxiv, index


def test_local_brew_fills_abstracts_only_with_the_online_lookup_opt_in(monkeypatch):
    from dailydigest import store

    store.init_db()
    science, arxiv, index = _local_fill(monkeypatch, enabled=False)
    assert index.calls == [] and science.abstract == CITATION

    science, arxiv, index = _local_fill(monkeypatch)
    assert science.abstract == ABSTRACT
    assert science.metadata['abstract_source'] == {'name': 'OpenAlex', 'doi': '10.1126/science.aaa0006'}
    assert arxiv.abstract == '' and 'doi_lookup_on' not in arxiv.metadata
    assert all('science.aaa0006' in params['filter'] and 'arxiv' not in params['filter']
               for url, params in index.calls)

    # Once stored, the same paper is not asked about again for three days,
    # and the feed's citation line does not replace the stored abstract.
    store.upsert_items([science])
    science, arxiv, index = _local_fill(monkeypatch)
    assert index.calls == []
    store.upsert_items([science])
    with store.session_scope() as session:
        assert session.query(store.ItemRow).one().abstract == ABSTRACT


def test_local_fill_is_skipped_on_the_website_and_survives_a_failed_lookup(monkeypatch):
    from dailydigest import pipeline, store

    store.init_db()
    science, _, index = _local_fill(monkeypatch, index=FakeIndex(fail=True))
    assert science.abstract == CITATION and 'doi_lookup_on' not in science.metadata
    assert index.calls  # It tried, failed, and will try again on the next brew.

    monkeypatch.setattr(pipeline.sys, 'platform', 'emscripten')
    science, _, index = _local_fill(monkeypatch)
    assert index.calls == [] and science.abstract == CITATION


class FakeClock:
    """Stands in for abstract_fill.time: each request takes 50 ms, sleeps advance the clock."""

    def __init__(self):
        self.now, self.sleeps = 0.0, []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def too_many_requests(url):
    import httpx

    request = httpx.Request('GET', url)
    return httpx.HTTPStatusError('429', request=request, response=httpx.Response(429, request=request))


def test_crossref_requests_are_spaced_under_its_public_rate_limit(monkeypatch):
    from dailydigest import abstract_fill

    clock = FakeClock()
    monkeypatch.setattr(abstract_fill, 'time', clock)
    sent = []
    index = FakeIndex([work(f'10.1056/nejmoa000{i}', abstract=None) for i in range(4)])

    def timed(url, params=None):
        if url.startswith(CROSSREF_WORKS):
            sent.append(clock.now)
        clock.now += 0.05
        return index(url, params)

    fill_missing_abstracts([toc_item(f'10.1056/nejmoa000{i}') for i in range(4)], timed)
    assert len(sent) == 4
    assert all(later - earlier >= abstract_fill.CROSSREF_INTERVAL - 1e-9 for earlier, later in zip(sent, sent[1:], strict=False))


def test_a_crossref_429_ends_crossref_lookups_for_the_run():
    index = FakeIndex([work(f'10.1056/nejmoa000{i}', abstract=None) for i in range(4)])

    def limited(url, params=None):
        if url != OPENALEX_WORKS:
            index.calls.append((url, params))
            raise too_many_requests(url)
        return index(url, params)

    items = [toc_item(f'10.1056/nejmoa000{i}') for i in range(4)]
    before = json.loads(json.dumps(items))
    summary = fill_missing_abstracts(items, limited)
    assert [url for url, _ in index.calls if url.startswith(CROSSREF_WORKS)] == [CROSSREF_WORKS + '10.1056%2Fnejmoa0000']
    # Europe PMC is a separate service: asked once, and its own 429 ends its lookups.
    assert sum(url == EUROPE_PMC for url, _ in index.calls) == 1
    assert summary['rate_limited'] == 1 and summary['failed_requests'] == 2 and summary['filled'] == 0
    assert [item['abstract'] for item in items] == [item['abstract'] for item in before]
    assert not any('abstract_missing' in item['metadata'] for item in items)  # unknown, not "unavailable"


def test_an_openalex_429_ends_its_batches_but_still_asks_crossref(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    dois = [f'10.1126/science.r{i:03d}' for i in range(60)]
    index = FakeIndex(crossref={dois[0]: {'DOI': dois[0], 'abstract': ABSTRACT}})

    def limited(url, params=None):
        if url == OPENALEX_WORKS:
            index.calls.append((url, params))
            raise too_many_requests(url)
        return index(url, params)

    items = [toc_item(doi) for doi in dois]
    summary = fill_missing_abstracts(items, limited)
    assert sum(url == OPENALEX_WORKS for url, _ in index.calls) == 1
    assert summary['rate_limited'] == 1 and items[0]['abstract'] == ABSTRACT


def test_429_is_shared_between_abstract_and_copy_passes():
    calls = []

    def limited(url, params=None):
        if url == OPENALEX_WORKS:
            calls.append(params["select"])
            raise too_many_requests(url)
        return {"message": {"DOI": "10.1126/fixture.1", "abstract": ABSTRACT}}

    items = [toc_item("10.1126/fixture.1"), toc_item("10.1126/fixture.2", abstract=ABSTRACT)]
    stats = fill_missing_abstracts(items, limited, open_copies=True)
    assert items[0]["abstract"] == ABSTRACT
    assert len(calls) == 1
    assert stats["rate_limited"] == 1


@pytest.mark.parametrize("elapsed", [0.5, 1.0])
def test_slow_abstract_lookups_cannot_starve_the_copy_pass(monkeypatch, elapsed):
    from dailydigest import abstract_fill

    clock = FakeClock()
    monkeypatch.setattr(abstract_fill, "time", clock)
    calls = []

    def fetch(url, params=None):
        if url == OPENALEX_WORKS:
            calls.append(params["select"])
            return {"results": []}
        clock.now += elapsed
        raise too_many_requests(url)

    items = [toc_item("10.1126/fixture.1"), toc_item("10.1126/fixture.2", abstract=ABSTRACT)]
    stats = fill_missing_abstracts(items, fetch, deadline_seconds=1.0, open_copies=True)
    assert calls == ["doi,best_oa_location", "doi,type,abstract_inverted_index,best_oa_location"]
    assert stats["rate_limited"] == 1


def _answered(doi):
    """Crossref knows the DOI but holds no abstract, as for most journal DOIs."""
    return {doi: {'DOI': doi}}


def test_europe_pmc_fills_what_openalex_and_crossref_lack_in_batched_searches(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    dois = [f'10.1038/s41586-026-{i:05d}-1' for i in range(30)]
    items = [toc_item(doi) for doi in dois]
    index = FakeIndex(crossref={doi: {'DOI': doi} for doi in dois}, europe_pmc={dois[0]: f'<p>{ABSTRACT}</p>'})
    summary = fill_missing_abstracts(items, index)
    assert items[0]['abstract'] == ABSTRACT and summary['filled'] == 1
    assert items[0]['metadata']['abstract_source'] == {'name': 'Europe PMC', 'doi': dois[0]}
    assert sum(url == EUROPE_PMC for url, _ in index.calls) == 2  # 25 DOIs per search
    assert items[29]['metadata']['abstract_missing'] == {'reason': 'unavailable'}


def test_notices_without_abstracts_are_not_looked_up_past_openalex(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    titles = ['Erratum for the Research Article “Height does matter”', 'Issue Information',
              'Author Correction: Food systems', 'In Other Journals']
    items = [toc_item(f'10.1126/science.n{i}', title=title) for i, title in enumerate(titles)]
    items.append(toc_item('10.1126/science.n9', title='A typed notice'))
    items.append(toc_item('10.1038/d41586-026-00008-8', title='A fictional news story'))
    index = FakeIndex([work('10.1126/science.n9', abstract=None, kind='erratum')])
    pages = []
    summary = fill_missing_abstracts(items, index, get_page=lambda url: pages.append(url), read_pages=True)
    assert [url for url, _ in index.calls] == [OPENALEX_WORKS] and pages == []
    assert summary['filled'] == 0 and not any('abstract_missing' in item['metadata'] for item in items)


def _page(kind, description, **extra):
    tags = ''.join(f'<meta name="{name}" content="{value}"/>' for name, value in
                   {'dc.type': kind, 'dc.description': description, **extra}.items())
    return f'<html><head>{tags}</head><body>Article</body></html>'


def test_a_publisher_page_is_used_only_when_it_declares_a_research_paper(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    research, news = '10.1038/s41586-026-00002-2', '10.1038/s41587-026-00003-3'
    pages = {research: _page('OriginalPaper', ABSTRACT.replace('fictional', 'fictional &amp; tidy')),
             news: _page('News', 'A teaser sentence about a fictional finding that runs long enough to pass the length bar.')}
    requested = []

    def get_page(url):
        requested.append(url)
        return 200, 'www.nature.com', pages[url.removeprefix('https://doi.org/')]

    items = [toc_item(research), toc_item(news)]
    index = FakeIndex(crossref={**_answered(research), **_answered(news)})
    summary = fill_missing_abstracts(items, index, get_page=get_page, read_pages=True)
    assert requested == [f'https://doi.org/{research}', f'https://doi.org/{news}']
    assert items[0]['abstract'] == ABSTRACT.replace('fictional', 'fictional & tidy')
    assert items[0]['metadata']['abstract_source'] == {'name': 'publisher page', 'doi': research,
                                                       'host': 'www.nature.com'}
    assert items[1]['abstract'] == CITATION
    assert items[1]['metadata']['abstract_missing'] == {'reason': 'unavailable'}
    assert summary['filled'] == 1 and summary['unavailable'] == 1


@pytest.mark.parametrize('status, body', [(403, 'Forbidden'), (200, '<title>Just a moment...</title>')])
def test_a_publisher_that_refuses_the_request_is_recorded_as_blocked(monkeypatch, status, body):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    doi = '10.1056/nejmoa0001'
    item = toc_item(doi)
    calls = []

    def get_page(url):
        calls.append(url)
        return status, 'www.nejm.org', body

    summary = fill_missing_abstracts([item], FakeIndex(crossref=_answered(doi)), get_page=get_page, read_pages=True)
    assert len(calls) == 1  # asked once, never retried or worked around
    assert item['abstract'] == CITATION
    assert item['metadata']['abstract_missing'] == {'reason': 'blocked', 'host': 'www.nejm.org'}
    assert summary['blocked'] == 1


def test_a_failed_page_request_leaves_the_reason_unknown(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    doi = '10.1038/s41586-026-00004-4'
    item = toc_item(doi)

    def get_page(url):
        raise OSError('timed out')

    fill_missing_abstracts([item], FakeIndex(crossref=_answered(doi)), get_page=get_page, read_pages=True)
    assert 'abstract_missing' not in item['metadata']


def test_publisher_pages_are_read_only_when_asked(monkeypatch):
    from dailydigest import abstract_fill

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    monkeypatch.setattr(abstract_fill, 'http_get_page', lambda: pytest.fail('no page reader by default'))
    doi = '10.1038/s41586-026-00005-5'
    item = toc_item(doi)
    fill_missing_abstracts([item], FakeIndex(crossref=_answered(doi)))
    assert item['metadata']['abstract_missing'] == {'reason': 'unavailable'}


def test_details_name_a_publisher_page_source_and_say_why_an_abstract_is_missing(tmp_path, monkeypatch):
    from dailydigest import abstract_fill, store, web
    from dailydigest.models import Item
    from tests.test_web import _request

    monkeypatch.setattr(abstract_fill, 'time', FakeClock())
    profile = tmp_path / 'profile.yaml'
    profile.write_text('name: Ada\nbio: Researcher.\nkeywords: []\ndownweight: []\n')
    monkeypatch.setattr(web, '_get_profile_path', lambda: profile)
    monkeypatch.setattr(web, '_digest_id', lambda: '2026-12-05')
    store.init_db()
    from_page, blocked = toc_item('10.1038/s41586-026-00006-6', title='Paper from its page'), \
        toc_item('10.1056/nejmoa0007', title='Paper behind a block')
    pages = {from_page['metadata']['doi']: (200, 'www.nature.com', _page('OriginalPaper', ABSTRACT)),
             blocked['metadata']['doi']: (403, 'www.nejm.org', 'Forbidden')}
    fill_missing_abstracts([from_page, blocked], FakeIndex(crossref={
        **_answered(from_page['metadata']['doi']), **_answered(blocked['metadata']['doi'])}),
        get_page=lambda url: pages[url.removeprefix('https://doi.org/')], read_pages=True)
    store.upsert_items([Item.model_validate(from_page), Item.model_validate(blocked)])
    with store.session_scope() as session:
        for label, row in zip(('R1', 'R2'), session.query(store.ItemRow).order_by(store.ItemRow.id), strict=True):
            row.digest_id, row.score, row.item_label = '2026-12-05', .8, label
        session.add(store.DigestRow(id='2026-12-05', item_count=2))
    html = web.index(_request()).body.decode()
    assert 'Abstract <span class="abstract-source">via nature.com article page</span>' in html
    assert ('Not available: nejm.org blocks automated access to its pages, and OpenAlex, Crossref '
            'and Europe PMC don’t have it yet.') in html
    assert html.count('article-abstract-missing') == 1
