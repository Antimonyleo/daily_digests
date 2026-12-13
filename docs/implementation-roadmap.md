# DailyDigest implementation roadmap

Updated December 11, 2026. The four milestones cover journal retrieval, finding papers, first use, and reading feedback. The follow-up covers returning readers and people with older saved editions. The December study is ready for independent ratings.

## 1. Restore journal coverage · implemented

PNAS, ACS flagships, ACS field flagships, and ChemRxiv share an OpenAlex adapter. During the original November 13–17 check, each anonymous cursor continuation returned HTTP 401 and each numbered second page returned 25 records with HTTP 200. The error discarded the first page. The original repair used fixed numbered pages of 25 and retained up to 120 distinct works. The local adapter now requests 120 records per page. Public snapshot collection requests up to 200 per page. Each query keeps its page size fixed because OpenAlex calculates offsets from that size. Personalized topic searches keep their one-request budget. [Venue adapter](../src/dailydigest/ingest/openalex.py) · [OpenAlex paging](https://help.openalex.org/api/paging/)

The original 25-record adapter replayed five archived PNAS responses for November 5–17, read 125 records, and retained 120 of the 150 reported by the index. It recovered all seven research articles in the two prespecified headings of the publisher’s November 17 issue, including the droplet-friction paper at position 120. Tests exercise all four configurations, a fully consumed feed, and overlapping pages. A simulated second-page outage through the brew pipeline recorded the failed source and preserved the previous digest. [Publisher’s issue](https://www.pnas.org/toc/pnas/123/46) · [Retrieval tests](../tests/test_retrieval_coverage.py)

## 2. Open a paper, find it again, and use it in Setup · implemented

| Reader action | Implementation and observed result |
| --- | --- |
| Find a saved paper | Search now includes authors and canonical DOIs. Four archived quantum-materials picks were each found by title, first author, bare DOI, DOI URL, and a phrase from the abstract. Each card displayed the byline and full stored abstract. [Saved view tests](../tests/test_saved_ui.py) |
| Remove a work from search results | Filtering to the journal version used to leave the saved preprint behind. A match now brings along every bookmarked version. In the packaged browser app, filtered **Remove** cleared both SQLite bookmarks and **Undo** restored the two original IDs. A linked version that was never saved stays outside that operation. [Version tests](../tests/test_publication_version_display.py) |
| Read an open copy | The feed retains the open landing page and version supplied by OpenAlex. The Sethi paper offered **Read preprint on arXiv** in the digest, Saved, and the cached browser view. Chromium opened a new tab for each and intercepted the request at the recorded arXiv address. Cards already linking there show it once. [arXiv record](https://arxiv.org/abs/2509.07284) · [Publication tests](../tests/test_publication_presentation.py) · [Cached reading tests](../browser/reading-view.test.mjs) |
| Give Setup a paper example | Pasting a known DOI supplied the archived title to the profile encoder. An unknown DOI kept the draft editable and requested a replacement beside the field. The packaged browser app retained the corrected titles after reload. [Setup tests](../tests/test_setup_interface.py) |

## 3. Keep first-time readers oriented · implemented

A reader can enter two topics, preview the sample, choose **Back to my topics**, and continue into Setup in the same tab with both entries intact. Direct visitors to the standalone sample can choose **Start with your topics**. Chromium exercised the return and keyboard focus at desktop and narrow widths, including when the runtime finished loading during the preview. [First-use walkthrough](../browser/verify-onboarding.mjs)

The topic editor explains when PubMed may receive the wording of an edit. An intercepted browser session observed zero external requests during initial topic entry and transfer to Setup. An unsaved edit in Setup generated a spelling request for the edited phrase. [Topic editor](../templates/setup.html.j2) · [Browser guide](../browser/README.md)

## 4. Make feedback reports match the reading desk · implemented

- An edition containing two research works, one with a journal and a preprint version, previously gained a third unrated paper in the study. After rating both visible cards and reloading, the digest and research study both reported **2 useful, 2 rated, 0 unrated**. The edition without the duplicate gave the same result. Each version keeps its own grade. [Reading study tests](../tests/test_reader_insights.py)
- Thirty practical-only ratings now show **30 recorded, 0 expressing a topic preference**. The default preference scorer gave zero signal for all three test candidates. Changing one rating to **Very relevant** produced one usable example and a positive signal for the matching candidate. Adding or removing a reason refreshes the status immediately. A calibration check reports whether it actually trained anything. [Scorer tests](../tests/test_feedback_semantics.py) · [Feedback interactions](../browser/digest-storage-feedback.test.mjs)

## Follow-up · returning readers

- **Keep reading when controls open.** The full desk preserves the current paper, its open Details, and keyboard focus. When the last-read edition is older, **Resume this digest** opens it and **Latest digest** opens the newest retained edition, including on a day without a brew. A preview saved by the previous release can look up the latest edition on the reader’s first visit after upgrading. [Packaged reading walkthrough](../browser/verify-reading-view.mjs) · [Edition history tests](../tests/test_reader_surface_refinement.py)
- **Keep a bookmark’s history on Undo.** Removing and restoring a saved work preserves each removed version’s original saved time and position, including ties. A separate new save receives a new timestamp. [Saved library regressions](../tests/test_saved_ui.py)
- **Find a paper by DOI in either search box.** Four archived papers each returned a single matching card by title, bare DOI and DOI link in the digest. Saved found all four by bare DOI and link. The guide now points readers to the date picker for all retained editions. [Digest search tests](../tests/test_publication_version_display.py) · [Reader guide](user-guide.md)

## Review fixes for daily use

- **Finding a paper again.** A DOI embedded in a publisher’s article URL is searchable. Grouping and citation lookups ignore identifiers in unrelated citations. Setup also accepts the DOI of a version retained only in an edition’s links and keeps a wrapped archive title together as one example. Saved treats `%` and `_` as literal search text. [Paper identity tests](../tests/test_publication_version_display.py) · [Setup tests](../tests/test_setup_interface.py) · [Saved search tests](../tests/test_web.py)
- **Two tabs using the same desk.** Switching tabs while opening full controls preserves the chosen edition and reading position. If someone saves another version of a paper before a pending removal, Saved shows the changed bookmark state. Undo can still restore a remaining version after the displayed item is pruned. [Packaged reading checks](../browser/verify-reading-view.mjs) · [Bookmark tests](../tests/test_saved_ui.py)
- **Interpreting feedback.** The reading study counts papers in editions written before per-edition membership records existed. A legacy neutral vote without a grade leaves the paper unrated. Manual score calibration can use 12 mixed ratings on papers scored by the current ranking version. The separate threshold for learning topic preferences stays at 30 signed ratings. [Reading study tests](../tests/test_reader_insights.py) · [Calibration tests](../tests/test_calibrate.py)
- **Removing a saved paper and changing your mind.** Remove and Undo share one action ID across retries, including on a plain HTTP reading desk. If the database has reused an item ID for a different paper, the old control asks the reader to refresh. The browser walkthrough exercises successful, pending and failed requests at three widths. [Saved walkthrough](../browser/verify-saved-ui.mjs) · [Bookmark tests](../tests/test_saved_ui.py)
- **Opening the reading study.** Reopening the study preserves the browser’s saved-state generation. Recording a new vote still updates the study and its backup. [Storage regression](../tests/test_browser_state_differential.py)
- **Checking source coverage.** When the public cache is unavailable and the journal feed answers directly, the coverage panel reports what the journal returned. An empty feed shows **No items returned**. A truncated response still shows **Limited results**. [Source coverage tests](../tests/test_health.py)

## Next decision · independent reader judgments

A digest that would otherwise be short now takes more than one paper from journals outside the curated lists. On 7 December a first brew for an astronomy reader showed one paper in a seven-paper digest: *Astronomy and Astrophysics* and *The Open Journal of Astrophysics* are not listed, and all unlisted venues shared one slot. Replaying that brew with the change gives three papers; five replayed twelve-paper digests keep the same picks. The topic threshold for unlisted venues is unchanged, and repository uploads and records without a venue still share the single slot. [Selection tests](../tests/test_cross_field_venue_policy.py)

The cap itself stays where it is whenever listed sources fill the digest. For November 18–24, the repaired PNAS feed yielded 93 distinct papers. Together with the personalized topic searches, that produced 101 candidates for soft matter and 113 for quantum materials. The existing and wider cap used the same candidates and scores. Both settings selected the same four papers in the same order for each interest. The earlier comparison also showed no change among displayed picks. [Paired comparison tool](../src/dailydigest/rank/source_budget_evaluation.py)

The November form contains seven papers per interest, four displayed and three sampled omissions. Each card shows the title, opening abstract text, and a link to the paper. All six sampled omissions passed the quality check and were excluded by the topic threshold. If a reader prefers one, that identifies a specific case for reviewing the threshold. No independent reader has submitted ratings. [Study preparation and analysis](../experiments/ranking/reader_study.py)

In November, five soft-matter and thirteen quantum-materials candidates passed the eligibility checks and still missed the displayed lists. The December study samples eligible omissions separately so readers can judge those cases.

### December 5–9 comparison

A separate archived window contained 617 candidate URLs from eight public sources. Both journal caps produced the same twelve papers in the same order for each of the two example profiles. The independent recount confirmed both results. The captured pools included all five articles listed for those dates in the [Nature Physics archive](https://www.nature.com/nphys/research-articles?year=2026). That coverage check applies only to the five listed DOIs.

For each field the new form includes the first five picks, two eligible omissions and two omissions from each of the topic and quality gates. It has no reader submissions yet. These identical slates can reveal missed useful papers but cannot establish a preference between the caps. Keep the current settings. [Study procedure and limits](../experiments/ranking/README-studies.md)

Replaying the same public documents through the browser CPU cache in half and single precision changed no eligibility decisions or displayed order for either profile. Across 1,208 scored pairs, the largest topic-score change was 0.0000523. The nearest single-precision score was 0.000620 from the 0.65 floor. This sample leaves closer boundary cases open.

In packaged Chromium walkthroughs at 390 and 1280 pixels wide, opening controls kept the paper title within two pixels of its original screen position. The previous release’s cached preview also opened the correct edition after upgrading. At both widths, Playwright Firefox 146.0.1 displayed the example and Companion guide without horizontal overflow and explained that local brewing requires a supported browser. The dev workflows record the regression suite, native launcher checks, and browser acceptance results for code changes. [Platform checks](https://github.com/Antimonyleo/daily_digests/actions/workflows/ci.yml?query=branch%3Adev) · [Browser checks](https://github.com/Antimonyleo/daily_digests/actions/workflows/browser-pages.yml?query=branch%3Adev)

The November evidence bundle is in `.full-review/project-assessment-2026-12-01/implementation/`. Its `reader-study/english.html` is the standalone form for participants. Keep November responses separate. The December forms are in the local review folder under `.full-review/review-2026-12-11/followup/study/`. Share only `index.html` or `chinese.html`.

The returning-reader measurements, SQLite row comparison and test results are in `.full-review/project-assessment-2026-12-01/daily-use/corrections.json`.
