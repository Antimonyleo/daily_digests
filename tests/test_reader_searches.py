"""End to end: the website reader's own searches equal the brew's.

The shared feed (browser/reader_feed.py) leaves out the sources driven by the
reader's profile: the PubMed and OpenAlex topic searches and the watched-author
search. The website runs them in the browser (reader/searches.mjs). Here the
brew's own adapters answer from recorded, fictional PubMed, OpenAlex and
Crossref responses (no network, clock fixed) for a fictional reader, and:

* the request log (every URL parameter, User-Agent and polite wait) is kept;
* the feed build run over every source, personal ones included, gives the
  records the reader must produce when it joins its results to the shared feed;
* a native brew over the same snapshot and responses gives the pool and picks.

reader/searches.test.mjs replays the recorded responses through
reader/searches.mjs and reader/digest.mjs and must match all three.
Regenerate with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from copy import deepcopy
from datetime import timedelta
from pathlib import Path

from types import SimpleNamespace

import httpx
import numpy as np
import yaml

from tests import test_reader_digest as digest
from tests.reader_golden import assert_matches_golden

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "searches-golden.json"
NOW = digest.NOW
reader_feed = digest.reader_feed
# Modules first imported during a brew bound the fixed clock; give them back.
frozen_modules_restored = digest.frozen_modules_restored

# A fictional reader: the digest test's interests, two named interests with
# search aliases, and two watched authors (one of them a common name).
PROFILE = {
    **digest.PROFILE,
    "canonical_facets": {
        "protein binder design": {"aliases": ["de novo binders", "miniprotein binders"]},
        "DNA origami nucleic scaffolds": {"aliases": ["DNA nanostructures"]},
    },
    "authors_of_interest": ["Grace Hopper", "Lin Wei"],
}
PERSONAL_KINDS = {"pubmed", "openalex", "openalex_authors"}
# The fields of a source the website needs: public configuration only.
SPEC_FIELDS = ("name", "kind", "section", "category", "quality_tier", "prestige_score", "impact_floor",
               "promo_risk", "paywalled", "profile_driven", "local_only", "query", "openalex_types",
               "polite_email")


def _is_personal(spec: dict) -> bool:
    return not spec.get("local_only") and (
        (spec.get("profile_driven") and spec.get("kind") in {"pubmed", "openalex"})
        or spec.get("kind") == "openalex_authors")


def _sources_yaml(path: Path) -> None:
    """The digest test's sources, with the shipped personal searches after arXiv."""
    digest._sources_yaml(path)
    config = yaml.safe_load(path.read_text())
    shipped = yaml.safe_load((ROOT / "config" / "sources.yaml").read_text())
    personal = [spec for spec in shipped["research"] if _is_personal(spec)]
    assert {spec["kind"] for spec in personal} == PERSONAL_KINDS
    config["research"] += personal
    path.write_text(yaml.safe_dump(config, sort_keys=False))


def source_specs(sources_path: Path, feed: dict) -> list[dict]:
    """The configured sources as the website reads them (a proposed feed field).

    A personal source's ``seq_after`` is the last feed row stored from a source
    configured before it, so its results take the brew's storage order.
    """
    config = yaml.safe_load(Path(sources_path).read_text())
    specs, before = [], set()
    for section, rows in config.items():
        for row in rows:
            spec = {"section": section, **{key: row[key] for key in SPEC_FIELDS if key in row}}
            if _is_personal(spec):
                spec["seq_after"] = max((item["seq"] for item in feed["items"] if item["source"] in before), default=0)
            specs.append(spec)
            before.add(row["name"])
    return specs


# ---- Recorded responses -----------------------------------------------------

