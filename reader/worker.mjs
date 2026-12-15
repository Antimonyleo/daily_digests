// The brew off the main thread: load the feed and its vectors, build the
// reader's comparison vectors, and choose the digest (reader/digest.mjs).
// The page posts {type:"brew", id, input}; the worker answers with
// {type:"progress", id, stage, detail, fraction} messages and then
// {type:"done", id, result} or {type:"error", id, kind, message}.
// {type:"cancel", id} stops a brew between steps.
//
// input = {
//   source: "feed" | "demo",
//   base: URL of the site's assets/ folder (feed) or of reader/ (demo),
//   now: ms, digestId, timeZone, mode: "full"|"usual"|"minimal",
//   lastDigestAt: ms|null, backfillDays,
//   reader: the reader object brewDigest needs, or null: then it is built
//           here from `profile` by reader/embed.mjs (the demo fixture carries one),
//   profile: the Profile (reader/services.mjs) when `reader` is null,
//   history: {votes, known, shown, carryover, facetHistory},
//   personal: [[key, Float32Array]] vectors kept on this device,
// }
import { brewDigest, catchUpWindow, poolDays } from "./digest.mjs";
import { SELECT_DEFAULTS } from "./select.mjs";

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
  return { feed: golden.feed, vectorOf, reader, now: Date.parse(golden.now),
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
    loaded = await deps.loadFeed({ base: input.base, now, days });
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
    windowDays, mode: input.mode || "usual", timeZone: input.timeZone || "UTC", vectorOf: loaded.vectorOf });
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

// ---- Worker entry ---------------------------------------------------------
const inWorker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
if (inWorker) {
  const cancelled = new Set();
  globalThis.addEventListener("message", async (event) => {
    const { type, id, input } = event.data || {};
    if (type === "cancel") { cancelled.add(id); return; }
    if (type !== "brew") return;
    const progress = (stage, detail, fraction) => globalThis.postMessage({ type: "progress", id, stage, detail, fraction });
    try {
      const deps = { loadDemoFeed, cancelled: () => cancelled.has(id),
        loadFeed: async (args) => (await import("./feed.mjs")).loadFeed(args),
        // reader/embed.mjs (in progress elsewhere) is expected to export
        // buildReader(profile, {now}) -> the reader object brewDigest takes.
        embedReader: async (profile, opts) => (await import("./embed.mjs")).buildReader(profile, opts) };
      const result = await runBrew(input, progress, deps);
      globalThis.postMessage({ type: "done", id, result });
    } catch (error) {
      globalThis.postMessage({ type: "error", id, kind: error.kind || "failed", message: String(error.message || error) });
    } finally {
      cancelled.delete(id);
    }
  });
}
