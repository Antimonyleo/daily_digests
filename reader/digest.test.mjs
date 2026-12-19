// The reader's digest equals the brew's on a fictional snapshot: same
// candidates after every filter, same picks in the same order.
// Golden: tests/test_reader_digest.py (DAILYDIGEST_UPDATE_GOLDEN=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  brewDigest, catchUpWindow, localDate, fetchedItems, arxivResults, collapseCopies, hideWithCopies,
  hidePreviouslyShown, isSemanticVote, gradeWeight, authorMatch, learnedProfileRow, coverageError,
  versionLinkView, openCopyLink, voteExemplars, whyShown, topicSupport, pickTopicSupport, researchByTopic, researchHighlights,
} from "./digest.mjs";
import { stem } from "./stem.mjs";
import { brewObservations } from "./tea.mjs";
import { SELECT_DEFAULTS } from "./select.mjs";
import {
  abstractMissing, abstractSource, contentTypeLabel, displayPublicationLabel, publicationLabel, safeUrl,
  selectionNote, stripFeedMetadata,
} from "./text.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/digest-golden.json", import.meta.url)));
const now = Date.parse(golden.now);

function f16(bits) {
  const s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 0x1f, m = bits & 0x3ff;
  return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15);
}
const cache = new Map();
const vectorOf = (key) => {
  if (!cache.has(key)) {
    const raw = golden.vectors[key];
    if (!raw) return null;
    const bytes = Buffer.from(raw, "base64");
    const bits = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
    cache.set(key, Float32Array.from(bits, f16));
  }
  return cache.get(key);
};
const byKey = new Map(golden.feed.items.map((it) => [it.key, it]));

function readerOf(r) {
  return { profileMatrix: r.profile.slice(0, r.static_rows), staticRows: r.static_rows,
    facets: r.facets, negAxes: r.neg_axes, negWeights: r.neg_weights, downweight: r.downweight, authors: r.authors };
}

function historyOf(h) {
  if (!h) return {};
  const at = Date.parse(h.last);
  return {
    votes: h.votes.map((v) => ({ ...v, at: Date.parse(v.at) })),
    shown: h.shown.map((s) => ({ ...s, digestId: h.digest_id, at })),
    known: h.known,
    carryover: h.pinned.map((key) => ({ item: byKey.get(key), pinnedDigestId: h.digest_id })),
  };
}

// web._load_today's card fields for one pick, from the pick and its feed record.
function card(pick) {
  const record = pick.item, metadata = record.metadata || {};
  return {
    type_label: contentTypeLabel(record.facts.ctype),
    publication_label: displayPublicationLabel(publicationLabel(record)),
    abstract_source: abstractSource(metadata),
    abstract_missing: stripFeedMetadata(record.abstract || "") ? "" : abstractMissing(metadata),
    figure: record.figure ?? null,
    open_copy: pick.openCopy,
    selection_note: selectionNote(pick.selectionReason),
    version_links: pick.versionLinks.map(versionLinkView),
    related_commentaries: (record.companions || []).map((c) => ({ ...c, url: safeUrl(c.url) })),
    versions: [],
    why_shown: pick.whyShown,
    topic_support: pick.topicSupport,
  };
}

const near = (got, want, label) => assert.ok(Math.abs(got - want) <= 1.5e-4, `${label}: ${got} vs ${want}`);
function sameAudit(got, want, numeric) {
  assert.deepEqual(got.map((e) => e.key), want.map((e) => e.key));
  got.forEach((entry, i) => {
    const expected = want[i];
    for (const field of numeric) near(entry[field], expected[field], `${entry.key} ${field}`);
    const strip = (e) => Object.fromEntries(Object.entries(e).filter(([k]) => !numeric.includes(k)));
    assert.deepEqual(strip(entry), strip(expected), entry.key);
  });
}

