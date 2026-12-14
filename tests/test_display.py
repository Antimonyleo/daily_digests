from __future__ import annotations

import pytest

from dailydigest.display import content_type_label, reason_line, safe_url


def test_safe_url_allows_only_http_and_https_links():
    assert safe_url("https://example.com/a?b=1") == "https://example.com/a?b=1"
    assert safe_url("http://example.com") == "http://example.com"
    assert safe_url("javascript:alert(1)") == "#"
    assert safe_url("data:text/html,hi") == "#"
    assert safe_url("/relative") == "#"


@pytest.mark.parametrize("url", ["https://[", "https://[bad]/paper", "https://example.com:bad/paper"])
def test_malformed_feed_url_becomes_an_inert_link(url):
    assert safe_url(url) == "#"


def test_content_type_label_only_tags_non_research_types():
    assert content_type_label("review") == "Review"
    assert content_type_label("method") == "Method"
    assert content_type_label("dataset") == "Dataset"
    assert content_type_label("clinical") == "Clinical"
    # Primary research / plain article and anything else get no badge.
    assert content_type_label("research") == ""
    assert content_type_label("article") == ""
    assert content_type_label("editorial") == ""
    assert content_type_label("") == ""
    assert content_type_label(None) == ""


def test_reason_line_uses_primary_facet_and_high_profile_suffix():
    assert reason_line("RNA nanotechnology") == "Shown for RNA nanotechnology"
    assert (
        reason_line("RNA nanotechnology", high_profile=True)
        == "Shown for RNA nanotechnology · high-profile journal"
    )
    assert (
        reason_line("RNA nanotechnology", high_profile=True, journal="Nature")
        == "Shown for RNA nanotechnology · Nature"
    )


def test_reason_line_falls_back_and_never_renders_broken_line():
    # Empty facet with no fallback signals -> omit entirely.
    assert reason_line("") == ""
    assert reason_line(None, tags=[], why_shown=[]) == ""
    # Empty facet but a why_shown signal -> fall back to it.
    assert reason_line("", why_shown=["Reliable source"]) == "Shown for Reliable source"
    # Underscored tags are humanized.
    assert reason_line("", tags=["high_quality_source"]) == "Shown for high quality source"
    # Never produce "Shown for ." from an empty facet.
    assert "Shown for ." not in reason_line("")

