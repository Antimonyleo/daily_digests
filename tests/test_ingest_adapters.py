from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from dailydigest.models import SourceSpec


def _spec(**kwargs) -> SourceSpec:
    defaults = {"name": "Test", "kind": "test", "section": "research"}
    return SourceSpec(**{**defaults, **kwargs})


# ---------------------------------------------------------------------------
# ClinicalTrials — pagination
# ---------------------------------------------------------------------------


def test_clinicaltrials_follows_next_page_token(monkeypatch):
    """Pagination must follow nextPageToken until exhausted."""
    from dailydigest.ingest.clinicaltrials import ClinicalTrialsSource

    page1 = {
        "studies": [
            {
                "protocolSection": {
                    "identificationModule": {"nctId": "NCT0001", "briefTitle": "Trial one"},
                    "descriptionModule": {"briefSummary": "Summary one"},
                    "sponsorCollaboratorsModule": {"leadSponsor": {"name": "Sponsor"}},
                    "statusModule": {
                        "lastUpdatePostDateStruct": {"date": "2026-05-01"}
                    },
                }
            }
        ],
        "nextPageToken": "tok2",
    }
    page2 = {
        "studies": [
            {
                "protocolSection": {
                    "identificationModule": {"nctId": "NCT0002", "briefTitle": "Trial two"},
                    "descriptionModule": {"briefSummary": "Summary two"},
                    "sponsorCollaboratorsModule": {"leadSponsor": {"name": "Sponsor"}},
                    "statusModule": {
                        "lastUpdatePostDateStruct": {"date": "2026-05-02"}
                    },
                }
            }
        ],
        # No nextPageToken — last page
    }
    calls: list[dict] = []

    def fake_get_json(url, params):
        calls.append(dict(params))
        return page1 if "pageToken" not in params else page2

    monkeypatch.setattr("dailydigest.ingest.clinicaltrials._get_json", fake_get_json)

    items = ClinicalTrialsSource().fetch(_spec(name="ClinicalTrials", kind="clinicaltrials"))

    assert len(items) == 2
    assert items[0].external_id == "NCT0001"
    assert items[1].external_id == "NCT0002"
    assert any("pageToken" in c for c in calls), "second page was never fetched"
    source = ClinicalTrialsSource()
    source.fetch(_spec(name="ClinicalTrials", kind="clinicaltrials"))
    diagnostic = source.last_fetch_diagnostics["queries"][0]
    assert diagnostic["truncated"] is False and diagnostic["returned_count"] == 2

    def later_page_fails(url, params):
        if "pageToken" in params:
            raise RuntimeError("timeout")
        return page1

    monkeypatch.setattr("dailydigest.ingest.clinicaltrials._get_json", later_page_fails)
    items = source.fetch(_spec(name="ClinicalTrials", kind="clinicaltrials"))
    diagnostic = source.last_fetch_diagnostics["queries"][0]
    assert [item.external_id for item in items] == ["NCT0001"]
    assert diagnostic["truncated"] is True and diagnostic["stop_reason"] == "failure"
    assert "timeout" in diagnostic["failure"]


def test_clinicaltrials_stops_at_max_items(monkeypatch):
    from dailydigest.ingest.clinicaltrials import ClinicalTrialsSource

    def fake_get_json(url, params):
        return {
            "studies": [
                {
                    "protocolSection": {
                        "identificationModule": {
                            "nctId": f"NCT{i:04d}",
                            "briefTitle": f"Trial {i}",
                        },
                        "descriptionModule": {},
                        "sponsorCollaboratorsModule": {},
                        "statusModule": {},
                    }
                }
                for i in range(50)
            ],
            "nextPageToken": "keep_going",
        }

    monkeypatch.setattr("dailydigest.ingest.clinicaltrials._get_json", fake_get_json)

    ct = ClinicalTrialsSource()
    items = ct.fetch(_spec(name="CT", kind="clinicaltrials"))
    assert len(items) <= ct.MAX_ITEMS


# ---------------------------------------------------------------------------
# BioRxiv — DOI normalization for dedup
# ---------------------------------------------------------------------------


def test_biorxiv_external_id_is_canonical_doi(monkeypatch):
    """external_id must be a bare canonical DOI so it matches OpenAlex dedup keys."""
    from dailydigest.ingest.biorxiv import BiorxivSource

    payload = {
        "messages": [{"total": 1, "status": "ok"}],
        "collection": [
            {
                "doi": "10.1101/2026.01.01.123456",
                "title": "A novel preprint",
                "abstract": "We describe a method.",
                "authors": "Smith J",
                "date": "2026-01-01",
            }
        ],
    }

    def fake_get_json(client, url):
        # biorxiv URL ends with /{cursor}; first call is cursor=0
        return payload if url.endswith("/0") else {"collection": []}

    monkeypatch.setattr("dailydigest.ingest.biorxiv._get_json", fake_get_json)

    items = BiorxivSource().fetch(_spec(name="bioRxiv", kind="biorxiv", server="biorxiv"))

    assert len(items) == 1
    assert items[0].external_id == "10.1101/2026.01.01.123456"
    assert not items[0].external_id.startswith("http")


