// A reader's daily digest from the shared feed, in the brew's order of steps
// (pipeline.run_all): candidate window, rating/shown/known filters, duplicate
// copies, cross-day repeats, quality gate, scoring, then selection.
// Everything that does not depend on the reader comes precomputed in the feed
// (browser/reader_feed.py); this module only applies the reader's own state.
import { scorePool, prepareProfile, containsTerm, unit, fuse, negativePenalty, DEFAULTS as RANK_DEFAULTS } from "./rank.mjs";
import { attributeItems, topicSelectionOrder, fold } from "./profile.mjs";
import {
  SELECT_DEFAULTS, DEADLINE_SECTIONS, filterOffTopic, dynamicSectionCaps, researchCeiling, pickTopPerSection,
  restoreResearchOrder, applyReadingMode,
} from "./select.mjs";
// Only called at run time: searches.mjs imports FEED_MAX_DAYS from here.
import { articleDoi, canonicalizeUrl, extractArxivId, hostname, openAccessLocation, urlsplit } from "./searches.mjs";
import { displaySourceName, safeUrl } from "./text.mjs";
import { stem } from "./stem.mjs";
import {
  assessOpportunity, fundingRegions, isAppOnly, isBundled, loadOpportunityProfile, opportunityDisplay,
  readerSourceSections, routeCall, servesReader,
} from "./opportunities.mjs";

const DAY = 86400000;
// The feed reaches back this far (its preprint and journal-listing catch-up).
export const FEED_MAX_DAYS = 14;
export const SHOWN_LOOKBACK_DAYS = 30; // store.exclude_previously_shown
export const NEAR_DUP_DAYS = 7; // Settings.cross_day_dedupe_days
export const NEAR_DUP_THRESHOLD = 0.93; // Settings.cross_day_dedupe_threshold
export const VERSION_COOLDOWN_DAYS = 14; // rank/near_dup.py

// ---- Ratings (votes.py) ----------------------------------------------------

export const REASON_PENALTIES = Object.freeze({
  off_topic: 0.12, low_impact: 0.10, promotional: 0.14, already_known: 0.08, too_technical: 0.04,
  not_urgent: 0.07, access_friction: 0.08, duplicate: 0.10, too_contextual: 0.08, low_quality: 0.10,
});
const ALLOWED_REASONS = new Set(Object.keys(REASON_PENALTIES));
const NON_SEMANTIC_REASONS = new Set(["already_known", "not_urgent", "duplicate", "access_friction",
  "low_quality", "low_impact", "promotional", "too_technical"]);
const GENERALIZABLE = new Set(["low_impact", "promotional", "access_friction"]);
const HALF_LIFE_DAYS = 60;
const GOOD_COUNTER_SIGNAL = 0.14;
const CAPS = { source: 0.12, bucket: 0.06, content: 0.045 };
const NEUTRAL_GRADE = 50;
const ROCCHIO = { alpha: 0.08, beta: 0.04, decay: 0.995 };

export const valueToGrade = (value) => ({ 1: 70, 0: 40, [-1]: 10 })[value] ?? 40;
export const gradeWeight = (grade) => Math.max(-1, Math.min(1, (grade - NEUTRAL_GRADE) / 50));
const gradeOf = (vote) => (vote.grade ?? valueToGrade(vote.value));

// A negative explained only by access, timing, repetition or article quality
// says nothing about the topic.
export function isSemanticVote(value, reasons = []) {
  const valid = reasons.filter((r) => ALLOWED_REASONS.has(r));
  return value === 1 || (value === -1 && (!valid.length || !valid.every((r) => NON_SEMANTIC_REASONS.has(r))));
}

// Latest rating per paper. `votes` is the rating log; the newest entry wins.
// Each entry: {key, value, grade, reasons, at, seq, record}, where `record` is
// the rated paper as the feed carried it and `seq` the order it was first stored.
export function latestVotes(votes) {
  const latest = new Map();
  for (const vote of [...votes].sort((a, b) => b.at - a.at)) {
    if (!latest.has(vote.key)) latest.set(vote.key, vote);
  }
  return latest;
}

export function signedVoteCount(latest) {
  let count = 0;
  for (const vote of latest.values()) if (vote.value === 1 || vote.value === -1) count += 1;
  return count;
}

// kNN exemplars: topic-teaching ratings, liked then disliked, each in storage order.
export function voteExemplars(latest, vectorOf) {
  const bySeq = [...latest.values()].sort((a, b) => a.seq - b.seq);
  const out = [[], []];
  for (const vote of bySeq) {
    if (!isSemanticVote(vote.value, vote.reasons || [])) continue;
    const vec = vectorOf(vote.key, vote.record);
    if (!vec) continue;
    const w = Math.fround(Math.max(0.05, Math.abs(gradeOf(vote) - NEUTRAL_GRADE) / 50));
    out[vote.value > 0 ? 0 : 1].push({ key: vote.key, vec, gw: vote.value > 0 ? w : -w });
  }
  return [...out[0], ...out[1]];
}

// The learned profile row (votes._rebuild_rocchio_profile + rank/profile
// append_learned_profile): recent topic ratings pull harder.
export function learnedProfileRow(latest, vectorOf, matrix) {
  const staticRows = matrix.length;
  const canonical = [...latest.values()].sort((a, b) => b.at - a.at)
    .filter((vote) => isSemanticVote(vote.value, vote.reasons || []));
  if (!canonical.length || !staticRows) return null;
  let learned = null;
  canonical.forEach((vote, rank) => {
    const vec = vectorOf(vote.key, vote.record);
    if (!vec) return;
    learned ??= new Float32Array(vec.length);
    const weight = gradeWeight(gradeOf(vote));
    const factor = (weight >= 0 ? ROCCHIO.alpha : ROCCHIO.beta) * weight * ROCCHIO.decay ** rank;
    for (let d = 0; d < vec.length; d++) learned[d] = Math.fround(learned[d] + Math.fround(factor * vec[d]));
  });
  if (!learned) return null;
  const norm = Math.fround(Math.hypot(...learned));
  const gamma = Math.min(0.25, canonical.length / 60);
  if (!(norm >= 1e-6) || gamma < 0.02) return null;
  // Below three rows a new row also enlarges the top-three mean's divisor.
  // Start at the existing weighted mean, then move toward the rated papers.
  if (staticRows < 3) {
    const rows = prepareProfile(matrix);
    return Array.from(learned, (x, i) => {
      const center = rows.reduce((sum, row) => sum + row.w * row.u[i], 0) / staticRows;
      return Math.fround((1 - gamma) * center + gamma * x / norm);
    });
  }
  const rowWeight = gamma * staticRows / (1 - gamma);
  return Array.from(learned, (x) => Math.fround(Math.fround(x / norm) * rowWeight));
}

