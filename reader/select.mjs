// Choosing the day's digest from scored candidates, as the brew does.
//
// Mirrors src/dailydigest/pipeline.py (_filter_off_topic, _dynamic_section_caps,
// _research_ceiling_for_window, _restore_research_order, apply_reading_mode,
// _limit_deadline_picks) and rank/ranker.py (pick_top_per_section and its
// research, news and events balancing, _apply_final_score_cutoff).
// reader/fixtures/select-golden.json pins both sides (tests/test_reader_select.py).
//
// A candidate is {id, section, source, facts, meta, score, feature}, where
// feature holds {topic, confidence, negative}. Scores are never changed here.

export const SELECT_DEFAULTS = Object.freeze({
  top: { research: 12, industry: 6, ai: 4, regulatory: 3, world: 3, opportunities: 5, events: 5 },
  min: { research: 3, industry: 3, ai: 2, regulatory: 2, world: 2, opportunities: 0, events: 0 },
  enabled: { research: true, industry: true, ai: true, regulatory: true, world: true,
    opportunities: false, events: false },
  adaptive: true,
  minTopicRelevance: 0.65,
  minNewsQuality: 0.45,
  minOpportunityRelevance: 0.58,
  maxResearchBacklog: 40,
  maxPreprintFrac: 0.55,
  maxLowImpactFrac: 0.1,
  lowImpactFloor: 0.72,
  finalScoreFloorFrac: 0.35,
  finalScoreMinKeep: 3,
});

export const READING_MODE_LIMITS = { full: null, usual: 15, minimal: null };
export const DEADLINE_KEEP = { full: null, usual: 6, minimal: 3 };
export const MINIMAL_RESEARCH_LIMIT = 5;
export const DEADLINE_SECTIONS = new Set(["opportunities", "events"]);
const PREPRINT_BUCKETS = new Set(["arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"]);

const byScoreDesc = (a, b) => b.score - a.score; // Array.prototype.sort is stable, like Python's

function researchRelevant(c, floor, adaptive = true) {
  if (!adaptive || c.feature.topic == null) return true;
  return c.feature.topic - (c.feature.negative || 0) >= floor;
}

export function filterOffTopic(scored, s = SELECT_DEFAULTS) {
  return scored.filter((c) => {
    const f = c.feature;
    if (c.section === "research") return researchRelevant(c, s.minTopicRelevance, s.adaptive);
    if (!s.adaptive) return true;
    if (c.section === "industry" || c.section === "world") {
      return f.confidence == null || f.confidence >= s.minNewsQuality;
    }
    if (c.section === "opportunities" || c.section === "events") {
      return f.topic == null || f.topic - (f.negative || 0) >= s.minOpportunityRelevance;
    }
    return true;
  });
}

export function researchCeiling(windowDays, s = SELECT_DEFAULTS) {
  const base = s.top.research;
  const ceiling = s.maxResearchBacklog;
  if (windowDays <= 2 || ceiling <= base) return base;
  return Math.max(base, Math.min(base + Math.floor((base * (windowDays - 2)) / 2), ceiling));
}

export function sectionCaps(ceiling, s = SELECT_DEFAULTS) {
  const caps = {};
  for (const section of Object.keys(s.top)) {
    caps[section] = section === "research"
      ? (ceiling ?? s.top.research)
      : (s.enabled[section] ? s.top[section] : 0);
  }
  return caps;
}

// Size each section to the day's supply of genuinely relevant candidates.
export function dynamicSectionCaps(scored, ceiling, s = SELECT_DEFAULTS) {
  const maxima = sectionCaps(ceiling, s);
  if (!s.adaptive) return maxima;
  const counts = Object.fromEntries(Object.keys(maxima).map((k) => [k, 0]));
  for (const c of scored) {
    const f = c.feature;
    if (c.section === "research") {
      const topic = f.topic ?? f.confidence ?? c.score;
      if (researchRelevant({ feature: { ...f, topic } }, s.minTopicRelevance)) counts.research++;
    } else if (c.section === "industry" || c.section === "world") {
      const v = f.confidence ?? c.score;
      if (v != null && v >= s.minNewsQuality) counts[c.section]++;
    } else if (c.section === "opportunities" || c.section === "events") {
      const v = f.topic ?? c.score;
      if (v != null && v - (f.negative || 0) >= s.minOpportunityRelevance) counts[c.section]++;
    }
  }
  const caps = {};
  for (const [section, mx] of Object.entries(maxima)) {
    caps[section] = section === "regulatory" || section === "ai"
      ? mx
      : Math.max(Math.min(s.min[section] || 0, mx), Math.min(mx, counts[section] || 0));
  }
  return caps;
}

