# Reader priorities

The daily task is to open something useful quickly, scan across interests and
sections, then decide what to read or save. Keep the website root unchanged.
Use the existing local ranking, feedback and source checks.

## Evidence and plan

1. **Keep the last edition usable during Brew.** In a recorded Chrome replay,
   leaving the progress screen for the saved digest caused the next worker
   update to write to a missing element. [NN/g on progress indicators](https://www.nngroup.com/articles/progress-indicators/)
   recommends feedback during long waits. Keep progress and Stop available,
   let readers continue reading and offer the completed edition without
   moving them. Measure time to readable cards separately from total Brew
   time. Replay the same sources and compare ordered picks, bookmarks and
   reload behavior. Never show an unfinished edition as ready.
2. **Make the range of picks visible.** [Scholar Inbox](https://aclanthology.org/2025.acl-demo.30/)
   combines personalized recommendations, summaries and feedback.
   [Research on scholarly alerts](https://arxiv.org/abs/2204.10254)
   explores how to explain relevance. Here, expose the existing primary
   topic and counts next to search. Keep section links, source filters,
   selection reasons and ratings. A topic count describes selected items,
   not source health or a quota. Check combined filters and reset on small
   screens and desktop, using [descriptive labels](https://www.w3.org/WAI/WCAG22/Understanding/headings-and-labels.html).
3. **Make personal work portable.** Review interests in Settings before
   saving. Merge Saved JSON in one local transaction. Reuse the existing
   export fields, validation and reading desk. Verify both exports in a
   fresh browser and a populated one, including duplicates and cancellation.
   Keep full restore separate for history, ratings and settings.

## Measurement approach

Use the same recorded responses for computing time and a separate live run
for network time. For first visits without an earlier edition, compare
model load, local passage inference and source waits. Adopt a faster path
only if all sources, text, selected IDs and order survive replay. For a
return visit, measure time to the first readable saved card. Before adding
more filters or changing ranking, check which topics go repeatedly unseen
and whether relevant candidates existed. Use the existing source report
and feedback without sending personal data to an analytics service.

## Findings from the December 18 replay

The test used a fictional US researcher, a fixed December 16 clock, a local
public snapshot and 125 recorded requests per Brew. The profile gave equal
priority to Soft matter and Quantum materials. Chrome reproduced nine page
errors when opening the previous edition during a refresh. The fix kept the
search and previous cards in place until the reader chose Open digest. The
original profile retained all 18 ordered picks, including five Funding
opportunities and one Event. Time to read the previous edition was about
0.2–0.3 seconds when opening it immediately after starting a refresh. This
measures a return visit only. New users still need a full first Brew.

The primary topic filter now includes matches explained under Why this pick?
even when no literal phrase appears on the card. This accounted for all
six deadline items in this example. A topic match says nothing about
eligibility. The three browser engines also exercised import, cancellation,
merge, re-export and filtering. The full backup was restored separately.

### Effect of describing a broad interest

A single broad interest can receive few papers even with equal priorities.
We counted the primary assignment of each research candidate before and
after the relevance filter and recorded the final selection. Then we changed
only the descriptions through an imported profile and replayed the same
requests. Each cell shows **Soft matter / Quantum materials**.

| Profile | Assigned before relevance filter | Passed filter | Selected papers |
| --- | ---: | ---: | ---: |
| Topic names only | 692 / 474 | 3 / 58 | 0 / 12 |
| Focus for Soft matter | 908 / 258 | 16 / 42 | 0 / 12 |
| Focus for both topics | 797 / 369 | 9 / 17 | 2 / 10 |

The optional descriptions were “Colloids, polymer networks, gels, emulsions
and the rheology of soft materials.” and “Quantum transport, correlated
electrons and electronic phases in low-dimensional materials.” The best
Soft matter candidate after filtering ranked 51st, 15th and 6th respectively.
The assignments themselves change with the descriptions. These are model
assignments, with no human relevance judgment. More variety alone cannot
establish better recommendations.

**Decision.** Make Topic focus editable in Settings and leave it blank by
default. Keep ranking, thresholds, source queries and section sizes unchanged
for unchanged profiles.

## Equal priorities and coverage across days

We replayed 20 fictional two-topic profiles, then combined the two sets of
ten into ten four-topic profiles to check the final rule. Each topic had
the same priority, with no descriptions, votes or personal searches. We
used the local query model, public paper vectors and Usual mode. Each
profile kept its own history of viewed editions within each sequence.

- December 8–14 used reconstructed daily windows from the December 15
  snapshot and its retained papers. We excluded future publication and
  window dates. This cannot establish when the collector first found a paper.
- December 15, 17 and 18 used three separate releases at their snapshot
  times, including catch-up after the gap. These dates overlap the same
  literature. The counts are descriptive and include repeated papers.
- The research-only replay isolates ranking. It does not measure personal
  API recall. Thirteen empty runs remain empty in these counts.

| Profiles and input | Runs | All topics in picks | All topics reachable with Explore |
| --- | ---: | ---: | ---: |
| Two topics, reconstructed | 140 | 109 | 113 |
| Two topics, snapshots | 60 | 49 | 52 |
| Four topics, reconstructed | 70 | 22 | 38 |
| Four topics, snapshots | 30 | 8 | 17 |

### Where the difference comes from

Across ten dates, Soft matter received 14,263 primary assignments and
Quantum materials 8,173. Only 16 and 388 respectively cleared the relevance
filter. The picks split 5 and 116. Assignments mean closest topic, even
if neither topic is a good fit. Among the two-topic runs, 55 of 400
topic opportunities had no paper shown.

- In 17 cases even the best individual match fell short of 0.65.
- In 26 more, an individual match reached 0.65 but no paper cleared
  the combined threshold. With two equally weighted topic vectors the
  score is 85% of the stronger match plus 15% of the weaker match.
  Equal priorities give the same priority bonus. There is also a small
  history adjustment. Neither guarantees equal scores or counts.
- In 12 cases papers passed the filter but missed the selection. On
  December 10 all 12 Health economics matches came from medRxiv. Three
  higher-ranked cardiovascular papers already filled its source limit.

For four topics, 39 of the 100 missing topic opportunities had no paper
through the filter. The other 61 were lost later. This makes the remaining
scored pool especially useful for readers with several interests.

### Changes tested

Holding each day's incoming history fixed, replacing the combined cutoff
with the strongest individual match took two-topic coverage from 158 to
164 runs out of 200 and displaced 133 picks. Adding 0.03 to candidates
for missing topics after the usual filter reached 170 but displaced 24.
Neither result warrants changing the main list. In the first ten profiles,
a shuffled review of titles and abstracts with ranks and variants hidden
flagged two of eight incoming positions as off-topic for Solar cells.
The papers concerned smart windows and bioplastic production. This was
an assistant review, with no independent reader ratings.

**Decision.** Keep the original scores and picks. When a topic has no
paper even in reading-mode overflow, offer at most one additional link
from the existing filtered pool, in its existing order. Require both the
primary and combined match to clear the floor and the existing topic
word check to find support in the title or abstract. Exclude low-impact
and unknown journals and respect disabled preprints. The link has no
effect on ratings, viewed history, summaries or future selection.
It can recur. The 45 link appearances represented 28 distinct papers.
A mention may be background context. Only reader feedback can establish
whether the extra papers are useful.

All 300 comparisons preserved the complete scored results and ordered
picks, including all 2,952 research positions. Explore needs no extra
requests or model passes. Multi-topic editions retain local counts under
**About this digest → Research by topic**. Older editions retain their
previous view. Keep the next quality check small. Compare useful ratings
for selected and omitted papers with readers before changing ranking.

### Performance check

Alternating between the previous release and this build, five fresh
Chrome sessions per version replayed the same US requests with 50 ms of
added delay per Grants.gov detail response. Each session ran a cold Brew
and a warm refresh. All 20 runs matched the 18 original cards in order,
including Funding and Events. Every run used 125 recorded requests.

| Median elapsed time | Previous | With Explore |
| --- | ---: | ---: |
| Cold Brew | 27.82 s | 27.96 s |
| Warm Brew | 4.09 s | 3.92 s |
| Open the saved edition during refresh | 225 ms | 214 ms |

The cold comparison phase, including overlapping source work, still took
about 25 seconds. Cold p90 was 29.57 and 28.47 seconds, warm p90 was
4.17 and 4.13 seconds. With five runs the nearest-rank p90 is the slowest
sample. Treat total cold time as essentially unchanged.

In ten separate paired Node runs on the December 18 feed with 4,871
records, normalizing rows in a single copy reduced median in-memory load
time from 234 to 180 ms. Skipping unused normalization when there are no
negative interests reduced median local digest computation from 188 to
136 ms including Explore. Each vector, score and ordered pick matched.
These changes leave model inference and the number of passages untouched.

## Topic wording and source coverage

We compared 12 fictional equal-priority profiles on the same seven
reconstructed dates and three snapshot dates described above, using the
later December 18 release with 4,943 feed items. Each profile ran with
names alone, a question or sentence for the first topic, and a short
list of terms in the same local focus field. Each variant retained its
own reading history. These are 360 replays, with four empty comparisons
across the six Soft matter profiles and four in the other fields.

The six Soft matter readers had different interests spanning colloids,
flow, liquid crystals, active matter, hydrogels and condensates. These
areas reflect the [journal's scope](https://www.rsc.org/publishing/journals/soft-matter).
The second topic varied by reader. The other six pairs tested quantum
materials, climate, robotics, neurodegeneration, metabolic engineering
and biomaterials. Only the wording of the first topic changed.

| Runs with both topics represented | Name | Sentence | Terms |
| --- | ---: | ---: | ---: |
| Soft matter, reconstructed (42) | 15 | 34 | 36 |
| Soft matter, snapshots (18) | 6 | 17 | 16 |
| Other fields, reconstructed (42) | 28 | 24 | 23 |
| Other fields, snapshots (18) | 13 | 11 | 9 |

### Checking the science behind a topic label

Across 60 Soft matter runs, the primary assignment count changed from
23 to 204 with sentences and 231 with terms. The second topic fell from
508 to 395 and 356 respectively. Some of that shift reflects changing
labels. Looking across **all** research picks, we found at least one
subfield term in titles or abstracts in 22, 47 and 45 runs respectively.
The vocabulary was specific to each fictional interest. This check
favors wording close to the search terms and cannot establish relevance.

We also sampled up to five distinct papers assigned to Soft matter per
profile and variant. We shuffled them and hid rank and variant. An
assistant reviewed titles and abstract excerpts against the intended
subfield. The 83 sampled positions contained 74 distinct profile–paper
pairs, with some shared across variants.

| Fit to the specified subfield | Direct | Adjacent | Off topic |
| --- | ---: | ---: | ---: |
| Name alone | 1 | 8 | 14 |
| Sentence | 12 | 8 | 10 |
| Terms | 12 | 11 | 7 |

One recurring name-only result was about light–matter coupling. Even
explicit phrases can mislead. An experimental Explore rule using
“metabolic flux” surfaced human metabolism papers for a reader focused
on microbial engineering. We kept the existing Explore criteria.
These small samples lack independent human ratings. Across the other
six profiles, naming concrete questions sometimes narrowed retrieval
from the local pool enough to lose the second interest. No wording
or weight changes automatically.

### Checking actual sources

The public feed already includes arXiv cond-mat.soft. In the six
Soft matter profiles it supplied 22 selected positions with names only,
56 with sentences and 39 with terms, counting both topics. For a separate
test we collected [Soft Matter](https://openalex.org/S6377669) and
[Langmuir](https://openalex.org/S75741262) using the existing OpenAlex
venue adapter. The current listing and catch-up contained 35 and 67
records. All 102 received public vectors. Six were outside the rolling
window, leaving 96 papers with abstracts. We removed any matching titles
or URLs already in the public inputs and replayed each dated window using
publication dates. Actual indexing times may differ.

Of those 96 papers, 24 passed the relevance filter at least once. The
current policy treats both journals as unlisted. Only one paper ever
cleared the additional 0.72 topic threshold, and none reached the
final lists. The larger candidate pool still changed 13 ordered lists.

To isolate that policy, we repeated the 360 comparisons in a separate
test copy, omitting only the extra threshold and share limit for those
two sources. We kept their scores and prestige rules intact. Eleven
distinct papers then appeared in 38 positions. This recovered papers
about particle motion and liquid foams, but also assigned both subjects
to Quantum materials in some runs. We kept the current source list and
selection rules. Adding journals alone did little here, and the more
permissive test gave mixed results.

In the recorded US replay, the Soft matter matches with no focus came
from OpenAlex (2) and PubMed (1). Entering a short list of terms brought
arXiv cond-mat.soft into the leading sources (4). The same 125 responses
produced 0, 0, 1 and 2 Soft matter picks with names, a sentence, terms,
and descriptions on both topics. All four had 12 research picks and six
deadline items, with different mixes of Funding and Events.

### What worked for specific interests

Choosing the six examples now offered by the editor (terms for colloids
and polymers, sentences for the other five) gave both topics a place in
52 of 60 editions, including 17 of 18 on snapshot dates. These are
in-sample results. Two examples show why a count alone can mislead.

After the shuffled review, we looked for papers that the small sample
could have missed. We screened titles across the public candidate pool
with subfield words, then identified two illustrative sets before
checking their acceptance by each variant. The counts below are unique
papers across ten dates, regardless of assigned topic.

| Direction | Title examples reviewed | Passed, name → example | Shown, name → example |
| --- | ---: | ---: | ---: |
| Colloids and polymer networks | 16 | 1 → 10 | 0 → 1 |
| Flow and jamming | 6 | 0 → 5 | 0 → 3 |

For example, the flow question brought in work on dense suspensions and
shear-driven jamming. For colloids, many plausible papers still missed
the final selection. Eight of the 16 came from arXiv cond-mat.soft.
The two sets overlap and favor papers with descriptive titles. They
cannot measure the recall of the entire field.

### Local focus versus searching for other names

We recorded OpenAlex responses for three windows ending December 10,
14 and 18. Each included the end date and four preceding dates. We used
the existing 20-result limit. A second query used either “colloidal
gels”, “polymer networks” and “dense suspensions”, or “active matter”,
“self-propelled particles” and “liquid crystals”, joined with OR.
Of 120 result positions, 116 were absent from the corresponding
Soft matter page. No other personal search provider was enabled.

For each of the six comparisons we kept the single-topic profile with
its other names fixed and ranked with and without the extra records.
Four comparisons gained seven picks in total and displaced two.
All seven titles appeared in the extra responses. Four had a public
source label after merging, so these counts include changes in which
version was selected. The single-worker Chrome model took a median
11.0 seconds longer to embed 39–40 records instead of 20, excluding
network time. That figure does not predict total Brew time on a
multi-worker device. Keep extra searches opt-in.

### Cost of the Reader change

A separate replay checked the change against all 360 original cases.
All 3,376 ordered positions and scores matched, eight empty cases
remained empty, and the counts agreed with independent grouping on all
704 topic rows.

The new source counts use the existing filtered papers. The topic editor
opens from the edition and only fills an empty focus when asked. Editing
focus adds no requests. The six examples supply editable wording.

In alternating Chrome sessions we compared two profiles (names alone
and the same pair with the colloids terms), twice per build, using the
same US replay and delay as above. All 16 Brews matched the ordered
cards for their respective profiles and made 125 requests each.

| Median time | Previous | With source counts and editor |
| --- | ---: | ---: |
| Cold Brew | 31.02 s | 29.58 s |
| Warm Brew | 4.02 s | 4.08 s |
| Cold ranking stage | 189 ms | 187 ms |

Cold time varied with CPU load. In an earlier, unpaired run the newer
build was slower, including during model inference before the change
could affect the result. The paired measurements show no clear speed
change. Independent reader ratings remain necessary to establish which
wording or selections people prefer.
