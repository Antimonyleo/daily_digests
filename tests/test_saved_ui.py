"""Saved reading preserves scientific context and supports real bookmark undo."""

from datetime import datetime, timezone

from tests.test_web import _json_payload, _request, _text_payload


def saved_action_headers(web, item_id, action):
    page = web.saved_items(_request("GET", "/saved"))
    card = next(paper for paper in page.context["items"] if item_id in paper["saved_item_ids"])
    return {"X-CSRF-Token": web._CSRF_TOKEN, "X-Bookmark-Action": action,
            "X-Bookmark-Revisions": ",".join(card["bookmark_revisions"])}


def test_filtered_saved_work_keeps_every_bookmarked_version_and_matching_text():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    for iid in (PREPRINT, JOURNAL):
        store.set_bookmark(iid, True)
    for query in ("10.1002/prot.70189", "https://doi.org/10.1002/PROT.70189", "Dao TM", "PubMed"):
        response = web.saved_items(_request("GET", "/saved"), q=query)
        assert response.context["total"] == 1
        paper, = response.context["items"]
        assert paper["id"] == JOURNAL
        assert set(paper["saved_item_ids"]) == {PREPRINT, JOURNAL}
        html = _text_payload(response)
        assert "Dao TM" in html and "We benchmark AlphaFold3" in html
        assert 'class="summary-field article-abstract"' in html
        assert store.count_bookmarks(query) == 1
        assert [r.item_id for r in store.search_bookmarks(query)] == [JOURNAL]


def saved_item(monkeypatch, tmp_path, summary):
    from dailydigest import store, web

    profile = tmp_path / "reader.yaml"
    profile.write_text("name: Ada\nkeywords: [assembly]\n")
    monkeypatch.setattr(web, "_get_profile_path", lambda: profile)
    store.init_db()
    with store.session_scope() as session:
        item = store.ItemRow(
            source="Fixture Journal", section="research", external_id="saved-ui",
            title="A fictional assembly study", url="https://example.invalid/saved-ui",
            abstract="A supplied abstract.", summary=summary,
            published_at=datetime(2026, 10, 21, tzinfo=timezone.utc),
        )
        session.add(item)
        session.flush()
        item_id = item.id
        session.add(store.VoteRow(item_id=item_id, value=1, grade=70))
    store.set_bookmark(item_id, True)
    store.write_digest("2026-10-21", [("R1", item_id, .8)])
    return store, web, item_id


def test_saved_view_keeps_structured_finding_relevance_and_caveat_once(monkeypatch, tmp_path):
    _store, web, _item_id = saved_item(
        monkeypatch, tmp_path,
        "Key finding: Fixture finding.\nWhy read: Fixture transfer.\nCaveat: Fixture limitation.",
    )
    html = _text_payload(web.saved_items(_request("GET", "/saved")))
    for text in ("Fixture finding.", "Fixture transfer.", "Fixture limitation."):
        assert html.count(text) == 1
    assert 'class="reading-context-field"' in html
    assert 'class="copy-summary btn"' in html
    assert 'class="btn undo-saved"' in html
    assert html.index('href="/"') < html.index('href="/setup"')
    assert "Your personal library" not in html
    assert "Keep useful papers, calls, and news within reach." not in html


def test_saved_view_retains_original_unstructured_text_without_inventing_fields(monkeypatch, tmp_path):
    _store, web, _item_id = saved_item(monkeypatch, tmp_path, "Only the supplied plain summary.")
    html = _text_payload(web.saved_items(_request("GET", "/saved")))
    assert '<div class="saved-summary">Only the supplied plain summary.</div>' in html
    assert '<div class="reading-context-field">' not in html


def test_undo_bookmark_route_preserves_rating_summary_and_retained_edition(monkeypatch, tmp_path):
    store, web, item_id = saved_item(monkeypatch, tmp_path, "Retained scientific reading text.")
    headers = saved_action_headers(web, item_id, "119ba87a-034d-4316-8017-02d0de310e06")
    result = web.bookmark_remove(_request("DELETE", f"/bookmark/{item_id}", headers=headers), item_id)
    assert _json_payload(result)["saved"] is False
    assert store.bookmarked_item_ids([item_id]) == set()
    result = web.bookmark_add(_request("POST", f"/bookmark/{item_id}", headers=headers), item_id)
    assert _json_payload(result)["saved"] is True
    assert store.bookmarked_item_ids([item_id]) == {item_id}
    with store.session_scope() as session:
        assert session.get(store.ItemRow, item_id).summary == "Retained scientific reading text."
        votes = session.query(store.VoteRow).filter_by(item_id=item_id).all()
        assert [(vote.value, vote.grade) for vote in votes] == [(1, 70)]
        assert session.query(store.DigestItemRow).filter_by(item_id=item_id).count() == 1