@pytest.mark.parametrize("adapter", ["biorxiv", "openalex"])
@pytest.mark.parametrize("failure", ["transport", "api_error", "missing", "null", "wrong_type"])
def test_research_pagination_failure_is_not_a_successful_partial_fetch(monkeypatch, adapter, failure):
    from dailydigest.ingest import biorxiv, openalex

    calls = 0

    def fake_get_json(*_args):
        nonlocal calls
        calls += 1
        if calls > 1:
            if failure == "transport":
                raise OSError("second page unavailable")
            if failure == "api_error":
                return {"error": "Service unavailable"}
            if failure == "missing":
                return {}
            return {"collection" if adapter == "biorxiv" else "results": None if failure == "null" else {}}
        if adapter == "biorxiv":
            return {
                "messages": [{"total": 2, "status": "ok"}],
                "collection": [{"doi": "10.1101/123456", "title": "First paper"}],
            }
        return {
            "results": [{"id": "https://openalex.org/W1", "title": "First paper"}],
            "meta": {"next_cursor": "second-page"},
        }

    module = biorxiv if adapter == "biorxiv" else openalex
    source = biorxiv.BiorxivSource() if adapter == "biorxiv" else openalex.OpenAlexSource()
    monkeypatch.setattr(module, "_get_json", fake_get_json)

    with pytest.raises(RuntimeError, match="second page unavailable" if failure == "transport" else "invalid"):
        source.fetch(_spec(name=adapter, kind=adapter, query="RNA"))
    assert calls == 2


@pytest.mark.parametrize("adapter", ["biorxiv", "openalex"])
def test_research_adapters_accept_valid_empty_results(monkeypatch, adapter):
    from dailydigest.ingest import biorxiv, openalex

    module = biorxiv if adapter == "biorxiv" else openalex
    source = biorxiv.BiorxivSource() if adapter == "biorxiv" else openalex.OpenAlexSource()
    key = "collection" if adapter == "biorxiv" else "results"
    monkeypatch.setattr(module, "_get_json", lambda *_args: {key: []})

    assert source.fetch(_spec(name=adapter, kind=adapter, query="RNA")) == []


# ---------------------------------------------------------------------------
# OpenAlex — URL fallback
# ---------------------------------------------------------------------------


def test_openalex_url_fallback_uses_https_openalex_url(monkeypatch):
    """When DOI and landing_page_url are absent, item.url must be a proper HTTPS URL."""
    from dailydigest.ingest.openalex import OpenAlexSource

    work_without_doi = {
        "id": "https://openalex.org/W9999",
        "title": "A mysterious work",
        "doi": None,
        "primary_location": None,
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-05-01",
    }
    payload = {
        "results": [work_without_doi],
        "meta": {"next_cursor": None},
    }

    monkeypatch.setattr(
        "dailydigest.ingest.openalex._get_json",
        lambda url, params, headers: payload,
    )

    items = OpenAlexSource().fetch(_spec(name="OpenAlex", kind="openalex", query="RNA"))

    assert len(items) == 1
    assert items[0].url.startswith("https://")
    assert "openalex.org" in items[0].url


def test_openalex_bounds_publication_window_at_today(monkeypatch):
    """OpenAlex must not admit records with erroneous future publication dates."""
    from dailydigest.ingest.openalex import OpenAlexSource

    captured: dict[str, str] = {}

    def fake_get_json(url, params, headers):
        captured["filter"] = params["filter"]
        return {"results": [], "meta": {"next_cursor": None}}

    monkeypatch.setattr("dailydigest.ingest.openalex._get_json", fake_get_json)

    OpenAlexSource().fetch(_spec(name="OpenAlex", kind="openalex", query="RNA"), days=2)

    today = datetime.now(timezone.utc).date().isoformat()
    assert f"to_publication_date:{today}" in captured["filter"]


def test_openalex_skips_work_with_no_url_at_all(monkeypatch):
    from dailydigest.ingest.openalex import OpenAlexSource

    work_no_url = {
        "id": None,
        "title": "Ghost work",
        "doi": None,
        "primary_location": None,
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-05-01",
    }
    payload = {"results": [work_no_url], "meta": {"next_cursor": None}}

    monkeypatch.setattr(
        "dailydigest.ingest.openalex._get_json",
        lambda url, params, headers: payload,
    )

    items = OpenAlexSource().fetch(_spec(name="OpenAlex", kind="openalex"))
    assert len(items) == 0


def test_official_elife_and_fda_feeds_identify_the_reader(monkeypatch):
    from contextlib import contextmanager

    import httpx

    from dailydigest.ingest import rss

    seen = []

    @contextmanager
    def stream(client, method, url, headers):
        request = client.build_request(method, url, headers=headers)
        seen.append(request)
        yield httpx.Response(200, content=b"<rss/>", request=request)

    monkeypatch.setattr(httpx.Client, "stream", stream)
    for host in ("elifesciences.org", "www.fda.gov", "other.example.org"):
        assert rss._http_get_bytes(f"https://{host}/feed") == b"<rss/>"
    for request in seen[:2]:
        assert request.headers["user-agent"].startswith("dailydigest/")
        assert "application/rss+xml" in request.headers["accept"]
        assert "*/*" in request.headers["accept"]
    assert seen[2].headers["accept"] == "*/*"
    assert seen[2].headers["user-agent"] == rss._RSS_HEADERS["User-Agent"]


def test_rss_transport_failure_is_reported_to_pipeline(monkeypatch):
    """A failed feed is not a healthy zero-result fetch."""
    from dailydigest.ingest.rss import RSSSource

    def fail(_url):
        raise OSError("broken runtime")

    monkeypatch.setattr("dailydigest.ingest.rss._http_get_bytes", fail)

    with pytest.raises(RuntimeError, match="RSS fetch failed"):
        RSSSource().fetch(
            _spec(name="Broken feed", kind="rss", url="https://example.com/feed")
        )


def test_rss_download_rejects_an_oversized_stream(monkeypatch):
    from dailydigest.ingest import rss as rss_mod

    class Response:
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_bytes(self):
            yield b"123"
            yield b"456"

    class Client:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def stream(self, *_args, **_kwargs):
            return Response()

    monkeypatch.setattr(rss_mod, "_MAX_FEED_BYTES", 5)
    monkeypatch.setattr(rss_mod.httpx, "Client", Client)

    with pytest.raises(RuntimeError, match="safety limit"):
        rss_mod._http_get_bytes("https://example.com/feed")


