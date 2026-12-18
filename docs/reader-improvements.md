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
