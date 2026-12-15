// Pure UI logic of the reader pages, the brew worker and the demo services.
// Run: node --test reader/app.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  esc, safeUrl, greetingPhrase, recordVisit, createRatingQueue, parseRoute, routeHash, dateLabel, digestOptionLabel,
  doiFromQuery, itemMatches, percentages, commitPriority, weightsAfterAdd, priorityTotal, parseTopicDraft,
  backupReminderDue, sourceMix, usefulnessLine, learningMessage, renderItem, renderSavedCard, sectionTitle, canHaveReasons,
} from "./app.mjs";
import { runBrew, loadDemoFeed, withSections } from "./worker.mjs";
import { createDemoServices } from "./demo-services.mjs";
import { SERVICE_METHODS, checkServices, connectServices } from "./services.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/digest-golden.json", import.meta.url)));
const fileFetcher = async (url) => {
  const body = readFileSync(new URL(url));
  return { ok: true, status: 200, json: async () => JSON.parse(body) };
};

test("escaping and links", () => {
  assert.equal(esc(`<script>"x"&'y'</script>`), "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;");
  assert.equal(safeUrl("javascript:alert(1)"), "#");
  assert.equal(safeUrl("https://example.org/a"), "https://example.org/a");
});

test("greeting follows the time of day, then reading habits", () => {
  assert.equal(greetingPhrase({ hour: 4 }), "You’re up early");
  assert.equal(greetingPhrase({ hour: 9 }), "Good morning");
  assert.equal(greetingPhrase({ hour: 13 }), "Good afternoon");
  assert.equal(greetingPhrase({ hour: 20 }), "Good evening");
  assert.equal(greetingPhrase({ hour: 9, activeMs: 11 * 60000 }), "Enjoying the deep dive");
  assert.equal(greetingPhrase({ hour: 9, activeMs: 26 * 60000 }), "Time for another cup");
  assert.equal(greetingPhrase({ hour: 9, returnGap: 8 * 86400000 }), "Lovely to see you again");
  assert.equal(greetingPhrase({ hour: 9, todayVisits: 3 }), "Back for another discovery");
  assert.equal(greetingPhrase({ hour: 9, todayVisits: 4 }), "Good to see you again");
});

test("refreshes within half an hour are one visit", () => {
  const t = new Date(2026, 11, 14, 9).getTime();
  let h = recordVisit({}, t);
  h = recordVisit(h, t + 60000);
  assert.equal(h.todayVisits, 1);
  h = recordVisit(h, t + 31 * 60000);
  assert.equal(h.todayVisits, 2);
});

test("rating queue: only the latest intent shows, a failure restores the last confirmed grade", async () => {
  const shown = [];
  let fail = false;
  const rate = createRatingQueue({ initial: null, send: async (g) => { if (fail) throw new Error("no"); return g; },
    select: (g) => shown.push(g), success: () => {}, failure: () => shown.push("failed") });
  await Promise.all([rate(100), rate(40)]);
  assert.deepEqual(shown, [100, 40]);
  fail = true;
  await rate(10);
  assert.deepEqual(shown.slice(-3), [10, 40, "failed"]);
});

test("routes", () => {
  assert.deepEqual(parseRoute(""), { page: "digest", id: null, params: {} });
  assert.deepEqual(parseRoute("#/digest/2026-12-13?q=rna"), { page: "digest", id: "2026-12-13", params: { q: "rna" } });
  assert.equal(parseRoute("#/saved?page=2").params.page, "2");
  assert.equal(parseRoute("#/nowhere").page, "missing");
  assert.equal(routeHash("digest", { id: "2026-12-13", params: { q: "a b", topic: "" } }), "#/digest/2026-12-13?q=a+b");
  assert.equal(routeHash("saved", { params: { q: "x", page: 2 } }), "#/saved?q=x&page=2");
});

