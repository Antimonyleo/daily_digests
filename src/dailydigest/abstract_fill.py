"""Fill abstracts that a journal's table-of-contents feed leaves out, by DOI.

Science, NEJM and similar eTOC feeds publish a citation line ("Science, Volume
394, Issue 6828, Page 1067-1068") where the abstract belongs. The paper's DOI is
in the feed, and public scholarly indexes hold the abstract the publisher
deposited. Only DOIs are sent; no reader profile, ranking or credentials.

OpenAlex is asked first in batches of up to 50 DOIs. For papers it has no
abstract for, Crossref and then Europe PMC are asked one DOI at a time, and
last the publisher's own article page is read once, with a plain request
that names DailyDigest. A page is used only when it marks itself as a research
paper and carries the abstract in its metadata; a page that refuses the
request is recorded as blocked, never worked around. Corrections, issue
front matter and similar notices have no abstract and are not looked up past
OpenAlex. Every lookup is bounded and best-effort: a failure leaves the feed's
own record unchanged, and a paper still without an abstract records why.

Feeds that do carry abstracts still say nothing about free copies, so the same
OpenAlex lookup can add an open copy to those papers and change nothing else.
"""
from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Iterable
from urllib.parse import quote

OPENALEX_WORKS = "https://api.openalex.org/works"
CROSSREF_WORKS = "https://api.crossref.org/works/"
EUROPE_PMC = "https://www.ebi.ac.uk/europepmc/webservices/rest/search"
DOI_RESOLVER = "https://doi.org/"
# Shorter text after feed headers are removed is treated as missing. Real
# abstracts run to hundreds of characters; teasers and citation lines do not.
MIN_ABSTRACT_CHARS = 80
_BATCH = 50
_MAX_DOIS = 400
_MAX_CROSSREF = 40
_MAX_EUROPE_PMC = 100
_EUROPE_PMC_BATCH = 25
_MAX_PAGES = 20
_MAX_PAGE_BYTES = 3 * 1024 * 1024
_MAX_COPY_DOIS = 4000
_MAX_BYTES = 8 * 1024 * 1024
# Crossref's public pool allows 5 single-DOI requests a second, one at a time.
# Requests are sequential and spaced to stay under it; a 429 from either index
# ends that index's lookups for this run.
CROSSREF_INTERVAL = 0.25
PAGE_INTERVAL = 1.0
_TAG = re.compile(r"<[^>]+>")
# Notices with no abstract of their own: not worth a request past OpenAlex.
_NO_ABSTRACT_TYPES = {"erratum", "paratext", "retraction", "editorial", "letter"}
_NO_ABSTRACT_TITLE = re.compile(
    r"^\s*(?:erratum|errata|correction|corrigendum|author correction|publisher correction|retraction"
    r"|expression of concern|issue information|in this issue|in other journals|in science journals"
    r"|editors?[’']? choice)\b", re.I)
# Springer Nature files news, comment and highlights under "d"-numbered DOIs
# (10.1038/d41586-...); its papers use "s"-numbered ones.
_MAGAZINE_DOI = re.compile(r"10\.1038/d\d{5}-", re.I)
# Article pages whose metadata names a research paper and holds its abstract.
_RESEARCH_PAGE_TYPES = {"OriginalPaper", "ReviewPaper"}
_BLOCKED_STATUS = {401, 403, 429, 503}
_CHALLENGE = re.compile(r"cf-chl|challenge-platform|captcha|Just a moment\.\.\.|Access Denied", re.I)


def doi_of(item: dict) -> str | None:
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
    return doi_of(item)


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


def http_get_page(timeout: float = 15.0) -> Callable[[str], tuple[int, str, str]]:
    """GET a publisher page through doi.org: (status, final host, start of the HTML).

    Redirects are followed (doi.org always redirects); the request names
    DailyDigest and never imitates a browser.
    """
    import httpx

    client = httpx.Client(follow_redirects=True, max_redirects=8, trust_env=False, timeout=timeout,
                          headers={"User-Agent": "DailyDigest/0.1 (reads one article page for its abstract)",
                                   "Accept": "text/html"})

    def get(url: str) -> tuple[int, str, str]:
        with client.stream("GET", url) as response:
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk)
                if len(body) > _MAX_PAGE_BYTES:
                    break
            return response.status_code, response.url.host or "", body.decode("utf-8", errors="replace")

    return get


