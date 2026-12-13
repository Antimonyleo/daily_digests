"""Copy for AI carries the article's identity into the rendered digest."""
import html
import re

import pytest

from tests.test_web import _request


def _render(tmp_path, monkeypatch, **item):
    from dailydigest import store, web

    profile_path = tmp_path / "profile.yaml"
    profile_path.write_text("name: Ada\nbio: Researcher.\nkeywords: []\ndownweight: []\n")
    monkeypatch.setattr(web, "_get_profile_path", lambda: profile_path)
    monkeypatch.setattr(web, "_digest_id", lambda: "2026-05-05")
    store.init_db()
    with store.session_scope() as session:
        session.add(store.DigestRow(id="2026-05-05", item_count=1))
        row = store.ItemRow(**{"source": "OpenAlex", "section": "research", "external_id": "copy-probe",
                               "url": "https://example.com/paper", "title": "A <probe> paper",
                               "abstract": "We report a sufficiently detailed method for folding proteins.",
                               "authors": "Ada Lovelace, Alan Turing", "score": .9,
                               "digest_id": "2026-05-05", "item_label": "R1", **item})
        session.add(row)
        session.flush()
        iid = int(row.id)
    store.write_digest_features("2026-05-05", [("R1", iid, .9, {"score": .9, "rank_score": .9,
                                                              "confidence_score": .9, "tags": [], "why_shown": []})])
    response = web.index(_request())
    assert response.status_code == 200
    return response.body.decode()


def _button(page):
    match = re.search(r'<button class="copy-for-ai btn"[^>]*data-ai-item[^>]*>', page)
    assert match, 'entry button missing'
    return {key: html.unescape(value) for key, value in re.findall(r'data-ai-([a-z]+)="([^"]*)"', match.group(0))}


def test_entry_prompt_fields_are_escaped_and_carry_the_doi(tmp_path, monkeypatch):
    page = _render(tmp_path, monkeypatch, external_id="doi:10.1234/ABC.5678",
                   url="https://doi.org/10.1234/abc.5678")
    fields = _button(page)
    assert page.count("A &lt;probe&gt; paper") == 1 and "A <probe> paper" not in page
    assert fields["doi"] == "10.1234/abc.5678"
    assert "Ada Lovelace" in fields["authors"]
    assert 'data-ai-scope="section"' in page
    assert "_copy_for_ai" not in page and "copy-for-ai" in page


def test_entry_without_doi_keeps_its_link(tmp_path, monkeypatch):
    page = _render(tmp_path, monkeypatch)
    assert _button(page)["doi"] == ""
    assert 'class="title-link" href="https://example.com/paper"' in page



@pytest.mark.parametrize(("summary", "hidden"), [
    ("We report a sufficiently detailed method for folding proteins.", True),
    ("We report a method.", False),
])
def test_details_do_not_repeat_an_abstract_the_card_already_shows(tmp_path, monkeypatch, summary, hidden):
    # When the card summary is the whole abstract, Details keep the abstract
    # hidden (Copy for AI still reads it) instead of showing it twice.
    page = _render(tmp_path, monkeypatch, summary=summary)
    assert ('<div class="summary-field article-abstract" hidden>' in page) is hidden
    assert "sufficiently detailed method" in page