def test_openalex_venues_tags_items_with_real_journal(monkeypatch):
    """openalex_venues attributes each item to its real journal (venue) name so it
    earns venue prestige, and filters by the configured venue ids."""
    from dailydigest.ingest.openalex import OpenAlexVenuesSource

    work = {
        "id": "https://openalex.org/W1",
        "title": "A DNA origami nanodevice",
        "doi": "https://doi.org/10.1021/acsnano.6b00001",
        "primary_location": {"source": {"display_name": "ACS Nano"}},
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-07-06",
    }
    captured = {}

    def fake_get_json(url, params, headers):
        captured["filter"] = params.get("filter", "")
        return {"results": [work], "meta": {"next_cursor": None}}

    monkeypatch.setattr("dailydigest.ingest.openalex._get_json", fake_get_json)
    monkeypatch.setattr(
        "dailydigest.ingest.openalex._get_crossref_json",
        lambda url, params, headers: {"message": {"items": []}},
    )

    spec = _spec(
        name="ACS journals (via OpenAlex)",
        kind="openalex_venues",
        venue_ids=["S145476921", "S143846845"],
    )
    items = OpenAlexVenuesSource().fetch(spec, days=2)

    assert len(items) == 1
    # Item is attributed to its real journal, NOT the aggregator feed name.
    assert items[0].source == "ACS Nano"
    # The venue filter was applied.
    assert "primary_location.source.id:S145476921|S143846845" in captured["filter"]


def test_openalex_repairs_acs_title_spacing_from_crossref(monkeypatch):
    """OpenAlex collapses Crossref title line breaks for some ACS papers."""
    from dailydigest.ingest import openalex as openalex_mod

    openalex_mod._recent_acs_titles.cache_clear()
    openalex_mod._acs_failed_at.clear()

    work = {
        "id": "https://openalex.org/W-ACS",
        "title": (
            "Brightly FluorescentSelf-Assembled Supra-J-AggregateNanoparticles "
            "for Bioanalysis"
        ),
        "doi": "https://doi.org/10.1021/acsnano.6c04900",
        "primary_location": {"source": {"display_name": "ACS Nano"}},
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-08-12",
    }
    monkeypatch.setattr(
        openalex_mod,
        "_get_json",
        lambda url, params, headers: {
            "results": [work],
            "meta": {"next_cursor": None},
        },
    )
    monkeypatch.setattr(
        openalex_mod,
        "_get_crossref_json",
        lambda url, params, headers: {
            "message": {
                "items": [
                    {
                        "DOI": "10.1021/acsnano.6c04900",
                        "title": [
                            "Brightly Fluorescent\nSelf-Assembled "
                            "Supra-J-Aggregate\nNanoparticles for Bioanalysis"
                        ],
                    }
                ]
            }
        },
        raising=False,
    )

    items = openalex_mod.OpenAlexSource()._fetch_works(
        _spec(name="ACS flagships (via OpenAlex)", kind="openalex_venues"),
        2,
        {"User-Agent": "test"},
        cap=10,
        use_venue_source=True,
    )

    assert items[0].title == (
        "Brightly Fluorescent Self-Assembled Supra-J-Aggregate "
        "Nanoparticles for Bioanalysis"
    )


def test_openalex_title_cleanup_failure_keeps_the_paper(monkeypatch):
    from dailydigest.ingest import openalex as openalex_mod

    openalex_mod._recent_acs_titles.cache_clear()
    openalex_mod._acs_failed_at.clear()
    work = {
        "id": "https://openalex.org/W-ACS-FALLBACK",
        "title": "FluorescentSelf-Assembled Nanoparticles",
        "doi": "https://doi.org/10.1021/acsnano.6c99999",
        "primary_location": {"source": {"display_name": "ACS Nano"}},
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-08-12",
    }
    monkeypatch.setattr(
        openalex_mod,
        "_get_json",
        lambda url, params, headers: {
            "results": [work],
            "meta": {"next_cursor": None},
        },
    )

    def crossref_offline(url, params, headers):
        raise RuntimeError("offline")

    monkeypatch.setattr(
        openalex_mod,
        "_get_crossref_json",
        crossref_offline,
    )

    items = openalex_mod.OpenAlexSource()._fetch_works(
        _spec(name="ACS flagships (via OpenAlex)", kind="openalex_venues"),
        2,
        {"User-Agent": "test"},
        cap=10,
        use_venue_source=True,
    )

    assert len(items) == 1
    assert items[0].title == "FluorescentSelf-Assembled Nanoparticles"


def test_openalex_title_cleanup_recovers_after_a_failed_load(monkeypatch):
    from dailydigest.ingest import openalex as openalex_mod

    openalex_mod._recent_acs_titles.cache_clear()
    openalex_mod._acs_failed_at.clear()
    clock = [1000.0]
    monkeypatch.setattr(openalex_mod.time, "monotonic", lambda: clock[0])
    calls = []

    def crossref(url, params, headers):
        calls.append(url)
        if len(calls) == 1:
            raise RuntimeError("offline")
        return {"message": {"items": [{"DOI": "10.1021/x", "title": ["Fixed Title"]}]}}

    monkeypatch.setattr(openalex_mod, "_get_crossref_json", crossref)
    repair = lambda: openalex_mod._repair_acs_title(  # noqa: E731
        "Broken", "10.1021/x", window_start="a", window_end="b", polite_email="")
    assert repair() == "Broken" and repair() == "Broken" and len(calls) == 1
    clock[0] += openalex_mod._ACS_RETRY_AFTER_SECONDS
    assert repair() == "Fixed Title" and repair() == "Fixed Title" and len(calls) == 2


