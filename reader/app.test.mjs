// Pure UI logic of the reader pages, the brew worker and the demo services.
// Run: node --test reader/app.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  esc, safeUrl, greetingPhrase, recordVisit, createRatingQueue, parseRoute, routeHash, dateLabel, digestOptionLabel,
  doiFromQuery, itemMatches, percentages, commitPriority, weightsAfterAdd, priorityTotal, parseTopicDraft,
  backupReminderDue, backupReminderText, sourceMix, usefulnessLine, learningMessage, renderItem, renderSavedCard, sectionTitle, canHaveReasons,
  daysUntil, countdownText, countdownSoon, opportunityFacts, comingDeadlines, renderComingDeadlines, renderTracked,
  firstBrewMessage, emptyDeadlineSections, renderEmptySection, failedSectionNote, emptyDeadlineNote, renderRelatedResearch, renderResearchTopics, focusExamples, pipMarkup, opportunityProfileForm,
} from "./app.mjs";
import { runBrew, loadDemoFeed, withSections } from "./worker.mjs";
import { createDemoServices } from "./demo-services.mjs";
import { SERVICE_METHODS, checkServices, connectServices } from "./services.mjs";
import { opportunityView } from "./real-services.mjs";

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

test("a first brew that stops never mentions a digest the reader does not have", () => {
  // Read the wording from the sources, so a new or changed message is checked too.
  const source = ["worker", "searches", "digest", "real-services"].map((name) =>
    readFileSync(new URL(`./${name}.mjs`, import.meta.url), "utf8").replace(/["`]\s*\+\s*["`]/g, "")).join("\n");
  const messages = source.match(/["`][^"`\n]*(?:saved digests? (?:is|are)|replace the current)[^"`\n]*["`]/g);
  assert.ok(messages.length >= 9, `${messages.length} messages found`);
  for (const message of messages) {
    const shown = firstBrewMessage(message);
    assert.match(shown, /No digest was created|no digest was created|Brew again when/, message);
    assert.doesNotMatch(shown, /saved digest|current (?:personalized )?digest/);
  }
  const other = "Add your topics in Settings first.";
  assert.equal(firstBrewMessage(other), other);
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
  // A semantic match can appear under Why this pick? without a visible text match.
  const event = { section: "events", topic: "", interest: "Soft matter" };
  assert.ok(itemMatches(event, { topic: "Soft matter" }));
  assert.ok(!itemMatches(event, { topic: "Quantum materials" }));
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
  assert.match(learningMessage({ signed: 30, topicRatings: 0, threshold: 30 }), /Rate a paper for topic fit/);
  assert.match(learningMessage({ signed: 30, topicRatings: 1, threshold: 30 }), /Preference ranking is active/);
  assert.match(learningMessage({ signed: 5, topicRatings: 2, threshold: 30 }), /2 topic ratings/);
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
  assert.match(html, /<span class="venue">Nature<\/span>.*<time datetime="2026-12-13">.*<span class="authors">/);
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
  assert.equal((await services.feedbackStats()).topicRatings, 1);
  await services.setReasons(a.key, ["already_known"]);
  assert.equal((await services.feedbackStats()).topicRatings, 0);
  await services.setReasons(a.key, ["off_topic"]);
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
  assert.match(summary, /Restored 2 digests, 1 rating and 1 saved paper\./);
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

// ---- Phase 2: funding, events, deadlines and Pip ---------------------------------------------

const TODAY = "2026-12-15";
const fundingItem = (over = {}) => ({ key: "f1", label: "F1", section: "opportunities", title: "Seed grants", url: "https://example.org/call",
  venue: "Northwind Science Foundation", authors: "", publishedAt: "2026-12-12T00:00:00Z", abstract: "A fictional call.", summary: {},
  grade: null, reasons: [], saved: false, interested: false, known: false,
  opportunity: opportunityView({ kind: "funding", status: "Forecasted", deadline: "2026-12-24", amount: "$20,000–$50,000",
    eligibility: "Eligibility needs verification", eligibility_note: "Applicant country is not stated", event_dates: "",
    location: "Not stated", format: "", official: "Verify source" }, {}, TODAY), ...over });
const eventItem = (over = {}) => fundingItem({ key: "e1", section: "events", title: "Imaging workshop",
  opportunity: opportunityView({ kind: "event", status: "Open", deadline: "2027-01-05", amount: "Amount not stated",
    eligibility: "Potentially eligible", eligibility_note: "", event_dates: "2027-02-14–2027-02-16", location: "Lyon, France",
    format: "Hybrid", official: "Verified official source" }, {}, TODAY), ...over });

test("countdowns follow _countdown.js.j2", () => {
  const now = new Date(2026, 11, 15, 23, 30);
  assert.equal(daysUntil("2026-12-15", now), 0);
  assert.equal(daysUntil("2026-12-16", now), 1);
  assert.equal(daysUntil("2026-12-10", now), -5);
  assert.deepEqual([-1, 0, 1, 5, 13, 14, 69, 70, 100].map(countdownText),
    [" · passed", " · today", " · tomorrow", " · in 5 days", " · in 13 days", " · in 2 weeks", " · in 10 weeks", " · in 2 months", " · in 3 months"]);
  assert.deepEqual([-1, 0, 14, 15].map(countdownSoon), [false, true, true, false]);
});

test("funding and event cards show the old facts, conservative eligibility and the calendar button", () => {
  const funding = opportunityFacts(fundingItem());
  assert.match(funding, /data-opportunity-kind="funding"/);
  assert.match(funding, /<p class="opportunity-key opportunity-deadline"><span class="fact-label">Closes:<\/span> <time datetime="2026-12-24">Dec 24, 2026<\/time><span class="deadline-countdown" data-deadline="2026-12-24"><\/span><\/p>/);
  assert.match(funding, /<span class="fact-label">Amount:<\/span> \$20,000–\$50,000<\/span> · <span class="opportunity-status">Forecasted<\/span>/);
  assert.match(funding, /<p class="opportunity-eligibility" data-needs-verification><span class="fact-label">Eligibility:<\/span> check the official call · <span class="opportunity-note">Applicant country is not stated<\/span><\/p>/);
  assert.match(funding, /<a href="https:\/\/example.org\/call" target="_blank" rel="noopener">Official call<\/a> <button class="add-calendar" type="button" data-calendar>Add to calendar<\/button> <span class="opportunity-note">Verify source<\/span>/);
  const event = opportunityFacts(eventItem());
  assert.match(event, /<span class="fact-label">Date:<\/span> Feb 14–16, 2027<\/span> · <span class="opportunity-fact opportunity-where"><span class="fact-label">Where:<\/span> Lyon, France · Hybrid<\/span>/);
  assert.match(event, /<p class="opportunity-deadline"><span class="fact-label">Deadline:<\/span> <time datetime="2027-01-05">/);
  assert.match(event, /<p class="opportunity-eligibility"><span class="fact-label">Eligibility:<\/span> Potentially eligible<\/p>/);
  assert.match(event, /Official page<\/a>/);
  // A status of Open, Recurring or Unknown is not repeated; a free-text deadline is shown as stated.
  const recurring = opportunityFacts(fundingItem({ opportunity: opportunityView({ kind: "call", status: "Recurring",
    deadline: "Recurring call; see the official page for this round", amount: "Up to $1,500" }, {}, TODAY) }));
  assert.match(recurring, /<p class="opportunity-key opportunity-deadline">Recurring call; see the official page for this round<\/p>/);
  assert.doesNotMatch(recurring, /opportunity-status/);
  assert.match(recurring, /data-opportunity-kind="call"/);
  // Anything but "Potentially eligible" from the assessment needs verification.
  assert.equal(opportunityView({ kind: "funding", eligibility: "likely" }, {}, TODAY).eligibility, "Eligibility needs verification");
});

test("funding and event cards carry Interested, Mark known and the listing date", () => {
  const html = renderItem(fundingItem(), { todayId: TODAY });
  assert.match(html, /data-known="false" data-interested="false"/);
  assert.match(html, /<button class="interested-btn" type="button" aria-pressed="false" aria-label="Interested: track this deadline" title="Track this deadline in Coming deadlines" data-track-date="2026-12-24" data-track-label="Dec 24, 2026" data-track-word="Closes" data-track-kind="Funding"><span class="interested-icon" aria-hidden="true">⚐<\/span><span class="interested-label">Interested<\/span><\/button>/);
  assert.match(html, /<div class="item-more-menu"><button class="bookmark-btn known-btn" type="button" aria-pressed="false" aria-label="Mark as known so it stops appearing"><span class="known-icon" aria-hidden="true">⊘<\/span><span class="known-label">Mark known<\/span><\/button><button class="copy-summary btn"/);
  assert.match(html, /Posted <time datetime="2026-12-12">/);
  const tracked = renderItem(fundingItem({ interested: true, known: true }), { todayId: TODAY });
  assert.match(tracked, /class="interested-btn active" type="button" aria-pressed="true" aria-label="Interested: stop tracking this deadline"/);
  assert.match(tracked, /⚑/);
  assert.match(tracked, /class="bookmark-btn known-btn active" type="button" aria-pressed="true" aria-label="Show this again in future digests"><span class="known-icon" aria-hidden="true">✓<\/span><span class="known-label">Known<\/span>/);
  // A listed event shows its own dates, not the posting date.
  assert.doesNotMatch(renderItem(eventItem(), { todayId: TODAY }), /Posted|<time datetime="2026-12-12">/);
  // Research cards have none of it.
  const research = renderItem({ ...fundingItem(), section: "research", opportunity: undefined }, { todayId: TODAY });
  assert.doesNotMatch(research, /interested-btn|known-btn|opportunity-facts|data-interested|Posted/);
});

test("Coming deadlines lists upcoming tracked dates, six at most", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, title: `Call ${i}`, url: "https://example.org/x", kind: "Funding",
    dateIso: `2026-12-${String(14 + i).padStart(2, "0")}`, dateLabel: `Dec ${14 + i}`, dateWord: "Closes" }))
    .concat([{ key: "undated", title: "No date", url: "", kind: "Event", dateIso: "", dateLabel: "Not stated", dateWord: "Deadline" }]);
  const coming = comingDeadlines(rows, TODAY, new Set(["k1"]));
  assert.deepEqual(coming.rows.map((r) => r.key), ["k1", "k2", "k3", "k4", "k5", "k6"]);
  assert.equal(coming.more, 1);
  assert.equal(coming.total, 9);
  const html = renderComingDeadlines(coming);
  assert.match(html, /<h2 class="coming-deadlines-title" id="coming-deadlines-title">Coming deadlines<\/h2><a class="coming-manage" href="#\/saved\?show=tracked">All tracked · 1 more<\/a>/);
  assert.match(html, /<li data-tracked-id="k1" data-date="2026-12-15"><a href="#item-k1" data-open-item="item-k1"><span class="coming-date"><span class="coming-word">Closes<\/span> <time datetime="2026-12-15">Dec 15<\/time><span class="deadline-countdown" data-deadline="2026-12-15"><\/span><\/span><span class="coming-title">Call 1<\/span><span class="coming-kind">Funding<\/span><\/a><\/li>/);
  assert.match(html, /<li data-tracked-id="k2" data-date="2026-12-16"><a href="https:\/\/example.org\/x" target="_blank" rel="noopener">/);
  assert.match(renderComingDeadlines(comingDeadlines([], TODAY)), /id="coming-deadlines" aria-labelledby="coming-deadlines-title" hidden>/);
});