def test_undo_restores_each_removed_bookmark_date_and_tie_order_after_reload():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, OTHER, PREPRINT, _seed

    _seed(store)
    with store.session_scope() as session:
        for iid, day in [(PREPRINT, 14), (OTHER, 14), (JOURNAL, 15)]:
            session.add(store.BookmarkRow(item_id=iid, created_at=datetime(2026, 11, day, 8, 2, 3, 456)))
        fresh = store.ItemRow(source="Other", section="research", external_id="fresh-bookmark",
                              title="A later saved work", url="https://example.test/later")
        session.add(fresh)
        session.flush()
        fresh_id = fresh.id

    def persisted():
        return [(row.item_id, row.saved_at) for row in store.search_bookmarks()]

    def library():
        return [(row["id"], row["saved"]) for row in web.saved_items(_request("GET", "/saved")).context["items"]]

    headers = saved_action_headers(web, JOURNAL, "9a01f9c9-ae83-4825-839d-c3b087029461")
    def change(method):
        route = web.bookmark_remove if method == "DELETE" else web.bookmark_add
        return _json_payload(route(_request(method, f"/bookmark/{JOURNAL}", headers=headers), JOURNAL, str(PREPRINT)))

    before = persisted()
    assert [row[0] for row in before] == [JOURNAL, OTHER, PREPRINT]
    displayed = library()
    change("DELETE")
    change("DELETE")  # A response or a browser checkpoint can require a retry.
    assert [row[0] for row in persisted()] == [OTHER]
    store.set_bookmark(fresh_id, True)  # May otherwise reuse the deleted highest SQLite row ID.
    change("POST")
    change("POST")
    assert persisted()[1:] == before
    assert library()[1:] == displayed
    store.set_bookmark(PREPRINT, False)
    store.set_bookmark(PREPRINT, True)
    fresh_save = persisted()[0]
    change("POST")
    assert fresh_save[0] == PREPRINT and fresh_save[1] > before[-1][1]
    assert persisted()[0] == fresh_save


def test_undo_of_a_stale_group_only_restores_rows_removed_by_that_action():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    store.set_bookmark(PREPRINT, True)
    store.set_bookmark(JOURNAL, True)
    headers = saved_action_headers(web, PREPRINT, "5fb445e0-a86a-4e1f-b79d-6ae1922a21f9")
    store.set_bookmark(JOURNAL, False)
    web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), JOURNAL, str(PREPRINT))
    web.bookmark_add(_request("POST", "/bookmark", headers=headers), JOURNAL, str(PREPRINT))
    assert store.bookmarked_item_ids([JOURNAL, PREPRINT]) == {PREPRINT}


def test_independent_save_wins_over_a_removal_retry_and_undo():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    old = datetime(2026, 11, 14)
    with store.session_scope() as session:
        for iid in (JOURNAL, PREPRINT):
            session.add(store.BookmarkRow(item_id=iid, created_at=old))
    headers = saved_action_headers(web, JOURNAL, "c815f753-14a9-4963-b06c-c3ed8a5d635e")
    remove = _request("DELETE", "/bookmark", headers=headers)
    restore = _request("POST", "/bookmark", headers=headers)
    web.bookmark_remove(remove, JOURNAL, str(PREPRINT))
    store.set_bookmark(PREPRINT, True)
    newly_saved, = store.search_bookmarks()
    assert newly_saved.item_id == PREPRINT and newly_saved.saved_at > old
    assert _json_payload(web.bookmark_remove(remove, JOURNAL, str(PREPRINT)))["can_undo"]
    web.bookmark_add(restore, JOURNAL, str(PREPRINT))
    assert {row.item_id: row.saved_at for row in store.search_bookmarks()} == {
        PREPRINT: newly_saved.saved_at, JOURNAL: old,
    }


def test_failed_group_undo_rolls_back_and_retries_with_original_dates():
    import pytest
    from sqlalchemy import text
    from sqlalchemy.exc import IntegrityError
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    for iid in (JOURNAL, PREPRINT):
        store.set_bookmark(iid, True)
    before = store.search_bookmarks()
    headers = saved_action_headers(web, JOURNAL, "01a9747b-8c58-41a3-9efa-ff0eace17af2")
    web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), JOURNAL, str(PREPRINT))
    with store.session_scope() as session:
        session.execute(text("CREATE TRIGGER fail_second BEFORE INSERT ON bookmarks "
                             "WHEN (SELECT COUNT(*) FROM bookmarks) = 1 "
                             "BEGIN SELECT RAISE(ABORT, 'test failure'); END"))
    restore = _request("POST", "/bookmark", headers=headers)
    with pytest.raises(IntegrityError, match="test failure"):
        web.bookmark_add(restore, JOURNAL, str(PREPRINT))
    assert store.search_bookmarks() == []
    with store.session_scope() as session:
        session.execute(text("DROP TRIGGER fail_second"))
    web.bookmark_add(restore, JOURNAL, str(PREPRINT))
    assert store.search_bookmarks() == before