for (const scenario of golden.scenarios) {
  test(`same digest as the brew: ${scenario.name}`, () => {
    const h = scenario.history;
    const windowDays = catchUpWindow({ lastDigestAt: h ? Date.parse(h.last) : null, now });
    const out = brewDigest(golden.feed, readerOf(scenario.reader), historyOf(h),
      { now, digestId: localDate(now), windowDays, vectorOf, mode: scenario.mode, profile: golden.profile });
    assert.deepEqual([...out.candidates].sort(), scenario.expected.pool);
    assert.deepEqual(out.picks.map((p) => p.id), scenario.expected.picks);
    // Score, topic, negative-interest penalty and gate confidence before the gates.
    assert.equal(out.scored.length, Object.keys(scenario.expected.scores).length);
    for (const s of out.scored) {
      const want = scenario.expected.scores[s.key];
      [s.score, s.topic, s.negative, s.confidence].forEach((got, i) =>
        assert.ok(Math.abs(got - want[i]) < 1e-5, `${s.key} field ${i}: ${got} vs ${want[i]}`));
    }
    if (h) assert.deepEqual(out.consumedPins, h.pinned);
    // What the reading mode left out, the strong-journal papers not shown, and the cards.
    sameAudit(out.overflow, scenario.expected.overflow, ["score", "topic_score"]);
    sameAudit(out.notShown, scenario.expected.not_shown, ["score", "topic_score"]);
    assert.equal(out.coverage, null);
    assert.deepEqual(Object.fromEntries(out.picks.map((p) => [p.id, card(p)])), scenario.expected.cards);
    // The candidate funnel the tea deck reads (pipeline's candidate_funnel audit).
    const { cross_day_near_dup_drops: nearDups, quality_gate_drops: gated, ...counts } = scenario.expected.funnel;
    for (const [field, value] of Object.entries(counts)) assert.equal(out.funnel[field], value, field);
    const similarity = (drops) => drops.map((d) => d.max_similarity ?? null);
    similarity(out.funnel.cross_day_near_dup_drops).forEach((got, i) =>
      (got === null ? assert.equal(similarity(nearDups)[i], null) : near(got, similarity(nearDups)[i], "max_similarity")));
    const strip = (drops) => drops.map(({ max_similarity: _, ...rest }) => rest);
    sameAudit(strip(out.funnel.cross_day_near_dup_drops), strip(nearDups), []);
    sameAudit(out.funnel.quality_gate_drops, gated, []);
  });
}

test("the brew's funnel feeds Pip's considered-papers, near-copy and door cards", () => {
  const scenario = golden.scenarios.find((s) => s.expected.funnel.cross_day_near_dup_drops.length);
  const h = scenario.history;
  const windowDays = catchUpWindow({ lastDigestAt: Date.parse(h.last), now });
  const out = brewDigest(golden.feed, readerOf(scenario.reader), historyOf(h),
    { now, digestId: localDate(now), windowDays, vectorOf, mode: scenario.mode, profile: golden.profile });
  const research = out.picks.filter((p) => p.section === "research").map((p) => ({ source: p.item.source }));
  const cards = brewObservations({ funnel: out.funnel, slate: out.picks.length, research }, { now });
  const f = scenario.expected.funnel;
  const best = Math.max(...f.cross_day_near_dup_drops.map((d) => d.max_similarity ?? 0));
  assert.ok(cards.some((c) => c.includes(`Pip considered ${f.recent_research_items} research papers from the last `
    + `${f.window_days} days and kept ${research.length}.`)), cards.join("\n"));
  const nearCopies = f.after_cross_source_dedupe - f.after_cross_day_near_dup;
  assert.ok(cards.some((c) => c.includes(`${nearCopies} items in the candidate pool turned out to be a near-copy`)
    && c.includes(`The closest matched at ${Math.round(best * 100)}%.`)), cards.join("\n"));
  assert.ok(cards.some((c) => c.includes(`${f.after_cross_day_near_dup - f.after_quality_gate} items were shown the door`)));
});

for (const c of golden.coverage.cases) {
  test(`the brew's coverage decision: ${c.name}`, () => {
    const settings = { top: { ...SELECT_DEFAULTS.top, research: c.top_research },
      enabled: { ...SELECT_DEFAULTS.enabled, industry: c.news } };
    const got = coverageError(golden.coverage.feed, c.personal_stats, { days: c.days, settings, personal: c.personal });
    assert.equal(got?.message ?? null, c.expected);
  });
}

test("searches not run: the shared feed is judged alone; run and all failed: the brew stops", () => {
  const feed = golden.coverage.feed;
  assert.equal(coverageError(feed, null, { days: 14 }), null);
  const failed = feed.source_specs.filter((s) => s.seq_after !== undefined)
    .map((s) => ({ source: s.name, ok: false, items: 0 }));
  assert.equal(coverageError(feed, failed, { days: 14 }).gate, "personalized");
  // A short window alone leaves too few research papers in this feed.
  assert.equal(coverageError(feed, null, { days: 4 }).gate, "research_supply");
});

