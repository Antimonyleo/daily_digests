// The reader's real services (reader/services.mjs contract): its own data in
// this browser's IndexedDB (reader/store.mjs), the brew in a worker
// (reader/worker.mjs), card text, Copy for AI and RIS (reader/text.mjs),
// backups and "bring over to the app" (reader/backup.mjs), and the one-click
// import of the old website's reading desk (reader/import-old.mjs).
//
// What leaves the page, and only when the reader acts:
//   - the brew: the site's own feed files; the reader's topic phrases to PubMed
//     and OpenAlex (personal searches, when the feed lists them); picks to the
//     summary provider the reader configured, with their key;
//   - Setup: an edited topic name to PubMed's spelling service; "Test API
//     connection" sends a tiny request to the configured provider;
//   - the desktop app: its /link endpoint on this computer, with its key.
//
// The page sees the UI Profile (services.mjs); the store keeps the app's own
// shapes: the profile as profile.yaml has it (keywords, canonical_facets, …)
// and the app's settings (import-old.readerSettingsFromEnv), so an imported
// desk and one brought to the app read the same.
import { serviceError, defaultProfile, backupReminderDue, restoreSummary, validateProfile, emitReaderEvent, DIGEST_EXTRAS, READER_CACHE, DESKTOP_METHODS, parseConnectLink } from "./services.mjs";
export { parseConnectLink };
import { SELECT_DEFAULTS } from "./select.mjs";
import { PLACEHOLDER_BIO, fold } from "./profile.mjs";
import { isSemanticVote, latestVotes, signedVoteCount, topPickCount, localDate } from "./digest.mjs";
import { PROVIDER_DEFAULTS, friendlyDate, readerContext, extractiveSummary, SummaryCancelled } from "./text.mjs";
import { opportunityDisplay, loadOpportunityProfile } from "./opportunities.mjs";
import * as ics from "./ics.mjs";
import { sha256Hex, teaDeck } from "./tea.mjs";

const SECTIONS = ["industry", "ai", "regulatory", "world", "opportunities", "events"];
const ALL_SECTIONS = ["research", ...SECTIONS];
const DEADLINE_SECTIONS = new Set(["opportunities", "events"]);
export const API_KEY_SECRET = "LLM_API_KEY"; // the app's .env name (import-old keeps it)
export const DESKTOP_TOKEN_SECRET = "DESKTOP_APP_TOKEN"; // a credential: left out of backups by default
export const PREFERENCE_THRESHOLD = 30; // votes.py signed votes before preference ranking
const META = "readerMeta";

// ---- Where the site keeps what the reader loads ---------------------------------

// The reader's files come from reader/build.json (model.mjs readerBuildInfo).
// The old website's reading desk is keyed by the old site's folder: the
// reader's parent when published, browser/ in a repository checkout.
export function oldSiteUrl(info, readerBase) {
  return new URL(info?.dev ? "../browser/" : "../", readerBase).href;
}

// ---- Profile: the page's shape <-> the app's ----------------------------------------

