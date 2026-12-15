// The real services over a memory store, with the worker's reader brew run in
// this process on the fictional golden fixture. No network: every fetch is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openStore, memoryAdapter } from "./store.mjs";
import { keptPassageVectors, loadDemoFeed, runReaderBrew, SEARCH_VECTOR_DAYS, searchFetch, summarizerLine } from "./worker.mjs";
import { createRealServices, toUiProfile, toStoredProfile, toStoredSettings, settingsFields, asPercentages,
  suggestTopicSpelling, checkApiConnection, parseConnectLink, API_KEY_SECRET } from "./real-services.mjs";
import { checkServices, defaultProfile, DIGEST_EXTRAS } from "./services.mjs";
import { readerCacheKey } from "./embed.mjs";
import * as searches from "./searches.mjs";
import * as text from "./text.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/digest-golden.json", import.meta.url)));
const NOW = Date.parse(golden.now);
const fileFetcher = async (url) => {
  const body = readFileSync(new URL(url));
  return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => String(body) };
};
const offline = async () => { throw new TypeError("Failed to fetch (blocked in tests)"); };

// A fake Worker that runs runReaderBrew against the same store.
function inProcessWorker(store, { feedTransform = (f) => f, fetch = offline } = {}) {
  return () => {
    const listeners = [];
    let cancelled = false;
    return {
      addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); },
      terminate() {},
      postMessage(message) {
        if (message.type === "cancel") { cancelled = true; return; }
        const send = (data) => setTimeout(() => listeners.forEach((fn) => fn({ data: { id: message.id, ...data } })), 0);
        runReaderBrew(message.input, (stage, detail, fraction) => send({ type: "progress", stage, detail, fraction }), {
          store, searches, text, feedBase: "unused", fetch, cancelled: () => cancelled, sleep: async () => {},
          loadFeed: async () => {
            const demo = await loadDemoFeed({ base: new URL("./", import.meta.url).href, fetcher: fileFetcher });
            return { ...demo, feed: feedTransform(demo.feed) };
          },
          buildReader: async () => (await loadDemoFeed({ base: new URL("./", import.meta.url).href, fetcher: fileFetcher })).reader,
          readerCacheKey, settingsFields,
          loadEmbedder: async () => ({ embedQueries: async (t) => t.map(() => new Float32Array(384).fill(1 / Math.sqrt(384))),
            embedPassages: async (t) => t.map(() => new Float32Array(384).fill(1 / Math.sqrt(384))) }),
        }).then((result) => send({ type: "done", result }), (error) => send({ type: "error", kind: error.kind || "failed", message: error.message }));
      },
    };
  };
}

async function services({ store = openStore(memoryAdapter()), clock = { t: NOW }, worker, fetch = offline, ...rest } = {}) {
  return { store, clock, services: checkServices(await createRealServices({ store, now: () => clock.t, fetch, release: null,
    makeWorker: worker || inProcessWorker(store, { feedTransform: ({ source_specs, ...f }) => f }), // eslint-disable-line no-unused-vars
    info: { feed: "https://example.invalid/assets/", dev: false }, oldSiteUrl: "https://example.invalid/", storageManager: null, ...rest })) };
}

const fictional = () => ({ ...defaultProfile(), name: "Ada", topics: [{ name: "Protein design", priority: 60, aliases: "de novo binders", description: "" },
  { name: "Lipid nanoparticles", priority: 40, aliases: "", description: "" }], bio: "Fictional test reader.", timeZone: "UTC" });

test("profile mapping keeps topics, priorities and sections both ways", () => {
  const ui = fictional();
  const stored = toStoredProfile(ui, null);
  assert.deepEqual(stored.keywords, ["Protein design", "Lipid nanoparticles"]);
  assert.deepEqual(stored.canonical_facets["Protein design"], { anchors: ["Protein design"], aliases: ["de novo binders"], priority: 60 });
  const settings = toStoredSettings({ ...ui, sections: { ...ui.sections, world: { on: false, max: 3 } } }, {});
  const back = toUiProfile(stored, settings, { [API_KEY_SECRET]: "k" });
  assert.equal(back.name, "Ada");
  assert.deepEqual(back.topics.map((t) => [t.name, t.priority, t.aliases]), [["Protein design", 60, "de novo binders"], ["Lipid nanoparticles", 40, ""]]);
  assert.equal(back.sections.world.on, false);
  assert.equal(back.summary.hasKey, true);
  assert.equal(settingsFields(settings).include_world, false);
  // Relative weights from an imported profile show as shares of 100.
  assert.deepEqual(asPercentages([3, 1]), [75, 25]);
  // Unchanged names keep the retrieval keywords a profile already had.
  const kept = toStoredProfile(ui, { ...stored, keywords: ["Protein design", "Lipid nanoparticles", "binder design"] });
  assert.deepEqual(kept.keywords, ["Protein design", "Lipid nanoparticles", "binder design"]);
});

