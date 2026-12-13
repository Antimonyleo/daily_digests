"""Publication identity and explicit commentary relationships, without similarity guesses."""
from __future__ import annotations

import json
import re
from collections.abc import Mapping
from functools import lru_cache
from urllib.parse import parse_qs, unquote, urlsplit


_LABELS = {
    'news and views': 'News & Views', 'news & views': 'News & Views',
    'research highlight': 'Research Highlight', 'research highlights': 'Research Highlight',
    'perspective': 'Perspective', 'review': 'Review', 'systematic review': 'Review',
    'meta-analysis': 'Review', 'meta analysis': 'Review',
    'commentary': 'Commentary', 'comment': 'Commentary', 'editorial': 'Editorial',
    'news': 'News', 'research article': 'Research article', 'preprint': 'Preprint',
    'protocol': 'Protocol', 'primer': 'Primer', 'letter': 'Letter',
}
_COMMENTARY_LABELS = {'News & Views', 'Research Highlight', 'Perspective',
                      'Commentary', 'Editorial', 'News', 'Review'}
RELATION_NAMES = frozenset({'is-commentary-on', 'is-review-of'})
_DOI = re.compile(r'10\.\d{4,9}/[^\s<>"?#]+', re.IGNORECASE)


def _get(row, key, default=None):
    return row.get(key, default) if isinstance(row, Mapping) else getattr(row, key, default)


def _metadata(row) -> dict:
    value = _get(row, 'metadata')
    if isinstance(value, dict):
        return value
    try:
        value = json.loads(_get(row, 'metadata_json', '') or '{}')
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


# DOI and URL readers run for every paper several times per brew; they are
# pure functions of one string, so each distinct string is read once.
STRING_CACHE_SIZE = 1 << 15


def normalize_doi(value) -> str | None:
    """Normalize an identifier, not a DOI-like substring inside arbitrary text."""
    if not isinstance(value, str):
        return None
    return _normalize_doi(value)


@lru_cache(maxsize=STRING_CACHE_SIZE)
def _normalize_doi(value: str) -> str | None:
    value = unquote(value.strip())
    if value.lower().startswith(('http://', 'https://')):
        try:
            parsed = urlsplit(value)
            host = parsed.hostname
        except ValueError:
            return None
        if host not in {'doi.org', 'dx.doi.org'}:
            return None
        value = parsed.path.lstrip('/')
    value = re.sub(r'^doi:\s*', '', value, flags=re.IGNORECASE)
    value = value.rstrip('.,;')
    # Preserve balanced parentheses that are legitimate DOI suffixes.
    while value.endswith(')') and value.count(')') > value.count('('):
        value = value[:-1]
    return value.lower() if _DOI.fullmatch(value) else None


def article_doi(value) -> str | None:
    """Read a record's own DOI from an identifier or a publisher's article URL."""
    if not isinstance(value, str):
        return None
    return _article_doi(value)


@lru_cache(maxsize=STRING_CACHE_SIZE)
def _article_doi(value: str) -> str | None:
    direct = normalize_doi(value)
    if direct or not value.lower().startswith(('https://', 'http://')):
        return direct
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
    except ValueError:
        return None
    if not host:
        return None
    path = unquote(parsed.path).strip('/')
    article = re.fullmatch(
        r'(?:doi/(?:abs/|full/|pdf/|epdf/)?|articles?/|content/|(?:[\w-]+/)?(?:abstract|pdf)/)?'
        r'(10\.\d{4,9}/.+)', path, re.I,
    )
    if article:
        return normalize_doi(article[1])
    if host in {'nature.com', 'www.nature.com'}:
        nature = re.fullmatch(r'articles/([a-z0-9]+-[0-9]+-[0-9]+-[\da-z]+)', path, re.I)
        if nature:
            return normalize_doi('10.1038/' + nature[1])
    if host == 'journals.plos.org' and re.fullmatch(r'[\w-]+/article', path):
        identifiers = parse_qs(parsed.query).get('id', [])
        if len(identifiers) == 1:
            return normalize_doi(identifiers[0])
    return None


def derive_doi(row) -> str | None:
    """Return the record's own DOI from its URL, external id or stored metadata."""
    for attr in ("url", "external_id"):
        if doi := article_doi(_get(row, attr)):
            return doi
    return article_doi(_metadata(row).get("doi"))


def recorded_version_links(payload) -> list[dict]:
    """Read explicit edition links from decoded metadata or an archived features row."""
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except ValueError:
            return []
    links = payload.get('publication_versions') if isinstance(payload, dict) else None
    return [dict(link) for link in links if isinstance(link, dict)] if isinstance(links, list) else []


