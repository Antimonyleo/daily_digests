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

## Personalized ranking and missed papers

### Selection after filtering

We used the ten dates above. Twelve fictional readers ran with questions
or short lists of terms, another ten had four interests, and we repeated
the twelve term profiles with simulated positive feedback. Each variant
kept its own viewed history in each sequence. These 460 research-only
replays used the previous release. We froze the candidate set and history
within each comparison.

For each run we tracked up to three papers with the highest topic scores
after filtering. This is a diagnostic for strong model matches. We do
not know how a reader would rate them. Of 1,191 positions, 210 were
missing from the displayed picks. Preprints accounted for 160 of those
210. Four positions were already accessible in reading-mode overflow.

We tried placing each remaining missed paper first in the selection input
while leaving its score and all selection rules intact. Eighteen still
missed the list. Of the rest, 133 had a lower priority-adjusted score than
every displayed pick, while 55 could outrank a pick but lost under the
normal selection order and balancing rules. A high topic score alone
does not overcome the preprint penalty, publication preferences or
limits on repeated sources.

| Same inputs | Top matches shown | Runs showing all topics | Positions replaced | Published picks |
| --- | ---: | ---: | ---: | ---: |
| Existing order | 981 | 247 | 0 | 2,581 |
| Extra quarter of topic score above 0.65 | 997 | 251 | 97 | 2,540 |
| 0.03 bonus for multiword title match | 979 | 249 | 73 | 2,569 |

The title test used the primary topic and explicit comma-separated
focus terms. For each alternative we sampled five swaps each from the
Soft matter, other two-interest and four-interest groups. An assistant
reviewed shuffled titles and excerpts against the profile with the
variant hidden. The semantic bonus improved three pairs and worsened
five. The title bonus improved six with no losses in its sample, but
reduced four-interest coverage from 30 to 29 runs and missed more of
the strongest matches overall. Neither bonus enters the main ranking.

### Why two ratings could empty the list

We found a separate effect before selection. The topic score combines
70% of the strongest match with 30% of the average of up to three
matches. For profiles with just one or two static embedding rows,
adding the first weak feedback row enlarged the denominator. In both
Python and Reader, a paper scoring 0.72 against one interest fell to
0.616 after two likes aligned exactly with that interest. The relevance
floor is 0.65.

For these short profiles the extra row now starts at the mean of the
existing rows, with the same weight limits as the scorer. It moves
toward the learned direction with the existing feedback fraction,
starting at 2/60 and capped at 25%. Exactly aligned likes now preserve
the 0.72 score. This depends on the number of embedding rows. A bio
or paper examples can add rows. Three or more rows, the first rating,
and the relevance floor are unchanged.

### Replaying daily use

We took each of the twelve term profiles with both interests and again
with just the first. After each edition we simulated a positive rating
on up to two shown papers containing a subfield term in the title or
abstract. These are simulated preferences. The same vocabulary is used
in the word checks, which favors literal matches.

Holding the old incoming history fixed, 163 of 240 comparisons had
at least two ratings. Of those 163, the previous method returned no
papers 127 times, omitting the feedback row did so twice, and the
revised method once. A separate stress test on four of the twelve
profiles rated the first two picks positively, negatively or one of
each. With two interests and negative ratings on both, 21 of 40 runs
were empty before and none after. There were still fewer picks than
without the feedback row (447 versus 497).

We then let each version carry its own picks and ratings into later
days. Each group below contains 120 profile-days, including empty runs.

| Result | Single before | Single after | Pair before | Pair after |
| --- | ---: | ---: | ---: | ---: |
| Empty runs | 85 | 4 | 43 | 4 |
| Runs showing all interests | 35 | 116 | 47 | 86 |
| Research picks | 245 | 1,041 | 611 | 1,129 |
| At least one subfield word match in first three | 31 | 95 | 33 | 58 |
| Picks containing a subfield term | 114 | 422 | 94 | 216 |

On the three separate snapshot dates alone, all 36 single-interest
runs and all 36 pairs returned research after the fix. Both interests
appeared in 25 pairs, up from 20. In the single-interest replay the
number of distinct papers found from the earlier colloids shortlist
rose from one to seven of 16, and for flow from two to six of six.

Coverage improved. Individual precision remains uncertain. The share
of picks with a subfield term fell from 47% to 41% for singles and
rose from 15% to 19% for pairs. At fixed history, 18 old picks were
displaced. A shuffled assistant review of titles and short excerpts,
pairing each displaced paper with an incoming paper in order, favored
six replacements and preferred the old paper five times. In a separate
sample of one old and one newly surfaced paper per profile and group,
the new paper did better four times and worse eight times. The samples
are small, some items repeat and no reader provided independent labels.

For an equal-depth check we truncated both lists on each day to the
shorter length. At the same 856 positions, term hits went from 114 to
113 for singles and from 94 to 96 for pairs. This excludes the days
with no prior picks. With the feedback row omitted throughout a third
sequential replay there were 790 single-interest picks (365 term hits)
and 1,098 two-interest picks (204 hits). Most of the improvement came
from restoring access to papers that the previous scoring method lost.
The data do not establish a general increase in precision from learning.