test("the Saved page lists tracked deadlines with Stop tracking and a calendar button", () => {
  assert.equal(renderTracked([]), "");
  const html = renderTracked([
    { key: "e1", title: "Imaging workshop", url: "https://example.org/w", source: "Lakeside Institute", kind: "Event", dateIso: "2027-01-05",
      dateLabel: "Jan 5, 2027", dateWord: "Deadline", eventDatesLabel: "Feb 14–16, 2027", location: "Lyon, France", amount: "Amount not stated",
      eligibility: "Eligibility needs verification", eligibilityNote: "" },
    { key: "f2", title: "Open call", url: "https://example.org/c", source: "Example Council", kind: "Funding", dateIso: "", dateLabel: "Not stated",
      dateWord: "Deadline", eventDatesLabel: "", location: "Not stated", amount: "Up to €250,000", eligibility: "Potentially eligible", eligibilityNote: "Country matches" },
  ]);
  assert.match(html, /<h2 id="tracked-title">Tracked deadlines<\/h2><p class="archive-meta">Items you marked Interested. Dates and eligibility come from the listing; confirm them on the official page.<\/p>/);
  assert.match(html, /<div class="saved-meta">Event · <span class="venue">Lakeside Institute<\/span> · Feb 14–16, 2027 · Lyon, France<\/div><div class="saved-meta">Eligibility: check the official page · <button class="add-calendar"/);
  assert.match(html, /<div class="tracked-when">Not stated<\/div>/);
  assert.match(html, /Funding · <span class="venue">Example Council<\/span> · Up to €250,000<\/div><div class="saved-meta">Eligibility: Potentially eligible · Country matches · /);
  assert.match(html, /<button class="btn untrack-btn" type="button" aria-pressed="true" aria-label="Stop tracking Imaging workshop">Stop tracking<\/button>/);
});