def version_dois(link) -> set[str]:
    return {doi for value in (link.get('doi'), link.get('url')) if (doi := article_doi(value))}


def open_access_location(value) -> dict | None:
    """Keep the landing page and version from an explicitly open index location."""
    if not isinstance(value, dict) or value.get("is_oa") is not True:
        return None
    url = value.get("landing_page_url")
    if not isinstance(url, str) or len(url) > 8000:
        return None
    url = url.strip()
    if "\\" in url or any(c.isspace() or ord(c) < 32 for c in url):
        return None
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None:
            return None
        _ = parsed.port
    except ValueError:
        return None
    location = {"is_oa": True, "landing_page_url": url}
    if value.get("version") in ("submittedVersion", "acceptedVersion", "publishedVersion"):
        location["version"] = value["version"]
    return location


def _copy_destination(value: str) -> str:
    """Recognize common ways of linking to the same DOI or arXiv landing page."""
    from .dedupe import _extract_arxiv_id, canonicalize_url

    # A publisher's article URL opens the same page as its doi.org link.
    doi = article_doi(value)
    if doi:
        if doi.startswith("10.48550/arxiv."):
            arxiv = _extract_arxiv_id("", doi.removeprefix("10.48550/arxiv."), "arxiv")
            if arxiv:
                return "arxiv:" + arxiv
        return "doi:" + doi
    try:
        arxiv = _extract_arxiv_id(value, "", "")
        return "arxiv:" + arxiv if arxiv else canonicalize_url(value)
    except ValueError:
        return ""


def open_copy_link(row, version_links=()) -> dict[str, str] | None:
    """Offer an indexed open copy only when existing links lead elsewhere."""
    metadata = _metadata(row)
    location = open_access_location(metadata.get("best_oa_location"))
    if not location:
        return None
    url = location["landing_page_url"]
    destination = _copy_destination(url)
    shown = [_get(row, "url")]
    shown.extend(link.get("doi") or link.get("url") for link in version_links)
    if any(_copy_destination(value) == destination for value in shown if isinstance(value, str)):
        return None
    label = {"submittedVersion": "Read preprint", "acceptedVersion": "Read accepted manuscript",
             "publishedVersion": "Read open publication"}.get(location.get("version"), "Read open copy")
    if urlsplit(url).hostname in {"arxiv.org", "www.arxiv.org"}:
        label += " on arXiv"
    return {"url": url, "label": label}


def retraction_label(row) -> str | None:
    """Identify explicit withdrawal/retraction evidence, without title guesses."""
    metadata = _metadata(row)
    values = metadata.get('publication_types', [])
    values = values if isinstance(values, (list, tuple)) else [values]
    kinds = {' '.join(value.casefold().split())
             for value in [*values, metadata.get('work_type', ''), metadata.get('preprint_type', '')]
             if isinstance(value, str)}
    if 'withdrawn' in kinds:
        return 'Withdrawn'
    if metadata.get('is_retracted') is True or 'retracted publication' in kinds:
        return 'Retracted'
    if kinds & {'retraction', 'retraction notice', 'retraction of publication'}:
        return 'Retraction notice'
    return None


def publication_label(row) -> str:
    """Prefer specific, declared genres; generic article records remain unknown."""
    if status := retraction_label(row):
        return status
    metadata = _metadata(row)
    values = metadata.get('publication_types', [])
    if isinstance(values, str):
        values = [values]
    if not isinstance(values, (list, tuple)):
        values = []
    labels = {_LABELS.get(' '.join(v.casefold().split()))
              for v in [*values, metadata.get('work_type', '')] if isinstance(v, str)}
    for label in ('News & Views', 'Research Highlight', 'Perspective', 'Review',
                  'Commentary', 'Editorial', 'News', 'Protocol', 'Primer', 'Letter',
                  'Research article', 'Preprint'):
        if label in labels:
            return label
    # Dedicated preprint-server URLs establish status without title inference.
    try:
        host = urlsplit(_get(row, 'url', '') or '').hostname
    except (ValueError, TypeError):
        host = None
    if host in {'arxiv.org', 'www.arxiv.org', 'biorxiv.org', 'www.biorxiv.org',
                'medrxiv.org', 'www.medrxiv.org'}:
        return 'Preprint'
    # Preprint-server adapters (bioRxiv/medRxiv) link through doi.org but record
    # the server's own version/type fields, which establish preprint status.
    if any(str(metadata.get(key) or '').strip() for key in ('preprint_type', 'preprint_version')):
        return 'Preprint'
    return 'Publication'


