// The reader writes each paper's text like the app: local summaries, card
// fields, provider prompts and parsing, fallbacks, Zotero and RIS.
// Golden: tests/test_reader_text.py (DAILYDIGEST_UPDATE_GOLDEN=1).
// Copy for AI and Copy summary are pinned to the page's own scripts
// (templates/_copy_for_ai.js.j2, _copy_summary.js.j2) run on a small fake page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  analyzeContribution, articleDoi, authorDisplay, buildPrompt, cardText, contentRole, copySummaryText,
  displaySourceName, extractiveSummary, feedPublicationKind, friendlyDate, itemPromptForAI, metaLine,
  normalizeCachedSummary, parseIdSummaryMap, publicationLabel, readerContext, reasonLine, researchEvidence, ris,
  safeUrl, sectionPromptForAI, selectionNote, stripFeedMetadata, summarizeItems, zoteroItem,
} from "./text.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/text-golden.json", import.meta.url), "utf8"));
const records = golden.records;
const profiles = golden.profiles;
const reader = (i) => readerContext(profiles[i]);
const P1 = profiles[1];

golden.items.forEach((want, n) => {
  const record = records[n];
  test(`paper ${record.seq}: summaries, role and labels match the app`, () => {
    assert.equal(contentRole(record), want.role);
    assert.equal(publicationLabel(record), want.label);
    assert.equal(feedPublicationKind(record.abstract), want.kind);
    assert.equal(stripFeedMetadata(record.abstract), want.clean);
    profiles.forEach((_, i) => assert.equal(extractiveSummary(record, reader(i)), want.extractive[i], `profile ${i}`));
    assert.deepEqual(analyzeContribution(record.title, want.clean, reader(1).facets), want.contribution);
    assert.deepEqual(researchEvidence(record), want.evidence);
  });
  test(`paper ${record.seq}: card text, Zotero item and RIS match the app`, () => {
    const card = cardText(record, { summary: want.extractive[1], referenceDay: golden.reference_day,
      ranking: { ...record.ranking, ...want.evidence }, facets: P1.canonical_facets, readerTerms: P1.keywords });
    assert.deepEqual(card, want.card);
    assert.deepEqual(zoteroItem(record), want.zotero);
    assert.equal(ris(want.zotero), want.ris);
  });
});

test("provider prompts are the app's, byte for byte", () => {
  golden.prompts.forEach((want, i) => {
    const got = buildPrompt(records, reader(i));
    assert.equal(got.system, want.system, `profile ${i}`);
    assert.equal(got.user, want.user, `profile ${i}`);
  });
});

const settingsOf = (s) => ({ backend: s.llm_backend, apiKey: s.llm_api_key, model: s.llm_model, baseUrl: s.llm_base_url });
const SETTINGS = {
  api: { llm_backend: "api", llm_api_key: "sk-fictional-test", llm_model: "gpt-4o-mini", llm_base_url: "https://api.openai.com/v1" },
  anthropic: { llm_backend: "anthropic", llm_api_key: "sk-ant-fictional-test", llm_model: "claude-haiku-4-5-20251001",
    llm_base_url: "https://api.anthropic.com/v1/" },
  custom: { llm_backend: "api", llm_api_key: "fictional", llm_model: "fictional/model-1",
    llm_base_url: "https://openrouter.example/api/v1//" },
  nokey: { llm_backend: "api", llm_api_key: "", llm_model: "gpt-4o-mini", llm_base_url: "https://api.openai.com/v1" },
};

