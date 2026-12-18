# The desktop app and the website

The website runs inside your browser. A web page can’t run programs on your
computer or brew after you close it. The free desktop app (the local app) can.
You don’t need it to read, brew, rate or save on the website.

| You want | Website alone | Desktop app |
|---|---|---|
| Brew, read, rate, save | Yes | Yes |
| Summaries written by your signed-in Claude Code or Codex | No | Yes, and the website can use it too once connected |
| A digest ready every morning with DailyDigest closed | No | Yes (Settings → Morning digest) |
| Back up to a folder | Link a backup file in a supported browser, or download a copy | Settings → Backups keeps the latest 10 copies |
| Add a paper to Zotero | Download an RIS file and open it | One click, with Zotero open (More → Save to Zotero) |

Install it with one line; see [Install the local app](user-guide.md#install-the-local-app).

## Connect the website

1. Start the desktop app.
2. In its **Settings → Website**, press **Connect the website**. The website opens
   and connects by itself, and the private key is removed from the address bar.
   An **App connected** button appears in the website’s top bar.
3. In the website’s **Settings**, choose Claude or Codex as the summary provider.
   Brewing on the website now asks the desktop app for those summaries.

Only the website’s exact address and this app’s private key can use the
connection, and the app listens on your own computer only (`127.0.0.1`). Chrome
may ask to allow **local network access** for the site; allow it, or the
connection fails with “Failed to fetch”.

**More → Desktop app** on the website shows the connection. **Disconnect** forgets it.

## Connect Reader

If you use [Reader](https://antimonyleo.github.io/daily_digests/reader/), choose **Settings → Website → Connect Reader** in the desktop app. **Connect the website** opens the original site. If the Reader button is missing, update the desktop app first.

In Reader, go to **Settings → Summaries**, select a method labelled **via desktop app** and save. Pairing alone leaves local summaries enabled. Keep the app open while brewing. Only the selected articles and a short profile are sent for summaries. Reader can reuse a successful summary for the same article, profile and method. Check **About this digest** for the method used and any fallback to local extracts.

Sign in to Claude Code or Codex on the computer running the app. The menu shows installed commands even when you’re signed out. Each command uses its own default model unless you configured a model for that method in the desktop app.

DailyDigest sends Codex up to six new articles per request. After the first successful batch, the desktop app can run two batches at a time. An 18-article digest with no cached summaries uses three requests. If one batch fails, the other summaries remain available.

Some browsers block connections from the website to a local app. If you see “Could not reach the desktop app”, open the desktop app’s Settings in Chrome, Edge or Firefox on the same computer and select **Connect Reader** again. A failed link is cleared so it won’t retry on every reload. You can also keep using local summaries in your current browser. Download a backup before switching browsers.

Connecting does not synchronize your reading desks. Use **More → Desktop app → Disconnect** in Reader to remove the connection.

## Bring the website’s reading desk to the app

Topics, papers and ratings can move from the website to the app in one step:

- On a fresh app, the first page offers **Bring it here**. Or use
  **Settings → Website → Bring the website’s reading desk here**.
- Or, on a connected website, **More → Desktop app → Bring this reading desk to the app**.

The website asks once, then the app restarts with that desk. This **replaces** the
app’s topics, papers and ratings. The app’s previous desk is kept in
`data/import-backups/<time>/`. Saved API keys are never sent; the app keeps its own
settings file. Moving a desk the other way is not offered: use the app directly
once you have it.

## Morning digest

**Settings → Morning digest** asks your operating system to brew at the chosen
hour, even when DailyDigest is closed (launchd on macOS, a systemd user timer on
Linux, Task Scheduler on Windows). The computer must be on and awake at that hour.
Turning it off removes the job.

## Backups

**Settings → Backups** saves a zipped copy of the reading desk to a folder you
choose after every brew and keeps the newest 10. See [Local backup and recovery](local-recovery.md).

## Privacy

Summaries through Claude Code or Codex send the picked papers’ titles and
abstracts and a short interest profile to that provider through your own login.
The private key stays in the app’s `data/` folder and in the website you connected.

## Troubleshooting

| What you see | Likely cause and fix |
|---|---|
| “Failed to fetch” when connecting | Allow local network access for the site (lock icon → Site settings), and check the app is still running. |
| Connected, but no Claude or Codex choice | Check that the desktop app can find the command. Run `claude --version` or `codex --version` in a terminal. |
| Summaries look like the basic ones | The provider failed and DailyDigest fell back to its own summary. Check your sign-in with `claude auth status` or `codex login status`, then check your plan’s usage limit. |

Not yet tested on a real Mac or Windows computer: the installer and the morning digest.