// Soft penalties that reason chips on a source, kind of source or kind of
// article carry to its future papers (votes.reason_penalty_map).
export function reasonPenaltyMap(latest, now) {
  const bySeq = [...latest.values()].sort((a, b) => a.seq - b.seq);
  const reasoned = bySeq.filter((v) => (v.value === -1 || v.value === 0) && (v.reasons || []).length);
  if (!reasoned.length) return () => 0;
  const tables = { source: new Map(), bucket: new Map(), content: new Map() };
  const add = (name, key, delta) => {
    if (!key) return;
    tables[name].set(key, Math.max(0, Math.min(CAPS[name], (tables[name].get(key) || 0) + delta)));
  };
  const decay = (at) => (at == null ? 1 : 0.5 ** (Math.max(0, (now - at) / DAY) / HALF_LIFE_DAYS));
  const spread = (record, signal) => {
    add("source", String(record.source || "").trim().toLowerCase(), signal * 0.35);
    add("bucket", record.bucket, signal * 0.20);
    add("content", record.facts?.ctype, signal * 0.15);
  };
  for (const vote of reasoned) {
    let total = 0;
    for (const reason of vote.reasons) if (GENERALIZABLE.has(reason)) total += REASON_PENALTIES[reason];
    if (total > 0) spread(vote.record, total * decay(vote.at));
  }
  for (const vote of bySeq) if (vote.value === 1) spread(vote.record, -(GOOD_COUNTER_SIGNAL * decay(vote.at)));
  return (item) => {
    const generalized = (tables.source.get(String(item.source || "").trim().toLowerCase()) || 0)
      + (tables.bucket.get(item.bucket) || 0) + (tables.content.get(item.facts?.ctype) || 0);
    return generalized > 0 ? Math.min(0.30, generalized) : 0;
  };
}

// ---- Window (pipeline._catch_up_window, store.recent_items) -----------------

export function localDate(ms, timeZone = "UTC") {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ms));
}
const dayNumber = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / DAY;

// Days since the last digest (other than today's own) plus one, 2..max.
export function catchUpWindow({ lastDigestAt, now, timeZone = "UTC", backfillDays, maxBackfillDays = 21 }) {
  if (backfillDays > 0) return backfillDays;
  if (lastDigestAt == null) return 2;
  const gap = Math.max(0, dayNumber(localDate(now, timeZone)) - dayNumber(localDate(lastDigestAt, timeZone)));
  return Math.max(2, Math.min(gap + 1, maxBackfillDays));
}

// How far back candidates are gathered; the feed caps a longer gap.
export function poolDays(windowDays, { backfillDays, minWindowDays = 4 } = {}) {
  return Math.min(backfillDays > 0 ? windowDays : Math.max(windowDays, minWindowDays), FEED_MAX_DAYS);
}

// arXiv answers a result count, not a date range: a longer window asks for more.
export function arxivResults(days, { per_two_days: perTwoDays, max }) {
  return Math.min(perTwoDays * Math.max(1, Math.ceil(Math.max(1, days) / 2)), max);
}

// What the brew's sources return for this window, stored once per address:
// the first copy fetched wins (pipeline.ingest_all, dedupe.dedupe_by_url).
export function fetchedItems(items, { days, sections, arxiv }) {
  const results = arxiv ? arxivResults(days, arxiv) : Infinity;
  const fetched = items.filter((it) => sections.has(it.section) && !(it.listing_rank >= results));
  const first = new Map();
  for (const it of fetched) {
    if (it.address && !(first.get(it.address)?.seq <= it.seq)) first.set(it.address, it);
  }
  return fetched.filter((it) => !it.address || first.get(it.address) === it);
}

// store.recent_items: published in the window (a day's clock skew allowed);
// funding calls and events by when they were fetched alone.
export function windowItems(items, { now, days }) {
  const cutoff = now - days * DAY, future = now + DAY;
  return items.filter((it) => Date.parse(it.window_date) >= cutoff
    && (DEADLINE_SECTIONS.has(it.section) || it.published_at == null || Date.parse(it.published_at) <= future));
}

// ---- Reader filters (store.py) -----------------------------------------------

// Feedback on one copy also hides the paper's other copies: a shared DOI,
// PMID, arXiv ID or address, or a same-day title the feed matched.
export function hideWithCopies(items, excluded) {
  if (!excluded.size) return items;
  const durable = new Set();
  for (const identity of excluded.values()) for (const key of identity || []) durable.add(key);
  return items.filter((it) => !excluded.has(it.key) && !it.identity.some((k) => durable.has(k))
    && !(it.title_peers || []).some((k) => excluded.has(k)));
}

export function hidePreviouslyShown(items, shown, { now, digestId }) {
  const cutoff = now - SHOWN_LOOKBACK_DAYS * DAY;
  const keys = new Set(shown.filter((s) => s.at >= cutoff && s.digestId !== digestId).map((s) => s.key));
  return items.filter((it) => DEADLINE_SECTIONS.has(it.section) || !keys.has(it.key));
}

// ---- Duplicate copies (dedupe.dedupe_ranking_candidates) --------------------

// The feed lists, for each group of copies, its members and which copies the
// brew keeps for each window. When the reader's filters removed some copies,
// the kept copies still present stand; failing those, the best-scored copy.
export function collapseCopies(items, groups) {
  const present = new Map();
  items.forEach((it, index) => {
    if (it.group && groups[it.group]) {
      if (!present.has(it.group)) present.set(it.group, []);
      present.get(it.group).push(index);
    }
  });
  if (!present.size) return items;
  const emit = new Map(); // index -> item to place there
  const skip = new Set();
  for (const [name, indexes] of present) {
    const { members, survivors } = groups[name];
    const keys = new Set(indexes.map((i) => items[i].key));
    const dates = new Map(members.map(([key, when]) => [key, when]));
    const oldest = Math.min(...indexes.map((i) => Date.parse(dates.get(items[i].key) ?? items[i].window_date)));
    const entry = survivors.find(([threshold]) => Date.parse(threshold) === oldest);
    const subset = entry ? members.filter(([, when]) => Date.parse(when) >= oldest).map(([key]) => key) : [];
    let kept = entry ? entry[1].filter((key) => keys.has(key)) : [];
    const complete = entry && subset.length === keys.size && subset.every((key) => keys.has(key));
    if (!complete && !kept.length) {
      let best = indexes[0];
      for (const i of indexes) if (items[i].rep_score > items[best].rep_score) best = i;
      kept = [items[best].key];
    }
    const keptSet = new Set(kept);
    const slots = indexes.filter((i) => keptSet.has(items[i].key));
    // The other versions a kept copy links to in this window, among the
    // copies still present (the brew dedupes only what it was given).
    const links = (entry && entry[2]) || {};
    const withLinks = (i) => {
      const own = (links[items[i].key] || []).filter((link) => link.key == null || keys.has(link.key));
      return own.length ? { ...items[i], version_links: own } : items[i];
    };
    // Each kept copy takes the place of the group's first remaining copy.
    const first = indexes[0];
    const ordered = [...slots];
    indexes.forEach((i) => skip.add(i));
    emit.set(first, ordered.map(withLinks));
    if (ordered.length > 1) {
      emit.set(first, [withLinks(ordered[0])]);
      for (const i of ordered.slice(1)) emit.set(i, [withLinks(i)]);
    }
  }
  const out = [];
  items.forEach((it, index) => {
    if (emit.has(index)) out.push(...emit.get(index));
    else if (!skip.has(index)) out.push(it);
  });
  return out;
}