test("today's digest names enabled funding and events sections that had nothing qualified", () => {
  const profile = { sections: { opportunities: { on: true, max: 5 }, events: { on: true, max: 5 }, world: { on: true, max: 3 } } };
  const digest = { id: TODAY, items: [eventItem()] };
  assert.deepEqual(emptyDeadlineSections({ digest, profile, todayId: TODAY }), ["opportunities"]);
  assert.deepEqual(emptyDeadlineSections({ digest, profile, todayId: "2026-12-16" }), []);
  assert.deepEqual(emptyDeadlineSections({ digest: null, profile, todayId: TODAY }), []);
  assert.deepEqual(emptyDeadlineSections({ digest: { id: TODAY, items: [] }, profile: { sections: {} }, todayId: TODAY }), []);
  assert.match(renderEmptySection("opportunities"), /<details class="section-block empty-section" data-section="opportunities"><summary class="section-toggle"><span class="section-heading"><span class="section-mark" aria-hidden="true"><\/span>Funding &amp; Opportunities<\/span><span class="section-toggle-side"><span class="section-count">0<\/span>/);
  assert.match(renderEmptySection("opportunities"), /No qualified new funding calls were selected in this brew. Calls that do not pass the topic, deadline, official-source, and eligibility checks remain excluded./);
  assert.match(renderEmptySection("events"), /No qualified new events were selected in this brew. Events that do not pass the topic, date, official-source, and eligibility checks remain excluded./);
  assert.equal(emptyDeadlineNote(["opportunities", "events"]), " No qualifying funding or events records today.");
  assert.equal(emptyDeadlineNote([]), "");
  assert.equal(emptyDeadlineNote(undefined), "");
});

