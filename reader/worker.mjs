// The brew off the main thread. The page posts {type:"brew", id, input}; the
// worker answers with {type:"progress", id, stage, detail, fraction} messages
// and then {type:"done", id, result} or {type:"error", id, kind, message}.
// {type:"cancel", id} stops a brew between steps; nothing is recorded after it.
//
// Two sources:
//   "reader" (runReaderBrew): the reader's own brew. It opens the reader's
//     store here (IndexedDB works in a worker), loads the day's feed and its
//     vectors (feed.mjs), embeds what this device lacks with bge-small
//     (model.mjs), builds or reuses the reader's comparison vectors (embed.mjs),
//     runs the personal searches (searches.mjs), chooses the digest
//     (digest.mjs), writes the summaries (text.mjs) and records it (store.mjs).
//     input = {source: "reader", now: ms, digestId, timeZone, mode, backfillDays?}
//   "demo" (runBrew): the fictional golden fixture, recorded by the page.
import { brewDigest, catchUpWindow, DEADLINE_DEGRADED, poolDays, sectionOn, versionLinkView } from "./digest.mjs";
import { fundingRegions, loadOpportunityProfile, opportunityContext } from "./opportunities.mjs";
import { readerSettings, unitFloat32 } from "./embed.mjs";
import { SELECT_DEFAULTS } from "./select.mjs";
import { DIGEST_EXTRAS, READER_CACHE } from "./services.mjs";

export const STAGES = ["ingest", "dedupe", "rank", "summarize", "render", "done"];

const f16 = (bits) => {
  const s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 0x1f, m = bits & 0x3ff;
  return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// The demo feed: the fictional golden snapshot, its vectors inline.
export async function loadDemoFeed({ base, fetcher = globalThis.fetch }) {
  const response = await fetcher(new URL("fixtures/digest-golden.json", base));
  if (!response.ok) throw Object.assign(new Error(`Demo feed unavailable (${response.status})`), { kind: "offline" });
  const golden = await response.json();
  const cache = new Map();
  const personal = new Map();
  const vectorOf = (key, record) => {
    if (cache.has(key)) return cache.get(key);
    const raw = golden.vectors[key];
    if (!raw) return personal.get(key) ?? record?.vec ?? null;
    const bytes = fromBase64(raw);
    const vec = Float32Array.from(new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2), f16);
    cache.set(key, vec);
    return vec;
  };
  const r = golden.scenarios[0].reader;
  const reader = { profileMatrix: r.profile.slice(0, r.static_rows), staticRows: r.static_rows, facets: r.facets,
    negAxes: r.neg_axes, negWeights: r.neg_weights, downweight: r.downweight, authors: r.authors };
  return { feed: golden.feed, vectorOf, reader, now: Date.parse(golden.now), profile: golden.profile ?? null,
    setPersonal: (entries) => { for (const [k, v] of entries) personal.set(k, v); } };
}

/**
 * One brew, with its dependencies injected so it runs the same in a worker
 * and in a node test. deps = {loadFeed, loadDemoFeed, cancelled: () => bool}.
 * Returns {picks, funnel, consumedPins, windowDays, now} with each pick's
 * item stripped of its vector (the page never needs it).
 */
/**
 * Apply the reader's Digest sections settings: switched-off sections are not
 * brewed, and each section's maximum becomes its top count.
 * sections: {industry: {on, max}, ai: …}; topResearch: number.
 */
export function withSections(reader, sections = {}, topResearch = null) {
  const base = reader.settings || {};
  // brewDigest replaces whole default objects, so start from the defaults.
  const enabled = { ...SELECT_DEFAULTS.enabled, ...(base.enabled || {}) }, top = { ...SELECT_DEFAULTS.top, ...(base.top || {}) };
  for (const [name, s] of Object.entries(sections || {})) {
    enabled[name] = !!s.on;
    if (s.on && s.max >= 1) top[name] = s.max;
  }
  if (topResearch >= 1) top.research = topResearch;
  return { ...reader, settings: { ...base, enabled, top } };
}

