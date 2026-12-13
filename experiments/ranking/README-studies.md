# Offline ranking studies

Use one frozen candidate pool per profile to compare two journal budgets. The trial
changes only the cap on journals without a classification. It keeps eligibility,
scoring, reading mode and the other selection controls fixed.

## Freeze inputs first

Before viewing outcomes, record the dates, profiles, sources, source limits,
hypothesis and decision rule. Keep the final evaluation window separate from
development. Retain the input files and the starting revision. The fixture uses
the [alignment schema](../tests/fixtures/cross_field_alignment.json). Use an empty
`cases` list when there are no judgments. Give each profile a unique ID and
each candidate within a profile a unique URL. Split linked versions of the same
paper together. Run each command from the project root.

Set `FIXTURE` to the frozen JSON file and `MODEL_CACHE` to a populated local
FastEmbed cache. Use a new private output directory for every attempt. The CLI
creates isolated database state and blocks network access during replay.

```bash
run=.full-review/paired-study-01
scratch=$(mktemp -d)
uv run --no-sync python -m dailydigest.rank.source_budget_evaluation \
  --fixture "$FIXTURE" --model-cache "$MODEL_CACHE" \
  --state "$scratch/state" --output-dir "$run"
uv run --no-sync python -m dailydigest.rank.verify_source_budget \
  --fixture "$FIXTURE" --output-dir "$run"
```

Each directory contains an attempt log and a plan written before the comparison.
A lone `started` entry means completion is unknown. Keep failed and interrupted
runs. The separate verifier recomputes slate lengths, label counts, first-five
order, the provisional screen and paired changes from the raw decisions. It checks
the recorded file hashes. Anyone with write access can replace those hashes.
Use an independently controlled reference and verifier for a release decision.

## Check coverage separately

A reader cannot rate a paper missing from the entire pool. Freeze a publisher
listing independently of the captured candidates. Keep its URL, selection rule,
online publication dates and unique DOIs. A minimal reference has this shape.

```json
{
  "source": "https://example.org/issue/1",
  "selection": "Every research article under the predefined subject heading",
  "items": [{"doi": "10.1234/example", "published_at": "2026-12-07"}]
}
```

```bash
uv run --no-sync python -m dailydigest.rank.publisher_coverage \
  --fixture "$FIXTURE" --reference "$REFERENCE" \
  --start 2026-12-05 --end 2026-12-09 --output "$run/coverage.json"
```

Use dates matching your frozen window. The bounds are inclusive. Undated and
out-of-window records are listed separately. Only the article's own DOI counts.
A linked preprint does not prove retrieval of the journal article. The report
measures presence anywhere in each captured pool. It cannot establish coverage
of unlisted articles, a particular retrieval route or reader usefulness.

## Collect ratings

```bash
uv run --no-sync python -m dailydigest.rank.reader_study prepare \
  --fixture "$FIXTURE" --arm "baseline=$run/baseline.json" \
  --arm "candidate=$run/candidate.json" --seed 20261211 \
  --missed-per-profile 6 --language en --output "$run/study"
uv run --no-sync python -m dailydigest.rank.reader_study analyze \
  --study "$run/study" --output "$run/pending.json"
```

The first arm is the baseline for a two-arm comparison. Every first-five pick
and every changed position is included. The omission budget is per profile.
It rotates among nonempty groups, starting with eligible papers and topic
rejections. The seed orders papers within each group independently of labels.
The analyst manifest records the population, sample and inclusion probability
for each group. Avoid extrapolating from unweighted sample counts.

Share only `study/index.html` after reviewing the visible goals and article
text for privacy. Use `--language zh` for Chinese controls. Language does not
change the study ID or translate article text. Readers can choose their field,
skip items and export their responses locally before closing the tab. Opening
an article link visits its publisher. Keep response files private.

```bash
uv run --no-sync python -m dailydigest.rank.reader_study analyze \
  --study "$run/study" --response "$RESPONSE" --output "$run/ratings-01.json"
```

Repeat `--response` for each distinct reader. The report preserves missing and
unsure judgments, disagreements and unchanged profiles. A paired usefulness
difference is candidate minus baseline and requires five decisive judgments
per arm. The screen requires at least four directly useful picks and no off-task
paper among the first three. Reader independence is self-reported. No command
approves a release or changes the serving configuration.