test("date labels match the old picker", () => {
  assert.equal(digestOptionLabel("2026-12-14", "2026-12-14"), "Dec 14 · Today");
  assert.equal(digestOptionLabel("2026-12-13", "2026-12-14"), "Dec 13");
  assert.equal(dateLabel("2025-12-31", "2026-01-02"), "Dec 31, 2025");
});

test("DOI search accepts every form the old search did", () => {
  for (const q of ["10.1234/AbC.5", "doi:10.1234/abc.5", "https://doi.org/10.1234/abc.5", "dx.doi.org/10.1234/abc.5.",
    "https%3A%2F%2Fdoi.org%2F10.1234%2Fabc.5"]) assert.equal(doiFromQuery(q), "10.1234/abc.5", q);
  assert.equal(doiFromQuery("lipid nanoparticles"), null);
});

test("filters: text, DOI, topic, source groups, top picks and unrated", () => {
  const a = { key: "a", title: "Lipid delivery", doi: "10.1234/x", topic: "RNA", sourceBucket: "published_journal", topPick: true, grade: null };
  const b = { key: "b", title: "Origami", topic: "DNA", sourceBucket: "arxiv_cs", topPick: false, grade: 70 };
  assert.ok(itemMatches(a, { q: "lipid" }) && !itemMatches(b, { q: "lipid" }));
  assert.ok(itemMatches(a, { q: "doi:10.1234/x" }) && !itemMatches(b, { q: "10.1234/x" }));
  assert.ok(!itemMatches(a, { topic: "DNA" }));
  assert.ok(itemMatches(b, { source: "ai-cs" }) && itemMatches(b, { source: "preprints" }) && !itemMatches(a, { source: "preprints" }));
  assert.ok(itemMatches(a, { source: "published,preprints" }));
  assert.ok(!itemMatches(b, { status: "priority" }));
  // A rated card stays in Unrated until Done rating.
  assert.ok(itemMatches(b, { status: "unreviewed" }));
  assert.ok(!itemMatches(b, { status: "unreviewed" }, { doneKeys: new Set(["b"]) }));
});

test("topic priorities behave as in verify-settings-priorities", () => {
  assert.deepEqual(weightsAfterAdd([90, 10], true), [89, 10, 1]);
  assert.deepEqual(weightsAfterAdd([50, 50], false), [34, 33, 33]);
  assert.deepEqual(percentages([1, 1, 1, 1]), [25, 25, 25, 25]);
  assert.deepEqual(commitPriority([50, 25, 25], 1, 20), [53, 20, 27]);
  assert.equal(commitPriority([50, 50], 0, 0), null);
  assert.equal(commitPriority([100], 0, 90), null);
  assert.deepEqual(percentages([3, 1]), [75, 25]);
  assert.equal(priorityTotal([25, 50]).text, "Total: 75% · 25% left to assign");
  assert.equal(priorityTotal([100, 11]).text, "Total: 111% · 11% over");
  assert.equal(priorityTotal([60, 40]).text, "");
});

test("the startup topic draft", () => {
  assert.deepEqual(parseTopicDraft("RNA delivery\n\n DNA origami "), { ok: true, topics: ["RNA delivery", "DNA origami"] });
  assert.equal(parseTopicDraft("a | 3").ok, false);
  assert.equal(parseTopicDraft(Array.from({ length: 11 }, (_, i) => `t${i}`).join("\n")).ok, false);
});

test("backup reminder: 7 days, 3 when storage is unprotected and no file can be linked, Later snoozes a day", () => {
  const day = 86400000, now = 100 * day;
  assert.ok(!backupReminderDue({ firstOpenAt: now - 6 * day, now, persisted: true, canLinkFile: false }));
  assert.ok(backupReminderDue({ firstOpenAt: now - 7 * day, now, persisted: true }));
  assert.ok(backupReminderDue({ lastExportAt: now - 3 * day, now, persisted: false, canLinkFile: false }));
  assert.ok(!backupReminderDue({ lastExportAt: now - 9 * day, laterAt: now - day / 2, now, persisted: true }));
});