_META = re.compile(r"<meta\s+[^>]*?(?:name|property)\s*=\s*[\"']([^\"']+)[\"'][^>]*?content\s*=\s*[\"']([^\"']*)[\"']", re.I)


def page_abstract(html_text: str) -> str:
    """The abstract an article page declares in its metadata, if it says it is a research paper."""
    import html

    meta: dict[str, str] = {}
    for name, content in _META.findall(html_text[:400_000]):
        meta.setdefault(name.casefold(), html.unescape(content))
    if abstract := meta.get("citation_abstract", ""):
        return _crossref_abstract(abstract)
    if meta.get("dc.type") in _RESEARCH_PAGE_TYPES:
        return _crossref_abstract(meta.get("dc.description", ""))
    return ""


def _no_abstract_expected(doi: str, title: str, work_type: str | None) -> bool:
    return ((work_type or "").casefold() in _NO_ABSTRACT_TYPES or bool(_NO_ABSTRACT_TITLE.match(title or ""))
            or bool(_MAGAZINE_DOI.match(doi)))


def _rate_limited(error: Exception) -> bool:
    return getattr(getattr(error, "response", None), "status_code", None) == 429


def _openalex_works(dois: list[str], get_json, select: str, deadline: float, stats: dict,
                    checked: set | None = None):
    """Yield (doi, work) for each indexed DOI, fifty per request, counting requests.

    ``checked`` collects the DOIs of every request OpenAlex answered, found or not.
    """
    from .publications import normalize_doi

    for start in range(0, len(dois), _BATCH):
        if time.monotonic() >= deadline:
            return
        chunk = dois[start:start + _BATCH]
        stats["requests"] += 1
        try:
            works = get_json(OPENALEX_WORKS, {"filter": "doi:" + "|".join(chunk),
                                              "per-page": str(_BATCH), "select": select}).get("results")
            if not isinstance(works, list):
                raise ValueError("OpenAlex response has no results")
        except Exception as error:
            stats["failed_requests"] += 1
            if _rate_limited(error):
                stats["rate_limited"] = stats.get("rate_limited", 0) + 1
                stats["openalex_rate_limited"] = 1
                return
            continue
        if checked is not None:
            checked.update(chunk)
        for work in works:
            if isinstance(work, dict) and (doi := normalize_doi(work.get("doi"))) in chunk:
                yield doi, work


def lookup_open_copies(dois: Iterable[str], get_json: Callable[[str, dict | None], dict], *,
                       deadline_seconds: float = 90.0, checked: set | None = None,
                       deadline: float | None = None) -> tuple[dict[str, dict], dict]:
    """Return {doi: open location} from OpenAlex alone, and request counts."""
    from .publications import open_access_location

    if deadline is None:
        deadline = time.monotonic() + deadline_seconds
    wanted = list(dict.fromkeys(dois))[:_MAX_COPY_DOIS]
    stats = {"requests": 0, "failed_requests": 0}
    found: dict[str, dict] = {}
    for doi, work in _openalex_works(wanted, get_json, "doi,best_oa_location",
                                     deadline, stats, checked):
        if location := open_access_location(work.get("best_oa_location")):
            found[doi] = location
    return found, stats


def _paced(dois: list[str], interval: float, deadline: float):
    """Yield DOIs one at a time, spaced by ``interval``, until the deadline."""
    sent = None
    for doi in dois:
        if sent is not None and (pause := sent + interval - time.monotonic()) > 0:
            if sent + interval >= deadline:
                return
            time.sleep(pause)
        if time.monotonic() >= deadline:
            return
        sent = time.monotonic()
        yield doi


