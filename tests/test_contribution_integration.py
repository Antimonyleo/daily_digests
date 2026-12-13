from types import SimpleNamespace

from dailydigest import summarize
from dailydigest.models import Profile


def profile():
    return Profile(bio='Biomolecular engineering', keywords=['protein engineering'], canonical_facets={
        'Protein engineering and design': {'aliases': ['protein design']},
    })


def row(iid, text):
    return SimpleNamespace(id=iid, section='research', title='Study', abstract=text, source='Nature', published_at=None)


def test_extractive_explanation_uses_contribution_evidence_and_marks_context():
    summarize._set_reader_context(profile())
    try:
        engineering = row(1, 'Protein engineering is promising. Here we engineer proteins with enhanced specificity and experimentally validate their performance across several conditions.')
        context = row(2, 'Protein engineering motivates this work. Here we reveal the native protein signaling mechanism and characterize its physiological cellular role.')
        reason = summarize._why_read(engineering)
        assert 'Protein engineering and design' in reason
        assert engineering.abstract.split('. ')[1] in reason
        background = summarize._why_read(context)
        assert background.startswith('Background for ')
        assert context.abstract.split('. ')[1] in background
        assert engineering.abstract.split('. ')[1] in summarize._extractive(engineering)
        prompt, payload = summarize._build_prompt([engineering])
        assert 'supporting evidence' in prompt
        assert 'contribution_evidence' in payload
        assert 'brainstorm' not in prompt
    finally:
        summarize._set_reader_context(None)


def test_background_keyword_and_prestige_do_not_create_confident_relevance_explanation():
    summarize._set_reader_context(profile())
    try:
        item = row(1, 'Protein engineering is a growing field. Here we develop a clinical model for hospital mortality and evaluate it across several patient cohorts.')
        reason = summarize._why_read(item)
        assert reason == ''
        assert 'Why read:' not in summarize._extractive(item)
        assert 'selective venue' not in reason
        assert 'it connects to your interest' not in reason
    finally:
        summarize._set_reader_context(None)


def test_summary_uses_stated_object_and_keeps_quality_claims_unverified():
    import json

    item = row(1, 'Protein design motivates many research tools. We introduce a literature assistant that retrieves existing protein papers. We tested the assistant on held-out questions.')
    summarize._set_reader_context(profile())
    try:
        assert 'literature assistant that retrieves existing protein papers' in summarize._extractive(item)
        prompt, payload = summarize._build_prompt([item])
        record = json.loads(payload.split('\n\n', 1)[1])[0]
        assert record['author_claims']['claims'][0]['object'].startswith('a literature assistant')
        assert record['article_evidence']['dimensions']['validation']['status'] == 'reported'
        assert 'not independently verified' in prompt
        assert 'unknown evidence' in prompt
    finally:
        summarize._set_reader_context(None)