def request_key(url: httpx.URL) -> str:
    """Request identity without dates or page sizes: a window of any length,
    and any share of the result budget, gets the same answer. The request log
    keeps every parameter."""
    params = [(key, re.sub(r"\d{4}-\d{2}-\d{2}", "D", value) if key == "filter" else value)
              for key, value in url.params.multi_items() if key not in {"reldate", "retmax", "per-page"}]
    return f"{url.scheme}://{url.host}{url.path}|" + "&".join(f"{key}={value}" for key, value in params)


def _work(n, title, *, venue=None, doi=None, landing=None, kind="article", authors=("Ada Byron",),
          abstract="", date="2026-12-08", oa=None, retracted=False):
    words = {}
    for position, word in enumerate(abstract.split()):
        words.setdefault(word, []).append(position)
    return {
        "id": f"https://openalex.org/W90{n:04d}", "doi": f"https://doi.org/{doi}" if doi else None,
        "title": title, "display_name": title, "publication_date": date, "type": kind,
        "is_retracted": retracted, "abstract_inverted_index": words or None,
        "authorships": [{"author": {"display_name": name}} for name in authors],
        "primary_location": {"landing_page_url": landing, "source": {"display_name": venue} if venue else None},
        "best_oa_location": oa,
    }


def _page(works, *, count=None, cursor=None):
    return {"meta": {"count": len(works) if count is None else count, "next_cursor": cursor}, "results": works}


def _article(pmid, title, *, journal, abstract=(), authors=(), doi="", date=(2026, "12", "08"), types=("Journal Article",),
             comments=()):
    year, month, *day = date
    day_xml = f"<Day>{day[0]}</Day>" if day else ""
    texts = "".join(f'<AbstractText Label="{label}">{text}</AbstractText>' if label else f"<AbstractText>{text}</AbstractText>"
                    for label, text in abstract)
    names = "".join(f"<Author><LastName>{last}</LastName><Initials>{initials}</Initials></Author>"
                    for last, initials in authors)
    kinds = "".join(f'<PublicationType UI="D0">{kind}</PublicationType>' for kind in types)
    links = "".join(f'<CommentsCorrections RefType="{ref}"><RefSource>x</RefSource><PMID>1</PMID></CommentsCorrections>'
                    for ref in comments)
    ids = f'<ArticleId IdType="pubmed">{pmid}</ArticleId>' + (f'<ArticleId IdType="doi">{doi}</ArticleId>' if doi else "")
    return (
        f'<PubmedArticle><MedlineCitation Status="MEDLINE" Owner="NLM"><PMID Version="1">{pmid}</PMID>'
        f'<Article PubModel="Print-Electronic"><Journal><JournalIssue CitedMedium="Internet"><PubDate><Year>{year}</Year>'
        f"<Month>{month}</Month>{day_xml}</PubDate></JournalIssue><Title>{journal}</Title></Journal>"
        f"<ArticleTitle>{title}</ArticleTitle><Abstract>{texts}</Abstract><AuthorList>{names}</AuthorList>"
        f"<PublicationTypeList>{kinds}</PublicationTypeList></Article>"
        + (f"<CommentsCorrectionsList>{links}</CommentsCorrectionsList>" if links else "")
        + f'</MedlineCitation><PubmedData><History><PubMedPubDate PubStatus="pubmed"><Year>2026</Year><Month>12</Month>'
        f"<Day>09</Day></PubMedPubDate></History><ArticleIdList>{ids}</ArticleIdList></PubmedData></PubmedArticle>"
    )


def _efetch(*articles):
    return ('<?xml version="1.0" ?>\n<!DOCTYPE PubmedArticleSet PUBLIC "-//NLM//DTD PubMedArticle, 1st January 2025//EN" '
            '"https://dtd.nlm.nih.gov/ncbi/pubmed/out/pubmed_250101.dtd">\n<PubmedArticleSet>'
            + "".join(articles) + "</PubmedArticleSet>")


def _esearch(ids, count=None):
    return {"header": {"type": "esearch"}, "esearchresult": {
        "count": str(len(ids) if count is None else count), "retmax": str(len(ids)), "idlist": list(ids)}}