test("the golden reaches every card field and every coverage gate", () => {
  const cards = golden.scenarios.flatMap((s) => Object.values(s.expected.cards));
  for (const field of ["figure", "open_copy", "abstract_source", "abstract_missing", "version_links",
    "related_commentaries", "type_label", "publication_label", "selection_note"]) {
    assert.ok(cards.some((c) => c[field] && (!Array.isArray(c[field]) || c[field].length)), field);
  }
  assert.ok(golden.scenarios.filter((s) => s.expected.overflow.length).length >= 2);
  assert.ok(golden.scenarios.every((s) => s.expected.not_shown.length));
  const gates = golden.coverage.cases.map((c) => c.expected?.split(":")[0] ?? null);
  assert.deepEqual(new Set(gates), new Set([null, "Personalized research source coverage is degraded",
    "Research source coverage is degraded", "Research source coverage is degraded after deduplication"]));
});

test("cards give the brew's reasons and topic-term evidence", () => {
  const cards = golden.scenarios.flatMap((s) => Object.values(s.expected.cards));
  assert.ok(cards.some((c) => c.why_shown.includes("Reliable source")));
  const statuses = new Set(cards.map((c) => c.topic_support?.status));
  for (const status of ["text_supported", "semantic_only", undefined]) assert.ok(statuses.has(status), String(status));
});

test("the Snowball English stemmer stems as the brew's does", () => {
  const stems = golden.topic_support.stems;
  assert.ok(Object.keys(stems).length > 80);
  for (const [word, want] of Object.entries(stems)) assert.equal(stem(word), want, word);
});

test("topic-term evidence matches rank/topic_support.py: order, stems, aliases, other interests", () => {
  const { profile, cases } = golden.topic_support;
  const statuses = new Set();
  for (const c of cases) {
    const got = pickTopicSupport({ title: c.title, abstract: c.abstract }, c.topic, profile);
    assert.deepEqual(got, c.expected, `${c.topic}: ${c.title}`);
    statuses.add(got.status);
    if (got.topic && got.topic !== c.topic) statuses.add("other interest");
  }
  assert.deepEqual(statuses, new Set(["text_supported", "semantic_only", "unavailable", "other interest"]));
  assert.deepEqual(topicSupport({ title: "Induced proximity", abstract: "" }, "induced proximity", [null, 3, "x"]).term,
    "induced proximity");
});

test("why-this-pick reasons match source_quality._why_shown", () => {
  for (const c of golden.topic_support.why_cases) assert.deepEqual(whyShown(c.record, c.topic), c.expected, c.record.title);
  const reasons = new Set(golden.topic_support.why_cases.flatMap((c) => c.expected));
  for (const reason of ["High-impact new signal", "Fresh development", "Downweighted for promotional language",
    "Downweighted for access friction", "Reliable source"]) assert.ok(reasons.has(reason), reason);
});

test("an open copy the card already links to is not offered again", () => {
  const record = { url: "https://journal.example/a/1", metadata: { best_oa_location: { is_oa: true,
    version: "submittedVersion", landing_page_url: "https://arxiv.org/abs/2612.00001v2" } } };
  assert.deepEqual(openCopyLink(record), { url: "https://arxiv.org/abs/2612.00001v2", label: "Read preprint on arXiv" });
  assert.equal(openCopyLink(record, [{ doi: "10.48550/arXiv.2612.00001" }]), null);
  assert.equal(openCopyLink({ ...record, url: "https://arxiv.org/abs/2612.00001" }), null);
  assert.equal(openCopyLink({ url: "x", metadata: { best_oa_location: { is_oa: false } } }), null);
  assert.deepEqual(versionLinkView({ venue: "", source: "", doi: "10.1/x", is_preprint: false }).lead, "Also published");
});

test("rated papers teach liked before disliked, each in storage order (votes._load_vote_exemplars)", () => {
  const vec = new Float32Array([1, 0]);
  const vote = (key, value, seq, grade) => [key, { key, value, grade, reasons: [], at: seq, seq }];
  const latest = new Map([vote("n1", -1, 1, 10), vote("p2", 1, 2, 70), vote("n3", -1, 3, 40), vote("p0", 1, 0, 100)]);
  // A "Hmmm" (40, value 0) teaches no topic; value -1 at 40 would.
  latest.set("h", { key: "h", value: 0, grade: 40, reasons: [], at: 9, seq: 9 });
  assert.deepEqual(voteExemplars(latest, () => vec).map((e) => [e.key, Math.round(e.gw * 100) / 100]),
    [["p0", 1], ["p2", 0.4], ["n1", -0.8], ["n3", -0.2]]);
});

