// The reader object brewDigest consumes, built in the browser from the
// reader's profile and settings with the brew's own embedding rules.
//
// Mirrors, for the default (legacy) serving mode:
// - rank/profile.py build_profile_matrix (static rows; a profile with nothing
//   to embed gets one zero row of width 384), build_attribution_context /
//   build_core_facet_matrix, build_negative_vectors, get_negative_interest_weights;
// - store.resolve_paper_examples and publications.normalize_doi (seed_works);
// - rank/embed.py embed_texts: every profile text is a query, prefixed with the
//   BGE retrieval instruction; papers are passages with no prefix; vectors are
//   L2-normalized float32;
// - the Settings fields pipeline/ranker read for selection (readerSettings).
// The learned (rated-paper) row is not part of this object: brewDigest adds
// it from the reader's votes (digest.learnedProfileRow).
// reader/fixtures/embed-golden.json pins both sides (tests/test_reader_embed.py).
//
// In the browser, embed with the same model the shared paper vectors use:
// BAAI/bge-small-en-v1.5 (fastembed's ONNX export, served as assets/models/
// bge-small), CLS pooling, 512-token truncation via bge-tokenizer.mjs, through
// browser/compute.mjs createEmbeddingEngine wrapped by
// browser/embedding-memo.mjs withEmbeddingMemo (see browser/worker.mjs), then
// createReaderEmbedder(engine). The engine itself adds no prefix.
import { facetDefinitions, facetMatrix, normalizedPriorities, profileMatrix, profileParts } from "./profile.mjs";
import { SELECT_DEFAULTS } from "./select.mjs";

export const EMBED_MODEL = "BAAI/bge-small-en-v1.5";
export const QUERY_PREFIX = "Represent this sentence for searching relevant passages: "; // Settings.embed_query_prefix
export const DOC_PREFIX = ""; // Settings.embed_doc_prefix
export const EMPTY_PROFILE_WIDTH = 384; // build_profile_matrix's zero row
export const READER_FORMAT = 1; // bump when this module changes what it builds

// ---- Embedding --------------------------------------------------------------