test("first visit, setup, brew, rating, saving and the digest page", async () => {
  const { services: s, store, clock } = await services();
  const start = await s.start();
  assert.equal(start.firstVisit, true);
  assert.equal(start.oldSite.found, false);
  await assert.rejects(s.saveProfile({ ...fictional(), topics: [] }), /at least one research interest/);
  const saved = await s.saveProfile({ ...fictional(), apiKey: "sk-fictional" });
  assert.equal(saved.summary.hasKey, true);
  assert.equal((await store.getSecrets())[API_KEY_SECRET], "sk-fictional");

  const stages = [];
  const result = await s.brew({ mode: "full", onProgress: (p) => stages.push(p.stage) });
  assert.equal(result.digestId, "2026-12-10");
  assert.ok(result.count > 0);
  assert.ok(stages.includes("rank") && stages.includes("summarize"));
  // The summaries stayed local: no provider is configured (backend extractive).
  assert.equal(result.summarizer, "Extractive (local, no AI)");

  const digest = await s.getDigest(result.digestId);
  assert.equal(digest.items.length, result.count);
  assert.ok(digest.items.some((it) => it.topPick));
  assert.ok(digest.items.every((it) => it.label && it.title && it.summary));
  assert.ok(digest.sourceCheck.length > 0);
  const research = digest.items.find((it) => it.section === "research");
  assert.ok(research.summary.keyFinding || research.abstract === "");

  // Opening the digest marks its picks viewed.
  await new Promise((r) => setTimeout(r, 10));
  assert.ok((await store.digest(result.digestId)).picks.every((p) => p.viewed));

  await s.rate(research.key, 10);
  assert.deepEqual((await s.setReasons(research.key, ["already_known"])).reasons, ["already_known"]);
  await s.rate(research.key, 100);
  await s.setSaved(research.key, true);
  const again = await s.getDigest(result.digestId);
  const card = again.items.find((it) => it.key === research.key);
  assert.equal(card.grade, 100);
  assert.deepEqual(card.reasons, []);
  assert.equal(card.saved, true);
  const savedList = await s.listSaved({ query: research.title.split(" ")[0] });
  assert.equal(savedList.total, 1);
  const stats = await s.feedbackStats();
  assert.equal(stats.good, 1);
  assert.equal(stats.signed, 1);

  const prompt = await s.copyForAI([card], { scope: "item" });
  assert.match(prompt, new RegExp(card.title.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match((await s.ris([card])).text, /^TY {2}- /);
  assert.ok((await s.copySummary(card)).length > 0);

  // The next day: the rated and shown papers are not served again.
  clock.t = NOW + 86400000;
  const next = await s.brew({ mode: "full" });
  assert.equal(next.digestId, "2026-12-11");
  const nextDigest = await s.getDigest(next.digestId);
  assert.ok(!nextDigest.items.some((it) => digest.items.some((d) => d.key === it.key)));
  assert.deepEqual((await s.listDigests()).map((d) => d.id), ["2026-12-11", "2026-12-10"]);
});

test("changing the digest size leaves an imported profile as it was", async () => {
  const { services: s, store } = await services();
  const imported = { name: "Ada", bio: "Fictional.", keywords: ["lipid nanoparticles", "DNA origami", "lnp"],
    canonical_facets: {}, topic_priorities: { "lipid nanoparticles": 3, "DNA origami": 1 }, negative_interests: { crypto: 1 } };
  await store.setProfile(imported);
  const ui = await s.getProfile();
  assert.deepEqual(ui.topics.map((t) => t.name), ["lipid nanoparticles", "DNA origami", "lnp"]);
  await s.saveProfile({ ...ui, readingMode: "minimal" });
  assert.deepEqual(await store.getProfile(), imported);
  assert.equal((await s.getProfile()).readingMode, "minimal");
  await s.saveProfile({ ...ui, name: "Ada L." });
  assert.equal((await store.getProfile()).name, "Ada L.");
  assert.equal((await store.getProfile()).topic_priorities, undefined); // a real profile edit is the setup save
});

test("imported settings keep the app's section defaults through a save", async () => {
  const { readerSettingsFromEnv, parseEnv } = await import("./import-old.mjs");
  const imported = readerSettingsFromEnv(parseEnv('INCLUDE_WORLD="false"\nTOP_RESEARCH="9"\nMIN_TOPIC_RELEVANCE="0.7"\n'));
  const ui = toUiProfile({ name: "x", keywords: ["a"] }, imported, {});
  assert.deepEqual(Object.fromEntries(Object.entries(ui.sections).map(([k, v]) => [k, v.on])), { industry: true, ai: true, regulatory: true, world: false });
  assert.equal(ui.topResearch, 9);
  const { readerSettings } = await import("./embed.mjs");
  assert.deepEqual(readerSettings(settingsFields(toStoredSettings({ ...ui, readingMode: "minimal" }, imported))), readerSettings(settingsFields(imported)));
  // A new reader starts with research only.
  assert.equal(toUiProfile({ name: "x", keywords: ["a"] }, {}, {}).sections.industry.on, false);
});

test("a degraded brew keeps the saved digest", async () => {
  const store = openStore(memoryAdapter());
  // The golden feed lists personal searches; with every search failing, coverage is degraded.
  const personal = { name: "PubMed (fictional)", kind: "pubmed", section: "research", profile_driven: true, query: "", max_results: 5 };
  const { services: s } = await services({ store, worker: inProcessWorker(store, { feedTransform: (f) => ({ ...f, source_specs: [...f.source_specs, personal] }) }) });
  await s.saveProfile(fictional());
  await assert.rejects(s.brew({ mode: "full" }), (e) => e.kind === "degraded" && /coverage is degraded/.test(e.message));
  assert.equal((await s.listDigests()).length, 0);
});

test("the searches' requests carry no User-Agent", async () => {
  let seen;
  await searchFetch(async (url, init) => { seen = init; return {}; })("https://x.invalid", { headers: { "User-Agent": "dailydigest/0.1", Accept: "a" } });
  assert.deepEqual(seen.headers, { Accept: "a" });
  assert.equal(seen.credentials, "omit");
  assert.equal(summarizerLine(new Map([[1, "api"], [2, "extractive_fallback"]]), { backend: "api", model: "m" }), "OpenAI-compatible API · m · 1 extractive (local)");
  assert.match(summarizerLine(new Map([[1, "extractive_fallback"]]), { backend: "anthropic" }), /^Extractive \(local, no AI\)/);
});

test("backup and restore round trip; start fresh keeps a recovery copy", async () => {
  const { services: s } = await services();
  await s.saveProfile(fictional());
  const { blob, filename } = await s.exportBackup();
  assert.match(filename, /^dailydigest-reader-backup-\d{4}-\d{2}-\d{2}\.json$/);
  const body = await blob.text();
  assert.doesNotMatch(body, /sk-/);
  await s.startFresh();
  assert.equal(await s.getProfile(), null);
  assert.equal((await s.recoveryCopies()).length, 1);
  assert.ok(await s.recoveryCopyExport());
  const { summary } = await s.restoreBackup(body);
  assert.match(summary, /^Restored/);
  assert.equal((await s.getProfile()).name, "Ada");
  const raw = await s.recoveryExport();
  assert.equal(raw.filename, "dailydigest-raw-recovery.json");
  await assert.rejects(s.restoreBackup(JSON.stringify({ format: "other" })), /Unsupported DailyDigest backup format/);
});

test("desktop app: link parsing, connect and push", async () => {
  const key = "k".repeat(40);
  assert.equal(parseConnectLink(`#connect=http://example.com:8000&key=${key}`), null);
  assert.equal(parseConnectLink("#connect=http://127.0.0.1:8765/link&key=short"), null);
  assert.deepEqual(parseConnectLink(`#connect=http://127.0.0.1:8765/link&key=${key}&bring=1`), { endpoint: "http://127.0.0.1:8765/link", token: key, bring: true });
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([String(url), init.method || "GET", init.headers["X-DailyDigest-Token"]]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, capabilities: { summarize: ["claude_cli"] } }) };
  };
  const { services: s } = await services({ fetch, createDatabase: async () => new Uint8Array([1, 2, 3]) });
  await s.saveProfile(fictional());
  await s.companionConnect({ address: "http://127.0.0.1:8765/link", key });
  assert.equal((await s.companionStatus()).connected, true);
  const { blob } = await s.exportBackup();
  assert.doesNotMatch(await blob.text(), new RegExp(key)); // the desktop key is a credential
  assert.match((await s.companionPush()).summary, /^Sent\./);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["http://127.0.0.1:8765/link/health", "GET"], ["http://127.0.0.1:8765/link/state", "PUT"]]);
  assert.ok(calls.every((c) => c[2] === key));
  await s.companionDisconnect();
  assert.equal((await s.companionStatus()).connected, false);
});

