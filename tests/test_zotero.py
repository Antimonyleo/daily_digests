"""One paper to Zotero: the desktop app posts it to a running Zotero; the website offers RIS.

A fake Zotero on a random loopback port stands in for the real app.
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi import HTTPException

from dailydigest import zotero
from tests.test_web import _request, _stub_index_dependencies, _text_payload


@pytest.fixture
def fake_zotero():
    """A stand-in for Zotero's connector server that records what it received."""
    received, reply = [], {"status": 201, "body": b""}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - http.server API
            length = int(self.headers["Content-Length"])
            received.append({"path": self.path, "headers": dict(self.headers),
                             "body": json.loads(self.rfile.read(length))})
            self.send_response(reply["status"])
            self.send_header("Content-Length", str(len(reply["body"])))
            self.end_headers()
            self.wfile.write(reply["body"])

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_port}", received, reply
    server.shutdown()
    server.server_close()


def _paper(**overrides):
    from dailydigest.store import ItemRow

    values = dict(id=7, source="Nature Chemistry", section="research", external_id="ext-7",
                  url="https://www.nature.com/articles/s41557-026-0001-x",
                  title="Programmable DNA origami catalysts",
                  abstract="We fold DNA into catalysts.", authors="Ada Lovelace, Grace B. Hopper",
                  published_at=datetime(2026, 12, 10, tzinfo=timezone.utc),
                  metadata_json=json.dumps({"doi": "10.1038/s41557-026-0001-x"}))
    values.update(overrides)
    return ItemRow(**values)


def test_the_paper_reaches_zotero_as_a_journal_article(fake_zotero):
    from dailydigest import web

    base, received, _reply = fake_zotero
    zotero.save(web._zotero_item(_paper()), base=base)

    [request] = received
    assert request["path"] == "/connector/saveItems"
    headers = {key.lower(): value for key, value in request["headers"].items()}
    assert headers["content-type"] == "application/json"
    assert headers["x-zotero-connector-api-version"] == "3"
    assert "origin" not in headers and not headers["user-agent"].startswith("Mozilla/")
    [item] = request["body"]["items"]
    assert item["itemType"] == "journalArticle"
    assert item["title"] == "Programmable DNA origami catalysts"
    assert item["creators"] == [
        {"firstName": "Ada", "lastName": "Lovelace", "creatorType": "author"},
        {"firstName": "Grace B.", "lastName": "Hopper", "creatorType": "author"},
    ]
    assert item["publicationTitle"] == "Nature Chemistry"
    assert item["DOI"] == "10.1038/s41557-026-0001-x" and item["date"] == "2026-12-10"
    assert item["abstractNote"] == "We fold DNA into catalysts." and "attachments" not in item
    assert item["id"] and request["body"]["sessionID"]


def test_a_preprint_is_saved_as_a_preprint_with_its_server():
    from dailydigest import web

    item = web._zotero_item(_paper(source="arXiv cs.LG", url="https://arxiv.org/abs/2612.00001",
                                   metadata_json="{}", authors="Unparseable; author, list ,"))
    assert item["itemType"] == "preprint" and item["repository"] == "arXiv cs.LG"
    assert "publicationTitle" not in item
    assert item["creators"] == [{"name": "Unparseable; author, list ,", "creatorType": "author"}]


def test_closed_zotero_and_read_only_library_give_plain_reasons(fake_zotero):
    base, _received, reply = fake_zotero
    reply.update(status=500, body=b'{"libraryEditable":false}')
    with pytest.raises(zotero.ZoteroRefused, match="read-only"):
        zotero.save({"itemType": "journalArticle", "title": "x"}, base=base)
    with pytest.raises(zotero.ZoteroClosed, match="Open Zotero"):
        zotero.save({"itemType": "journalArticle", "title": "x"}, base="http://127.0.0.1:9", timeout=2)


def test_ris_file_imports_the_same_paper():
    from dailydigest import web

    text = zotero.ris(web._zotero_item(_paper()))
    assert text.startswith("TY  - JOUR\r\n") and text.endswith("ER  - \r\n")
    for line in ("TI  - Programmable DNA origami catalysts", "AU  - Lovelace, Ada", "AU  - Hopper, Grace B.",
                 "PY  - 2026", "DA  - 2026/12/10", "T2  - Nature Chemistry",
                 "DO  - 10.1038/s41557-026-0001-x", "AB  - We fold DNA into catalysts."):
        assert line + "\r\n" in text


