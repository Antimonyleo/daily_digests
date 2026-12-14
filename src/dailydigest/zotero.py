"""Hand one paper to Zotero: straight into the running desktop app, or as an RIS file.

Zotero's desktop app listens on ``127.0.0.1:23119`` for its browser connector.
``save`` posts one item to ``/connector/saveItems`` there, the same request the
connector makes; Zotero saves it to the collection selected in Zotero and
downloads nothing during that call. Zotero refuses such requests from web
pages, so only the desktop app (a local program) can use it; the website
offers the RIS file, which Zotero imports when opened.
"""
from __future__ import annotations

import json
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ZOTERO = "http://127.0.0.1:23119"


class ZoteroClosed(Exception):
    """Zotero is not running on this computer (or not reachable)."""


class ZoteroRefused(Exception):
    """Zotero answered but did not save the item; the message says why."""


def save(item: dict, *, base: str = ZOTERO, timeout: float = 10.0) -> None:
    """Save ``item`` (Zotero item JSON) into the running Zotero app."""
    body = json.dumps({"items": [{**item, "id": uuid.uuid4().hex[:8]}],
                       "uri": item.get("url") or "", "sessionID": uuid.uuid4().hex}).encode()
    request = Request(f"{base}/connector/saveItems", data=body, method="POST", headers={
        "Content-Type": "application/json",
        "X-Zotero-Connector-API-Version": "3",
        # Zotero drops requests that look like they come from a web page.
        "User-Agent": "DailyDigest",
    })
    try:
        with urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed loopback URL
            if response.status == 201:
                return
            raise ZoteroRefused(f"Zotero answered {response.status} and did not save the paper.")
    except HTTPError as error:
        detail = error.read().decode(errors="replace")[:500]
        if error.code == 500 and "libraryEditable" in detail:
            raise ZoteroRefused("The library selected in Zotero is read-only. "
                                "Select My Library or another collection, then try again.") from None
        raise ZoteroRefused(f"Zotero answered {error.code} and did not save the paper.") from None
    except (URLError, ConnectionError, TimeoutError, OSError):
        raise ZoteroClosed("Zotero isn’t open on this computer. Open Zotero, then try again.") from None


def _ris_line(tag: str, value: object) -> str:
    text = " ".join(str(value or "").split())
    return f"{tag}  - {text}" if text else ""


def ris(item: dict) -> str:
    """The same item as an RIS record, which Zotero (and most reference managers) import."""
    preprint = item.get("itemType") == "preprint"
    lines = [_ris_line("TY", "UNPB" if preprint else "JOUR"), _ris_line("TI", item.get("title"))]
    for creator in item.get("creators") or []:
        name = (f"{creator['lastName']}, {creator['firstName']}" if creator.get("lastName")
                else creator.get("name", ""))
        lines.append(_ris_line("AU", name))
    date = str(item.get("date") or "")
    lines += [_ris_line("PY", date[:4]), _ris_line("DA", date.replace("-", "/")),
              _ris_line("T2", item.get("repository" if preprint else "publicationTitle")),
              _ris_line("DO", item.get("DOI")), _ris_line("UR", item.get("url")),
              _ris_line("AB", item.get("abstractNote")), "ER  - ", ""]
    return "\r\n".join(line for line in lines if line != "") + "\r\n"