def responses(feed: dict) -> dict[str, list[dict]]:
    """Fictional answers, keyed by request_key; a list answers calls in turn."""
    recent = NOW - timedelta(days=3)
    items = feed["items"]

    def pick(source, with_doi):
        return next(item for item in items if item["source"] == source and item["window_date"] >= recent.isoformat()
                    and bool(item["metadata"].get("doi")) == with_doi and not item["title"].startswith(("Erratum", "Editorial")))

    overlap = pick("Nature", True)  # the same paper in the shared feed, by DOI
    address = pick("Gamma Letters", True)  # a personal hit at a feed paper's address
    acs_doi = "10.1021/acsnano.6c01234"
    works = "https://api.openalex.org/works|"
    base = "filter=from_publication_date:D,to_publication_date:D,type:article|preprint" \
           "&sort=relevance_score:desc&cursor=*&search.title_abstract_keywords={q}"

    def topic(q):
        return works + base.format(q=q)

    oa = {"is_oa": True, "landing_page_url": "https://repository.example/papers/77", "version": "acceptedVersion"}
    table = {
        topic("colloidal self-assembly"): [_page([
            _work(1, "Patchy colloids assemble programmable soft crystals with tunable symmetry", venue="Nature",
                  doi=overlap["metadata"]["doi"], abstract="Patchy colloid self-assembly yields programmable soft "
                  "crystals whose symmetry follows the patch geometry under careful control.",
                  authors=("Mira Kovacs", "Ada Byron"), date=overlap["window_date"][:10]),
            _work(2, "Colloidal gels with memory", venue="Gamma Letters", landing=address["url"],
                  abstract="Colloidal gels remember shear history through self-assembly of soft particles."),
        ], count=2)],
        topic("DNA origami nucleic scaffolds"): [_page([
            _work(3, "DNA origami scaffoldsfor enzyme cascades", venue="ACS Nano", doi=acs_doi, oa=oa,
                  abstract="Origami scaffolds position enzyme pairs to raise cascade flux in crowded nucleic "
                  "acid assemblies.", authors=("Grace Hopper", "Ada Byron")),
        ])],
        topic("lipid nanoparticle mRNA delivery"): [_page([
            _work(4, "Ionizable lipid libraries for lung mRNA delivery", venue="ChemRxiv", doi="10.26434/chemrxiv-2026-x1",
                  kind="preprint", abstract="A combinatorial ionizable lipid library delivers mrna to lung epithelium "
                  "in mice with lipid nanoparticle carriers.", date="2026-12-09"),
            _work(5, "Lipid nanoparticle storage stability", venue="Lipid Letters Quarterly", doi="10.7777/llq.5",
                  abstract="Too short."),
            _work(6, "Lipid nanoparticle mRNA vaccines: a review of delivery", venue="Journal of Drug Carriers",
                  doi="10.7777/jdc.6", kind="review", abstract="We review lipid nanoparticle mrna delivery routes, "
                  "targeting ligands and manufacturing for vaccines.", date="2026-12-07"),
        ])],
        topic("protein binder design"): [_page([
            _work(7, digest.VERSION_TITLE, venue="Nature", doi="10.7777/nat.version",
                  abstract="Designed protein binder layers control the lipid nanoparticle corona in serum, "
                  "final journal version.", authors=("Lin Wei", "Ada Byron"), date="2026-12-09"),
        ])],
        # Explicit aliases search on their own: one empty, one after a transient failure.
        topic('"de novo binders" OR "miniprotein binders"'): [_page([], count=0)],
        topic('"DNA nanostructures"'): [{"status": 503, "body": "busy"}, _page([], count=0)],
        topic("biotech company funding"): [_page([
            _work(8, "Venture funding for biotech company spinouts in nanomedicine", venue="Science", doi="10.7777/sci.8",
                  abstract="An analysis of biotech company funding rounds for nanomedicine spinouts and deals.",
                  date="2026-12-08"),
        ])],
        # Crossref repairs OpenAlex's collapsed ACS title once per window.
        "https://api.crossref.org/prefixes/10.1021/works|filter=from-pub-date:D,until-pub-date:D&select=DOI,title"
        "&rows=1000&sort=published&order=desc&mailto=noreply@example.com": [{"message": {"items": [
            {"DOI": acs_doi.upper(), "title": ["DNA origami scaffolds for <i>enzyme</i> cascades &amp; flux"]}]}}],
        # Watched authors: one certain match, one name shared by two people.
        "https://api.openalex.org/authors|search=Grace Hopper": [{"meta": {"count": 1}, "results": [
            {"id": "https://openalex.org/A5000000001", "display_name": "Grace Hopper"}]}],
        "https://api.openalex.org/authors|search=Lin Wei": [{"meta": {"count": 2}, "results": [
            {"id": "https://openalex.org/A5000000002", "display_name": "Lin Wei"},
            {"id": "https://openalex.org/A5000000003", "display_name": "Lin  Wei"}]}],
        works + "filter=from_publication_date:D,to_publication_date:D,type:article,author.id:A5000000001"
        "&sort=publication_date:desc&cursor=*": [_page([
            _work(3, "DNA origami scaffolds for enzyme cascades", venue="ACS Nano", doi=acs_doi,
                  abstract="Origami scaffolds position enzyme pairs.", authors=("Grace Hopper",)),
            _work(9, "Compilers for programmable matter", venue="Gamma Letters", doi="10.7777/gl.9",
                  abstract="A compiler maps colloid self-assembly programs onto patchy particle designs.",
                  authors=("Grace Hopper",), date="2026-12-09"),
        ], count=3, cursor="page-2")],
        works + "filter=from_publication_date:D,to_publication_date:D,type:article,author.id:A5000000001"
        "&sort=publication_date:desc&cursor=page-2": [_page([
            _work(10, "Debugging soft robots", venue=None, doi=None, abstract="Soft robot gaits debugged with "
                  "self-assembly of colloidal actuators.", authors=("Grace Hopper",), date="2026-12-01"),
        ], count=3)],
    }
    pubmed = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/"

    def search(term):
        return f"{pubmed}esearch.fcgi|tool=dailydigest&db=pubmed&term={term}&retmode=json&datetype=pdat&sort=pub date"

    def fetch(ids):
        return f"{pubmed}efetch.fcgi|tool=dailydigest&db=pubmed&id={','.join(ids)}&rettype=abstract&retmode=xml"

    phrase = '("colloidal self-assembly"[tiab])'
    origami = '("DNA origami nucleic scaffolds"[tiab] OR "DNA nanostructures"[tiab])'
    binder = '("protein binder design"[tiab] OR "de novo binders"[tiab] OR "miniprotein binders"[tiab])'
    funding = '("biotech company funding"[tiab])'
    table.update({
        search(phrase): [_esearch(["9100001", "9100002"])],
        fetch(["9100001", "9100002"]): [{"text": _efetch(
            _article("9100001", "Patchy colloids assemble <i>programmable</i> soft crystals &amp; tunable symmetry",
                     journal="Nature communications", doi=overlap["metadata"]["doi"].upper(),
                     abstract=(("BACKGROUND", "Patch geometry sets crystal symmetry."),
                               ("RESULTS", "Soft crystals self-assemble with &#946;-sheet-like order.")),
                     authors=(("Kovacs", "M"), ("Byron", "A"))),
            _article("9100002", "Undated colloid rheology of dense suspensions", journal="Soft Matter Letters",
                     abstract=((None, "Dense colloidal suspensions show self-assembly under oscillatory shear."),),
                     authors=(("Turing", "A"),), date=(2026, "Dec")),
        )}],
        search(f"(colloidal*[tiab] AND self-assembly*[tiab]) NOT {phrase}"): [_esearch(["9100003"])],
        fetch(["9100003"]): [{"text": _efetch(_article(
            "9100003", "Withdrawn colloid assembly results in confined geometries", journal="Colloid Reports",
            abstract=((None, "Colloid self-assembly in confined geometries, since retracted."),),
            types=("Journal Article", "Retracted Publication"), comments=("RetractionIn",)))}],
        search(origami): [_esearch([], count=0)],
        search(f"(dna[tiab] AND origami*[tiab] AND nucleic*[tiab] AND scaffolds*[tiab]) NOT {origami}"):
            [_esearch([], count=0)],
        search('("lipid nanoparticle mRNA delivery"[tiab])'): [{"status": 500, "body": "down"}] * 3,
        search(binder): [_esearch(["9100004", "9100005", "9100006"])],
        fetch(["9100004", "9100005", "9100006"]): [{"text": _efetch(
            _article("9100004", "Erratum: protein binder design for serum stability", journal="Binder Letters",
                     abstract=((None, "Correction to figure 2 of the protein binder article."),),
                     types=("Published Erratum",)),
            _article("9100005", digest.VERSION_TITLE, journal="Nature", doi="10.7777/nat.version",
                     abstract=((None, "Designed protein binder layers control the lipid nanoparticle corona in "
                                "serum, final journal version."),), authors=(("Wei", "L"), ("Byron", "A"))),
            _article("9100006", "Binders", journal="Binder Letters",
                     abstract=((None, "Short binder note on design."),)),
        )}],
        search(funding): [_esearch([], count=0)],
        search(f"(biotech*[tiab] AND company*[tiab] AND funding*[tiab]) NOT {funding}"): [_esearch([], count=0)],
    })
    return table


