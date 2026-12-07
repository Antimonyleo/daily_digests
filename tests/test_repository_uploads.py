"""General-purpose upload repositories are not preprint servers.

OpenAlex types Zenodo and Figshare uploads as "preprint", but those sites take
market reports, slides and datasets without screening. Treating them as
preprints let a Zenodo market report skip the stronger topic fit that unknown
venues need (measured live on 2026-12-05).
"""
from types import SimpleNamespace

import pytest

from dailydigest.rank.source_quality import is_preprint_source, source_bucket


def openalex(venue, doi):
    return SimpleNamespace(source='OpenAlex (your topics)', section='research', title='Battery graphite demand',
                           abstract='', url=f'https://doi.org/{doi}',
                           metadata={'venue': venue, 'doi': doi, 'work_type': 'preprint',
                                     'publication_types': ['preprint']})


@pytest.mark.parametrize('venue,doi', [
    ('Zenodo (CERN European Organization for Nuclear Research)', '10.5281/zenodo.24822025'),
    ('Figshare', '10.6084/m9.figshare.30000001'),
    ('', '10.5281/zenodo.1'),  # The DOI alone identifies the repository.
])
def test_repository_uploads_are_unknown_venues_not_preprints(venue, doi):
    row = openalex(venue, doi)
    assert source_bucket(row) == 'unknown_journal'
    assert not is_preprint_source(row)


@pytest.mark.parametrize('venue,doi,bucket', [
    ('ChemRxiv', '10.26434/chemrxiv-2026-abcde', 'preprint_other'),
    ('Research Square', '10.21203/rs.3.rs-1234567/v1', 'preprint_other'),
    ('bioRxiv', '10.1101/2026.12.01.123456', 'bio_med_preprint'),
    ('An unlisted preprint server', '10.9999/unlisted.1', 'preprint_other'),
    # Servers whose names contain "arxiv" are not arXiv.
    ('SocArXiv (OSF Preprints)', '10.31235/osf.io/abcde_v1', 'preprint_other'),
    ('EarthArXiv (California Digital Library)', '10.31223/x5ab12', 'preprint_other'),
    ('arXiv (Cornell University)', '10.48550/arxiv.2612.01234', 'arxiv_other'),
])
def test_preprint_servers_keep_their_preprint_budget(venue, doi, bucket):
    row = openalex(venue, doi)
    assert source_bucket(row) == bucket
    assert is_preprint_source(row)
