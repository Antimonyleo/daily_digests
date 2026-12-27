# Reader acceptance checklist (phase 1 and phase 2)

This checklist covers the plain-JS website reader (`reader/index.html` + `app.mjs`). It runs at `/reader/` alongside the
Pyodide site (`browser/`) and the desktop app (`templates/`). Every entry names
where the feature lives in the old code and the wording that tests pin, and carries one of
these marks:

- `[x]` covered. It works in the demo (`index.html?demo`) and, where it needs real data, with the
  real services (`reader/real-services.mjs`); it is checked by `reader/app.test.mjs`,
  `reader/real-services.test.mjs` or a browser drive.
- `[~]` partly covered. The note says what is missing.
- `[ ]` not yet. The data or module it needs is missing; the note says which.

Old-code keys:
- `D` = templates/digest_web.html.j2
- `F` = _feedback_controls.html.j2
- `S` = saved.html.j2
- `R` = run.html.j2
- `T` = setup.html.j2
- `B` = _base.html.j2
- `RS` = reading_study.html.j2
- `W` = src/dailydigest/web.py
- `idx` / `app` = browser/index.html / browser/app.mjs

Wording is kept verbatim unless it appears under "Deliberate wording changes".

## Shell (browser/index.html, browser/app.mjs)

- [x] A page CSP limits scripts and worker entry points to this origin. Local Wasm runs the model and SQLite. The page allows HTTP(S) connections for public sources, the desktop link and custom provider endpoints. This does not enforce a destination list inside workers.
- [x] With one topic, Brew fits the initial viewport at 320 × 568 and 390 × 844 and can be reached by keyboard in Chrome.

- [x] Single bar with a status line (`Opening your reading desk…`, then `Saved in this browser profile`). Live region `#announcements`. (idx:15-32)
- [x] `Guide` button with the first-run accent until the guide has been closed once. (guide.mjs:18-34)
- [x] `More` menu, with the note `Saved in this browser profile. Other browsers and devices keep separate copies.` Items: `Backup & transfer`, `Restore backup`, `Desktop app`. Arrow keys, Escape and outside click work; focus returns to More. (idx:21-30, app:597-622)
- [x] Skip link `Skip to content`, plus `Skip to recommendations` on the digest. (B:169, D:504)
- [x] Display menu with `Night theme` and `Compact view`. Compact view appears only on the digest. On/Off badges; localStorage keys `dailydigest-theme` and `dailydigest-display`; `prefers-color-scheme` fallback; Escape and outside click close it. (B:178-222)
- [x] `↑ Top` button, aria-label `Back to top`, shown after one screen of scrolling. (B:188)
- [x] Toast `#toast` (role=status), 2.2 s. (D:960)
- [x] Error panel `#app-error` with `Reload app` and `Dismiss`. The status shows `Action needs attention`. (idx:73-77)
- [x] Document titles follow the page, e.g. `Set up DailyDigest · DailyDigest`. (app:969)
- [x] `Install` button and PWA manifest/service worker: `<link rel="manifest">`, pwa.mjs `createInstallPrompt` behind the old `Install` button (hidden until the browser offers it), `registerReaderSW` (published builds only), and `guardReaderRelease` before storage opens. (idx:18, sw.js)
- [x] `App connected` state is folded into More → Desktop app status (`Not connected.` / connected text).
- [x] Print stylesheet (hides controls, expands `<details>`), the old rules: checked with print media on the published build (rating rows and the bar hidden, Details expanded, figures hidden).

### Startup and first visit
- [x] The cup and loading title give way to `DailyDigest` with an example digest button. The form explains local storage, PubMed spelling checks and topic searches before Continue.
- [x] The topic draft asks `What would you like to read about?` with three examples. Enter one topic per line, up to ten, then choose `Continue with these topics`.
- [x] Draft validation: `Use up to ten topics, each at most 160 characters. Adjust percentages on the next page.` (app:675-677; `parseTopicDraft` test)
- [x] The draft persists in sessionStorage and reaches Setup as topic rows. (app:661-671, 975-989; browser drive)
- [x] The ready form replaces the loading stages and skeleton. The hint explains that priorities can be reviewed in Setup.
- [x] `Import interests or saved items` and `Restore a backup` are available from the first visit.
- [x] `Example digest` shows two fictional papers directly in the dialog. Closing it returns focus to the draft.
- [x] Startup status `Warming up your reading desk. A fresh cup is on its way.` (idx:54)
- [~] Startup stages list. `Loading the app` is dropped (no app download); `Opening your saved reading` / `Setting up your reading` and `Ready to read` remain. Pinned by shell-bar.test.mjs:28, which must be updated.
- [ ] `Keeping these topics while the reading desk opens…`. Not needed: the desk opens instantly.

