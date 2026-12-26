# DailyDigest user guide

[Open the website](https://antimonyleo.github.io/daily_digests/) · [Project overview](../README.md)

## Use the hosted website

Open the website in a current desktop Chrome browser. No installation or paid AI account is required. Add a few topics, keep equal priorities, save, and brew. Keep the tab open until brewing finishes. First use downloads the runtime and models; later visits reuse them.

Your website reading desk belongs to that browser profile and website address. Use **More → Backup & transfer** before changing browsers or clearing storage. Restoring a backup replaces the destination desk. On a return visit you can start reading immediately. Open controls to rate or save the paper you’re reading. If you last read an older edition, **Latest digest** opens the newest saved edition.

Safari, Firefox, and physical phones are not yet verified for full brewing. A home-screen shortcut does not add missing browser capabilities. The local app is an alternative that performs computation outside the browser.

The free [desktop app](desktop-app.md) adds morning digests and Claude Code or Codex summaries, and the website can connect to it.

## Try Reader

[Reader](https://antimonyleo.github.io/daily_digests/reader/) runs alongside the [original website](https://antimonyleo.github.io/daily_digests/). It opens without loading Python. The first Brew downloads a local comparison model and can take longer than later brews. Keep the tab open.

1. In the original website, save a backup under **More → Backup & transfer**. Finish any brew before copying your desk.
2. Open Reader in the same browser profile. Choose **Bring it over** to copy your topics, ratings, saved papers and digests locally. **Not now** lets you start separately.
3. Check **Saved** and **Settings**. The two desks keep independent copies. A new rating in one stays there. If Reader already has a desk, importing replaces it after confirmation and keeps a local recovery copy.
4. Back up the desk you use. In Reader, choose **More → Backup & transfer → Download backup**. Where supported, you can link a file and turn on automatic copies. Keep a copy outside your browser before clearing site data.

**OpenAlex access in the Reader.** If anonymous searches are busy, enter your own key in **Settings → OpenAlex access**. Only OpenAlex receives it. By default it lasts until reload. On a private device you can select **Remember this key in this browser** and save. The key stays in this browser profile’s IndexedDB. Scripts on the same origin can read it. Leave this off on shared devices.

Uncheck **Remember** and save to keep using the key only until reload. To stop using it immediately, select **Remove this key when saving** and save. Backups and recovery copies always exclude the OpenAlex key. Restoring a desk clears it.

**Funding and events.** In **Settings → Digest sections**, enable either section and enter your career stage, institution type, country and applicant role. Matching runs locally. Topic searches contact PubMed and OpenAlex. OpenAlex also receives the names you follow. US funding searches send topics to Grants.gov and the NIH Guide. Verify dates and eligibility on the official page before applying. An event can have separate submission and registration deadlines. **Interested** tracks the next stated date. **Mark known** hides the opportunity from future digests.

**Source coverage.** If a source has a problem, choose **See source coverage** below the digest. Limited results can mean a search failed, a detail was unreadable or a page limit was reached. An earlier copy means the service used data from a previous refresh. Reader skips a dated public copy once it is more than 48 hours old. A source that returned no items did answer. If research coverage is too low, the brew stops and the previous digest stays available.

**Optional summaries.** Reader starts with local extracts. To use Claude Code or Codex, [connect Reader from the desktop app](desktop-app.md#connect-reader) and select a method. For scheduled morning digests or one-click Zotero saving, use the desktop app.

### Take your interests and reading list with you

In Reader, save any edits in **Settings**. Open **More → Backup & transfer → Interests & saved items** or **Saved → Export**.

| What you want to do | Choose |
| --- | --- |
| Paste your interests into a notebook or another research tool | **Research interests → Markdown** |
| Reuse topics, priorities, aliases, example papers and other preferences in software | **Research interests → JSON** |
| Import citations into Zotero or another reference manager | **Saved reading → RIS** for all saved research papers |
| Keep titles, authors, links and abstracts for all bookmarked items | **Saved reading → JSON** |

These files use your saved data across all pages, even when a search is active. They leave out your name, bio, ratings, account credentials and reading history. Check personal text in your topic descriptions before sharing. Downloads happen in your browser.

Choose **Import JSON** in the same panel to bring either Reader JSON export back. You can also start with **Import interests or saved items** on the welcome screen.

- **Research interests** opens a draft in Settings. Review the topics, weights, aliases, authors, examples, context and downweighted topics. **Save interests** replaces these preferences and leaves your other settings and reading history in place. **Cancel import** discards the draft.
- **Saved reading** asks for confirmation, then merges bookmarks and skips duplicates. Existing ratings stay in place. Markdown and RIS are for other apps.
- To restore everything together, use **Download backup**, then **Restore backup**. This replaces the destination desk, including its settings, ratings and history. Credentials are excluded by default.

### Read while Reader brews

Keep the tab open. If you have a previous edition, choose **Read latest saved digest**. **View progress** takes you back to the running brew, where you can stop it. When the new digest is ready, choose **Open digest** whenever you want to switch.

To refine a broad interest, open **Settings → Edit → Other names & focus**. Other names can expand searches. **Topic focus** lets you describe the methods or questions that matter to you for local matching. Priorities guide ranking and do not guarantee equal numbers of papers.

**All topics** next to search shows how many picks in this edition have each primary topic. Some items have no primary topic. Combine a topic with **Sources** or search, then choose **All** to clear the filters.

Open **About this digest → Research by topic** to compare papers that passed the relevance filter with those shown. Each research paper counts toward its primary topic. New editions also list up to three sources with the most papers through that filter. **Latest source check** reports whether collection succeeded.

If a broad interest returns few useful papers, choose **Edit focus** beside that interest. Describe what you work on, for example “collective motion in active matter”. The **Soft matter** editor offers six optional examples when the focus is blank. Choose one, adjust the words, and save. Clear the focus to return to the topic name and any other names you kept.

**Topic focus** changes local matching for the next Brew, including which Funding and Events may be selected. **Other names** can send extra search terms to OpenAlex, PubMed and enabled funding sources. They can increase waiting time. Start with focus if the papers you want already appear in your sources.

Open **Explore** below the unfiltered sections for additional papers. For a missing topic, Reader can offer a link with topic words in the title or abstract. For topics already shown, Reader can offer one extra link across the edition when the title names the topic and the paper scores higher on topic fit than any paper selected for that topic. The full ranking also considers the source, publication type and your feedback.

Explore links stay outside the picks and ratings. A title or abstract match can be incidental. A paper trimmed only for reading mode still appears with the other qualified picks.

## Install the local app

### Mac or Linux: one line

1. Open **Terminal**. On a Mac, press Command + Space, type `Terminal`, and press Return.
2. Paste this line and press Return:

   ```bash
   curl -LsSf https://raw.githubusercontent.com/Antimonyleo/daily_digests/main/scripts/get.sh | sh
   ```

3. Text scrolls for about two minutes. When it says **DailyDigest is starting**,
   the app opens in your browser. Keep that window open while you read.

It installs into `DailyDigest` in your home folder, adds **DailyDigest** to
Applications (Mac) or your app menu (Linux), and never asks for your password.
Next time, open it from there. To remove it, delete that folder.

On Windows, or to choose the folder yourself, use the steps below.

### 1. Get DailyDigest

Either download the repository as a ZIP from GitHub and extract it, or clone it:

```bash
git clone https://github.com/Antimonyleo/daily_digests.git
cd daily_digests
```

### 2. Start it

Choose the instructions for your computer. The first launch installs the free
`uv` Python toolchain, installs DailyDigest, and opens your browser.

**Windows 10/11**

Double-click `DailyDigest-Windows.bat`, or run this in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

**macOS**

Double-click `scripts/DailyDigest.command`. If macOS blocks it, right-click it,
choose **Open**, and confirm. You can also use Terminal:

```bash
bash scripts/install.sh
```

**Linux**

```bash
bash scripts/install.sh
```

The first start can take several minutes because dependencies and the default
embedding model are downloaded once. Later starts reuse them.

### 3. Complete setup in the browser

The app opens <http://127.0.0.1:8765>. On the setup page:

1. Add 1–10 specific interests, for example:

   ```text
   colloidal self-assembly
   DNA nanotechnology
   gene and RNA therapeutics
   ```

   Topics start with equal priority. Open **Set topic priorities (optional)**
   only if you want to change their shares; custom percentages must total 100%.
   Priorities guide recommendations rather than guarantee digest slots.
   Editing a topic in Setup can send its wording to PubMed for spelling suggestions.
   In **Examples & background**, enter a paper title, a short description, or a DOI.
   DailyDigest looks up DOIs in your local archive and asks for a title if it cannot find one.
2. Keep **Extractive** selected for the easiest free setup. Expand the summary
   settings only when you want to change how summaries are made.
3. Choose whether to include Funding & Opportunities, Events & Calls, Industry,
   AI tools & methods, Clinical & Regulatory, and World news. Research is always
   included.
4. If Funding or Events is enabled, provide your career stage, institution type,
   country, and applicant role. DailyDigest reuses your weighted research
   interests for topical matching; optional preferences cover opportunity type,
   event format and region, and preparation time. Structured fields reject only
   clearly incompatible calls. Unknown eligibility is shown as “needs
   verification,” never as confirmed eligibility.

5. Select **Brew** on first setup. Later edits use **Save changes**.
6. Choose how much you feel like reading today: **Full** keeps every
   qualified pick up to your section limits, **Standard** keeps the best 15, and
   **Short** keeps up to 5 research picks. Both **Standard** and **Short** keep the
   best pick from each other enabled section, so no section you switched on
   disappears. Funding and events are never trimmed by the reading mode — a call
   you skip today may have closed by the time you next pick **Full**. This
   changes only the final serving size; every enabled source is still scanned
   and filtered. When qualified picks are trimmed only by the serving size, the
   digest lists them under “more qualified picks didn’t fit today’s reading
   mode” — open the list to read them now, or press **Save all for tomorrow**
   to give them one more ranking pass against the next brew’s fresh papers.

Keep the launcher or terminal window open while using DailyDigest. Press
`Ctrl+C` in that window to stop the server.

Settings records the browser's local timezone so digest dates and schedules
follow the reader on every installation. The greeting itself is
also calculated in the browser and updates immediately for local time.

## Everyday use

| System | Start DailyDigest |
| --- | --- |
| Windows | Double-click `DailyDigest-Windows.bat`, or run `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1` |
| macOS | Double-click `scripts/DailyDigest.command`, or run `bash scripts/start.sh` |
| Linux | Run `bash scripts/start.sh` |

Then open <http://127.0.0.1:8765>. Use **Settings** in the app to change your
interests, weights, digest sections, summarizer, or item counts. Vote on items
as you read; positive and negative feedback both improve later ranking.

The digest starts with an estimated reading time and its main topics. Each
section opens to a compact list of picks; expand an item’s **Details** only when
you want its recommendation explanation and caveat. Use **Save for later** on
any item, then open **Saved reading** to search your personal archive. Saved
items are kept when old unsaved feed items are cleaned up. Use the date picker
at the top of the digest to reopen any retained edition. It’s labeled **Choose
digest date** for screen readers.

You can paste a paper’s DOI or its doi.org link into the digest search or
**Saved reading**. Saved also searches titles, authors, abstracts, and summaries.
Open a paper’s details to reread its stored abstract. Some journal feeds (Science,
NEJM, Nature and others) leave the abstract out; DailyDigest then looks the DOI
up in OpenAlex, Crossref and Europe PMC and, if none has it, reads the paper’s
page on the publisher’s site once, using the abstract only when the page marks
itself as a research paper. Details name where a filled abstract came from. When
no abstract can be found, Details say why: for example that the publisher’s site
blocks automated access (Science, NEJM, PNAS, ACS and Wiley journals do) and the
indexes don’t have it yet. DailyDigest never works around a site that refuses.
Corrections, issue front matter and news pieces have no abstract and are not
looked up. In the desktop app this needs **Look up paper details online**.
When the source lists a separate open copy, the card links to it. Removing a paper from a filtered
search removes its saved versions together. **Undo** restores each version with
its original saved date and place in the library.

You can rate a saved paper or add reasons later. **Clear rating** removes the current preference and its
reasons while keeping the item saved. In the digest’s **Unrated** filter, a newly rated card
stays visible until you press **Done**, so you can finish optional reasons;
unfinished feedback also survives a reload in the same browser tab. **Hmmm**
is a mild negative preference. **Not for me** is a stronger one.

Research versions share a fourteen-day cooldown from their last digest
appearance. An explicit publication link or a distinctive unchanged title
matches a preprint to its journal version; the version-title fallback checks
author agreement. One brew keeps one representative, and a same-day rebrew can upgrade
to the journal version. A journal publication months later remains eligible.
Changed titles without publication links can still escape this check.

If brew status disconnects, use **Reconnect** to observe the same run or
**Read latest saved digest** to keep reading. Starting a new brew is a separate
action. **Stop before publishing** requests cancellation at the next safe
stage boundary; a running fetch or encoder call finishes first. Stage timings
and summary-cache/provider counts are recorded locally. Optional HTTP summaries
have an aggregate scheduling budget and stop after repeated failures, falling
back to local summaries; HTTP inactivity timeouts are not an absolute wall-time
deadline. Settings changes wait until brewing or ranking work finishes.

For explicit local backups and a recovery rehearsal that preserves saved items,
ratings and retained history, see [Local backup and recovery](local-recovery.md).

Funding calls and events stay open for weeks, so DailyDigest treats them as a
standing shortlist and may re-show an active, relevant item while its deadline
remains actionable. When you have seen enough of a call, press **Mark known**
and it will not appear in any future digest. Nothing sets that flag automatically
— press it again to undo. To keep track of a call, fellowship, award or event,
press **Interested**: its deadline (or an event's start date, when no deadline is
stated) then appears under **Coming deadlines** on every digest, with the time
left, and in **Tracked deadlines** on the Saved page, until you stop tracking it.
Only that click tracks an item, and tracked items are kept through retention
pruning.

After each successful brew, DailyDigest removes expired digest history, old
HTML previews, and unreferenced feed items according to `RETENTION_DAYS`
(30 days by default). Voted items, saved items, items marked known, and
anything still referenced by a retained digest are preserved. Embeddings stay on disk rather than in memory;
only the active model is loaded during a compute job and released afterward.

Open **Display** on any page to switch **Night theme** on or off. On the
digest page, **Compact view** condenses the overview, filters, section headers,
recommendation metadata, and feedback controls so substantially more entries fit
on screen while keeping titles readable. **Show Pip** lets you hide or restore
the companion. These choices are remembered by that browser. The Display menu
appears in the lower-right corner on larger screens and near the end of the page
on smaller screens. Press Escape to close it and return focus to its button.
Browsers that support local progressive-web-app installation also show
**Add to desktop** inside Display. This creates an
app-like shortcut and standalone window; it does not install or start the
DailyDigest server. The server still needs to be running because private digest
pages are deliberately not stored in the browser's offline cache.

Pip, the tea-cup companion, serves a rotating daily deck of science facts
and lab jokes. On wide desktops Pip sits in the lower-left margin; on smaller
screens the tea break follows the digest, keeping the recommendations close to
the top. Select the leaf floating above Pip
to drop it into the cup and hear another note, up to ten leaves per daily digest.
After the tenth leaf, Pip calls the tea break finished. On wide screens Pip can
be dragged, moved through preset positions, or adjusted
with the arrow keys; the browser remembers the position. On mouse-equipped
devices Pip also reacts subtly to the pointer. Pip blinks once on arrival and
gives a small hop when you successfully save or rate an item while it is visible.
Its brief animations respect the operating system's reduced-motion preference.
The current note and leaf count are restored together after a refresh.

The **Unrated** filter shows picks that have not received feedback; it does not
track whether you opened their links. Touch devices use larger rating and save
controls, including in Compact view. Keyboard readers can use **Skip to
recommendations** to move past the header.

A slim green-to-gold bar at the top of the window tracks reading position through
the digest itself. It reaches the end when the bottom of the recommendation card
enters the reading area, independent of the setup and diagnostic panels around it.
It updates when you expand sections, filter picks, or change the display density.

Each paper's **More** menu (and each saved paper) can send it to Zotero. In the
desktop app, **Save to Zotero** adds it to the collection selected in Zotero,
with title, authors, journal, date, DOI and abstract; Zotero must be open. On
the website, **Download for Zotero** gives an `.ris` file that Zotero imports
when you open it. No PDF is downloaded either way.

Funding and event cards show the official source, current status, deadline,
available amount when stated, location/date for events, and a conservative
eligibility assessment. Use **Add to calendar** to download a standard `.ics`
file for the deadline or event. Funding & Opportunities lists research grants
from official sources chosen by the country you enter in setup: Grants.gov and
the NIH Guide for the US; EU Funding & Tenders (Horizon Europe, ERC, EIC) for
the EU and associated countries, including the UK and Switzerland; and national
funders such as UKRI and SNSF. Events & Calls lists conferences, workshops and
courses (EMBL, EMBO, Keystone, Cold Spring Harbor, ISSCR, FEBS, FASEB,
Engineering Conferences International, the Biophysical Society (local
installs only: its terms forbid public re-posting) and others,
plus hand-checked flagship meetings from organisers that block automated
access, such as Gordon Research Conferences, MRS, ACS and RSC), and fellowship and award calls for your country alongside schemes open
to any country, such as MSCA Postdoctoral Fellowships, HFSP and EMBO. With only
Funding switched on, fellowships stay there. A recurring scheme without an
officially stated deadline says so. These sections are discovery aids: always
read the linked official call before spending time on an application.

### Updating DailyDigest

You don't need to download anything again or use a terminal to update.

- **Website (including the installed app):** the site loads its latest version
  each time you open it. If a new version comes out while it is open, a notice
  says what changed; select **Update now**. Updating waits until a running brew
  finishes, and asks you to save unsaved Settings first. Public source data refreshes
  every eight hours without showing a software update notice.
- **On your computer (ZIP download or Git copy):** while DailyDigest is open, it
  checks twice a day for a newer version. A notice at the top of the page lists
  what changed; select **Update now**. DailyDigest downloads the new version,
  installs it, restarts and reloads the page, usually within a minute or two.
  Your `data/` folder (digests, ratings, profile) and `.env` settings are never
  changed. Before anything is replaced, a copy of your database and profile
  files is added in `data/update-backups/<time>`, beside the rest of your private
  data; replaced or removed program files are saved in `.update-backups/`. The
  last three completed copies are kept. If installation fails, DailyDigest
  tries to restore the previous version. If restoration fails, brewing stays
  paused in the running app. Keep the recovery folder shown in the notice.
  Restore the previous files and dependencies before restarting.
  Program files a new release no longer ships are removed. If you edited a program file, such as
  `config/sources.yaml`, the update replaces it, keeps your copy in the backup
  and says so after restarting. A Git copy updates only when its files have not
  been edited; otherwise the notice explains how to update by hand. The check
  downloads one public file from
  GitHub and sends nothing about you; set `CHECK_FOR_UPDATES=false` in `.env`
  to turn it off.
- **Docker:** the notice appears, but a container cannot rebuild itself. Download
  the new version into the same folder (or `git pull`), then run
  `docker compose -f experiments/docker/docker-compose.yml up --build -d`. Your `data/` folder is kept.

Copies installed before this feature need one manual update (download the ZIP
again into the same folder, or `git pull`) to get the update notice. The data
copy and the removal of dropped files start with the update after 2026.10.28.

**Your own sources.** To add a feed, change a source or switch one off, put it in
`data/sources.local.yaml` rather than editing `config/sources.yaml`; updates
never touch `data/`, and backups include it. Use the same layout as
`config/sources.yaml`. An entry with the name of a built-in source changes only
the fields you give, and `enabled: false` switches it off:

```yaml
research:
  - name: Our lab blog
    kind: rss
    url: https://example.org/feed.xml
events:
  - name: Biophysical Society Meetings
    enabled: false
```

**Display choices.** Theme, Compact view and Pip are remembered in this browser
and in `data/ui_prefs.json`, so a restored backup or another browser starts the
same way.

## Accounts, subscriptions, and optional services

The default browser experience needs no login after the software is downloaded.

| Feature | Account or subscription | Alternative |
| --- | --- | --- |
| Research/news collection and recommendation | None | Included |
| Default extractive summaries | None | Included and recommended for first use |
| Richer AI summaries | OpenAI-compatible API, Anthropic API, or a signed-in Claude Code/Codex CLI | Keep Extractive, or run a local [Ollama](https://docs.ollama.com/api/openai-compatibility) model |
| Installation | Free `uv` toolchain; Git only if cloning | Download the repository ZIP |

DailyDigest does **not** require Claude, Codex, ChatGPT, or another AI service.
Extractive summaries remain the private, free default. If Claude Code or Codex
is already installed and signed in, Settings can use that local login for
summaries; DailyDigest disables agent tools, uses an isolated temporary working
directory, and falls back to Extractive if the command fails.

If you choose an online model, you need developer API access from that provider:

- OpenAI API billing is separate from ChatGPT subscriptions. Configure an API
  key, base URL, and model in Settings. See the official
  [OpenAI billing explanation](https://help.openai.com/en/articles/8156019-how-can-i-move-my-chatgpt-subscription-to-the-api).
- Anthropic's native API option uses a Console API key and separate API billing.
  Alternatively, the Claude Code option uses a locally installed, signed-in
  `claude` command; Claude Code supports eligible Claude plans as documented in
  its [setup guide](https://code.claude.com/docs/en/getting-started).
- The Codex option uses a locally installed, signed-in `codex` command. Codex
  supports ChatGPT subscription login or API-key login; see the official
  [authentication guide](https://developers.openai.com/codex/auth/).
- Ollama is the simplest no-subscription option for richer local summaries. Use
  base URL `http://localhost:11434/v1`, API key `ollama` (required by the client
  but ignored by Ollama), and the name of a model you already pulled.

Docker is no longer a supported route (it cannot update itself); its frozen
files and instructions are in [`experiments/docker/`](../experiments/docker/README.md).

## Command-line use

The browser is the recommended interface, but the same installation includes a
CLI. Run these commands from the repository directory:

```bash
uv run dd brew                 # brew safely to a local HTML preview
uv run dd brew --backfill 7    # include the last seven days
uv run dd start                # start the browser app
uv run dd ingest               # fetch sources only
uv run dd rank                 # inspect the current ranking
uv run dd --help               # list every command
```

Local preview files are written under `data/`. The CLI uses the same interests,
votes, database, and settings as the browser app.

### Checking ranking quality

Normal brewing requires research papers to clear the reader's topic floor
independently of journal prestige. Quality evidence still orders eligible work.
Longer abstracts are retained and profile-driven OpenAlex searches include
preprints. Add aliases and describe useful papers in each interest's search
details to clarify ambiguous terms; no model guarantees literature coverage or
verifies scientific validity.

Every new brew captures the complete local candidate pool, rejected stages,
scores, source classifications, profile, selection settings, source diagnostics,
and final display order in a compressed local run record. Rebrewing the same day
keeps both records. Feedback changes also append timestamped events; older votes
remain available but are not presented as reconstructed historical events.
Run records expire with their digest's retention policy. Profiles and article
metadata in these records are private data, like the rest of `data/`.

```bash
uv run dd eval-ranking --section research --k 11 --json
uv run dd ranking-runs --limit 10
uv run dd replay-run RUN_ID
uv run dd replay-run RUN_ID --outcome-as-of 2026-10-15T00:00:00Z
```

`eval-ranking` uses displayed order and current latest feedback. It reports
judged coverage and precision bounds; unrated papers remain unknown. It cannot
establish how an older algorithm would have performed. `replay-run` independently
runs the real source caps, relevance floor, final-score cutoff, and
reading-mode rules against frozen inputs. It must match the recorded slate.
This verifies selection; it does not re-fetch sources, recompute embeddings, or
reconstruct earlier eligibility decisions. Feedback metrics require an explicit
outcome cutoff and use only recorded feedback events.

The October 2026 changes correct tied preference fusion, preserve quality
confidence through citation enrichment, distribute OpenAlex's fixed retrieval
budget across core interests before context, and prevent profile-driven PubMed
queries from independently admitting every clinical trial. Diagnostics distinguish
valid empty results, failures, and capped retrieval. These are correctness fixes;
improved personal relevance still needs measurement.

The follow-up quality review also replaced substring journal matching with
explicit identities, preserved known publication-type/retraction exclusions
through ingestion, deduplication and reingestion, and kept quality gates active
on sparse days.
Negative-interest weights scale the excess negative match after comparing it
with topic relevance. Venue prestige remains a source-level heuristic: neither
a prestigious journal nor a passing replay proves that a paper fits your work.
Supplied challenger slates that cannot be reproduced from their declared inputs
are explicitly unverified in evaluation reports.

Source diversity counts exact journal aliases together, including abbreviated
and full International Edition names. New run captures freeze this identity;
older captures without it retain their original feed-name caps during replay.
Configured preprint adapters and explicit preprint metadata cannot receive
published-journal protection. Metadata-only Ahead-of-Print placeholders do not
receive contribution scores. Populated seed papers, interest weights, and facet
weights bind local contribution artifacts to the reader profile; older artifacts
for weighted or seeded profiles require explicit revalidation and re-export.

A DOI enables metadata lookup; its presence does not establish article quality
or research relevance. When optional publication lookup is enabled, raw topic
scores bound the lookup batch, and the evidence is resolved before quality
scoring and preference fusion, without another embedding pass. Novelty keywords
retain a small bonus but cannot waive the low-impact penalty. RSS ingest
preserves explicit DOI fields/links and date provenance.

The contribution follow-up adds a small local text-evidence signal in
`rank/contribution.py`. It distinguishes stated engineering/method contributions
from natural mechanisms, applications and reviews, and records supporting
abstract passages. It is a heuristic, with neutral results when evidence is
missing. It never reorders research: on the inspected October snapshot an
ordering nudge from it did not improve the selected slate, so that option was
removed. Local summaries use the same evidence to explain contributions and context.

The October–December ranking experiments (the cross-encoder topic check, the
learned contribution reranker and the blinded reader-study tools) are frozen in
[`experiments/ranking/`](../experiments/ranking/README.md). They are not packaged,
deployed or tested; normal ranking never used them by default.

`rank/contribution_claims.py` retains exact author statements and their stated
task/object for inspection; introducing a method does not imply core relevance.
`rank/article_evidence.py` separately records quoted validation, data/code
availability, and limitations from supplied text. Selected research shows this
evidence in Details, and summaries can use the same bounded article text.
These are unverified author claims. Unknown evidence remains unknown and does
not change article scores. Full text can be supplied explicitly to the evidence
helper; the digest does not retrieve it automatically. Facet changes also
invalidate cached personalized summaries.

arXiv's explicit publication DOI and journal reference are retained as metadata.
The DOI connects renamed preprint/journal versions for deduplication and the
14-day reading cooldown. A journal reference does not promote the preprint's
venue or refresh its original submission date; no DOI is inferred from citations.

Counterfactual declarations contain a slate and, when scores/order change, its
modified snapshot; article/source evidence and original candidate restrictions
must match. Reuse `rerank_snapshot_contributions()` to generate the contribution
ordering experiment.

Feedback reasons now distinguish contextual or low-quality content from practical
rejections. Already-known, duplicate, timing, access and article-quality reasons
alone do not teach semantic dislike; mixed off-topic/contextual reasons still do.
Duplicate and article-quality reasons affect the specific item rather than its
publisher. Existing incompatible learned profile/LR artifacts are preserved and
ignored until normal feedback/training builds compatible versions; no data
migration is required.

Experimental canonical/additive profile anchors, bounded learned-profile
blending, and alternative fusion weights are available through offline helpers.
They are not new serving defaults. The evaluation sequence is:

1. Verify snapshot selection parity and source coverage on retained runs.
2. Compare a small predeclared set of challengers on identical pools and reading
   budgets. Keep explicit dislikes, quality gates, and opportunity eligibility.
3. Blindly judge the union of baseline and challenger picks plus a sampled set
   of rejected candidates. Track useful papers at actual slate size and top five,
   must-read recovery, strong rejections, topic coverage, and unknown-label bounds.
4. Review paired results by day and reading mode at a predeclared endpoint. A
   provisional target is one additional useful research paper per ordinary digest
   with a positive paired interval and no must-read or strong-rejection regression.
   Twenty days or 150 judgments are collection milestones, not guarantees of power.
5. Promote one challenger only after that evidence, keep its configuration
   reversible, and collect a fresh holdout before tuning again.


## Troubleshooting

- **The site cannot be reached:** keep the launcher window open and confirm it
  says `Uvicorn running on http://127.0.0.1:8765`. Then reopen that address.
- **Port 8765 is already in use:** stop the older DailyDigest process, or run
  `./scripts/start.sh` with a different `PORT` on macOS/Linux. On Windows use
  `.\scripts\start.ps1 -Port 8766`.
- **The first brew is slow:** the embedding model and article data are being
  downloaded. Later runs use the SQLite embedding cache. Local embedding uses
  bounded batches and four CPU threads by default; advanced users can lower
  `EMBED_BATCH_SIZE` or `EMBED_THREADS` in `.env` on a small computer.
- **A brew reports degraded research coverage:** DailyDigest received too few
  distinct papers or only one research-provider family. It deliberately keeps
  the existing digest instead of publishing a misleading partial result. Check
  your connection and source health, then retry. Redundant OpenAlex, PubMed,
  preprint, and journal channels mean one failed feed normally does not stop a
  brew.
- **No funding or events appear:** confirm the section is enabled and complete
  its profile in Settings. A successful zero-result scan is reported separately
  from a provider failure: it means no official record passed status, deadline,
  eligibility, and topic checks. DailyDigest does not pad it with unrelated or
  closed calls. If every configured provider for an enabled funding or events
  section fails, the brew stops and keeps the existing digest.
- **An API key does not work:** a chat subscription is not necessarily API
  access. Use Extractive mode while checking the provider's API account.

For a new reader on the same computer, stop DailyDigest and move or back up the
whole `data/` directory so profiles, votes, and history are not mixed.

## Local topic verification

Normal brewing requires research papers to clear the reader's topic floor
independently of journal prestige. Quality evidence still orders eligible work.
Longer abstracts are retained and profile-driven OpenAlex searches include
preprints. Add aliases and describe useful papers in each interest's search
details to clarify ambiguous terms; no model guarantees literature coverage or
verifies scientific validity.

For contributor checks, release notes, and curated-source maintenance, see the [developer guide](development.md).
