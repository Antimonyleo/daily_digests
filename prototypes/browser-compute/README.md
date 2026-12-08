# Browser computation prototype

This folder began as the experiment that tested whether browser ONNX inference and Python/WebAssembly can
preserve DailyDigest's ranking behavior without forwarding computation to a
server. That experiment led to the website in `browser/`; its demo page was removed in
December 2026 and remains in git history. What is left is used by the website
build and CI: the pinned Node dependencies, the BGE tokenizer adapter, the
model preparation script (`npm run prepare-fixture`) and the parity check below.

The ranking functions are extracted from the current repository
without translating their algorithms. Small model/ORM type adapters supply
in-memory records and explicitly frozen settings.

The dataset contains all 72 independently authored fictional scope cases plus
four venue/editorial/publication-version variants. Eight example core interests
and two lower-weight context interests are public development inputs. No private
profile, production database, reading history, votes or embedding cache is used.
The fixture labels do not participate in scoring and are not reader judgments.

## Dependencies

Use Node 24, as in CI. The Transformers.js override selects `onnxruntime-node`
1.29.0 for native inference. Its installer supports the patched ZIP dependency
and removes the older tar dependency. The browser uses the pinned ONNX Web runtime.
The lockfile overrides the native-only `sharp` dependency
to 0.35.5 to pick up its patched image libraries while retaining the tested
Transformers.js inference version. The `global-agent` 4.1.3 override removes its
retired logging dependencies while retaining the bootstrap API used by the native
installer. Static publication excludes `sharp` and `onnxruntime-node`. CI blocks
moderate or higher dependency advisories before publication. Do not apply
`npm audit fix --force` without rerunning inference parity checks.

## What the check establishes

The browser and native reference use the same BGE-small-en-v1.5 graph and
tokenizer. Both use CLS pooling, 512-token truncation, L2 normalization, identical
query prefixes and length-sorted batches of four. Model/source hashes are included
in the downloadable report. No model inference API is called.

The BGE adapter preserves the final BERT separator when truncating, matching the
native tokenizer. The pinned Transformers.js tokenizer otherwise slices that
token off overlong inputs. The model still reads at most 512 tokens: a contribution
after that boundary can be lost in both runtimes; this prototype does not claim
to solve that existing semantic limitation.

The parity check reports two separate comparisons:

* **Policy portability:** reuse identical reference vectors through the browser's
  Python/NumPy runtime and compare with independently imported native production
  functions. Require matching decisions/order and score differences <= 1e-5.
* **Inference portability:** calculate new embeddings in the browser and repeat
  ranking. Require embedding cosine >= .9999, score differences <= .002, and
  identical candidate decisions and selected order.

Five controlled-vector stress cases cover low-impact/DOI handling, editorial and
off-topic rejection, sparse pools, renamed publication identity, Unicode targets,
and lower-weight context. These test policy execution, not semantic quality.

The native vectors are diagnostic references: the website's brew uses newly
computed browser vectors, not cached native results.

## Verification

```bash
uv run pytest tests/test_browser_compute_prototype.py -q
cd prototypes/browser-compute
npm ci --ignore-scripts
npm run prepare-fixture
npm test
```