const lines = (text) => String(text || "").split("\n").map((x) => x.trim()).filter(Boolean);
const aliasList = (text) => String(text || "").split(/[\n;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 3);

// Relative weights shown as whole percentages totalling 100 (largest remainder).
export function asPercentages(weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return weights.map(() => null);
  const raw = weights.map((w) => (w / total) * 100);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .forEach(([, i]) => { if (left > 0) { out[i] += 1; left -= 1; } });
  return out.map((x) => Math.max(1, x));
}

// settings.opportunityProfile (OpportunityProfile field names), cleaned for the page and the store.
const OPPORTUNITY_TEXT = ["career_stage", "institution_type", "country", "applicant_role"];
const OPPORTUNITY_LISTS = ["opportunity_types", "event_types", "event_regions", "event_formats"];
export function cleanOpportunityProfile(value) {
  if (!value || typeof value !== "object") return null;
  const out = {};
  for (const key of OPPORTUNITY_TEXT) out[key] = String(value[key] ?? "").trim();
  for (const key of OPPORTUNITY_LISTS) {
    const list = Array.isArray(value[key]) ? value[key] : String(value[key] ?? "").split(",");
    out[key] = list.map((x) => String(x).trim()).filter(Boolean);
  }
  const lead = Number(value.minimum_lead_days);
  out.minimum_lead_days = Number.isInteger(lead) && lead >= 0 && lead <= 365 ? lead : 7;
  // Fields an imported profile carried that this form does not edit stay as they were.
  for (const [key, v] of Object.entries(value)) if (!(key in out)) out[key] = v;
  return out;
}

// The stored profile and settings as the Settings page edits them.
export function toUiProfile(profile, settings = {}, secrets = {}) {
  if (!profile) return null;
  const base = defaultProfile();
  const facets = profile.canonical_facets && typeof profile.canonical_facets === "object" ? profile.canonical_facets : {};
  let topics = Object.keys(facets).length
    ? Object.entries(facets).map(([name, spec]) => ({ name, priority: Number(spec?.priority) > 0 ? Number(spec.priority) : null,
      aliases: (spec?.aliases || []).join("\n"), description: spec?.description || "" }))
    : (profile.keywords || []).map((name) => ({ name: String(name), priority: Number(profile.topic_priorities?.[name]) > 0
      ? Number(profile.topic_priorities[name]) : null, aliases: "", description: "" }));
  if (topics.length === 1) topics[0].priority = 100;
  else if (topics.length && topics.every((t) => t.priority != null)
    && topics.reduce((a, t) => a + t.priority, 0) !== 100) {
    // Relative weights (e.g. 3:1) are shown as the shares they amount to.
    asPercentages(topics.map((t) => t.priority)).forEach((p, i) => { topics[i].priority = p; });
  } else if (topics.some((t) => t.priority == null)) topics = topics.map((t) => ({ ...t, priority: null }));
  const enabled = settings.enabled || {}, top = settings.top || {};
  // Stored settings (the reader's own or imported) leave out what the app's
  // defaults decide; only a reader with no settings yet starts from first-use defaults.
  const stored = Object.keys(settings || {}).length > 0;
  const llm = settings.llm || {};
  const backend = ["extractive", "api", "anthropic", "claude_cli", "codex_cli", ...DESKTOP_METHODS.map(name => "desktop:" + name)].includes(llm.backend) ? llm.backend : "extractive";
  return {
    ...base,
    name: String(profile.name || ""),
    bio: profile.bio && profile.bio !== PLACEHOLDER_BIO ? String(profile.bio) : "",
    topics,
    seedWorks: (profile.seed_works || []).join("\n"),
    authors: (profile.authors_of_interest || []).join("\n"),
    contextKeywords: (profile.context_keywords || []).join("\n"),
    downweight: [...(profile.downweight || [])].map(String),
    topResearch: Number(top.research) >= 1 ? Number(top.research) : SELECT_DEFAULTS.top.research,
    sections: Object.fromEntries(SECTIONS.map((s) => [s, {
      on: enabled[s] ?? (stored ? SELECT_DEFAULTS.enabled[s] : base.sections[s].on),
      max: top[s] ?? SELECT_DEFAULTS.top[s] }])),
    publicationEnrichment: Boolean(settings.publicationEnrichment),
    summary: { backend, baseUrl: llm.baseUrl || PROVIDER_DEFAULTS[backend]?.baseUrl || base.summary.baseUrl,
      model: llm.model || PROVIDER_DEFAULTS[backend]?.model || "", hasKey: Boolean(secrets[API_KEY_SECRET]) },
    timeZone: settings.timeZone || "",
    readingMode: ["full", "usual", "minimal"].includes(settings.readingMode) ? settings.readingMode : "usual",
    opportunityProfile: cleanOpportunityProfile(settings.opportunityProfile),
  };
}

// web.py setup POST: the edited topics become canonical facets (keeping what a
// facet already carried, e.g. anchors), the older weighting maps go, and
// retrieval keywords survive when the visible names are unchanged.
export function toStoredProfile(ui, previous = {}) {
  const prev = previous || {};
  const prevFacets = prev.canonical_facets && typeof prev.canonical_facets === "object" ? prev.canonical_facets : {};
  const byName = new Map(Object.entries(prevFacets).map(([name, spec]) => [fold(name), spec]));
  const topics = (ui.topics || []).filter((t) => t.name?.trim());
  const canonical = {};
  for (const t of topics) {
    const name = t.name.trim();
    const spec = { ...(byName.get(fold(t.previousName || name)) || {}) };
    if (!Array.isArray(spec.anchors) || !spec.anchors.length) spec.anchors = [name];
    spec.aliases = aliasList(t.aliases);
    if (t.description != null) spec.description = String(t.description).slice(0, 600);
    if (!spec.description) delete spec.description;
    spec.priority = topics.length === 1 ? 100 : Number(t.priority);
    canonical[name] = spec;
  }
  const submitted = topics.map((t) => t.name.trim());
  const sameNames = new Set(submitted.map(fold)).size === new Set(Object.keys(prevFacets).map(fold)).size
    && submitted.every((n) => byName.has(fold(n)));
  const kept = [...new Set((prev.keywords || []).map((k) => String(k).trim()).filter(Boolean))];
  const out = { ...prev };
  for (const legacy of ["topic_priorities", "interest_weights", "facet_weights"]) delete out[legacy];
  Object.assign(out, {
    name: String(ui.name || "").trim(),
    bio: String(ui.bio || "").trim() || PLACEHOLDER_BIO,
    keywords: sameNames && kept.length ? kept : submitted,
    canonical_facets: canonical,
    downweight: [...(ui.downweight || [])].map((x) => String(x).trim()).filter(Boolean),
    authors_of_interest: lines(ui.authors),
    seed_works: lines(ui.seedWorks),
    context_keywords: lines(ui.contextKeywords),
  });
  return out;
}

// The fields of the page's profile that live in the stored profile (the rest are settings).
const PROFILE_FIELDS = ["name", "bio", "topics", "seedWorks", "authors", "contextKeywords", "downweight"];
function profileField(ui, field) {
  if (field === "topics") return (ui.topics || []).filter((t) => t.name?.trim()).map((t) => [t.name.trim(), t.priority == null ? null : Number(t.priority), String(t.aliases || ""), String(t.description || "")]);
  if (field === "downweight") return (ui.downweight || []).map(String);
  return String(ui[field] ?? "").trim();
}

export function toStoredSettings(ui, previous = {}) {
  const prev = previous || {};
  const enabled = { ...(prev.enabled || {}), research: true };
  const top = { ...(prev.top || {}), research: Number(ui.topResearch) };
  for (const s of SECTIONS) {
    const section = ui.sections?.[s];
    if (!section) continue;
    enabled[s] = Boolean(section.on);
    if (Number(section.max) >= 1) top[s] = Number(section.max);
  }
  const summary = ui.summary || {};
  const opportunityProfile = ui.opportunityProfile === undefined ? prev.opportunityProfile ?? null
    : cleanOpportunityProfile(ui.opportunityProfile);
  return { ...prev, enabled, top, opportunityProfile, timeZone: ui.timeZone || prev.timeZone || "",
    llm: { backend: summary.backend || "extractive", baseUrl: summary.baseUrl || "", model: summary.model || "" },
    readingMode: ui.readingMode || prev.readingMode || "usual", publicationEnrichment: Boolean(ui.publicationEnrichment) };
}

// The app's Settings field names (snake_case), as embed.readerSettings reads them.
const SCALAR_FIELDS = { minTopicRelevance: "min_topic_relevance", minNewsQuality: "min_news_quality",
  minOpportunityRelevance: "min_opportunity_relevance", maxResearchBacklog: "max_research_backlog",
  maxPreprintFrac: "max_preprint_research_frac", maxLowImpactFrac: "max_low_impact_research_frac",
  lowImpactFloor: "low_impact_relevance_floor", finalScoreFloorFrac: "research_final_score_floor_frac",
  finalScoreMinKeep: "research_final_score_min_keep", minWindowDays: "min_window_days" };
export function settingsFields(settings = {}) {
  const out = {};
  for (const s of ALL_SECTIONS) {
    if (settings.enabled?.[s] != null) out[`include_${s}`] = Boolean(settings.enabled[s]);
    if (settings.top?.[s] != null) out[`top_${s}`] = settings.top[s];
    if (settings.min?.[s] != null) out[`min_${s}`] = settings.min[s];
  }
  if (settings.adaptive != null) out.adaptive_section_sizes = Boolean(settings.adaptive);
  for (const [field, name] of Object.entries(SCALAR_FIELDS)) if (settings[field] != null) out[name] = settings[field];
  return out;
}

// ---- Page items --------------------------------------------------------------------

const SUMMARIZER_LABELS = { extractive: "Extractive (local, no AI)", api: "OpenAI-compatible API", anthropic: "Anthropic API",
  claude_cli: "Claude Code", codex_cli: "Codex" };
export function summarizerLabel(backend, model = "", fallbacks = 0) {
  let label = SUMMARIZER_LABELS[backend] || SUMMARIZER_LABELS.extractive;
  if (backend !== "extractive" && model) label += ` · ${model}`;
  if (backend !== "extractive" && fallbacks) label += ` · ${fallbacks} extractive fallback`;
  return label;
}

// Older editions have no stored research highlights.
function topPicks(picks, researchHighlights) {
  const bySection = new Map();
  for (const p of picks) bySection.set(p.section, [...(bySection.get(p.section) || []), p]);
  const out = new Set();
  for (const [section, list] of bySection) {
    if (section === "research" && Array.isArray(researchHighlights)) {
      for (const key of researchHighlights) out.add(key);
      continue;
    }
    const n = topPickCount(list.length);
    [...list].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, n).forEach((p) => out.add(p.key));
  }
  return out;
}

const priorityOf = (score) => (score >= 0.85 ? "spotlight" : score >= 0.65 ? "read" : "skim");

const GRADE_LABELS = { 100: "Must read", 70: "Relevant", 40: "Hmmm", 10: "Not for me" };