@pytest.fixture
def desk(monkeypatch, tmp_path):
    """A real stored paper in today's digest, bookmarked, plus a news item."""
    from dailydigest import store, web
    from dailydigest.models import Item

    profile = tmp_path / "profile.yaml"
    profile.write_text("name: Ada\nbio: Researcher.\nkeywords: [DNA origami]\ndownweight: []\n")
    monkeypatch.setattr(web, "_get_profile_path", lambda: profile)
    monkeypatch.setattr(web, "_digest_id", lambda: "2026-12-14")
    _stub_index_dependencies(web, monkeypatch)
    store.init_db()
    now = datetime(2026, 12, 14, tzinfo=timezone.utc)
    store.upsert_items([
        Item(source="Nature Chemistry", section="research", external_id="p1", url="https://example.org/p1",
             title="Programmable DNA origami catalysts", abstract="We fold DNA into catalysts.",
             authors="Ada Lovelace", published_at=now, metadata={"doi": "10.1038/fixture-1"}),
        Item(source="Fixture News", section="industry", external_id="n1", url="https://example.org/n1",
             title="A fictional partnership", abstract="News.", authors="", published_at=now, metadata={}),
    ])
    with store.session_scope() as session:
        ids = [row.id for row in session.query(store.ItemRow).order_by(store.ItemRow.id)]
    store.write_digest("2026-12-14", [("R1", ids[0], 0.9), ("N1", ids[1], 0.5)])
    store.change_bookmarks([ids[0], ids[1]], True)
    return web, ids


def test_desktop_pages_offer_one_click_and_the_website_offers_the_file(desk, monkeypatch):
    web, (paper, news) = desk
    digest = _text_payload(web.index(_request("GET", "/")))
    saved = _text_payload(web.saved_items(_request("GET", "/saved")))
    for page in (digest, saved):
        assert page.count('class="btn zotero-save"') == 1 and f'data-zotero="{paper}"' in page
        assert f'data-zotero="{news}"' not in page and "zotero-file" not in page.split("<script")[0]

    monkeypatch.setattr(web, "BROWSER_MODE", True)
    digest = _text_payload(web.index(_request("GET", "/")))
    assert f'href="/zotero/{paper}.ris">Download for Zotero</a>' in digest
    assert 'class="btn zotero-save"' not in digest


def test_save_route_needs_csrf_and_the_desktop_app_and_reports_a_closed_zotero(desk, monkeypatch):
    web, (paper, _news) = desk
    with pytest.raises(HTTPException) as missing:
        web.zotero_save(_request("POST", f"/zotero/{paper}"), item_id=paper)
    assert missing.value.status_code == 403
    headers = {"X-CSRF-Token": web._CSRF_TOKEN}

    sent = []
    monkeypatch.setattr(zotero, "save", sent.append)
    assert json.loads(web.zotero_save(_request("POST", f"/zotero/{paper}", headers=headers), item_id=paper).body) == {"saved": True}
    assert sent[0]["title"] == "Programmable DNA origami catalysts"

    def closed(_item):
        raise zotero.ZoteroClosed("Zotero isn’t open on this computer. Open Zotero, then try again.")

    monkeypatch.setattr(zotero, "save", closed)
    with pytest.raises(HTTPException) as unavailable:
        web.zotero_save(_request("POST", f"/zotero/{paper}", headers=headers), item_id=paper)
    assert unavailable.value.status_code == 503 and "Open Zotero" in unavailable.value.detail

    monkeypatch.setattr(web, "BROWSER_MODE", True)
    with pytest.raises(HTTPException) as website:
        web.zotero_save(_request("POST", f"/zotero/{paper}", headers=headers), item_id=paper)
    assert website.value.status_code == 404

    download = web.zotero_file(_request("GET", f"/zotero/{paper}.ris"), item_id=paper)
    assert download.headers["content-disposition"] == f'attachment; filename="dailydigest-{paper}.ris"'
    assert b"DO  - 10.1038/fixture-1" in download.body