class RecordedHttp:
    """Answers httpx.Client.get from the table and logs requests and waits."""

    def __init__(self, table):
        self.table = table
        self.calls: dict[str, int] = {}
        self.events: list[dict] = []
        self.unexpected: list[str] = []

    def reset(self):
        self.calls.clear()
        self.events.clear()

    def get(self, client, url, params=None, **kwargs):
        request = client.build_request("GET", url, params=params)
        key = request_key(request.url)
        self.events.append({"get": f"{request.url.scheme}://{request.url.host}{request.url.path}",
                            "params": [list(pair) for pair in request.url.params.multi_items()],
                            "ua": request.headers.get("User-Agent")})
        answers = self.table.get(key)
        if answers is None:
            self.unexpected.append(key)
            return httpx.Response(404, text="not recorded", request=request)
        answer = answers[min(self.calls.get(key, 0), len(answers) - 1)]
        self.calls[key] = self.calls.get(key, 0) + 1
        if "status" in answer:
            return httpx.Response(answer["status"], text=answer["body"], request=request)
        if "text" in answer:
            return httpx.Response(200, text=answer["text"], request=request)
        return httpx.Response(200, json=answer, request=request)

    def sleep(self, seconds):
        self.events.append({"sleep": round(float(seconds), 6)})


def _install(monkeypatch, http):
    from dailydigest.ingest import openalex

    monkeypatch.setattr(httpx.Client, "get", lambda client, url, params=None, **kw: http.get(client, url, params, **kw))
    monkeypatch.setattr(time, "sleep", http.sleep)
    # One Crossref listing per window and process; every run starts empty.
    openalex._recent_acs_titles.cache_clear()
    openalex._acs_failed_at.clear()