test("about-this-digest lines", () => {
  const items = [{ section: "research", venue: "Nature", grade: 100 }, { section: "research", venue: "Nature", grade: 10 },
    { section: "research", venue: "bioRxiv", grade: null }, { section: "world", venue: "Desk", grade: 70 }];
  assert.deepEqual(sourceMix(items)[0], { source: "Nature", n: 2, pct: "50.0" });
  assert.equal(usefulnessLine(items), "1 useful of 2 rated picks in this digest · 1 unrated.");
  assert.equal(usefulnessLine([]), "");
  assert.equal(learningMessage({ signed: 0, threshold: 30 }), "Rate a paper to help shape future digests.");
  assert.match(learningMessage({ signed: 29, threshold: 30 }), /1 more rating is needed for preference ranking\.$/);
  assert.equal(sectionTitle("ai"), "AI Tools & Methods");
  assert.ok(canHaveReasons(40) && canHaveReasons(10) && !canHaveReasons(70) && !canHaveReasons(null));
});

test("cards keep the old markup, wording and escaping", () => {
  const item = { key: "k<1>", label: "R1", section: "research", title: "<b>Bold</b> claim", url: "javascript:x", venue: "Nature",
    authors: "Ada Byron; Carl Gauss", publishedAt: "2026-12-13T00:00:00Z", abstract: "An abstract.", topic: "RNA",
    summary: { keyFinding: "Found it.", whyRead: "Useful.", caveat: "Small." }, grade: 40, reasons: ["low_quality"], saved: false };
  const html = renderItem(item, { todayId: "2026-12-14" });
  assert.ok(html.includes("&lt;b&gt;Bold&lt;/b&gt; claim") && !html.includes("<b>Bold"));
  assert.ok(html.includes('href="#"'));
  for (const s of ["Must read", "Relevant", "Hmmm", "Not for me", 'data-grade="100"', 'data-grade="10"', "Why? (optional)",
    "Background only", "Not new to me", "Too promotional", "Hard to access", "Clear rating", "Done rating", "Why this pick?",
    'class="summary-primary"', '<details class="item-details">', ">Details</summary>", "Key finding", "Copy for AI",
    "Copy summary", "Download for Zotero", '<span class="bookmark-label">Save</span>', "Relevance to you",
    "Hmmm and Not for me lower future recommendations. Reasons help distinguish topic fit from difficulty or access."]) {
    assert.ok(html.includes(s), s);
  }
  assert.match(html, /<details class="more-reasons" open>/); // its chip is active
  assert.match(html, /class="vote-btn neutral active" data-grade="40"/);
  assert.ok(!html.includes('class="reason-block" hidden'));
  const news = renderItem({ ...item, section: "world", grade: null, reasons: [], saved: true }, {});
  assert.ok(!news.includes("Download for Zotero") && news.includes('class="reason-block" hidden'));
  assert.ok(news.includes('aria-label="Remove from saved items"') && news.includes('<span class="bookmark-label">Saved</span>'));
  const card = renderSavedCard({ ...item, savedAt: new Date(2026, 11, 14, 12).getTime() });
  for (const s of ["Abstract and details", "Remove", "Undo", "Saved Dec 14, 2026", "Published"]) assert.ok(card.includes(s), s);
});

test("the worker's brew equals the golden first-visit digest", async () => {
  const steps = [];
  const scenario = golden.scenarios.find((s) => !s.history);
  const out = await runBrew({ source: "demo", base: new URL("./", import.meta.url).href, now: Date.parse(golden.now),
    digestId: golden.now.slice(0, 10), mode: "full", history: {} }, (stage) => steps.push(stage),
  { loadDemoFeed: (args) => loadDemoFeed({ ...args, fetcher: fileFetcher }) });
  assert.deepEqual(out.picks.map((p) => p.id), scenario.expected.picks);
  assert.deepEqual(steps, ["ingest", "dedupe", "rank", "summarize"]);
  assert.ok(out.picks.every((p) => !("vec" in p.item)));
  assert.ok(out.sources.length > 0 && out.sources.every((s) => s.ok));
});

