// A reader's profile as the brew sees it: weighted interest texts to embed,
// named interests for attribution, and topic priorities.
//
// Mirrors src/dailydigest/rank/profile.py (_profile_parts_with_weights,
// _facet_definitions, build_core_facet_matrix, _normalized_priorities,
// attribute_items) and pipeline._apply_topic_selection_preferences.
// reader/fixtures/profile-golden.json pins both sides (tests/test_reader_profile.py).

export const PLACEHOLDER_BIO = "General reader.";
export const CONTEXT_FACET_WEIGHT = 0.45;
const PRIMARY_FACET_MIN_SIM = 0.32;
const SECONDARY_MARGIN = 0.06;
const SECONDARY_MIN_SIM = 0.3;
const MAX_SECONDARIES = 2;
const DEFAULT_PRIORITY = 0.5;
const SENTENCE = /(?<=[.!?;])\s+|\n+/;

// Python's str.casefold for the cases that occur in interest names.
export const fold = (s) => String(s).toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
const lower = (s) => String(s).toLowerCase();
const clipWeight = (w) => Math.max(0.05, Math.min(3, Number(w)));
const hasLetter = (s) => /\p{L}/u.test(s);

function cleanTexts(values) {
  const out = [], seen = new Set();
  for (const v of values) {
    const text = v == null ? "" : String(v).trim();
    if (text && !seen.has(fold(text))) {
      out.push(text);
      seen.add(fold(text));
    }
  }
  return out;
}

function mergedWeights(profile) {
  const weights = new Map();
  for (const source of [profile.facet_weights, profile.interest_weights]) {
    for (const [key, value] of Object.entries(source || {})) {
      const text = String(key).trim();
      const num = Number(value);
      if (text && Number.isFinite(num)) weights.set(text, num);
    }
  }
  return weights;
}

// The texts embedded as query rows, each with its construction weight.
export function profileParts(profile, examples = []) {
  const parts = [], weights = [];
  const interestWeights = mergedWeights(profile);
  const interestLc = new Map([...interestWeights].map(([k, v]) => [lower(k), clipWeight(v)]));
  const bio = String(profile.bio || "").trim();
  if (bio && bio !== PLACEHOLDER_BIO) {
    for (const sentence of bio.split(SENTENCE)) {
      const text = sentence.trim();
      if (hasLetter(text)) {
        parts.push(text);
        weights.push(1.5);
      }
    }
  }
  const seen = new Set(parts.map(lower));
  const canonical = profile.canonical_facets || {};
  const configured = new Map(Object.entries(canonical).map(([name, spec]) => [fold(name), spec]));
  const keywords = [...(profile.keywords || [])];
  const keywordNames = new Set(keywords.map(fold));
  for (const [name, spec] of Object.entries(canonical)) {
    if (!keywordNames.has(fold(name)) && ((spec.aliases || []).length || spec.description)) keywords.push(name);
  }
  for (const keyword of keywords) {
    const text = keyword ? String(keyword).trim() : "";
    if (!text) continue;
    const spec = configured.get(fold(text));
    const detail = spec ? cleanTexts([spec.description || "", ...(spec.aliases || []).slice(0, 3)]) : [];
    parts.push(cleanTexts([text, ...detail]).join("; "));
    weights.push(interestLc.get(lower(text)) ?? 1);
    seen.add(lower(text));
  }
  for (const keyword of profile.context_keywords || []) {
    const text = keyword ? String(keyword).trim() : "";
    if (!text || seen.has(lower(text))) continue;
    parts.push(text);
    weights.push(interestLc.get(lower(text)) ?? CONTEXT_FACET_WEIGHT);
    seen.add(lower(text));
  }
  for (const [text, weight] of interestWeights) {
    if (seen.has(lower(text))) continue;
    parts.push(text);
    weights.push(clipWeight(weight));
  }
  for (const work of examples) {
    const text = String(work).trim();
    if (hasLetter(text)) {
      parts.push(text);
      weights.push(2);
    }
  }
  return { texts: parts, weights };
}

// Rows for topic scoring: each embedded text scaled by its weight.
export function profileMatrix(vectors, weights) {
  return vectors.map((v, i) => Array.from(v, (x) => Math.fround(x * weights[i])));
}

// Named interests used to explain and order picks.
export function facetDefinitions(profile) {
  const canonical = profile.canonical_facets || {};
  const defs = [];
  if (Object.keys(canonical).length) {
    for (const [raw, spec] of Object.entries(canonical)) {
      const label = String(raw).trim();
      if (!label) continue;
      const texts = cleanTexts([spec.description || "", ...(spec.anchors || []), ...(spec.aliases || [])]);
      defs.push([label, texts.length ? texts : [label]]);
    }
    return defs;
  }
  for (const keyword of profile.keywords || []) {
    const text = keyword ? String(keyword).trim() : "";
    if (text) defs.push([text, [text]]);
  }
  return defs;
}