def build_feed_with_personal(monkeypatch, snapshot, sources_path, profile_path):
    """reader_feed.build_feed over every source: the records a reader must reach."""
    from dailydigest import pipeline

    collect_sources = reader_feed._load_collect_sources()
    every = pipeline._fetched_sources
    ingest = pipeline.ingest_all

    def ingest_with_personal(*args, **kwargs):
        from dailydigest.config import get_settings

        get_settings().profile_path = str(profile_path)
        filtered = pipeline._fetched_sources
        pipeline._fetched_sources = lambda section_settings=None: [
            spec for spec in every(section_settings)
            if (spec.kind in collect_sources.SNAPSHOT_KINDS and not spec.profile_driven and not spec.local_only)
            or _is_personal(spec.model_dump())]
        try:
            return ingest(*args, **kwargs)
        finally:
            pipeline._fetched_sources = filtered

    monkeypatch.setattr(pipeline, "ingest_all", ingest_with_personal)
    try:
        return reader_feed.build_feed(snapshot, None, now=NOW, sources_path=sources_path)
    finally:
        monkeypatch.setattr(pipeline, "ingest_all", ingest)


def comparable_feed(feed: dict) -> list[dict]:
    """Items in pool order, row ids replaced by keys, groups inlined."""
    by_seq = {item["seq"]: item["key"] for item in feed["items"]}
    out = []
    for item in feed["items"]:
        record = deepcopy({key: value for key, value in item.items()
                           if key not in {"vector", "seq", "group", "external_id"}})
        for link in record["metadata"].get("publication_versions", []):
            link["item_id"] = by_seq.get(link["item_id"])
            evidence = link["evidence"]
            if "between_item_ids" in evidence:
                evidence["between_item_ids"] = sorted(by_seq.get(i) for i in evidence["between_item_ids"])
            if "declared_by_item_id" in evidence:
                evidence["declared_by_item_id"] = by_seq.get(evidence["declared_by_item_id"])
        if item.get("group"):
            record["group"] = feed["groups"][item["group"]]
        out.append(record)
    return out