def companion_target_dois(row) -> set[str]:
    """Read only directed, explicit about-work evidence, never bibliography links."""
    metadata = _metadata(row)
    values = [metadata.get('companion_of_doi')]
    multiple = metadata.get('companion_of_dois', [])
    if isinstance(multiple, (list, tuple)):
        values.extend(multiple)
    relation = metadata.get('relation', {})
    if isinstance(relation, dict):
        for name in RELATION_NAMES:
            entries = relation.get(name, [])
            if isinstance(entries, list):
                values.extend(e.get('id') for e in entries if isinstance(e, dict)
                              and e.get('id-type', 'doi') == 'doi')
    return {doi for value in values if (doi := normalize_doi(value))}


def _explicit_relation_targets(metadata, names=RELATION_NAMES) -> set[str]:
    values = []
    relation = metadata.get('relation', {})
    if isinstance(relation, dict):
        for name in names:
            entries = relation.get(name, [])
            if isinstance(entries, list):
                values.extend(e.get('id') for e in entries if isinstance(e, dict)
                              and e.get('id-type', 'doi') == 'doi')
    evidence = metadata.get('companion_relation_evidence', [])
    if isinstance(evidence, list):
        values.extend(e.get('doi') for e in evidence if isinstance(e, dict)
                      and e.get('rel') in names)
    return {doi for value in values if (doi := normalize_doi(value))}


def is_companion(row) -> bool:
    """A linked commentary, never an ordinary review's bibliography or self-link."""
    label = publication_label(row)
    targets = companion_target_dois(row) - _identity_dois(row)
    if label not in _COMMENTARY_LABELS or not targets:
        return False
    return label != 'Review' or bool(targets & _explicit_relation_targets(_metadata(row)))


def companion_metadata(row) -> dict:
    """Canonical directed evidence safe to copy only between identical works."""
    targets = companion_target_dois(row) - _identity_dois(row)
    if not targets:
        return {}
    if publication_label(row) == 'Review':
        targets &= _explicit_relation_targets(_metadata(row))
        if not targets:
            return {}
    review_targets = _explicit_relation_targets(_metadata(row), {'is-review-of'})
    return {'companion_of_dois': sorted(targets), 'companion_relation_evidence': [
        {'rel': 'is-review-of' if doi in review_targets else 'is-commentary-on', 'doi': doi}
        for doi in sorted(targets)
    ]}


def _identity_dois(row) -> set[str]:
    values = [_metadata(row).get('doi'), _get(row, 'external_id'), _get(row, 'url')]
    return {doi for value in values if (doi := article_doi(value))}


def work_search_dois(group) -> list[str]:
    """Index a card's primary, sibling and historically recorded version DOIs."""
    dois = _identity_dois(group.primary)
    for row in group.versions:
        dois.update(_identity_dois(row))
    for link in group.links:
        dois.update(version_dois(link))
    return sorted(dois)


def _retracted(row) -> bool:
    return retraction_label(row) is not None


def companion_entries(parents, candidates) -> dict[int, list[dict]]:
    """Attach declared commentary to exact parent DOI identities without merging."""
    owners: dict[str, list[int]] = {}
    for parent in parents:
        parent_id = _get(parent, 'id', _get(parent, 'item_id'))
        if not isinstance(parent_id, int) or publication_label(parent) in _COMMENTARY_LABELS:
            continue
        parent_dois = _identity_dois(parent)
        published_doi = normalize_doi(_metadata(parent).get('published_doi'))
        if published_doi:
            parent_dois.add(published_doi)
        for doi in parent_dois:
            owners.setdefault(doi, []).append(parent_id)
    result: dict[int, list[dict]] = {}
    seen: set[tuple[int, str]] = set()
    for candidate in candidates:
        label = publication_label(candidate)
        if not is_companion(candidate) or retraction_label(candidate):
            continue
        title, url = _get(candidate, 'title', ''), _get(candidate, 'url', '')
        if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
            continue
        try:
            parsed = urlsplit(url)
            safe = parsed.scheme in {'https', 'http'} and bool(parsed.hostname) and not parsed.username
        except ValueError:
            safe = False
        if not safe:
            continue
        own_dois = _identity_dois(candidate)
        identity = min(own_dois) if own_dois else url
        targets = companion_target_dois(candidate) - own_dois
        if label == 'Review':
            targets &= _explicit_relation_targets(_metadata(candidate))
        for doi in sorted(targets):
            for parent_id in owners.get(doi, []):
                if _get(candidate, 'id') == parent_id or (parent_id, identity) in seen:
                    continue
                result.setdefault(parent_id, []).append({
                    'title': title.strip(), 'url': url, 'publication_label': label,
                    'item_id': _get(candidate, 'id'),
                })
                seen.add((parent_id, identity))
    return result