def test_openalex_profile_driven_upgrades_recognized_venue(monkeypatch):
    """A profile-driven OpenAlex hit from a flagship venue is re-attributed to that
    venue; an unknown venue keeps the aggregator source name."""
    from dailydigest.ingest.openalex import OpenAlexSource

    flagship = {
        "id": "https://openalex.org/W2",
        "title": "Self-assembled photonic crystal",
        "doi": "https://doi.org/10.1021/jacs.6b00002",
        "primary_location": {"source": {"display_name": "Journal of the American Chemical Society"}},
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-07-06",
    }
    obscure = {
        "id": "https://openalex.org/W3",
        "title": "Something niche",
        "doi": "https://doi.org/10.9999/obscure.1",
        "primary_location": {"source": {"display_name": "Journal of Obscure Results"}},
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-07-06",
    }
    monkeypatch.setattr(
        "dailydigest.ingest.openalex._get_json",
        lambda url, params, headers: {"results": [flagship, obscure], "meta": {"next_cursor": None}},
    )
    items = OpenAlexSource()._fetch_works(
        _spec(name="OpenAlex (your topics)", kind="openalex"),
        2,
        {"User-Agent": "t"},
        cap=10,
        query="photonic crystals",
        upgrade_venue=True,
    )
    by_title = {i.title: i.source for i in items}
    assert by_title["Self-assembled photonic crystal"] == "Journal of the American Chemical Society"
    assert by_title["Something niche"] == "OpenAlex (your topics)"


def test_pubmed_preserves_journal_and_doi_metadata():
    from defusedxml.ElementTree import fromstring

    from dailydigest.ingest.pubmed import PubMedSource

    article = fromstring(
        """
        <PubmedArticle>
          <MedlineCitation>
            <PMID>12345</PMID>
            <Article>
              <ArticleTitle>RNA structure prediction</ArticleTitle>
              <Journal><Title>Journal of Minor Results</Title></Journal>
            </Article>
          </MedlineCitation>
          <PubmedData>
            <ArticleIdList>
              <ArticleId IdType="doi">10.1234/rna.1</ArticleId>
            </ArticleIdList>
          </PubmedData>
        </PubmedArticle>
        """
    )

    item = PubMedSource()._parse_article(
        article, _spec(name="PubMed (your topics)", kind="pubmed")
    )

    assert item is not None
    assert item.metadata == {
        "venue": "Journal of Minor Results",
        "doi": "10.1234/rna.1",
    }


def test_pubmed_never_takes_a_doi_from_the_reference_list():
    from defusedxml.ElementTree import fromstring

    from dailydigest.ingest.pubmed import PubMedSource

    article = fromstring(
        """
        <PubmedArticle>
          <MedlineCitation>
            <PMID>12347</PMID>
            <Article>
              <ArticleTitle>RNA folding kinetics</ArticleTitle>
              <Journal><Title>Journal of Minor Results</Title></Journal>
            </Article>
          </MedlineCitation>
          <PubmedData>
            <ArticleIdList>
              <ArticleId IdType="pubmed">12347</ArticleId>
              <ArticleId IdType="pii">S0000-0000(26)00001-2</ArticleId>
            </ArticleIdList>
            <ReferenceList>
              <Reference>
                <Citation>Cited paper. Nature. 2024.</Citation>
                <ArticleIdList>
                  <ArticleId IdType="doi">10.1038/cited-paper</ArticleId>
                </ArticleIdList>
              </Reference>
            </ReferenceList>
          </PubmedData>
        </PubmedArticle>
        """
    )

    item = PubMedSource()._parse_article(
        article, _spec(name="PubMed (your topics)", kind="pubmed")
    )

    assert item is not None
    assert item.metadata == {"venue": "Journal of Minor Results"}


def test_pubmed_reads_doi_from_elocation_when_article_id_is_absent():
    from defusedxml.ElementTree import fromstring

    from dailydigest.ingest.pubmed import PubMedSource

    article = fromstring(
        """
        <PubmedArticle>
          <MedlineCitation>
            <PMID>12346</PMID>
            <Article>
              <ArticleTitle>RNA topology</ArticleTitle>
              <ELocationID EIdType="doi">10.1234/rna.2</ELocationID>
              <Journal><Title>Nature Biotechnology</Title></Journal>
            </Article>
          </MedlineCitation>
        </PubmedArticle>
        """
    )

    item = PubMedSource()._parse_article(
        article, _spec(name="PubMed (your topics)", kind="pubmed")
    )

    assert item is not None
    assert item.metadata["doi"] == "10.1234/rna.2"


def test_openalex_preserves_unrecognized_venue_metadata(monkeypatch):
    from dailydigest.ingest.openalex import OpenAlexSource

    work = {
        "id": "https://openalex.org/W4",
        "title": "A niche RNA result",
        "doi": "https://doi.org/10.9999/obscure.2",
        "primary_location": {
            "source": {"display_name": "Journal of Obscure Results"}
        },
        "abstract_inverted_index": None,
        "authorships": [],
        "publication_date": "2026-07-06",
    }
    monkeypatch.setattr(
        "dailydigest.ingest.openalex._get_json",
        lambda url, params, headers: {
            "results": [work],
            "meta": {"next_cursor": None},
        },
    )

    items = OpenAlexSource()._fetch_works(
        _spec(name="OpenAlex (your topics)", kind="openalex"),
        2,
        {"User-Agent": "t"},
        cap=10,
        query="RNA",
        upgrade_venue=True,
    )

    assert items[0].metadata["venue"] == "Journal of Obscure Results"


# ---------------------------------------------------------------------------
# Grants.gov — official structured opportunities
# ---------------------------------------------------------------------------


