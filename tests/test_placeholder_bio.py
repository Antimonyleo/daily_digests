"""The setup placeholder bio is not a reader interest.

When a reader leaves the bio empty, setup saves "General reader." because the
profile requires one. Scored as a relevance row, that sentence pulled every
paper's topic score toward generic text: on a captured one-topic brew (battery
materials, 2026-12-06) it cost on-topic papers about 0.035, enough to push a
Science paper from 0.685 to 0.638, under the 0.65 research gate.
"""
import numpy as np

from dailydigest.models import PLACEHOLDER_BIO, Profile
from dailydigest.rank import profile as profile_mod


def test_placeholder_bio_is_not_a_relevance_row():
    parts, weights = profile_mod._profile_parts_with_weights(
        Profile(bio=PLACEHOLDER_BIO, keywords=['battery materials']))
    assert parts == ['battery materials']
    assert weights == [1.0]


def test_written_bio_still_counts():
    parts, _ = profile_mod._profile_parts_with_weights(
        Profile(bio='I design solid electrolytes.', keywords=['battery materials']))
    assert parts == ['I design solid electrolytes.', 'battery materials']


def test_one_topic_profile_scores_by_its_topic_alone(monkeypatch):
    from dailydigest.rank.ranker import _cosine_sim

    topic, generic = np.array([1., 0.], np.float32), np.array([0., 1.], np.float32)
    monkeypatch.setattr(profile_mod, 'embed_texts', lambda texts, is_query=False: np.stack(
        [generic if text == PLACEHOLDER_BIO else topic for text in texts]))
    matrix = profile_mod.build_profile_matrix(Profile(bio=PLACEHOLDER_BIO, keywords=['battery materials']))
    paper = np.array([[0.8, 0.6]], np.float32)
    assert np.allclose(_cosine_sim(paper, matrix), [0.8])