// ---- Repeats across days (rank/near_dup.py) ---------------------------------

const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let d = 0; d < a.length; d++) { dot += a[d] * b[d]; na += a[d] * a[d]; nb += b[d] * b[d]; }
  return dot / ((Math.sqrt(na) + 1e-9) * (Math.sqrt(nb) + 1e-9));
};

// The window's research rows as the brew counts them before store.exclude_publication_companions:
// the feed folds a linked commentary into its paper's record, so count each one back once.
function researchConsidered(pool) {
  const research = pool.filter((it) => it.section === "research");
  const companions = new Set(research.flatMap((it) => (it.companions || []).map((c) => c.key)));
  return research.length + companions.size;
}

// The brew's audit row for an item a pre-ranking filter dropped (near_dup._audit, pipeline._audit_item).
const dropAudit = (it, stage, reason) => ({ stage, reason, key: it.key, source: it.source || "",
  section: it.section || "", title: it.title || "", url: it.url || "" });

// `drops`, when given, collects one near_dup audit row per dropped item: a recent version of the
// same research work (match_type, matched_key) or an embedding near-copy (max_similarity).
export function hideRecentRepeats(items, shown, { now, digestId, vectorOf,
  days = NEAR_DUP_DAYS, threshold = NEAR_DUP_THRESHOLD, drops = [] }) {
  const candidates = new Set(items.map((it) => it.key));
  const recent = (lookback) => {
    const byKey = new Map();
    for (const s of shown) {
      if (s.at >= now - lookback * DAY && s.digestId !== digestId && !candidates.has(s.key)) byKey.set(s.key, s);
    }
    return [...byKey.values()];
  };
  const history = recent(VERSION_COOLDOWN_DAYS).filter((s) => s.section === "research");
  const identifiers = new Map();
  for (const s of history) for (const k of s.identity || []) identifiers.set(k, s);
  const versions = new Set(history.map((s) => s.key));
  let kept = items.filter((it) => {
    if (it.section !== "research") return true;
    const byId = it.identity.find((k) => identifiers.has(k));
    const peers = new Set(it.version_peers || []);
    const matched = byId !== undefined ? identifiers.get(byId)
      : peers.size && [...peers].some((k) => versions.has(k)) ? history.find((s) => peers.has(s.key)) : null;
    if (!matched) return true;
    drops.push({ ...dropAudit(it, "cross_day_near_dup", "same research work in a recent digest"),
      match_type: byId !== undefined ? "identifier" : "preprint_journal_title", matched_key: matched.key,
      cooldown_days: VERSION_COOLDOWN_DAYS });
    return false;
  });
  const lately = recent(days).map((s) => vectorOf(s.key, s)).filter(Boolean);
  if (!lately.length) return kept;
  kept = kept.filter((it) => {
    if (DEADLINE_SECTIONS.has(it.section)) return true;
    const vec = vectorOf(it.key, it);
    if (!vec) return true;
    const best = lately.reduce((m, other) => Math.max(m, cosine(vec, other)), -Infinity);
    if (best < threshold) return true;
    drops.push({ ...dropAudit(it, "cross_day_near_dup", "near-duplicate of a recently shown item"),
      max_similarity: round4(best) });
    return false;
  });
  return kept;
}

// ---- Author watchlist (rank/authors.py) ---------------------------------------

const tokens = (text) => new Set(fold(text).match(/[\p{L}\p{N}]+/gu) || []);
const PARTICLE = /^(?:van|von|de|del|da|di|dos|du|le|la)\s/i;

function bylineTokens(authors) {
  const names = [];
  for (const group of authors.split(/[;\n]+|\s+(?:and|&)\s+/i)) {
    const parts = group.split(",").map((n) => n.trim()).filter(Boolean);
    const sets = parts.map(tokens);
    names.push(...sets);
    if (sets.length === 2) {
      const given = tokens(parts[1].split(/\s+/).slice(1).join(" "));
      if (sets[0].size === 1 || (PARTICLE.test(parts[0]) && [...given].every((t) => t.length === 1))) {
        names.push(new Set([...sets[0], ...sets[1]]));
      }
    }
  }
  return names;
}

const subset = (a, b) => [...a].every((x) => b.has(x));
const sameSet = (a, b) => a.size === b.size && subset(a, b);

export function authorMatch(authors, watchlist) {
  if (!authors || !watchlist.length) return 0;
  const bylines = bylineTokens(authors);
  const literal = authors.split(/[;,\n]+/).map(tokens);
  for (const entry of watchlist) {
    const want = tokens(entry);
    if (want.size >= 2 && (bylines.some((t) => subset(want, t)) || literal.some((t) => sameSet(want, t)))) return 1;
  }
  return 0;
}

// ---- Sources and sections for one reader (pipeline._fetched_sources) -----------

// config.section_enabled: an optional section is on when switched on with a
// size above zero; research is always on.
export function sectionOn(settings, section) {
  if (section === "research") return true;
  return Boolean(settings.enabled?.[section]) && Number(settings.top?.[section] ?? 1) > 0;
}

// Every source the feed describes ({name, section, kind, calls,
// applicant_regions, ok, items, by_days, ...}), from its sources and specs.
export function feedSpecs(feed) {
  const specs = new Map();
  for (const [name, source] of Object.entries(feed.sources || {})) specs.set(name, { name, ...source });
  for (const spec of feed.source_specs || []) specs.set(spec.name, { ...(specs.get(spec.name) || {}), ...spec });
  return specs;
}

// Each source's section for this reader (null: not fetched), given settings
// and the reader's normalised opportunity profile (or null).
export function readerSections(feed, settings, opportunityProfile = null) {
  const s = { ...SELECT_DEFAULTS, ...settings };
  const specs = feedSpecs(feed);
  const on = (name) => sectionOn(s, name);
  return { specs, on, sections: readerSourceSections([...specs.values()], on, opportunityProfile),
    regions: opportunityProfile ? fundingRegions(opportunityProfile.country) : undefined };
}