def test_grants_gov_post_needs_no_cors_preflight(monkeypatch):
    # api.grants.gov answers OPTIONS with 403, so browsers block any request
    # that would need a preflight. Only CORS-safelisted headers may be sent
    # (browsers drop User-Agent themselves).
    import json

    import httpx

    from dailydigest.ingest import grants_gov

    seen = {}

    class FakeClient:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def post(self, url, **kwargs):
            seen.update(kwargs)
            return httpx.Response(200, json={"errorcode": 0},
                                  request=httpx.Request("POST", url))

    monkeypatch.setattr(grants_gov.httpx, "Client", FakeClient)
    assert grants_gov._post_json(grants_gov.GrantsGovSource.SEARCH_URL, {"keyword": "RNA"}) == {"errorcode": 0}
    assert "json" not in seen
    assert json.loads(seen["content"]) == {"keyword": "RNA"}
    assert seen["headers"]["Content-Type"] == "text/plain;charset=UTF-8"
    assert {name.lower() for name in seen["headers"]} <= {"accept", "content-type", "user-agent"}


@pytest.mark.parametrize("stage", ["search", "detail"])
def test_grants_gov_missing_official_response_is_a_source_failure(monkeypatch, stage):
    from dailydigest.ingest.grants_gov import GrantsGovSource

    def fake_post(url, _payload):
        if url.endswith("/search2") and stage != "search":
            return {"data": {"oppHits": [{"id": 123, "title": "RNA fellowship"}]}}
        return {"errorcode": 500, "msg": "Service unavailable", "data": None}

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)

    with pytest.raises(RuntimeError, match="Grants.gov"):
        GrantsGovSource().fetch(
            _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="RNA")
        )


def test_grants_gov_stale_forecast_without_a_current_round(monkeypatch):
    from dailydigest.ingest import grants_gov

    monkeypatch.setattr(grants_gov, "_today", lambda: date(2026, 12, 17))
    forecasts = {
        "old": {"fiscalYear": "2024", "lastUpdatedDate": "Nov 20, 2023"},
        "extended": {"fiscalYear": "2024", "lastUpdatedDate": "Nov 20, 2023", "estApplicationResponseDate": "Jan 15, 2027"},
        "recent": {"fiscalYear": 2025, "lastUpdatedDate": "Dec 10, 2026"},
        "current": {"fiscalYear": "2026", "lastUpdatedDate": "Nov 20, 2023"},
        "unknown": {},
        "posted": {"fiscalYear": "2024", "lastUpdatedDate": "Nov 20, 2023"},
    }

    def post(url, payload):
        if url == grants_gov.GrantsGovSource.SEARCH_URL:
            return {"data": {"oppHits": [
                {"id": k, "title": k, "oppStatus": "posted" if k == "posted" else "forecasted"}
                for k in forecasts
            ]}}
        key = payload["opportunityId"]
        return {"data": {"opportunityNumber": key, "forecast": forecasts[key]}}

    monkeypatch.setattr(grants_gov, "_post_json", post)
    source = grants_gov.GrantsGovSource()
    spec = _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="RNA")
    assert [item.external_id for item in source.fetch(spec)] == list(forecasts)[1:]


def test_grants_gov_one_unreadable_detail_does_not_discard_verified_calls(monkeypatch):
    import httpx

    from dailydigest.ingest import grants_gov

    monkeypatch.setattr(grants_gov, "_today", lambda: date(2026, 11, 3))

    def fake_post(url, payload):
        if url == grants_gov.GrantsGovSource.SEARCH_URL:
            return {"data": {"oppHits": [
                {"id": "1", "number": "A-1", "title": "Good call", "closeDate": "12/01/2026"},
                {"id": "2", "number": "A-2", "title": "Gone call", "closeDate": "12/01/2026"},
            ]}}
        if payload["opportunityId"] == "2":  # Still in the index, detail gone.
            request = httpx.Request("POST", url)
            raise httpx.HTTPStatusError("404", request=request, response=httpx.Response(404, request=request))
        return {"data": {"opportunityNumber": "A-1", "opportunityTitle": "Good call",
                         "synopsis": {"responseDate": "Dec 01, 2026", "applicantTypes": []}}}

    monkeypatch.setattr(grants_gov, "_post_json", fake_post)
    source = grants_gov.GrantsGovSource()
    spec = _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="RNA")
    assert [item.external_id for item in source.fetch(spec)] == ["A-1"]
    query = source.last_fetch_diagnostics["queries"][0]
    assert query["truncated"] is True and query["stop_reason"] == "failure"
    assert "1 of 2" in query["failure"]


@pytest.mark.parametrize("search_deadline", ["08/01/2026", "10/01/2026"])
@pytest.mark.parametrize("description", [
    "", "See full announcement for details",
    # Free-text explanations that name no complete date must not become one.
    "Electronically submitted applications must be submitted no later than 5:00 PM local time on the listed due date.",
    "Letters of intent due 30 days prior", "Applications accepted on a rolling basis through 2027",
])
def test_grants_gov_uses_updated_official_deadline_over_search_index(monkeypatch, search_deadline, description):
    from dailydigest.ingest.grants_gov import GrantsGovSource

    def fake_post(url, _payload):
        if url.endswith("/search2"):
            return {"data": {"oppHits": [{
                "id": 123,
                "title": "RNA fellowship",
                "closeDate": search_deadline,
            }]}}
        return {"data": {
            "opportunityTitle": "RNA fellowship",
            "synopsis": {"responseDateDesc": description, "responseDate": "10/15/2026"},
        }}

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)
    monkeypatch.setattr("dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 10))

    items = GrantsGovSource().fetch(
        _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="RNA")
    )

    assert len(items) == 1
    assert items[0].metadata["deadline"] == "2026-10-15"