// Fill a news section by score, at most about a third from any one source first.
export function pickNewsBalanced(section, cap) {
  if (cap <= 0 || !section.length) return [];
  const ranked = [...section].sort(byScoreDesc);
  const perSource = Math.max(2, Math.ceil(cap / 3));
  const counts = new Map();
  const picked = [];
  const ids = new Set();
  for (const c of ranked) {
    if (picked.length >= cap) break;
    if (ids.has(c.id)) continue;
    const src = String(c.source || "").trim().toLowerCase();
    if ((counts.get(src) || 0) >= perSource) continue;
    picked.push(c);
    ids.add(c.id);
    counts.set(src, (counts.get(src) || 0) + 1);
  }
  for (const c of ranked) {
    if (picked.length >= cap) break;
    if (!ids.has(c.id)) {
      picked.push(c);
      ids.add(c.id);
    }
  }
  return picked;
}

// Up to 40% of Events & Calls go to fellowship/award calls.
export function pickEventsAndCalls(section, cap) {
  const calls = section.filter((c) => c.meta?.record_type === "call");
  const meetings = section.filter((c) => c.meta?.record_type !== "call");
  if (!calls.length || !meetings.length || cap < 2) return pickNewsBalanced(section, cap);
  let pickedCalls = pickNewsBalanced(calls, Math.min(calls.length, Math.max(1, Math.floor(cap * 0.4))));
  const pickedMeetings = pickNewsBalanced(meetings, cap - pickedCalls.length);
  if (pickedCalls.length + pickedMeetings.length < cap) {
    pickedCalls = pickNewsBalanced(calls, cap - pickedMeetings.length);
  }
  return [...pickedMeetings, ...pickedCalls];
}