test("the learned profile row must be present for a returning reader", () => {
  const scenario = golden.scenarios.find((s) => s.history);
  assert.ok(scenario.reader.profile.length > scenario.reader.static_rows);
});

test("a cross-listed paper's copy depends on the reader's window", () => {
  const items = golden.feed.items.filter((it) => it.address);
  const sections = new Set(["research"]);
  const copies = (days) => fetchedItems(items, { days, sections, arxiv: golden.feed.arxiv_results })
    .map((it) => it.source);
  assert.equal(arxivResults(4, golden.feed.arxiv_results), 10);
  assert.ok(copies(4).includes("arXiv q-bio.BM") && !copies(4).includes("arXiv cs.LG"));
  assert.ok(copies(7).includes("arXiv cs.LG") && !copies(7).includes("arXiv q-bio.BM"));
});

test("catch-up window counts calendar days in the reader's zone", () => {
  const evening = Date.parse("2026-12-09T23:50:00Z"), morning = Date.parse("2026-12-10T00:10:00Z");
  assert.equal(catchUpWindow({ lastDigestAt: null, now: morning }), 2);
  assert.equal(catchUpWindow({ lastDigestAt: evening, now: morning }), 2);
  assert.equal(catchUpWindow({ lastDigestAt: evening, now: morning, timeZone: "America/Los_Angeles" }), 2);
  assert.equal(catchUpWindow({ lastDigestAt: morning - 6 * 86400000, now: morning }), 7);
  assert.equal(catchUpWindow({ lastDigestAt: morning - 40 * 86400000, now: morning }), 21);
  assert.equal(catchUpWindow({ lastDigestAt: morning, now: morning, backfillDays: 9 }), 9);
});

test("feedback hides other copies; shown papers stay hidden but deadlines return", () => {
  const a = { key: "a", identity: ["doi:10.1/x"], section: "research" };
  const b = { key: "b", identity: ["doi:10.1/x", "url:b"], section: "research" };
  const c = { key: "c", identity: ["url:c"], title_peers: ["a"], section: "research" };
  const d = { key: "d", identity: ["url:d"], section: "research" };
  assert.deepEqual(hideWithCopies([a, b, c, d], new Map([["a", ["doi:10.1/x"]]])).map((x) => x.key), ["d"]);
  const call = { key: "e", identity: [], section: "events" };
  const shown = [{ key: "d", digestId: "2026-12-09", at: now - 86400000 }, { key: "e", digestId: "2026-12-09", at: now }];
  assert.deepEqual(hidePreviouslyShown([d, call], shown, { now, digestId: "2026-12-10" }).map((x) => x.key), ["e"]);
  assert.deepEqual(hidePreviouslyShown([d], shown, { now, digestId: "2026-12-09" }).map((x) => x.key), ["d"]);
});

test("copies collapse to the brew's survivor for the reader's window", () => {
  const groups = { g: { members: [["new", "2026-12-09T00:00:00+00:00"], ["old", "2026-12-01T00:00:00+00:00"]],
    survivors: [["2026-12-09T00:00:00+00:00", ["new"]], ["2026-12-01T00:00:00+00:00", ["old"]]] } };
  const item = (key, when, rep) => ({ key, group: "g", window_date: when, rep_score: rep });
  const both = [item("new", "2026-12-09T00:00:00+00:00", 0.1), item("old", "2026-12-01T00:00:00+00:00", 0.9)];
  assert.deepEqual(collapseCopies(both, groups).map((x) => x.key), ["old"]);
  assert.deepEqual(collapseCopies(both.slice(0, 1), groups).map((x) => x.key), ["new"]);
});

test("rating semantics match votes.py", () => {
  assert.equal(isSemanticVote(1, ["promotional"]), true);
  assert.equal(isSemanticVote(-1, []), true);
  assert.equal(isSemanticVote(-1, ["promotional", "low_impact"]), false);
  assert.equal(isSemanticVote(-1, ["promotional", "off_topic"]), true);
  assert.equal(isSemanticVote(0, []), false);
  assert.equal(gradeWeight(100), 1);
  assert.equal(gradeWeight(10), -0.8);
});