def test_grants_gov_free_text_without_a_complete_date_keeps_the_search_deadline(monkeypatch):
    from dailydigest.ingest.grants_gov import GrantsGovSource

    def fake_post(url, _payload):
        if url.endswith("/search2"):
            return {"data": {"oppHits": [{"id": 7, "title": "RNA award", "closeDate": "12/01/2026"}]}}
        return {"data": {"opportunityTitle": "RNA award", "synopsis": {
            "responseDateDesc": "Applications are due by 5:00 PM on the listed due date."}}}

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)
    monkeypatch.setattr("dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 10))
    items = GrantsGovSource().fetch(
        _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="RNA"))
    assert [item.metadata["deadline"] for item in items] == ["2026-12-01"]


@pytest.mark.filterwarnings("error::dateutil.parser.UnknownTimezoneWarning")
def test_grants_gov_fetches_official_details_and_amounts(monkeypatch):
    from dailydigest.ingest.grants_gov import GrantsGovSource

    search_payload = {
        "data": {
            "oppHits": [
                {
                    "id": 123,
                    "number": "RFA-RNA-26-001",
                    "title": "RNA delivery research programme",
                    "agencyName": "National Institutes of Health",
                    "openDate": "08/01/2026",
                    "closeDate": "10/01/2026",
                    "oppStatus": "posted",
                }
            ]
        }
    }
    detail_payload = {
        "data": {
            "id": 123,
            "opportunityNumber": "RFA-RNA-26-001",
            "opportunityTitle": "RNA delivery research programme",
            "synopsis": {
                "agencyName": "National Institutes of Health",
                "synopsisDesc": "<p>Supports new RNA delivery systems.</p>",
                "postingDate": "Aug 1, 2026 12:00:00 AM EDT",
                "responseDateDesc": "October 1, 2026 at 11:59 PM ET",
                "awardFloor": "100000",
                "awardCeiling": "500000",
                "costSharing": False,
                "applicantTypes": [
                    {"description": "Private institutions of higher education"}
                ],
                "fundingInstruments": [{"description": "Grant"}],
            },
        }
    }
    calls = []

    def fake_post(url, payload):
        calls.append((url, payload))
        return search_payload if url.endswith("/search2") else detail_payload

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 10)
    )
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov.profile_search_terms",
        lambda limit: ["RNA nanotechnology"],
    )

    items = GrantsGovSource().fetch(
        _spec(
            name="Grants.gov",
            kind="grants_gov",
            section="opportunities",
            profile_driven=True,
            lookahead_days=180,
        )
    )

    assert len(items) == 1
    item = items[0]
    assert item.external_id == "RFA-RNA-26-001"
    assert item.metadata["official"] is True
    assert item.metadata["status"] == "open"
    assert item.metadata["deadline"] == "2026-10-01"
    assert item.metadata["amount_min"] == 100000
    assert item.metadata["amount_max"] == 500000
    assert item.metadata["currency"] == "USD"
    assert "Private institutions" in item.metadata["eligibility"]
    assert len(calls) == 2


def test_grants_gov_static_query_supports_multiple_terms(monkeypatch):
    """Fellowships are described by the award mechanism, not the science.

    A profile-keyword search never returns them, so the fellowship channel uses a
    pipe-separated static query. Each phrase must become its own API search.
    """
    from dailydigest.ingest.grants_gov import GrantsGovSource

    searched = []

    def fake_post(url, payload):
        if url.endswith("/search2"):
            searched.append(payload["keyword"])
            return {"data": {"oppHits": []}}
        return {"data": {}}

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 19)
    )

    GrantsGovSource().fetch(
        _spec(
            name="Grants.gov (fellowships and career awards)",
            kind="grants_gov",
            section="opportunities",
            query="postdoctoral fellowship| career development award |visiting scholar",
        )
    )
    assert searched == [
        "postdoctoral fellowship",
        "career development award",
        "visiting scholar",
    ]

    # A plain single-phrase query still behaves as before.
    searched.clear()
    GrantsGovSource().fetch(
        _spec(
            name="Grants.gov",
            kind="grants_gov",
            section="opportunities",
            query="RNA delivery",
        )
    )
    assert searched == ["RNA delivery"]


def test_biorxiv_drops_withdrawn_and_keeps_quality_metadata(monkeypatch):
    """Withdrawn preprints must never be recommended, and the fields that could
    answer preprint-quality questions later must be persisted now."""
    from dailydigest.ingest.biorxiv import BiorxivSource

    payload = {
        "collection": [
            {
                "doi": "10.1101/withdrawn.1",
                "title": "WITHDRAWN: A retracted study",
                "abstract": "Nope.",
                "authors": "Smith, A.",
                "date": "2026-08-17",
                "version": "2",
                "type": "withdrawn",
                "category": "biophysics",
                "author_corresponding_institution": "Somewhere",
            },
            {
                "doi": "10.1101/good.1",
                "title": "A programmable DNA origami actuator",
                "abstract": "We build a DNA origami device with tunable response.",
                "authors": "Yin, P.; Rothemund, P.",
                "date": "2026-08-17",
                "version": "3",
                "type": "new results",
                "category": "bioengineering",
                "author_corresponding_institution": "Harvard University",
            },
        ],
        "messages": [{"total": 2}],
    }
    monkeypatch.setattr(
        "dailydigest.ingest.biorxiv._get_json",
        lambda client, url: payload if url.endswith("/0") else {"collection": []},
    )

    items = BiorxivSource().fetch(
        _spec(name="bioRxiv (recent)", kind="biorxiv", server="biorxiv"), days=2
    )
    titles = [i.title for i in items]
    assert not any(t.upper().startswith("WITHDRAWN") for t in titles)
    assert "A programmable DNA origami actuator" in titles

    kept = next(i for i in items if "origami" in i.title)
    assert kept.metadata["preprint_version"] == "3"
    assert kept.metadata["preprint_type"] == "new results"
    assert kept.metadata["corresponding_institution"] == "Harvard University"
    assert kept.metadata["preprint_category"] == "bioengineering"