// A stored paper as the page's DigestItem (web._load_today's per-item fields).
// text: reader/text.mjs. extra: what the brew knew about the pick beyond its
// record (digest extras `cards`): {versionLinks, openCopy, selectionReason,
// whyShown, topicSupport, opportunity}. A funding or events card also gets
// its facts (extra.opportunity, else displayOf(record)), interested and known.
export function toDigestItem(text, record, { key, pick = null, vote = null, reasons = [], saved = false, facets = {},
  readerTerms = [], todayId = null, topPick = false, extra = null, gradeOf = () => null,
  interested = false, known = false, displayOf = null } = {}) {
  const ranking = { primary_facet: pick?.primaryFacet || record.ranking?.primary_facet || "",
    content_type: record.facts?.ctype || "", selection_reason: extra?.selectionReason || "" };
  const card = text.cardText(record, { summary: record.summary || "", referenceDay: todayId, ranking, facets, readerTerms });
  const fields = card.summary_fields || {};
  const keyFinding = fields["Key finding"] || "";
  const section = card.section;
  const topic = ranking.primary_facet && (section === "research" || card.match_evidence) ? ranking.primary_facet : "";
  const url = (value) => { const safe = text.safeUrl(value); return safe === "#" ? "" : safe; };
  const figure = record.figure && url(record.figure.url) ? { url: url(record.figure.url), kind: String(record.figure.kind || "article_preview"),
    alt: String(record.figure.alt || ""), label: String(record.figure.label || "Article image") } : null;
  const grade = vote ? vote.grade ?? (vote.value === 1 ? 70 : vote.value === -1 ? 10 : 40) : null;
  // "Why this pick?" (source_quality._why_shown) and the topic's words in the
  // text (topic_support); display.reason_line names a reason when no interest matched.
  const whyShown = Array.isArray(extra?.whyShown) ? extra.whyShown.filter((r) => typeof r === "string" && r.trim()) : [];
  const support = extra?.topicSupport;
  const topicSupport = support && typeof support === "object" && typeof support.status === "string"
    ? { ...support, topic: String(support.topic || "") } : null;
  const reasonLine = !ranking.primary_facet && whyShown.length ? `Shown for ${whyShown[0].replaceAll("_", " ").trim()}` : "";
  // web._apply_work_group: another version's differing rating is a note, never merged.
  const versionNotes = (extra?.versionLinks || []).flatMap((v) => {
    const other = v.key == null ? null : gradeOf(v.key);
    return other != null && other !== grade && GRADE_LABELS[other] ? [{ venue: v.venue || "other", gradeLabel: GRADE_LABELS[other] }] : [];
  });
  return {
    key, label: pick?.label || "", section, title: card.title, url: card.url, venue: card.source,
    authors: card.authors_full || card.authors || "", byline: card.authors || "",
    publishedAt: card.published_iso || null, publishedLabel: card.published_label || "", abstract: card.abstract, doi: card.doi || "",
    preprint: Boolean(record.facts?.preprint), sourceBucket: record.bucket || "", topic,
    interest: ranking.primary_facet, whyShown, topicSupport, reasonLine,
    topPick, priority: priorityOf(pick?.topicScore ?? pick?.score ?? 0),
    summary: { keyFinding, whyRead: keyFinding ? fields["Why read"] || "" : "", caveat: keyFinding ? fields.Caveat || "" : "" },
    // A summary without a "Key finding" field is shown as plain text (web: item.summary).
    plainSummary: keyFinding ? "" : card.summary || "",
    otherFields: Object.entries(fields).filter(([label]) => !["Key finding", "Why read", "Caveat"].includes(label)),
    findingSegments: card.finding_segments || [], abstractSegments: card.abstract_segments || [],
    matchTerm: card.match_evidence?.term || "",
    findingLabel: card.finding_label || "Key finding", publicationLabel: card.publication_label || "", typeLabel: card.type_label || "",
    abstractSource: card.abstract_source || "", abstractMissing: card.abstract_missing || "", selectionNote: card.selection_note || "",
    abstractOnCard: Boolean(card.abstract_on_card),
    versionLinks: (extra?.versionLinks || []).map((v) => ({ lead: v.lead, venue: v.venue || "", status: v.status || "",
      href: url(v.href), linkText: v.link_text || "Open this version" })),
    openCopy: extra?.openCopy && url(extra.openCopy.url) ? { url: url(extra.openCopy.url), label: extra.openCopy.label } : null,
    relatedCommentaries: (record.companions || []).filter((c) => c && c.title && url(c.url))
      .map((c) => ({ title: String(c.title), url: url(c.url), publicationLabel: String(c.publication_label || "") })),
    figure,
    versionNotes, grade, reasons: [...reasons], saved,
    ...(DEADLINE_SECTIONS.has(section) ? {
      opportunity: opportunityView(extra?.opportunity || displayOf?.(record, section) || null, record.metadata || {}, todayId || ""),
      interested: Boolean(interested), known: Boolean(known) } : {}),
  };
}

// The final registration date can be months after the abstract deadline.
// Keep the official labels, grouping routes that close on the same day.
function eventDeadlines(metadata, finalDate) {
  const dates = new Map();
  for (const row of Array.isArray(metadata?.deadlines) ? metadata.deadlines : []) {
    const date = friendlyDate(row?.date);
    if (!date.iso) continue;
    if (!dates.has(date.iso)) dates.set(date.iso, { ...date, types: new Set() });
    const type = typeof row.type === "string" ? row.type.trim() : "";
    if (type && type !== "deadline") dates.get(date.iso).types.add(type);
  }
  if (finalDate.iso && !dates.has(finalDate.iso)) dates.set(finalDate.iso, { ...finalDate, types: new Set() });
  return [...dates.values()].sort((a, b) => a.iso.localeCompare(b.iso)).map(({ iso, label, types }) => {
    const name = [...types].join(" / ") || "Deadline";
    return { iso, label, name: name[0].toUpperCase() + name.slice(1) };
  });
}

// The brew's per-pick facts (opportunities.mjs opportunityDisplay) as the card shows them:
// the deadline as a calendar date and the date Interested tracks (ics.mjs, web._tracked_date).
export function opportunityView(display, metadata = {}, todayIso = "") {
  if (!display || typeof display !== "object") return null;
  const kind = ["event", "call"].includes(display.kind) ? display.kind : "funding";
  const str = (v, fallback = "") => (typeof v === "string" && v ? v : fallback);
  const deadline = typeof display.deadline === "string" ? friendlyDate(display.deadline) : { label: "", iso: "" };
  const tracked = ics.trackedDate({ ...display, kind }, kind === "event", metadata || {}, todayIso);
  return {
    kind, status: str(display.status, "Unknown"), deadlineLabel: deadline.label || "Not stated", deadlineIso: deadline.iso,
    eventDeadlines: kind === "event" ? eventDeadlines(metadata, deadline) : [],
    amount: str(display.amount, "Amount not stated"),
    // Conservative: only an affirmative assessment reads as eligible.
    eligibility: display.eligibility === "Potentially eligible" ? "Potentially eligible" : "Eligibility needs verification",
    eligibilityReason: str(display.eligibility_reason), eligibilityNote: str(display.eligibility_note),
    eventDatesLabel: ics.friendlySpan(display.event_dates, todayIso || null), location: str(display.location, "Not stated"),
    format: str(display.format), official: display.official === "Verified official source" ? "Verified official source" : "Verify source",
    tracked: { ...tracked, kind: kind === "event" ? "Event" : kind === "call" ? "Call" : "Funding" },
  };
}
// ics.mjs trackedView row -> the page's TrackedItem.
export function trackedRow(v) {
  return { key: v.key, title: v.title, url: v.url === "#" ? "" : v.url, source: v.source, kind: v.kind,
    dateIso: v.date_iso, dateLabel: v.date_label, dateWord: v.date_word, eventDatesLabel: v.event_dates_label,
    location: v.location, amount: v.amount,
    eligibility: v.eligibility === "Potentially eligible" ? "Potentially eligible" : "Eligibility needs verification",
    eligibilityNote: v.eligibility_note };
}

// ---- Network helpers ------------------------------------------------------------------

// PubMed's spelling service, as interest_spelling.suggest_topic_spelling.
const TOKENS = /[\p{L}\p{N}_]+(?:[-+/][\p{L}\p{N}_]+)*/gu;
const identifiers = (text) => new Set((text.match(TOKENS) || []).filter((t) => /\d/.test(t) || (t.length > 1 && t === t.toUpperCase()
  && t !== t.toLowerCase())).map((t) => t.toLowerCase()));