test("watched authors match whole names, not a bare surname", () => {
  assert.equal(authorMatch("Doudna, Jennifer A.; Smith, J", ["Jennifer Doudna"]), 1);
  assert.equal(authorMatch("Grace Hopper, Ada Byron", ["Grace Hopper"]), 1);
  assert.equal(authorMatch("Hopper, Grace", ["Grace Hopper"]), 1);
  assert.equal(authorMatch("Jennifer Smith; Tom Doudna", ["Jennifer Doudna"]), 0);
  assert.equal(authorMatch("Wang Li", ["Wang"]), 0);
});

test("a pin made from today's digest waits for the next day", () => {
  const scenario = golden.scenarios.find((x) => x.history);
  const h = scenario.history;
  const history = historyOf(h);
  history.carryover = history.carryover.map((pin) => ({ ...pin, pinnedDigestId: localDate(now) }));
  const out = brewDigest(golden.feed, readerOf(scenario.reader), history,
    { now, digestId: localDate(now), windowDays: 2, vectorOf });
  assert.deepEqual(out.consumedPins, []);
});

test("the learned row's weight ramps with topic ratings (append_learned_profile)", () => {
  const vec = new Float32Array(4).fill(0.5);
  const votes = (n) => new Map(Array.from({ length: n }, (_, i) =>
    [`k${i}`, { key: `k${i}`, value: 1, grade: 100, reasons: [], at: i, seq: i }]));
  const norm = (row) => Math.hypot(...row);
  const matrix = Array(7).fill(vec);
  assert.equal(learnedProfileRow(votes(1), () => vec, matrix), null); // gamma 1/60 < 0.02
  const gamma = 6 / 60;
  assert.ok(Math.abs(norm(learnedProfileRow(votes(6), () => vec, matrix)) - gamma * 7 / (1 - gamma)) < 1e-5);
  assert.ok(Math.abs(norm(learnedProfileRow(votes(30), () => vec, matrix)) - 0.25 * 7 / 0.75) < 1e-5);
});

test("research by topic counts the edition and only suggests a supported match outside the full selection", () => {
  const paper = (topic, title, overrides = {}) => ({
    section: "research", source: "Journal", item: { title, url: "https://example.org/p" },
    facts: { bucket: "published_journal" }, attribution: { primary: topic, primaryScore: 0.72 },
    feature: { topic: 0.7 }, ...overrides,
  });
  const facets = { Physics: {}, Chemistry: {}, Energy: { aliases: ["solar cells"] }, Biology: {} };
  const selected = paper("Physics", "Physics"), overflow = paper("Chemistry", "Chemistry");
  const pool = [selected, overflow, paper("Energy", "A window coating"), paper("Energy", "Energy", { facts: { low_impact: true } }),
    paper("Energy", "Energy", { feature: { topic: 0.7, negative: 0.1 } }),
    paper("Energy", "New solar cells"), paper("Energy", "Other solar cells"), paper("Biology", "Biology", { section: "events" })];
  const rows = researchByTopic(facets, pool, [selected, overflow], [selected], SELECT_DEFAULTS);
  assert.deepEqual(rows.map(({ name, matched, shown }) => [name, matched, shown]),
    [["Physics", 1, 1], ["Chemistry", 1, 0], ["Energy", 5, 0], ["Biology", 0, 0]]);
  assert.deepEqual(rows.filter((r) => r.related).map((r) => r.related.title), ["New solar cells"]);
  assert.equal(rows[2].related.term, "solar cells");
  const preprint = paper("Biology", "Biology", { facts: { preprint: true } });
  const disabled = { minTopicRelevance: 0.65, maxPreprintFrac: 0 };
  assert.equal(researchByTopic(facets, [preprint], [selected], [selected], disabled)[3].related, undefined);
  assert.deepEqual(researchByTopic(facets, pool, [], [], SELECT_DEFAULTS), []);
});