// Place a feed item as this reader's brew stores it (null: the brew would not
// have it). A funding or events item from a source the reader does not fetch,
// or for applicants in other countries (`source_regions`), is dropped; a call
// source's items take its section; fellowships and awards (`call`) go to
// Events & Calls when it is on, else to Funding, else nowhere (_route_calls).
export function placeItem(item, { specs, sections, on, regions }, eventsOn = on?.("events")) {
  if (!DEADLINE_SECTIONS.has(item.section)) return item;
  const spec = specs.get(item.spec ?? item.source);
  let placed = item;
  if (spec && sections.has(spec.name)) {
    const section = sections.get(spec.name);
    if (section == null) return null;
    if (spec.calls) placed = { ...item, section };
  } else if (on && item.call === true && !on("events") && !on("opportunities")) {
    return null;
  }
  if (regions !== undefined && item.source_regions != null && !servesReader(item.source_regions, regions)) return null;
  return routeCall(placed, spec, eventsOn);
}

// The enabled sources a browser cannot fetch: the installed app's own (local_only).
export function appOnlySources(feed, settings) {
  const s = { ...SELECT_DEFAULTS, ...settings };
  return [...feedSpecs(feed).values()].filter((spec) => isAppOnly(spec) && sectionOn(s, spec.calls
    ? (sectionOn(s, "events") ? "events" : "opportunities") : spec.section || "research")).map((spec) => spec.name);
}

// pipeline.ingest_all's funding/events supply: the deadline sections with a
// networked source configured, those where one answered, and those where an
// answering source returned records. `days` selects the feed's window;
// `deadlineStats` ([{source, ok, items}]) reports the sources this browser
// fetched itself (fetch "browser"); null when it fetched none, so those are
// judged by the feed alone.
export function deadlineSupply(feed, { days, settings = {}, opportunityProfile = null, deadlineStats = null } = {}) {
  const { specs, sections } = readerSections(feed, settings, opportunityProfile);
  const stats = new Map((deadlineStats || []).map((stat) => [stat.source, stat]));
  const maxDays = feed.max_days ?? FEED_MAX_DAYS;
  const index = Math.max(1, Math.min(Math.round(days ?? maxDays), maxDays)) - 1;
  const configured = new Set(), successful = new Set(), nonempty = new Set();
  for (const [name, section] of sections) {
    const spec = specs.get(name);
    if (!DEADLINE_SECTIONS.has(section) || isBundled(spec)) continue;
    const browser = spec.fetch === "browser";
    if (browser && !deadlineStats) continue;
    configured.add(section);
    const by = spec.by_days;
    const stat = browser ? stats.get(name) || { ok: false, items: 0 } : null;
    const ok = stat ? stat.ok : by ? by.ok[index] : spec.ok;
    const items = stat ? stat.items : by ? by.items[index] : spec.items;
    if (ok) {
      successful.add(section);
      if (items) nonempty.add(section);
    }
  }
  const sorted = (set) => [...set].sort(compareCodePoints);
  return { configured: sorted(configured), failed: sorted([...configured].filter((x) => !successful.has(x))),
    empty: sorted([...successful].filter((x) => !nonempty.has(x))) };
}

export const DEADLINE_DEGRADED = (section) => `${section === "opportunities" ? "Funding" : "Events"} source coverage is `
  + "degraded: every configured provider failed. Brew stopped so a partial slate does not replace the current "
  + "digest. Check source health and retry.";

// ---- Coverage gates (pipeline.ingest_all) --------------------------------------

const NO_ITEMS = "No items were retrieved from any configured source; brew stopped to avoid stale "
  + "recommendations. Check network/source health and retry.";
const PERSONALIZED = "Personalized research source coverage is degraded: every configured profile-driven "
  + "research provider failed. Brew stopped so generic feeds do not replace the current personalized digest. "
  + "Check source health and retry.";
const ALL_REMOVED = "All retrieved items were removed during deduplication/language filtering; brew stopped "
  + "to avoid stale recommendations.";

// pipeline._research_source_family for the reader's own searches.
const searchFamily = (kind) => (String(kind || "").trim().toLowerCase().startsWith("openalex") ? "OpenAlex"
  : String(kind || "").trim().toLowerCase() === "pubmed" ? "PubMed" : null);
const isSearch = (spec) => !spec.local_only && (spec.kind === "openalex_authors"
  || (spec.profile_driven && ["pubmed", "openalex"].includes(spec.kind)));