export async function suggestTopicSpelling(topic, { fetch: fetchImpl = globalThis.fetch, parseXml } = {}) {
  const text = String(topic || "").split(/\s+/).filter(Boolean).join(" ");
  if (text.length < 1 || text.length > 160) throw serviceError("invalid", "Enter an interest of 1–160 characters.");
  const url = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/espell.fcgi");
  url.searchParams.set("db", "pubmed");
  url.searchParams.set("term", text);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let body;
  try {
    const response = await fetchImpl(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.text();
  } catch (error) {
    throw serviceError("offline", "Couldn't check wording right now. Your interest is unchanged. Try again later.", { cause: error });
  } finally { clearTimeout(timer); }
  const doc = (parseXml || ((xml) => new DOMParser().parseFromString(xml, "application/xml")))(body);
  const root = doc.documentElement;
  const corrected = root?.getElementsByTagName("CorrectedQuery")?.[0];
  if (!root || root.nodeName !== "eSpellResult" || !corrected || (root.getElementsByTagName("ERROR")?.[0]?.textContent || "").trim()) {
    throw serviceError("offline", "Couldn't check wording right now. Your interest is unchanged. Try again later.");
  }
  const suggestion = (corrected.textContent || "").split(/\s+/).filter(Boolean).join(" ");
  const words = new Set((suggestion.match(TOKENS) || []).map((t) => t.toLowerCase()));
  if (!suggestion || suggestion.length > 160 || suggestion.toLowerCase() === text.toLowerCase()
    || ![...identifiers(text)].every((t) => words.has(t))) return { suggestion: null };
  return { suggestion };
}

// provider_check.check_api_connection, from the browser.
export async function checkApiConnection({ backend, baseUrl, apiKey, model }, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const values = [backend, baseUrl, apiKey, model].map((v) => String(v || "").trim());
  if (!["api", "anthropic"].includes(values[0]) || values.some((v) => !v || v.length > 4096 || /[\r\n\0]/.test(v))) {
    return { ok: false, message: "Choose an API provider and enter its URL, key and model first." };
  }
  const [kind, base, key, name] = values;
  let url;
  try {
    url = new URL(base.replace(/\/+$/, "") + (kind === "anthropic" ? "/messages" : "/chat/completions"));
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("bad");
  } catch {
    return { ok: false, message: "The API did not return a usable reply. Check the URL, model, network and browser access." };
  }
  const headers = { "Content-Type": "application/json" };
  if (kind === "anthropic") {
    Object.assign(headers, { "x-api-key": key, "anthropic-version": "2023-06-01" });
    if (url.hostname === "api.anthropic.com") headers["anthropic-dangerous-direct-browser-access"] = "true";
  } else headers.Authorization = `Bearer ${key}`;
  try {
    const response = await fetchImpl(url, { method: "POST", headers, redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer",
      body: JSON.stringify({ model: name, max_tokens: 8, messages: [{ role: "user", content: "Reply OK." }] }) });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { ok: false, message: "The endpoint redirected. Enter the final API base URL." };
    }
    if (!response.ok) {
      const code = response.status;
      return { ok: false, message: [401, 403].includes(code) ? "Authentication was rejected. Check the key and provider."
        : code === 429 ? "The provider rate limit was reached. Try again later." : `The provider returned HTTP ${code}. Check the URL and model.` };
    }
    const result = await response.json();
    const reply = kind === "anthropic" ? (result.content || []).filter((b) => b.type === "text").map((b) => b.text || "").join("")
      : result.choices[0].message.content;
    if (typeof reply !== "string" || !reply.trim()) throw new Error("No text");
  } catch {
    return { ok: false, message: "The API did not return a usable reply. Check the URL, model, network and browser access." };
  }
  return { ok: true, message: "API connection verified with a small test reply. Settings have not been saved." };
}

