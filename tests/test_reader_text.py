"""The website reader writes each paper's text exactly like the app.

reader/fixtures/text-golden.json holds fictional feed records (unicode, missing
and header-only abstracts, long author lists, DOI and no DOI, preprints, news),
fictional reader profiles and fictional recorded provider answers, with what the
Python app makes of them: local extractive summaries, the card's text fields,
the provider prompt and request, the parsed and refined provider summaries with
their fallbacks, the Zotero item and its RIS file. reader/text.test.mjs checks
reader/text.mjs against the same file. No provider is contacted: the HTTP call
is replaced by the recorded answers. Regenerate after an intended change with
DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from dailydigest import summarize, zotero
from dailydigest.ingest.rss import feed_publication_kind, strip_feed_metadata
from dailydigest.models import Profile
from dailydigest.publications import article_doi, publication_label
from dailydigest.rank.article_evidence import assess_article_evidence
from dailydigest.rank.contribution import analyze_contribution
from dailydigest.rank.contribution_claims import contribution_claims
from dailydigest.store import ItemRow

GOLDEN = Path(__file__).resolve().parents[1] / "reader" / "fixtures" / "text-golden.json"
REFERENCE_DAY = date(2026, 12, 10)

_FIRST = ["Alexandra", "Benedikt", "Chiara", "Dmitri", "Eleanor", "Farhan", "Greta", "Hiroshi", "Ingrid", "Joaquín"]
_LAST = ["Whitfield", "Okonkwo", "Lindqvist", "Moreau", "Tanaka", "Valdés", "Brennan", "Kowalczyk", "Haddad", "Novak"]
# 400 distinct people: longer than the 6000-character Details limit.
_MANY = ", ".join(f"{_FIRST[i % 10]} {_LAST[(i // 10) % 10]}{'' if i < 100 else ' ' + _LAST[(i // 100) % 10]}"
                  for i in range(400))

RECORDS = [
    {"seq": 1, "section": "research", "source": "Nature Biotechnology",
     "title": "De novo binders neutralize a fictional toxin",
     "abstract": ("Toxin neutralization remains a major challenge for field medicine. Here we engineered de novo "
                  "protein binders (DPBs) that neutralize a fictional snake toxin. The best binder reduced lethality by 85% "
                  "in 12 mice compared with untreated controls. This study is limited by a small cohort of 12 mice "
                  "and a single toxin variant. Code is publicly available at https://example.org/code."),
     "authors": "Ada Lovelace, Alan Turing, Grace Hopper", "url": "https://doi.org/10.5555/fict.0001",
     "published_at": "2026-12-01T08:00:00+00:00", "metadata": {"doi": "10.5555/FICT.0001"},
     "ranking": {"primary_facet": "Protein engineering and design", "why_shown": ["strong topic match"],
                 "tags": [], "content_type": "method", "selection_reason": "protected published-journal slot"}},
    {"seq": 2, "section": "research", "source": "OpenAlex", "title": "Faster fictional PETase variants",
     "abstract": ("Background: Fictional enzymes degrade plastics slowly. Methods: We screened 240 variants of a "
                  "fictional PETase in vitro. Results: The best variant increased depolymerization 4.2-fold at "
                  "40 °C. Conclusions: Directed evolution yields faster enzymes. Limitations: Only one plastic film "
                  "was tested."),
     "authors": "Müller, Jürgen; Kierkegaard, Søren; 王, 小明", "url": "https://example.org/article/2",
     "external_id": "doi:10.5555/FICT.0002", "published_at": "2025-11-30T23:30:00+00:00",
     "metadata": {"venue": "Journal of fictional catalysis and biotechnology", "abstract_source": {"name": "Crossref"},
                  "publication_types": ["Research article"]},
     "ranking": {"primary_facet": "", "why_shown": ["enzyme_engineering match"], "tags": ["high_quality_source"],
                 "content_type": "article", "selection_reason": "custom balance slot"}},
    {"seq": 3, "section": "research", "source": "Nature Nanotechnology",
     "title": "RNA origami tiles form micrometre lattices",
     "abstract": ("Nature Nanotechnology, Published online: 13 October 2026; doi:10.1038/s41565-026-01234-5"
                  "Fictional RNA origami tiles assemble into 2 µm lattices within 3 hours. We show that "
                  "kissing-loop assembly of RNA origami reaches 95% yield across 4 designs. Straße-scale "
                  "flows 🧬 were not examined."),
     "authors": _MANY, "url": "https://www.nature.com/articles/s41565-026-01234-5",
     "published_at": "2026-12-09T00:00:00+00:00", "metadata": {},
     "ranking": {"primary_facet": "RNA nanotechnology", "why_shown": [], "tags": [], "content_type": "article",
                 "selection_reason": "score-ranked slot"}},
    {"seq": 4, "section": "research", "source": "arXiv q-bio.BM (recent)", "title": "Protein folding with graphs",
     "abstract": ("Predicting folds remains difficult for orphan proteins, e.g. those without homologs. We introduce "
                  "the Graph Folding Network (GFN), a method that predicts protein structure from sequence. "
                  "GFN outperforms baselines by 12% on 300 targets (Fig. 2) vs. prior tools. All data are "
                  "publicly available."),
     "authors": "J. Smith et al.", "url": "https://arxiv.org/abs/2612.01234",
     "published_at": "2026-12-08T12:00:00+00:00", "metadata": {},
     "ranking": {"primary_facet": "Protein engineering and design", "why_shown": [], "tags": [],
                 "content_type": "method", "selection_reason": "capped preprint slot"}},
    {"seq": 5, "section": "research", "source": "Example Journal", "title": "A paper without an abstract",
     "abstract": "", "authors": "", "url": "https://example-journal.org/doi/10.5555/fict.0005",
     "published_at": None,
     "metadata": {"abstract_missing": {"reason": "blocked", "host": "www.example-journal.org"}},
     "ranking": {"primary_facet": "", "why_shown": [], "tags": [], "content_type": "article"}},
    {"seq": 6, "section": "research", "source": "Advanced Drug Delivery Reviews",
     "title": "Lipid nanoparticles beyond the liver",
     "abstract": ("In this review, we summarize advances in fictional lipid nanoparticles for mRNA delivery. We "
                  "discuss ionizable lipids, targeting ligands and manufacturing. Together, these advances suggest "
                  "routes to extrahepatic delivery."),
     "authors": "National Institutes of Fiction", "url": "https://example.org/review/6",
     "published_at": "2026-12-07T09:15:00+00:00", "metadata": {"publication_types": ["Review"]},
     "ranking": {"primary_facet": "lipid nanoparticles", "why_shown": [], "tags": [], "content_type": "review"}},
    {"seq": 7, "section": "industry", "source": "Fictional Pharma News (recent)",
     "title": "Acme Bio raises $120 million",
     "abstract": ("Acme Bio raised $120 million to expand its fictional gene therapy plant. The company said "
                  "production will triple by 2028. Analysts were cautious."),
     "authors": "", "url": "http://news.example.com/acme?utm_source=x", "published_at": "2026-12-09T15:00:00+00:00",
     "metadata": {}, "ranking": {"primary_facet": "gene therapy", "why_shown": [], "tags": []}},
    {"seq": 8, "section": "research", "source": "PLOS ONE", "title": "Misfolding in fictional organisms",
     "abstract": ("Protein misfolding remains poorly understood in fictional organisms. Existing methods are "
                  "limited by low throughput. There is a need for better tools."),
     "authors": "Smith, John, Doe, Jane", "url": "https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0123456",
     "published_at": "2026-12-06T00:00:00+00:00", "metadata": {}, "ranking": {}},
    {"seq": 9, "section": "research", "source": "Chemical Science",
     "title": "Patchy particles crystallize three ways",
     "abstract": ("Chem. Sci., 2026, Accepted Manuscript DOI: 10.1039/D6SC01234A, Edge Article Open Access This "
                  "article is licensed under a Creative Commons Attribution 3.0 Unported Licence. A. Author, "
                  "B. Writer, C. Scribe Colloidal crystals assemble slowly. Here we used patchy particles to probe "
                  "colloidal crystallization. We demonstrate that patchy particles "
                  "form 3 distinct lattices with 90% purity. The content of this RSS Feed (c) The Royal Society "
                  "of Chemistry"),
     "authors": "Author A, Writer B, Scribe C", "url": "https://pubs.rsc.org/en/content/articlelanding/2026/sc/d6sc01234a",
     "published_at": "2026-12-05T00:00:00+00:00", "metadata": {},
     "ranking": {"primary_facet": "Colloidal self-assembly", "why_shown": [], "tags": [], "content_type": "article"}},
    {"seq": 10, "section": "research", "source": "Advanced Science", "title": "Hydrogels heal wounds faster",
     "abstract": ("Advanced Science, Volume 13, Issue 26, 8 May 2026. Abstract: Fictional hydrogels heal wounds. "
                  "We developed a hydrogel that closed wounds 2-fold faster in rats (n = 8). These results suggest "
                  "topical use, but the hydrogel was not externally validated."),
     "authors": "Dao TM, Ghent S, Uversky VN", "url": "https://onlinelibrary.wiley.com/doi/full/10.5555/fict.0010?af=R",
     "published_at": "2026-05-08T00:00:00+00:00", "metadata": {"abstract_source": {"name": "publisher page",
                                                                                  "host": "www.wiley-fiction.com"}},
     "ranking": {"primary_facet": "", "why_shown": [], "tags": []}},
    {"seq": 11, "section": "research", "source": "Physical Review Fluids", "title": "Straße flows with Δp",
     "abstract": ("We measured 5 µm Straße-scale fictional flows (Δp = 3 Pa) and found a 30% drop in drag. "
                  "Ölfarben were not tested, and the analysis is limited to one channel geometry."),
     "authors": "Ölberg, Ærøskøbing; Ñúñez, Ícaro", "url": "ftp://example.org/flows",
     "published_at": "2026-12-10T05:00:00+00:00", "metadata": {"is_retracted": True}, "ranking": {}},
    {"seq": 12, "section": "ai", "source": "Hacker News", "title": "Show HN: a fictional tool",
     "abstract": "Article URL: https://x.example/a Comments URL: https://news.example/b Points: 120 # Comments: 45",
     "authors": "", "url": "https://x.example/a", "published_at": "2026-12-10T01:00:00+00:00", "metadata": {},
     "ranking": {"why_shown": [], "tags": ["llm_tools"]}},
    {"seq": 13, "section": "research", "source": "medRxiv", "title": "A pilot trial of fictional drug X",
     "abstract": ("In this pilot study we enrolled 12 patients with fictional disease. Drug X reduced symptoms by "
                  "40% (p = 0.03) over 6 weeks. Larger trials are needed to confirm efficacy."),
     "authors": "Mei Chen and Rahul Gupta", "url": "https://doi.org/10.1101/2026.12.01.123456",
     "published_at": "2026-12-02T00:00:00+00:00", "metadata": {"preprint_version": 1}, "ranking": {}},
    {"seq": 14, "section": "regulatory", "source": "FDA", "title": "FDA approves fictional therapy",
     "abstract": ("The FDA approved a fictional therapy for rare disease on 3 December 2026. Approval was based "
                  "on a phase 3 trial with 220 participants that met its primary endpoint."),
     "authors": "U.S. Food and Drug Administration", "url": "https://www.fda.gov/news/fictional",
     "published_at": "2026-12-03T16:00:00+00:00", "metadata": {}, "ranking": {}},
]

PROFILES = [
    None,
    {"bio": "I design proteins and enzymes.\nAlso RNA nanostructures and colloids.",
     "keywords": ["protein design", "RNA origami", " enzyme engineering "],
     "canonical_facets": {
         "Protein engineering and design": {"description": "Designing new proteins",
                                            "aliases": ["protein design", "de novo binders"]},
         "RNA nanotechnology": {"aliases": ["RNA origami"]},
         "Colloidal self-assembly": {"aliases": ["patchy particles"]},
     }},
    {"bio": "General reader.", "keywords": ["lipid nanoparticles", "mRNA delivery", "plastics"]},
]

EXTRA_ABSTRACTS = [
    "doi:10.5555/abc.123 We show a 3-fold gain.",
    "New England Journal of Medicine, Ahead of Print. A fictional trial enrolled 300 patients.",
    "ABSTRACT Fictional proteins fold. SIGNIFICANCE Fictional proteins matter.",
    "A teaser sentence.AbstractThe full abstract starts here and continues for a while.",
    "Summary: Glued.Sentences are split here. Non‑breaking  spaces\tcollapse.",
]

STORED_SUMMARIES = [
    ("Key finding: We report a 3-fold gain in 12 mice.\nWhy read: May contain details worth checking.\n"
     "Caveat: Not yet peer reviewed; only 12 mice were studied.", "research", "A fictional paper about mice."),
    ("Key finding: Nature Nanotechnology, Published online: 13 October 2026; doi:10.1038/s41565-026-01234-5\n"
     "Caveat: None.", "research", ""),
    ("Key finding: Funding for fictional labs. Caveat: Small cohort.", "opportunities", ""),
    ("Key finding: A tool. Why read: For RNA origami: it builds tiles. Caveat: The abstract is short; "
     "limited to in vitro assays", "research", "RNA tiles in vitro"),
    ("Plain text without labels.", "research", ""),
]

PROVIDER_TEXTS = [
    '{"1": "Key finding: A.\\nCaveat: B.", "x": "Key finding: C.\\nCaveat: D.", " 2 ": "Key finding: E.\\nCaveat: F."}',
    '{"3": "Key finding: A.\\nWhy read: B.\\nCaveat: C.", "4": "Key finding: A.\\nWhy read:\\nCaveat: C."}',
    '{"5": "Caveat: A.\\nKey finding: B.", "6": 7, "7": "Key finding: A.\\r\\nCaveat: B.\\n"}',
    '[1, 2]',
    '```json\n{"1": "Key finding: A.\\nCaveat: B."}\n```',
    '{"1_0": "Key finding: A.\\nCaveat: B.", "+8": "Key finding: \\u00e9t\\u00e9.\\u2028Caveat: B."}',
]

AUTHORS = [
    "Robinson, N. E.; Gerber, B.; Zhang, W.; Wang, K.",
    "Dao TM, Ghent S, Uversky VN, Rahman T",
    "Smith, J., Doe, A. B.",
    "David Blumenthal and James A. Morone",
    "Department of Fiction, University of Nowhere",
    "Mary-Jane O’Neil & Zoë Ångström",
    "A",
    "J. Smith et al.",
    "Ada Lovelace, ...",
]
DOI_VALUES = [
    "https://doi.org/10.1000/ABC(1)).", "doi: 10.1000/xyz;", "https://dx.doi.org/10.1000%2Fpct", "10.1000",
    "https://www.nature.com/articles/s41586-026-01234-x", "https://example.org/content/10.1000/abc/full",
    "https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0000001&id=10.1371/x",
    "http://[broken/10.1000/x", None,
]
URLS = ["https://example.org/a", " http://Example.org:8080/b ", "https://example.org:99999/x", "javascript:alert(1)",
        "//example.org/x", "", "https://user@host.example/p", "HTTPS://EXAMPLE.ORG"]
DATES = [("2026-10-12", "2026-12-10"), ("2025-01-02", "2026-12-10"), ("2026-02-30", None), (" 2026-07-04 ", None),
         ("soon", None), (None, None)]
SOURCES = ["bioRxiv (recent)", "Angew. Chem. Int. Ed.", "Genomics, proteomics & bioinformatics",
           "Chem (Cell Press)", "eLife", "  Nature  ", "arXiv q-bio.QM (your topics)"]
REASONS = [("RNA nanotechnology", {}), ("", {"why_shown": ["", "topic_match"], "tags": ["x"]}),
           ("", {"tags": ["high_quality_source"]}), ("", {}),
           ("Protein design", {"high_profile": True, "journal": "Nature"}), (" ", {"high_profile": True})]
SELECTION = ["Score-ranked slot", "  capped   preprint slot ", "one of many.", "", "élan picks"]

SETTINGS = {"api": {"llm_backend": "api", "llm_api_key": "sk-fictional-test", "llm_model": "gpt-4o-mini",
                    "llm_base_url": "https://api.openai.com/v1"},
            "anthropic": {"llm_backend": "anthropic", "llm_api_key": "sk-ant-fictional-test",
                          "llm_model": "claude-haiku-4-5-20251001", "llm_base_url": "https://api.anthropic.com/v1/"},
            "custom": {"llm_backend": "api", "llm_api_key": "fictional", "llm_model": "fictional/model-1",
                       "llm_base_url": "https://openrouter.example/api/v1//"},
            "nokey": {"llm_backend": "api", "llm_api_key": "", "llm_model": "gpt-4o-mini",
                      "llm_base_url": "https://api.openai.com/v1"}}


def _openai(content):
    return {"data": {"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}}


def _anthropic(text):
    return {"data": {"content": [{"type": "text", "text": text}, {"type": "tool_use", "id": "x"}]}}


_BATCH_ONE = json.dumps({
    "1": ("Key finding: DPBs cut lethality by 85% in 12 mice.\nWhy read: For Protein engineering and design: "
          "binders were engineered de novo.\nCaveat: Only 12 mice and one toxin variant were tested."),
    "2": "Key finding: A PETase variant was 4.2-fold faster.\nCaveat: None.",
    "3": "Key finding: only one line",
    "4": ("Key finding: GFN beats baselines by 12% on 300 targets.\nWhy read: It may contain details worth "
          "checking.\nCaveat: This is a preprint and not peer-reviewed."),
    "99": "Key finding: stray.\nCaveat: None.",
    "6": ["not a string"],
})
_BATCH_ANTHROPIC = json.dumps({
    "1": "Key finding: Binders protected 85% of mice.\nCaveat: The abstract is short; limited to 12 mice.",
    "5": "Key finding: No abstract is available, so the findings cannot be assessed from the title alone.\nCaveat: None.",
    "6": "Key finding: The review covers ionizable lipids.\nWhy read: For lipid nanoparticles: extrahepatic routes.\nCaveat: None.",
}, ensure_ascii=False)

SCENARIOS = [
    {"name": "openai two batches, second fails", "settings": "api", "profile": 1, "items": list(range(8)),
     "responses": [_openai(_BATCH_ONE), {"error": "HTTPStatusError"}]},
    {"name": "anthropic answer, fenced answer, empty answer", "settings": "anthropic", "profile": 1,
     "items": list(range(14)),
     "responses": [_anthropic(_BATCH_ANTHROPIC), _anthropic("```json\n" + _BATCH_ANTHROPIC + "\n```"),
                   _anthropic("{}")]},
    {"name": "circuit breaker after two failures", "settings": "custom", "profile": 2, "items": list(range(14)),
     "responses": [{"error": "ReadTimeout"}, _openai(None)]},
    {"name": "no key stays local", "settings": "nokey", "profile": 1, "items": list(range(4)), "responses": []},
]


def _row(record):
    published = record.get("published_at")
    return ItemRow(id=record["seq"], source=record["source"], section=record["section"],
                   external_id=record.get("external_id", ""), url=record["url"], title=record["title"],
                   abstract=record["abstract"], authors=record["authors"],
                   published_at=datetime.fromisoformat(published) if published else None,
                   metadata_json=json.dumps(record["metadata"]))


def _profile(index):
    raw = PROFILES[index]
    return Profile(**raw) if raw is not None else None


def _card(row, summary, ranking, profile):
    """The text fields of one card, as web._digest_sections builds them."""
    from dailydigest import web
    from dailydigest.display import content_type_label, reason_line, safe_url
    from dailydigest.reader_insights import match_evidence
    from dailydigest.rank.source_quality import display_source
    from dailydigest.store import item_metadata

    facets = profile.canonical_facets
    reader_terms = list(profile.keywords or [])
    key = row.section or "other"
    source = web._display_source_name(display_source(row))
    genre_label = web._display_publication_label(publication_label(row))
    reason = reason_line(ranking.get("primary_facet"), why_shown=ranking.get("why_shown") or [],
                         tags=ranking.get("tags") or [])
    type_label = content_type_label(ranking.get("content_type"))
    topic = ranking.get("primary_facet") or ""
    facet = facets.get(topic)
    evidence = match_evidence(row, topic, getattr(facet, "aliases", [])) if topic else None
    published = web._friendly_date(row.published_at, REFERENCE_DAY)
    display_summary = web._display_summary(summary, key, row)
    display_abstract = strip_feed_metadata(row.abstract or "")
    authors = web._author_display(row.authors)
    summary_fields = web._summary_fields(display_summary)
    finding_terms = [*reader_terms, topic, *getattr(facet, "aliases", [])]
    return {
        "section": key,
        "title": row.title or "",
        "url": safe_url(row.url),
        "source": source,
        "published": web._format_date(row),
        "published_label": published["label"],
        "published_iso": published["iso"],
        "summary": display_summary,
        "abstract": display_abstract,
        "abstract_source": web._abstract_source(item_metadata(row)),
        "abstract_missing": "" if display_abstract else web._abstract_missing(item_metadata(row)),
        "abstract_on_card": bool(display_abstract) and " ".join(
            (summary_fields.get("Key finding") or display_summary or "").split()
        ).rstrip(".") == " ".join(display_abstract.split()).rstrip("."),
        "summary_fields": summary_fields,
        "finding_segments": web._highlight_segments(
            summary_fields.get("Key finding") or display_summary, finding_terms, web._FINDING_MARKS),
        "finding_label": web._finding_label(key, genre_label),
        "reason_line": reason,
        "match_evidence": evidence,
        "abstract_segments": web._highlight_segments(display_abstract, (evidence or {}).get("term", "")),
        "evidence": web._evidence_view(ranking, display_abstract),
        "selection_note": web._selection_note(ranking.get("selection_reason")),
        "authors": authors["short"],
        "authors_full": authors["full"],
        "doi": web._record_doi(row),
        "publication_label": genre_label,
        "type_label": type_label,
    }


def _ranking(record):
    ranking = dict(record["ranking"])
    if record["section"] == "research":  # pipeline._annotate_research_evidence
        ranking["contribution_claims"] = contribution_claims(record["abstract"] or "")
        ranking["article_evidence"] = assess_article_evidence(record["title"] or "", record["abstract"] or "")
    return ranking


def _scenario(monkeypatch, scenario):
    rows = [_row(RECORDS[i]) for i in scenario["items"]]
    responses = list(scenario["responses"])
    requests = []

    def fake_post(url, *, headers, body, timeout, should_cancel=None):
        requests.append({"url": url, "headers": dict(headers), "body": body, "timeout": timeout})
        answer = responses.pop(0)
        if "error" in answer:
            raise RuntimeError("Provider request failed (" + answer["error"] + ")")
        return answer["data"]

    monkeypatch.setattr(summarize, "_http_post", fake_post)
    settings = SimpleNamespace(**SETTINGS[scenario["settings"]], llm_summary_budget_seconds=180.0,
                               llm_summary_max_failures=2)
    diagnostics = {}
    summaries, provenance = summarize.summarize_items_with_provenance(
        rows, _profile(scenario["profile"]), settings=settings, diagnostics=diagnostics)
    return {**scenario, "requests": requests,
            "summaries": {str(k): v for k, v in summaries.items()},
            "provenance": {str(k): v for k, v in provenance.items()},
            "diagnostics": diagnostics or None}


def _parse(raw):
    try:
        return {"ok": {str(k): v for k, v in summarize._parse_id_summary_map(raw).items()}}
    except (ValueError, TypeError):
        return {"error": True}


def _compute(monkeypatch):
    from dailydigest import web
    from dailydigest.display import reason_line, safe_url

    items = []
    for record in RECORDS:
        row = _row(record)
        extractive = []
        for index in range(len(PROFILES)):
            summarize._set_reader_context(_profile(index))
            extractive.append(summarize._extractive(row))
        summarize._set_reader_context(_profile(1))
        ranking = _ranking(record)
        zotero_item = web._zotero_item(row)
        items.append({
            "seq": record["seq"],
            "role": summarize._content_role(row),
            "label": publication_label(row),
            "kind": feed_publication_kind(record["abstract"]),
            "clean": strip_feed_metadata(record["abstract"]),
            "extractive": extractive,
            "contribution": analyze_contribution(record["title"], summarize._clean_abstract(record["abstract"]),
                                                 summarize._READER_FACETS),
            "evidence": {k: ranking[k] for k in ("contribution_claims", "article_evidence") if k in ranking},
            "card": _card(row, extractive[1], ranking, _profile(1)),
            "zotero": zotero_item,
            "ris": zotero.ris(zotero_item),
        })
    prompts = []
    for index in range(len(PROFILES)):
        summarize._set_reader_context(_profile(index))
        system, user = summarize._build_prompt([_row(r) for r in RECORDS])
        prompts.append({"system": system, "user": user})
    scenarios = [_scenario(monkeypatch, scenario) for scenario in SCENARIOS]
    summarize._set_reader_context(None)
    return {
        "reference_day": REFERENCE_DAY.isoformat(),
        "profiles": PROFILES,
        "records": RECORDS,
        "items": items,
        "prompts": prompts,
        "scenarios": scenarios,
        "strip": [[text, strip_feed_metadata(text)] for text in EXTRA_ABSTRACTS],
        "normalize": [[s, sec, ctx, summarize.normalize_cached_summary(s, sec, context=ctx)]
                      for s, sec, ctx in STORED_SUMMARIES],
        "parse": [[raw, _parse(raw)] for raw in PROVIDER_TEXTS],
        "authors": [[raw, web._author_display(raw)] for raw in AUTHORS + [_MANY]],
        "dois": [[value, article_doi(value)] for value in DOI_VALUES],
        "urls": [[url, safe_url(url)] for url in URLS],
        "dates": [[value, ref, web._friendly_date(value, date.fromisoformat(ref) if ref else None)]
                  for value, ref in DATES],
        "sources": [[name, web._display_source_name(name)] for name in SOURCES],
        "reasons": [[facet, options, reason_line(facet, **options)] for facet, options in REASONS],
        "selection": [[reason, web._selection_note(reason)] for reason in SELECTION],
    }


@pytest.fixture
def computed(monkeypatch):
    try:
        yield _compute(monkeypatch)
    finally:
        summarize._set_reader_context(None)


def test_python_text_matches_the_reader_golden_file(computed):
    data = json.loads(json.dumps(computed, ensure_ascii=False))
    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))
    for key in data:
        assert data[key] == golden[key], key


def test_golden_covers_the_reading_rules(computed):
    items = {item["seq"]: item for item in computed["items"]}
    summaries = [text for item in computed["items"] for text in item["extractive"]]
    assert any("Why read: For " in text for text in summaries)
    assert any("Caveat: " in text for text in summaries)
    assert f"Key finding: {summarize._NO_ABSTRACT}" in items[5]["extractive"]
    assert f"Key finding: {summarize._BACKGROUND_ONLY}" in items[8]["extractive"]
    assert "(GFN)" in items[4]["extractive"][0]  # the acronym's definition joins the finding
    assert items[3]["card"]["authors_full"].endswith(" …") and items[3]["card"]["authors"].endswith("et al.")
    assert items[4]["label"] == "Preprint" and items[13]["label"] == "Preprint"
    assert items[11]["label"] == "Retracted" and items[6]["role"] == "review"
    assert {item["card"]["doi"] for item in computed["items"]} >= {"", "10.1038/s41565-026-01234-5"}
    assert items[3]["card"]["abstract_segments"] != [{"text": items[3]["card"]["abstract"], "match": False}]
    provenance = [set(s["provenance"].values()) for s in computed["scenarios"]]
    assert {"api", "extractive_fallback"} <= provenance[0]
    assert {"anthropic", "extractive_fallback"} <= provenance[1]
    assert provenance[2] == {"extractive_fallback"} and provenance[3] == {"extractive"}
    breaker = computed["scenarios"][2]
    assert len(breaker["requests"]) == 2 and breaker["diagnostics"]["provider_stopped"]
    assert computed["scenarios"][3]["requests"] == []
    sent = json.dumps(computed["scenarios"][0]["requests"], ensure_ascii=False)
    assert "Ada Lovelace" not in sent  # authors are never sent to a provider
    assert "I design proteins" in sent  # the short reader profile is