// The brew's own decision to stop rather than replace the current digest with
// a partial one, for a reader fetching `days` days with `settings`. The feed
// lists what each shared source returns for every window (`by_days`) and how
// many distinct English research papers they leave (`distinct_research`);
// `personalStats` and `personal` are runPersonalSearches' stats and items
// (null stats: the searches were not run, so the shared feed is judged alone).
// Returns null, or {gate, message} with the brew's message. Unlike the app,
// failed funding or events sources do not stop the papers: brewDigest reports
// them as failedDeadlineSections and the digest says so.
export function coverageError(feed, personalStats = null, { days, settings = {}, personal = [],
  opportunityProfile = null, deadlineStats = null } = {}) {
  const s = { ...SELECT_DEFAULTS, ...settings };
  const enabled = new Set(Object.keys(s.top).filter((name) => sectionOn(s, name)));
  enabled.add("research");
  const { sections: placed, specs: allSpecs } = readerSections(feed, s, opportunityProfile);
  const fetchedHere = new Map((deadlineStats || []).map((stat) => [stat.source, stat]));
  const maxDays = feed.max_days ?? FEED_MAX_DAYS;
  const index = Math.max(1, Math.min(Math.round(days ?? maxDays), maxDays)) - 1;
  let total = 0, research = 0, english = 0;
  const configured = new Set(), responded = new Set();
  for (const [name, source] of Object.entries(feed.sources || {})) {
    const section = placed.get(name);
    if (section == null) continue;
    const by = source.by_days;
    // Funding and events this browser fetched itself: its own counts.
    const own = allSpecs.get(name)?.fetch === "browser" && deadlineStats ? fetchedHere.get(name) || { ok: false, items: 0 } : null;
    const ok = own ? own.ok : by ? by.ok[index] : source.ok;
    const items = own ? own.items || 0 : by ? by.items[index] : source.items || 0;
    const found = by ? by.research[index] : (section === "research" ? source.items : 0);
    total += items;
    research += found;
    english += by && !own ? by.english[index] : items;
    if (section === "research" && source.family) configured.add(source.family);
    if (ok && source.family && found) responded.add(source.family);
  }
  const stats = new Map((personalStats || []).map((stat) => [stat.source, stat]));
  const personalized = [];
  let personalResearch = 0;
  for (const spec of personalStats ? feed.source_specs || [] : []) {
    if (!isSearch(spec) || !enabled.has(spec.section || "research")) continue;
    const stat = stats.get(spec.name) || { ok: false, items: 0 };
    const family = searchFamily(spec.kind);
    if ((spec.section || "research") === "research") {
      if (family) configured.add(family);
      if (spec.profile_driven) personalized.push(stat);
    }
    total += stat.items || 0;
    if (stat.ok && family && stat.items) responded.add(family);
  }
  // Every search result is a research paper (the language filter is not run here).
  for (const item of personal) if ((item.section || "research") === "research") personalResearch += 1;
  research += personalResearch;
  english += personal.length;
  if (!total) return { gate: "no_items", message: NO_ITEMS };
  if (personalized.length && !personalized.some((stat) => stat.ok)) {
    return { gate: "personalized", message: PERSONALIZED };
  }
  let minimum = 0;
  if (configured.size) {
    const required = Math.min(2, configured.size);
    minimum = required === 2 ? Math.max(10, Math.min(s.top.research, 15)) : 1;
    if (research < minimum || responded.size < required) {
      const families = [...responded].sort(compareCodePoints).join(", ") || "none";
      return { gate: "research_supply", message: "Research source coverage is degraded: "
        + `received ${research} research items from ${families}. Brew stopped so a partial slate does not `
        + "replace the current digest. Check source health and retry." };
    }
  }
  if (!english) return { gate: "all_removed", message: ALL_REMOVED };
  if (configured.size) {
    // dedupe_by_url keeps one copy of an address: a search result the feed
    // (or an earlier result) already holds adds nothing.
    const sections = new Set(["research"]);
    const seen = new Set(fetchedItems(feed.items || [], { days: index + 1, sections, arxiv: feed.arxiv_results })
      .map((it) => canonicalizeUrl(it.url || "")).filter(Boolean));
    let distinct = feed.distinct_research ? feed.distinct_research[index] : research - personalResearch;
    for (const item of personal) {
      if ((item.section || "research") !== "research") continue;
      const address = canonicalizeUrl(item.url || "");
      if (address && seen.has(address)) continue;
      if (address) seen.add(address);
      distinct += 1;
    }
    if (distinct < minimum) {
      return { gate: "after_dedupe", message: "Research source coverage is degraded after deduplication: "
        + `only ${distinct} distinct English research items remain. `
        + "Brew stopped so a partial slate does not replace the current digest." };
    }
  }
  return null;
}

const compareCodePoints = (a, b) => {
  const x = Array.from(a, (c) => c.codePointAt(0)), y = Array.from(b, (c) => c.codePointAt(0));
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};

// ---- What the pages show beside each pick (web._load_today) -------------------

// pipeline._selection_reason: the slot a research pick filled.
export function selectionReason(record) {
  if (record.section === "research") {
    const reason = {
      published_journal: "protected published-journal slot", published_database: "published-paper database slot",
      arxiv_cs: "capped arXiv CS slot", arxiv_other: "capped preprint slot", bio_med_preprint: "capped preprint slot",
      preprint_other: "capped preprint slot", aggregator: "capped aggregator slot",
    }[record.bucket];
    if (reason) return reason;
  }
  return "score-ranked slot";
}

// publications._copy_destination: one address for a DOI, an arXiv paper or a page.
function copyDestination(value) {
  const doi = articleDoi(value);
  if (doi) {
    if (doi.startsWith("10.48550/arxiv.")) {
      const arxiv = extractArxivId("", doi.slice("10.48550/arxiv.".length), "arxiv");
      if (arxiv) return `arxiv:${arxiv}`;
    }
    return `doi:${doi}`;
  }
  try {
    const arxiv = extractArxivId(value, "", "");
    return arxiv ? `arxiv:${arxiv}` : canonicalizeUrl(value);
  } catch {
    return "";
  }
}

// publications.open_copy_link: an indexed open copy, unless the card's own
// link or one of its version links already leads there.
export function openCopyLink(record, versionLinks = []) {
  const location = openAccessLocation((record.metadata || {}).best_oa_location);
  if (!location) return null;
  const url = location.landing_page_url;
  const destination = copyDestination(url);
  const shown = [record.url, ...versionLinks.map((link) => link.doi || link.url)];
  if (shown.some((value) => typeof value === "string" && copyDestination(value) === destination)) return null;
  let label = { submittedVersion: "Read preprint", acceptedVersion: "Read accepted manuscript",
    publishedVersion: "Read open publication" }[location.version] || "Read open copy";
  if (["arxiv.org", "www.arxiv.org"].includes(hostname(urlsplit(url).netloc))) label += " on arXiv";
  return { url, label };
}

// web._version_link_view: "Preprint version on …" / "Also published in …".
export function versionLinkView(link) {
  const venue = displaySourceName(String(link.venue || link.source || "").trim());
  const doi = String(link.doi || "").trim();
  const href = safeUrl(doi ? `https://doi.org/${doi}` : String(link.url || ""));
  const lead = link.is_preprint ? (venue ? "Preprint version on" : "Preprint version")
    : (venue ? "Also published in" : "Also published");
  return { lead, venue, href: href === "#" ? "" : href, link_text: doi ? `DOI ${doi}` : "Open this version", doi,
    status: String(link.retraction || ""), key: link.key ?? null, in_digest: Boolean(link.in_digest) };
}

const round4 = (x) => Number(Number(x).toFixed(4));

// ---- "Why this pick?" (rank/source_quality._why_shown) -----------------------------

const ACCESS_FRICTION_TERMS = ["sign up", "signup", "log in", "login", "subscribe", "subscription required",
  "requires subscription", "member-only", "members only", "membership required", "purchase access"];
const RELIABLE_TIERS = new Set(["top", "high", "strong", "trusted-news"]);
const clip01 = (x) => Math.min(1, Math.max(0, Number(x) || 0));