### Startup errors and recovery
- [x] `Couldn't open your reading desk` with `Retry startup`. (app:1024-1032)
- [x] Recovery tools: `Download original data` (dailydigest-raw-recovery.json, `Original browser data downloaded. …`), `Restore a backup` and `Start a fresh reading desk` (confirm `Start with empty browser data? …`). Shown under the startup error when the store opens but the desk does not. Wired to backup.mjs `rawRecoveryExport` and store.mjs `reset`. (idx:56-61)
- [x] Restore confirmation `Your current data will be kept as a recovery copy in this browser. Up to three copies are retained.` The store keeps them (store.mjs `replaceAll` with `recovery`).
- [x] Honest error when the page is opened without services: kind `unavailable` (`connectServices` test).

### Multi-tab handoff (app:1047-1730, tab-handoff.mjs)
- [x] Second tab shows `DailyDigest is open in another tab` with `Use this tab instead`; Web Locks `dailydigest-reader-desk` plus BroadcastChannel.
- [x] Owner refuses with `Save the unsaved settings in the other tab before switching, or leave its Settings page.` / `Finish or stop the brew in the other tab, then try switching again.`
- [x] Moved: `Reading desk moved to another tab`.
- [~] `Saving changes before switching tabs…`. The reader saves on every action, so this status is never shown.
- [x] Two real tabs driven on the published build: the second tab shows `DailyDigest is open in another tab`, `Use this tab instead` moves the desk and the first tab shows `Reading desk moved to another tab`.

### Backup reminder, storage, restore
- [x] Reminder due after 7 days, or 3 when storage is unprotected and no file can be linked; `Later` snoozes 24 h. Shows the previous export date if known and offers file linking only when supported. Failed backup creation leaves the reminder and change count intact.
- [x] No reminder right after the first brew (first-open clock).
- [x] Backup & transfer dialog: `Back to reading`, note `… DailyDigest has no account sync.`, `Download backup`, `Restore backup`, `No backup export recorded on this device.` / last-export line, `More about storage`, `Include saved API keys and credentials in backup`. (idx:115-180)
- [x] `Interests & saved items` exports saved interests as Markdown or JSON, all bookmarked items as JSON and bookmarked research papers as RIS. `Saved → Export` opens the same controls. These downloads omit credentials and leave the backup reminder unchanged.
- [x] `Import JSON` previews interests in Settings and merges confirmed Saved reading bookmarks without replacing local ratings. Also available on first use.
- [x] Restore confirmation `Replace this browser's interests, ratings, saved papers and reading history with this backup? Changes from different browsers are not merged.`; progress `Checking and restoring your backup… Keep this tab open.`; failure `Backup import failed: …`; size limit `Backup exceeds the 128 MB restore limit.`
- [x] Credentials notice after restore: `This portable backup excluded credentials. …`
- [~] Wording for a newer-format or unsupported backup (`This backup comes from a newer version of DailyDigest. …` / `Unsupported DailyDigest backup format.`) belongs to backup.mjs `validateBackup`. The page shows whatever message the service throws.
- [x] `Protect browser storage` button and results (`Persistent storage granted. …`), the status line and the `Protect local data` / `Not now` banner (shown after the first digest), via linked-backup.mjs `requestStorageProtection` / `storageProtectionState`. The quiet `persist()` after the first brew is `protectAfterFirstBrew`; the 3-day reminder uses the same state.
- [x] Storage failure banner `#storage-warning` and status `Storage needs attention. Open More, then Backup & transfer to save your changes.` (kind `storage`)
- [~] Linked backup file ("A copy in your own folder"), with automatic copies: markup and wording from idx:161-169, wired to linked-backup.mjs (`linkedBackupSupport/Status/Controls`, `chooseBackupFile`, `saveLinkedCopy`, `restoreLinkedCopy`, the scheduler on `dailydigest:changed`, paused around restore, import and reset). Not driven in a browser: the file picker cannot be automated headless.
- [x] `Download previous recovery copy` (backup.mjs `recoveryCopyExport`), shown when the store keeps one.

### Release notice (app:838-919)
- [x] After an update: `DailyDigest was updated. Here's what's new.`, notes, `Got it`; the first visit is silent. Try it with `index.html?demo&release`.
- [x] `A new version of DailyDigest is ready.` / `Update now` / `Later`: pwa.mjs `bindUpdateNotice` polls build.json and waits while a brew runs (`isBusy`); `beforeReload` refuses while Settings has unsaved changes. The `What's new` notes use the same box through a listener, so the two never overwrite each other's buttons.

### Other notices
- [x] Source-freshness notice (`Some public sources were last collected N hours ago…` / `… have expired …`), from the feed's `generated_at`, shown after a brew. (idx:82)
- [ ] Interruption notice (`The previous brew was interrupted …`). Not done: the reader writes nothing until a brew completes, so a closed tab leaves the previous digest whole and there is no half-finished state to report. Needs a store flag (brew started / finished) if it is still wanted. (idx:84)