test("a digest says when every funding or events source failed, also on later days", () => {
  const profile = { sections: { opportunities: { on: true, max: 5 }, events: { on: true, max: 5 } } };
  const digest = { id: TODAY, items: [eventItem()], failedDeadlineSections: ["opportunities"] };
  for (const todayId of [TODAY, "2026-12-16"]) {
    assert.deepEqual(emptyDeadlineSections({ digest, profile, todayId }), ["opportunities"]);
  }
  const html = renderEmptySection("opportunities", digest);
  assert.match(html, /data-section="opportunities" open>.*<span class="section-count">Unavailable<\/span>/);
  assert.match(html, /Funding sources could not be reached during this brew/);
  assert.doesNotMatch(html, /No qualified new funding calls/);
  assert.match(renderEmptySection("events", digest), /No qualified new events/);
  // Bundled listings can still fill a section whose live sources failed.
  assert.match(failedSectionNote("events", { failedDeadlineSections: ["events"] }), /events may be missing/);
  assert.equal(failedSectionNote("events", digest), "");
  assert.equal(failedSectionNote("research", digest), "");
});

test("Pip is the old component: markup from _pip.html.j2, controller from _pip.js.j2", () => {
  const template = readFileSync(new URL("../templates/_pip.html.j2", import.meta.url), "utf8");
  const note = "Lab joke — A <fictional> joke.";
  const expected = template.replace("{{ 'joke' if daily_note.startswith('Lab joke') else 'fact' }}", "joke")
    .replace("{{ daily_note }}", "Lab joke — A &lt;fictional&gt; joke.");
  const squash = (x) => x.replace(/\s+/g, " ").trim();
  assert.equal(squash(pipMarkup(note)), squash(expected));
  assert.match(pipMarkup("Tiny fact — x"), /data-note-kind="fact"/);
  const script = readFileSync(new URL("../templates/_pip.js.j2", import.meta.url), "utf8");
  assert.equal(readFileSync(new URL("./pip.mjs", import.meta.url), "utf8"), `${script}\nexport { mountPip };\n`);
});