def test_empty_removal_replay_preserves_a_newer_save_and_original_undo():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    for iid in (JOURNAL, PREPRINT):
        store.set_bookmark(iid, True)
    original = {row.item_id: row.saved_at for row in store.search_bookmarks()}
    first = saved_action_headers(web, JOURNAL, "01a9747b-8c58-41a3-9efa-ff0eace17af2")
    stale = {**first, "X-Bookmark-Action": "5fb445e0-a86a-4e1f-b79d-6ae1922a21f9"}
    web.bookmark_remove(_request("DELETE", "/bookmark", headers=first), JOURNAL, str(PREPRINT))
    retry = _request("DELETE", "/bookmark", headers=stale)
    assert not _json_payload(web.bookmark_remove(retry, JOURNAL, str(PREPRINT)))["can_undo"]
    store.set_bookmark(JOURNAL, True)
    newly_saved, = store.search_bookmarks()
    response = _json_payload(web.bookmark_remove(retry, JOURNAL, str(PREPRINT)))
    assert response["saved"] and not response["can_undo"]
    assert store.search_bookmarks() == [newly_saved]
    web.bookmark_add(_request("POST", "/bookmark", headers=first), JOURNAL, str(PREPRINT))
    assert not _json_payload(web.bookmark_remove(retry, JOURNAL, str(PREPRINT)))["can_undo"]
    assert {row.item_id: row.saved_at for row in store.search_bookmarks()} == {
        JOURNAL: newly_saved.saved_at, PREPRINT: original[PREPRINT],
    }
    with store.session_scope() as session:
        assert session.query(store.BookmarkRemovalRow).count() == 2


def test_pruning_an_unsaved_item_also_removes_its_undo_record():
    from dailydigest import store, web

    store.init_db()
    with store.session_scope() as session:
        row = store.ItemRow(source="Fixture", section="research", external_id="prune-undone",
                            url="https://example.test/prunable", title="Prunable work", fetched_at=datetime(2020, 1, 1))
        session.add(row)
        session.flush()
        item_id = row.id
    store.set_bookmark(item_id, True)
    headers = saved_action_headers(web, item_id, "a1a9747b-8c58-41a3-9efa-ff0eace17af2")
    other_tab = {**headers, "X-Bookmark-Action": "46775bb0-94eb-41f9-977f-24e60d5fcadb"}
    web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), item_id)
    with store.session_scope() as session:
        assert session.get(store.BookmarkRemovalRow, item_id).bookmark_id is not None
    assert store.prune(5) == 1
    with store.session_scope() as session:
        assert session.get(store.BookmarkRemovalRow, item_id) is None
        replacement = store.ItemRow(source="Other source", section="research", external_id="new-work",
                                    url="https://example.test/new", title="A different paper")
        session.add(replacement)
        session.flush()
        assert replacement.id == item_id  # SQLite can recycle the highest primary key.
    store.set_bookmark(item_id, True)
    before = store.search_bookmarks()
    stale = _json_payload(web.bookmark_remove(_request("DELETE", "/bookmark", headers=other_tab), item_id))
    assert stale["refresh_required"] and not stale["can_undo"] and not stale["saved_item_ids"]
    assert not stale.get("bookmark_revisions")  # This card cannot confirm removal of the unrelated bookmark.
    result = _json_payload(web.bookmark_add(_request("POST", "/bookmark", headers=headers), item_id))
    assert result["refresh_required"] and not result["saved"] and not result["can_undo"]
    assert result["saved_item_ids"] == []
    assert store.search_bookmarks() == before


def test_stale_group_with_a_newer_saved_version_requires_an_intentional_second_remove():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _seed

    _seed(store)
    for iid in (JOURNAL, PREPRINT):
        store.set_bookmark(iid, True)
    stale = saved_action_headers(web, JOURNAL, "291a32bd-e21c-4180-8d07-51a8cc41d302")
    store.set_bookmark(JOURNAL, False)
    store.set_bookmark(JOURNAL, True)
    before = store.search_bookmarks()
    result = _json_payload(web.bookmark_remove(_request("DELETE", "/bookmark", headers=stale), JOURNAL, str(PREPRINT)))
    assert result["saved"] and not result["can_undo"]
    assert store.search_bookmarks() == before
    confirmed = {**stale, "X-Bookmark-Action": "fef2e3d4-6d75-405a-a8de-7cdfffcfe2b3",
                 "X-Bookmark-Revisions": ",".join(result["bookmark_revisions"])}
    result = _json_payload(web.bookmark_remove(_request("DELETE", "/bookmark", headers=confirmed), JOURNAL, str(PREPRINT)))
    assert not result["saved"] and result["can_undo"]
    web.bookmark_add(_request("POST", "/bookmark", headers=confirmed), JOURNAL, str(PREPRINT))
    assert store.search_bookmarks() == before