### Desktop app (idx:115-188, desktop-app.html)
- [x] Section `Desktop app`, link `What it adds, and how to install it` to ../browser/desktop-app.html, status `Not connected.`
- [x] Connected state with `Bring this reading desk to the app` / `Disconnect`. The app advertises available methods through `GET /link/health`. `PUT /link/state` uses backup.mjs `exportForApp`. The link key stays out of backups.
- [x] In the app, Website → Connect Reader opens `/reader/#connect=…`. The original Website link still opens the root. services.mjs `parseConnectLink` accepts loopback addresses. The fragment is removed from the address bar and held in sessionStorage until the first connection attempt. `bring=1` opens the push confirmation.
- [x] Settings → Summaries offers the connected app’s supported methods. Pairing or importing an old CLI preference leaves the local default in place. An explicit desktop choice sends the picks and a short profile to `POST /link/summarize` without the browser API key. On a repeat Brew, the reader reuses confirmed summaries when the app reports the same provider identity and the selected method, short profile and article data match. Missing or unconfirmed results use local extracts and can be retried. The digest shows the method and fallback count. Chrome exercised the app routes with a simulated provider. State upload uses a test double.

## Digest page (D, W:2095-2277)

- [x] Greeting `{phrase}[, Name]`: `You’re up early` / `Good morning` / `Good afternoon` / `Good evening`, then `Time for another cup`, `Enjoying the deep dive`, `Lovely to see you again`, `Back for another discovery` / `Good to see you again`. Visits are stored in `dailydigest-reading-visits` with a 30-minute gap. (G; `greetingPhrase` and `recordVisit` tests)
- [x] Toolbar: size select `Choose digest size` with Full / Standard / Short and the hints `Every qualified pick` / `Up to 15 best picks` / `5 research picks + 1 from each other section`. When Funding or Events are enabled, Standard and Short show the extra deadline allowance (6 or 3). `Brew`, at least 48 px tall; `Saved` left of `Settings`. (D:515-527; browser drive)
- [x] Reading-progress bar `Digest reading progress`, `N% of digest read`. (D:505-508, 981-1013)
- [x] Contents nav `In this digest`: section tabs `{Title} <span>{n}</span>` with aria-current; a tab opens and focuses its section. (D:539-552)
- [x] Past digests: `Previous` (rel=prev, `Previous digest`) and select `Choose digest date` with `Mon D · Today` labels; a missing id shows `That digest is no longer saved. Showing today’s reading desk.` (D:544-548; browser drive)
- [x] Current editions show `Research by topic`, up to three leading sources by passed paper count, and `Edit focus` for current interests under `About this digest`. Soft matter examples fill an empty draft only on request. Optional `Explore` links for missing topics and at most one closer title match across shown topics stay separate from picks, filters, feedback and reading-mode overflow.
- [x] Search `Search this digest` (text plus every DOI form); chips `All` / `Top picks` / `Unrated`; `All topics` with primary topic counts beside search, `Sources` with `Published journals` / `Preprints` / `AI / CS`; `{shown} of {total}`; URL state q/topic/source/status; `No items match this view.` (D:553-574; `itemMatches` and `doiFromQuery` tests)
- [x] Unrated keeps a rated card until `Done rating`. (D:1405; browser drive)
- [x] Top picks: about 30% of each section by score, minimum 1, set by the real services as by the demo.
- [x] Empty states: `No digest has been brewed today.` + `Use the brew button to fetch fresh sources and watch progress live.` + `Open latest saved digest · {date}`; `A digest was brewed for {today|id}, but no matching items were found.` + `Adjust section sizes or profile terms in Settings, then brew again.` (D:585-595)
- [x] Sections as `<details class="section-block">`, first one open, with titles Research / Industry / AI Tools & Methods / Clinical & Regulatory / World. Sections switched off in Settings are hidden today but shown in archives. (display.py:67-86)
- [x] `Copy section for AI` (visible items only). (D:603)
- [x] The footer links to `See source coverage` for unavailable or limited sources and earlier copies. It opens the details with affected sources first. The scrollable list is keyboard accessible.
- [x] Name prompt `First name`, `What should DailyDigest call you?`, `Save`. (D:823-832)
- [x] Keyboard: j/k, 1–4, s, ignored in inputs and with modifier keys. (D:1300-1319)
- [x] Done-rating pending set persists per digest in sessionStorage. (D:1076-1096)