function percentile(values, q) {
  const v = [...values].sort((a, b) => a - b);
  const pos = (q / 100) * (v.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

export function applyFinalScoreCutoff(selected, s = SELECT_DEFAULTS) {
  if (!selected.length || s.finalScoreFloorFrac <= 0) return selected;
  const ranked = [...selected].sort(byScoreDesc);
  const top = ranked[0].score;
  if (top <= 0) return s.finalScoreMinKeep ? ranked.slice(0, Math.max(0, s.finalScoreMinKeep)) : ranked;
  const floor = s.finalScoreFloorFrac * top;
  let kept = ranked.filter((c) => c.score >= floor);
  if (kept.length < s.finalScoreMinKeep) kept = ranked.slice(0, Math.min(s.finalScoreMinKeep, ranked.length));
  return kept;
}

// Research balance: strong journals first, a bounded share of preprints (with a
// slot kept for a second server), rare and strongly relevant low-impact or
// unknown venues, at most ~20% from one source.
export function pickResearchBalanced(scored, cap, catchUp = false, s = SELECT_DEFAULTS) {
  if (!scored.length || cap <= 0) return [];
  const f = (c) => c.facts;
  const preprint = (c) => f(c).preprint;
  const bucket = (c) => f(c).bucket;
  const lowImpact = (c) => f(c).low_impact;
  let maxPreprints, maxAggregators, maxPerSource;
  if (catchUp) {
    maxPreprints = Math.ceil(cap * 0.75);
    maxAggregators = Math.ceil(cap * 0.6);
    maxPerSource = Math.max(3, Math.ceil(cap * 0.6));
    if (s.maxPreprintFrac <= 0) maxPreprints = 0;
  } else {
    maxPreprints = Math.max(0, Math.min(cap, Math.ceil(cap * s.maxPreprintFrac)));
    maxAggregators = Math.max(1, Math.ceil(cap * 0.1));
    maxPerSource = cap >= 5 ? Math.max(2, Math.ceil(cap * 0.2)) : null;
  }
  const available = (pred) => scored.filter(pred).length;
  const minHighQuality = Math.min(Math.ceil(cap * 0.2), available((c) => f(c).high_quality));
  const minPublished = Math.min(Math.ceil(cap * 0.3), available((c) => f(c).published));
  const maxLowImpact = s.maxLowImpactFrac > 0
    ? Math.min(cap, Math.max(1, Math.trunc(cap * s.maxLowImpactFrac))) : 0;

  const selected = [];
  const selectedIds = new Set();
  const bucketCounts = new Map();
  const sourceCounts = new Map();
  const preprintSourceCounts = new Map();
  const get = (m, k) => m.get(k) || 0;
  const preprintTotal = () => [...preprintSourceCounts.values()].reduce((a, b) => a + b, 0);
  const preprintBucketCount = () => [...bucketCounts].filter(([k]) => PREPRINT_BUCKETS.has(k))
    .reduce((a, [, n]) => a + n, 0);

  function add(c, { enforceSourceCap = true, allowPreprintOverflow = false, liftUnknownBudget = false } = {}) {
    if (selectedIds.has(c.id) || selected.length >= cap) return false;
    if (preprint(c) && (maxPreprints === 0 || (!allowPreprintOverflow && preprintTotal() >= maxPreprints))) {
      return false;
    }
    if (lowImpact(c) || bucket(c) === "unknown_journal") {
      const topic = c.feature?.topic ?? c.score;
      if (topic < s.lowImpactFloor) return false;
      if (get(bucketCounts, bucket(c)) >= maxLowImpact && !(liftUnknownBudget && maxLowImpact > 0)) {
        return false;
      }
    }
    const source = f(c).source_key;
    if (enforceSourceCap && maxPerSource != null && source && get(sourceCounts, source) >= maxPerSource) {
      return false;
    }
    selected.push(c);
    if (preprint(c)) preprintSourceCounts.set(source, get(preprintSourceCounts, source) + 1);
    selectedIds.add(c.id);
    bucketCounts.set(bucket(c), get(bucketCounts, bucket(c)) + 1);
    if (source) sourceCounts.set(source, get(sourceCounts, source) + 1);
    return true;
  }

  for (const [pred, target] of [[(c) => f(c).high_quality, minHighQuality], [(c) => f(c).published, minPublished]]) {
    if (target <= 0) continue;
    while (selected.filter(pred).length < target) {
      let added = false;
      for (const c of scored) {
        if (pred(c) && add(c)) {
          added = true;
          break;
        }
      }
      if (!added) break;
    }
  }

  const exceptionalSlots = Math.min(maxPreprints, Math.ceil(cap * 0.1));
  const scores = scored.map((c) => c.score);
  const threshold = Math.max(0.55, scores.length >= 5 ? percentile(scores, 90) : 0.75);
  for (const c of scored) {
    if (selected.length >= cap) break;
    if (!preprint(c)) continue;
    if (preprintBucketCount() >= exceptionalSlots) break;
    if (c.score < threshold) continue;
    add(c);
  }

  for (const c of scored) {
    if (selected.length >= cap) break;
    if (preprint(c)) {
      if (preprintBucketCount() >= maxPreprints) continue;
      if (maxPreprints >= 2 && get(preprintSourceCounts, f(c).source_key) >= Math.max(1, maxPreprints - 1)) {
        continue;
      }
    }
    if (bucket(c) === "aggregator" && get(bucketCounts, "aggregator") >= maxAggregators) continue;
    add(c);
  }

  if (selected.length < cap) {
    for (const c of scored) {
      if (selected.length >= cap) break;
      if (preprint(c) || bucket(c) === "aggregator") continue;
      add(c);
    }
  }

  const allLimited = scored.every((c) => preprint(c) || bucket(c) === "aggregator");
  if (selected.length < cap && allLimited) {
    for (const c of scored) {
      if (selected.length >= cap) break;
      add(c, { allowPreprintOverflow: true });
    }
  }

  if (selected.length < cap) {
    for (const c of scored) {
      if (selected.length >= cap) break;
      if (f(c).unlisted && !lowImpact(c)) add(c, { liftUnknownBudget: true });
    }
  }

  const hardMin = Math.min(3, cap);
  if (selected.length < hardMin) {
    for (const c of scored) {
      if (selected.length >= hardMin) break;
      add(c, { enforceSourceCap: false, allowPreprintOverflow: allLimited });
    }
  }
  return applyFinalScoreCutoff(selected, s);
}

export function pickTopPerSection(scored, caps, catchUp = false, s = SELECT_DEFAULTS) {
  const out = [];
  for (const [section, cap] of Object.entries(caps)) {
    if (cap <= 0) continue;
    const inSection = scored.filter((c) => c.section === section);
    if (section === "research") out.push(...pickResearchBalanced(inSection, cap, catchUp, s));
    else if (section === "events") out.push(...pickEventsAndCalls(inSection, cap));
    else out.push(...pickNewsBalanced(inSection, cap));
  }
  return out.sort(byScoreDesc);
}

export function restoreResearchOrder(picked, ordered) {
  const positions = new Map();
  ordered.forEach((c, i) => {
    if (c.section === "research") positions.set(c.id, i);
  });
  const research = picked.filter((c) => c.section === "research")
    .sort((a, b) => (positions.get(a.id) ?? ordered.length) - (positions.get(b.id) ?? ordered.length));
  let next = 0;
  return picked.map((c) => (c.section === "research" ? research[next++] : c));
}

function daysUntil(deadline, asOf) {
  const raw = String(deadline || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return 10000;
  const t = Date.parse(`${raw}T00:00:00Z`);
  if (Number.isNaN(t)) return 10000;
  return Math.round((t - Date.parse(`${asOf}T00:00:00Z`)) / 86400000);
}

export function limitDeadlinePicks(picks, mode, asOf) {
  const keep = DEADLINE_KEEP[mode];
  if (keep == null || picks.length <= keep) return picks;
  const urgency = (c) => (c.meta ? daysUntil(c.meta.deadline, asOf) : 10000);
  const byUrgency = [...picks].sort((a, b) => urgency(a) - urgency(b) || b.score - a.score);
  const seen = new Set();
  let reserved = [];
  for (const c of byUrgency) {
    if (!seen.has(c.section)) {
      seen.add(c.section);
      reserved.push(c);
    }
  }
  reserved = reserved.slice(0, keep);
  const ids = new Set(reserved.map((c) => c.id));
  return [...reserved, ...byUrgency.filter((c) => !ids.has(c.id)).slice(0, Math.max(0, keep - reserved.length))];
}

function bestPerOtherSection(ranked) {
  const best = new Map();
  for (const c of ranked) {
    if (c.section && c.section !== "research" && !best.has(c.section)) best.set(c.section, c);
  }
  return [...best.values()];
}

// Trim a qualified digest to the reader's chosen amount; deadlines are held apart.
export function applyReadingMode(picked, mode, asOf, preserveResearchOrder = true) {
  const deadline = picked.filter((c) => DEADLINE_SECTIONS.has(c.section));
  const reading = picked.filter((c) => !DEADLINE_SECTIONS.has(c.section));
  let ranked = [...reading].sort(byScoreDesc);
  if (preserveResearchOrder) ranked = restoreResearchOrder(ranked, picked);
  const finish = (sel) => {
    const result = [...sel].sort(byScoreDesc);
    return preserveResearchOrder ? restoreResearchOrder(result, picked) : result;
  };
  const keptDeadline = limitDeadlinePicks(deadline, mode, asOf);
  const trimmed = keptDeadline.length !== deadline.length;
  if (mode === "minimal") {
    const research = ranked.filter((c) => c.section === "research");
    return finish([...research.slice(0, MINIMAL_RESEARCH_LIMIT), ...bestPerOtherSection(ranked), ...keptDeadline]);
  }
  const limit = READING_MODE_LIMITS[mode];
  if (limit == null || reading.length <= limit) {
    return trimmed ? finish([...reading, ...keptDeadline]) : picked;
  }
  const reserved = bestPerOtherSection(ranked).slice(0, limit);
  const ids = new Set(reserved.map((c) => c.id));
  const fill = ranked.filter((c) => !ids.has(c.id)).slice(0, Math.max(0, limit - reserved.length));
  return finish([...reserved, ...fill, ...keptDeadline]);
}

// Gates, section sizes, balance and reading amount, in the brew's order.
// `ordered` is the scored pool after topic-priority ordering.
export function selectDigest(ordered, { windowDays = 1, mode = "full", asOf, settings = SELECT_DEFAULTS } = {}) {
  const s = { ...SELECT_DEFAULTS, ...settings };
  const pickable = filterOffTopic(ordered, s);
  const caps = dynamicSectionCaps(pickable, researchCeiling(windowDays, s), s);
  let picked = pickTopPerSection(pickable, caps, windowDays > 2, s);
  picked = restoreResearchOrder(picked, pickable);
  return applyReadingMode(picked, mode, asOf, true);
}