### Browser replay

Chrome replayed the recorded US requests, with two positive ratings
entered using the actual Must read buttons between the first Brew and
a same-day refresh. The first 18 cards matched in both builds. After
rating the same two papers, the previous build dropped from 12 research
picks to two, while the new build kept 12. Both showed six deadline
items. The mix changed from two Funding and four Events to five Funding
and one Event, as on the first Brew. Topic scores also affect those
sections. The opportunity eligibility checks remain unchanged.

We ran eight sessions while isolating the scoring change, including
four without feedback. We then ran four alternating sessions on the
previous and final builds with the two ratings. Every Brew replayed
all 125 requests. In the final comparison median Cold Brew was 25.68
and 24.22 seconds respectively, and Warm Brew was 4.08 and 4.15 seconds.
The warm ranking stage took 105 and 115 ms respectively. The new build
also summarized ten additional research papers. With two sessions per
build in this comparison we cannot infer a speed change. Neither change
adds model runs or searches.

### One more way to find a strong match

Explore keeps the existing links for missing topics. Across topics
already shown it can now offer one additional paper. It must have passed
the relevance filter, beat every qualified paper for its primary topic
on the model's combined topic score, and name the topic or one of its
aliases in its title. The comparison includes reading-mode overflow.
We skip unlisted and low-impact journals, disabled preprints, negative
interest penalties, feedback penalties and downweighted wording for
this extra link. The link does not affect the main ranking or teach the
model that the reader has seen the paper.

We ran the final build against the scoring fix alone on 580 cases.
All 5,504 displayed positions, scores and existing links matched.
The 340 unrated cases also matched the original release on all 3,334
positions. The rule added 21 optional links to 16 distinct papers.
Eighteen appearances were labeled preprints. Fifteen of the 21 links
were for four-interest readers. The rule helped with specific names
like Epigenetics but missed broader interests like Soft matter.
No automatic expansion of the reader's wording was added.

## One research interest after sustained feedback

### What the Reader changes

For a single interest, the existing **Top picks** filter now gives more
weight to subject fit after preference ranking starts. The full digest
keeps its order. Funding, Events and all other sections keep their
highlights. The filter uses the scores already computed on the device.

We apply this only to one profile vector, with at least 30 distinct
current signed ratings and at least one usable topic example. Profiles
with extra context rows, an author watchlist, avoided topics or
downweighted terms keep the previous behavior. The Reader saves the
highlighted keys with the edition so today's ratings take effect at
the next Brew. Past editions without these keys use the original filter.

The usual score determines how many papers are highlighted from each
source type and quality class. Within each group, compare topic score
plus one tenth of the final score. Keep the original highlights if the
alternative would show fewer distinct sources. No topic receives a
reserved place. The weight is a heuristic tested on the replays below.

### How we checked it

We replayed 16 days from December 4 through 19, 2026. Four dates used
their public snapshots (15, 17, 18, 19). For the other twelve we limited
the next snapshot by window and publication dates. These reconstructions
cannot recover the exact time a paper entered an index. Each fictional
reader carried forward viewed papers and ratings. An empty result counted
as an empty day and left the previous edition intact.

Twenty single-interest profiles included six different Soft matter
questions. Each ran with no ratings, sparse ratings, mixed feedback,
and mostly “Not new to me” responses. Ten additional profiles used a
different response rule keyed to paper identity, including skipped
papers and timing reasons. Ratings came from the papers already shown.
Topic words in titles and abstracts generated simulated likes and
dislikes. A separate vocabulary of related concepts measured topic
matches. For example, the liquid crystal reader could like a paper for
“nematic” and the evaluator could match “birefringence”. Words can
miss relevant work or occur in passing. These are proxies for precision.

All 1,440 paired runs against 24f883e agreed on 9,374 full digest
positions, their scores and their order. Of 351 runs reaching the rating
threshold, 12 had no picks. The new filter changed 263 highlights in
183 runs. The following counts cover the research highlights on days
that reached the threshold.

| Feedback | Original matches | New matches | Highlights |
| --- | ---: | ---: | ---: |
| Mixed | 235 | 260 | 433 |
| Sparse | 76 | 81 | 115 |
| Mostly already known | 181 | 186 | 313 |
| Ten additional profiles | 81 | 97 | 232 |
| Total | 573 | 624 | 1,093 |

The match rate rose from 52.4% to 57.1%. On the four original snapshot
dates alone it went from 260 to 277 of 482. Sixteen profiles improved,
four declined, five tied with highlights and five had no eligible
highlights. Declines were one or two matches each, for protein
condensates, Quantum materials, Solar cells and Structural biology.
There were 547 preprint highlights in both versions. Summing distinct
research sources within each filtered digest gave 729 and 778.

