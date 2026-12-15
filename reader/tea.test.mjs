// Pip's tea break against the app's own decks (reader/fixtures/tea-golden.json,
// written by tests/test_reader_tea.py from fictional inputs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { TEA_FACTS, TEA_JOKES, DAILY_JOKES, DAILY_FACTS, dailyPick, shuffle, leastRecentlyShown, composeDeck, fallbackDeck,
  generatedJokes, brewObservations, corpusObservations, watchedTopics, teaDeck, sha256Hex, pyFixed } from "./tea.mjs";
import { openStore, memoryAdapter } from "./store.mjs";
import { exportBackup, restoreBackup } from "./backup.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/tea-golden.json", import.meta.url)));
const now = Date.parse(golden.now);

test("sha256 and Python's number formatting", () => {
  for (const text of ["", "abc", "joke|v1|ü", "x".repeat(1000)]) {
    assert.equal(sha256Hex(text), createHash("sha256").update(text).digest("hex"));
  }
  assert.deepEqual([12.5, 13.5, 0.125 * 100, 2.675, 91.49].map((x) => pyFixed(x, 0)), ["12", "14", "12", "3", "91"]);
  assert.equal(pyFixed(0.7125, 3), "0.713");
});

test("bank rotation, shuffles and composition match tea_break.py", () => {
  const sample = [...TEA_FACTS.slice(0, 4), ...TEA_JOKES.slice(0, 5), "From your brew — a card"];
  for (const day of golden.pure.days) {
    assert.deepEqual(dailyPick(TEA_JOKES, DAILY_JOKES, day.day, "joke"), day.jokes, day.day);
    assert.deepEqual(dailyPick(TEA_FACTS, DAILY_FACTS, day.day, "fact"), day.facts, day.day);
    assert.deepEqual(shuffle(sample, day.day, "joke-order"), day.shuffle, day.day);
    assert.deepEqual(composeDeck(day.jokes, day.facts, day.day), day.compose, day.day);
    assert.deepEqual(composeDeck(day.jokes.slice(0, 3), day.facts.slice(0, 2), day.day), day.compose_short, day.day);
  }
  const lrs = golden.pure.least_recently_shown;
  assert.deepEqual(leastRecentlyShown(TEA_JOKES, 12, lrs.last_shown, "joke"), lrs.jokes);
  assert.deepEqual(leastRecentlyShown(TEA_FACTS, 5, lrs.last_shown, "fact"), lrs.facts);
  assert.deepEqual(leastRecentlyShown(TEA_FACTS, 0, lrs.last_shown, "fact"), lrs.none);
  for (const [day, deck] of Object.entries(golden.fallback)) assert.deepEqual(fallbackDeck(day), deck, day);
});

test("generated jokes match tea_live.generated_jokes", () => {
  for (const c of golden.pure.generated) {
    assert.deepEqual(generatedJokes(c.count, c.day, new Set(c.exclude)), c.jokes, `${c.day} x${c.count}`);
  }
});

test("brew cards match tea_live.brew_observations", () => {
  for (const c of golden.brew) assert.deepEqual(brewObservations(c.input, { now }), c.expected, c.digest_id);
  assert.deepEqual(brewObservations(null), []);
  assert.deepEqual(brewObservations({ funnel: { window_days: "x" }, slate: 1, research: null }), [], "never throws");
});

test("feed cards and watched topics match tea_live.corpus_observations", () => {
  for (const c of golden.corpus) {
    assert.deepEqual(watchedTopics(c.profile), c.topics, c.name);
    assert.deepEqual(corpusObservations({ items: c.items, topics: c.topics, now, windowDays: c.window_days, limit: c.limit }),
      c.expected, c.name);
  }
  // A feed that does not reach back over the previous window makes no trend claim.
  const facets = golden.corpus.find((c) => c.name === "facets");
  const partial = corpusObservations({ items: facets.items, topics: facets.topics, now, coveredSince: now - 5 * 86400000 });
  assert.ok(!partial.some((card) => card.includes("Mentions of")));
  assert.deepEqual(corpusObservations({ items: [{ section: "research", first_seen: "garbage" }], topics: null, now }), []);
});

test("three weeks of decks are the app's, recorded in the store and kept by backups", async () => {
  const store = openStore(memoryAdapter());
  for (const step of golden.sequence.steps) {
    const deck = await teaDeck({ digestId: step.day, store, now, refresh: step.refresh, record: step.record,
      observations: { brew: step.brew, corpus: step.corpus } });
    assert.deepEqual(deck, step.deck, `${step.day} refresh=${step.refresh} record=${step.record}`);
  }
  assert.deepEqual(await store.teaNoteLastShown(), golden.sequence.last_shown);
  for (const [day, deck] of Object.entries(golden.sequence.decks)) assert.deepEqual(await store.teaDeckForDay(day), deck);
  const copy = openStore(memoryAdapter());
  await restoreBackup(copy, (await exportBackup(store)).text);
  assert.deepEqual(await copy.teaNoteLastShown(), golden.sequence.last_shown);
  await store.recordTeaDeck("2030-01-01", ["x"], { keepDays: 2 });
  assert.deepEqual(Object.keys(await store.getValue("teaDecks")).sort(), [golden.sequence.steps.at(-1).day, "2030-01-01"]);
});

test("the deck never breaks the page", async () => {
  const broken = { teaDeckForDay: async () => { throw new Error("blocked"); } };
  assert.deepEqual(await teaDeck({ digestId: "2026-12-15", store: broken }), golden.fallback["2026-12-15"]);
  assert.deepEqual(await teaDeck({ digestId: "not a day", store: broken }), []);
});

test("brew cards read what recordDigest saved", async () => {
  const store = openStore(memoryAdapter());
  const item = (key, source, published) => ({ key, source, section: key.startsWith("r") ? "research" : "industry",
    published_at: published, identity: [] });
  const pick = (it) => ({ id: it.key, section: it.section, item: it, score: 0.5, feature: { topic: 0.5 } });
  const items = [item("r1", "Nature", "2026-12-12T04:30:00+00:00"), item("i1", "Biz", null), item("r2", "Nature", null)];
  await store.vote(items[1], { value: 1, grade: 70, at: 1 });
  await store.recordDigest({ digestId: "2026-12-15", now, result: { picks: items.map(pick), consumedPins: [],
    funnel: { window_days: 4, recent_research_items: 40 }, notShown: [{ source: "Cell", score: 0.61, title: "x" }] } });
  const inputs = await store.teaBrewInputs("2026-12-15");
  assert.deepEqual(inputs, { funnel: { window_days: 4, recent_research_items: 40 }, slate: 3,
    research: [{ source: "Nature", published_at: "2026-12-12T04:30:00+00:00" }, { source: "Nature", published_at: null }],
    missed: [{ source: "Cell", score: 0.61 }], voteTotal: 1 });
  assert.deepEqual(brewObservations(inputs, { now }).map((c) => c.slice(17, 40)), ["Pip considered 40 resea",
    "The nearest miss was Ce", "Today's 2 papers came f", "Nature supplied 2 of th", "The oldest paper on tod",
    "You have graded 1 items"]);
  assert.deepEqual(await store.teaBrewInputs("2026-01-01"), { funnel: null, slate: 0, research: [], missed: [], voteTotal: 1 });
});