test("Settings keeps the old funding and events wording and the matching details form", () => {
  const app = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
  for (const text of ["Funding & Opportunities", "Include Funding and Opportunities", "Maximum opportunities items",
    "Grants for researchers in your country: Grants.gov and NIH (US), EU Funding & Tenders (EU and associated countries, including the UK and Switzerland), and national funders such as UKRI and SNSF. Not every funder is covered; check eligibility at the source.",
    "Events & Calls", "Include Events and Calls", "Maximum events items",
    "Conferences, workshops and courses (EMBL, EMBO, Keystone, Cold Spring Harbor, FASEB and others, in person and online), plus fellowships and awards such as MSCA, HFSP and EMBO. Not every organiser is covered; check dates and eligibility at the source.",
    "Research only · add funding, events and more"]) assert.ok(app.includes(text), text);
  assert.ok(!app.includes("Research only · add industry, AI and more"));
  const off = opportunityProfileForm(null, false);
  assert.match(off, /<div class="opportunity-profile" id="opportunity-profile" hidden>/);
  assert.match(off, /<h3>Your details for funding and event matching<\/h3>/);
  assert.match(off, /Used only to match calls and events to you, and kept on this device. Your research topics are reused, so there’s no need to describe your research again./);
  assert.match(off, /<input id="opportunity-country" name="opportunity_country" type="text" data-opportunity-required autocomplete="country-name" placeholder="United States" value="" disabled>/);
  assert.match(off, /<summary>Optional matching preferences<\/summary>\s*<p class="hint">Add only constraints or preferences that apply to you.<\/p>/);
  assert.match(off, /<input id="minimum-lead-days" name="minimum_lead_days" type="number" min="0" max="365" value="7" disabled>/);
  const on = opportunityProfileForm({ career_stage: "Postdoctoral researcher", event_types: ["conference", "workshop"], minimum_lead_days: 14 }, true);
  assert.match(on, /id="opportunity-profile">/);
  assert.match(on, /<input id="opportunity-career-stage" name="opportunity_career_stage" type="text" data-opportunity-required placeholder="Postdoctoral researcher" value="Postdoctoral researcher" required>/);
  assert.match(on, /<input id="event-types" name="event_types" type="text" placeholder="conference, workshop, course" value="conference,workshop">/);
  assert.match(on, /value="14">/);
  for (const [label, placeholder] of [["Career stage", "Postdoctoral researcher"], ["Institution type", "Nonprofit university"],
    ["Current country", "United States"], ["Applicant role", "Fellow or co-investigator"], ["Opportunity types", "grant, fellowship, travel support"],
    ["Event types", "conference, workshop, course"], ["Event regions", "North America, Europe, online"], ["Event formats", "in person, online, hybrid"],
    ["Minimum preparation time (days)", null]]) {
    assert.ok(off.includes(`>${label}</label>`), label);
    if (placeholder) assert.ok(off.includes(`placeholder="${placeholder}"`), placeholder);
  }
});

test("the reader's shell offers Show Pip and the guide explains Interested and Mark known", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  assert.match(html, /<button class="app-utility" id="pip-toggle" type="button" aria-label="Show Pip" aria-pressed="true" hidden>Show Pip<\/button>/);
  assert.ok(html.includes("<p>On funding and event cards, Interested tracks the deadline under Coming deadlines and on the Saved page; Mark known (under More) stops showing the card.</p>"));
});