We sampled 12 swaps per feedback group. An assistant scored shuffled
titles and selected abstract excerpts as direct, adjacent or unrelated
to the fictional interest, with the version hidden. Of 48 pairs, 19
improved, three declined and 26 tied. The mixed group alone had two
wins and two losses. There were no independent reader ratings.

### Why the main ranking stays in place

In the mixed simulation the original learning system showed more
papers than the unrated control (2,326 versus 1,943), while matches
among the first three available papers fell from 428/790 to 410/803.
Removing kNN recovered some of those matches but also reduced matches
to the simulated reader's own vocabulary. Renormalizing the learned
row increased volume to 2,637 and reduced the first-three match rate
to 414/857. Reordering the full reading list changed later selections
on six of 160 additional profile-days as the feedback histories diverged.
We retained the selection and ranking policy.

### What happens when feedback changes

The same-history check isolates the filter. We also let the two readers
diverge by rating only highlighted papers after 30 ratings. Across the
two mixed groups, 202 later profile-days had seven empty days each.
Highlight matches went from 317/673 to 341/670. Full lists went from
792/2,068 to 804/2,066, including a decrease from 174 to 169 matches
in the additional group. The sum of distinct sources per full list
went from 1,138 to 1,155. Identical coverage on future days cannot be
guaranteed when readers respond to different papers.

We also initialized each of the first 20 readers with 200 rated and
viewed papers from December 1–10, chosen from the nearest public
papers before applying digest limits. We then replayed the four later
snapshots. This stresses the size and composition of the history.
It cannot establish how tastes evolve over months. Some narrow
profiles had few positive examples. Twenty of 80 attempts were empty
in both versions. All scored candidates and all 520 full-list positions
agreed. Highlight vocabulary matches **fell** from 115 to 112 of 180,
while the version-hidden assistant review of all 42 changed pairs found
11 improvements, four losses and 27 ties. The two measures disagree.
We have no evidence of a universal gain at 200 ratings.

### Feedback and cost

“Not new to me” alone does not express a topic dislike. The Reader
now distinguishes these ratings in the feedback message, including
when a reason changes after the initial rating. Thirty ratings without
a single topic example no longer show active preference ranking.
The threshold and the way votes train the model are unchanged.

For kNN normalization the Reader reuses one float32 buffer for
squared components and then the normalized vector. A paired scoring
test used 1,800 papers and 0, 30, 100 or 500 ratings with six timed
runs per version per size. All output fields matched exactly. At 100
ratings the median fell from about 150 to 99 ms, at 500 from 452 to
395 ms. These are Node scoring times on a shared host.

We also alternated four Chrome sessions per build with 85 earlier
ratings, using the two-interest US fixture to keep all 125 recorded
requests per Brew identical. All 16 Brews returned the same 18 cards
and scores across Research, Funding and Events. This checks the cost
of kNN with history. The single-interest filter was tested separately
in Chrome with 85 ratings and a saved edition.

| Median | 24f883e | Updated Reader |
| --- | ---: | ---: |
| Cold Brew | 24.14 s | 24.25 s |
| Cold ranking stage | 289 ms | 255 ms |
| Warm Brew | 4.34 s | 4.24 s |
| Warm ranking stage | 224 ms | 187 ms |

Ranking was faster in these trials. The difference in total elapsed
time was small in either direction, with too few runs to infer an
end-to-end speed change.

## First Brew and first reading session · December 19

After the reader starts a Brew with no cached topic vectors, the service
worker can fetch the existing model and WASM runtime while the feed loads.
The two files have public, versioned URLs. The preload message contains no
topics. Opening the page and editing the draft trigger no model download.
If the preload fails, the normal model request can retry. The Reader uses
native response buffering for model bytes and still reports encoding progress.

Paired replays used Chrome 152 with 12 logical CPUs and 32 GB reported,
a fresh browser per pair of cold and warm runs, an active service worker,
a fixed clock and the same recorded API responses as the baseline.
The local server delayed the model by 4.75 s, WASM by 1.05 s, the feed
by 1.4 s, each vector manifest by 160 ms and Transformers.js by 210 ms.
Each Grants.gov detail response had a 50 ms delay. These waits model
download latency, without simulating contention on a shared connection.

| Fictional profile | Runs per version | Cold before → after | Warm before → after | Requests per Brew¹ | Ordered picks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default sections | 3 | 20.52 → 16.13 s | 4.35 → 4.36 s | 7 | 12 |
| US with Funding and Events | 3 | 32.10 → 27.96 s | 6.06 → 6.02 s | 125 | 18 |
| Germany with Funding and Events | 1 | 23.68 → 19.57 s | 4.67 → 4.73 s | 16 | 18 |

¹ Recorded external API requests only. Times are medians for repeated runs.
Across all 28 Brews, card IDs, titles, URLs and order matched. All 49, 132
and 205 locally computed vectors respectively matched component by component.
A separate US trial returned HTTP 503 on the first model download and
recovered all 18 picks. The US comparison stages alone still took about
21 seconds. Splitting the four-row batches changed 63 of 132 vectors, so
the batch size, text, model, worker limits and ranking remain unchanged.