test("Digest sections settings decide which sections are brewed and how many", async () => {
  const reader = { settings: { enabled: { research: true, industry: true, ai: true }, top: { research: 12, industry: 6 }, adaptive: true } };
  const next = withSections(reader, { industry: { on: false, max: 6 }, ai: { on: true, max: 2 } }, 5);
  assert.deepEqual([next.settings.enabled.research, next.settings.enabled.industry, next.settings.enabled.ai], [true, false, true]);
  assert.deepEqual([next.settings.top.research, next.settings.top.industry, next.settings.top.ai, next.settings.top.world], [5, 6, 2, 3]);
  assert.equal(next.settings.adaptive, true);
  assert.equal(reader.settings.enabled.industry, true); // not mutated
  const out = await runBrew({ source: "demo", base: new URL("./", import.meta.url).href, now: Date.parse(golden.now),
    digestId: golden.now.slice(0, 10), mode: "full", history: {}, sections: { industry: { on: false }, ai: { on: false },
      regulatory: { on: false }, world: { on: false } } }, () => {},
  { loadDemoFeed: (args) => loadDemoFeed({ ...args, fetcher: fileFetcher }) });
  assert.ok(out.picks.length > 0);
  assert.deepEqual([...new Set(out.picks.map((p) => p.item.section))], ["research"]);
});

test("a cancelled brew stops between steps", async () => {
  await assert.rejects(runBrew({ source: "demo", base: new URL("./", import.meta.url).href, now: 0, history: {} }, () => {},
    { loadDemoFeed: (args) => loadDemoFeed({ ...args, fetcher: fileFetcher }), cancelled: () => true }), { kind: "cancelled" });
});

// The demo services, with an in-memory store and an in-process "worker".
function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
function inlineWorker() {
  const listeners = [];
  return {
    addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); },
    postMessage: async (msg) => {
      if (msg.type !== "brew") return;
      const emit = (data) => listeners.forEach((fn) => fn({ data }));
      try {
        const result = await runBrew(msg.input, (stage, detail, fraction) => emit({ type: "progress", id: msg.id, stage, detail, fraction }),
          { loadDemoFeed: (args) => loadDemoFeed({ ...args, fetcher: fileFetcher }) });
        emit({ type: "done", id: msg.id, result });
      } catch (error) { emit({ type: "error", id: msg.id, kind: error.kind, message: error.message }); }
    },
    terminate: () => {},
  };
}