test("demo services: funding and events, Interested, Mark known, calendar file and Pip notes", async () => {
  const clock = Date.parse("2026-12-15T09:00:00Z");
  const storage = memoryStorage();
  const services = checkServices(createDemoServices({ storage, now: () => clock, makeWorker: inlineWorker }));
  const { defaultProfile } = await import("./services.mjs");
  const base = { ...defaultProfile(), topics: [{ name: "Protein design", priority: 100, aliases: "", description: "" }], timeZone: "UTC" };
  // Turning a deadline section on needs the matching details.
  const on = { ...base, sections: { ...base.sections, opportunities: { on: true, max: 5 }, events: { on: true, max: 5 } } };
  await assert.rejects(services.saveProfile(on), (e) => e.kind === "invalid"
    && e.errors.some((x) => x.field === "opportunity_career_stage" && x.message === "Career stage is required when opportunities or events are enabled."));
  await assert.rejects(services.saveProfile({ ...on, opportunityProfile: { career_stage: "Postdoc", institution_type: "University", country: "France",
    applicant_role: "Fellow", minimum_lead_days: 400 } }), (e) => e.errors.some((x) => x.message === "Minimum preparation time must be between 0 and 365 days."));
  const saved = await services.saveProfile({ ...on, opportunityProfile: { career_stage: "Postdoc", institution_type: "University", country: "France",
    applicant_role: "Fellow", opportunity_types: ["grant"], minimum_lead_days: 14 } });
  assert.equal(saved.opportunityProfile.country, "France");
  const { digestId } = await services.brew({ mode: "full" });
  const digest = await services.getDigest(digestId);
  const funding = digest.items.filter((it) => it.section === "opportunities");
  const events = digest.items.filter((it) => it.section === "events");
  assert.equal(funding.length, 2);
  assert.equal(events.length, 2);
  assert.equal(funding[0].opportunity.tracked.word, "Closes");
  assert.equal(funding[0].opportunity.deadlineIso, "2026-12-24");
  assert.equal(events[0].opportunity.tracked.word, "Deadline");
  assert.equal(events[0].opportunity.eligibility, "Eligibility needs verification");
  assert.equal(funding[0].interested, false);
  assert.equal("opportunity" in digest.items.find((it) => it.section === "research"), false);
  // Interested: tracked across digests, soonest first, undated last.
  for (const it of [...funding, ...events]) await services.setInterested(it.key, true);
  const tracked = await services.trackedDeadlines();
  assert.deepEqual(tracked.map((r) => r.key), ["demo-opp-1", "demo-evt-1", "demo-opp-2", "demo-evt-2"]);
  assert.equal(tracked[2].dateIso, "2027-01-08"); // the letter of intent before the full deadline
  assert.equal(tracked.at(-1).dateIso, "");
  await services.setInterested("demo-opp-2", false);
  assert.equal((await services.trackedDeadlines()).length, 3);
  assert.equal((await services.getDigest(digestId)).items.find((it) => it.key === "demo-opp-1").interested, true);
  await assert.rejects(services.setInterested(digest.items[0].key, true), (e) => e.kind === "invalid");
  // Mark known: only the reader's click; a known item stays out of the next brew.
  await services.setKnown("demo-evt-1", true);
  assert.equal((await services.getDigest(digestId)).items.find((it) => it.key === "demo-evt-1").known, true);
  const next = await services.brew({ mode: "full" });
  assert.equal((await services.getDigest(next.digestId)).items.some((it) => it.key === "demo-evt-1"), false);
  const { filename, blob } = await services.calendarFile("demo-opp-1");
  assert.equal(filename, "dailydigest-demo-opp-1.ics");
  const ics = await blob.text();
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261224/);
  const notes = await services.teaNotes(digestId);
  assert.ok(notes.length >= 2 && notes.every((n) => typeof n === "string" && n.length <= 2000));
  assert.ok(notes.some((n) => n.startsWith("Lab joke")));
});

test("on a phone, Back to top cannot cover Display at the end of the page", () => {
  const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const phone = css.slice(css.indexOf("@media (max-width: 760px) {"));
  const block = phone.slice(0, phone.indexOf("\n  }") + 4);
  const offset = /\.back-to-top \{ bottom: calc\((.+)\); \}/.exec(block)?.[1];
  assert.ok(offset, "the phone rule places Back to top");
  // Display is in the page flow; its bottom margin is the button's offset plus room for the button.
  const margin = /\.app-utilities \{[^}]*margin: 8px 16px calc\((.+)\) auto; \}/s.exec(block)?.[1];
  assert.ok(margin, "the phone rule gives Display a bottom margin");
  assert.ok(margin.startsWith(offset), `${margin} vs ${offset}`);
  const room = Number(/\+ (\d+)px$/.exec(margin)?.[1]);
  assert.ok(room >= 44 + 8, `room ${room}px for a 44px touch button and a gap`);
  // Back to top is the same height as any utility: at most 44px on a touch screen.
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.btn, \.app-utility, \.app-display-options \.app-utility \{ min-height: 44px; \}/);
});