// One unit row per named interest: the normalized mean of its texts' vectors.
export function facetMatrix(definitions, vectors) {
  let offset = 0;
  return definitions.map(([, texts]) => {
    const rows = vectors.slice(offset, offset + texts.length).map((v) => {
      const n = Math.max(Math.hypot(...v), 1e-9);
      return Array.from(v, (x) => x / n);
    });
    offset += texts.length;
    const mean = rows[0].map((_, d) => rows.reduce((s, r) => s + r[d], 0) / rows.length);
    const n = Math.max(Math.hypot(...mean), 1e-9);
    return mean.map((x) => Math.fround(x / n));
  });
}

export function normalizedPriorities(profile, labels = []) {
  const legacy = new Map();
  for (const [key, value] of Object.entries(profile.topic_priorities || {})) {
    const text = String(key).trim();
    const num = Number(value);
    if (text && Number.isFinite(num)) legacy.set(fold(text), num);
  }
  const canonical = profile.canonical_facets || {};
  const raw = new Map();
  if (Object.keys(canonical).length) {
    const allowed = new Set(labels.map(fold));
    for (const [rawLabel, spec] of Object.entries(canonical)) {
      const label = String(rawLabel).trim();
      if (!label || (allowed.size && !allowed.has(fold(label)))) continue;
      if (spec.priority != null) {
        raw.set(label, Number(spec.priority));
        continue;
      }
      const matched = [label, ...(spec.aliases || [])].map(fold).filter((t) => legacy.has(t)).map((t) => legacy.get(t));
      if (matched.length) raw.set(label, Math.max(...matched));
    }
  } else {
    for (const [key, value] of Object.entries(profile.topic_priorities || {})) {
      const text = String(key).trim();
      if (text && Number.isFinite(Number(value))) raw.set(text, Number(value));
    }
  }
  if (!raw.size) return {};
  const max = Math.max(...raw.values());
  if (max <= 0) return {};
  return Object.fromEntries([...raw].map(([k, v]) => [k, v / max]));
}

// Which named interest each paper matches best, and its ordering nudge.
export function attributeItems(vectors, { matrix, labels, priorities }, bonusScale = 0.06) {
  return vectors.map((v) => {
    const n = Math.max(Math.hypot(...v), 1e-9);
    const row = matrix.map((f) => Math.fround(f.reduce((s, x, d) => s + x * (v[d] / n), 0)));
    let best = 0;
    row.forEach((x, i) => { if (x > row[best]) best = i; });
    const primaryScore = row[best];
    if (!(primaryScore >= PRIMARY_FACET_MIN_SIM)) {
      return { primary: "", secondaries: [], primaryScore: 0, priority: 0, priorityBonus: 0 };
    }
    const floor = Math.max(primaryScore - SECONDARY_MARGIN, SECONDARY_MIN_SIM);
    const secondaries = row.map((x, i) => [x, i]).filter(([x, i]) => i !== best && x >= floor)
      .sort((a, b) => b[0] - a[0]).slice(0, MAX_SECONDARIES).map(([, i]) => labels[i]);
    const priority = priorities[labels[best]] ?? DEFAULT_PRIORITY;
    return { primary: labels[best], secondaries, primaryScore, priority, priorityBonus: bonusScale * priority };
  });
}

// Order qualified research by topic priority, plus a small bonus for the best
// paper of an interest the reader has not seen lately. Scores are unchanged.
// `history` maps a folded interest name to the last time it was shown (ms).
export function topicSelectionOrder(scored, { history = new Map(), now = Date.now(),
  minTopicRelevance = 0.65, coverageScale = 0.03, bonuses } = {}) {
  const best = new Map();
  const bonus = new Map();
  scored.forEach((c, i) => {
    if (c.section !== "research") return;
    const a = c.attribution || {};
    if (!a.primary || !(a.primaryScore >= minTopicRelevance)) return;
    bonus.set(i, a.priorityBonus || 0);
    const key = fold(a.primary.trim());
    if (!best.has(key) || c.score > best.get(key)[1]) best.set(key, [i, c.score]);
  });
  if (history.size && coverageScale > 0) {
    for (const [facet, [i]] of best) {
      const last = history.get(facet);
      const absence = last == null ? 1 : Math.min(1, Math.max(0, (now - last) / 86400000) / 7);
      const extra = coverageScale * (scored[i].attribution.priority || 0) * absence;
      if (extra) bonus.set(i, (bonus.get(i) || 0) + extra);
    }
  }
  if (bonuses) for (const [i, value] of bonus) bonuses.set(scored[i].id, value);
  return scored.map((c, i) => [c, i]).sort((x, y) =>
    (y[0].score + (bonus.get(y[1]) || 0)) - (x[0].score + (bonus.get(x[1]) || 0)))
    .map(([c]) => c);
}