test("spelling check and API connection test", async () => {
  const xml = (q) => `<?xml version="1.0"?><eSpellResult><Database>pubmed</Database><Query>x</Query><CorrectedQuery>${q}</CorrectedQuery></eSpellResult>`;
  const parseXml = (source) => {
    const root = searches.parseXml(source);
    const find = (node, tag) => (node.tag === tag ? [node] : (node.content || []).filter((c) => typeof c === "object").flatMap((c) => find(c, tag)));
    const el = (node) => ({ nodeName: node.tag, textContent: (node.content || []).map((c) => (typeof c === "string" ? c : el(c).textContent)).join(""),
      getElementsByTagName: (t) => find(node, t).map(el) });
    return { documentElement: el(root) };
  };
  const answer = (q) => async () => ({ ok: true, status: 200, text: async () => xml(q) });
  assert.deepEqual(await suggestTopicSpelling("protien design", { fetch: answer("protein design"), parseXml }), { suggestion: "protein design" });
  assert.deepEqual(await suggestTopicSpelling("protein design", { fetch: answer("protein design"), parseXml }), { suggestion: null });
  assert.deepEqual(await suggestTopicSpelling("KRAS G12C", { fetch: answer("kras g12"), parseXml }), { suggestion: null });
  await assert.rejects(suggestTopicSpelling("x", { fetch: offline, parseXml }), /Couldn't check wording/);
  assert.match((await checkApiConnection({ backend: "api" })).message, /^Choose an API provider/);
  const reply = (status, body) => async () => ({ ok: status < 300, status, type: "basic", json: async () => body });
  assert.equal((await checkApiConnection({ backend: "api", baseUrl: "https://x.invalid/v1", apiKey: "k", model: "m" },
    { fetch: reply(200, { choices: [{ message: { content: "OK" } }] }) })).ok, true);
  assert.match((await checkApiConnection({ backend: "anthropic", baseUrl: "https://x.invalid/v1", apiKey: "k", model: "m" },
    { fetch: reply(401, {}) })).message, /^Authentication was rejected/);
});

test("digest extras and the old site import offer", async () => {
  const { services: s, store } = await services();
  assert.deepEqual(await s.findOldSite(), { found: false, needsReplace: false });
  await assert.rejects(s.importOldSite({}), /No reading desk from the earlier website/);
  await s.saveProfile(fictional());
  const { digestId } = await s.brew({ mode: "minimal" });
  const extras = await store.getValue(DIGEST_EXTRAS(digestId));
  assert.equal(extras.feedGeneratedAt, golden.feed.generated_at);
  assert.equal(typeof extras.summarizer, "string");
});

test("cards carry figures, versions, open copies and commentaries with safe links", async () => {
  const { toDigestItem } = await import("./real-services.mjs");
  const { versionLinkView } = await import("./digest.mjs");
  const record = { key: "k1", section: "research", title: "Fictional lattice folding", url: "https://example.org/a",
    abstract: "", source: "Fictional Journal", facts: { ctype: "review" }, metadata: { abstract_missing: { reason: "unavailable" } },
    figure: { url: "https://img.example.org/f.png", kind: "graphical_abstract", alt: "", label: "Graphical abstract" },
    companions: [{ title: "Commentary on folding", url: "https://example.org/c", publication_label: "News & Views" },
      { title: "Bad link", url: "javascript:alert(1)", publication_label: "Editorial" }] };
  const extra = { versionLinks: [versionLinkView({ venue: "bioRxiv", doi: "10.1101/2026.01.01.1", is_preprint: true, key: "k2" }),
    versionLinkView({ venue: "Elsewhere", url: "javascript:void(0)", key: "k3" })],
    openCopy: { url: "https://arxiv.org/abs/2601.00001", label: "Read preprint on arXiv" }, selectionReason: "protected published-journal slot" };
  const item = toDigestItem(text, record, { key: "k1", extra, vote: { grade: 70 }, gradeOf: (k) => (k === "k2" ? 100 : k === "k3" ? 70 : null) });
  assert.equal(item.typeLabel, text.contentTypeLabel("review"));
  assert.equal(item.figure.label, "Graphical abstract");
  assert.deepEqual(item.versionLinks.map((v) => [v.lead, v.href]), [["Preprint version on", "https://doi.org/10.1101/2026.01.01.1"], ["Also published in", ""]]);
  assert.equal(item.openCopy.label, "Read preprint on arXiv");
  assert.deepEqual(item.relatedCommentaries.map((c) => c.title), ["Commentary on folding"]);
  assert.deepEqual(item.versionNotes, [{ venue: "bioRxiv", gradeLabel: "Must read" }]);
  assert.equal(item.selectionNote, text.selectionNote("protected published-journal slot"));
  assert.match(item.abstractMissing, /^Not available: /);
  assert.equal(toDigestItem(text, { ...record, figure: { url: "javascript:x", label: "Article image" } }, { key: "k1" }).figure, null);
});

test("cards carry the brew's why-this-pick reasons and topic-term evidence", async () => {
  const { toDigestItem } = await import("./real-services.mjs");
  const record = { key: "k1", section: "research", title: "Fictional lattice folding", url: "https://example.org/a",
    abstract: "Lattice proteins fold.", source: "Fictional Journal", facts: { ctype: "article" }, metadata: {} };
  const support = { status: "text_supported", topic: "lattice protein folding", term: "lattice protein folding",
    quote: "Lattice proteins fold.", origin: "abstract", title_only: false };
  const extra = { whyShown: ["Strong topic match", "Reliable source", "Fresh development"], topicSupport: support };
  const item = toDigestItem(text, record, { key: "k1", pick: { primaryFacet: "lattice protein folding" }, extra });
  assert.deepEqual(item.whyShown, ["Strong topic match", "Reliable source", "Fresh development"]);
  assert.deepEqual(item.topicSupport, support);
  assert.equal(item.interest, "lattice protein folding");
  assert.equal(item.reasonLine, "");
  // No matching interest: display.reason_line names the first reason instead.
  const bare = toDigestItem(text, { ...record, section: "world" }, { key: "k1", extra: { whyShown: ["Relevant to your profile"] } });
  assert.equal(bare.reasonLine, "Shown for Relevant to your profile");
  assert.equal(bare.topicSupport, null);
  // Digests recorded before these extras existed keep the fallback.
  const old = toDigestItem(text, record, { key: "k1" });
  assert.deepEqual([old.whyShown, old.topicSupport, old.reasonLine], [[], null, ""]);
});

test("the personal searches' vectors are kept between brews, per vector space, for a while", async () => {
  const store = openStore(memoryAdapter());
  const day = 86400000;
  let embedded = [];
  const embed = async (texts) => { embedded.push(...texts); return texts.map((t) => Float32Array.from([t.length, 1])); };
  const run = (texts, { now = NOW, tag = "m1" } = {}) => keptPassageVectors(texts, { store, tag, now, embed });
  const first = await run(["alpha", "beta", "alpha"]);
  assert.deepEqual(embedded, ["alpha", "beta"]);
  assert.equal(first.vectors.length, 3);
  assert.deepEqual(Array.from(first.vectors[2]), [5, 1]);
  embedded = [];
  const again = await run(["beta", "alpha", "gamma"], { now: NOW + day });
  assert.deepEqual(embedded, ["gamma"]);
  assert.deepEqual(again.vectors.map((v) => v[0]), [4, 5, 5]);
  embedded = [];
  await run(["alpha"], { tag: "m2", now: NOW + day });
  assert.deepEqual(embedded, ["alpha"], "another model bundle embeds again");
  embedded = [];
  await run(["alpha", "beta"], { tag: "m2", now: NOW + (1 + SEARCH_VECTOR_DAYS + 1) * day });
  assert.deepEqual(embedded, ["alpha", "beta"], "unused past SEARCH_VECTOR_DAYS");
  const saved = await store.getValue("searchVectors");
  assert.deepEqual(Object.keys(saved.entries).length, 2, "stale entries are dropped");
});