for (const scenario of golden.scenarios) {
  test(`provider summaries: ${scenario.name}`, async () => {
    const answers = [...scenario.responses];
    const sent = [];
    const fetch = async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      assert.equal(init.credentials, "omit");
      const answer = answers.shift();
      if (answer.error === "ReadTimeout") throw new DOMException("The operation was aborted.", "AbortError");
      if (answer.error) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => answer.data };
    };
    const timeouts = [];
    const got = await summarizeItems(scenario.items.map((i) => records[i]), profiles[scenario.profile], {
      settings: settingsOf(SETTINGS[scenario.settings]), fetch, now: () => 0,
      onRequest: (request) => timeouts.push(request.timeout) });
    assert.equal(sent.length, scenario.requests.length);
    scenario.requests.forEach((want, i) => {
      const browserOnly = want.url === "https://api.anthropic.com/v1/messages"
        ? { "anthropic-dangerous-direct-browser-access": "true" } : {};
      assert.equal(sent[i].url, want.url);
      assert.deepEqual(sent[i].headers, { ...want.headers, ...browserOnly });
      assert.deepEqual(sent[i].body, want.body);
      assert.equal(timeouts[i], want.timeout);
    });
    assert.deepEqual(Object.fromEntries([...got.summaries].map(([k, v]) => [String(k), v])), scenario.summaries);
    assert.deepEqual(Object.fromEntries([...got.provenance].map(([k, v]) => [String(k), v])), scenario.provenance);
    assert.deepEqual(got.diagnostics, scenario.diagnostics);
  });
}

test("a provider gets only the selected papers' text and the short profile", async () => {
  let body = "";
  const fetch = async (_url, init) => {
    body = init.body;
    return { ok: false, status: 500, json: async () => ({}) };
  };
  await summarizeItems(records.slice(0, 2), { ...P1, name: "Private Name", authors_of_interest: ["Secret Lab"] },
    { settings: settingsOf(SETTINGS.api), fetch, now: () => 0 });
  for (const absent of ["Private Name", "Secret Lab", "Ada Lovelace", records[0].url]) assert.ok(!body.includes(absent), absent);
  assert.ok(body.includes("I design proteins"));
});

test("without a key or provider nothing is fetched", async () => {
  const fetch = async () => assert.fail("no request without a configured provider");
  for (const settings of [{}, { backend: "api" }, { backend: "claude_cli", apiKey: "x" }, { backend: "extractive", apiKey: "x" }]) {
    const got = await summarizeItems(records.slice(0, 3), P1, { settings, fetch });
    assert.deepEqual([...got.provenance.values()], ["extractive", "extractive", "extractive"]);
  }
});

test("a slow provider is abandoned at the timeout and the paper stays local", async () => {
  const fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  const got = await summarizeItems(records.slice(0, 1), P1, {
    settings: { ...settingsOf(SETTINGS.api), budgetSeconds: 0.05 }, fetch, now: () => 0 });
  assert.equal(got.provenance.get(1), "extractive_fallback");
  assert.equal(got.summaries.get(1), extractiveSummary(records[0], reader(1)));
});

test("helpers match the app on edge cases", () => {
  for (const [text, want] of golden.strip) assert.equal(stripFeedMetadata(text), want);
  for (const [summary, section, context, want] of golden.normalize) {
    assert.equal(normalizeCachedSummary(summary, section, { context }), want);
  }
  for (const [raw, want] of golden.parse) {
    let got;
    try {
      got = { ok: Object.fromEntries([...parseIdSummaryMap(raw)].map(([k, v]) => [String(k), v])) };
    } catch {
      got = { error: true };
    }
    assert.deepEqual(got, want, raw);
  }
  for (const [raw, want] of golden.authors) assert.deepEqual(authorDisplay(raw), want, raw.slice(0, 60));
  for (const [value, want] of golden.dois) assert.equal(articleDoi(value), want, String(value));
  for (const [url, want] of golden.urls) assert.equal(safeUrl(url), want, url);
  for (const [value, ref, want] of golden.dates) assert.deepEqual(friendlyDate(value, ref), want, String(value));
  for (const [name, want] of golden.sources) assert.equal(displaySourceName(name), want, name);
  for (const [facet, options, want] of golden.reasons) {
    assert.equal(reasonLine(facet, { highProfile: options.high_profile, journal: options.journal,
      whyShown: options.why_shown, tags: options.tags }), want);
  }
  for (const [reason, want] of golden.selection) assert.equal(selectionNote(reason), want, reason);
});