At 390 px wide, the first Continue button ends at 568 px instead of 889 px.
At 320 px it ends at 600 px. The example dialog contains two fictional
papers locally so the page can keep blocking frames. In a saved edition
with 85 prior ratings, mean card height at 390 px fell from 446 to 395 px
with 44 px rating controls. At 1280 px it fell from 237 to 227 px.

## Reusing public vectors and checking repeated Funding work · December 19

A recent feed can reference a few rows of the older public matrix. This
used to trigger downloads of both complete matrices and both text indexes.
The build now copies existing f16 rows in recent feed order into one smaller
file. It runs no new inference. The original matrices remain available for
longer gaps, older Readers and recovery if the smaller file fails validation.

With the December 15 fixture, four-day feed loading fell from five requests
to two and saved 5.46 MiB before HTTP compression. All 4,195 recent records
and their normalized vectors matched. A 14-day replay matched all 7,957
records. Missing and damaged files both recovered the original rows.
On a second production snapshot the same build retained 8,778 records,
including 4,949 recent rows.

Five fresh Chrome sessions per version replayed the same US API inputs
and delays as above. Median cold time was 30.01 s before and 28.45 s
after. The time to start paper comparison was essentially unchanged at
6.0 s, and CPU timings varied. The reliable gain is fewer downloaded
bytes. Warm time was 5.91 s before and 5.43 s after.

Of 103 Funding and Event results, the Reader already embedded just 82
different texts. All 82 reached scoring and 80 passed the actionability
check. An immediate repeat with unchanged responses required zero new
embeddings. All 132 local US inputs and 205 German inputs produced
identical vectors across versions. All 1,620 US and 1,693 German candidate
scores and the corresponding ordered selections matched.

Three archived public Funding caches matched 9, 27 and 37 of 82 model
inputs exactly. In the last cache another 15 matched only with different
padding, and 30 had no match at any valid width. Reusing just the 37 exact
matches gave 23.96 s and 28.47 s cold in two isolated trials. Neither met
the 20 s goal. The public Funding cache stays out of the build. No topics,
personal searches or cache keys enter the new file.

## Sharing CPU work across ONNX threads · December 20

On desktop browsers reporting at least 8 GB and 8 logical CPUs, the Reader
can now use two ONNX sessions with two threads each (three each at 12 or
more logical CPUs). It keeps the original single-threaded workers when
the browser reports a mobile device, lacks memory information or cannot
isolate the page. Inputs, padding, batches of four and the model are unchanged.

The thread entry module (44,484 bytes) must run inside the Reader's service
worker scope. The main model and WASM stay shared with the root site.
On first use the page can reload once before displaying the topics form.
If setup takes over two seconds the form opens without waiting for it.
A blocked thread in a test build fell back to the original engine and
produced identical vectors.

Fresh Chrome 152 sessions used the fixed December 16 clock, recorded APIs,
service worker and download delays described above. Each time starts at
Brew and ends with the cards visible. The host has 12 logical CPUs and 32 GB
of RAM. The eight-CPU run used process affinity on the same machine.

| Profile | Logical CPUs | Runs per build | Cold before → after | Warm before → after |
| --- | ---: | ---: | ---: | ---: |
| US, Funding and Events | 12 | 5 | 28.13 → 25.44 s | 5.45 → 5.44 s |
| US, Funding and Events | 8 | 1 | 38.57 → 30.95 s | 5.49 → 5.46 s |
| Germany, Funding and Events | 12 | 1 | 20.15 → 17.80 s | 4.27 → 4.19 s |
| Default sections | 12 | 1 | 16.10 → 15.04 s | 3.83 → 3.84 s |

The US medians on 12 CPUs include five Cold and five Warm runs per build.
The browser process tree's sampled peak proportional set size fell from
2.97 to 1.43 GiB. Opening the initial form took 0.45 → 0.62 s. These two
measurements cover three baseline and five new runs. A separate eight-CPU
test forcing the previous two-worker limit took 47.66 → 30.91 s with
a small increase in sampled memory (1,372 → 1,442 MiB, two runs each).
This does not establish performance on a physical 8 GB machine.

Across the three profiles, all 386 local vectors, 4,479 candidate scores,
API request counts and ordered picks matched. Warm runs needed no new
embeddings. An uninstrumented US build took 25.28 s cold. The full US
Brew still exceeds the 20 s target.

## Deferring older personal search results · December 20

PubMed and OpenAlex can return a whole calendar day at the start of
a rolling window. In one US search, 36 papers on that day and two older
papers were already outside the four-day ranking window. The Reader now
defers inference for such papers while keeping the records for coverage,
duplicate matching and publication links. Retained papers and any text
needed by a current copy still get vectors. Funding and Events are unchanged.

The local tokenizer measures the original groups of four. A shorter group
keeps the same padding, even if its longest paper was deferred. The local
search cache remembers that width so a later Catch-up can encode the paper
without changing the other batches. In a browser test with an expanding
window, four passes needed 40, 0, 38 and 0 new vectors. All 78 restored
or retained vectors matched the original.