export async function runBrew(input, progress, deps) {
  const check = () => {
    if (deps.cancelled?.()) throw Object.assign(new Error("Brew stopped"), { kind: "cancelled" });
  };
  progress("ingest", "Fetching today’s papers…", 0.1);
  const windowDays = catchUpWindow({ lastDigestAt: input.lastDigestAt ?? null, now: input.now,
    timeZone: input.timeZone, backfillDays: input.backfillDays });
  let loaded, reader = input.reader, now = input.now;
  if (input.source === "demo") {
    loaded = await deps.loadDemoFeed({ base: input.base });
    reader ??= loaded.reader;
    now = input.demoNow ?? loaded.now; // the fixture's day, so its papers are in the window
  } else {
    const days = poolDays(windowDays, { backfillDays: input.backfillDays });
    loaded = await deps.loadFeed({ base: input.base, now, days, normalize: unitFloat32 });
  }
  if (reader && (input.sections || input.topResearch)) reader = withSections(reader, input.sections, input.topResearch);
  if (!reader && input.profile && deps.embedReader) {
    progress("ingest", "Preparing your topics for comparison…", 0.25);
    reader = await deps.embedReader(input.profile, { now });
  }
  if (!reader) throw Object.assign(new Error("Your topics have not been prepared yet"), { kind: "invalid" });
  if (input.personal?.length) loaded.setPersonal(input.personal);
  check();
  progress("dedupe", `Checking ${loaded.feed.items.length} papers against what you have seen…`, 0.35);
  check();
  progress("rank", "Ranking against your interests…", 0.55);
  const out = brewDigest(loaded.feed, reader, input.history || {}, { now, digestId: input.digestId,
    windowDays, mode: input.mode || "usual", timeZone: input.timeZone || "UTC", vectorOf: loaded.vectorOf,
    profile: input.profile ?? loaded.profile ?? null });
  check();
  progress("summarize", `Choosing ${out.picks.length} picks…`, 0.85);
  const picks = out.picks.map((p) => {
    const { vec, text, ...item } = p.item; // eslint-disable-line no-unused-vars
    return { ...p, item };
  });
  // Which sources answered for this feed: the page's "Latest source check".
  // Whether a thin result counts as degraded is the caller's decision.
  const sources = Object.entries(loaded.feed.sources || {}).map(([source, s]) => ({ source, ok: !!s.ok,
    items: s.items ?? 0, error: s.error ?? null }));
  return { picks, funnel: out.funnel, consumedPins: out.consumedPins, windowDays, now, sources,
    feedGeneratedAt: loaded.feed.generated_at ?? null };
}

// ---- The reader's own brew ---------------------------------------------------------

const brewError = (kind, message, extra = {}) => Object.assign(new Error(message), { kind, ...extra });

// The vector space a cached reader object was built in (embed.createReaderEmbedder
// signature for the CPU engine the shared vectors were computed with).
export const READER_SIGNATURE = JSON.stringify(["BAAI/bge-small-en-v1.5", "Represent this sentence for searching relevant passages: ", "", "browser-onnx"]);

// The personal searches' passage vectors, kept between brews: the searches
// return mostly the same papers for days, and each costs this device about a
// second to embed. Keyed by a hash of the exact passage text, tied to the
// vector space (READER_SIGNATURE plus the model bundle), forgotten after
// SEARCH_VECTOR_DAYS without use and capped at SEARCH_VECTOR_MAX entries.
export const SEARCH_VECTORS = "searchVectors"; // kv: {tag, entries: {hash: {vec, at}}}
export const SEARCH_VECTOR_DAYS = 15;
export const SEARCH_VECTOR_MAX = 4000;
export const OPPORTUNITY_QUERY = "opportunityQuery"; // kv cache: {tag, vec}

// The embedded opportunityContext(profile) query for the funding/events
// relevance nudge (pipeline._apply_opportunity_profile_relevance), kept until
// the profile text or the vector space changes. Null when neither deadline
// section is on or the profile cannot be read (brewDigest then reports the
// profile problem as run_all does).
export async function opportunityQueryVector({ store, settings, readerSettings, tag, embedQueries }) {
  const merged = { ...SELECT_DEFAULTS, ...(readerSettings || {}) };
  if (!["opportunities", "events"].some((name) => sectionOn(merged, name))) return null;
  let text;
  try { text = opportunityContext(loadOpportunityProfile(settings.opportunityProfile ?? null)); } catch { return null; }
  if (!text) return null;
  const key = JSON.stringify([tag, text]);
  const kept = await store.getValue(OPPORTUNITY_QUERY, null);
  if (kept?.tag === key && kept.vec instanceof Float32Array && kept.vec.length) return kept.vec;
  const [vec] = await embedQueries([text]);
  const value = Float32Array.from(vec);
  try { await store.setValue(OPPORTUNITY_QUERY, { tag: key, vec: value }); } catch { /* embedded again next brew */ }
  return value;
}