test("Settings discloses US funding and only enables advertised desktop methods", async () => {
  assert.match(opportunityProfileForm(null, true), /US funding searches send your research topics to Grants.gov and the NIH Guide/);
  const { summaryMethods } = await import("./app.mjs");
  const disconnected = summaryMethods({ connected: false, capabilities: { summarize: ["claude_cli"] } });
  assert.ok(disconnected.filter(m => m.desktop).every(m => m.disabled));
  const list = summaryMethods({ connected: true, capabilities: { summarize: ["api", "codex_cli", "other"] } });
  assert.deepEqual(list.filter(m => m.desktop && !m.disabled).map(m => m.value).sort(), ["desktop:api", "desktop:codex_cli"]);
  assert.ok(list.some(m => m.value === "api" && !m.desktop));
  assert.ok(!list.some(m => m.value === "other" || m.value === "claude_cli"));
});

test("digest size explains the additional Funding and Events allowance when enabled", async () => {
  const { readingModes, MODES } = await import("./app.mjs");
  const { DEADLINE_KEEP } = await import("./select.mjs");
  assert.deepEqual(readingModes({}), MODES);
  for (const section of ["events", "opportunities"]) {
    const modes = readingModes({ [section]: { on: true } });
    for (const mode of modes.filter(m => m.value !== "full")) {
      for (const text of [mode.hint, mode.count]) assert.ok(text.includes("up to " + DEADLINE_KEEP[mode.value] + " deadlines"));
    }
  }
});

test("coverage separates retained, limited and unavailable sources from a healthy empty result", async () => {
  const { sourceCoverage } = await import("./app.mjs");
  const coverage = sourceCoverage([
    { source: "Journal", status: "ok", items: 0 },
    { source: "Grants.gov", status: "partial", items: 7 },
    { source: "Meetings", status: "retained", items: 5, fetchedAt: "2026-12-15T02:00:00Z" },
    { source: "<example>", status: "failed", error: "private query" },
  ]);
  assert.match(coverage.notice, /1 unavailable.*1 limited.*1 earlier copy/);
  assert.match(coverage.details, /Grants.gov .*limited results.*7 items/);
  assert.match(coverage.details, /Meetings .*earlier copy.*collected/);
  assert.match(coverage.details, /Journal .*no items returned/);
  assert.doesNotMatch(coverage.details, /<example>|private query/);
  assert.equal(sourceCoverage([{ status: "ok", items: 0 }]).notice, "");
});

test("event cards show the earlier submission and on-site dates alongside the final registration date", () => {
  const view = opportunityView({ kind: "event", deadline: "2027-05-05" }, {
    deadlines: [{ type: "registration", date: "2027-05-05" }, { type: "abstract", date: "2027-02-02" },
      { type: "on-site registration", date: "2027-03-30" }, { type: "abstract", date: "2027-02-02" },
      { type: "bogus", date: "2027-02-30" }, null],
  }, TODAY);
  const html = opportunityFacts({ opportunity: view });
  assert.match(html, /Abstract.*Feb 2, 2027.*On-site registration.*Mar 30, 2027.*Registration.*May 5, 2027/);
  assert.equal(html.match(/data-deadline=/g).length, 3);
  assert.doesNotMatch(html, /bogus/i);
  assert.equal(view.tracked.iso, "2027-02-02");
  assert.equal(view.deadlineIso, "2027-05-05");
});

test("backup reminders describe available actions even after a three-day interval", () => {
  const last = Date.UTC(2026, 11, 16);
  assert.doesNotMatch(backupReminderText(last, false), /week|link/i);
  assert.match(backupReminderText(last, false), /download/i);
  assert.doesNotMatch(backupReminderText(null, false), /link/i);
  assert.match(backupReminderText(null, true), /link a backup file/i);
});