Chrome 152 on the same 12-CPU host used a fixed December 20 clock, a
public snapshot, recorded responses and simulated download delays. Times
run from Brew to visible cards. Both US profiles included Funding and Events.

| US profile | Runs per build | Paper embeddings | Paper stage | Cold | Warm |
| --- | ---: | ---: | ---: | ---: | ---: |
| Soft matter and quantum materials | 5 | 78 → 40 | 17.67 → 8.56 s | 36.50 → 29.23 s | 5.62 → 5.49 s |
| Cancer immunotherapy and three related topics | 1 | 168 → 139 | 43.53 → 30.09 s | 66.11 → 51.36 s | 6.43 → 6.31 s |

The first row reports medians. Peak sampled browser process tree PSS
rose from 1,426 to 1,526 MiB. A separate uninstrumented run took 24.33 s
cold, including 7.17 s comparing papers and 10.53 s processing deadlines.
The result still exceeds 20 s. The larger search returned 172 records,
including 89 from PubMed and 73 from OpenAlex.

The December 16 replay deferred only four papers in each of three
profiles. Cold times were nearly unchanged for the US (25.44 → 25.53 s),
Germany (17.80 → 17.67 s) and default sections (15.04 → 14.72 s), one
comparison each. Across the five cases the 753 computed vectors and
9,735 candidate scores matched exactly. Request counts, search records
and ordered cards matched on both Cold and Warm runs. These comparisons
test preservation of existing recommendations, not reader satisfaction.

## Source checks, Funding waits and reading layout · December 21