test("demo services implement the whole contract and round-trip a reader's day", async () => {
  let clock = Date.parse("2026-12-13T09:00:00Z");
  const storage = memoryStorage();
  const services = checkServices(createDemoServices({ storage, now: () => clock, makeWorker: inlineWorker }));
  assert.equal(SERVICE_METHODS.length, Object.keys(services).length);
  const first = await services.start();
  assert.equal(first.firstVisit, true);
  assert.equal(first.release.unseen, false); // the first visit records the release silently
  await assert.rejects(services.saveProfile({ topics: [] }), (e) => e.kind === "invalid" && /at least one/.test(e.message));
  await assert.rejects(services.saveProfile({ topics: [{ name: "a", priority: 60 }, { name: "b", priority: 30 }] }), /whole-number percentages totaling 100%/);
  await assert.rejects(services.saveProfile({ topics: [{ name: "a" }], summary: { backend: "api", baseUrl: "", model: "" } }),
    (e) => e.errors.map((x) => x.message).join("|") === "API backend requires a base URL.|API backend requires an API key.|API backend requires a model name.");
  await services.saveProfile({ name: "Ada", topics: [{ name: "RNA delivery", priority: 100 }], timeZone: "UTC" });
  const stages = [];
  const { digestId, count } = await services.brew({ mode: "usual", onProgress: (p) => stages.push(p.stage) });
  assert.equal(digestId, "2026-12-13");
  assert.ok(count > 0 && stages.includes("rank") && stages.at(-1) === "done");
  const digest = await services.getDigest(digestId);
  const [a, b] = digest.items;
  assert.equal(a.label, "R1");
  await assert.rejects(services.setReasons(a.key, ["off_topic"]), { kind: "invalid" });
  await services.rate(a.key, 40);
  assert.deepEqual((await services.setReasons(a.key, ["off_topic", "off_topic"])).reasons, ["off_topic"]);
  await services.setSaved(b.key, true);
  const saved = await services.listSaved({ query: b.title.split(" ")[1] });
  assert.equal(saved.total, 1);
  assert.equal((await services.listSaved({ query: "zzz-none" })).total, 0);
  const again = await services.getDigest(digestId);
  assert.equal(again.items[0].grade, 40);
  assert.deepEqual(again.items[0].reasons, ["off_topic"]);
  assert.equal((await services.feedbackStats()).bad, 1);
  // Text helpers.
  assert.match(await services.copyForAI([a], { scope: "item" }), /^Help me decide whether to read this paper in full\./);
  assert.match(await services.copyForAI([a, b], { scope: "section", sectionName: "Research", date: "Dec 13" }),
    /^Below are the 2 papers in the Research section of my DailyDigest \(Dec 13\)\./);
  const ris = await services.ris([a]);
  assert.match(ris.text, /^TY {2}- JOUR\r\nTI {2}- /);
  // The next day: a second digest, and the first is still there.
  clock += 86400000;
  await services.brew({ mode: "usual" });
  assert.deepEqual((await services.listDigests()).map((d) => d.id), ["2026-12-14", "2026-12-13"]);
  // Backup and restore replace, not merge.
  const { blob, filename } = await services.exportBackup({});
  assert.match(filename, /^dailydigest-backup-2026-12-14\.json$/);
  const fresh = createDemoServices({ storage: memoryStorage(), now: () => clock, makeWorker: inlineWorker });
  const { summary } = await fresh.restoreBackup({ text: () => blob.text() });
  assert.match(summary, /Restored 2 digests, 1 ratings and 1 saved papers/);
  assert.equal((await fresh.getProfile()).name, "Ada");
  await assert.rejects(fresh.restoreBackup({ text: async () => "{}" }), /not a DailyDigest backup/);
});

test("without ?demo the page gets an honest error, never demo data", async () => {
  await assert.rejects(connectServices({ search: "", hash: "#/" }), { kind: "unavailable" });
});

test("a card says why it was picked and where its topic's words appear, as the old site did", () => {
  const base = { key: "k1", label: "R1", section: "research", title: "T", url: "https://example.org/a", venue: "V",
    abstract: "Lattice proteins fold.", topic: "protein folding", interest: "protein folding", summary: {}, grade: null, reasons: [] };
  const html = renderItem({ ...base, whyShown: ["Strong topic match", "Reliable source", "Fresh development"],
    topicSupport: { status: "text_supported", topic: "lattice <folding>", term: "lattice folding", quote: "x", origin: "abstract" },
    selectionNote: "One of today’s published-journal picks." }, {});
  assert.ok(html.includes("<strong>Why this pick?</strong> Best-matching interest: protein folding. Strong topic match; Reliable source; Fresh development. One of today’s published-journal picks."));
  assert.ok(html.includes('<p class="signal-line">Topic terms found in the supplied text.</p>'));
  assert.ok(html.includes("<strong>lattice &lt;folding&gt;</strong>"), "the kicker names the interest found in the text");
  assert.ok(!html.includes("editorial signals"));
  // The text's own term wins over the generic line; no evidence, no line.
  assert.ok(renderItem({ ...base, matchTerm: "fold", topicSupport: { status: "text_supported", topic: "x" } }, {}).includes("Text contains “fold”."));
  const quiet = renderItem({ ...base, topicSupport: { status: "semantic_only", topic: "protein folding" } }, {});
  assert.ok(!quiet.includes("signal-line") && quiet.includes("editorial signals for today’s read."));
  assert.ok(quiet.includes("<strong>protein folding</strong>"));
  // No matching interest: the first reason is the card's reason line.
  const news = renderItem({ ...base, section: "world", topic: "", interest: "", whyShown: ["Reliable source"], reasonLine: "Shown for Reliable source" }, {});
  assert.ok(news.includes('<div class="reason-line">Shown for Reliable source</div>') && !news.includes("Best-matching interest"));
  assert.ok(!renderItem({ ...base, reasonLine: "Shown for Reliable source" }, {}).includes("reason-line"));
});