def generate(monkeypatch, tmp_path):
    from dailydigest.ingest import openalex, pubmed  # noqa: F401 - loaded before the clock is fixed
    from dailydigest.ingest.arxiv import ArxivSource
    from dailydigest.rank.embedding_cache import item_text

    snapshot = digest.build_snapshot()
    sources_path = tmp_path / "sources.yaml"
    _sources_yaml(sources_path)
    profile_path = tmp_path / "reader-profile.yaml"
    profile_path.write_text(yaml.safe_dump(PROFILE))
    monkeypatch.setattr(digest, "PROFILE", PROFILE)
    monkeypatch.setattr(sys.modules["dailydigest.ingest.arxiv"].ArxivSource, "MAX_RESULTS", 5)
    http = RecordedHttp({})
    _install(monkeypatch, http)
    public = reader_feed.build_feed(snapshot, None, now=NOW, sources_path=sources_path)
    assert http.events == [], "the shared feed makes no personal requests"
    http.table = responses(public)

    # The native brew (it fixes the clock for the rest of the test).
    _install(monkeypatch, http)
    result = digest.brew(monkeypatch, tmp_path, snapshot, sources_path)
    events = list(http.events)

    # The shared feed, and the same build with the personal searches.
    monkeypatch.setattr(ArxivSource, "MAX_RESULTS", 5)
    public = reader_feed.build_feed(snapshot, None, now=NOW, sources_path=sources_path)
    http.reset()
    _install(monkeypatch, http)
    full = build_feed_with_personal(monkeypatch, snapshot, sources_path, profile_path)
    assert not http.unexpected, http.unexpected
    assert http.table == responses(public), "the shared feed is the one the answers were written for"

    for feed in (public, full):
        for item in feed["items"]:
            item["vector"] = None  # the test supplies vectors by key and by text
    # The builder's source table: same order and storage positions as read
    # straight from the configuration.
    expected_specs = source_specs(sources_path, public)
    assert [(spec["name"], spec["section"], spec.get("seq_after")) for spec in public["source_specs"]] == [
        (spec["name"], spec["section"], spec.get("seq_after")) for spec in expected_specs]
    public_keys = {item["key"] for item in public["items"]}
    personal = [item for item in full["items"] if item["key"] not in public_keys]
    vectors = {item["key"]: digest._f16(digest.fake_embed(item_text(SimpleNamespace(**item)))) for item in public["items"]}
    text_vectors = {item_text(SimpleNamespace(**item)): digest._f16(digest.fake_embed(item_text(SimpleNamespace(**item))))
                    for item in personal}
    facets = result["facets"]
    return {
        "now": NOW.isoformat(), "days": 4, "profile": PROFILE, "http": http.table,
        "feed": public, "vectors": vectors, "text_vectors": text_vectors,
        "reader": {"profile": np.asarray(result["profile"], dtype=np.float64).tolist(),
                   "static_rows": result["static_rows"],
                   "facets": {"matrix": np.asarray(facets.matrix, dtype=np.float64).tolist(),
                              "labels": list(facets.labels), "priorities": dict(facets.priorities)},
                   "neg_axes": result["neg_axes"].astype(np.float64).tolist(), "neg_weights": result["neg_weights"],
                   "downweight": PROFILE["downweight"], "authors": PROFILE["authors_of_interest"]},
        "expected": {
            "events": events,
            "sources": {name: stat["ok"] for name, stat in full["sources"].items() if name not in public["sources"]},
            "items": comparable_feed(full),
            "pool": result["pool"], "scores": result["scores"],
            "picks": [reader_feed.item_key(SimpleNamespace(**p)) for p in result["picks"]],
        },
    }