### About this digest (D:838-958)
- [x] Summary `About this digest · {Extractive (local, no AI)|…} · personalization and diagnostics`.
- [x] `Your feedback`: `Rate a paper to help shape future digests.` / learning message; `{u} useful of {r} rated picks in this digest · {n} unrated.`; link `Review useful research picks per digest`; `What the feedback means` with the keyboard and usefulness paragraphs. (`usefulnessLine` and `learningMessage` tests)
- [~] Older editions without research counts keep `Your interests · N configured`. `All topics` lists selected counts across sections. Per-search status (`Searched: q`, provider notices, `Not selected: …`) needs searches.mjs results.
- [~] `Latest source check` shows returned item counts, empty searches, limited results, unavailable sources, earlier copies, the number of unique OpenAlex author matches and collection times. The 24-hour warning uses the oldest available collection time. Older feeds fall back to the build time. Per-name explanations and the newest publication date for each source remain absent.
- [~] Personalization pills `Relevant` / `Not for me` / `Ratings toward preference ranking {n} of 30 needed` and `#ranking-message`. Not yet: `Check calibration` (needs a calibration port).
- [x] `Today’s source mix`, top 6. (`sourceMix` test)
- [x] `Not shown today` (published-journal audit), from digest.mjs `notShown`.
- [x] `Brew diagnostics` funnel (recent → after dedupe …), from the worker's `funnel`.

### Card anatomy (D:604-755, W:1063-1143)
- [x] Attributes data-section / data-priority / data-top-pick / data-topic / data-source-bucket / data-current-grade / data-bookmarked; the priority stripe.
- [x] Topic kicker `.match-topic strong`; ` · Title only; fit needs checking` when there is no abstract.
- [x] Type badge (Review/Method/Dataset/Clinical) from the feed's `facts.ctype`, and publication label (`Preprint`, `News & Views`, …) in the kicker, as `digest_web.html.j2`.
- [x] Title link (new tab, `safeUrl`), venue, and byline `authors | date`.
- [x] Version links (`Preprint version on …` / `Also published in …`, digest.mjs `versionLinkView`) and open-copy links (`Read preprint` …, `openCopyLink`), kept per pick in the digest extras (`cards`). Every link goes through `safeUrl`. The current published feed has open copies but no version groups, so version links appear only when the feed carries `version_links`.
- [x] Lead `Key finding` (`Scope` / `Purpose` labels via section) and `Why read` only when supplied.
- [x] Reader-term highlighting: `<mark class="finding-term">` in the lead and `<mark class="match-term">` in the abstract, from cardText's segments.
- [x] Related commentaries (`<ul class="related-commentaries">`) from the feed's `companions`, links through `safeUrl`. The current published feed has none, so the list is tested but not seen in the drive.
- [x] `Details` with `Copy for AI`, `Caveat`, `Authors`, `Abstract` and `Why this pick?` (`Best-matching interest: …`).
- [x] The no-abstract explanation `Not available: …` (only when the metadata records why, as before), `Abstract via {source}`, the signal line `Text contains “term” (marked in the abstract).` and selection notes from the pick's `selectionReason`.
- [x] Figure disclosure (`Graphical abstract` / `Article image` · show image) with the old loader: the image is fetched only when opened, without a referrer, first without cookies, then once as a plain image; `Retry image` on failure.
- [x] `.save-state` per-card status line.
- [x] `More` menu (`More actions for {label}`), one open at a time, with `Copy summary` and `Download for Zotero` (research only).
- [x] Compact view hides the reason line, the vote title and button labels. (TW:3010-3016 CSS kept)

### Ratings (F, RQ)
- [x] `Relevance to you`; `Must read` 100 / `Relevant` 70 / `Hmmm` 40 (title `Lower relevance; teaches a negative preference`) / `Not for me` 10; aria-pressed.
- [x] Help text `Hmmm and Not for me lower future recommendations. Reasons help distinguish topic fit from difficulty or access.`
- [x] `Why? (optional)`; `Off topic`, `Background only`, `Too technical`, `Not new to me` with their titles; `More reasons`: `Low quality`, `Low impact`, `Too promotional`, `Hard to access`, `Duplicate`, `Not urgent`. The disclosure auto-opens when one of its chips is active. (card test)
- [x] Chip before a negative grade: status `Choose Hmmm or Not for me before adding a reason.` and toast `Choose a read response first`.
- [x] Positive re-grade clears the reasons.
- [x] `Clear rating` and `Done rating` (with its title).
- [x] Rating queue: only the latest intent shows, and a failure reverts to the last confirmed grade. (`createRatingQueue` test)
- [x] Statuses: `Recording response…`, `Rating recorded.`, toast `{Grade} response recorded`, `Rating cleared; saved reading is unchanged.`, `Response was not saved. …`, `Saving reason...` / `Removing reason...`, `Reason saved at HH:MM`, `Reason change was not saved. …`.
- [x] Saved page statuses: `Rating saved. Reasons are optional.` and `Rating cleared; this item stays saved.`
- [x] Other-version note `You rated the <cite>venue</cite> version: …` when another version in the card's group has a different rating (web._apply_work_group). Needs `version_links` in the feed to appear.
- [x] A beforeunload warning while ratings are pending.