test("portable interests use saved topics and omit identity, credentials and app preferences", async () => {
  const { portableExport } = await import("./app.mjs");
  const services = { getProfile: async () => ({
    name: "private", bio: "private", summary: { apiKey: "private", baseUrl: "private" },
    topics: [{ name: "液滴", aliases: "Droplets\nEmulsions", priority: 60, description: "Soft matter", extra: "private" }],
    authors: "A. Reader\nB. Reader", seedWorks: "10.1234/example", contextKeywords: "Colloids", downweight: ["Ads"],
  }) };
  const json = await portableExport(services, "interests", "json");
  const md = await portableExport(services, "interests", "md");
  assert.doesNotMatch(json.text + md.text, /private/);
  const data = JSON.parse(json.text);
  assert.deepEqual(data.topics[0], { name: "液滴", priority: 60, aliases: ["Droplets", "Emulsions"], description: "Soft matter" });
  for (const word of ["液滴", "60%", "Emulsions", "Soft matter", "Colloids", "10.1234/example", "B. Reader", "Ads"]) {
    assert.ok(md.text.includes(word));
  }
  await assert.rejects(portableExport({ getProfile: async () => null }, "interests", "md"), /Save a research topic/);
});

test("portable saved reading covers every page and limits RIS to papers", async () => {
  const { portableExport } = await import("./app.mjs");
  const rows = Array.from({ length: 52 }, (_, i) => ({ section: i ? "research" : "events", key: String(i),
    title: "Paper " + i, doi: "10.1234/" + i, url: "https://example.org/" + i, summary: "private", grade: 100 }));
  const s = { listSaved: async ({ limit = 50 }) => ({ items: rows.slice(0, limit) }),
    ris: async items => ({ text: items.map(it => it.title).join("|") }) };
  const json = await portableExport(s, "saved", "json");
  assert.equal(JSON.parse(json.text).length, 52);
  assert.doesNotMatch(json.text, /private|grade/);
  const ris = await portableExport(s, "saved", "ris");
  assert.equal(ris.text.split("|").length, 51);
  assert.doesNotMatch(ris.text, /Paper 0/);
  assert.match(ris.text, /Paper 51/);
  rows.splice(1);
  await assert.rejects(portableExport(s, "saved", "ris"), /No saved research papers/);
});

test("related research is optional, escaped and separate from the rated cards", () => {
  assert.equal(renderRelatedResearch([{ name: "RNA" }]), "");
  const related = { url: "https://example.org/p", term: "mRNA", title: "<script>", source: "A & B", preprint: true };
  const html = renderRelatedResearch([{ name: "RNA & DNA", related }]);
  assert.match(html, /RNA &amp; DNA/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /Preprint/);
  assert.match(html, /mRNA/);
  assert.doesNotMatch(html, /data-item-id|<script>/);
  assert.equal(renderRelatedResearch([{ name: "RNA", related: { ...related, url: "javascript:bad" } }]), "");
});

test("research topics link to the current editor without exposing the name in the route", () => {
  const topics = [{ name: "A" }, { name: "Soft matter" }];
  const html = renderResearchTopics([
    { name: "Soft matter", matched: 4, shown: 0, topSources: [["A & B", 3], ["<script>", 1]] },
    { name: "Old interest", matched: 0, shown: 0 },
  ], topics);
  assert.match(html, /A &amp; B \(3\)/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /href="#\/settings\?focus=1"/);
  assert.equal(html.match(/href=/g).length, 1);
  assert.match(html, /No papers passed/);
  assert.doesNotMatch(renderResearchTopics([{ name: "A", matched: 1, shown: 1 }], topics), /Top sources/);
});

test("Soft matter examples require a choice and leave existing focus text alone", () => {
  const row = { name: " Soft Matter ", description: "" };
  assert.match(focusExamples(row), /<option value="">Try a Soft matter example/);
  assert.match(focusExamples(row), /colloids, gels, emulsions, polymer networks, rheology/);
  assert.match(focusExamples({ ...row, description: "My question" }), /<select [^>]+hidden>/);
  assert.equal(focusExamples({ name: "Condensed matter" }), "");
});