// The reasons a card gives for a pick: topic fit (the score before quality
// adjustments), a reliable source, freshness, and any downweighting. At most five.
export function whyShown(record, topicScore) {
  const facts = record.facts || {};
  const topic = clip01(topicScore);
  const reasons = [];
  if (topic >= 0.65) reasons.push("Strong topic match");
  else if (topic >= 0.45) reasons.push("Relevant to your profile");
  const research = String(facts.section ?? record.section ?? "").toLowerCase() === "research";
  if (research ? facts.high_quality : RELIABLE_TIERS.has(facts.tier)) reasons.push("Reliable source");
  const novelty = Number(facts.novelty) || 0;
  if (novelty >= 0.55) reasons.push("High-impact new signal");
  else if (novelty >= 0.24) reasons.push("Fresh development");
  if ((Number(facts.promo) || 0) >= 0.35) reasons.push("Downweighted for promotional language");
  const text = `${record.title || ""} ${record.abstract || ""}`.trim().toLowerCase();
  if (ACCESS_FRICTION_TERMS.some((term) => text.includes(term))) reasons.push("Downweighted for access friction");
  return reasons.slice(0, 5);
}

// ---- Topic terms in the paper's own text (rank/topic_support.py) --------------------

const WORDS = /[\p{L}\p{N}]+/gu;
const STOP = new Set(["a", "an", "the", "of", "in", "and", "for", "to", "on", "with"]);
const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const casefold = (text) => text.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
const stemmedWords = (text) => (casefold(text).match(WORDS) || []).filter((w) => !STOP.has(w)).map(stem);

// An exact sentence (or the title) that names the topic or one of its first
// three aliases, else an explicit abstention. Short terms keep their word
// order; longer ones may spread over one sentence and the title.
export function topicSupport(record, topic, aliases = []) {
  if (!topic || !String(topic).trim()) return { status: "unavailable" };
  const terms = [String(topic), ...(Array.isArray(aliases) ? aliases.slice(0, 3) : []).filter((t) => typeof t === "string")];
  const title = String(record.title || "");
  const abstract = String(record.abstract || "");
  const titleOnly = !abstract.trim();
  const passages = [["title", title], ...abstract.split(/(?<=[.!?])\s+/).map((text) => ["abstract", text])]
    .filter(([, text]) => text.trim()).map(([origin, text]) => [origin, text, stemmedWords(text)]);
  const titleTokens = new Set(stemmedWords(title));
  for (const term of terms) {
    const wanted = stemmedWords(term);
    if (!wanted.length) continue;
    for (const [origin, text, words] of passages) {
      let found;
      if (CJK.test(term)) found = casefold(text).includes(casefold(term));
      else if (wanted.length <= 2) {
        found = false;
        for (let i = 0; i + wanted.length <= words.length && !found; i++) found = wanted.every((w, j) => words[i + j] === w);
      } else {
        const have = new Set([...words, ...titleTokens]);
        found = wanted.every((w) => have.has(w));
      }
      if (found) return { status: "text_supported", topic, term, quote: text, origin, title_only: titleOnly };
    }
  }
  return { status: "semantic_only", topic, title_only: titleOnly };
}

// annotate_topic_support for one research pick: the best-matching interest,
// or, when its words are absent, the first other interest the text names.
export function pickTopicSupport(record, primaryFacet, profile = {}) {
  const facets = profile?.canonical_facets && typeof profile.canonical_facets === "object" ? profile.canonical_facets : {};
  const aliasesOf = (name) => (Object.hasOwn(facets, name) ? facets[name]?.aliases : null) || [];
  const topic = primaryFacet || "";
  let support = topicSupport(record, topic, aliasesOf(topic));
  if (support.status === "semantic_only") {
    const others = Object.keys(facets).length ? Object.keys(facets) : (profile?.keywords || []);
    for (const other of others) {
      if (other === topic) continue;
      const alternative = topicSupport(record, other, aliasesOf(other));
      if (alternative.status === "text_supported") { support = alternative; break; }
    }
  }
  return support;
}


// ---- The digest ----------------------------------------------------------------

// pipeline._filter_actionable_opportunities for one candidate: without a
// profile everything stays; an events record with no type is an event.
export function isActionable(section, metadata, opportunityProfile, today) {
  if (!opportunityProfile || !DEADLINE_SECTIONS.has(section)) return true;
  const md = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  return assessOpportunity(section === "events" && !md.record_type ? { ...md, record_type: "event" } : md,
    opportunityProfile, { today }).actionable;
}

// pipeline._apply_opportunity_profile_relevance: funding and events gain up to
// 0.10 for closeness to the reader's opportunity profile, added to the score
// before the negative-interest penalty; the brew then re-sorts by score only
// when that penalty ran (the reader has avoided topics).
export function opportunityRelevance(scored, byId, query, { negAxes = [], negWeights = [] } = {}) {
  if (!scored.some((r) => DEADLINE_SECTIONS.has(byId.get(r.id)?.section))) return scored;
  const q = unit(query);
  const axes = negAxes.map(unit);
  // scorePool's fused score, before its penalty: rank fusion is order-free.
  const fused = fuse(scored.map((r) => r.confidence), scored.map((r) => r.preference),
    RANK_DEFAULTS.PREFERENCE_WEIGHT, RANK_DEFAULTS.RRF_K);
  const out = scored.map((r, i) => {
    const it = byId.get(r.id);
    if (!DEADLINE_SECTIONS.has(it.section)) return r;
    const u = unit(it.vec);
    const similarity = Math.min(1, Math.max(0, u.reduce((sum, x, d) => sum + x * q[d], 0)));
    const penalty = RANK_DEFAULTS.NEG_W * negativePenalty(u, r.topic, axes, negWeights, RANK_DEFAULTS.NEG_MARGIN);
    return { ...r, opportunityProfileScore: similarity,
      score: Math.max(0, Math.min(1, fused[i] + 0.10 * similarity) - penalty) };
  });
  if (!axes.length) return out;
  return out.map((r, i) => [r, fused[i]]).sort(([a, x], [b, y]) => b.score - a.score || y - x || a.id - b.id)
    .map(([r]) => r);
}

const textOf = (it) => (it.abstract?.trim() ? `${it.title.trim()}. ${it.abstract.trim()}` : it.title.trim());