def test_saved_remove_detects_a_newly_bookmarked_sibling_and_rechecks_on_confirmation():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, OTHER, PREPRINT, _seed

    _seed(store)
    store.set_bookmark(PREPRINT, True)
    store.set_bookmark(OTHER, True)
    first = saved_action_headers(web, PREPRINT, "622384f6-3980-4c6e-9f88-1c47970462f4")
    store.set_bookmark(JOURNAL, True)
    before = store.search_bookmarks()

    def remove(headers):
        return _json_payload(web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), PREPRINT))

    stale = remove(first)
    assert stale["saved"] and not stale["can_undo"]
    assert set(stale["saved_item_ids"]) == {JOURNAL, PREPRINT}
    assert store.search_bookmarks() == before
    confirmed = {**first, "X-Bookmark-Action": "491e3ee9-6e0d-402d-8020-58fbb412af26",
                 "X-Bookmark-Revisions": ",".join(stale["bookmark_revisions"])}
    assert remove(confirmed)["can_undo"]
    assert store.bookmarked_item_ids([JOURNAL, PREPRINT, OTHER]) == {OTHER}
    web.bookmark_add(_request("POST", "/bookmark", headers=confirmed), PREPRINT)
    assert store.search_bookmarks() == before


def test_stale_removal_preserves_a_fresh_save_with_the_same_sqlite_id_and_clock_tick():
    from dailydigest import store, web
    from tests.test_publication_version_display import PREPRINT, _seed

    _seed(store)
    store.set_bookmark(PREPRINT, True)
    headers = saved_action_headers(web, PREPRINT, "82a2a7ff-74e3-49d4-a6bb-032abb798a50")
    with store.session_scope() as session:
        original = session.query(store.BookmarkRow).one()
        old_id, old_date = original.id, original.created_at
    store.set_bookmark(PREPRINT, False)
    store.set_bookmark(PREPRINT, True)
    with store.session_scope() as session:
        fresh = session.query(store.BookmarkRow).one()
        assert fresh.id == old_id
        fresh.created_at = old_date  # Wall clocks can repeat, particularly in a browser.
    result = _json_payload(web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), PREPRINT))
    assert result["saved"] and not result["can_undo"]
    assert store.bookmarked_item_ids([PREPRINT]) == {PREPRINT}


def test_saved_undo_reaches_a_surviving_version_after_the_displayed_paper_is_pruned():
    from dailydigest import store, web
    from tests.test_publication_version_display import JOURNAL, PREPRINT, _item

    store.init_db()
    with store.session_scope() as session:
        old = _item(store, JOURNAL, "PubMed", "10.1002/prot.70189")
        old.fetched_at = datetime(2000, 1, 1)
        session.add(old)
        session.add(_item(store, PREPRINT, "bioRxiv", "10.64898/2025.12.05.691730",
                          metadata={"published_doi": "10.1002/prot.70189", "preprint_version": "1"}))
    for iid in (PREPRINT, JOURNAL):
        store.set_bookmark(iid, True)
    before = next(row for row in store.search_bookmarks() if row.item_id == PREPRINT)
    filtered = web.saved_items(_request("GET", "/saved"), q="PubMed").context["items"][0]
    assert filtered["id"] == JOURNAL and set(filtered["saved_item_ids"]) == {JOURNAL, PREPRINT}
    headers = {"X-CSRF-Token": web._CSRF_TOKEN, "X-Bookmark-Action": "034e9dca-7793-45c9-a196-25f5a4d297f1",
               "X-Bookmark-Revisions": ",".join(filtered["bookmark_revisions"])}
    web.bookmark_remove(_request("DELETE", "/bookmark", headers=headers), JOURNAL)
    assert store.prune(5) == 1
    with store.session_scope() as session:
        session.add(_item(store, JOURNAL, "Independent source", "10.1000/new",
                          title="A different work reusing the old SQLite item ID"))
    store.set_bookmark(JOURNAL, True)
    restored = _json_payload(web.bookmark_add(_request("POST", "/bookmark", headers=headers), JOURNAL))
    assert restored["saved_item_ids"] == [PREPRINT]
    assert [row for row in store.search_bookmarks() if row.item_id == PREPRINT] == [before]
    assert store.bookmarked_item_ids([JOURNAL, PREPRINT]) == {JOURNAL, PREPRINT}
    assert web.saved_items(_request("GET", "/saved"), q="PubMed").context["total"] == 0