def lookup(dois: Iterable[str], get_json: Callable[[str, dict | None], dict], *,
           deadline_seconds: float = 90.0, checked: set | None = None,
           deadline: float | None = None, titles: dict[str, str] | None = None,
           get_page: Callable[[str], tuple[int, str, str]] | None = None,
           skip_openalex: bool = False) -> tuple[dict[str, dict], dict]:
    """Return {doi: {abstract, source, work_type, best_oa_location, missing}} and counts.

    ``missing`` says why a paper that should have an abstract still has none:
    ``{"reason": "blocked", "host": ...}`` when the publisher's page refused
    the request, else ``{"reason": "unavailable"}``.
    """
    from .publications import normalize_doi, open_access_location

    wanted = list(dict.fromkeys(dois))[:_MAX_DOIS]
    if deadline is None:
        deadline = time.monotonic() + deadline_seconds
    found: dict[str, dict] = {}
    stats = {"requests": 0, "failed_requests": 0}
    for doi, work in ([] if skip_openalex else _openalex_works(
            wanted, get_json, "doi,type,abstract_inverted_index,best_oa_location", deadline, stats, checked)):
        facts = {"abstract": _openalex_abstract(work.get("abstract_inverted_index")),
                 "source": "OpenAlex"}
        if isinstance(work.get("type"), str) and work["type"].strip():
            facts["work_type"] = work["type"].strip()
        if location := open_access_location(work.get("best_oa_location")):
            facts["best_oa_location"] = location
        found[doi] = facts
    titles = titles or {}
    answered: dict[str, int] = {}  # how many per-DOI sources actually answered

    def still_missing() -> list[str]:
        return [doi for doi in wanted if not found.get(doi, {}).get("abstract")
                and not _no_abstract_expected(doi, titles.get(doi, ""), found.get(doi, {}).get("work_type"))]

    for doi in _paced(still_missing()[:_MAX_CROSSREF], CROSSREF_INTERVAL, deadline):
        stats["requests"] += 1
        try:
            record = get_json(CROSSREF_WORKS + quote(doi, safe=""), None).get("message")
            if not isinstance(record, dict) or normalize_doi(record.get("DOI")) != doi:
                raise ValueError("Crossref DOI identity mismatch")
        except Exception as error:
            stats["failed_requests"] += 1
            if _rate_limited(error):
                stats["rate_limited"] = stats.get("rate_limited", 0) + 1
                break
            continue
        answered[doi] = answered.get(doi, 0) + 1
        if abstract := _crossref_abstract(record.get("abstract")):
            found.setdefault(doi, {}).update(abstract=abstract, source="Crossref")
    # Europe PMC answers one search for many DOIs about as fast as for one.
    europe = still_missing()[:_MAX_EUROPE_PMC]
    europe_limited = False
    for start in range(0, len(europe), _EUROPE_PMC_BATCH):
        if time.monotonic() >= deadline or europe_limited:
            break
        chunk = europe[start:start + _EUROPE_PMC_BATCH]
        query = {"query": " OR ".join(f'DOI:"{doi}"' for doi in chunk), "resultType": "core",
                 "format": "json", "pageSize": str(4 * len(chunk))}
        results = None
        for _attempt in range(2):  # its search times out now and then; one retry
            if time.monotonic() >= deadline:
                break
            stats["requests"] += 1
            try:
                results = (get_json(EUROPE_PMC, query).get("resultList") or {}).get("result")
                if not isinstance(results, list):
                    raise ValueError("Europe PMC response has no results")
                break
            except Exception as error:
                results = None
                stats["failed_requests"] += 1
                if europe_limited := _rate_limited(error):
                    break
        if results is None:
            continue
        for doi in chunk:
            answered[doi] = answered.get(doi, 0) + 1
        for record in results:
            if not isinstance(record, dict) or (doi := normalize_doi(record.get("doi"))) not in chunk:
                continue
            if not found.get(doi, {}).get("abstract") and (abstract := _crossref_abstract(record.get("abstractText"))):
                found.setdefault(doi, {}).update(abstract=abstract, source="Europe PMC")
    if get_page is not None:
        for doi in _paced(still_missing()[:_MAX_PAGES], PAGE_INTERVAL, deadline):
            stats["page_requests"] = stats.get("page_requests", 0) + 1
            facts = found.setdefault(doi, {})
            try:
                status, host, text = get_page(DOI_RESOLVER + quote(doi, safe="/"))
            except Exception:
                stats["failed_requests"] += 1
                continue
            if status in _BLOCKED_STATUS or (status == 200 and _CHALLENGE.search(text[:20000])):
                facts["page"] = {"reason": "blocked", "host": host}
            elif status == 200 and (abstract := page_abstract(text)):
                facts.update(abstract=abstract, source="publisher page", page_host=host)
            elif status == 200:
                facts["page"] = {"reason": "unavailable"}
    # Say why only when every source was actually asked and answered; a failed
    # or skipped request leaves the reason unknown, so nothing is recorded.
    for doi in still_missing():
        facts = found.setdefault(doi, {})
        if answered.get(doi, 0) == 2 and (get_page is None or "page" in facts):
            facts["missing"] = facts.get("page") or {"reason": "unavailable"}
        facts.pop("page", None)
    return found, stats