// ---------------------------------------------------------------------------
// The page's own clipboard scripts, on a fake page built from the same cards.
// ---------------------------------------------------------------------------

const PAGE = "https://reader.example/digest";
const hrefOf = (card) => (card.url === "#" ? `${PAGE}#` : card.url);
const cards = golden.items.map((item) => item.card);

function runPageScript(name, buttons, { language, date = "" } = {}) {
  const source = readFileSync(new URL(`../templates/${name}`, import.meta.url), "utf8");
  let copied = null;
  const navigator = { language, clipboard: { writeText: async (text) => { copied = text; } } };
  const document = {
    querySelectorAll: () => buttons,
    querySelector: (sel) => (sel === "#digest-date" ? { textContent: date } : null),
  };
  const noop = () => 0;
  new Function("document", "navigator", "getComputedStyle", "setTimeout", "clearTimeout", source)(
    document, navigator, () => ({ display: "block" }), noop, noop);
  return async (button) => {
    copied = null;
    await button.listeners.click();
    await new Promise((resolve) => setImmediate(resolve));
    return copied;
  };
}

const status = () => ({ textContent: "", remove() {} });
function fakeItem(card) {
  const fields = card.summary_fields;
  const labelled = [];
  if (fields["Key finding"] && fields["Why read"]) labelled.push(["Why read", fields["Why read"]]);
  if (fields["Key finding"] && fields.Caveat) labelled.push(["Caveat", fields.Caveat]);
  const button = (dataset) => ({ dataset, listeners: {}, textContent: "Copy", addEventListener(type, fn) { this.listeners[type] = fn; },
    closest: (sel) => (sel.includes(".item") ? item : null),
    parentElement: { querySelector: (sel) => (sel === "[role=status]" ? status() : null) } });
  const aiButton = button({ aiDate: card.published, aiAuthors: card.authors_full || card.authors, aiDoi: card.doi });
  const summaryButton = button({});
  const item = {
    hidden: false,
    dataset: { section: card.section },
    querySelector(sel) {
      if (sel === ".copy-for-ai[data-ai-item]") return aiButton;
      if (sel === ".title-link" || sel === ".title-link, .saved-title") return { href: hrefOf(card), textContent: card.title };
      if (sel === ".article-abstract .summary-text") return card.abstract ? { textContent: card.abstract } : null;
      if (sel === ".meta .venue") return card.source ? { textContent: card.source } : null;
      if (sel === ".meta, .saved-meta") return { textContent: metaLine(card) };
      if (sel === ".summary-primary .summary-text, .summary, .saved-summary") {
        const text = fields["Key finding"] || card.summary;
        return text ? { textContent: card.finding_segments.map((s) => s.text).join("") } : null;
      }
      if (sel === ".copy-status") return status();
      return null;
    },
    querySelectorAll: (sel) => (sel === "[data-summary-label]" ? labelled.map(([label, value]) => ({
      textContent: label + value,
      querySelector: (inner) => ({ textContent: inner === ".summary-label" ? label : value }),
    })) : []),
  };
  return { item, aiButton, summaryButton };
}