test("topic counts show the biggest research sources after filtering, including for a single interest", () => {
  const item = (source, section = "research") => ({ section, source, attribution: { primary: "Physics" } });
  const paper = item("Journal A");
  const pool = [paper, item("Journal B"), item("Journal B"), item("Journal C"), item("Journal D"), item("Meetings", "events")];
  const [row] = researchByTopic({ Physics: {} }, pool, [paper], [paper], SELECT_DEFAULTS);
  assert.equal(row.matched, 5);
  assert.equal(row.shown, 1);
  assert.deepEqual(row.topSources, [["Journal B", 2], ["Journal A", 1], ["Journal C", 1]]);
  assert.equal(row.related, undefined);
});

test("two aligned likes don't push a matching paper below the topic floor on a short profile", () => {
  const votes = ["liked-1", "liked-2"].map((key, i) => ({ key, seq: i, at: now - i, value: 1, grade: 100 }));
  const vectors = (key) => key.startsWith("liked-") ? [1, 0] : [0.72, Math.sqrt(1 - 0.72 ** 2)];
  const options = { now, digestId: localDate(now), windowDays: 2, vectorOf: vectors };
  for (const profileMatrix of [[[1, 0]], [[1, 0], [1, 0]]]) {
    const output = brewDigest(golden.feed, { profileMatrix }, { votes }, options);
    assert.ok(output.scored.length);
    assert.ok(Math.abs(output.scored[0].topic - 0.72) < 1e-6, output.scored[0].topic);
  }
});

test("short profiles retain context weights and learn in the direction of feedback", () => {
  const matrix = [[2, 0], [0, 0.4]];
  for (const value of [1, -1]) {
    const votes = new Map([1, 2].map(i => [i, { value, grade: value > 0 ? 100 : 0, reasons: [], at: i }]));
    const row = learnedProfileRow(votes, () => [1, 0], matrix);
    near(row[0], (29 * 0.5 + value) / 30, "core");
    near(row[1], 29 * 0.2 / 30, "context");
  }
});

test("Explore can surface one closer title match without duplicating a pick or overflow", () => {
  const paper = (primary, topic, title = primary) => ({
    section: "research", source: "Journal", item: { title, url: "https://example.org/" + topic },
    facts: { bucket: "published_journal" }, attribution: { primary, primaryScore: topic },
    feature: { topic },
  });
  const first = paper("Physics", 0.71), second = paper("Energy", 0.72);
  const overflow = paper("Energy", 0.81);
  const qualified = [first, second, overflow];
  const abstractOnly = paper("Physics", 0.95, "A different title");
  abstractOnly.item.abstract = "Physics";
  const preprint = paper("Physics", 0.82, "New physics");
  preprint.facts.preprint = true;
  preprint.item.text = "New physics";
  const pool = [...qualified, abstractOnly, paper("Physics", 0.73), preprint, paper("Energy", 0.8)];
  const links = (p, settings = SELECT_DEFAULTS, downweight = []) =>
    researchByTopic({ Physics: {}, Energy: {} }, p, qualified, [first, second], settings, downweight)
      .filter(row => row.related).map(row => row.related.title);
  assert.deepEqual(links(pool), ["New physics"]);
  assert.deepEqual(links(pool, SELECT_DEFAULTS, ["new"]), ["Physics"]);
  assert.deepEqual(links([...pool, paper("Energy", 0.88)]), ["Energy"]);
  assert.deepEqual(links(pool, { ...SELECT_DEFAULTS, maxPreprintFrac: 0 }), ["Physics"]);
  assert.deepEqual(links([...qualified, abstractOnly, paper("Energy", 0.8)]), []);
});

test("single-interest Top picks favor topic fit within the same venue class and keep source variety", () => {
  const paper = (id, source, score, topic, bucket = "published_journal") => ({
    id, source, score, section: "research", facts: { bucket }, feature: { topic },
  });
  const picks = [
    paper("a", "A", 1, 0.66), paper("b", "B", 0.95, 0.8), paper("c", "C", 0.8, 0.75),
    paper("d", "D", 0.7, 0.99, "arxiv_other"), paper("e", "E", 0.6, 0.68),
    { id: "f", section: "events", score: 1 },
  ];
  const before = structuredClone(picks);
  assert.deepEqual(researchHighlights(picks), ["b", "c"]);
  assert.deepEqual(picks, before);
  picks[2].source = "B";
  assert.deepEqual(researchHighlights(picks), ["a", "b"]);
  picks[2].source = "C";
  picks[2].facts.low_impact = true;
  assert.deepEqual(researchHighlights(picks), ["a", "b"]);
});