// Explore links are outside the selection. Include overflow when comparing
// an omitted paper to the strongest match for its topic.
export function researchByTopic(facets, pickable, qualified, picks, { minTopicRelevance: floor, maxPreprintFrac }, downweight = []) {
  const names = Object.keys(facets || {});
  if (!names.length || !picks.length) return [];
  const rows = new Map(names.map((name) => [name, { name, matched: 0, shown: 0, sources: new Map() }]));
  const best = new Map();
  for (const c of qualified) {
    if (c.section !== "research") continue;
    const name = c.attribution.primary;
    best.set(name, Math.max(best.get(name) ?? 0, c.feature?.topic ?? 0));
  }
  let closer = null;
  for (const c of picks) {
    const row = rows.get(c.attribution.primary);
    if (row && c.section === "research") row.shown++;
  }
  for (const c of pickable) {
    const row = rows.get(c.attribution.primary);
    if (!row || c.section !== "research") continue;
    row.matched++;
    if (c.source) row.sources.set(c.source, (row.sources.get(c.source) || 0) + 1);
    const covered = best.has(row.name);
    if (covered) {
      // One extra link across the edition, with the topic named in the title.
      if (!row.shown || !(c.feature?.topic > best.get(row.name)) || c.feature.topic <= (closer?.score ?? 0)) continue;
      if (c.feature.negative || c.item.reasonPenalty || downweight.some(t => containsTerm(c.item.text, t))) continue;
    } else if (names.length === 1 || row.related) continue;
    if (c.facts.low_impact || c.facts.bucket === "unknown_journal") continue;
    if (c.facts.preprint && maxPreprintFrac <= 0) continue;
    if (!(c.attribution.primaryScore >= floor && c.feature.topic - (c.feature.negative || 0) >= floor)) continue;
    const url = safeUrl(c.item.url);
    if (url === "#" || !c.item.title) continue;
    const support = topicSupport(covered ? { title: c.item.title } : c.item, row.name, facets[row.name]?.aliases);
    if (support.status !== "text_supported") continue;
    const link = { title: c.item.title, url, source: c.source, preprint: !!c.facts.preprint, term: support.term };
    if (covered) closer = { score: c.feature.topic, row, link };
    else row.related = link;
  }
  if (closer) closer.row.related = closer.link;
  return [...rows.values()].map(({ sources, ...row }) => ({
    ...row, topSources: [...sources].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([source, n]) => [displaySourceName(source), n]),
  }));
}

