# Reader readiness before any future root switch

The Reader stays at `/reader/`. This review covers the open rows in
[FEATURES.md](../reader/FEATURES.md) at [284518d](https://github.com/Antimonyleo/daily_digests/blob/284518d/reader/FEATURES.md).
The one blocker below belongs in a future change of entry point. Keep the
existing root checks intact until then.

| Line | Open item | Decision | Reason |
| --- | --- | --- | --- |
| 54 | Startup stages | Blocks a future root switch | Root acceptance still expects Pyodide startup. At switch time, test the Reader opening a new and a saved desk and keep the old assertions with the legacy site. |
| 55 | Holding topics during startup | Not needed | Topic entry already happens on an open desk. |
| 67 | Saving before a tab change | Not needed | Each action already saves its own change. |
| 78 | Newer or unsupported backup | Acceptable | The backup validator supplies the error shown to the reader. |
| 81 | Linked backup picker | Acceptable | Manual download and restore work independently. The optional file picker still needs a device check. |
| 90 | Interrupted Brew reminder | Not needed | Closing the tab before publication leaves the earlier digest in place. |
| 120 | Older interest counts and search explanations | Acceptable | Older editions can show configured topics even when per-query history is missing. |
| 121 | Latest source check details | Acceptable | Counts, collection times and failures are visible. Newest paper dates and individual name explanations are optional. |
| 122 | Check calibration | Acceptable | Preference progress is visible. The missing diagnostic is separate from ratings and Study. |
| 174 | Retry a queued removal or restore | Not needed | The store commits each action before returning, with no deferred queue. |
| 185 | Provisional picks and stage timings | Not needed | Progress is visible while the final selection is being prepared. |
| 189 | Separate completion screen | Not needed | Completed digests carry warnings directly and failures stay on the Brew screen. |
| 239 | Empty deadline sections | Acceptable | The progress notice and the saved digest both explain empty results. |
| 240 | Degraded Funding or Events | Acceptable | Tests distinguish empty results from provider failure and check that a failed Brew preserves the digest. A live outage across every provider remains untested. |

## Real-device check for the owner

These checks are pending. Use a disposable browser profile with fictional
interests and local summaries. Save and rate a paper, reopen the site and
check Saved and Study. Restore only into an empty test profile because
restore replaces existing data. Record browser and OS versions, any source
warnings and the first failing step.

- **Mac** — In Safari, use the keyboard to Brew, download a backup and restore it. In Chrome, link a new backup file if offered and verify an edit reaches it.
- **iPhone** — In Safari, check portrait layout and Brew visibility. Switch apps, return, reopen the tab and download a backup to Files.
- **Android** — In Chrome, check scrolling, rating and saving, then restore the downloaded backup and compare Study counts.
- **8 GB computer** — With normal tabs open, finish one Brew. Interrupt the next one by closing the tab. Reopen and check the previous digest, rating and saved paper.