The configured eLife feed returned HTTP 406 with the earlier browser headers.
With the DailyDigest identifier and an RSS/XML Accept header it returned 100
articles matching [eLife Observer](https://observer.elifesciences.org/).
Both FDA endpoints returned the same 20 links each with either header set
locally. The previous hosted HTTP 401 could not be reproduced locally. The
URLs, freshness checks and handling of failed feeds are unchanged.

Grants.gov details now use the next free slot, still capped at three. A 429
stops new parallel reads until outstanding requests finish and keeps the rest
of the Brew serial. The Reader preserves search order and only reuses details
within the same Brew.

Nine Chrome comparisons used the fixed December 20 US inputs and three sets
of detail response times measured during the previous live tests. Each set
was replayed three times per build, including one reversal of the order.
Each Brew requested the same 126 external responses. Warm time improved in
all nine comparisons. Cold time improved in four. Even the last detail
request started several seconds before the papers finished processing.

| Median | Before | After |
| --- | ---: | ---: |
| Warm Brew | 10.64 s | 9.05 s |
| Cold Brew | 27.98 s | 28.38 s |
| Sampled peak browser process tree PSS | 1,520 MiB | 1,525 MiB |

A separate five-run test of ONNX extended optimization gave 25.38 s cold
against 25.24 s with the current settings, so those settings stay unchanged.
In the five December 16 and 20 replay cases all 753 locally computed vectors,
9,735 scores and ordered cards matched. No new cache or service is required.

The mobile layout keeps publication dates with venues and lets authors use
a separate line. At 320 px the first research title on the test edition
starts about 90 px higher. Chrome, Firefox and WebKit exercised import,
restore, filtering, rating, tracking, calendar download and reload. These
checks used desktop browsers with 320, 390 and 1280 px viewports.

## Reusing US fellowship and career award comparisons · December 21

A physics profile and a cancer research profile shared 56 Funding texts.
Of these, 52 came from fixed searches. Using the text alone as the cache
key changed seven scores and swapped two candidates in the physics replay.
The 18 displayed cards happened to match. That shortcut was rejected.

The Pages preview now makes one optional file for just the fixed US
Grants.gov and NIH award queries. Both sources are still searched live on
every relevant Brew. The file cannot add, remove or qualify an opportunity.
It contains text hashes, token counts and float32 vectors for this Reader
release. The browser does all matching locally. No personal query is used
to build it and no lookup key is sent. A new release regenerates the file
from scratch. There is no previous-file merge or additional service.

For the current CPU model the same notice can give different results
when padded. The build computes the natural and fully padded inputs. The
Reader chooses after forming the original batches, and leaves gaps of one
or two tokens to local inference. Missing files, changed notices and
unusable entries also run locally. Tests covered 52 notices at nine
padding settings and a separate 85 texts from recorded searches. Recheck
this behavior if the tokenizer, model or WASM runtime changes.

The file built from 51 live notices was 198 KiB before compression. Three
pairs of fresh Chrome sessions used the December 20 US physics fixture
and the same three recorded Grants.gov delay sequences. Each Brew made
126 source requests. The file was read once on Cold Brew and zero times
on the immediate Warm Brew.

| Median | Before | With shared awards |
|---|---:|---:|
| Funding texts encoded locally | 83 | 33 |
| Funding and Events comparison | 13.64 s | 5.44 s |
| Cold Brew to visible cards | 27.53 s | 19.35 s |
| Warm Brew | 9.15 s | 9.05 s |

Cold results were 19.12, 19.51 and 19.35 s with the file. These are
replays on one desktop, with variable CPU times. In one larger cancer
replay, local Funding work fell from 109 to 60 texts and that stage fell
from 13.10 to 7.12 s. Personal papers alone took 31.33 s in the new run.
Total Cold time was 47.90 → 45.29 s. Twenty seconds is not a general
upper bound.

Across those profiles and December 16 US, Germany and default replays,
all 9,735 candidate scores, final vectors, source requests, records and
ordered cards matched. Germany and default never requested the file.
The December 16 cases ran alongside other tests and were used for
correctness only. The US file can be omitted on a failed build step.

## Overlapping independent paper searches · December 21

The earlier production US runs took 8.67–11.61 s to start comparing
papers. The model transfer finished 0.79–3.53 s after Brew. In each run,
the first PubMed search waited for OpenAlex and its Crossref title
lookup. The last PubMed response arrived within 6 ms of the start of
paper comparison.

The Reader now uses the same provider grouping for papers and Funding.
PubMed overlaps OpenAlex. Author and topic searches still share one
OpenAlex queue. Requests, rate limits, fallback queries and retries stay
in their original sequence at each provider. Records and source reports
return to configuration order before deduplication and scoring.

Three paired Chrome 152 replays used a fixed December 21 snapshot, 128
recorded source responses per Brew and three sets of network timings
measured on the deployed Reader. The second pair ran the new build first.
Timing starts at Brew and ends with visible cards.

| Median | Before | After |
|---|---:|---:|
| Start of paper comparison | 10.81 s | 7.02 s |
| Cold Brew | 22.06 s | 18.37 s |
| Warm Brew | 11.16 s | 8.47 s |

The three new Cold runs took 18.37, 16.71 and 18.44 s. All 2,118
candidate scores and 18 ordered picks matched in every pair. The gain
depends on the response times of independent services. The model,
download sizes for model weights, inference settings and number of
papers compared are unchanged.

Adding the December 20 cancer profile and December 16 US, Germany
and default cases brought the comparison to 9,280 scores across five
cases. Final vectors, response records, candidate order, scores, picks
and source request counts all matched. These four additional cases ran
alongside other tests and were used for correctness only.

## Crossref and personal paper inference · December 22

In the previous live US tests, retrieving ACS titles took 5.0–8.8 s.
The Reader still requests the same Crossref listing when it finds an
ACS DOI. Later OpenAlex requests can proceed while the listing loads.
On a first Brew the Reader can also start local comparison. It waits
for the titles before saving vectors or merging results. A correction
can change the order of a whole batch, so only identical texts in the
same group at the same width can reuse that provisional work.

The CPU model also spends time on padding. The Reader still measures
the original four-paper groups. When a text has over 32 padding positions,
it can run separately with three, using the same padded representation
tested for the US award file. Short gaps and deferred widths stay intact.
Recheck this empirical equivalence when changing the model or runtime.

### Matched browser replays

Fresh Chrome 152 sessions on the 12-logical-CPU desktop used the December
22 UTC snapshot, the same fictional US postdoc interested in soft matter
and quantum materials, and the same 128 recorded source responses per
Brew. Three pairs used three sets of previously observed network delays.
With the Crossref change alone, median time to begin comparing papers
fell from 8.40 to 5.21 s. Median Cold Brew fell from 26.00 to 20.17 s.
The three savings were 6.47, 1.42 and 1.99 s, including CPU variation.

Five more pairs alternated which build ran first, using the same three
delay sets and repeating the first two. Both builds overlapped Crossref.
The paper stage fell from 7.84 to 7.35 s at the median. The 40 papers
kept all 12,783 model input tokens and padding fell from 1,796 to 178.
The number of paper batches rose from 14 to 30. Overall Cold Brew was
faster in three pairs and slower in two, with medians of 19.17 and
19.13 s. The final Cold runs took 19.13, 17.70, 17.90, 20.40 and 22.47 s.
Warm median was 8.93 s. These data show a reduction in padded work
and no consistent end-to-end gain from padding alone.

Six cases across December 16, 20, 21 and 22 included US, Germany,
default sections and a larger US cancer profile with 139 local paper
embeddings. All 11,407 candidate scores, final vectors, records, source
request counts and ordered cards matched the previous build. A separate
replay changed one ACS title to a different length. The final results
matched the serial title lookup, with one additional model batch versus
the unchanged-title run. The other dates and the changed-title case ran
alongside tests and were used for correctness only.

With Chrome limited to eight logical CPUs on the same 32 GB host, one
additional matched pair took 27.46 → 21.04 s cold and 8.64 → 8.38 s warm.
The 2,127 scores and 18 ordered picks also matched the 12-CPU run. This
leaves a sub-20-second Brew dependent on the device, data and network.

## Crossref retries and long abstracts · December 23

During a first Brew, the Reader can now compare Funding and Events while
Crossref is still checking ACS titles. Paper and opportunity vectors stay
in memory until that check finishes. A title change rebuilds the records,
reusing only identical model inputs with the same padding. The Reader
still waits for the original query and follows the same retry policy.

For windowed CPU inference, the tokenizer still calculates widths in
groups of four. Each worker now processes one row at a time at its
assigned width, starting with the longest. This reduces peak memory
and lets a corrected title reuse unaffected rows. Worker counts, the
512-token limit, search requests and ranking rules are unchanged.

### Matched Chrome 152 replays

The baseline was `74e2bca`. Each pair used fresh browser profiles on the
same 12-logical-CPU desktop, recorded public responses, a fixed clock
and real local WASM inference. Times run from Brew to displayed cards.

| US case | Paper stage before → after | Cold before → after |
| --- | ---: | ---: |
| 56 paper embeddings, three network traces, median | 10.28 → 10.30 s | 21.03 → 21.47 s |
| Same data, first Crossref request times out | — | 37.71 → 32.79 s |
| Same data, eight logical CPUs via process affinity | 13.98 → 12.94 s | 26.91 → 25.89 s |
| 139 paper embeddings, US cancer profile | 32.47 → 31.24 s | 47.99 → 48.78 s |

The last three cases each used one pair. The timeout replay exhausted
the 20 s request budget, then replayed a 7.8 s response on retry.
Funding finished at 19.17 s while Crossref was still pending. The two
builds each made 128 requests with the retry and 127 without it.

With ordinary network delays the three Cold pairs took 21.03 → 21.47,
20.65 → 20.46 and 21.13 → 23.14 s. Median sampled browser process tree
PSS fell from 1,566 to 1,400 MiB. The ordinary runs show no consistent
speedup. A separate check with four threads per model took 23.94 s,
disabling thread spinning took 26.25 s and the current settings took
20.90 s. Neither alternative was adopted. A reliable sub-20 s Cold
Brew remains out of reach for these larger searches.

Seven fixed cases across December 16, 20, 21, 22 and 23 covered US,
Germany and default sections. All 13,832 candidate scores, final vectors,
source request counts and ordered cards matched. A separate replay
changed an ACS title enough to move it into a different group. The final
results still matched the previous build. The Reader downloads the
public award file once even when it rebuilds both groups. The extra
cases ran alongside the test suite and check correctness only.

One final pair without the timing probes used the first network trace.
Cold took 24.79 → 25.48 s and Warm took 8.09 → 7.87 s. Each Brew made
127 source requests and returned the same 18 ordered cards.

## Crossref title checks and OpenAlex cooldowns · December 24 UTC

Pages now publishes a small optional file from the same four-day ACS
prefix query used by the Reader. The local build returned 1,000 entries
in 143,896 bytes. The browser fetches it only for an ACS paper in the
usual window. A matching UTC date, DOI and exact title confirm what
OpenAlex returned. A miss, a disagreement, a different window or an
unavailable file uses the original live Crossref request. The public file
never replaces a title or includes search terms. A correction made after
publication while both sources still agree locally may be picked up at
the next refresh. Switching to a different Crossref endpoint changed up
to 35 entries in five comparisons, so the prefix query stays in use.

The earlier OpenAlex 429 responses asked for 14–40 seconds between
attempts. The Reader had spent its retries two seconds apart. It now
shows the wait and honors Retry-After, with up to 60 seconds of those
waits per Brew shared by topics and watched authors. If another requested
wait exceeds the budget or the final attempt still requests a cooldown,
the Reader stops and keeps the last digest. Without a usable header the
existing retry and source health rules still apply.

Chrome 152 replays used fixed clocks, recorded API responses, real CPU
inference and new browser profiles. In each pair the baseline was
`6233012`. The December 23 US profile had 56 local paper embeddings.

| One pair per scenario | Cold before → after | Warm before → after |
| --- | ---: | ---: |
| Ordinary responses | 20.59 → 20.47 s | 8.18 → 8.24 s |
| First Crossref call times out, matching public titles | 32.62 → 20.17 s | 13.57 → 8.38 s |

The timing improvement depends on a title match and a slow upstream.
Seven cases across five days retained all 13,832 candidate scores,
final vectors, ordered cards and source records. Each matching Brew
saved one external request, two with the timeout retry. A changed ACS
title and a missing file both recovered the original corrected result
via Crossref. A simulated OpenAlex refusal with a 37-second cooldown
recovered all 2,425 scores after waiting 37.01 seconds. A one-hour
cooldown stopped after one OpenAlex request. The saved digest and
bookmark survived reopening and reload.

## Public EU funding listings · December 25 UTC

The US profile also checks international MSCA fellowships. A single
successful portal request took 29.575 seconds. The Horizon Europe search
reported 780 topics and still returned only 100 per page when asked for
1,000. Page five failed even after retries.

Each Pages build now tries the two fixed public searches independently.
It publishes only complete listings with distinct identifiers. The Reader
downloads a listing only for an applicable source and shows when it was
collected. The 12-hour lifetime allows time for the eight-hour schedule
and build. Changes at the portal may take that long to appear. Each Brew
rechecks opening dates, deadlines, stage and section locally. A missing,
expired or incomplete file and custom programmes use the original portal
search. If that also fails, the existing source health rules apply.

With a recorded 762-topic Horizon listing and 20 MSCA entries, the two
files were 640 kB and 16 kB before compression. A simulated page-five
outage published only MSCA. Across four dates, two regions and four
section combinations, 1,592 routed rows matched the live path apart
from the original verification timestamps. Chrome replays for US and
Germany preserved all 4,118 candidate scores, final vectors and ordered
cards. They saved one and nine portal requests respectively. Missing
and expired file replays matched the US baseline, including requests.

Three alternating Chrome pairs used the same 56 local papers and
recorded API responses. We replayed the measured MSCA wait and allowed
450 ms cold and 250 ms warm for the new file. Median US Cold fell from
38.73 to 27.33 seconds and Warm from 31.38 to 8.11 seconds. These are
slow-portal scenarios on a busy host. The gain depends on a successful
public collection. A live local build missed both files during timeouts,
and a second collected MSCA only.

A subsequent MSCA request returned all 20 records after 41.92 seconds.
Replaying that response reproduced a cancellation at 40 seconds. The
background build now allows 90 seconds per request and eight minutes
in total, with the browser still at 40 seconds. The replay succeeded on
the first attempt. A live build saved MSCA, identical to the earlier
response, while Horizon exceeded the overall time limit. On a quieter
host, three further pairs with the same 29.575-second MSCA scenario
measured 37.68 → 21.55 seconds Cold and 31.33 → 8.21 seconds Warm.
All three preserved the 2,425 scores and 18 ordered cards. Neither
timing series establishes a sub-20-second live Cold Brew.

### OpenAlex access and EU recovery · December 25 UTC

The anonymous OpenAlex endpoint returned 429 with waits of 37 and 39
seconds. Either wait alone exceeds the 20-second target. Settings →
OpenAlex access accepts an optional [personal key](https://help.openalex.org/api/authentication/)
for this page only. Chrome replays with a dummy key verified that only
OpenAlex received the header, storage contained no key, reload cleared it,
and a 401 or extended 429 preserved the digest and bookmark. The live
CORS preflight allowed Authorization. No real account key was tested.

The EU portal returned only 100 of 780 records even with pageSize 1000.
The build now reads at most two known pages at once per listing, preserving
source order. Repeated 504s still occurred, including on page one. If a
refresh fails, Pages can retain a complete listing for the remainder of
its original 12 hours. A production recovery check retained all 20 MSCA
entries with the original timestamp. Horizon had no previous file.
Replaying 762 Horizon and 20 MSCA records across four dates, two regions
and four section combinations matched all 1,592 results. Duplicate IDs,
missing pages and expired files fell back to live search.

With the same US inputs, three workers instead of two took 28.23 and
26.55 s versus 26.77 and 24.35 s, with peak browser PSS rising from
about 1.5 to 2.6 GiB. Starting topic inference earlier took 24.84 and
25.16 s versus 24.53 and 25.09 s. Both experiments preserved all 165
comparison rows, 2,425 scores and 18 ordered cards. Neither shipped.

Five fresh Chrome 152 sessions on the same 12-logical-CPU host replayed
the same US response timings with the release build. Cold Brew took
24.64, 24.79, 23.77, 24.74 and 25.28 s (median 24.74 s). Warm median
was 8.29 s. All ten runs made 125 requests and matched the 18 ordered
cards. These timings exclude any additional OpenAlex cooldown.

### EU outage · December 26

After the EU portal failed from late December 25, both published listings
passed their 12-hour lifetime and two scheduled builds could not replace
them. A live US Brew then took 103.11 s for 18 items, against 23.32 s with
the listings. Papers were compared within 12 s. Three failed EU requests
of about 30 s each took most of the rest.

A Brew now stops asking the portal after a failure that took 20 seconds or
more. Any other EU search in that Brew then fails at once.
Quick failures still get three attempts, and so does every failure in
the background build. A complete listing can be reused for 48 hours instead
of 12, matching the retained feeds. Deadlines are still checked at Brew
time, but changes at the portal can take that long to appear.

If the portal fails every attempt in a build and no listing is left, the
build publishes a marker with the time. For up to 12 hours a Brew then
reports the source as unavailable at once instead of waiting for the same
failure. A recovered portal is noticed at the next build or when the marker
expires.

In the same replay a reader in Germany got no digest, because the EU portal
is the only live Funding source there and one failed section stopped the
Brew. The Reader now publishes the papers and marks that section
Unavailable. If today's digest already lists items in the failed section, a
repeat Brew still stops and keeps them. Paper coverage rules are unchanged,
and the installed app keeps its original rule.
