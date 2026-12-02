from types import SimpleNamespace

import pytest

from dailydigest.reader_insights import match_evidence, usefulness_summary


def test_match_evidence_quotes_only_actual_whole_phrase_text():
    row = SimpleNamespace(title='A PROTAC platform for selective degradation', abstract='We tested specificity.')
    result = match_evidence(row, 'Target protein degradation', ['PROTAC'])
    assert result['term'] == 'PROTAC'
    assert result['quote'] in row.title
    assert result['topic'] == 'Target protein degradation'
    assert match_evidence(row, 'RNA', []) is None
    assert match_evidence(SimpleNamespace(title='RNAse signaling', abstract=''), 'RNA', []) is None


def test_match_evidence_is_bounded_and_does_not_invent_a_phrase_for_semantic_matches():
    row = SimpleNamespace(title='Protein design', abstract='x ' * 500 + 'asymmetric catalysis' + ' y' * 500)
    result = match_evidence(row, 'Asymmetric catalysis', [])
    assert len(result['quote']) <= 240
    assert result['quote'] in row.abstract
    assert match_evidence(row, 'Enzyme engineering', []) is None


@pytest.mark.parametrize('grades,expected', [([], (0, 0, 0)), ([100, 70, 40, 10, None], (2, 4, 1)), ([None, None], (0, 0, 2))])
def test_usefulness_counts_only_explicit_current_ratings(grades, expected):
    result = usefulness_summary([{'current_grade': grade} for grade in grades])
    assert (result['useful'], result['rated'], result['unrated']) == expected
    assert result['selected'] == len(grades)
    assert 'unknown' in result['basis'].lower()


def test_recent_study_counts_research_and_preserves_unrated_uncertainty():
    from dailydigest import web
    from dailydigest.reader_insights import recent_usefulness
    from dailydigest.store import DigestRow, DigestItemRow, ItemRow, VoteRow, session_scope, init_db
    init_db()
    with session_scope() as session:
        session.add(DigestRow(id='2026-10-15', item_count=3))
        items = [ItemRow(source='Fixture', section='research', title='useful', external_id='one', url='https://fixture.invalid/one'), ItemRow(source='Fixture', section='research', title='unknown', external_id='two', url='https://fixture.invalid/two'), ItemRow(source='Fixture', section='industry', title='other section', external_id='three', url='https://fixture.invalid/three')]
        session.add_all(items); session.flush()
        for index, row in enumerate(items):
            session.add(DigestItemRow(digest_id='2026-10-15', item_id=row.id, item_label=f'R{index + 1}'))
        session.add(VoteRow(item_id=items[0].id, value=1))
        session.add(VoteRow(item_id=items[2].id, value=1, grade=100))
        unknown_item_id = items[1].id
    result = recent_usefulness()[0]
    assert (result['useful'], result['rated'], result['selected'], result['unrated']) == (1, 1, 2, 1)
    sections, _ = web._load_today('2026-10-15', include_disabled_sections=True)
    digest = usefulness_summary([entry for section in sections for entry in section['entries']])
    assert (digest['useful'], digest['rated'], digest['selected'], digest['unrated']) == (2, 2, 3, 1)
    with session_scope() as session:
        session.add(VoteRow(item_id=unknown_item_id, value=0))
    assert recent_usefulness()[0] == result  # A legacy neutral has no explicit usefulness grade.
    sections, _ = web._load_today('2026-10-15', include_disabled_sections=True)
    research = next(section['entries'] for section in sections if section['key'] == 'research')
    assert usefulness_summary(research) == {key: value for key, value in result.items() if key != 'digest_id'}
    neutral = next(entry for entry in research if entry['id'] == unknown_item_id)
    assert neutral['legacy_neutral'] and neutral['current_grade'] is None

    from dailydigest.store import set_bookmark
    from tests.test_web import _request

    set_bookmark(unknown_item_id, True)
    saved = web.saved_items(_request('GET', '/saved'))
    assert saved.context['items'][0]['legacy_neutral']
    html = saved.body.decode()
    assert 'data-legacy-neutral="true" data-current-grade=""' in html
    assert 'class="btn clear-rating" type="button">Clear rating' in html
    assert '<div class="reason-block">' in html