def fill_missing_abstracts(items: list[dict], get_json=None, *, deadline_seconds: float = 90.0,
                           open_copies: bool = False, checked: set | None = None,
                           get_page=None, read_pages: bool = False) -> dict:
    """Mutate item dicts in place; return counts for the collection report.

    A filled item keeps its feed record and gains the indexed abstract with its
    source in ``metadata.abstract_source``. Article type and an open copy are
    added only when the feed did not already declare them. With ``open_copies``,
    papers whose feed has a real abstract are also asked for an open copy, and
    gain nothing else. A paper still without an abstract gains
    ``metadata.abstract_missing`` saying why (see ``lookup``).
    """
    pending: dict[str, list[dict]] = {}
    copies: dict[str, list[dict]] = {}
    for item in items:
        if doi := missing_abstract_doi(item):
            pending.setdefault(doi, []).append(item)
        elif open_copies and isinstance(item.get("metadata"), dict) \
                and not item["metadata"].get("best_oa_location") and (doi := doi_of(item)):
            copies.setdefault(doi, []).append(item)
    summary = {"missing": sum(len(rows) for rows in pending.values()), "filled": 0,
               "open_copies": 0, "requests": 0, "failed_requests": 0}
    if not pending and not copies:
        return summary
    found: dict[str, dict] = {}
    locations: dict[str, dict] = {}
    try:
        get_json = get_json or http_get_json()
        if read_pages and get_page is None:
            get_page = http_get_page()
        titles = {doi: rows[0].get("title", "") for doi, rows in pending.items()}
        deadline = time.monotonic() + deadline_seconds
        # The one batched copy request goes first, so the slower per-DOI
        # abstract lookups cannot use up its share of the time budget.
        for run, wanted, target in ((lookup_open_copies, copies, locations), (lookup, pending, found)):
            if time.monotonic() >= deadline:
                break
            if run is lookup_open_copies and summary.get("openalex_rate_limited"):
                continue
            if wanted:
                extra = {"titles": titles, "get_page": get_page if read_pages else None,
                         "skip_openalex": bool(summary.get("openalex_rate_limited"))} if run is lookup else {}
                answers, stats = run(wanted, get_json, deadline=deadline, checked=checked, **extra)
                target.update(answers)
                for key, count in stats.items():
                    summary[key] = summary.get(key, 0) + count
    except Exception as exc:
        summary["error"] = f"{type(exc).__name__}: {exc}"[:300]
        return summary
    for doi, rows in pending.items():
        facts = found.get(doi) or {}
        for item in rows:
            metadata = item.setdefault("metadata", {})
            if not isinstance(metadata, dict):
                continue
            if abstract := _usable(facts.get("abstract", ""), item.get("title", "")):
                item["abstract"] = abstract
                metadata["abstract_source"] = {"name": facts["source"], "doi": doi,
                                               **({"host": facts["page_host"]} if facts.get("page_host") else {})}
                metadata.pop("abstract_missing", None)
                summary["filled"] += 1
            elif facts.get("missing"):
                metadata["abstract_missing"] = facts["missing"]
                summary["blocked" if facts["missing"]["reason"] == "blocked" else "unavailable"] = \
                    summary.get("blocked" if facts["missing"]["reason"] == "blocked" else "unavailable", 0) + 1
            if facts.get("work_type") and not metadata.get("work_type"):
                metadata["work_type"] = facts["work_type"]
            if facts.get("best_oa_location") and not metadata.get("best_oa_location"):
                metadata["best_oa_location"] = facts["best_oa_location"]
                summary["open_copies"] += 1
    for doi, rows in copies.items():
        if location := locations.get(doi):
            for item in rows:
                item["metadata"]["best_oa_location"] = location
                summary["open_copies"] += 1
    return summary