### Save
- [x] `☆ Save` / `★ Saved`, `Save for later` / `Remove from saved items`, `Saving…`; toasts `Saved for later` / `Removed from saved items`; failure `Saved-item change was not saved. Try again.` + `Saved-item change failed`.

### Overflow shelf (D:777-815)
- [x] `{N} more qualified pick(s) didn’t fit today’s reading mode`, mini-ratings (a rating of Relevant or better also pins), `Save all for tomorrow` → `Saved for tomorrow ✓`. Pins carry the paper's vector; the next brew evaluates and consumes them (browser drive).

### Copy for AI, Copy summary, RIS (CA, CS, zotero.py)
- [x] Item prompt (`Help me decide whether to read this paper in full. …`) and section prompt (`Below are the {N} papers in the {Section} section …`); `Copied` for 2.5 s; `Prompt copied; paste it into your AI assistant`; fallback textarea `Prompt to copy` / `Copy below`; `Nothing shown to copy`.
- [x] Copy for AI: the real services call text.mjs `itemPromptForAI` / `sectionPromptForAI` (with ` Reply in {Language}.`); the demo still builds its own.
- [x] `Copy summary` → `Summary copied`; fallback `Summary to copy`. The text contains `Why read: …` (browser drive) and `Caveat: …` on the Saved page.
- [x] `Download for Zotero` → `dailydigest-{id}.ris` and status `Zotero file downloaded. Open it to add the paper to Zotero.` The demo writes JOUR records; text.mjs `ris` adds UNPB for preprints.

## Saved page (S, W:2288-2385)
- [x] `Saved reading`, with header links `Today’s digest` and then `Settings`.
- [x] Search `Search by title, author, DOI, source, or text` (aria `Search saved reading`) with a `Search` button.
- [x] Count `{N} saved item(s)` plus ` matching “q”`; empty states `No saved items match “q”.` / `Nothing saved yet. Use Save on any digest item to keep it here.`
- [x] Card meta `{Section} · {venue} · Published {date} · Saved {date}`, `Abstract and details`, feedback controls, `Copy summary`, Zotero, and `Remove` (`Remove {title} from saved reading`).
- [x] Remove / Undo with `Removing…` / `Restoring…`, `Removed from saved reading.`, `Restored to saved reading`, `Could not remove this item. Try again.`, `Could not restore this item. Try again.`
- [~] Pending-storage retries (`Retry removal` / `Retry restore`, `… still waiting for browser storage`). Not needed while each action commits before it returns; revisit if store.mjs batches writes.
- [x] `About ratings` text.
- [x] Pagination at 50: `Saved reading pages`, `Previous page`, `Page X of Y`, `Next page`.

## Reading study (RS)
- [x] `Back to reading`, `Useful research picks per digest`, the explainer, the caption `Up to 14 recent digests · current ratings`, columns Digest/Useful/Rated/Unrated, the empty state and the footnote.

## Brew page (R, W:3521-3660)
- [x] Choice panel: `Your daily reading ritual`, `Choose your digest size`, the lede, Full/Standard/Short cards with the same deadline allowances as the toolbar, and `Brew today’s digest`; bottom link `Read latest saved digest` or `Settings`. During Brew, `View progress` returns to the same worker. `Open digest` lets readers choose when to leave the previous edition.
- [x] The header Brew starts at once through the one-time token `dailydigest-brew-start`; reloading does not brew again.
- [x] During `Brewing your digest`, the active task, local comparison counts and elapsed time appear together. The progress bar only moves forward. The digest opens as soon as it is ready.
- [ ] Provisional preview `Qualified papers taking shape` and the `Completed: {stage} · {s} s` line. The reader shows progress while `brewDigest` prepares the full list.
- [x] Cancel: `Stop before publishing` → `Stop requested`; cancelled shows `Brew stopped before publication. Your saved digest is unchanged.`
- [x] Errors show `This brew needs attention`, the failure message and `Try again`.
- [x] Degraded coverage keeps the previous digest: the worker stops before recording on searches.mjs `personalCoverageError`, digest.mjs `coverage` (`Research source coverage is degraded: …`) or an empty slate, and the page shows the message with the saved digest.
- [ ] Done page `Your digest is ready` (shown only on warnings). Not done: there are no preview or delivery steps that could fail; warnings show on the digest itself and a degraded brew shows the brew error and keeps the old digest.
- [x] Offline: brew refuses with kind `offline`, and the status reads `Offline · your saved reading is here`.

