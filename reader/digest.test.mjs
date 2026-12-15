// The reader's digest equals the brew's on a fictional snapshot: same
// candidates after every filter, same picks in the same order.
// Golden: tests/test_reader_digest.py (DAILYDIGEST_UPDATE_GOLDEN=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  brewDigest, catchUpWindow, localDate, fetchedItems, arxivResults, collapseCopies, hideWithCopies,
  hidePreviouslyShown, isSemanticVote, gradeWeight, authorMatch, learnedProfileRow,
} from "./digest.mjs";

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

for (const scenario of golden.scenarios) {
  test(`same digest as the brew: ${scenario.name}`, () => {
    const h = scenario.history;
    const windowDays = catchUpWindow({ lastDigestAt: h ? Date.parse(h.last) : null, now });
    const out = brewDigest(golden.feed, readerOf(scenario.reader), historyOf(h),
      { now, digestId: localDate(now), windowDays, vectorOf });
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
  });
}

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
  assert.equal(learnedProfileRow(votes(1), () => vec, 7), null); // gamma 1/60 < 0.02
  const gamma = 6 / 60;
  assert.ok(Math.abs(norm(learnedProfileRow(votes(6), () => vec, 7)) - gamma * 7 / (1 - gamma)) < 1e-5);
  assert.ok(Math.abs(norm(learnedProfileRow(votes(30), () => vec, 7)) - 0.25 * 7 / 0.75) < 1e-5);
});
