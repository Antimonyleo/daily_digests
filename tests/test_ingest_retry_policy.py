"""Permanent source refusals should fail once; temporary failures can recover."""
import httpx
import pytest
from contextlib import contextmanager
from tenacity import RetryError, wait_none


def _client(respond):
    class FixtureClient:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def get(self, url, **kwargs):
            request = httpx.Request('GET', url)
            response = respond(request)
            response.request = request
            return response

        @contextmanager
        def stream(self, method, url, **kwargs):
            yield self.get(url)

    return FixtureClient


@pytest.mark.parametrize("adapter", ["rss", "arxiv"])
@pytest.mark.parametrize("status,attempts", [(403, 1), (404, 1), (410, 1), (429, 3), (503, 3)])
def test_source_retry_distinguishes_permanent_status(monkeypatch, adapter, status, attempts):
    from dailydigest.ingest import arxiv, rss

    module = rss if adapter == "rss" else arxiv
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status)

    monkeypatch.setattr(httpx, "Client", _client(respond))
    monkeypatch.setattr(arxiv, "_arxiv_polite_wait", lambda: None)
    function = module._http_get_bytes if adapter == "rss" else module._http_get_text
    function = function.retry_with(wait=wait_none(), sleep=lambda _: None)
    with pytest.raises((httpx.HTTPStatusError, RetryError)):
        function("https://fixture.invalid/feed", *([] if adapter == "rss" else [{}]))
    assert len(calls) == attempts


def test_arxiv_reports_last_http_status_after_retries(monkeypatch):
    from dailydigest.ingest import arxiv
    from dailydigest.models import SourceSpec

    responses = iter([503, 503, 429])
    monkeypatch.setattr(httpx, "Client", _client(lambda _: httpx.Response(next(responses))))
    monkeypatch.setattr(arxiv, "_arxiv_polite_wait", lambda: None)
    monkeypatch.setattr(arxiv, "_http_get_text", arxiv._http_get_text.retry_with(wait=wait_none()))
    with pytest.raises(RuntimeError, match="HTTPStatusError.*429"):
        arxiv.ArxivSource().fetch(SourceSpec(name="arXiv cs.LG", kind="arxiv", category="cs.LG"))


def test_transient_network_failure_can_recover(monkeypatch):
    from dailydigest.ingest import rss

    calls = []

    def respond(request):
        calls.append(request)
        if len(calls) == 1:
            raise httpx.ReadTimeout("fixture timeout", request=request)
        return httpx.Response(200, content=b"feed")

    monkeypatch.setattr(httpx, "Client", _client(respond))
    assert rss._http_get_bytes.retry_with(wait=wait_none(), sleep=lambda _: None)("https://fixture.invalid/feed") == b"feed"
    assert len(calls) == 2


def _stalled_biorxiv(monkeypatch, stalls, status=200):
    """bioRxiv API whose first ``stalls`` requests time out, with real retry timing removed."""
    from dailydigest.ingest import biorxiv

    calls, pauses = [], []

    def respond(request):
        calls.append(request)
        if len(calls) <= stalls:
            raise httpx.ReadTimeout("fixture timeout", request=request)
        return httpx.Response(status, json={"messages": [{"total": 0}], "collection": []})

    monkeypatch.setattr(httpx, "Client", _client(respond))
    monkeypatch.setattr(biorxiv, "_get_json", biorxiv._get_json.retry_with(wait=wait_none(), sleep=lambda _: None))
    monkeypatch.setattr(biorxiv.time, "sleep", pauses.append)
    return biorxiv, calls, pauses


def _biorxiv_fetch(biorxiv, patient):
    from dailydigest.models import SourceSpec

    adapter = biorxiv.BiorxivSource()
    adapter.patient = patient
    return adapter.fetch(SourceSpec(name="bioRxiv (recent)", kind="biorxiv", server="biorxiv"), days=5)


def test_public_collector_waits_out_a_biorxiv_stall(monkeypatch):
    biorxiv, calls, pauses = _stalled_biorxiv(monkeypatch, stalls=4)
    assert _biorxiv_fetch(biorxiv, patient=True) == []
    assert len(calls) == 5 and pauses == [biorxiv.PATIENT_PAUSES[0]]


def test_reader_brew_keeps_the_short_biorxiv_budget(monkeypatch):
    biorxiv, calls, pauses = _stalled_biorxiv(monkeypatch, stalls=4)
    with pytest.raises(RuntimeError, match="RetryError"):
        _biorxiv_fetch(biorxiv, patient=False)
    assert len(calls) == 3 and pauses == []


def test_patient_biorxiv_still_gives_up_on_a_long_outage(monkeypatch):
    biorxiv, calls, pauses = _stalled_biorxiv(monkeypatch, stalls=100)
    with pytest.raises(RuntimeError, match="RetryError"):
        _biorxiv_fetch(biorxiv, patient=True)
    assert len(calls) == 3 * (len(biorxiv.PATIENT_PAUSES) + 1)
    assert pauses == list(biorxiv.PATIENT_PAUSES)


def test_patient_biorxiv_does_not_wait_on_a_refusal(monkeypatch):
    biorxiv, calls, pauses = _stalled_biorxiv(monkeypatch, stalls=0, status=403)
    with pytest.raises(RuntimeError, match="403"):
        _biorxiv_fetch(biorxiv, patient=True)
    assert len(calls) == 1 and pauses == []