## Settings (T, W:3071-3353)
- [x] First use: H1 `Welcome to DailyDigest`, lede `Add a research topic and brew. Everything else is optional and can be changed later.`, no back link, a single `Brew` whose bottom is ≤ 740 px at 390 and 320 (measured 693 and 714 with three topics), then `Optional settings`. Every optional section is off. (verify-settings-priorities.mjs:121-137; test_reader_ux.py:11-16)
- [x] Returning: `← Back to today’s digest`, `DailyDigest settings`, `Save changes`, `Reset changes` → `Form reset.`, `Unsaved changes.`
- [x] Topic rows: `New topic`, the `Topic` input (`e.g. battery materials`, maxlength 160), `Priority percentage N`, `Edit research topic N` / `Remove research topic N`, `Other names & focus (optional)` for aliases and local matching context, Enter commits, Escape cancels.
- [x] `Topic removed. ` + `Undo`; `Add topic` (disabled at 10), `Distribute evenly`, `Normalize to 100%`, `Balance priorities` with its hint; single topic hides priorities; total text `Total: N% · X% left to assign` / `· X% over`.
- [x] Priority maths: [90,10]+add → [89,10,1]; [50,50]+add → [34,33,33]; commit [50,25,25] → [53,20,27]; relative 3:1 → 75/25. (`commitPriority` / `weightsAfterAdd` tests)
- [x] Invalid weight opens `Balance priorities` and focuses the field; `Settings need correction · changes have not been saved.`
- [x] Spelling check with a 700 ms debounce, also on blur and Enter, skipped during IME composition: `PubMed suggests “x”.` + `Use suggestion` / `Keep wording`, `Couldn’t check spelling.` + `Retry`, `Another topic already uses that name.` Loaded topics are never auto-checked. The demo suggests nothing and makes no network call.
- [x] Example picker `Use an example` → `Field` with the 5 fields and `Load example` (first use only); `Example loaded. Make it your own, then save when you’re ready.`
- [x] `?` help (`Research topic help`) with both paragraphs, plus the storage note with `Backup & transfer` / `Quick guide`.
- [x] `Digest sections`: live value (`Research only · add industry, AI and more`), Research `Always included`, 4 news switches with their aria-labels, descriptions and maximum counts (count disabled while off), the maximums hint, and `Verify article types online` with the browser hint.
- [x] `Summaries`: `Method` select with local, browser API and desktop options. Claude Code and Codex require a linked app advertising the method. Desktop API choices appear separately from browser API settings. Browser options include `What does an AI provider receive?`; Base URL, `Provider API key` (saved key shown as `***`), `Remove the saved API key`, model placeholders, provider hints, `Test API connection` with its note and `Testing this API connection…` / server message / `Connection test unavailable. …`; the browser API-key note.
- [x] `Researchers to follow`, `Examples & background` (`Paper titles, descriptions, or DOIs`, `Background interests`, help) and `About you` (goal, `First name`, topics-to-see-less chips with `Remove <topic>`); every live value and tooltip.
- [x] Server validation wording in the demo: `Add at least one research interest.`, `Add at most 10 research interests.`, `Use whole-number percentages totaling 100% for your research interests.`, `{X} items must be between 1 and 30.`, `API backend requires a base URL.` / `… an API key.` / `… a model name.`
- [x] Time zone detected on first use and kept afterwards (`timeZone`, no visible control).
- [x] Dirty guard `Discard unsaved settings changes?` (browser drive).
- [x] Seed-works DOI lookup: store.mjs `resolvePaperExamples` against kept papers, then today's feed; unmatched DOIs fail the save with `Replace each unmatched DOI with its paper title or a short description. ` + the DOIs.

## Quick guide (idx:85-114, guide.mjs)
- [x] `N of 4`, Previous / Next / Done, `Back to reading`, backdrop click closes, closing marks it seen.
- [x] Steps `Start with your interests`, `Make the digest yours` (including `Hmmm, then Not new to me`), `Keep a copy you can restore` and `Optional tools` (desktop app and recovery).

## Added with the real services

- [x] One-click import of the old website's reading desk: `Your earlier reading desk is still in this browser.` / `Bring it over` / `Not now`, at the top of the page whenever the old site's IndexedDB snapshot exists. A reader with its own data is asked first (`… Replace it with the one from the earlier website? The current one is kept as a recovery copy …`). Report: `Brought over N ratings, N saved papers and N digests.` (import-old.mjs)
- [x] Changing the digest size or summaries leaves the stored (e.g. imported) profile untouched; only an edit to the profile itself rewrites it as the setup save does.
- [x] Two real tabs: the Web Locks handoff driven over the real store on the published build.

## Deliberate wording changes (not regressions)
- The old `Data & compute` selector is absent. Reader runs the comparison model locally on CPU and reuses published paper vectors. Personal searches and ranking run in the browser.
- The first-visit `About the first visit` (`up to about 160 MB`) and `Loading the app` stage are dropped, and the `20 minutes or more` brew notes are replaced by `Brewing runs in this browser. Keep this tab open until it finishes.`
- `Companion` → `desktop app` in the API-key note.
- The section summary names the enabled sections. Funding and Events are optional.
- The two-step `… · saving browser copy…` → `Saved in this browser` statuses become a single final status.
- New: `Offline · your saved reading is here`, and the offline brew error.

