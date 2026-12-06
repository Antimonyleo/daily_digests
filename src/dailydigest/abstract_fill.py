"""Fill abstracts that a journal's table-of-contents feed leaves out, by DOI.

Science, NEJM and similar eTOC feeds publish a citation line ("Science, Volume
394, Issue 6828, Page 1067-1068") where the abstract belongs. The paper's DOI is
in the feed, and public scholarly indexes hold the abstract the publisher
deposited. Only DOIs are sent; no reader profile, ranking or credentials.

OpenAlex is asked first in batches of up to 50 DOIs; Crossref is asked one DOI
at a time for papers OpenAlex has no abstract for. Every lookup is bounded and
best-effort: a failure leaves the feed's own record unchanged.
"""
from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Iterable
from urllib.parse import quote

OPENALEX_WORKS = "https://api.openalex.org/works"
CROSSREF_WORKS = "https://api.crossref.org/works/"
# Shorter text after feed headers are removed is treated as missing. Real
# abstracts run to hundreds of characters; teasers and citation lines do not.
MIN_ABSTRACT_CHARS = 80
_BATCH = 50
_MAX_DOIS = 400
_MAX_CROSSREF = 40
_MAX_BYTES = 8 * 1024 * 1024
_TAG = re.compile(r"<[^>]+>")


def _doi(item: dict) -> str | None:
    from .publications import article_doi, normalize_doi

    metadata = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    for value in (metadata.get("doi"), item.get("external_id")):
        if doi := normalize_doi(value):
            return doi
    return article_doi(item.get("url"))


def missing_abstract_doi(item: dict) -> str | None:
    """The DOI of an item whose feed text is not a real abstract, else None."""
    from .ingest.rss import strip_feed_metadata

    if len(strip_feed_metadata(item.get("abstract") or "")) >= MIN_ABSTRACT_CHARS:
        return None
    return _doi(item)


def _openalex_abstract(inverted) -> str:
    if not isinstance(inverted, dict):
        return ""
    positions = []
    for word, indexes in inverted.items():
        if isinstance(word, str) and isinstance(indexes, list):
            positions.extend((index, word) for index in indexes if type(index) is int)
    return " ".join(word for _, word in sorted(positions))


def _crossref_abstract(value) -> str:
    if not isinstance(value, str):
        return ""
    import html

    from .ingest.rss import strip_feed_metadata

    text = html.unescape(_TAG.sub(" ", value))
    return strip_feed_metadata(re.sub(r"\s+", " ", text).strip())


def _usable(text: str, title: str) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    if len(text) < MIN_ABSTRACT_CHARS:
        return ""
    if text.casefold() == (title or "").strip().casefold():
        return ""
    return text


def http_get_json(timeout: float = 20.0) -> Callable[[str, dict | None], dict]:
    """A plain JSON GET with a size bound, no redirects and no ambient proxies."""
    import httpx

    client = httpx.Client(follow_redirects=False, trust_env=False, timeout=timeout,
                          headers={"User-Agent": "DailyDigest/0.1 (public metadata collector)",
                                   "Accept": "application/json"})

    def get(url: str, params: dict | None = None) -> dict:
        with client.stream("GET", url, params=params) as response:
            response.raise_for_status()
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk)
                if len(body) > _MAX_BYTES:
                    raise ValueError("Metadata response too large")
        value = json.loads(body)
        if not isinstance(value, dict):
            raise ValueError("Metadata response is not an object")
        return value

    return get


def lookup(dois: Iterable[str], get_json: Callable[[str, dict | None], dict], *,
           deadline_seconds: float = 90.0) -> tuple[dict[str, dict], dict]:
    """Return {doi: {abstract, source, work_type, best_oa_location}} and counts."""
    from .publications import normalize_doi, open_access_location

    wanted = list(dict.fromkeys(dois))[:_MAX_DOIS]
    deadline = time.monotonic() + deadline_seconds
    found: dict[str, dict] = {}
    stats = {"requests": 0, "failed_requests": 0}
    for start in range(0, len(wanted), _BATCH):
        if time.monotonic() >= deadline:
            break
        chunk = wanted[start:start + _BATCH]
        stats["requests"] += 1
        try:
            payload = get_json(OPENALEX_WORKS, {
                "filter": "doi:" + "|".join(chunk), "per-page": str(_BATCH),
                "select": "doi,type,abstract_inverted_index,best_oa_location"})
            works = payload.get("results")
            if not isinstance(works, list):
                raise ValueError("OpenAlex response has no results")
        except Exception:
            stats["failed_requests"] += 1
            continue
        for work in works:
            if not isinstance(work, dict):
                continue
            doi = normalize_doi(work.get("doi"))
            if doi not in chunk:
                continue
            facts = {"abstract": _openalex_abstract(work.get("abstract_inverted_index")),
                     "source": "OpenAlex"}
            if isinstance(work.get("type"), str) and work["type"].strip():
                facts["work_type"] = work["type"].strip()
            if location := open_access_location(work.get("best_oa_location")):
                facts["best_oa_location"] = location
            found[doi] = facts
    crossref = [doi for doi in wanted if not found.get(doi, {}).get("abstract")][:_MAX_CROSSREF]
    for doi in crossref:
        if time.monotonic() >= deadline:
            break
        stats["requests"] += 1
        try:
            record = get_json(CROSSREF_WORKS + quote(doi, safe=""), None).get("message")
            if not isinstance(record, dict) or normalize_doi(record.get("DOI")) != doi:
                raise ValueError("Crossref DOI identity mismatch")
        except Exception:
            stats["failed_requests"] += 1
            continue
        if abstract := _crossref_abstract(record.get("abstract")):
            found.setdefault(doi, {}).update(abstract=abstract, source="Crossref")
    return found, stats


def fill_missing_abstracts(items: list[dict], get_json=None, *,
                           deadline_seconds: float = 90.0) -> dict:
    """Mutate item dicts in place; return counts for the collection report.

    A filled item keeps its feed record and gains the indexed abstract with its
    source in ``metadata.abstract_source``. Article type and an open copy are
    added only when the feed did not already declare them.
    """
    pending: dict[str, list[dict]] = {}
    for item in items:
        if doi := missing_abstract_doi(item):
            pending.setdefault(doi, []).append(item)
    summary = {"missing": sum(len(rows) for rows in pending.values()), "filled": 0,
               "open_copies": 0, "requests": 0, "failed_requests": 0}
    if not pending:
        return summary
    try:
        found, stats = lookup(pending, get_json or http_get_json(),
                              deadline_seconds=deadline_seconds)
    except Exception as exc:
        summary["error"] = f"{type(exc).__name__}: {exc}"[:300]
        return summary
    summary.update(stats)
    for doi, rows in pending.items():
        facts = found.get(doi) or {}
        for item in rows:
            metadata = item.setdefault("metadata", {})
            if not isinstance(metadata, dict):
                continue
            if abstract := _usable(facts.get("abstract", ""), item.get("title", "")):
                item["abstract"] = abstract
                metadata["abstract_source"] = {"name": facts["source"], "doi": doi}
                summary["filled"] += 1
            if facts.get("work_type") and not metadata.get("work_type"):
                metadata["work_type"] = facts["work_type"]
            if facts.get("best_oa_location") and not metadata.get("best_oa_location"):
                metadata["best_oa_location"] = facts["best_oa_location"]
                summary["open_copies"] += 1
    return summary