def test_openalex_venue_source_honours_configured_work_types(monkeypatch):
    """A preprint repository needs type:preprint, not the default type:article.

    OpenAlex records ChemRxiv output as ``type:preprint``, so the hardcoded
    ``type:article`` filter returned zero items for that whole channel.
    """
    from dailydigest.ingest.openalex import OpenAlexVenuesSource

    seen = {}

    def fake_get(url, params, headers):
        seen["filter"] = params["filter"]
        return {"results": [], "meta": {"next_cursor": None}}

    monkeypatch.setattr("dailydigest.ingest.openalex._get_json", fake_get)

    OpenAlexVenuesSource().fetch(
        _spec(
            name="ChemRxiv (via OpenAlex)",
            kind="openalex_venues",
            section="research",
            venue_ids=["S4393918830"],
            openalex_types="preprint",
        )
    )
    assert "type:preprint" in seen["filter"]
    assert "type:article" not in seen["filter"]
    assert "primary_location.source.id:S4393918830" in seen["filter"]

    OpenAlexVenuesSource().fetch(
        _spec(
            name="ACS flagships (via OpenAlex)",
            kind="openalex_venues",
            section="research",
            venue_ids=["S145476921"],
        )
    )
    assert "type:article" in seen["filter"]


def test_grants_gov_eligibility_order_is_stable_across_fetches(monkeypatch):
    """Grants.gov shuffles applicantTypes per call.

    The order leaked into the opportunity snapshot hash, so every grant looked
    materially changed on every brew and was re-surfaced in every digest.
    """
    from dailydigest.ingest.grants_gov import GrantsGovSource

    shuffled = [
        ["Small businesses", "County governments", "State governments"],
        ["State governments", "Small businesses", "County governments"],
    ]

    def _payloads(applicant_types):
        return (
            {
                "data": {
                    "oppHits": [
                        {
                            "id": 77,
                            "number": "RFA-ORDER-26-001",
                            "title": "Stable ordering programme",
                            "closeDate": "10/01/2026",
                            "oppStatus": "posted",
                        }
                    ]
                }
            },
            {
                "data": {
                    "opportunityNumber": "RFA-ORDER-26-001",
                    "opportunityTitle": "Stable ordering programme",
                    "synopsis": {
                        "agencyName": "NIH",
                        "applicantTypes": [
                            {"description": name} for name in applicant_types
                        ],
                        "fundingInstruments": [{"description": "Grant"}],
                    },
                }
            },
        )

    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 10)
    )
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov.profile_search_terms", lambda limit: ["RNA"]
    )

    seen = []
    for applicant_types in shuffled:
        search_payload, detail_payload = _payloads(applicant_types)
        monkeypatch.setattr(
            "dailydigest.ingest.grants_gov._post_json",
            lambda url, payload, s=search_payload, d=detail_payload: (
                s if url.endswith("/search2") else d
            ),
        )
        item = GrantsGovSource().fetch(
            _spec(
                name="Grants.gov",
                kind="grants_gov",
                section="opportunities",
                profile_driven=True,
                lookahead_days=180,
            )
        )[0]
        seen.append((item.metadata["eligibility"], item.metadata["eligibility_tags"]))

    assert seen[0] == seen[1]
    assert seen[0][1] == ["County governments", "Small businesses", "State governments"]


def test_event_rss_keeps_only_upcoming_open_events(monkeypatch):
    from dailydigest.ingest.events_rss import EventsRSSSource

    feed = b"""<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Official events</title>
      <item>
        <guid>event-1</guid><title>RNA nanotechnology workshop</title>
        <link>https://example.org/events/rna</link>
        <description><![CDATA[
          Date: 17 - 25 Aug 2026<br/>
          Location: EMBL Heidelberg<br/>
          Deadline(s): Application: 12 Aug 2026<br/>
          A practical workshop for RNA designers.
        ]]></description>
        <pubDate>Mon, 10 Aug 2026 08:00:00 GMT</pubDate>
      </item>
      <item>
        <guid>event-2</guid><title>Closed course</title>
        <link>https://example.org/events/closed</link>
        <description><![CDATA[
          Date: 20 - 22 Aug 2026<br/>
          Location: Online<br/>
          Deadline(s): Application: Closed
        ]]></description>
      </item>
    </channel></rss>"""
    detail_pages = {
        "https://example.org/events/rna": b"""
          <main><p>Date: <span>17 - 25 Aug 2026</span></p>
          <p>Location: <span>EMBL Heidelberg</span></p>
          <p>Deadline(s):</p><p>Application: <span>12 Aug 2026</span></p></main>
        """,
        "https://example.org/events/closed": b"""
          <main><p>Date: <span>20 - 22 Aug 2026</span></p>
          <p>Location: <span>Online</span></p>
          <p>Deadline(s):</p><p>Application: <span>Closed</span></p></main>
        """,
    }

    def fake_get(url):
        return feed if url == "https://example.org/feed" else detail_pages[url]

    monkeypatch.setattr("dailydigest.ingest.events_rss._http_get_bytes", fake_get)
    monkeypatch.setattr(
        "dailydigest.ingest.events_rss._today", lambda: date(2026, 8, 10)
    )

    items = EventsRSSSource().fetch(
        SourceSpec(
            name="EMBL Events",
            kind="events_rss",
            section="events",
            url="https://example.org/feed",
            lookahead_days=365,
        )
    )

    assert len(items) == 1
    assert items[0].title == "RNA nanotechnology workshop"
    assert items[0].metadata["official"] is True
    assert items[0].metadata["status"] == "open"
    assert items[0].metadata["event_start"] == "2026-08-17"
    assert items[0].metadata["event_end"] == "2026-08-25"
    assert items[0].metadata["deadline"] == "2026-08-12"
    assert items[0].metadata["location"] == "EMBL Heidelberg"
    assert items[0].metadata["format"] == "in_person"