// feed: {items, groups}; reader: {profileMatrix, staticRows, facets, negAxes,
// negWeights, downweight, authors, settings}; history: {votes, known, shown,
// carryover, facetHistory}; vectorOf(key, record) -> Float32Array | null;
// personalStats / personalItems: runPersonalSearches' stats and items (null
// stats when the searches were not run); profile: the reader's profile.yaml
// shape (keywords, canonical_facets), for the cards' topic-term evidence;
// opportunityProfile: the mapping data/opportunities.yaml holds (default
// reader.settings.opportunityProfile), required when Funding or Events is on;
// opportunityQuery: the embedded opportunityContext(profile) query vector (the
// funding/events relevance nudge is skipped without it); today: the reader's
// local date for deadlines (default: now in timeZone); deadlineStats: the
// funding/events sources this browser fetched itself ([{source, ok, items}],
// their items already in the feed), for the coverage gate.
export function brewDigest(feed, reader, history, { now, digestId, windowDays, mode = "full",
  timeZone = "UTC", backfillDays, vectorOf, personalStats = null, personalItems = [], profile: readerProfile = null,
  opportunityProfile = reader.settings?.opportunityProfile, opportunityQuery = null, today = null,
  deadlineStats = null }) {
  const settings = { ...SELECT_DEFAULTS, ...(reader.settings || {}) };
  const sections = new Set(Object.keys(settings.top).filter((name) => sectionOn(settings, name)));
  sections.add("research");
  const asOf = today || localDate(now, timeZone);
  // run_all loads the opportunity profile whenever Funding or Events is on; a
  // missing or invalid profile stops the brew.
  const deadlineOn = sections.has("opportunities") || sections.has("events");
  const oppProfile = deadlineOn ? loadOpportunityProfile(opportunityProfile) : null;
  const placement = readerSections(feed, settings, oppProfile);
  const eventsOn = sections.has("events");
  const place = (it) => placeItem(it, placement, eventsOn);
  const feedItems = deadlineOn ? feed.items.map(place).filter(Boolean) : feed.items;
  const days = poolDays(windowDays, { backfillDays, minWindowDays: settings.minWindowDays ?? 4 });
  let pool = windowItems(fetchedItems(feedItems, { days, sections, arxiv: feed.arxiv_results }), { now, days });
  // "Save for tomorrow" pins get one more evaluation beside the fresh pool.
  const present = new Set(pool.map((it) => it.key));
  const pins = (history.carryover || []).filter((p) => p.pinnedDigestId !== digestId);
  const evaluated = new Set();
  for (const pin of pins) {
    const item = deadlineOn ? place(pin.item) : pin.item;
    if (present.has(pin.item.key)) evaluated.add(pin.item.key);
    else if (item && sections.has(item.section)) { pool.push(item); evaluated.add(item.key); present.add(item.key); }
  }
  const latest = latestVotes(history.votes || []);
  const reviewed = new Map([...latest.values()].filter((v) => v.value !== 1).map((v) => [v.key, v.record?.identity]));
  let items = hideWithCopies(pool, reviewed);
  items = hidePreviouslyShown(items, history.shown || [], { now, digestId });
  items = hideWithCopies(items, new Map((history.known || []).map((k) => [k.key, k.identity])));
  items = collapseCopies(items, feed.groups || {});
  const afterDedupe = items.length;
  const nearDups = [];
  items = hideRecentRepeats(items, history.shown || [], { now, digestId, vectorOf, drops: nearDups });
  // pipeline.run_all's candidate_funnel audit (the tea deck reads it); `recent` and
  // `after_filters` are the reader's own names, kept for the diagnostics panel.
  const funnel = { window_days: days, recent: pool.length, after_filters: items.length,
    recent_research_items: researchConsidered(pool),
    after_cross_source_dedupe: afterDedupe, after_cross_day_near_dup: items.length,
    cross_day_near_dup_drops: nearDups.slice(0, 100) };
  // The feed carries the gate's verdict, not its reason, so a drop row names none unless the
  // feed adds `quality_reason`.
  funnel.quality_gate_drops = items.filter((it) => !it.quality_ok).slice(0, 100).map((it) => {
    const row = { ...dropAudit(it, "quality_gate", it.quality_reason), source_bucket: it.bucket || "" };
    if (row.reason === undefined) delete row.reason;
    return row;
  });
  items = items.filter((it) => it.quality_ok);
  funnel.after_quality_gate = items.length;

  // Scoring (rank/ranker.score_items_with_features + negative interests).
  const learned = learnedProfileRow(latest, vectorOf, reader.profileMatrix);
  const profile = learned ? [...reader.profileMatrix, learned] : reader.profileMatrix;
  const penalty = reasonPenaltyMap(latest, now);
  const exemplars = voteExemplars(latest, vectorOf);
  const scorable = items.map((it, order) => ({ ...it, id: it.seq ?? order, key: it.key, vec: vectorOf(it.key, it),
    text: textOf(it), reasonPenalty: penalty(it) }));
  const missing = scorable.filter((it) => !it.vec);
  if (missing.length) throw new Error(`No comparison vector for ${missing.length} papers`);
  const signedVotes = signedVoteCount(latest);
  const scored = scorePool(scorable, { profile, exemplars, signedVotes,
    negAxes: reader.negAxes || [], negWeights: reader.negWeights || [], downweight: reader.downweight || [], now });
  const byId = new Map(scorable.map((it) => [it.id, it]));
  const nudged = oppProfile && opportunityQuery ? opportunityRelevance(scored, byId, opportunityQuery,
    { negAxes: reader.negAxes || [], negWeights: reader.negWeights || [] }) : scored;
  const watchlist = (reader.authors || []).map(String).map((s) => s.trim()).filter(Boolean);
  let ranked = nudged.map((s) => {
    const it = byId.get(s.id);
    const boost = watchlist.length ? 0.12 * authorMatch(it.authors || "", watchlist) : 0;
    return { ...s, item: it, score: boost ? Math.min(1, s.score + boost) : s.score };
  });
  if (watchlist.length) ranked = ranked.map((r, i) => [r, i]).sort((a, b) => b[0].score - a[0].score || a[1] - b[1])
    .map(([r]) => r);
  const attribution = reader.facets?.matrix?.length
    ? attributeItems(ranked.map((r) => r.item.vec), reader.facets) : ranked.map(() => ({}));
  const candidates = ranked.map((r, i) => ({
    id: r.item.key, section: r.item.section, source: r.item.source, facts: r.item.facts, item: r.item,
    meta: { record_type: r.item.metadata?.record_type, deadline: r.item.metadata?.deadline },
    score: r.score, attribution: attribution[i],
    feature: { topic: r.topic, confidence: r.gateConfidence, negative: r.negative },
  }));
  // pipeline._filter_actionable_opportunities: closed, late, mismatched or
  // ineligible funding and events leave before the topic gate.
  const actionable = candidates.filter((c) => isActionable(c.section, c.item.metadata, oppProfile, asOf));
  const ordered = topicSelectionOrder(actionable, { history: history.facetHistory || new Map(), now,
    minTopicRelevance: settings.minTopicRelevance });
  // select.selectDigest, keeping the picks before the reading mode trims them.
  const pickable = filterOffTopic(ordered, settings);
  const caps = dynamicSectionCaps(pickable, researchCeiling(windowDays, settings), settings);
  const qualified = restoreResearchOrder(pickTopPerSection(pickable, caps, windowDays > 2, settings), pickable);
  const picks = applyReadingMode(qualified, mode, asOf, true).map((pick) => {
    const versionLinks = pick.item.version_links || [];
    return { ...pick, versionLinks, openCopy: openCopyLink(pick.item, versionLinks),
      selectionReason: selectionReason(pick.item), whyShown: whyShown(pick.item, pick.feature?.topic ?? pick.score),
      topicSupport: pick.section === "research" ? pickTopicSupport(pick.item, pick.attribution?.primary || "", readerProfile) : null,
      // web._load_today's funding/event facts (eligibility judged on the brew's day).
      opportunity: DEADLINE_SECTIONS.has(pick.section)
        ? opportunityDisplay(pick.item.metadata, oppProfile, pick.section, { today: asOf }) : null };
  });
  // Freeze the optional Top picks filter at Brew time. The full digest and its
  // order stay intact, including any explicit boosts or downweights.
  const focusResearch = reader.profileMatrix.length === 1 && signedVotes >= RANK_DEFAULTS.MIN_VOTES
    && exemplars.length && !watchlist.length && !reader.negAxes?.length && !reader.downweight?.length;
  const shown = new Set(picks.map((p) => p.id));
  // pipeline._build_reading_mode_overflow_audit: qualified picks only the
  // reading mode left out, best first.
  const overflow = [...qualified].sort((a, b) => b.score - a.score).filter((c) => !shown.has(c.id))
    .map((c) => ({ key: c.id, section: c.section || "", source: c.source || "", title: c.item.title || "",
      url: c.item.url || "", score: round4(c.score), topic_score: round4(c.feature.topic ?? c.score) }));
  // pipeline._build_top_journal_audit ("Not shown today"): strong-journal
  // papers scored but not shown, in score order, at most 20.
  const notShown = ranked.filter((r) => r.item.section === "research" && r.item.facts?.high_quality
    && !shown.has(r.item.key)).slice(0, 20).map((r) => ({
    key: r.item.key, title: r.item.title || "", source: r.item.source || "", url: r.item.url || "",
    score: round4(r.score), topic_score: round4(r.topic ?? r.score), source_bucket: r.item.bucket,
    reason: "below the final cutoff after topic fit, diversity caps, and feedback penalties",
  }));
  const coverage = coverageError(feed, personalStats, { days, settings, personal: personalItems,
    opportunityProfile: oppProfile, deadlineStats });
  // Deadline sections whose sources answered with no records ("No qualifying … records today").
  // Failed ones had no source answer at all.
  const { empty: emptyDeadlineSections, failed: failedDeadlineSections } = deadlineOn
    ? deadlineSupply(feed, { days, settings, opportunityProfile: oppProfile, deadlineStats }) : { empty: [], failed: [] };
  return { picks, overflow, notShown, coverage, emptyDeadlineSections, failedDeadlineSections, appOnlySources: appOnlySources(feed, settings),
    researchHighlights: focusResearch ? researchHighlights(picks) : null,
    researchByTopic: researchByTopic(readerProfile?.canonical_facets, pickable, qualified, picks, settings, reader.downweight),
    funnel, consumedPins: [...evaluated],
    candidates: items.map((it) => it.key),
    scored: ranked.map((r) => ({ key: r.item.key, score: r.score, topic: r.topic, negative: r.negative,
      confidence: r.gateConfidence })) };
}

// Same share as the Reader's ordinary Top picks filter.
export const topPickCount = (n) => Math.max(1, Math.round(n * 0.3));

// Once kNN is active, a high preference rank can outweigh a close match to
// the sole interest. Compare only papers of the same source type and quality.
export function researchHighlights(picks) {
  const papers = picks.filter((p) => p.section === "research").sort((a, b) => b.score - a.score);
  const original = papers.slice(0, topPickCount(papers.length));
  const fit = (p) => p.feature.topic + 0.1 * p.score;
  const group = ({ facts: f }) => [f.bucket, f.high_quality, f.low_impact, f.unlisted].join("/");
  const remaining = [...papers].sort((a, b) => fit(b) - fit(a));
  const closer = original.map((p) => {
    const index = remaining.findIndex((q) => group(q) === group(p));
    return remaining.splice(index, 1)[0];
  });
  const sources = (rows) => new Set(rows.map((p) => p.source)).size;
  const selected = sources(closer) >= sources(original) ? closer : original;
  return picks.filter((p) => selected.includes(p)).map((p) => p.id);
}