Tests that pin the old wording and must change when the reader replaces `browser/`: shell-bar.test.mjs:17-18 and :28, :31 and :36 (download-size stamp), verify-browser.mjs:652 (`heat, fan noise and battery use`), and frontend.test.mjs compute pins.

## Phase 2: funding, events, deadlines and Pip

Old-code keys as above, plus `P` = _pip.html.j2 / _pip.js.j2 / _pip.css.j2, `CD` = _countdown.js.j2 and `O` = src/dailydigest/opportunities.py.
Checked in the demo (`?demo`: fictional calls and events stand in for the feed's) by `reader/app.test.mjs`, in the real services by
`reader/real-services.test.mjs`, and in a browser drive at 390 px and 1360 px (cold, every outside request blocked).

### Sections and their notes (D:763-775, W:2163-2177, R:398-405)
- [x] Section titles `Funding & Opportunities` and `Events & Calls`, in the contents strip and as section blocks.
- [x] Today's digest shows an enabled section with no qualified items as an empty block (count 0) with the old notes: `No qualified new funding calls were selected in this brew. Calls that do not pass the topic, deadline, official-source, and eligibility checks remain excluded.` / `No qualified new events were selected in this brew. Events that do not pass the topic, date, official-source, and eligibility checks remain excluded.`
- [~] During a Brew, the worker’s `emptyDeadlineSections` notice appears under the progress bar. The digest also explains an empty deadline section.
- [x] When every Funding or Events source fails, the papers still publish and that section shows `Unavailable` with a note. The app stops instead. A repeat Brew still stops if today's digest already lists items in that section.
- [~] Degraded wording for that repeat Brew: `Funding source coverage is degraded: every configured provider failed. Brew stopped so a partial slate does not replace the current digest. Check source health and retry.` (and `Events …`) comes from the brew as a `degraded` error; the brew page shows it as given and the saved digest stays. Needs the worker's funding sources to be seen in a real brew.

### Card facts (D:620-650, W:1063-1082, O:394-454)
- [x] `.opportunity-facts` with `data-opportunity-kind` event / call / funding.
- [x] Funding and calls: `Closes:` and the deadline as a date (`Dec 24, 2026`), or the stated text (`Recurring call; see the official page for this round`, `See the announcement for due dates (expires …)`, `Not stated`); `Amount:` (`$a–$b`, `Up to …`, `From …`, `Amount not stated`) and the status unless Open, Recurring or Unknown.
- [x] Events: `Date:` (`Feb 14–16, 2027`, else `Not stated`) · `Where:` location · format. Dated events show each supplied deadline in order, with its type when known. Dates shared by several routes get one countdown.
- [x] Eligibility: `Potentially eligible` only for an affirmative assessment; anything else reads `check the official call` / `check the official page` with `data-needs-verification`; the specific note after ` · `.
- [x] `Official call` / `Official page` link (new tab, `safeUrl`) and `(Verified official source)` / `(Verify source)`.
- [x] `Add to calendar`: an `.ics` file made in this browser (ics.mjs `calendarFile`); an item with no date says `This item states no date to add to a calendar.`
- [x] Countdowns (CD): ` · today`, ` · tomorrow`, ` · in N days`, ` · in N weeks`, ` · in N months`, ` · passed`, from the reader's local date; `data-deadline-soon` within 14 days; shown on a card only while it is tracked.
- [x] Byline: `Posted ` before a listing's date; a listed event hides the posting date.
- [x] The brew's per-pick facts (opportunities.mjs `opportunityDisplay`) are kept in the digest extras `cards`; an older digest without them gets the record's own facts with eligibility needing verification.

### Interested and Coming deadlines (D:575-584, D:731-737, D:1336-1360, D:1605-1640, W:1186-1252)
- [x] `Interested` button on funding and event cards (`⚐`/`⚑`, `Interested: track this deadline` / `Interested: stop tracking this deadline`, title `Track this deadline in Coming deadlines`).
- [x] Statuses: `Tracking this deadline…`, `Removing from tracked deadlines…`, `Tracking this deadline in Coming deadlines`, `Tracked · no date stated, see Saved`, `No longer tracking this deadline`, `Tracking was not saved. Try again.`, toast `Could not update tracked deadlines`.
- [x] `Coming deadlines` strip (hidden while empty): up to six upcoming tracked dates across digests, `Closes` / `Deadline` / `Starts` + date + countdown, title, kind (`Funding` / `Call` / `Event`); `All tracked · N more`. An item on the page opens in place (clearing a filter that hides it); others open their page. Updated at once after Interested.
- [x] The tracked date (ics.mjs `trackedDate`, W:_tracked_date): the next stated deadline including later stages, else an upcoming event's start, else the last date shown as passed.

### Saved page: Tracked deadlines (S:17-38, S:100-125)
- [x] `Tracked deadlines` (first page, no search) with `Items you marked Interested. Dates and eligibility come from the listing; confirm them on the official page.`, soonest first, undated last.
- [x] Row: date word, date and countdown (`data-deadline-soon`, `data-deadline-passed`) or the stated text; title link; `Event · source · dates · location` or `Funding · source · amount`; `Eligibility: …` and `Add to calendar`.
- [x] `Stop tracking` keeps the row and turns into `Track again`; `Not saved · try again` on failure.

### Mark known (D:742-749, D:1569-1603)
- [x] Under `More` on funding and event cards: `Mark known` / `Known` (`⊘`/`✓`, `Mark as known so it stops appearing` / `Show this again in future digests`); the menu closes.
- [x] Statuses: `Updating known status…`, `Marked known - it won't come back`, `Un-marked - it can appear again`, `Known status was not saved. Try again.`, toast `Could not update the known flag`.
- [x] Only the reader's click sets it (store `known`); the demo's next brew leaves a known item out. In a real brew this is the worker's selection.

### Settings (T:440-546, T:1259-1277, T:1377-1379, W:2018-2052)
- [x] Toggles `Funding & Opportunities` (`Include Funding and Opportunities`, `Maximum opportunities items`) and `Events & Calls` (`Include Events and Calls`, `Maximum events items`) with the old descriptions; default off, maximum 5.
- [x] Section summary `Research · Funding · Events`; with none on, `Research only · add funding, events and more`.
- [x] `Your details for funding and event matching`, its hint, and the required `Career stage`, `Institution type`, `Current country`, `Applicant role` with the old placeholders; hidden, disabled and not required while both sections are off.
- [x] `Optional matching preferences` (`Add only constraints or preferences that apply to you.`): `Opportunity types`, `Event types`, `Event regions`, `Event formats`, `Minimum preparation time (days)` 0–365, default 7.
- [x] Messages: `{label} is required when opportunities or events are enabled.`, `Minimum preparation time must be between 0 and 365 days.`, `Funding and opportunities items must be between 1 and 30.`, `Events and calls items must be between 1 and 30.`
- [x] Kept in settings as `opportunityProfile` (OpportunityProfile field names); kept as saved while both sections are off; fields the form does not edit (from an imported `opportunities.yaml`) survive a save.

### Pip / tea break (P, B:175-183, B:273-287)
- [x] Pip on the digest, Saved and Settings pages: the old markup and controller (`reader/pip.mjs` is `_pip.js.j2` plus its export; tests keep both identical), the old CSS, leaves `0/10`, `data-note-kind` fact / joke, dragging and keys, docking at 1440 px.
- [x] Notes: `services.teaNotes(digestId)` (tea.mjs `teaDeck` in the real services, a fixed fictional deck in the demo); no notes, no Pip.
- [x] `Show Pip` in the Display menu (`aria-pressed`, hidden when the page has no Pip), saved as `dailydigest-pip` and in the interface preferences; `pipvisibilitychange` for the controller; print hides Pip.
- [x] The hide rule now outranks the page-scoped Pip rules (it did not in the reader's stylesheet, so `Show Pip` off left Pip visible).

### Guide
- [x] `On funding and event cards, Interested tracks the deadline under Coming deadlines and on the Saved page; Mark known (under More) stops showing the card.`

### Phase-2 deliberate differences
- `Add to calendar` is a button drawn as the old link: the file is made in the browser, not fetched from `/calendar/{id}.ics`.
- `All tracked` goes to `#/saved?show=tracked` (was `/saved#tracked`).
- The old static site's `… · saving browser copy…` statuses do not apply (there is no second copy to wait for).
- Interested and Mark known apply to the shown card only; the old page also marked other versions of the same work, which funding and event cards do not have in the reader.
- The old static site's cached reading view had its own `Show Pip` / `Visit Pip` / `Hide Pip` button; the reader has no cached reading view, so the Display menu's `Show Pip` covers it.

## App only (excluded here)
- App only: morning digest, backups-to-folder row, `Website` row and `Bring it here`, local updater notice, one-click `Save to Zotero`, signed-in Claude Code / Codex running natively.

## Added in the final UI round

- [x] On supported desktops the Reader runs two local ONNX sessions with two or three threads each. It can reload once before the topics form opens to activate its own service worker, including when the old site controls the first visit. Unsupported browsers keep the original CPU path.
- [x] As the old site: status `Saved in this profile`; `N of M` filter count; the date picker beside the greeting and wrapping section links; `edition-previous` link; `save-state saved` on rated cards; no first-visit Guide cue once a desk exists.
- [x] `Why this pick?` signals (`Strong topic match; Reliable source; Fresh development`) and the signal line `Topic terms found in the supplied text.`: digest.mjs returns the brew's `why_shown` and `topic_support`. Not ported: the `_reason_tags` fallback for a card with no interest match and no reasons, where the reader shows no signal line.