// embed_texts' final step: float32 rows scaled to unit length (zero rows stay zero).
export function unitFloat32(vector) {
  const v = new Float32Array(vector);
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.fround(Math.sqrt(sum)) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

// engine: {embed(texts) -> Promise<number[][]>, cacheBackend?} — the worker's
// memoized createEmbeddingEngine. Returns the two sides the brew embeds.
export function createReaderEmbedder(engine, { queryPrefix = QUERY_PREFIX, docPrefix = DOC_PREFIX } = {}) {
  const run = async (texts, prefix) => {
    const input = Array.from(texts, (t) => prefix + String(t));
    if (!input.length) return [];
    const vectors = await engine.embed(input);
    if (vectors.length !== input.length) throw new Error("The embedding model returned the wrong number of vectors");
    return vectors.map(unitFloat32);
  };
  return {
    embedQueries: (texts) => run(texts, queryPrefix),
    embedPassages: (texts) => run(texts, docPrefix),
    // Identity of the vector space: what a cached reader object was built with.
    get signature() {
      return JSON.stringify([EMBED_MODEL, queryPrefix, docPrefix, engine.cacheBackend ?? ""]);
    },
  };
}

// ---- Paper examples (seed_works) --------------------------------------------

const DOI = /^10\.\d{4,9}\/[^\s<>"?#]+$/i;

function unquote(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// publications.normalize_doi: a bare identifier, doi: form or doi.org link.
export function normalizeDoi(value) {
  if (typeof value !== "string") return null;
  let text = unquote(value.trim());
  if (/^https?:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.hostname !== "doi.org" && url.hostname !== "dx.doi.org") return null;
    text = unquote(url.pathname).replace(/^\/+/, "");
  }
  text = text.replace(/^doi:\s*/i, "").replace(/[.,;]+$/, "");
  const count = (s, c) => s.split(c).length - 1;
  while (text.endsWith(")") && count(text, ")") > count(text, "(")) text = text.slice(0, -1);
  return DOI.test(text) ? text.toLowerCase() : null;
}

// store.resolve_paper_examples: DOIs become archived titles (titles: {doi: title},
// lower-case DOI keys); unknown DOIs are reported missing, not embedded.
export function resolvePaperExamples(entries = [], titles = {}) {
  const lookup = titles instanceof Map ? titles : new Map(Object.entries(titles || {}));
  const identified = new Map();
  for (const entry of entries) {
    const doi = normalizeDoi(entry);
    if (doi) identified.set(entry, doi);
  }
  if (!identified.size) return { examples: [...entries], missing: [] };
  const examples = [], missing = [];
  for (const entry of entries) {
    const title = identified.has(entry) ? lookup.get(identified.get(entry)) : entry;
    if (title == null) missing.push(entry);
    else if (!examples.includes(title)) examples.push(title);
  }
  return { examples, missing };
}

// ---- Settings ------------------------------------------------------------------

const SECTIONS = Object.keys(SELECT_DEFAULTS.top);
const SCALARS = {
  minTopicRelevance: "min_topic_relevance", minNewsQuality: "min_news_quality",
  minOpportunityRelevance: "min_opportunity_relevance", maxResearchBacklog: "max_research_backlog",
  maxPreprintFrac: "max_preprint_research_frac", maxLowImpactFrac: "max_low_impact_research_frac",
  lowImpactFloor: "low_impact_relevance_floor", finalScoreFloorFrac: "research_final_score_floor_frac",
  finalScoreMinKeep: "research_final_score_min_keep",
};
const DEFAULT_MIN_WINDOW_DAYS = 4;

// The selection settings brewDigest reads, from Settings field names (snake_case,
// as config.Settings / the Settings page store them). Absent fields keep the
// Settings defaults. A section is shown when its include_* switch is on and its
// count is above zero (config.section_enabled); Research is always shown.
export function readerSettings(raw = {}) {
  const s = raw || {};
  const num = (key, fallback) => (s[key] == null || s[key] === "" ? fallback : Number(s[key]));
  const top = {}, min = {}, enabled = {};
  for (const section of SECTIONS) {
    top[section] = Math.trunc(num(`top_${section}`, SELECT_DEFAULTS.top[section]));
    min[section] = Math.trunc(num(`min_${section}`, SELECT_DEFAULTS.min[section]));
  }
  if (top.research === 0) top.research = 1; // Settings upgrades a legacy zero
  for (const section of SECTIONS) {
    const flag = s[`include_${section}`];
    const on = section === "research" ? true : (flag ?? SELECT_DEFAULTS.enabled[section]);
    enabled[section] = section === "research" || (Boolean(on) && top[section] > 0);
  }
  const out = { top, min, enabled, adaptive: Boolean(s.adaptive_section_sizes ?? SELECT_DEFAULTS.adaptive) };
  for (const [name, key] of Object.entries(SCALARS)) out[name] = num(key, SELECT_DEFAULTS[name]);
  out.finalScoreMinKeep = Math.trunc(out.finalScoreMinKeep);
  out.maxResearchBacklog = Math.trunc(out.maxResearchBacklog);
  out.minWindowDays = Math.trunc(num("min_window_days", DEFAULT_MIN_WINDOW_DAYS));
  return out;
}

// ---- The reader object -----------------------------------------------------------

const strings = (values) => Array.from(values || [], (v) => String(v));

// Everything the reader object depends on except the vectors themselves.
// options: {examples?: string[] (already resolved), paperTitles?: {doi: title},
// settings?: snake_case Settings fields}.
export function readerPlan(profile = {}, { examples, paperTitles, settings } = {}) {
  const resolved = examples ?? resolvePaperExamples(strings(profile.seed_works), paperTitles).examples;
  const { texts, weights } = profileParts(profile, resolved);
  const definitions = facetDefinitions(profile);
  const labels = definitions.map(([label]) => label);
  // build_negative_vectors embeds every key as written; weights follow key order.
  const negative = Object.entries(profile.negative_interests || {});
  return {
    parts: texts, weights, definitions, labels,
    priorities: labels.length ? normalizedPriorities(profile, labels) : {},
    negTexts: negative.map(([text]) => text), negWeights: negative.map(([, w]) => Number(w)),
    downweight: strings(profile.downweight), authors: strings(profile.authors_of_interest),
    settings: readerSettings(settings),
  };
}

// The reader object for brewDigest. embedQueries(texts) -> Float32Array[] gets
// raw profile texts (createReaderEmbedder adds the query prefix); it is called
// once, with each distinct text once.
export async function buildReader(profile = {}, { embedQueries, ...options } = {}) {
  const plan = readerPlan(profile, options);
  const facetTexts = plan.definitions.flatMap(([, texts]) => texts);
  const unique = [...new Set([...plan.parts, ...facetTexts, ...plan.negTexts])];
  const vectors = unique.length ? await embedQueries(unique) : [];
  if (vectors.length !== unique.length) throw new Error("Profile embedding returned the wrong number of vectors");
  const byText = new Map(unique.map((text, i) => [text, vectors[i]]));
  const lookup = (texts) => texts.map((text) => byText.get(text));
  const rows = plan.parts.length
    ? profileMatrix(lookup(plan.parts), plan.weights)
    : [new Array(EMPTY_PROFILE_WIDTH).fill(0)];
  const negAxes = lookup(plan.negTexts).map((v) => {
    const norm = Math.sqrt(Array.from(v).reduce((s, x) => s + x * x, 0)) + 1e-9;
    return Array.from(v, (x) => Math.fround(x / norm));
  });
  return {
    profileMatrix: rows, staticRows: rows.length,
    facets: { matrix: plan.labels.length ? facetMatrix(plan.definitions, lookup(facetTexts)) : [],
      labels: plan.labels, priorities: plan.priorities },
    negAxes, negWeights: plan.negWeights, downweight: plan.downweight, authors: plan.authors,
    settings: plan.settings,
  };
}

// ---- Cache key -------------------------------------------------------------------

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

// SHA-256 (hex) of everything the reader object is built from: the derived
// texts, weights, names, priorities, negative interests, author/term lists,
// selection settings and the embedder's identity. Edits that change none of
// these (reordered settings keys, blank keywords, a placeholder bio) keep the key.
export async function readerCacheKey(profile, { signature = "", ...options } = {}) {
  const plan = readerPlan(profile, options);
  // Dict order is part of a plan (it orders rows), so only settings are sorted.
  const payload = JSON.stringify([READER_FORMAT, signature, { ...plan, settings: canonical(plan.settings) }]);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