for (const language of ["en-US", "de-DE", ""]) {
  test(`Copy for AI writes the page's prompt (language "${language}")`, async () => {
    const fakes = cards.map(fakeItem);
    const click = runPageScript("_copy_for_ai.js.j2", fakes.map((f) => f.aiButton), { language });
    for (const [i, card] of cards.entries()) {
      const want = await click(fakes[i].aiButton);
      assert.equal(itemPromptForAI(card, { href: hrefOf(card), language }), want, `paper ${card.title}`);
      for (const section of ["events", "world"]) {
        const other = { ...card, section };
        const fake = fakeItem(other);
        const clickOther = runPageScript("_copy_for_ai.js.j2", [fake.aiButton], { language });
        assert.equal(itemPromptForAI(other, { href: hrefOf(other), language }), await clickOther(fake.aiButton));
      }
    }
    for (const [section, picked] of [["research", cards.filter((c) => c.section === "research")],
      ["industry", cards.filter((c) => c.section === "industry")], ["events", cards.slice(0, 2)],
      ["ai", cards.slice(0, 3)]]) {
      const fakesHere = picked.map(fakeItem);
      const sectionButton = { dataset: { aiScope: "section" }, listeners: {}, textContent: "Copy",
        addEventListener(type, fn) { this.listeners[type] = fn; },
        parentElement: { querySelector: (sel) => (sel === "[role=status]" ? status() : null) },
        closest: () => ({ dataset: { section }, querySelectorAll: () => fakesHere.map((f) => f.item),
          querySelector: () => ({ textContent: `  ${section} heading ` }) }) };
      const clickSection = runPageScript("_copy_for_ai.js.j2", [sectionButton], { language, date: "Dec 13 · Today" });
      const want = await clickSection(sectionButton);
      const got = sectionPromptForAI(picked.map((c) => ({ ...c, href: hrefOf(c) })),
        { section, name: `  ${section} heading `, date: "Dec 13 · Today", language });
      assert.equal(got.text, want, section);
    }
  });
}

test("Copy summary writes the page's text", async () => {
  const fakes = cards.map(fakeItem);
  const click = runPageScript("_copy_summary.js.j2", fakes.map((f) => f.summaryButton));
  for (const [i, card] of cards.entries()) {
    assert.equal(copySummaryText(card, { href: hrefOf(card) }), await click(fakes[i].summaryButton), card.title);
  }
});

test("the card's source line reads as the page shows it", () => {
  const card = { source: "Nature", authors: "Ada Lovelace", published_label: "Dec 1" };
  assert.equal(metaLine(card), "Nature · Ada Lovelace | Dec 1");
  assert.equal(metaLine({ ...card, authors: "" }), "Nature · Dec 1");
  assert.equal(metaLine({ ...card, source: "" }), "Ada Lovelace | Dec 1");
  assert.equal(metaLine(card, { listing: true }), "Nature · Ada Lovelace | Posted Dec 1");
  assert.equal(metaLine(card, { listing: true, listedEvent: true }), "Nature · Ada Lovelace");
  assert.equal(metaLine({ source: "Nature", authors: "", published_label: "" }), "Nature");
});

test("NIH cards, tracked dates and calendar links use the current official record without changing stored identity", async () => {
  const { trackedView, calendarFile } = await import("./ics.mjs");
  const url = "https://grants.nih.gov/grants/guide/pa-files/PAR-27-078.html";
  const current = "https://www.grants.gov/search-results-detail/359733";
  const record = { url, title: "Example", section: "opportunities", published_at: "2026-05-29T00:00:00Z",
    metadata: { grants_gov_id: "359733", deadline: "2027-02-03" } };
  assert.equal(cardText(record).url, current);
  assert.equal(trackedView({ record }, {}, { today: "2026-12-17" }).url, current);
  assert.ok(calendarFile(record).text.includes("URL:" + current));
  assert.equal(record.url, url);
  assert.equal(cardText({ ...record, published_at: "2024-11-06" }).url, url);
  assert.equal(cardText({ ...record, metadata: { grants_gov_id: "not-an-id" } }).url, url);
});

test("RIS preserves PubMed family names before initials without flipping normal author lists", () => {
  const pubmed = { title: "Sample", url: "https://pubmed.ncbi.nlm.nih.gov/123/", authors: "Arteaga A, de la Cruz GM, Li ABC" };
  const file = ris(zoteroItem(pubmed));
  assert.match(file, /AU  - Arteaga, A\r\nAU  - de la Cruz, GM\r\nAU  - Li, ABC/);
  assert.match(ris(zoteroItem({ ...pubmed, authors: "Ada Lovelace" })), /AU  - Lovelace, Ada/);
  assert.match(ris(zoteroItem({ ...pubmed, authors: "Jane Li", url: "https:\/\/example.org" })), /AU  - Li, Jane/);
});