test("a card shows the old site's type badge, versions, open copy, commentaries, figure and marks", () => {
  const html = renderItem({ key: "k1", label: "R1", section: "research", title: "Fictional <b>", url: "https://example.org/a",
    venue: "Fictional Journal", authors: "A. One", publishedAt: "2026-12-13", abstract: "Lattice folding of proteins.",
    topic: "protein folding", matchTerm: "folding", typeLabel: "Review", publicationLabel: "News & Views",
    summary: { keyFinding: "Folding is fast.", whyRead: "", caveat: "" }, findingSegments: [{ text: "Folding", match: true }, { text: " is fast.", match: false }],
    abstractSegments: [{ text: "Lattice ", match: false }, { text: "folding", match: true }, { text: " of proteins.", match: false }],
    abstractSource: "OpenAlex", selectionNote: "One of today’s published-journal picks.",
    versionLinks: [{ lead: "Preprint version on", venue: "bioRxiv", status: "", href: "https://doi.org/10.1101/x", linkText: "DOI 10.1101/x" }],
    openCopy: { url: "https://arxiv.org/abs/1", label: "Read preprint" },
    relatedCommentaries: [{ title: "A comment", url: "https://example.org/c", publicationLabel: "Editorial" }],
    figure: { url: "https://img.example.org/f.png", kind: "graphical_abstract", alt: "", label: "Graphical abstract" },
    versionNotes: [{ venue: "bioRxiv", gradeLabel: "Must read" }], grade: 70, reasons: [], saved: false }, { todayId: "2026-12-14" });
  for (const part of ['<span class="type-label">Review</span>', '<span class="publication-label">News &amp; Views</span>',
    '<mark class="finding-term">Folding</mark>', '<mark class="match-term">folding</mark>', '<span class="abstract-source">via OpenAlex</span>',
    'Text contains “folding” (marked in the abstract).', "One of today’s published-journal picks.",
    '<span class="version-lead">Preprint version on <cite class="version-venue">bioRxiv</cite></span>',
    '<a class="open-copy-link" href="https://arxiv.org/abs/1"', '<ul class="related-commentaries" aria-label="Commentary on Fictional &lt;b&gt;">',
    '<span class="figure-label">Graphical abstract</span>', 'img data-src="https://img.example.org/f.png"',
    'You rated the <cite>bioRxiv</cite> version: Must read']) assert.ok(html.includes(part), part);
  assert.ok(!html.includes(' src="https://img.example.org'), "the image loads only when opened");
  const bare = renderItem({ key: "k2", label: "R2", section: "research", title: "T", url: "https://example.org/b", venue: "V", abstract: "",
    abstractMissing: "Not available: the publisher feed gave only the title.", summary: {}, grade: null, reasons: [] }, {});
  assert.ok(bare.includes('article-abstract-missing') && bare.includes("Title only; fit needs checking"));
});