def test_reader_searches_golden(monkeypatch, tmp_path, frozen_modules_restored):
    golden = generate(monkeypatch, tmp_path)
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN"):
        GOLDEN.write_text(json.dumps(golden, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n")
    assert_matches_golden(golden, json.loads(GOLDEN.read_text()))



def test_golden_covers_the_hard_cases():
    golden = json.loads(GOLDEN.read_text())
    expected = golden["expected"]
    public = {item["key"] for item in golden["feed"]["items"]}
    personal = [item for item in expected["items"] if item["key"] not in public]
    sources = {item["source"] for item in personal}
    assert {"PubMed (your topics)", "OpenAlex (your topics)", "OpenAlex (your authors)"} <= sources
    assert "Nature" in sources and "ACS Nano" in sources, "known venues take their journal's name"
    assert any(item["title"] == "DNA origami scaffolds for enzyme cascades & flux" for item in personal), "ACS title repair"
    groups = [item["group"] for item in personal if "group" in item]
    assert any(any(key in public for key, _ in group["members"]) for group in groups), "a result joins a feed paper"
    assert any(item.get("address") for item in personal), "a result at an address already stored"
    assert any(item.get("version_peers") for item in personal)
    assert any(not item["quality_ok"] for item in personal)
    assert any(item["published_at"] is None for item in personal)
    assert any(item["key"] in expected["pool"] for item in personal), "results reach the pool"
    assert any(key not in public for key in expected["picks"]), "a result is picked"
    sleeps = [event["sleep"] for event in expected["events"] if "sleep" in event]
    assert 0.34 in sleeps and 2 in sleeps, "polite waits and retry waits"
    assert expected["sources"] == {"OpenAlex (your topics)": True, "OpenAlex (your authors)": True,
                                   "PubMed (your topics)": True}
    agents = {event["ua"] for event in expected["events"] if "ua" in event}
    assert agents == {"dailydigest/0.1", "dailydigest/0.1 (mailto:noreply@example.com)"}, "only the configured address"


def test_requests_send_no_personal_details_beyond_the_searches():
    golden = json.loads(GOLDEN.read_text())
    for event in golden["expected"]["events"]:
        if "get" not in event:
            continue
        text = json.dumps(event["params"])
        # Watched names go only to the author search; the only address sent is
        # the configured placeholder, and never to PubMed.
        if "Grace Hopper" in text or "Lin Wei" in text:
            assert event["get"] == "https://api.openalex.org/authors"
        assert "@" not in text or (event["get"].startswith("https://api.crossref.org/")
                                   and "noreply@example.com" in text)
