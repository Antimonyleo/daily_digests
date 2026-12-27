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
import { SELECT_DEFAULTS } from "./select.mjs";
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
function inProcessWorker(store, { feedTransform = (f) => f, fetch = offline, reader } = {}) {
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
          buildReader: async () => reader ?? (await loadDemoFeed({ base: new URL("./", import.meta.url).href, fetcher: fileFetcher })).reader,
          readerCacheKey, settingsFields,
          loadEmbedder: async () => ({ embedQueries: async (t) => t.map(() => new Float32Array(384).fill(1 / Math.sqrt(384))),
            embedPassages: async (t) => t.map(() => new Float32Array(384).fill(1 / Math.sqrt(384))) }),
        }).then((result) => send({ type: "done", result }), (error) => send({ type: "error", kind: error.kind || "failed", message: error.message }));
      },
    };
  };
}

const withoutSources = ({ source_specs, ...feed }) => feed; // eslint-disable-line no-unused-vars

async function services({ store = openStore(memoryAdapter()), clock = { t: NOW }, worker, fetch = offline, ...rest } = {}) {
  return { store, clock, services: checkServices(await createRealServices({ store, now: () => clock.t, fetch, release: null,
    makeWorker: worker || inProcessWorker(store, { feedTransform: withoutSources }),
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
  assert.equal((await s.feedbackStats()).topicRatings, 0);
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
  assert.equal(stats.topicRatings, 1);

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
  assert.deepEqual(Object.fromEntries(Object.entries(ui.sections).map(([k, v]) => [k, v.on])), { industry: true, ai: true, regulatory: true, world: false,
    opportunities: false, events: false });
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

test("papers publish when funding sources fail, but never replace funding already in today's digest", async () => {
  const store = openStore(memoryAdapter());
  let answered = false;
  const { reader } = await loadDemoFeed({ base: new URL("./", import.meta.url).href, fetcher: fileFetcher });
  const enabled = { ...SELECT_DEFAULTS.enabled, ...reader.settings?.enabled, opportunities: true };
  const { services: s, clock } = await services({ store, worker: inProcessWorker(store, {
    reader: { ...reader, settings: { ...reader.settings, enabled } }, feedTransform: (f) => {
    const { source_specs, ...feed } = f; // eslint-disable-line no-unused-vars
    return { ...feed, sources: { ...feed.sources,
      "Fictional Grants": { section: "opportunities", kind: "nih_reporter", ok: answered, items: answered ? 1 : 0 } } };
  } }) });
  const ui = fictional();
  await s.saveProfile({ ...ui, sections: { ...ui.sections, opportunities: { on: true, max: 5 } },
    opportunityProfile: { career_stage: "Postdoctoral researcher", institution_type: "Nonprofit university", country: "United States", applicant_role: "Fellow" } });
  const brew = async () => { clock.t += 1000; return s.getDigest((await s.brew({ mode: "full" })).digestId); };
  const first = await brew();
  assert.ok(first.items.some((it) => it.section === "research"));
  assert.deepEqual(first.failedDeadlineSections, ["opportunities"]);
  // Failing again changes nothing the reader had, so it may publish again.
  assert.deepEqual((await brew()).failedDeadlineSections, ["opportunities"]);
  answered = true;
  const good = await brew();
  assert.deepEqual(good.failedDeadlineSections, []);
  // Today's digest now lists a call: a later failure must keep it.
  const readDigest = store.digest, saved = await store.digest(good.id);
  store.digest = async () => ({ ...saved, picks: [...saved.picks, { key: "call", section: "opportunities" }] });
  answered = false;
  await assert.rejects(brew(), (e) => e.kind === "degraded" && /^Funding source coverage is degraded/.test(e.message));
  store.digest = readDigest;
  assert.equal((await store.digest(good.id)).runId, saved.runId);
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
  assert.ok(Array.isArray(extras.researchByTopic));
  assert.deepEqual((await s.getDigest(digestId)).researchByTopic, extras.researchByTopic);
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

// ---- Phase 2: funding and events ----------------------------------------------------------------

const fundingRecord = (over = {}) => ({ key: "opp-1", title: "Seed grants for laboratory methods", url: "https://example.org/call",
  source: "Northwind Science Foundation", section: "opportunities", published_at: "2026-12-10T00:00:00Z",
  abstract: "A fictional call.", metadata: { deadline: "2027-01-20", amount_max: 50000, currency: "USD", official: true,
    deadlines: [{ date: "2027-01-05", label: "Letter of intent" }] }, ...over });
const eventRecord = (over = {}) => fundingRecord({ key: "evt-1", title: "Imaging workshop", section: "events",
  metadata: { record_type: "event", deadline: "2026-11-30", event_start: "2027-02-14", event_end: "2027-02-16",
    location: "Lyon, France", format: "hybrid" }, ...over });

test("funding and events cards carry the brew's facts, Interested and Mark known", async () => {
  const { toDigestItem, opportunityView } = await import("./real-services.mjs");
  const today = "2026-12-15";
  const display = { kind: "funding", status: "Open", deadline: "2027-01-20", amount: "Up to $50,000",
    eligibility: "Potentially eligible", eligibility_reason: "Country matches", eligibility_note: "Country matches",
    event_dates: "", location: "Not stated", format: "", official: "Verified official source" };
  const item = toDigestItem(text, fundingRecord(), { key: "opp-1", todayId: today, extra: { opportunity: display }, interested: true });
  assert.equal(item.opportunity.deadlineLabel, "Jan 20, 2027");
  assert.equal(item.opportunity.deadlineIso, "2027-01-20");
  assert.deepEqual(item.opportunity.tracked, { iso: "2027-01-05", label: "Jan 5, 2027", word: "Closes", kind: "Funding" });
  assert.equal(item.opportunity.eligibility, "Potentially eligible");
  assert.equal(item.interested, true);
  assert.equal(item.known, false);
  // Without the brew's facts (an older digest) the record's own facts stand, eligibility unverified.
  const older = toDigestItem(text, eventRecord(), { key: "evt-1", todayId: today,
    displayOf: record => ({ kind: "event", deadline: record.metadata.deadline, event_dates: "2027-02-14–2027-02-16", location: "Lyon, France", format: "Hybrid" }) });
  assert.equal(older.opportunity.kind, "event");
  assert.equal(older.opportunity.eligibility, "Eligibility needs verification");
  assert.equal(older.opportunity.eventDatesLabel, "Feb 14–16, 2027");
  assert.deepEqual(older.opportunity.tracked, { iso: "2027-02-14", label: "Feb 14, 2027", word: "Starts", kind: "Event" });
  // Research cards carry none of it.
  const research = toDigestItem(text, fundingRecord({ section: "research" }), { key: "r", todayId: today });
  assert.equal("opportunity" in research || "interested" in research, false);
  assert.equal(opportunityView(null), null);
});

test("Interested, Mark known, tracked deadlines, calendar file and Pip notes use the reader's store", async () => {
  const clock = { t: Date.parse("2026-12-15T09:00:00Z") };
  const teaCalls = [];
  const { services: s, store } = await services({ clock, teaDeck: async (args) => { teaCalls.push(args.digestId); return ["Lab joke — fictional.", 7, "Tiny fact — fictional."]; } });
  await store.setSettings({ timeZone: "UTC" });
  for (const record of [fundingRecord(), eventRecord(), fundingRecord({ key: "opp-2", title: "Undated call", metadata: { status: "recurring" } }),
    fundingRecord({ key: "paper", section: "research" })]) {
    await store.setInterested(record, true);
    await store.setInterested(record.key, false);
  }
  await s.setInterested("opp-2", true);
  await s.setInterested("evt-1", true);
  await s.setInterested("opp-1", true);
  await assert.rejects(s.setInterested("paper", true), (e) => e.kind === "invalid");
  const tracked = await s.trackedDeadlines();
  assert.deepEqual(tracked.map((r) => [r.key, r.dateWord, r.dateIso]), [
    ["opp-1", "Closes", "2027-01-05"], ["evt-1", "Starts", "2027-02-14"], ["opp-2", "Deadline", ""]]);
  assert.equal(tracked[0].kind, "Funding");
  assert.equal(tracked[0].source, "Northwind Science Foundation");
  assert.equal(tracked[1].location, "Lyon, France");
  assert.equal(tracked[2].dateLabel, "Recurring call; see the official page for this round");
  // No matching profile: eligibility is never claimed.
  assert.ok(tracked.every((r) => r.eligibility === "Eligibility needs verification"));
  await s.setInterested("evt-1", false);
  assert.deepEqual((await s.trackedDeadlines()).map((r) => r.key), ["opp-1", "opp-2"]);
  // Mark known is the reader's own mark, kept in the store.
  await s.setKnown("opp-1", true);
  assert.deepEqual((await store.dump()).known.map((k) => k.key), ["opp-1"]);
  await s.setKnown("opp-1", false);
  assert.deepEqual((await store.dump()).known, []);
  await assert.rejects(s.setKnown("paper", true), (e) => e.kind === "invalid");
  // Add to calendar: an .ics file made here; an item with no date says so.
  const { filename, blob } = await s.calendarFile("evt-1");
  assert.equal(filename, "dailydigest-evt-1.ics");
  const ics = await blob.text();
  assert.match(ics, /DTSTART;VALUE=DATE:20270214\r\nDTEND;VALUE=DATE:20270217/);
  await assert.rejects(s.calendarFile("opp-2"), (e) => e.kind === "invalid" && /no date/.test(e.message));
  // Pip: the day's deck, strings only.
  assert.deepEqual(await s.teaNotes("2026-12-15"), ["Lab joke — fictional.", "Tiny fact — fictional."]);
  assert.deepEqual(teaCalls, ["2026-12-15"]);
});

test("the matching details round-trip through settings and are required with a deadline section", async () => {
  const { services: s, store } = await services();
  const ui = { ...fictional(), sections: { ...fictional().sections, events: { on: true, max: 4 } } };
  await assert.rejects(s.saveProfile(ui), (e) => e.errors.map((x) => x.field).join() ===
    "opportunity_career_stage,opportunity_institution_type,opportunity_country,opportunity_applicant_role");
  const saved = await s.saveProfile({ ...ui, opportunityProfile: { career_stage: " Postdoctoral researcher ", institution_type: "Nonprofit university",
    country: "France", applicant_role: "Fellow", event_types: ["conference", " workshop "], minimum_lead_days: 21 } });
  assert.deepEqual(saved.sections.events, { on: true, max: 4 });
  assert.equal(saved.sections.opportunities.on, false);
  assert.deepEqual(saved.opportunityProfile, { career_stage: "Postdoctoral researcher", institution_type: "Nonprofit university", country: "France",
    applicant_role: "Fellow", opportunity_types: [], event_types: ["conference", "workshop"], event_regions: [], event_formats: [], minimum_lead_days: 21 });
  const settings = await store.getSettings();
  assert.equal(settings.enabled.events, true);
  assert.equal(settings.top.events, 4);
  assert.equal(settings.opportunityProfile.country, "France");
  assert.equal(settingsFields(settings).include_events, true);
  // Switching both sections off keeps the details for later.
  await s.saveProfile({ ...saved, sections: { ...saved.sections, events: { on: false, max: 4 } } });
  assert.equal((await store.getSettings()).opportunityProfile.country, "France");
  // An imported profile's extra fields (citizenship, travel support) survive a save.
  await store.setSettings({ ...(await store.getSettings()), opportunityProfile: { ...settings.opportunityProfile, citizenship_or_residency: "EU", requires_travel_support: true } });
  await s.saveProfile({ ...(await s.getProfile()), name: "Ada" });
  assert.equal((await store.getSettings()).opportunityProfile.citizenship_or_residency, "EU");
});

test("only an explicitly selected desktop method sends picks, with per-item fallback and no browser key", async () => {
  const store = openStore(memoryAdapter());
  const calls = [], key = "fictional-link-key-1234567890123456789";
  const fetch = async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, init, body });
    const result = body ? {
      summaries: { 1: "Key finding: A desktop summary.\nWhy read: Example.\nCaveat: Test only.", 999: "Unrequested." },
      provenance: { 1: body.backend, 999: body.backend },
    } : { ok: true, capabilities: { summarize: ["claude_cli", "codex_cli", "api"] } };
    return { ok: true, text: async () => JSON.stringify(result) };
  };
  const { services: s } = await services({ store, fetch, worker: inProcessWorker(store, {
    fetch, feedTransform: withoutSources }) });
  const select = (backend) => s.saveProfile({ ...fictional(), apiKey: "never-forward-this", summary: { backend } });
  await s.companionConnect({ address: "http://127.0.0.1:8765/link", key });
  await select("claude_cli"); // an imported legacy preference alone is not an opt-in
  const local = await s.brew();
  assert.equal(local.summarizer, "Extractive (local, no AI)");
  assert.equal(calls.length, 1);
  for (const backend of ["claude_cli", "codex_cli", "api"]) {
    await select("desktop:" + backend);
    assert.equal((await s.getProfile()).summary.backend, "desktop:" + backend);
    const result = await s.brew();
    const { url, init, body } = calls.at(-1);
    assert.equal(url, "http://127.0.0.1:8765/link/summarize");
    assert.equal(init.headers["X-DailyDigest-Token"], key);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.doesNotMatch(init.body, /never-forward-this|fictional-link-key|Ada"/);
    assert.equal(body.backend, backend);
    assert.equal(body.items.length, result.count);
    assert.deepEqual(body.profile, { bio: fictional().bio, keywords: ["Protein design", "Lipid nanoparticles"] });
    assert.deepEqual(Object.keys(body.items[0]).sort(), ["abstract", "authors", "id", "published_at", "section", "source", "title", "url"]);
    assert.ok(body.items.every((x, i) => x.id === i + 1 && [...x.abstract].length <= 1500));
    const digest = await s.getDigest(result.digestId);
    assert.equal(digest.items[0].summary.keyFinding, "A desktop summary.");
    assert.equal(digest.items.length, local.count);
    assert.match(result.summarizer, new RegExp("desktop app.*" + (result.count - 1) + " extractive"));
  }
  await select("desktop:anthropic"); // unavailable, even with a saved browser API key
  assert.match((await s.brew()).summarizer, /^Extractive/);
  await s.companionDisconnect();
  await select("desktop:codex_cli");
  assert.match((await s.brew()).summarizer, /^Extractive/);
  assert.equal(calls.filter(c => c.body).length, 3);
});

test("desktop summaries abort the pending request, and connection errors fall back locally", async () => {
  const { desktopSummaries } = await import("./real-services.mjs");
  const store = openStore(memoryAdapter());
  const { services: s } = await services({ store, fetch: async () => ({ ok: true,
    text: async () => JSON.stringify({ ok: true, capabilities: { summarize: ["codex_cli"] } }) }) });
  await s.companionConnect({ address: "http://localhost:8765/link", key: "k".repeat(32) });
  const records = [{ seq: 2.5, title: "A paper", abstract: "Science. ".repeat(400) }];
  const profile = { bio: "bio".repeat(200), keywords: Array(25).fill("interest"), name: "Private" };
  const controller = new AbortController();
  let request, payload;
  const fetch = async (_, init) => {
    if (!init.body) return { ok: true, text: async () => JSON.stringify({ ok: true, capabilities: { summarize: ["codex_cli"] } }) };
    request = init.signal;
    payload = JSON.parse(init.body);
    controller.abort();
    throw new Error("stopped");
  };
  await assert.rejects(desktopSummaries(records, profile, "codex_cli", { store, fetch, signal: controller.signal }), text.SummaryCancelled);
  assert.equal(request.aborted, true);
  assert.equal(payload.profile.bio.length, 400);
  assert.equal(payload.profile.keywords.length, 20);
  assert.equal(payload.items[0].abstract.length, 1500);
  const fallback = await desktopSummaries(records, profile, "codex_cli", { store, fetch: offline });
  assert.equal(fallback.provenance.get(2.5), "extractive_fallback");
  assert.ok(fallback.summaries.get(2.5));
});

test("a warm desktop Brew only retries missing summaries until the provider or profile changes", async () => {
  const store = openStore(memoryAdapter()), requests = [];
  let identity = "model-a";
  const fetch = async (_, init) => {
    const body = init.body && JSON.parse(init.body);
    const result = { ok: true, capabilities: { summarize: ["codex_cli"] }, provider_identities: { codex_cli: identity } };
    if (body) {
      requests.push(body.items.map(r => r.title));
      const rows = requests.length === 1 ? body.items.slice(1) : body.items;
      result.summaries = Object.fromEntries(rows.map(r => [r.id, "Summary from " + identity]));
      result.provenance = Object.fromEntries(rows.map(r => [r.id, "codex_cli"]));
    }
    return { ok: true, text: async () => JSON.stringify(result) };
  };
  const { services: s } = await services({ store, fetch, worker: inProcessWorker(store, {
    fetch, feedTransform: withoutSources }) });
  await s.companionConnect({ address: "http://localhost:8765/link", key: "k".repeat(32) });
  await s.saveProfile({ ...fictional(), summary: { backend: "desktop:codex_cli" } });
  const first = await s.brew();
  assert.ok(first.count > 1);
  assert.equal(requests[0].length, first.count);
  const warm = await s.brew();
  assert.deepEqual(requests[1], [requests[0][0]]);
  assert.equal(warm.summarizer, "Codex via desktop app");
  await s.brew();
  assert.equal(requests.length, 2);
  identity = "model-b";
  await s.brew();
  assert.deepEqual(requests[2], requests[0]);
  await s.saveProfile({ ...await s.getProfile(), bio: "A different research question." });
  await s.brew();
  assert.deepEqual(requests[3], requests[0]);
});

test("a failed backup export keeps the previous export time and unsaved change count", async () => {
  const { services: s } = await services({ backup: { exportBackup: async () => { throw new Error("Export failed"); } } });
  await s.start();
  await s.saveProfile(fictional());
  const before = (await s.start()).backup;
  assert.ok(before.changesSince > 0);
  await assert.rejects(s.exportBackup(), /Export failed/);
  assert.deepEqual((await s.start()).backup, before);
});

test("a browser blocking desktop pairing leaves the desk disconnected and offers a local option", async () => {
  const { services: s } = await services({ fetch: offline });
  await assert.rejects(s.companionConnect({ address: "http://127.0.0.1:8765/link", key: "k".repeat(40) }),
    (e) => e.kind === "offline" && /Firefox/.test(e.message) && /local summaries/.test(e.message));
  assert.equal((await s.companionStatus()).connected, false);
});

test("opening Digest and Saved never loads a backup, credentials or embedding caches", async () => {
  const adapter = memoryAdapter();
  const store = openStore(adapter);
  const { services: s } = await services({ store });
  await s.saveProfile(fictional());
  const { digestId } = await s.brew({ mode: "full" });
  const key = (await store.digest(digestId)).picks[0].key;
  await s.setSaved(key, true);
  const transaction = adapter.transaction.bind(adapter);
  adapter.transaction = (names, mode, work) => {
    assert.ok(!names.some(n => ["vectors", "secrets"].includes(n)));
    return transaction(names, mode, t => work({ ...t, scan: name => {
      assert.notEqual(name, "kv");
      return t.scan(name);
    } }));
  };
  assert.ok((await s.getDigest(digestId)).items[0].saved);
  assert.equal((await s.listSaved()).items[0].key, key);
});

test("portable interests round-trip only the fields the reader can review", async () => {
  const { portableExport, parseInterests } = await import("./portable.mjs");
  const profile = { ...fictional(), authors: "Ada\nEllis", contextKeywords: "Folding",
    seedWorks: "A fictional paper", downweight: ["Politics"] };
  const source = (await services()).services;
  await source.saveProfile(profile);
  const original = await portableExport(source, "interests", "json");
  const data = JSON.parse(original.text);
  const draft = parseInterests({ ...data, name: "Other", apiKey: "ignored", summary: { backend: "api" } });
  const { services: dest, store } = await services();
  const base = await dest.saveProfile({ ...fictional(), name: "Local", apiKey: "local-only" });
  const saved = await dest.saveProfile({ ...base, ...draft });
  assert.equal(saved.name, "Local");
  assert.equal((await store.getSecrets())[API_KEY_SECRET], "local-only");
  assert.deepEqual(saved.summary, base.summary);
  assert.deepEqual(await portableExport(dest, "interests", "json"), original);
  assert.throws(() => parseInterests({ ...data, topics: [data.topics[0]] }), /100%/);
  assert.throws(() => parseInterests({ ...data, authors: [42] }));
  assert.throws(() => parseInterests({ format: "dailydigest-reader-v1" }), /backup/i);
});

test("Saved JSON merges once, preserves existing votes and dates, and needs no bulk inference", async () => {
  const { portableExport } = await import("./portable.mjs");
  const { services: s, store } = await services();
  await s.saveProfile(fictional());
  const { digestId } = await s.brew({ mode: "usual" });
  const paper = (await s.getDigest(digestId)).items.find(i => i.section === "research");
  await s.setSaved(paper.key, true);
  await s.rate(paper.key, 100);
  const [row] = JSON.parse((await portableExport(s, "saved", "json")).text);
  const added = { ...row, doi: "10.1234/new", url: "https://doi.org/10.1234/new", title: "New title", savedAt: NOW - 1 };
  await assert.rejects(s.importSaved([added, { ...row, url: "javascript:bad" }]));
  assert.equal((await s.listSaved()).total, 1);
  assert.equal(await s.importSaved([{ ...row, savedAt: 1 }, added, added]), 1);
  assert.equal(await s.importSaved([added]), 0);
  assert.equal((await s.listSaved()).items[0].grade, 100);
  assert.deepEqual(JSON.parse((await portableExport(s, "saved", "json")).text), [row, added]);
  const key = (await s.listSaved()).items[1].key;
  assert.ok(!(await store.missingVectors()).some(v => v.key === key));
  await s.rate(key, 70);
  assert.ok((await store.missingVectors()).some(v => v.key === key));
  const dest = (await services()).services;
  await dest.restoreBackup(await (await s.exportBackup()).blob.text());
  assert.deepEqual(await dest.listSaved(), await s.listSaved());
});

test("Top picks are frozen at Brew time for a single interest with topic feedback", async () => {
  const store = openStore(memoryAdapter());
  const vec = golden.scenarios[0].reader.profile[0];
  const reader = { profileMatrix: [vec] };
  const worker = inProcessWorker(store, { feedTransform: withoutSources, reader });
  const { services: s } = await services({ store, worker });
  await s.saveProfile({ ...fictional(), topics: [{ ...fictional().topics[0], priority: 100 }], bio: "" });
  for (let i = 0; i < 30; i++) {
    await store.vote({ key: `prior-${i}`, title: "Prior paper", section: "research" },
      { grade: 10, value: -1, at: NOW - 100 + i, vec });
    await store.addReason(`prior-${i}`, "already_known");
  }
  const { digestId } = await s.brew({ mode: "full" });
  const extras = () => store.getValue(DIGEST_EXTRAS(digestId));
  assert.equal((await extras()).researchHighlights, null);
  await store.vote({ key: "prior-0", title: "Prior paper", section: "research" },
    { grade: 100, value: 1, at: NOW, vec });
  await s.brew({ mode: "full" });
  const { researchHighlights } = await extras();
  assert.ok(researchHighlights.length);
  await store.clearVote("prior-0");
  const digest = await s.getDigest(digestId);
  const highlighted = digest.items.filter((it) => it.topPick);
  assert.deepEqual(highlighted.filter((it) => it.section === "research").map((it) => it.key), researchHighlights);
  assert.ok(highlighted.some((it) => it.section !== "research"));
});

test("only a confirmed cold Brew asks the site for the public model, without reader data", async () => {
  const requests = [];
  const { services: s } = await services({ serviceWorker: { controller: { postMessage: msg => requests.push(msg) } } });
  await s.start();
  await s.saveProfile(fictional());
  assert.deepEqual(requests, []);
  await s.brew();
  assert.deepEqual(requests, ["prepare-model"]);
  await s.brew();
  assert.deepEqual(requests, ["prepare-model"]);
});

test("study leaves an ungraded legacy neutral vote unrated but counts an explicit Hmmm", async () => {
  const { services: s, store } = await services();
  const item = { key: "legacy", section: "research" };
  await store.recordDigest({ digestId: "test", now: NOW, result: { picks: [{ item, section: "research" }] } });
  await store.vote(item, { value: 0, grade: null, at: NOW });
  const stats = await s.feedbackStats();
  assert.deepEqual(stats.useful, [{ digestId: "test", shown: 1, rated: 0, useful: 0 }]);
  assert.equal(stats.bad, 0);
  await store.vote(item, { value: -1, grade: 40, at: NOW + 1 });
  assert.deepEqual((await s.feedbackStats()).useful, [{ digestId: "test", shown: 1, rated: 1, useful: 0 }]);
});

test("OpenAlex is page-only by default, remembered on request and removable across tabs", async () => {
  const { services: s, store } = await services();
  const reload = async () => (await services({ store })).services;
  const key = "fictional-openalex-only";
  assert.equal(await s.openAlexAccess(), "");
  await s.saveProfile(fictional(), { openAlex: { key } });
  assert.equal(await s.openAlexAccess(), "page");
  assert.equal(await (await reload()).openAlexAccess(), "");
  assert.doesNotMatch(JSON.stringify(await store.getSecrets()), /fictional-openalex/);
  await s.saveProfile(fictional(), { openAlex: { remember: true } });
  const other = await reload();
  assert.equal(await other.openAlexAccess(), "saved");
  await other.saveProfile(fictional());
  assert.equal(await other.openAlexAccess(), "saved");
  await other.saveProfile(fictional(), { openAlex: { remember: false } });
  assert.equal(await other.openAlexAccess(), "page");
  assert.equal(await s.openAlexAccess(), "");
  await other.saveProfile(fictional(), { openAlex: { key, remember: true } });
  await s.saveProfile(fictional(), { openAlex: { remove: true, remember: true } });
  assert.equal(await other.openAlexAccess(), "");
  assert.doesNotMatch(JSON.stringify(await store.getSecrets()), /fictional-openalex/);
});

test("a remembered OpenAlex key never travels with a profile, backup, restore or recovery copy", async () => {
  const { services: s, store } = await services();
  const openAlex = { key: "fictional-openalex-only", remember: true };
  await s.saveProfile({ ...fictional(), apiKey: "other-credential" }, { openAlex });
  assert.doesNotMatch(JSON.stringify([await s.start(), await s.getProfile(), await store.getSettings()]), /fictional-openalex/);
  const standard = await (await s.exportBackup()).blob.text();
  const full = await (await s.exportBackup({ includeCredentials: true })).blob.text();
  assert.match(full, /other-credential/);
  assert.doesNotMatch(standard + full + await (await s.recoveryExport()).blob.text(), /fictional-openalex/);
  const restore = JSON.parse(full);
  restore.stores.secrets.push({ name: "READER_OPENALEX_KEY", value: "fictional-openalex-injected" });
  await s.restoreBackup(JSON.stringify(restore));
  assert.equal(await s.openAlexAccess(), "");
  assert.doesNotMatch(await (await s.recoveryCopyExport()).blob.text(), /fictional-openalex/);
  await s.saveProfile(fictional(), { openAlex });
  await s.startFresh();
  assert.equal(await s.openAlexAccess(), "");
  assert.doesNotMatch(await (await s.recoveryExport()).blob.text(), /fictional-openalex/);
});