async function textHash(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Keep every record for coverage, version links and deduplication. A single
// in-window or retained copy is enough to require its exact text.
export function wantedPassages(texts, rows, cutoff, retained) {
  return new Set(texts.filter((_, i) => rows[i].section !== "research"
    || !(rows[i].window < cutoff) || retained.has(rows[i].key)));
}

// Match the public file locally. No reader text or lookup key is sent.
export async function awardVectors(info, missing, fetcher = fetch) {
  const matches = new Map();
  try {
    const response = await fetcher(new URL("award-vectors.json", info.feed), {
      credentials: "omit", signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return matches;
    const { release, vectors } = await response.json();
    if (!release || release !== info.release) return matches;
    for (const [key, text] of missing) if (vectors[key]) matches.set(text, vectors[key]);
  } catch { /* optional public comparisons, local inference on a miss */ }
  return matches;
}

async function savePassages(store, cache) {
  try { await store.setValue(SEARCH_VECTORS, cache); }
  catch { /* a full store only costs the next brew the embedding again */ }
}

// A deferred entry stores just its batch width until a wider window needs it.
export async function keptPassageVectors(texts, { store, tag, now, embed, wanted = new Set(texts), stage }) {
  const saved = stage?.cache ?? await store.getValue(SEARCH_VECTORS, null);
  const entries = saved?.tag === tag ? { ...saved.entries } : {};
  const cutoff = now - SEARCH_VECTOR_DAYS * 86400000;
  const hashes = await Promise.all(texts.map(textHash));
  const missing = new Map();
  const widths = new Map();
  const usable = e => e?.at >= cutoff && ((e.vec instanceof Float32Array && e.vec.length > 0)
    || (e.vec == null && Number.isInteger(e.width) && e.width > 0 && e.width <= 512));
  hashes.forEach((h, i) => {
    const e = entries[h], text = texts[i];
    if (usable(e)) {
      if (e.vec || !wanted.has(text)) return;
      widths.set(text, e.width);
    }
    missing.set(h, text);
  });
  let embedded = 0;
  if (missing.size) {
    const fresh = await embed([...missing.values()], wanted, widths, missing);
    [...missing.keys()].forEach((h, i) => {
      const text = missing.get(h);
      if (fresh[i]) {
        entries[h] = { vec: Float32Array.from(fresh[i]), at: now };
        embedded++;
      } else if (widths.has(text) && !wanted.has(text)) entries[h] = { width: widths.get(text), at: now };
      else throw new Error("Missing search embedding");
    });
  }
  for (const h of hashes) entries[h].at = now;
  const kept = Object.entries(entries).filter(([, e]) => usable(e))
    .sort((a, b) => b[1].at - a[1].at).slice(0, SEARCH_VECTOR_MAX);
  const vectors = hashes.map((h) => entries[h].vec ?? null);
  const cache = { tag, entries: Object.fromEntries(kept) };
  if (stage) stage.cache = cache;
  else await savePassages(store, cache);
  return { vectors, embedded };
}

// The searches' requests, minus what a page may not set: browsers refuse a
// User-Agent header (and a CORS preflight would fail on it).
export function searchFetch(fetchImpl) {
  return (url, init = {}) => {
    const headers = { ...(init.headers || {}) };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === "user-agent") delete headers[name];
    return fetchImpl(url, { ...init, headers, credentials: "omit", referrerPolicy: "no-referrer" });
  };
}

export function oldestPublicUpdate(feed) {
  let oldest = feed.generated_at ?? null;
  for (const source of Object.values(feed.sources || {})) {
    const time = Date.parse(source.fetched_at);
    if ((source.ok || source.expired) && Number.isFinite(time) && (!oldest || time < Date.parse(oldest))) oldest = source.fetched_at;
  }
  return oldest;
}

// "Latest source check": feed sources and all searches actually run in this browser.
export function sourceCheck(feed, personalStats = [], deadlineStats = null) {
  const rows = Object.entries(feed.sources || {}).map(([source, s]) => ({
    source, status: !s.ok ? "failed" : s.venue_fallback ? "partial" : s.carried_forward ? "retained" : "ok",
    venueFallback: s.venue_fallback,
    items: s.items ?? 0, expired: s.expired, fetchedAt: s.fetched_at ?? null, newest: s.newest ?? null, error: s.error ?? null,
  }));
  for (const s of [...personalStats, ...(deadlineStats || [])]) {
    const partial = s.partial || s.diagnostics?.queries?.some(q => q.truncated);
    rows.push({ source: s.source, status: !s.ok ? "failed" : partial ? "partial" : "ok",
      items: s.items ?? 0, newest: null, error: s.error ?? null, personal: !s.fetchedAt, fetchedAt: s.fetchedAt, authorChecks: s.authorChecks });
  }
  return rows;
}

const SUMMARY_LABELS = { claude_cli: "Claude Code", codex_cli: "Codex", api: "OpenAI-compatible API", anthropic: "Anthropic API" };
// The "About this digest" line: who wrote the summaries. Text the provider
// did not write (extractive_fallback) is labelled local.
export function summarizerLine(provenance, llm = {}) {
  const values = [...(provenance?.values?.() || [])];
  const fallback = values.filter((v) => v === "extractive_fallback").length;
  const provider = values.filter((v) => v !== "extractive" && v !== "extractive_fallback").length;
  const desktop = llm.backend?.startsWith("desktop:");
  if (desktop && !provider) return "Extractive (local, no AI) · desktop summaries unavailable";
  if (!provider) return fallback ? `Extractive (local, no AI) · the ${SUMMARY_LABELS[llm.backend] || "provider"} did not answer` : "Extractive (local, no AI)";
  let line = desktop ? SUMMARY_LABELS[llm.backend.slice(8)] + " via desktop app" : SUMMARY_LABELS[llm.backend] || "Provider";
  if (!desktop && llm.model) line += ` · ${llm.model}`;
  if (fallback) line += ` · ${fallback} extractive (local)`;
  return line;
}

/**
 * The reader's brew. deps = {store, loadFeed, feedBase, loadEmbedder: async () =>
 * {embedQueries, embedPassages}, fetch, cancelled, searches, text, settingsFields}. Records the digest unless coverage is degraded or the brew
 * was cancelled, then prunes. Returns {digestId, count, summarizer, windowDays}.
 */
export async function runReaderBrew(input, progress, deps) {
  const { store, searches, text } = deps;
  const check = () => {
    if (deps.cancelled?.()) throw brewError("cancelled", "Brew stopped before publication. Your saved digest is unchanged.");
  };
  const now = input.now, digestId = input.digestId, timeZone = input.timeZone || "UTC";
  const profile = await store.getProfile();
  if (!profile) throw brewError("invalid", "Add your topics in Settings first.");
  const settings = await store.getSettings();
  const llm = { ...(settings.llm || {}) };
  if (["api", "anthropic"].includes(llm.backend)) llm.apiKey = (await store.getSecrets())[deps.apiKeyName || "LLM_API_KEY"] || "";
  const previous = (await store.digests()).find((d) => d.id !== digestId);
  const windowDays = catchUpWindow({ lastDigestAt: previous?.createdAt ?? null, now, timeZone, backfillDays: input.backfillDays });
  const days = poolDays(windowDays, { backfillDays: input.backfillDays });

  progress("ingest", "Fetching today’s papers…", 0.05);
  let loaded;
  try {
    loaded = await deps.loadFeed({ base: deps.feedBase, now, days, normalize: unitFloat32 });
  } catch (error) {
    throw brewError("offline", `Today’s papers could not be loaded: ${error.message}. Your saved digest is unchanged.`);
  }
  const feed = loaded.feed;
  check();
  await store.refreshRecords(feed.items);
  const keptVectors = await store.personalVectors();
  loaded.setPersonal(keptVectors);

  // The model loads only when something needs embedding.
  let embedder = null;
  const model = async () => {
    if (!embedder) {
      progress("ingest", "Loading the comparison model on this device…", 0.15);
      embedder = await deps.loadEmbedder();
    }
    return embedder;
  };

  const missing = await store.missingVectors({ now });
  if (missing.length) {
    progress("ingest", `Comparing ${missing.length} of your kept papers…`, 0.2);
    deps.onEmbedding?.("papers");
    const vectors = await (await model()).embedPassages(missing.map((m) => m.text));
    const entries = missing.map((m, i) => [m.key, vectors[i]]);
    await store.putVectors(entries);
    loaded.setPersonal(entries);
    check();
  }

  // The reader's comparison vectors, rebuilt only when what they depend on changed.
  const snake = deps.settingsFields(settings);
  const { resolved: examples } = await store.resolvePaperExamples((profile.seed_works || []).map(String), { feedItems: feed.items });
  const cacheKey = await deps.readerCacheKey(profile, { signature: READER_SIGNATURE, examples, settings: snake });
  const cached = await store.getValue(READER_CACHE, null);
  check();
  const prepareTopics = async () => {
    if (cached?.key === cacheKey) return cached.reader;
    progress("ingest", "Preparing your topics for comparison…", 0.25);
    const { embedQueries } = await model();
    deps.onEmbedding?.("topics");
    const built = await deps.buildReader(profile, { embedQueries, examples, settings: snake });
    await store.setValue(READER_CACHE, { key: cacheKey, reader: built });
    return built;
  };

  // Personal searches (the reader's topics to PubMed and OpenAlex) and the
  // funding and event sources this browser fetches itself run side by side:
  // they ask different hosts.
  let brewFeed = feed, personalStats = [], personalItems = [];
  let deadlineStats = null; // null: not asked (brewDigest's coverage gate skips them)
  const specs = feed.source_specs || [];
  const specByName = new Map(specs.map((spec) => [spec.name, spec]));
  // Search eligibility depends on settings alone, so no need to wait for inference.
  const merged = readerSettings(snake);
  const deadlineOn = { opportunities: sectionOn(merged, "opportunities"), events: sectionOn(merged, "events") };
  let opportunityProfile = null;
  if (deadlineOn.opportunities || deadlineOn.events) {
    try { opportunityProfile = loadOpportunityProfile(settings.opportunityProfile ?? null); } catch { /* brewDigest reports it */ }
  }
  const fundingSpecs = deps.funding && opportunityProfile ? specs.filter((spec) => spec.fetch === "browser") : [];
  const personal = specs.some(searches.isPersonalSource);
  if (personal || fundingSpecs.length) {
    progress("ingest", personal && fundingSpecs.length ? "Searching PubMed, OpenAlex and funding sources for your topics…"
      : personal ? "Searching PubMed and OpenAlex for your topics…" : "Checking funding and event sources…", 0.35);
  }
  const sleep = deps.sleep ? { sleep: deps.sleep } : {};
  // Compare personal papers while Grants.gov is still fetching details.
  // Keep the two embedding calls serial: they share the model and vector cache.
  const pendingFunding = fundingSpecs.length ? deps.funding.searchByProvider({ profile, specs: fundingSpecs, now, fetch: searchFetch(deps.fetch),
      loadEu: deps.loadEu, sections: deadlineOn, regions: fundingRegions(opportunityProfile.country), ...sleep })
      .catch((error) => ({ items: [], stats: fundingSpecs.map((spec) => ({ source: spec.name, section: spec.section,
        ok: false, items: 0, error: String(error?.message || error).slice(0, 200) })) })) : null;
  // Only overlap a first Brew. Returning readers should use their cached
  // corrected papers directly, including any rebuilt history.
  const listings = !cached && !missing.length ? new Map() : null;
  const [found, reader] = await Promise.all([
    personal ? searches.searchByProvider({ profile, specs, days, now, listings, fetch: searchFetch(deps.fetch), ...sleep,
      loadAcs: deps.loadAcs, openAlexKey: input.openAlexKey,
      onRateLimit: ms => progress("ingest", `OpenAlex is busy. Retrying in ${Math.ceil(ms / 1000)} seconds…`, null),
    }) : null,
    prepareTopics(),
  ]);
  check();
  const retained = new Set(keptVectors.map(([key]) => key));
  const cutoff = now - poolDays(windowDays, { minWindowDays: reader.settings?.minWindowDays ?? 4 }) * 86400000;
  let publicAwards; // A title correction can replay the same Funding records.
  const embedPassages = async (texts, rows, stage, batches) => {
    // On a history rebuild, use the ordinary passage memo so overlapping
    // imported papers keep their place outside the fresh model batches.
    const wanted = rows && !missing.length ? wantedPassages(texts, rows, cutoff, retained) : new Set(texts);
    return (await keptPassageVectors(texts, { store, now, wanted, stage,
      tag: JSON.stringify([READER_SIGNATURE, deps.modelTag ?? null]),
      embed: async (fresh, needed, widths, uncached) => {
        const encoder = await model();
        const awards = deps.awards && rows?.some(row => deps.funding.publicAwardSource(specByName.get(row.spec)))
          ? (publicAwards ??= await deps.awards(uncached)) : null;
        return encoder.embedWindow && (batches || awards?.size || widths.size || fresh.some(t => !needed.has(t)))
          ? encoder.embedWindow(fresh, needed, widths, awards, batches) : encoder.embedPassages(fresh);
      } })).vectors;
  };
  if (found) {
    personalStats = found.stats;
    personalItems = found.items;
    const degraded = searches.personalCoverageError(specs, found.stats);
    if (degraded) throw brewError("degraded", degraded, { sources: personalStats });
  }
  // Keep the working cache local until Crossref confirms the paper titles.
  // Funding can use the same model and cache while a slow listing retries.
  const batches = listings?.size && personalItems.length ? new Map() : null;
  async function compare(stage) {
    const groups = [];
    const embed = (texts, rows) => embedPassages(texts, rows, stage, batches);
    if (personalItems.length) {
      progress("ingest", `Comparing ${personalItems.length} papers from your own searches…`, 0.45);
      deps.onEmbedding?.("papers");
      groups.push(await searches.personalRecords(personalItems, { now, specs, embedPassages: embed }));
      check();
    }
    const funding = await pendingFunding;
    check();
    if (funding) deadlineStats = funding.stats;
    if (funding?.items.length) {
      progress("ingest", `Comparing ${funding.items.length} funding and event records…`, 0.5);
      deps.onEmbedding?.("deadlines");
      groups.push(await searches.personalRecords(funding.items, { now, specs, embedPassages: embed, recordFields: row => ({
        ...deps.funding.deadlineRecordFields(row, specByName.get(row.spec)),
        ...(row.spec && row.spec !== row.source ? { spec: row.spec } : {}),
      }) }));
      check();
    }
    return groups;
  }
  const stage = batches ? {} : null;
  let groups = await compare(stage);
  if (stage) {
    progress("ingest", "Checking paper titles with Crossref…", 0.54);
    const changed = await searches.applyAcsTitles(personalItems, listings);
    check();
    // A changed title can shift batch boundaries. Only identical model
    // inputs can reuse the provisional results, including for Funding.
    if (changed) groups = await compare(null);
    else if (stage.cache) await savePassages(store, stage.cache);
  }
  for (const records of groups) {
    loaded.setPersonal(records.filter(r => r.vector).map(r => [r.key, r.vector]));
    brewFeed = searches.mergePersonal(brewFeed, records.map(({ vector, ...r }) => r), { specs }); // eslint-disable-line no-unused-vars
  }

  progress("dedupe", `Checking ${brewFeed.items.length} papers against what you have seen…`, 0.55);
  const history = await store.history({ now, digestId, minTopicRelevance: reader.settings?.minTopicRelevance });
  check();
  progress("rank", "Ranking against your interests…", 0.65);
  const opportunityQuery = await opportunityQueryVector({ store, settings, readerSettings: reader.settings,
    tag: JSON.stringify([READER_SIGNATURE, deps.modelTag ?? null]),
    embedQueries: async (texts) => (await model()).embedQueries(texts) });
  check();
  const out = brewDigest(brewFeed, reader, history, { now, digestId, windowDays, mode: input.mode || "usual", timeZone,
    vectorOf: loaded.vectorOf, personalStats, personalItems, profile,
    opportunityProfile: settings.opportunityProfile ?? null, opportunityQuery, deadlineStats });
  // pipeline.ingest_all's coverage gates (digest.mjs coverageError): a degraded
  // brew stops, and the saved digest stays.
  if (out.coverage) throw brewError("degraded", out.coverage.message || String(out.coverage), { gate: out.coverage.gate });
  // Papers still publish when every funding or events source fails, unless
  // that would replace listings today's digest already has.
  const today = out.failedDeadlineSections?.length ? await store.digest(digestId) : null;
  const known = today ? (await store.getValue(DIGEST_EXTRAS(digestId), {}))?.failedDeadlineSections || [] : [];
  const lost = out.failedDeadlineSections?.find((s) => !known.includes(s) && today?.picks?.some((p) => p.section === s));
  if (lost) throw brewError("degraded", DEADLINE_DEGRADED(lost), { gate: "deadline" });
  if (out.emptyDeadlineSections?.length) {
    progress("rank", "Ranking against your interests…", 0.7, { emptyDeadlineSections: out.emptyDeadlineSections });
  }
  if (!out.picks.length) {
    throw brewError("degraded", "No papers matched your topics in this window. Your saved digest is unchanged; try again after the next feed update.");
  }
  check();

  progress("summarize", `Writing summaries for ${out.picks.length} picks…`, 0.75);
  const records = out.picks.map((p) => p.item);
  let summarized;
  try {
    if (llm.backend?.startsWith("desktop:")) {
      const { desktopSummaries } = await import("./real-services.mjs");
      summarized = await desktopSummaries(records, profile, llm.backend.slice(8), deps);
    } else {
      summarized = await text.summarizeItems(records, profile, { settings: llm, fetch: deps.fetch, signal: deps.signal });
    }
  } catch (error) {
    if (error instanceof text.SummaryCancelled) throw brewError("cancelled", "Brew stopped before publication. Your saved digest is unchanged.");
    throw error;
  }
  const picks = out.picks.map((p) => {
    const id = Number(p.item.seq);
    const item = { ...p.item, summary: summarized.summaries.get(id) || "" };
    const signature = summarized.signatures?.get(id);
    if (signature) item.desktopSummarySignature = signature;
    else delete item.desktopSummarySignature;
    return { ...p, item };
  });
  check();

  progress("render", "Saving today’s digest…", 0.9);
  const recorded = await store.recordDigest({ digestId, now, result: { ...out, picks }, mode: input.mode || "usual", windowDays,
    vectorOf: loaded.vectorOf });
  const byKey = new Map(brewFeed.items.map((it) => [it.key, it]));
  const strip = (item) => { const { vec, text: _t, id, reasonPenalty, vector, ...rest } = item; return rest; }; // eslint-disable-line no-unused-vars
  const feedGeneratedAt = oldestPublicUpdate(feed);
  await store.setValue(DIGEST_EXTRAS(digestId), {
    summarizer: summarizerLine(summarized.provenance, llm),
    sourceCheck: sourceCheck(feed, personalStats, deadlineStats),
    feedGeneratedAt,
    // The overflow shelf: each paper's whole record and vector, so rating or
    // pinning one keeps it like any shown paper.
    overflow: Array.isArray(out.overflow) ? out.overflow.map((o) => {
      const key = o.key ?? o.id;
      const item = byKey.get(key) || o.item || o;
      const vec = loaded.vectorOf(key, item);
      return { key, record: strip({ ...item, key }), vec: vec ? Array.from(vec) : null };
    }) : undefined,
    notShown: out.notShown ?? null,
    researchByTopic: out.researchByTopic,
    researchHighlights: out.researchHighlights,
    // What each card shows beyond its record: other versions, an open copy, the
    // slot it filled, why it was picked and where its topic's words appear.
    cards: Object.fromEntries(picks.map((p) => [p.id ?? p.item.key, {
      versionLinks: (p.versionLinks || []).map(versionLinkView),
      openCopy: p.openCopy || null, selectionReason: p.selectionReason || "",
      whyShown: p.whyShown || [], topicSupport: p.topicSupport || null, opportunity: p.opportunity || null }])),
    // Enabled deadline sections with no qualifying record ("No qualifying
    // funding or events records today.").
    emptyDeadlineSections: out.emptyDeadlineSections || [],
    failedDeadlineSections: out.failedDeadlineSections || [],
    appOnlySources: out.appOnlySources || [],
  });
  // Pip's deck for this digest, rebuilt from the brew as run_all does. Pip
  // must never break a brew.
  if (deps.tea) {
    try {
      const catchupLoaded = feed.main_from && feed.items.some((it) => it.window_date < feed.main_from);
      await deps.tea.teaDeck({ digestId, store, feedItems: brewFeed.items, profile, now, refresh: true,
        feedCoveredSince: feed.main_from && !catchupLoaded ? Date.parse(feed.main_from) : null });
    } catch { /* the reading page composes a deck on its own */ }
  }
  try {
    await store.prune({ now });
    await store.pruneVectors({ now });
  } catch { /* retention runs again after the next brew */ }
  return { digestId, count: recorded.picks.length, summarizer: summarizerLine(summarized.provenance, llm), windowDays,
    emptyDeadlineSections: out.emptyDeadlineSections || [],
    feedGeneratedAt, firstBrew: !previous && recorded.createdAt === now };
}

// ---- Worker entry ---------------------------------------------------------
const inWorker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
if (inWorker) {
  const controllers = new Map();
  globalThis.addEventListener("message", async (event) => {
    const { type, id, input } = event.data || {};
    if (type === "cancel") { controllers.get(id)?.abort(); return; }
    if (type !== "brew") return;
    const controller = new AbortController();
    controllers.set(id, controller);
    const progress = (stage, detail, fraction, extra = {}) =>
      globalThis.postMessage({ ...extra, type: "progress", id, stage, detail, fraction });
    try {
      let result;
      if (input.source === "reader") {
        const [storeModule, feedModule, embedModule, modelModule, searches, text, services] = await Promise.all([
          import("./store.mjs"), import("./feed.mjs"), import("./embed.mjs"), import("./model.mjs"), import("./searches.mjs"),
          import("./text.mjs"), import("./real-services.mjs")]);
        const [tea, funding] = await Promise.all([import("./tea.mjs"), import("./funding-sources.mjs")]);
        const store = await storeModule.openBrowserStore(globalThis.indexedDB);
        const info = await modelModule.readerBuildInfo();
        const publicListing = async file => {
          const response = await fetch(new URL(file, info.feed), { credentials: "omit", signal: AbortSignal.timeout(1500) });
          return response.ok ? response.json() : null;
        };
        let embedding = "papers";
        result = await runReaderBrew(input, progress, {
          store, searches, text, tea, funding, feedBase: info.feed, modelTag: info.models, fetch: globalThis.fetch.bind(globalThis), signal: controller.signal,
          cancelled: () => controller.signal.aborted,
          awards: missing => awardVectors(info, missing),
          loadAcs: () => publicListing("acs-titles.json"),
          loadEu: key => publicListing(`eu-${key}.json`),
          loadFeed: feedModule.loadFeed, buildReader: embedModule.buildReader, readerCacheKey: embedModule.readerCacheKey,
          settingsFields: services.settingsFields, onEmbedding: (kind) => { embedding = kind; },
          loadEmbedder: () => modelModule.loadReaderEmbedder({ info, shouldCancel: () => controller.signal.aborted,
            progress: (p) => {
              if (p?.phase !== "encoding" || !p.total) return;
              const label = embedding === "topics" ? "Preparing your topics" : embedding === "deadlines"
                ? "Comparing funding and events" : "Comparing papers on this device";
              progress("ingest", `${label}: ${p.completed} of ${p.total}…`, null);
            } }),
        });
      } else {
        const deps = { loadDemoFeed, cancelled: () => controller.signal.aborted,
          loadFeed: async (args) => (await import("./feed.mjs")).loadFeed(args) };
        result = await runBrew(input, progress, deps);
      }
      globalThis.postMessage({ type: "done", id, result });
    } catch (error) {
      globalThis.postMessage({ type: "error", id, kind: error.kind || "failed", message: String(error.message || error) });
    } finally {
      controllers.delete(id);
    }
  });
}