const UNREACHABLE = "Could not reach the desktop app. Open Connect Reader again on this computer and allow local network access if asked. If your browser blocks the link, try Chrome, Edge or Firefox, or keep using local summaries here.";
async function desktopCall(fetchImpl, { endpoint, token }, path, { method = "GET", body = null, timeout = 20000, signal } = {}) {
  if (signal?.aborted) throw new SummaryCancelled("Summaries stopped.");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeout);
  try {
    const response = await fetchImpl(endpoint + path, { method, redirect: "error", referrerPolicy: "no-referrer", credentials: "omit", mode: "cors", signal: controller.signal,
      headers: { "X-DailyDigest-Token": token, ...(body !== null ? { "Content-Type": "application/json" } : {}) },
      ...(body !== null ? { body } : {}) });
    const text = await response.text();
    if (!response.ok) throw serviceError("unavailable", `The desktop app answered HTTP ${response.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  } catch (error) {
    if (error.kind) throw error;
    throw serviceError("offline", UNREACHABLE, { cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// Keep the desktop contract separate from browser API credentials. Only selected
// rows cross the link. Positive request IDs also work for fractional feed seqs.
export async function desktopSummaries(records, profile, backend, { store, fetch, signal }) {
  const desktop = (await store.getValue(META))?.desktop;
  const token = (await store.getSecrets())[DESKTOP_TOKEN_SECRET];
  const link = token && parseConnectLink(new URLSearchParams({ connect: desktop?.endpoint || "", key: token }).toString());
  const available = desktop?.capabilities?.summarize;
  let health;
  if (link && DESKTOP_METHODS.includes(backend) && Array.isArray(available) && available.includes(backend)) {
    // The model or API endpoint can change after pairing.
    health = await desktopCall(fetch, link, "/health", { signal }).catch(() => null);
  }
  if (signal?.aborted) throw new SummaryCancelled("Summaries stopped.");
  const methods = health?.capabilities?.summarize;
  let stopped = !health?.ok || !Array.isArray(methods) || !methods.includes(backend);
  const identity = !stopped && health.provider_identities?.[backend];
  const clip = (s, n) => Array.from(String(s || "").trim()).slice(0, n).join("");
  const reader = readerContext(profile);
  const shortProfile = { bio: clip(profile.bio, 400), keywords: reader.keywords.slice(0, 20).map(k => clip(k, 160)) };
  const summaries = new Map(), provenance = new Map(), signatures = new Map();
  const pending = [];
  for (const r of records) {
    const id = Number(r.seq);
    const item = { title: clip(r.title, 2000), abstract: clip(r.abstract, 1500),
      authors: clip(r.authors, 2000), source: clip(r.source, 500), section: clip(r.section, 40),
      url: clip(r.url, 4000), published_at: r.published_at || null };
    // Reuse the saved card only when the actual provider inputs still match.
    const signature = identity && sha256Hex(JSON.stringify([backend, identity, shortProfile, item]));
    const prior = signature && (await store.getItem(r.key))?.record;
    if (prior?.summary && prior.desktopSummarySignature === signature) {
      summaries.set(id, prior.summary);
      provenance.set(id, backend);
      signatures.set(id, signature);
    } else pending.push({ record: r, item, id, signature });
  }
  const budget = backend.endsWith("_cli") ? 600 : 180;
  const started = performance.now();
  // The app accepts at most 80 items and handles model batching itself.
  for (let start = 0; start < pending.length; start += 80) {
    const batch = pending.slice(start, start + 80);
    const timeout = budget - (performance.now() - started) / 1000;
    let result;
    if (!stopped && timeout > 0) {
      const body = JSON.stringify({ backend, timeout, profile: shortProfile,
        items: batch.map(({ item }, i) => ({ id: i + 1, ...item })) });
      try {
        result = await desktopCall(fetch, link, "/summarize", { method: "POST", body, signal, timeout: timeout * 1000 + 5000 });
        stopped = result?.diagnostics?.provider_stopped;
      } catch { stopped = true; }
    }
    if (signal?.aborted) throw new SummaryCancelled("Summaries stopped.");
    batch.forEach(({ record, id, signature }, i) => {
      const value = result?.summaries?.[i + 1];
      const generated = result?.provenance?.[i + 1] === backend && typeof value === "string" && value.trim();
      summaries.set(id, generated ? value : extractiveSummary(record, reader));
      provenance.set(id, generated ? backend : "extractive_fallback");
      if (generated && signature) signatures.set(id, signature);
    });
  }
  return { summaries, provenance, signatures };
}

// ---- The services -------------------------------------------------------------------------

/**
 * deps (all optional; tests inject them): {store, fetch, now, makeWorker,
 * paths, indexedDB, text, backup, importOld, release, storageManager}.
 */
export async function createRealServices(deps = {}) {
  const now = deps.now || (() => Date.now());
  const fetchImpl = deps.fetch || globalThis.fetch?.bind(globalThis);
  const idb = deps.indexedDB || globalThis.indexedDB;
  const readerBase = deps.readerBase || new URL("./", import.meta.url).href;
  let info = deps.info || null;
  const buildInfo = async () => {
    if (!info) info = await (await import("./model.mjs")).readerBuildInfo({ base: readerBase, fetcher: fetchImpl });
    return info;
  };
  const storeModule = await import("./store.mjs");
  const { OPENALEX_SECRET } = storeModule;
  let pageKey = "";
  let store;
  try {
    store = deps.store || await storeModule.openBrowserStore(idb);
  } catch (error) {
    throw serviceError("storage", `This browser would not open its saved reading desk: ${error.message || error}`, { cause: error });
  }
  const text = deps.text || await import("./text.mjs");
  const lazy = (name, loader) => { let p; return () => (p ??= loader().catch((e) => { p = null; throw e; })); };
  const backupModule = deps.backup ? () => Promise.resolve(deps.backup) : lazy("backup", () => import("./backup.mjs"));
  const importModule = deps.importOld ? () => Promise.resolve(deps.importOld) : lazy("import", () => import("./import-old.mjs"));
  const storageManager = deps.storageManager ?? globalThis.navigator?.storage;
  const makeWorker = deps.makeWorker || (() => new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" }));
  const sqlOptions = { base: readerBase };
  const openDatabase = deps.openDatabase || (async (bytes) => (await importModule()).sqlJsOpenDatabase(bytes, sqlOptions));
  const createDatabase = deps.createDatabase || (async (statements) => (await backupModule()).sqlJsCreateDatabase(statements, sqlOptions));

  const wrap = async (work) => {
    try { return await work(); } catch (error) {
      if (error.kind) throw error;
      if (/QuotaExceeded|quota|Transaction|IndexedDB|storage/i.test(`${error.name} ${error.message}`)) {
        throw serviceError("storage", `Changes are available in this tab but could not be saved to browser storage: ${error.message}. Export a backup before closing this tab.`, { cause: error });
      }
      throw error;
    }
  };
  const meta = async () => ({ releaseSeen: null, firstOpenAt: null, lastExportAt: null, laterAt: null, changesSince: 0,
    desktop: null, ...(await store.getValue(META, {})) });
  const setMeta = async (patch) => store.setValue(META, { ...(await meta()), ...patch });
  const changed = async (reason) => {
    const m = await meta();
    await store.setValue(META, { ...m, changesSince: (m.changesSince || 0) + 1 });
    emitReaderEvent("changed", { reason });
  };
  const uiProfile = async () => toUiProfile(await store.getProfile(), await store.getSettings(), await store.getSecrets());
  const tz = (settings) => settings?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const recordOf = async (key) => (await store.getItem(key))?.record || null;
  const cardOf = async (item) => {
    const record = await recordOf(item.key);
    if (!record) throw serviceError("invalid", "That paper is no longer kept in this browser.");
    const profile = await store.getProfile();
    return text.cardText(record, { summary: record.summary || "", ranking: { primary_facet: item.topic || "" },
      facets: profile?.canonical_facets || {}, readerTerms: profile?.keywords || [] });
  };
  let oldSite; // {payload} once looked up
  const findOld = async () => {
    if (oldSite !== undefined) return oldSite;
    try {
      const siteUrl = deps.oldSiteUrl || oldSiteUrl(await buildInfo(), readerBase);
      oldSite = await (await importModule()).readOldSnapshot({ indexedDB: idb, siteUrl });
    } catch { oldSite = null; }
    return oldSite;
  };
  const hasOwnData = async () => {
    const counts = await store.counts();
    return ["items", "votes", "digests", "saved"].some((n) => counts[n] > 0) || (await store.getProfile()) != null;
  };
  // The running release and its notes (reader/build.json; reader/pwa.mjs polls for newer ones).
  const release = async () => {
    if (deps.release !== undefined) return deps.release;
    try {
      const current = await buildInfo();
      const version = String(current.version || "");
      return version ? { version, notes: Array.isArray(current.release_notes) ? current.release_notes.slice(0, 3) : [] } : null;
    } catch { return null; }
  };

  // ---- Linked backup file and automatic copies (reader/linked-backup.mjs) ----
  const linkedModule = deps.linkedBackup ? () => Promise.resolve(deps.linkedBackup) : lazy("linked", () => import("./linked-backup.mjs"));
  let linked = null, scheduler = null, brewing = false;
  const linkedReady = async () => {
    if (linked) return linked;
    const lb = await linkedModule();
    linked = deps.linkedHandle || lb.createLinkedBackup(lb.linkedBackupStore(idb));
    await linked.open();
    scheduler = lb.createBackupScheduler({ save: () => lb.saveLinkedCopy({ store, linked }),
      canSave: () => !brewing && Boolean(lastLinkedInfo?.auto),
      onError: (error) => emitReaderEvent("linked-backup-error", { message: `Automatic copies paused: ${error.message}` }) });
    return linked;
  };
  let lastLinkedInfo = null;
  const inspectLinked = async () => {
    try { lastLinkedInfo = await (await linkedReady()).inspect(); } catch { lastLinkedInfo = { linked: false }; }
    return lastLinkedInfo;
  };
  globalThis.addEventListener?.("dailydigest:changed", () => { if (scheduler && lastLinkedInfo?.auto) scheduler.changed(); });
  // Restore, import and reset replace the desk: automatic copies pause, and
  // come back on if the action fails.
  const withCopiesPaused = async (work) => {
    const was = (await inspectLinked()).auto;
    scheduler?.cancel();
    if (was) await linked.setAutomatic(false).catch(() => {});
    try {
      const result = await work();
      pageKey = "";
      return result;
    } catch (error) {
      if (was) await linked.setAutomatic(true).catch(() => {});
      throw error;
    }
  };

  // Seed works given as DOIs must name a paper this browser keeps or today's feed lists.
  const resolveSeedWorks = async (entries) => {
    let result = await store.resolvePaperExamples(entries);
    if (result.missing.length) {
      try {
        const response = await fetchImpl(new URL("reader-feed.json", (await buildInfo()).feed), { credentials: "omit" });
        if (response.ok) result = await store.resolvePaperExamples(entries, { feedItems: (await response.json()).items || [] });
      } catch { /* offline: the stored papers decide */ }
    }
    return result;
  };

  // The card facts (opportunities.mjs): eligibility is assessed only against a
  // complete matching profile; without one, or if the assessment fails, it needs verification.
  const displayFunction = (settings, todayIso) => {
    let profile = null;
    try { profile = settings?.opportunityProfile ? loadOpportunityProfile(settings.opportunityProfile) : null; } catch { profile = null; }
    const today = todayIso || undefined;
    return (metadata, _profile, section) => {
      try { return opportunityDisplay(metadata || {}, profile, section, { today }); } catch { return opportunityDisplay(metadata || {}, null, section, { today }); }
    };
  };
  // Map each stored digest's picks to page items in one read.
  function itemsFor(dump, keys, picksByKey = new Map(), { todayId, cards = {}, researchHighlights } = {}) {
    const items = new Map(dump.items.map((r) => [r.key, r.record]));
    const interested = new Set(dump.interested.map((m) => m.key));
    const known = new Set(dump.known.map((m) => m.key));
    const display = displayFunction(dump.settings, todayId);
    const displayOf = (record, section) => display(record.metadata, null, section);
    const votes = new Map(dump.votes.map((v) => [v.key, v]));
    const reasons = new Map(dump.reasons.map((r) => [r.key, r.reasons]));
    const saved = new Map(dump.saved.map((s) => [s.key, s.at]));
    const profile = dump.profile;
    const tops = topPicks([...picksByKey.values()], researchHighlights);
    return keys.filter((key) => items.has(key)).map((key) => ({
      ...toDigestItem(text, items.get(key), { key, pick: picksByKey.get(key), vote: votes.get(key), reasons: reasons.get(key) || [],
        saved: saved.has(key), facets: profile.canonical_facets || {}, readerTerms: profile.keywords || [], todayId,
        topPick: tops.has(key), extra: cards[key] || null, interested: interested.has(key), known: known.has(key), displayOf,
        gradeOf: (k) => { const v = votes.get(k); return v ? v.grade ?? (v.value === 1 ? 70 : v.value === -1 ? 10 : 40) : null; } }),
      savedAt: saved.get(key) ?? null,
    }));
  }

  const services = {
      store,

    async start() {
      const m = await meta();
      if (m.firstOpenAt == null) await setMeta({ firstOpenAt: now() });
      const profile = await uiProfile();
      const digests = await store.digests();
      const rel = await release();
      if (rel && m.releaseSeen == null) await setMeta({ releaseSeen: rel.version }); // the first visit is silent
      let usage = null, quota = null;
      const storage = await services.storageState();
      const persisted = storage.granted;
      try { ({ usage = null, quota = null } = await storageManager?.estimate?.() || {}); } catch { /* unknown */ }
      const old = await findOld();
      // Automatic folder copies switched on in an earlier visit resume now (inspecting never prompts).
      if (typeof globalThis.showSaveFilePicker === "function") inspectLinked().catch(() => {});
      return {
        firstVisit: !profile, profile, latestDigestId: digests[0]?.id || null,
        release: rel ? { version: rel.version, notes: rel.notes, unseen: Boolean(profile) && m.releaseSeen != null && m.releaseSeen !== rel.version }
          : { version: "", notes: [], unseen: false },
        backup: { lastExportAt: m.lastExportAt, changesSince: m.changesSince || 0,
          remind: Boolean(profile) && digests.length > 0 && backupReminderDue({ lastExportAt: m.lastExportAt,
            firstOpenAt: m.firstOpenAt ?? now(), laterAt: m.laterAt, now: now(), persisted: Boolean(persisted),
            canLinkFile: typeof globalThis.showSaveFilePicker === "function" }) },
        storage: { ...storage, persisted, usage, quota },
        oldSite: { found: Boolean(old), needsReplace: Boolean(old) && await hasOwnData() },
      };
    },

    async getProfile() { return uiProfile(); },

    async openAlexAccess() {
      if (pageKey) return "page";
      return (await store.getSecrets())[OPENALEX_SECRET] ? "saved" : "";
    },

    async saveProfile(profile, { openAlex } = {}) {
      const secrets = await store.getSecrets();
      const next = { ...defaultProfile(), ...(await uiProfile() || {}), ...profile };
      const errors = validateProfile(next, Boolean(secrets[API_KEY_SECRET]));
      if (errors.length) throw serviceError("invalid", errors[0].message, { errors });
      next.timeZone ||= Intl.DateTimeFormat().resolvedOptions().timeZone;
      const seeds = lines(next.seedWorks);
      if (seeds.length) {
        const { missing } = await resolveSeedWorks(seeds);
        if (missing.length) {
          const message = (await import("./store.mjs")).SEED_WORKS_MESSAGE + missing.join(", ");
          throw serviceError("invalid", message, { errors: [{ field: "seed_works", message }] });
        }
      }
      // Only an edit to the profile itself rewrites it: changing the digest size
      // or summaries must not reshape an imported profile (or its reader cache).
      const current = await uiProfile();
      const profileChanged = !current || PROFILE_FIELDS.some((f) => JSON.stringify(profileField(current, f)) !== JSON.stringify(profileField(next, f)));
      await wrap(async () => {
        if (profileChanged) await store.setProfile(toStoredProfile(next, await store.getProfile()));
        await store.setSettings(toStoredSettings(next, await store.getSettings()));
        if (profile.apiKey !== undefined) await store.setSecret(API_KEY_SECRET, profile.apiKey || null);
        if (openAlex) {
          const key = openAlex.remove ? "" : openAlex.key?.trim() || pageKey || secrets[OPENALEX_SECRET] || "";
          await store.setSecret(OPENALEX_SECRET, openAlex.remember ? key : null);
          pageKey = openAlex.remember ? "" : key;
        }
      });
      await changed("profile");
      return uiProfile();
    },

    async checkTopicWording(name) { return suggestTopicSpelling(name, { fetch: fetchImpl, parseXml: deps.parseXml }); },

    async testSummaryConnection({ backend, baseUrl, model, apiKey }) {
      let key = apiKey && apiKey !== "***" ? apiKey : "";
      if (!key) {
        // A saved key is reused only at the address it was saved for.
        const settings = await store.getSettings();
        if (settings.llm?.backend === backend && (settings.llm?.baseUrl || "") === (baseUrl || "")) key = (await store.getSecrets())[API_KEY_SECRET] || "";
      }
      return checkApiConnection({ backend, baseUrl, apiKey: key, model }, { fetch: fetchImpl });
    },

    async brew({ mode = "usual", signal, onProgress = () => {} } = {}) {
      if (!(await store.getProfile())) throw serviceError("invalid", "Add your topics in Settings first.");
      if (globalThis.navigator?.onLine === false) throw serviceError("offline", "You’re offline. Your saved digests are still here; brew again when you’re back online.");
      const settings = await store.getSettings();
      const t = now();
      const digestId = localDate(t, tz(settings));
      // Read at Brew time so forgetting a saved key takes effect in other tabs too.
      const openAlexKey = pageKey || (await store.getSecrets())[OPENALEX_SECRET];
      // Overlap the first model download with the feed. Browsers without a
      // controlling service worker still load the same files on demand.
      try {
        const sw = (deps.serviceWorker ?? globalThis.navigator?.serviceWorker)?.controller;
        if (sw && !signal?.aborted && !(await store.getValue(READER_CACHE))) sw.postMessage("prepare-model");
      } catch { /* optional preload */ }
      const worker = makeWorker();
      const id = `brew-${t}`;
      brewing = true;
      emitReaderEvent("brew-start", { digestId });
      let stopped = false;
      try {
        const result = await new Promise((resolve, reject) => {
          const stop = () => {
            stopped = true;
            worker.postMessage({ type: "cancel", id });
            reject(serviceError("cancelled", "Brew stopped before publication. Your saved digest is unchanged."));
          };
          if (signal?.aborted) { stop(); return; }
          signal?.addEventListener("abort", stop, { once: true });
          worker.addEventListener("message", ({ data }) => {
            if (data?.id !== id) return;
            if (data.type === "progress") onProgress(data);
            else if (data.type === "done") resolve(data.result);
            else if (data.type === "error") reject(serviceError(data.kind || "failed", data.message));
          });
          worker.addEventListener("error", (event) => reject(serviceError("failed", `The brewing worker stopped: ${event.message || "unknown error"}`)));
          worker.postMessage({ type: "brew", id, input: { source: "reader", now: t, digestId, timeZone: tz(settings), mode, openAlexKey } });
        });
        await changed("brew");
        if (result.firstBrew) {
          try { await (await linkedModule()).protectAfterFirstBrew({ navigator: globalThis.navigator, localStorage: globalThis.localStorage, now: now() }); } catch { /* the banner still offers it */ }
        }
        return result;
      } finally {
        brewing = false;
        // A stopped worker gets a moment to notice; it records nothing after cancel.
        setTimeout(() => worker.terminate(), stopped ? 3000 : 0);
        emitReaderEvent("brew-end", { digestId });
      }
    },

    async listDigests() {
      return (await store.digests()).map((d) => ({ id: d.id, brewedAt: d.runAt ?? d.createdAt, count: d.itemCount ?? d.picks.length }))
        .sort((a, b) => (a.id < b.id ? 1 : -1));
    },

    async getDigest(id) {
      const d = await store.digest(id);
      if (!d) return null;
      const extras = await store.getValue(DIGEST_EXTRAS(id), {}) || {};
      const picks = new Map(d.picks.map((p) => [p.key, p]));
      const keys = d.picks.map(p => p.key);
      const dump = await store.readingData(keys);
      const items = itemsFor(dump, keys, picks, { todayId: localDate(now(), tz(dump.settings)),
        cards: extras.cards || {}, researchHighlights: extras.researchHighlights });
      // The reader opened it: its picks count toward topic coverage (store.mark_digest_viewed).
      if (d.picks.some((p) => !p.viewed)) store.markViewed(id).catch(() => {});
      let overflow;
      if (Array.isArray(extras.overflow)) {
        const pinned = new Set(dump.carryover.map((c) => c.key));
        const votes = new Map(dump.votes.map((v) => [v.key, v]));
        overflow = extras.overflow.map((o) => ({ key: o.key, title: o.record?.title || "", url: text.safeUrl(o.record?.url),
          venue: text.displaySourceName(text.displaySource(o.record || {})), section: o.record?.section || "",
          grade: votes.get(o.key)?.grade ?? null, pinned: pinned.has(o.key) }));
      }
      return { id: d.id, brewedAt: d.runAt ?? d.createdAt, mode: d.mode, summarizer: extras.summarizer || summarizerLabel("extractive"),
        items, funnel: d.funnel, sourceCheck: extras.sourceCheck || [], feedGeneratedAt: extras.feedGeneratedAt || null,
        failedDeadlineSections: extras.failedDeadlineSections || [],
        researchByTopic: Array.isArray(extras.researchByTopic) ? extras.researchByTopic : [],
        overflow, notShown: extras.notShown || null };
    },

    async rate(key, grade) {
      await wrap(async () => {
        if (grade == null) { await store.clearVote(key, { at: now() }); return; }
        let record = await recordOf(key), vec = null;
        if (!record) {
          // An overflow paper is kept only once it is rated or pinned.
          for (const d of (await store.digests()).slice(0, 3)) {
            const o = ((await store.getValue(DIGEST_EXTRAS(d.id), {}))?.overflow || []).find((x) => x.key === key);
            if (o) { record = o.record; vec = o.vec; break; }
          }
        }
        if (!record) throw serviceError("invalid", "That paper is no longer kept in this browser.");
        await store.vote({ ...record, key }, { value: grade >= 50 ? 1 : -1, grade, at: now(), vec });
      });
      await changed("rating");
      return { grade };
    },

    async setReasons(key, reasons) {
      const want = new Set(reasons);
      const current = new Set((await store.history({ now: now() })).votes.find((v) => v.key === key)?.reasons || []);
      await wrap(async () => {
        for (const r of want) if (!current.has(r) && !(await store.addReason(key, r))) {
          throw serviceError("invalid", "Choose Hmmm or Not for me before adding a reason.");
        }
        for (const r of current) if (!want.has(r)) await store.removeReason(key, r);
      });
      await changed("reason");
      return { reasons: [...want] };
    },

    async setSaved(key, saved) {
      await wrap(() => store.setSaved(key, Boolean(saved), { at: now() }));
      await changed("saved");
      return { saved: Boolean(saved) };
    },

    async importSaved(rows) {
      const { savedRecords, savedIdentity } = await import("./portable.mjs");
      const entries = savedRecords(rows, text);
      const added = await wrap(() => store.mergeSaved(entries, item => savedIdentity(item, text)));
      if (added) await changed("saved");
      return added;
    },

    async listSaved({ query = "", offset = 0, limit = 50 } = {}) {
      const dump = await store.readingData();
      const savedAt = new Map(dump.saved.map((s) => [s.key, s.at]));
      const keys = [...savedAt.keys()].sort((a, b) => savedAt.get(b) - savedAt.get(a));
      let items = itemsFor(dump, keys);
      const q = query.trim().toLowerCase();
      if (q) {
        const doi = text.normalizeDoi(q);
        items = items.filter((it) => (doi ? it.doi.toLowerCase() === doi
          : [it.title, it.authors, it.doi, it.venue, it.abstract, it.summary.keyFinding].join(" ").toLowerCase().includes(q)));
      }
      return { total: items.length, items: items.slice(offset, offset + limit) };
    },

    async feedbackStats() {
      const history = await store.history({ now: now() });
      const latest = latestVotes(history.votes);
      const grades = new Map();
      for (const v of latest.values()) {
        if (v.value === 0 && v.grade == null) continue; // Legacy neutral, no rating.
        grades.set(v.key, v.grade ?? (v.value === 1 ? 70 : 10));
      }
      const useful = (await store.digests()).slice(0, 14).map((d) => {
        const research = d.picks.filter((p) => p.section === "research");
        return { digestId: d.id, shown: research.length, rated: research.filter((p) => grades.has(p.key)).length,
          useful: research.filter((p) => grades.get(p.key) >= 70).length };
      });
      return { good: [...grades.values()].filter((g) => g >= 70).length, bad: [...grades.values()].filter((g) => g < 50).length,
        topicRatings: [...latest.values()].filter((v) => isSemanticVote(v.value, v.reasons)).length,
        signed: signedVoteCount(latest), threshold: PREFERENCE_THRESHOLD, useful };
    },

    async pinForTomorrow(digestId, keys) {
      const extras = await store.getValue(DIGEST_EXTRAS(digestId), {}) || {};
      const byKey = new Map((extras.overflow || []).map((o) => [o.key, o]));
      let pinned = 0;
      await wrap(async () => {
        for (const key of keys) {
          const o = byKey.get(key);
          if (!o) throw serviceError("invalid", "This item is not in the displayed overflow.");
          if (await store.pin({ ...o.record, key }, { digestId, at: now(), vec: o.vec || null })) pinned += 1;
        }
      });
      await changed("pin");
      return { pinned };
    },

    async setInterested(key, on) {
      const record = await recordOf(key);
      if (!record || !DEADLINE_SECTIONS.has(record.section)) throw serviceError("invalid", "Only funding and event items can be tracked.");
      await wrap(() => store.setInterested(key, Boolean(on), { at: now() }));
      await changed("interested");
      return { interested: Boolean(on) };
    },

    async setKnown(key, on) {
      const record = await recordOf(key);
      if (!record || !DEADLINE_SECTIONS.has(record.section)) throw serviceError("invalid", "Only funding and event items can be marked known.");
      await wrap(() => store.setKnown(key, Boolean(on), { at: now() }));
      await changed("known");
      return { known: Boolean(on) };
    },

    async trackedDeadlines() {
      const settings = await store.getSettings();
      const today = localDate(now(), tz(settings));
      return ics.trackedViews(await store.trackedItems(), { display: displayFunction(settings, today), today }).map(trackedRow);
    },

    async calendarFile(key) {
      const record = await recordOf(key);
      if (!record || !DEADLINE_SECTIONS.has(record.section)) throw serviceError("invalid", "That item has no date to add to a calendar.");
      const settings = await store.getSettings();
      let file;
      try {
        file = ics.calendarFile({ ...record, key }, displayFunction(settings)(record.metadata, null, record.section), { now: now() });
      } catch (error) {
        throw serviceError("invalid", /no usable date/.test(error.message) ? "This item states no date to add to a calendar." : error.message);
      }
      return { filename: file.filename, blob: new Blob([file.text], { type: "text/calendar" }) };
    },

    async teaNotes(digestId) {
      const deck = await (deps.teaDeck || teaDeck)({ digestId, store, now: now() });
      const notes = Array.isArray(deck) ? deck : deck?.notes;
      return (Array.isArray(notes) ? notes : []).filter((n) => typeof n === "string" && n.trim()).slice(0, 32).map((n) => n.slice(0, 2000));
    },

    async copyForAI(items, { scope = "item", sectionName = "", date = "" } = {}) {
      const cards = [];
      for (const item of items) cards.push({ ...(await cardOf(item)), href: item.url });
      if (scope === "item") return text.itemPromptForAI(cards[0], { href: items[0].url });
      return text.sectionPromptForAI(cards, { section: items[0]?.section, name: sectionName, date }).text || "";
    },

    async copySummary(item) { return text.copySummaryText(await cardOf(item), { href: item.url }); },

    async ris(items) {
      const out = [];
      for (const item of items) {
        const record = await recordOf(item.key);
        if (record) out.push(text.ris(text.zoteroItem(record)));
      }
      return { filename: items.length === 1 ? `dailydigest-${items[0].key}.ris` : "dailydigest.ris", text: out.join(""),
        type: text.RIS_MEDIA_TYPE };
    },

    async exportBackup({ includeCredentials = false } = {}) {
      const backup = await backupModule();
      const out = await backup.exportBackup(store, { includeCredentials, now: now() });
      const blob = new Blob([out.text ?? out.bytes], { type: out.type });
      await setMeta({ lastExportAt: now(), changesSince: 0 });
      return { filename: out.filename, blob };
    },

    async restoreBackup(file) {
      const backup = await backupModule();
      let result;
      try {
        result = await withCopiesPaused(() => backup.restoreBackup(store, file, { now: now(), openDatabase }));
      } catch (error) {
        throw serviceError("invalid", error.message, { cause: error });
      }
      emitReaderEvent("restored", { reason: "backup" });
      const fromOldSite = result.kind === "old-site" ? "Imported the old website’s reading desk. " : "";
      return { summary: fromOldSite + restoreSummary(result.counts), credentialsIncluded: result.credentialsIncluded };
    },

    async protectStorage() {
      const { requestStorageProtection } = await linkedModule();
      const result = await requestStorageProtection(storageManager);
      return { persisted: Boolean(result.granted), message: result.message };
    },

    // {granted, canRequest, atRisk, status, buttonDisabled, showBanner} (linked-backup.storageProtectionState).
    async storageState() {
      const { storageProtectionState } = await linkedModule();
      return storageProtectionState({ navigator: { storage: storageManager }, window: globalThis });
    },

    // ---- Recovery tools ----
    async recoveryExport() {
      const backup = await backupModule();
      const out = await backup.rawRecoveryExport(store, { now: now() });
      return { filename: out.filename, blob: new Blob([out.text], { type: out.type }), message: backup.RECOVERY_DOWNLOADED_MESSAGE };
    },
    async recoveryCopies() { return store.recoveryCopies(); },
    async recoveryCopyExport() {
      const backup = await backupModule();
      const out = await backup.recoveryCopyExport(store, { now: now() });
      return out ? { filename: out.filename, blob: new Blob([out.text], { type: out.type }) } : null;
    },
    async startFresh() {
      await withCopiesPaused(() => store.reset({ now: now() }));
      emitReaderEvent("restored", { reason: "reset" });
      return { summary: "Started a fresh reading desk. The previous one is kept as a recovery copy in this browser." };
    },

    // ---- A copy in your own folder ----
    async linkedBackupState() {
      const lb = await linkedModule();
      const support = lb.linkedBackupSupport(globalThis);
      if (!support.supported) return { support, info: { linked: false }, status: support.status, controls: null };
      const current = await inspectLinked();
      return { support, info: current, status: lb.linkedBackupStatus(current), controls: lb.linkedBackupControls(current, { ready: true, busy: brewing }) };
    },
    async linkBackupFile() {
      const lb = await linkedModule();
      const handle = await (deps.chooseBackupFile || lb.chooseBackupFile)(globalThis);
      await (await linkedReady()).connect(handle);
      return services.linkedBackupState();
    },
    async reconnectBackupFile() { await (await linkedReady()).requestAccess(); return services.linkedBackupState(); },
    async saveLinkedCopy() {
      const lb = await linkedModule();
      const result = await lb.saveLinkedCopy({ store, linked: await linkedReady(), now: now() });
      await setMeta({ lastExportAt: now(), changesSince: 0 });
      return result;
    },
    async setLinkedAutomatic(on) {
      await (await linkedReady()).setAutomatic(Boolean(on));
      const state = await services.linkedBackupState();
      if (on) scheduler.changed();
      else scheduler.cancel();
      return state;
    },
    async restoreLinkedCopy() {
      const lb = await linkedModule();
      const result = await withCopiesPaused(() => lb.restoreLinkedCopy({ store, linked: linked, now: now(), openDatabase }));
      emitReaderEvent("restored", { reason: "linked-backup" });
      return { summary: restoreSummary(result.counts) };
    },
    async forgetBackupFile() { scheduler?.cancel(); await (await linkedReady()).disconnect(); return services.linkedBackupState(); },

    async findOldSite() {
      const old = await findOld();
      return { found: Boolean(old), needsReplace: Boolean(old) && await hasOwnData() };
    },

    async importOldSite({ replace = false } = {}) {
      const old = await findOld();
      if (!old) throw serviceError("invalid", "No reading desk from the earlier website was found in this browser.");
      const { importOldSnapshot } = await importModule();
      let report;
      try {
        report = await withCopiesPaused(() => importOldSnapshot(store, old.payload, { openDatabase, replace, now: now() }));
      } catch (error) {
        if (error.code === "reader-not-empty") throw serviceError("invalid", error.message, { code: error.code });
        throw serviceError("invalid", `The earlier reading desk could not be brought over: ${error.message}`, { cause: error });
      }
      await setMeta({ firstOpenAt: now() });
      emitReaderEvent("restored", { reason: "old-site" });
      const c = report.counts || {};
      return { summary: `Brought over ${c.votes || 0} ratings, ${c.saved || 0} saved papers and ${c.digests || 0} digests.`
        + (report.warnings?.length ? ` ${report.warnings.join(" ")}` : ""), report };
    },

    async companionStatus() {
      const m = await meta();
      return { connected: Boolean(m.desktop?.endpoint && (await store.getSecrets())[DESKTOP_TOKEN_SECRET]), address: m.desktop?.endpoint || null, capabilities: m.desktop?.capabilities || {} };
    },

    async companionConnect({ address, key }) {
      const link = parseConnectLink(`connect=${encodeURIComponent(address || "")}&key=${encodeURIComponent(key || "")}`);
      if (!link) throw serviceError("invalid", "This desktop-app link is not valid. Open it again from the desktop app.");
      const health = await desktopCall(fetchImpl, link, "/health");
      if (health.ok !== true) throw serviceError("unavailable", "The desktop app did not confirm it is ready.");
      await store.setSecret(DESKTOP_TOKEN_SECRET, link.token);
      await setMeta({ desktop: { endpoint: link.endpoint, capabilities: health.capabilities || {} } });
      return { connected: true, capabilities: health.capabilities || {} };
    },

    async companionPush() {
      const m = await meta();
      const token = (await store.getSecrets())[DESKTOP_TOKEN_SECRET];
      if (!m.desktop?.endpoint || !token) throw serviceError("unavailable", "Connect the desktop app first (More, then Desktop app).");
      const backup = await backupModule();
      const { snapshot, report } = await backup.exportForApp(store, { createDatabase });
      if (report.tooLarge) throw serviceError("invalid", "This reading desk is larger than the desktop app accepts in one transfer. Download a backup instead.");
      await desktopCall(fetchImpl, { endpoint: m.desktop.endpoint, token }, "/state", { method: "PUT",
        body: backup.appStateRequestBody(snapshot), timeout: 180000 });
      return { summary: "Sent. The desktop app is restarting with this reading desk." };
    },

    async companionDisconnect() {
      await store.setSecret(DESKTOP_TOKEN_SECRET, null);
      await setMeta({ desktop: null });
      return { connected: false };
    },

    async getPrefs() { return { theme: "", display: "comfortable", ...(await store.getUiPrefs()) }; },
    async setPrefs(partial) {
      const next = { ...(await store.getUiPrefs()), ...partial };
      await store.setUiPrefs(next);
      return next;
    },
    async markReleaseSeen(version) { await setMeta({ releaseSeen: version }); },
    async markBackupReminder() { await setMeta({ laterAt: now() }); },
  };
  return services;
}