def test_old_http_neutral_and_its_stored_grade_remain_distinct_from_a_modern_40(monkeypatch):
    from dailydigest import store, web
    from tests.test_web import _json_payload, _request

    # The usefulness views read stored votes. Rebuilding the profile is independent.
    monkeypatch.setattr(web.votes_mod, '_update_rocchio', lambda *_args: None)
    store.init_db()
    with store.session_scope() as session:
        papers = [store.ItemRow(source='Fixture', section='research', external_id=name, title=name,
                                url=f'https://example.invalid/{name}') for name in ('legacy', 'neutral', 'less')]
        session.add_all(papers)
        session.flush()
        legacy, neutral, less = (paper.id for paper in papers)
        # Earlier /vote/id/0 handlers synthesized a 40 for a neutral vote.
        session.add(store.VoteRow(item_id=legacy, value=0, grade=40))
        session.add_all(store.BookmarkRow(item_id=paper.id) for paper in papers)
    day = '2026-10-16'
    store.write_digest(day, [('R1', legacy, .8), ('R2', neutral, .7), ('R3', less, .6)])
    headers = {'X-CSRF-Token': web._CSRF_TOKEN}
    for item_id, code, expected in [(neutral, 0, None), (less, 40, 40)]:
        response = web.vote(_request('POST', f'/vote/{item_id}/{code}', headers=headers), item_id, code)
        assert _json_payload(response)['new_grade'] == expected

    sections, _ = web._load_today(day)
    digest = next(section['entries'] for section in sections if section['key'] == 'research')
    saved = web.saved_items(_request('GET', '/saved')).context['items']
    for entries in (digest, saved):
        assert {paper['id']: (paper['current_grade'], paper['legacy_neutral']) for paper in entries} == {
            legacy: (None, True), neutral: (None, True), less: (40, False),
        }
    study = web.reading_study(_request('GET', '/reading/study')).context['days'][0]
    assert (study['selected'], study['rated'], study['useful'], study['unrated']) == (3, 1, 0, 2)
    with store.session_scope() as session:
        assert {v.item_id: (v.value, v.grade) for v in session.query(store.VoteRow)} == {
            legacy: (0, 40), neutral: (0, None), less: (-1, 40),
        }


def test_study_uses_legacy_memberships_only_for_digests_without_a_recorded_slate():
    from dailydigest import store, web
    from dailydigest.reader_insights import recent_usefulness

    store.init_db()
    archived, newer = '2026-10-13', '2026-10-14'
    with store.session_scope() as session:
        session.add_all([store.DigestRow(id=archived, item_count=1), store.DigestRow(id=newer, item_count=1)])
        session.flush()
        paper = store.ItemRow(source='Fixture', section='research', title='Original pick', external_id='old',
                              url='https://fixture.invalid/old', digest_id=archived, item_label='R1')
        unlisted = store.ItemRow(source='Fixture', section='research', title='Stale back-pointer', external_id='new',
                                 url='https://fixture.invalid/new', digest_id=newer, item_label='R1')
        news = store.ItemRow(source='Fixture', section='industry', title='News', external_id='news',
                             url='https://fixture.invalid/news')
        session.add_all([paper, unlisted, news])
        session.flush()
        session.add(store.VoteRow(item_id=paper.id, value=1))
        session.add(store.DigestItemRow(digest_id=newer, item_id=news.id, item_label='I1'))
    study = recent_usefulness()
    for row in study:
        sections, _ = web._load_today(row['digest_id'], include_disabled_sections=True)
        research = [entry for section in sections if section['key'] == 'research' for entry in section['entries']]
        assert row == {'digest_id': row['digest_id'], **usefulness_summary(research)}
    assert [(row['digest_id'], row['selected'], row['useful']) for row in study] == [(newer, 0, 0), (archived, 1, 1)]


def test_study_counts_the_visible_representative_of_each_work_in_each_edition():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, OTHER, PREPRINT, _research, _seed
    from tests.test_web import _request

    _seed(store)  # The preprint is the first version in this retained edition.
    store.write_digest("2026-10-14", [("R10", PREPRINT, .6), ("R1", OTHER, .9), ("R2", JOURNAL, .8)])
    with store.session_scope() as session:
        session.add(store.VoteRow(item_id=PREPRINT, value=1, grade=100))
        session.add(store.VoteRow(item_id=OTHER, value=1, grade=70))

    def counts():
        response = web.reading_study(_request("GET", "/reading/study"))
        assert response.headers["Cache-Control"] == "no-store"
        study = response.context["days"]
        for row in study:
            display = usefulness_summary(_research(web, row["digest_id"]))
            assert all(row[key] == display[key] for key in ("selected", "rated", "useful", "unrated"))
        return [(row["useful"], row["rated"], row["unrated"]) for row in study]

    # A rating on a hidden version does not rate a different displayed version.
    assert counts() == [(1, 1, 1), (2, 2, 0)]
    with store.session_scope() as session:
        session.add(store.VoteRow(item_id=JOURNAL, value=-1, grade=10))
    assert counts() == [(1, 2, 0), (2, 2, 0)]
