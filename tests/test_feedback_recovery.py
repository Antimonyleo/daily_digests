"""Feedback mutations keep votes and reasons consistent; an old reason file is imported once."""

import json
from contextlib import contextmanager
from pathlib import Path

import pytest
from sqlalchemy import select

from dailydigest import store, votes


@pytest.fixture
def feedback(monkeypatch):
    monkeypatch.setattr(votes, "_update_rocchio", lambda *args: None)
    store.init_db()
    with store.session_scope() as session:
        item = store.ItemRow(source="test", section="research", external_id="paper",
                             title="A useful method", url="https://example.test/paper",
                             digest_id="2026-10-10", item_label="R1")
        session.add(item)
        session.flush()
        item_id = int(item.id)
    votes.record_vote_by_id(item_id, -1, 40)
    votes.record_vote_reason(item_id, "too_contextual")
    return item_id, votes._vote_reasons_path()


@pytest.mark.parametrize("content", [
    b'{"1": [', b'[]', b'null', b'{"1": "off_topic"}',
    b'{"1": [123]}', b'{"oops": []}', b'\xff',
])
@pytest.mark.parametrize("operation", ["add", "remove", "positive", "batch", "clear"])
def test_corrupt_reasons_block_mutations_without_changing_votes(feedback, content, operation):
    item_id, path = feedback
    path.write_bytes(content)
    before = store.load_feedback_events()
    actions = {
        "add": lambda: votes.record_vote_reason(item_id, "off_topic"),
        "remove": lambda: votes.remove_vote_reason(item_id, "too_contextual"),
        "positive": lambda: votes.record_vote_by_id(item_id, 1, 100),
        "batch": lambda: votes.record_votes("+R1", "2026-10-10"),
        "clear": lambda: votes.clear_rating_by_id(item_id),
    }
    with pytest.raises(votes.FeedbackStateError, match="reason"):
        actions[operation]()
    assert path.read_bytes() == content
    assert votes.get_vote_value(item_id) == -1
    assert store.load_feedback_events() == before


def test_commit_failure_keeps_vote_and_reasons_together(feedback, monkeypatch):
    item_id, _path = feedback
    before = store.load_feedback_events()
    original_scope = votes.session_scope

    @contextmanager
    def fail_commit():
        with original_scope() as session:
            yield session
            raise RuntimeError("injected commit failure")

    monkeypatch.setattr(votes, "session_scope", fail_commit)
    with pytest.raises(votes.FeedbackStateError):
        votes.record_vote_by_id(item_id, 1, 100)
    monkeypatch.setattr(votes, "session_scope", original_scope)
    assert votes.get_vote_value(item_id) == -1
    assert votes.get_vote_reasons(item_id) == ["too_contextual"]
    assert store.load_feedback_events() == before


def test_clear_removes_current_rating_reasons_but_keeps_history_and_bookmark(feedback):
    item_id, _path = feedback
    assert store.set_bookmark(item_id, True)
    old_events = store.load_feedback_events()
    assert votes.clear_rating_by_id(item_id)
    assert votes.get_vote_value(item_id) is None
    assert votes.get_vote_reasons(item_id) == []
    with store.session_scope() as session:
        assert session.execute(select(store.VoteReasonRow)).all() == []
    assert item_id in store.bookmarked_item_ids([item_id])
    with store.session_scope() as session:
        assert session.get(store.ItemRow, item_id) is not None
        assert session.execute(select(store.VoteRow)).scalars().all() == []
    events = store.load_feedback_events()
    assert events[:-1] == old_events
    assert events[-1]["value"] == 0
    assert events[-1]["grade"] is None
    assert votes.clear_rating_by_id(item_id)
    assert store.load_feedback_events() == events


def test_clear_missing_or_unrated_item_never_fabricates_feedback(monkeypatch):
    monkeypatch.setattr(votes, "_update_rocchio", lambda *args: None)
    store.init_db()
    with store.session_scope() as session:
        item = store.ItemRow(source="test", section="research", external_id="unrated",
                             title="Unrated", url="https://example.test/unrated")
        session.add(item)
        session.flush()
        item_id = int(item.id)
    assert votes.clear_rating_by_id(item_id)
    assert not votes.clear_rating_by_id(item_id + 1)
    assert store.load_feedback_events() == []
    assert votes.get_vote_value(item_id) is None
    assert not votes._vote_reasons_path().exists()


def test_unknown_reason_strings_are_preserved_when_updating_other_item(feedback):
    item_id, _path = feedback
    with store.session_scope() as session:
        other = store.ItemRow(source="test", section="research", external_id="other", title="Other",
                              url="https://example.test/other")
        session.add(other)
        session.flush()
        other_id = int(other.id)
        session.add(store.VoteReasonRow(item_id=other_id, reasons_json=json.dumps(["future_reason"])))
    votes.record_vote_by_id(item_id, 1, 100)
    assert votes._load_vote_reasons() == {str(other_id): ["future_reason"]}


def test_failed_model_invalidation_does_not_clear_rating(feedback, monkeypatch):
    item_id, _path = feedback
    before = votes.get_vote_reasons(item_id), store.load_feedback_events()
    weights = votes._legacy_lr_weights_path()
    weights.write_bytes(b"retained model")
    unlink = Path.unlink

    def fail_weights(target, *args, **kwargs):
        if target == weights:
            raise OSError("model is read-only")
        return unlink(target, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_weights)
    with pytest.raises(votes.FeedbackStateError):
        votes.clear_rating_by_id(item_id)
    assert votes.get_vote_value(item_id) == -1
    assert (votes.get_vote_reasons(item_id), store.load_feedback_events()) == before
    assert weights.read_bytes() == b"retained model"


@pytest.mark.parametrize("content", [
    b'{"1": ["too_contextual"], "1": ["off_topic"]}',
    b'{"01": ["too_contextual"]}',
])
def test_duplicate_or_aliased_reason_ids_block_updates_without_loss(feedback, content):
    item_id, path = feedback
    path.write_bytes(content)
    before = store.load_feedback_events()
    with pytest.raises(votes.FeedbackStateError):
        votes.record_vote_by_id(item_id, 1, 100)
    assert path.read_bytes() == content
    assert votes.get_vote_value(item_id) == -1
    assert store.load_feedback_events() == before


def test_old_reason_file_is_imported_once_and_kept(feedback):
    item_id, path = feedback
    with store.session_scope() as session:
        other = store.ItemRow(source="test", section="research", external_id="other", title="Other",
                              url="https://example.test/other")
        session.add(other)
        session.flush()
        other_id = int(other.id)
    # An old install or a restored old backup: the database already holds a
    # reason for item_id, so that entry wins; the other item's reason moves in;
    # reasons for items that no longer exist are dropped.
    original = json.dumps({str(item_id): ["off_topic"], str(other_id): ["low_impact"], "987": ["too_basic"]}).encode()
    path.write_bytes(original)
    assert votes.get_vote_reasons(other_id) == ["low_impact"]
    assert votes.get_vote_reasons(item_id) == ["too_contextual"]
    assert not path.exists()
    assert path.with_name("vote_reasons.json.imported").read_bytes() == original
    assert set(votes._load_vote_reasons()) == {str(item_id), str(other_id)}
