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

## What to measure next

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

### A research question worth pursuing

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
for unchanged profiles. A useful next comparison is to replay a week of
snapshots for several broad and narrow pairs of interests. Review the best
omitted papers alongside selected ones without showing their rank. If readers
consistently prefer omitted matches, try an opt-in way to explore those
papers using the existing scored pool. Count relevant discoveries, displaced
good papers and added waiting time before changing defaults.
