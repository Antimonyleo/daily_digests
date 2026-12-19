import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { containsTerm, freshness, fuse, knnScores, scorePool, unitF32 } from "./rank.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/rank-golden.json", import.meta.url)));

test("the reader scores the golden pool exactly like the Python brew", () => {
  const got = scorePool(golden.items, {
    profile: golden.profile, exemplars: golden.exemplars, signedVotes: golden.signed_votes,
    negAxes: golden.neg_axes, negWeights: golden.neg_weights, downweight: golden.downweight,
    now: Date.parse(golden.now), consts: golden.consts,
  });
  assert.deepEqual(got.map((s) => s.id), golden.expected.map((e) => e.id));
  got.forEach((s, i) => {
    for (const key of ["topic", "confidence", "preference", "score"]) {
      assert.ok(Math.abs(s[key] - golden.expected[i][key]) <= 1e-5,
        `${s.id} ${key}: ${s[key]} vs ${golden.expected[i][key]}`);
    }
  });
});

test("skipped papers never enter the pool", () => {
  const skipped = golden.items.filter((it) => it.facts.skip).map((it) => it.id);
  assert.ok(skipped.length > 0);
  const got = scorePool(golden.items, { profile: golden.profile, now: Date.parse(golden.now) });
  assert.ok(got.every((s) => !skipped.includes(s.id)));
});

test("without enough ratings the order is the quality-adjusted topic order", () => {
  const got = scorePool(golden.items, { profile: golden.profile, exemplars: golden.exemplars,
    signedVotes: 5, now: Date.parse(golden.now) });
  assert.ok(got.every((s) => s.preference === 0));
  assert.deepEqual(got.map((s) => s.score), got.map((s) => Math.fround(s.confidence)));
});

test("terms match whole words only, across spacing and case", () => {
  assert.ok(containsTerm("a Clinical  Trial of x", "clinical trial"));
  assert.ok(!containsTerm("preclinical trials", "clinical trial"));
});

test("fusion keeps quality scores when ratings give no contrast", () => {
  assert.deepEqual(fuse([0.5, 0.25], [0.1, 0.1]), [0.5, 0.25]);
});

test("research older than two days loses a little, brand-new work gains a little", () => {
  const now = Date.parse("2026-12-10T00:00:00Z");
  const f = (days) => ({ section: "research", date_known: true,
    published_at: new Date(now - days * 86400000).toISOString() });
  assert.equal(freshness(f(1), now), -0.05);
  assert.equal(freshness(f(30), now), 0.08);
});

test("neighbours of one grade give exactly that grade, as the Python brew does", () => {
  const unit = (v) => { const n = Math.hypot(...v); return Float32Array.from(v.map((x) => x / n)); };
  const ex = [[1, 0.2, 0], [0.8, 0.5, 0.1], [0.9, 0, 0.3]].map((v, i) => ({ id: i + 1, key: `e${i}`, u: unit(v), gw: Math.fround(0.4) }));
  const cands = [[1, 0.1, 0.1], [0.7, 0.6, 0.2]].map((v, i) => ({ id: 10 + i, key: `c${i}`, u: unit(v) }));
  assert.deepEqual(knnScores(cands, ex, 3), [Math.fround(0.4), Math.fround(0.4)]);
  ex[1].gw = Math.fround(-0.8);
  const mixed = knnScores(cands, ex, 3);
  assert.ok(mixed.every((s) => s < 0.4 && s > -0.8));
});

test("an unused negative direction leaves preference scores and input vectors unchanged", () => {
  const frozen = structuredClone(golden.items);
  const options = { profile: golden.profile, exemplars: golden.exemplars, signedVotes: 40, now: Date.parse(golden.now) };
  const base = scorePool(golden.items, options);
  const neutral = scorePool(golden.items, { ...options, negAxes: [golden.profile[0]], negWeights: [0] });
  for (const field of ["id", "topic", "confidence", "preference", "score"]) {
    assert.deepEqual(base.map(c => c[field]), neutral.map(c => c[field]));
  }
  assert.deepEqual(golden.items, frozen);
});

test("kNN normalization uses one float32 row and leaves the stored vector intact", () => {
  const source = Float32Array.of(3, -4, 0);
  assert.deepEqual(unitF32(source), Float32Array.of(0.6, -0.8, 0));
  assert.deepEqual(source, Float32Array.of(3, -4, 0));
  assert.deepEqual(unitF32([0, 0]), Float32Array.of(0, 0));
});