def test_grants_gov_supports_forecast_schema(monkeypatch):
    from dailydigest.ingest.grants_gov import GrantsGovSource

    def fake_post(url, payload):
        if url.endswith("/search2"):
            return {
                "data": {
                    "oppHits": [
                        {
                            "id": "363474",
                            "number": "RFA-RM-28-006",
                            "title": "Transformative RNA technologies",
                            "agency": "National Institutes of Health",
                            "openDate": "08/05/2026",
                            "closeDate": "",
                            "oppStatus": "forecasted",
                        }
                    ]
                }
            }
        return {
            "data": {
                "opportunityNumber": "RFA-RM-28-006",
                "opportunityTitle": "Transformative RNA technologies",
                "agencyDetails": {"agencyName": "National Institutes of Health"},
                "forecast": {
                    "forecastDesc": "Forthcoming support for new RNA technologies.",
                    "postingDate": "Aug 05, 2026 12:00:00 AM EDT",
                    "estApplicationResponseDate": "Feb 15, 2027 12:00:00 AM EST",
                    "awardCeiling": "500000",
                    "costSharing": False,
                    "applicantTypes": [
                        {"description": "Private institutions of higher education"}
                    ],
                    "fundingInstruments": [{"description": "Cooperative Agreement"}],
                },
            }
        }

    monkeypatch.setattr("dailydigest.ingest.grants_gov._post_json", fake_post)
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov._today", lambda: date(2026, 8, 10)
    )
    monkeypatch.setattr(
        "dailydigest.ingest.grants_gov.profile_search_terms", lambda limit: ["RNA"]
    )

    items = GrantsGovSource().fetch(
        SourceSpec(
            name="Grants.gov",
            kind="grants_gov",
            section="opportunities",
            profile_driven=True,
            lookahead_days=365,
        )
    )

    assert len(items) == 1
    assert items[0].metadata["status"] == "forthcoming"
    assert items[0].metadata["deadline"] == "2027-02-15"
    assert items[0].metadata["amount_max"] == 500000
    assert items[0].authors == "National Institutes of Health"
    assert "forthcoming support" in items[0].abstract.casefold()


# ---------------------------------------------------------------------------
# FDA — most-recent submission by date
# ---------------------------------------------------------------------------


def test_fda_picks_most_recent_submission(monkeypatch):
    """Abstract and date should come from the submission with the highest status date."""
    from dailydigest.ingest.fda import FDASource

    entry = {
        "application_number": "NDA123456",
        "sponsor_name": "BioPharm Inc",
        "products": [{"brand_name": "Drugex", "active_ingredients": [{"name": "compound-A"}]}],
        "submissions": [
            {
                "submission_type": "ORIG",
                "submission_status": "AP",
                "submission_status_date": "20260101",
                "submission_class_code_description": "Original approval",
            },
            {
                "submission_type": "SUPPL",
                "submission_status": "AP",
                "submission_status_date": "20260501",  # more recent
                "submission_class_code_description": "Label update",
            },
        ],
    }

    def fake_get_json(url, params):
        return {"results": [entry]}

    monkeypatch.setattr("dailydigest.ingest.fda._get_json", fake_get_json)

    items = FDASource().fetch(_spec(name="openFDA", kind="fda_api", section="regulatory"))

    assert len(items) == 1
    assert "20260501" in items[0].abstract
    assert "Label update" in items[0].abstract


# ---------------------------------------------------------------------------
# Config — load_profile error handling
# ---------------------------------------------------------------------------


def test_load_profile_raises_readable_error_on_bad_yaml(tmp_path, monkeypatch):
    import pytest

    bad_profile = tmp_path / "bad.yaml"
    bad_profile.write_text("- this is a list not a mapping\n")

    monkeypatch.setenv("PROFILE_PATH", str(bad_profile))

    from dailydigest import config as config_mod
    config_mod.reload_settings()

    with pytest.raises(ValueError, match="must be a YAML mapping"):
        config_mod.load_profile(str(bad_profile))


def test_load_profile_raises_readable_error_on_missing_bio(tmp_path):
    import pytest

    bad_profile = tmp_path / "nobio.yaml"
    bad_profile.write_text("keywords: [RNA]\n")

    from dailydigest import config as config_mod

    with pytest.raises(ValueError, match="invalid"):
        config_mod.load_profile(str(bad_profile))


def test_grants_gov_completed_round_with_several_historical_due_dates(monkeypatch):
    from dailydigest.ingest import grants_gov

    monkeypatch.setattr(grants_gov, "_today", lambda: date(2026, 12, 17))
    dates = "Letters due July 26, 2011. Full applications due October 3, 2011 or November 2, 2011."
    rows = {
        "past": {},
        "extended": {"responseDate": "Jan 15, 2027"},
        "rolling": {"responseDateDesc": dates + " Now accepting rolling applications."},
        "later": {"responseDateDesc": dates + " Reopened until 2027-02-10."},
        "recent": {"lastUpdatedDate": "Dec 10, 2026"},
        "unclear": {"responseDateDesc": "Contact the program office."},
    }

    def post(url, payload):
        if url == grants_gov.GrantsGovSource.SEARCH_URL:
            return {"data": {"oppHits": [{"id": k, "title": "Example FY 2012"} for k in rows]}}
        key = payload["opportunityId"]
        return {"data": {"opportunityNumber": key, "synopsis": {
            "postingDate": "Jul 06, 2011", "responseDateDesc": dates, **rows[key]}}}

    monkeypatch.setattr(grants_gov, "_post_json", post)
    spec = _spec(name="Grants.gov", kind="grants_gov", section="opportunities", query="climate")
    assert [item.external_id for item in grants_gov.GrantsGovSource().fetch(spec)] == list(rows)[1:]
