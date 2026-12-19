// Personal scoring for the website reader, in plain JavaScript.
//
// Mirrors the brew's scoring in src/dailydigest/rank (ranker._multi_cosine,
// source_quality.quality_adjusted_score, ranker._freshness_penalty, downweight
// terms, votes._knn_scores, ranker._fuse_scores, profile.negative_interest_penalties).
// Facts that do not depend on the reader come precomputed from the daily build
// (rank/paper_facts.py). reader/fixtures/rank-golden.json pins both sides:
// tests/test_reader_rank.py checks Python against it, rank.test.mjs checks this.

const f32 = Math.fround;
const clip = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function unit(v) {
  const n = Math.sqrt(dot(v, v)) + 1e-9;
  return Array.from(v, (x) => x / n);
}

// The kNN's unit vectors as numpy makes them from float32 rows:
// v / (np.linalg.norm(v) + 1e-9), every step in float32.
export function unitF32(v) {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * v[i];
  const n = f32(f32(Math.sqrt(sumF32(out, out.length))) + f32(1e-9));
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

// Each interest row becomes a unit vector plus its weight clamped to [0, 1]:
// a low-weight context interest cannot win a paper on its own.
export function prepareProfile(matrix) {
  return matrix.map((row) => {
    const n = Math.sqrt(dot(row, row));
    return { u: Array.from(row, (x) => x / Math.max(n, 1e-9)), w: clip(n) };
  });
}

// 0.7 x the best-matching interest + 0.3 x the mean of the best three.
export function topicScore(vec, profile) {
  if (!profile.length) return 0;
  const sims = profile.map(({ u, w }) => f32(f32(dot(vec, u)) * f32(w))).sort((a, b) => a - b);
  if (sims.length === 1) return sims[0];
  const k = Math.min(3, sims.length);
  const top3 = sims.slice(-k).reduce((s, x) => s + x, 0) / k;
  return f32(0.7 * sims[sims.length - 1] + 0.3 * top3);
}

const LOW_RESEARCH_PRESTIGE = 0.5;
const PAYWALL_PENALTY = 0.15;
const SECONDARY = new Set(["Review", "Perspective", "News & Views", "Research Highlight",
  "Commentary", "Editorial", "News"]);
const opinion = (f) => f.ctype === "editorial" || f.ctype === "commentary";

export function qualityAdjusted(f, base, Q = 1.4) {
  if (f.section === "research") {
    let excess = f.bucket === "published_journal" ? Math.max(f.prestige - LOW_RESEARCH_PRESTIGE, 0) : 0;
    if (SECONDARY.has(f.label)) excess = 0;
    let score = base + 0.36 * Q * excess * clip((base - 0.68) / 0.12) + 0.08 * f.novelty - 0.35 * f.promo;
    const exceptional = base >= 0.8 && f.novelty >= 0.5;
    if (f.bucket === "low_impact_journal"
        || (f.bucket !== "published_journal" && f.prestige < LOW_RESEARCH_PRESTIGE)) {
      score -= Q * 0.16 * clip((0.82 - base) / 0.32) + 0.1;
    }
    if (f.preprint && !exceptional) score -= 0.15 * clip((0.76 - base) / 0.26);
    if (opinion(f) && !exceptional) score -= 0.1;
    return clip(score);
  }
  if (f.section === "industry" || f.section === "world") {
    let score = base + 0.06 * f.prestige + 0.14 * f.novelty - 0.45 * f.promo;
    if ((f.tier === "self-published" || f.tier === "low") && base < 0.72) {
      score -= 0.12 * clip((0.72 - base) / 0.24);
    }
    if (opinion(f)) score -= 0.12;
    if (f.paywalled) score -= PAYWALL_PENALTY;
    return clip(score);
  }
  if (f.section === "regulatory") {
    let score = base + 0.06 * f.prestige + 0.1 * f.novelty - 0.15 * f.promo;
    if (f.paywalled) score -= PAYWALL_PENALTY;
    return clip(score);
  }
  return clip(base + 0.06 * f.prestige + 0.1 * f.novelty - 0.15 * f.promo);
}

// Age penalty (negative = bonus for very new work), per section.
export function freshness(f, now) {
  if (!f.published_at) return 0;
  const ageDays = Math.max(0, (now - Date.parse(f.published_at)) / 86400000);
  const ageHours = ageDays * 24;
  if (f.section === "research") {
    if (!f.date_known) return 0;
    if (ageDays < 2) return -0.05;
    return Math.min(0.08, Math.max(0, (ageDays - 2) / 28) * 0.08);
  }
  if (f.section === "world" || f.section === "industry") {
    if (ageHours < 6) return -0.04;
    return Math.min(0.2, (ageHours / 72) ** 1.5 * 0.2);
  }
  if (f.section === "regulatory") return Math.min(0.1, Math.max(0, (ageDays - 1) / 90) * 0.1);
  return Math.min(0.1, Math.max(0, (ageDays - 1.5) * 0.01));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function containsTerm(text, term) {
  const words = term.split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${words.map(escapeRe).join("\\s+")}(?![\\p{L}\\p{N}_])`, "iu")
    .test(text);
}

// Similarity-squared weighted mean of the k nearest rated papers' signed grade
// weights (+1 must read ... -0.8 not for me). A paper never matches its own rating.
export function knnScores(candidates, exemplars, k = 8) {
  const n = exemplars.length;
  if (!n) return candidates.map(() => 0);
  // Every candidate meets every rated paper (thousands x hundreds). Rated
  // papers sit in one contiguous matrix; each dot product runs as two rated
  // papers x four partial sums in doubles, then rounds to float32 as the
  // brew's float32 product does. A running top-k replaces a full sort.
  const d = exemplars[0].u.length;
  const matrix = new Float64Array(n * d);
  exemplars.forEach((e, i) => matrix.set(e.u, i * d));
  const keys = exemplars.map((e) => e.key ?? e.id);
  const kk = Math.min(k, n);
  const vec = new Float64Array(d), sims = new Float64Array(n);
  const topSim = new Float64Array(kk), topIdx = new Int32Array(kk);
  const weights = new Float64Array(kk), products = new Float64Array(kk);
  return candidates.map(({ id, key, u }) => {
    vec.set(u);
    let i = 0;
    for (; i + 2 <= n; i += 2) {
      const o = i * d, p = o + d;
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0, b0 = 0, b1 = 0, b2 = 0, b3 = 0;
      let j = 0;
      for (; j + 4 <= d; j += 4) {
        const x0 = vec[j], x1 = vec[j + 1], x2 = vec[j + 2], x3 = vec[j + 3];
        a0 += x0 * matrix[o + j]; a1 += x1 * matrix[o + j + 1];
        a2 += x2 * matrix[o + j + 2]; a3 += x3 * matrix[o + j + 3];
        b0 += x0 * matrix[p + j]; b1 += x1 * matrix[p + j + 1];
        b2 += x2 * matrix[p + j + 2]; b3 += x3 * matrix[p + j + 3];
      }
      for (; j < d; j++) { a0 += vec[j] * matrix[o + j]; b0 += vec[j] * matrix[p + j]; }
      sims[i] = (a0 + a1) + (a2 + a3);
      sims[i + 1] = (b0 + b1) + (b2 + b3);
    }
    for (; i < n; i++) {
      let a = 0;
      for (let j = 0, o = i * d; j < d; j++) a += vec[j] * matrix[o + j];
      sims[i] = a;
    }
    const self = key ?? id;
    let filled = 0;
    for (let i = 0; i < n; i++) {
      const sim = keys[i] === self ? -1 : f32(sims[i]);
      // Kept ascending by (similarity, index): ties go to the later rating,
      // as a stable sort does; index i is always the largest so far.
      if (filled < kk) {
        let p = filled++;
        while (p > 0 && topSim[p - 1] > sim) { topSim[p] = topSim[p - 1]; topIdx[p] = topIdx[p - 1]; p--; }
        topSim[p] = sim; topIdx[p] = i;
      } else if (sim >= topSim[0]) {
        let p = 0;
        while (p + 1 < kk && topSim[p + 1] <= sim) { topSim[p] = topSim[p + 1]; topIdx[p] = topIdx[p + 1]; p++; }
        topSim[p] = sim; topIdx[p] = i;
      }
    }
    // In float32 as numpy does: squared similarities, their products with the
    // grade weights, both summed in numpy's order, and a float32 quotient.
    for (let t = 0; t < kk; t++) {
      weights[t] = f32(Math.max(topSim[t], 0) ** 2);
      products[t] = f32(weights[t] * exemplars[topIdx[t]].gw);
    }
    const den = sumF32(weights, kk);
    if (!(den > 0)) return 0;
    // Neighbours of one grade give exactly that grade (votes._knn_scores), so
    // such papers tie for real instead of by float rounding noise.
    let grade = null, single = true;
    for (let t = 0; t < kk; t++) {
      if (!(weights[t] > 0)) continue;
      const g = exemplars[topIdx[t]].gw;
      if (grade === null) grade = g; else if (g !== grade) { single = false; break; }
    }
    return single ? f32(grade) : f32(sumF32(products, kk) / den);
  });
}

// numpy's float32 pairwise sum (pairwise_sum in loops_utils.h).
function sumF32(values, n, start = 0) {
  if (n < 8) {
    let res = 0;
    for (let i = 0; i < n; i++) res = f32(res + values[start + i]);
    return res;
  }
  if (n > 128) {
    const half = Math.floor(n / 2) - (Math.floor(n / 2) % 8);
    return f32(sumF32(values, half, start) + sumF32(values, n - half, start + half));
  }
  const r = Array.from({ length: 8 }, (_, j) => values[start + j]);
  let i = 8;
  for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] = f32(r[j] + values[start + i + j]);
  let res = f32(f32(f32(r[0] + r[1]) + f32(r[2] + r[3])) + f32(f32(r[4] + r[5]) + f32(r[6] + r[7])));
  for (; i < n; i++) res = f32(res + values[start + i]);
  return res;
}

function rankDesc(values) {
  const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a]);
  const ranks = new Array(values.length);
  for (let s = 0; s < order.length;) {
    let e = s;
    while (e + 1 < order.length && values[order[e + 1]] === values[order[s]]) e++;
    for (let j = s; j <= e; j++) ranks[order[j]] = s + (e - s) / 2;
    s = e + 1;
  }
  return ranks;
}

// Tie-aware weighted reciprocal-rank fusion of quality and preference, min-max scaled.
export function fuse(quality, preference, weight = 0.5, rrfK = 60) {
  const q = quality.map(f32), p = preference.map(f32);
  if (!q.length || weight === 0 || Math.max(...p) === Math.min(...p)) return q;
  const rq = rankDesc(q), rp = rankDesc(p);
  const fused = q.map((_, i) => f32((1 - weight) / (rrfK + rq[i] + 1) + weight / (rrfK + rp[i] + 1)));
  const lo = Math.min(...fused), hi = Math.max(...fused);
  return fused.map((x) => (hi > lo ? f32((x - lo) / (hi - lo)) : 0.5));
}

// How much closer a paper is to an avoided topic than to the reader's interests.
export function negativePenalty(u, topic, axes, weights, margin = 0) {
  let best = 0;
  axes.forEach((a, j) => {
    best = Math.max(best, Math.max(0, clip(dot(u, a), -1, 1) - topic - margin) * weights[j]);
  });
  return best;
}

export const DEFAULTS = Object.freeze({
  Q: 1.4, K: 8, MIN_VOTES: 30, DOWNWEIGHT: 0.2, RRF_K: 60, NEG_W: 0.8, NEG_MARGIN: 0,
  PREFERENCE_WEIGHT: 0.5,
});

// Scores a candidate pool as the brew does before its selection gates.
// items: [{id, vec, text, facts}]; exemplars: [{id, vec, gw}] rated before now.
export function scorePool(items, { profile, exemplars = [], signedVotes = 0, negAxes = [],
  negWeights = [], downweight = [], now = Date.now(), consts = DEFAULTS }) {
  const c = { ...DEFAULTS, ...consts };
  const pool = items.filter((it) => !it.facts.skip);
  const prof = prepareProfile(profile);
  const topic = pool.map((it) => (prof.length ? topicScore(it.vec, prof) : 0));
  const terms = downweight.map((t) => t.toLowerCase()).filter((t) => t.trim());
  const conf = pool.map((it, i) => {
    const dw = terms.length && terms.some((t) => containsTerm(it.text || "", t)) ? c.DOWNWEIGHT : 0;
    // Same order of operations as the brew: reason, freshness, then terms.
    return clip(qualityAdjusted(it.facts, topic[i], c.Q) - (it.reasonPenalty || 0) - freshness(it.facts, now) - dw);
  });
  const useKnn = signedVotes >= c.MIN_VOTES;
  // votes.knn_preference_scores normalises both sides in float32.
  const ex = useKnn ? exemplars.map((e) => ({ id: e.id, key: e.key, u: unitF32(e.vec), gw: e.gw })) : [];
  const knn = ex.length ? knnScores(pool.map((it) => ({ id: it.id, key: it.key, u: unitF32(it.vec) })), ex, c.K)
    : pool.map(() => 0);
  const fused = useKnn ? fuse(conf, knn, c.PREFERENCE_WEIGHT, c.RRF_K) : conf.map(f32);
  const axes = negAxes.map(unit);
  // Ranked by score; the brew sorts by fused score and row id first, and its
  // negative-interest re-sort keeps that order among equal scores.
  return pool.map((it, i) => {
    const penalty = axes.length ? c.NEG_W * negativePenalty(unit(it.vec), topic[i], axes, negWeights, c.NEG_MARGIN) : 0;
    return {
      id: it.id, topic: topic[i], confidence: conf[i], preference: knn[i],
      score: Math.max(0, fused[i] - penalty),
      // What the selection gates read: the brew stores both rounded to 4 places,
      // and only when the reader has negative interests.
      negative: axes.length ? round4(penalty) : 0,
      gateConfidence: axes.length ? round4(Math.max(0, conf[i] - penalty)) : conf[i],
    };
  }).map((r, i) => [r, fused[i]]).sort(([a, x], [b, y]) => b.score - a.score || y - x || a.id - b.id)
    .map(([r]) => r);
}

const round4 = (x) => Math.round(x * 1e4) / 1e4;
