# Frozen ranking experiments

These experiments were never enabled for readers by default. They were frozen on
2026-12-13 so the app stays small; nothing here is packaged, deployed or run in CI.

| File | What it was |
|---|---|
| `cross_encoder.py`, `semantic_alignment.py`, `semantic_windows.py`, `semantic_assets.py`, `semantic.mjs` | Optional second model (ms-marco cross-encoder, ~92 MB) that re-checked topic fit (`SEMANTIC_MATCHING`). Offline tests showed no selection gain. |
| `contribution_ranker.py`, `semantic_rerank.py`, `scope.py`, `pair_scope.py`, `experiment_contribution_ranker.py` | Learned contribution reranker trained on cross-encoder pair scores. Off unless local artifact paths were configured. |
| `reader_study.py`, `cold_start_evaluation.py`, `cross_field_evaluation.py`, `source_budget_evaluation.py`, `verify_source_budget.py`, `publisher_coverage.py`, `reader_study_offline.html.j2`, `verify-reader-study.mjs` | Blinded reader-study forms and offline trial recounts. |
| `README-studies.md` | The study procedure as it stood when frozen. |
| `tests/` | Their tests, kept for reference (not collected by pytest). |

## Reviving one

The modules still use the import paths they had under `src/dailydigest/rank/`.
To revive one, move it (and its test) back, restore the removed settings and
pipeline hook from commit history (`git log -- experiments/ranking`), and run its
tests. Re-measure against the reader's ratings before enabling anything by default.
