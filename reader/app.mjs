// DailyDigest reader: the plain-JS reading desk. One document, hash routes,
// no framework and no build step. Every page reuses the old site's markup and
// classes (templates/*.html.j2 via reader/style.css) and its wording; data
// comes only through reader/services.mjs.
//
// Routes: #/ (today's digest, or the latest one), #/digest/<YYYY-MM-DD>,
// #/saved?q=&page=, #/settings, #/brew?mode=&start=<token>, #/study,
// #/welcome (first visit). Digest filters live in the query: q, topic,
// source, status (as the old page kept them in its URL).

// ============================================================================
// Pure helpers (exported for reader/app.test.mjs)
// ============================================================================

export { backupReminderDue, parseConnectLink } from "./services.mjs";
import { parseInterests, portableExport } from "./portable.mjs";
export { portableExport };
import { DEADLINE_KEEP } from "./select.mjs";
import { parseConnectLink, DESKTOP_METHODS } from "./services.mjs";
import { guardReaderRelease, needsIsolationReload, registerReaderSW, bindUpdateNotice, createInstallPrompt } from "./pwa.mjs";

export const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Only http(s) links reach an href (the old page turned anything else into "#").
export const safeUrl = (url) => (/^https?:\/\//i.test(String(url || "")) ? String(url) : "#");

export const SECTION_META = [
  ["research", "Research"], ["opportunities", "Funding & Opportunities"], ["events", "Events & Calls"],
  ["industry", "Industry"], ["ai", "AI Tools & Methods"], ["regulatory", "Clinical & Regulatory"], ["world", "World"],
];
const SECTION_TITLE = new Map(SECTION_META);
export const sectionTitle = (key) => SECTION_TITLE.get(key) || String(key).replace(/^\w/, (c) => c.toUpperCase());

export const GRADES = [
  { grade: 100, label: "Must read", cls: "must" },
  { grade: 70, label: "Relevant", cls: "good" },
  { grade: 40, label: "Hmmm", cls: "neutral", title: "Lower relevance; teaches a negative preference" },
  { grade: 10, label: "Not for me", cls: "bad" },
];
export const gradeLabel = (grade) => GRADES.find((g) => g.grade === Number(grade))?.label || "";
export const REASONS = [
  { key: "off_topic", label: "Off topic" },
  { key: "too_contextual", label: "Background only", title: "Related background, but not the work I need" },
  { key: "too_technical", label: "Too technical" },
  { key: "already_known", label: "Not new to me", title: "I already know this work; it does not mean the topic is unwanted" },
];
export const MORE_REASONS = [
  { key: "low_quality", label: "Low quality" }, { key: "low_impact", label: "Low impact" },
  { key: "promotional", label: "Too promotional" }, { key: "access_friction", label: "Hard to access" },
  { key: "duplicate", label: "Duplicate" }, { key: "not_urgent", label: "Not urgent" },
];
export const canHaveReasons = (grade) => grade === 40 || grade === 10;

export const MODES = [
  { value: "full", label: "Full", hint: "Every qualified pick", icon: "☀️", voice: "Browse every qualified pick.", count: "All qualified picks" },
  { value: "usual", label: "Standard", hint: "Up to 15 best picks", icon: "🍵", voice: "A regular daily selection.", count: "Up to 15 best matches" },
  { value: "minimal", label: "Short", hint: "5 research picks + 1 from each other section", icon: "🌙", voice: "Read the essentials.", count: "5 research picks + 1 per other section" },
];

export function readingModes(sections = {}) {
  if (!sections.opportunities?.on && !sections.events?.on) return MODES;
  return MODES.map(mode => {
    const keep = DEADLINE_KEEP[mode.value];
    if (!keep) return mode;
    const reading = mode.value === "usual" ? "Up to 15 picks" : "5 papers + 1 per news section";
    const hint = reading + " + up to " + keep + " deadlines";
    return { ...mode, hint, count: hint };
  });
}


// Greeting (templates/_greeting.js.j2): time of day, then reading habits.
export function greetingPhrase({ hour, activeMs = 0, returnGap = 0, todayVisits = 1 }) {
  let phrase = hour < 5 ? "You’re up early" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  if (activeMs >= 25 * 60000) phrase = "Time for another cup";
  else if (activeMs >= 10 * 60000) phrase = "Enjoying the deep dive";
  else if (returnGap >= 7 * 86400000) phrase = "Lovely to see you again";
  else if (todayVisits >= 3) phrase = todayVisits % 2 ? "Back for another discovery" : "Good to see you again";
  return phrase;
}

// One visit per 30 minutes or new day (same rules and storage key as before).
export function recordVisit(history, now) {
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  const h = { ...(history && typeof history === "object" ? history : {}) };
  const gap = Math.max(0, now - (Number(h.lastSeen) || now));
  if (!h.lastSeen || gap >= 30 * 60000 || h.day !== day(now)) {
    h.todayVisits = h.day === day(now) ? (Number(h.todayVisits) || 0) + 1 : 1;
    h.activeMs = 0; h.returnGap = gap;
  }
  h.day = day(now); h.lastSeen = now;
  return h;
}

// Ratings on one card are serialized; only the latest intent changes what the
// card shows, and a failure puts back the last confirmed grade
// (templates/_rating_queue.js.j2).
export function createRatingQueue({ initial, send, select, success, failure, busy = () => {}, pending = new Set() }) {
  let confirmed = initial, revision = 0, inFlight = 0, chain = Promise.resolve();
  return (grade) => {
    const version = ++revision;
    inFlight++; select(grade); busy(true);
    const operation = chain.then(() => send(grade));
    chain = operation.catch(() => {});
    const finished = operation.then((result) => {
      confirmed = grade;
      if (version === revision) success(result, grade);
    }).catch((error) => {
      if (version === revision) { select(confirmed); failure(error); }
    }).finally(() => { pending.delete(finished); inFlight--; if (!inFlight) busy(false); });
    pending.add(finished);
    return finished;
  };
}

// Hash routes.
export function parseRoute(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  const [path, query = ""] = raw.split("?");
  const params = Object.fromEntries(new URLSearchParams(query));
  const parts = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!parts.length) return { page: "digest", id: null, params };
  if (parts[0] === "digest" && /^\d{4}-\d{2}-\d{2}$/.test(parts[1] || "")) return { page: "digest", id: parts[1], params };
  if (["saved", "settings", "brew", "study", "welcome"].includes(parts[0])) return { page: parts[0], params };
  return { page: "missing", params };
}
export function routeHash(page, { id, params } = {}) {
  const path = page === "digest" ? (id ? `/digest/${id}` : "/") : `/${page}`;
  const query = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== "" && v != null)).toString();
  return `#${path}${query ? `?${query}` : ""}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "Dec 14", with the year when it differs from today's.
export function dateLabel(iso, todayIso) {
  if (!iso) return "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const label = `${MONTHS[m - 1]} ${d}`;
  return todayIso && todayIso.slice(0, 4) !== String(y) ? `${label}, ${y}` : label;
}
export const digestOptionLabel = (id, todayId) => `${dateLabel(id, todayId)}${id === todayId ? " · Today" : ""}`;

export function localToday(now = Date.now(), timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || undefined, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(now));
}

// DOI queries in bare, doi:, doi.org or dx.doi.org form, URL-encoded, with
// trailing punctuation stripped (the old digest search).
export function doiFromQuery(query) {
  let q = String(query || "").trim();
  try { q = decodeURIComponent(q); } catch { /* keep as typed */ }
  q = q.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").replace(/[.,;)\]]+$/, "");
  return /^10\.\d{4,9}\/\S+$/.test(q) ? q.toLowerCase() : null;
}

const PUBLISHED = new Set(["published_journal", "published_database"]);
const PREPRINTS = new Set(["arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"]);
// A pick may match an interest semantically without quoting it on the card.
const primaryTopic = item => item.interest || item.topic || "";

export function itemMatches(item, { q = "", topic = "", source = "", status = "" } = {}, { doneKeys = new Set() } = {}) {
  if (q) {
    const doi = doiFromQuery(q);
    if (doi) { if (String(item.doi || "").toLowerCase() !== doi) return false; } else {
      const hay = [item.title, item.venue, item.authors, item.abstract, item.topic, item.summary?.keyFinding,
        item.summary?.whyRead, item.summary?.caveat, item.doi].join(" ").toLowerCase();
      if (!q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false;
    }
  }
  if (topic && primaryTopic(item) !== topic) return false;
  const sources = source ? source.split(",") : [];
  if (sources.length && !sources.some((s) => (s === "published" && PUBLISHED.has(item.sourceBucket))
    || (s === "preprints" && PREPRINTS.has(item.sourceBucket)) || (s === "ai-cs" && item.sourceBucket === "arxiv_cs"))) return false;
  const statuses = status ? status.split(",") : [];
  if (statuses.includes("priority") && !item.topPick) return false;
  // A card stays in Unrated after it is rated until Done rating is pressed.
  if (statuses.includes("unreviewed") && item.grade != null && doneKeys.has(item.key)) return false;
  return true;
}

// ---- Topic priorities (setup.html.j2 percentages/commitPriority) ----------
export function percentages(weights, total = 100) {
  const count = weights.length;
  if (!count) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return percentages(weights.map(() => 1), total);
  const raw = weights.map((w) => total * w / sum);
  const allocated = raw.map((w) => Math.max(1, Math.floor(w)));
  let difference = total - allocated.reduce((a, b) => a + b, 0);
  const order = raw.map((w, index) => ({ index, fraction: w - allocated[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (let i = 0; difference > 0; i++, difference--) allocated[order[i % count].index]++;
  while (difference < 0) {
    const index = allocated.map((w, i) => ({ i, excess: w - raw[i] })).filter((r) => allocated[r.i] > 1)
      .sort((a, b) => b.excess - a.excess || a.i - b.i)[0].i;
    allocated[index]--; difference++;
  }
  return allocated;
}
// Commit one topic's percentage; the others share the rest in proportion.
export function commitPriority(weights, index, value) {
  const others = weights.filter((_, i) => i !== index);
  if (!Number.isInteger(value) || value < 1 || value > 100 - others.length || (!others.length && value !== 100)) return null;
  const rest = others.length ? percentages(others.map((w) => Math.max(1, Number(w) || 1)), 100 - value) : [];
  let k = 0;
  return weights.map((_, i) => (i === index ? value : rest[k++]));
}
// Adding a topic: even shares until priorities were edited, else in proportion
// with the new topic at 1 ([90, 10] -> [89, 10, 1]).
export function weightsAfterAdd(weights, edited) {
  return edited ? percentages([...weights.map((w) => Math.max(0, Number(w) || 0)), 1]) : percentages([...weights, 0].map(() => 1));
}
export function priorityTotal(weights) {
  const sum = weights.reduce((t, w) => t + Number(w || 0), 0);
  const individuallyValid = weights.every((w) => Number.isInteger(Number(w)) && Number(w) >= 1 && Number(w) <= 101 - weights.length);
  const valid = sum === 100 && individuallyValid;
  const reminder = sum < 100 ? ` · ${100 - sum}% left to assign` : sum > 100 ? ` · ${sum - 100}% over` : " · use whole percentages";
  return { sum, valid, individuallyValid, text: valid ? "" : `Total: ${sum}%${reminder}` };
}

// The startup topic draft: up to ten lines of at most 160 characters, no "|".
export function parseTopicDraft(text) {
  const topics = String(text || "").split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  const ok = topics.length <= 10 && topics.every((t) => t.length <= 160 && !t.includes("|"));
  return { ok, topics };
}

export const EXAMPLES = {
  biomolecular: ["DNA nanotechnology", "RNA nanotechnology", "nucleic acid delivery", "mRNA therapeutics", "gene therapy",
    "protein engineering", "protein structure prediction", "colloidal self-assembly", "superlattice materials",
    "machine learning for biomolecular design"],
  engineering: ["Battery materials", "Polymer recycling", "Additive manufacturing", "Thermal energy storage"],
  chemistry: ["Asymmetric catalysis", "Organocatalysis", "Photoredox catalysis", "Reaction mechanism prediction"],
  ecology: ["Biodiversity monitoring", "Ecosystem restoration", "Climate adaptation", "Environmental DNA"],
  astronomy: ["Exoplanet atmospheres", "Galaxy formation", "Gravitational waves", "Cosmological simulations"],
};

// "Today’s source mix": the six largest sources.
export function sourceMix(items) {
  const counts = new Map();
  for (const it of items) counts.set(it.venue, (counts.get(it.venue) || 0) + 1);
  const total = items.length || 1;
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)
    .map(([source, n]) => ({ source, n, pct: (100 * n / total).toFixed(1) }));
}

export function usefulnessLine(items) {
  const research = items.filter((it) => it.section === "research");
  const rated = research.filter((it) => it.grade != null);
  const useful = rated.filter((it) => it.grade >= 70).length;
  return rated.length ? `${useful} useful of ${rated.length} rated picks in this digest · ${research.length - rated.length} unrated.` : "";
}

export function learningMessage({ signed, topicRatings, threshold }) {
  if (!signed) return "Rate a paper to help shape future digests.";
  const head = `${signed} rating${signed === 1 ? "" : "s"} recorded.`;
  if (topicRatings === 0) return `${head} Rate a paper for topic fit to teach a preference.`;
  if (signed >= threshold) return `${head} Preference ranking is active. New ratings apply to your next brew.`;
  const more = threshold - signed;
  const learning = topicRatings >= 2 ? ` Your next brew will use ${topicRatings} topic ratings.` : "";
  return `${head}${learning} ${more} more rating${more === 1 ? " is" : "s are"} needed for preference ranking.`;
}

// ============================================================================
// Rendering (strings; every value goes through esc())
// ============================================================================

function feedbackControls(item, label) {
  const g = item.grade;
  const reasons = new Set(item.reasons || []);
  const chip = (r) => `<button class="reason-chip${reasons.has(r.key) ? " active" : ""}" data-reason="${r.key}" type="button"${r.title ? ` title="${esc(r.title)}"` : ""} aria-pressed="${reasons.has(r.key)}">${esc(r.label)}</button>`;
  const moreOpen = MORE_REASONS.some((r) => reasons.has(r.key));
  const notes = (item.versionNotes || []).map((n) => `<p class="version-rating-note">You rated the <cite>${esc(n.venue)}</cite> version: ${esc(n.gradeLabel)}</p>`).join("");
  return `<div class="vote-title">Relevance to you</div>${notes}
    <div class="vote-row" role="group" aria-label="Rate relevance of ${esc(label)}">
      ${GRADES.map((x) => `<button class="vote-btn ${x.cls}${g === x.grade ? " active" : ""}" data-grade="${x.grade}" type="button"${x.title ? ` title="${esc(x.title)}"` : ""} aria-pressed="${g === x.grade}"><span class="vote-label">${x.label}</span></button>`).join("")}
    </div>
    <p class="rating-help">Hmmm and Not for me lower future recommendations. Reasons help distinguish topic fit from difficulty or access.</p>
    <div class="reason-block"${canHaveReasons(g) ? "" : " hidden"}>
      <div class="reason-prompt">Why? (optional)</div>
      <div class="reason-chip-row" role="group" aria-label="Feedback reason for ${esc(label)}">${REASONS.map(chip).join("")}</div>
      <details class="more-reasons"${moreOpen ? " open" : ""}><summary class="reason-prompt">More reasons</summary>
        <div class="reason-chip-row" role="group" aria-label="Other feedback reasons for ${esc(label)}">${MORE_REASONS.map(chip).join("")}</div>
      </details>
    </div>
    <div class="feedback-actions">
      <button class="btn clear-rating" type="button"${g == null ? " hidden" : ""}>Clear rating</button>
      <button class="btn feedback-done" type="button" hidden title="Finish this rating; the Unrated view then hides the item">Done rating</button>
    </div>`;
}

const summaryField = (label, text, extra = "") => (text
  ? `<div class="summary-field${extra}" data-summary-label="${esc(label)}"><div class="summary-label">${esc(label)}</div><div class="summary-text">${esc(text)}</div></div>` : "");

function bookmarkButton(item) {
  return item.saved
    ? `<button class="bookmark-btn active" type="button" aria-pressed="true" aria-label="Remove from saved items"><span class="bookmark-icon" aria-hidden="true">★</span><span class="bookmark-label">Saved</span></button>`
    : `<button class="bookmark-btn" type="button" aria-pressed="false" aria-label="Save for later"><span class="bookmark-icon" aria-hidden="true">☆</span><span class="bookmark-label">Save</span></button>`;
}

// ---- Funding and events (digest_web.html.j2, saved.html.j2, _countdown.js.j2) ----
// Countdowns use the reader's date at viewing time, so a cached page never goes stale.
export function daysUntil(iso, now = new Date()) {
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const [year, month, day] = String(iso || "").split("-").map(Number);
  return Math.round((Date.UTC(year, month - 1, day) - todayUtc) / 864e5);
}
export const countdownText = (days) => " · " + (days < 0 ? "passed" : days === 0 ? "today" : days === 1 ? "tomorrow"
  : days < 14 ? `in ${days} days` : days < 70 ? `in ${Math.round(days / 7)} weeks` : `in ${Math.round(days / 30.44)} months`);
// Highlighted from two weeks before the date.
export const countdownSoon = (days) => days >= 0 && days <= 14;
function paintCountdowns(root) {
  for (const node of $$(".deadline-countdown[data-deadline]", root)) {
    const days = daysUntil(node.dataset.deadline);
    if (!Number.isFinite(days)) continue;
    node.textContent = countdownText(days);
    node.closest(".opportunity-deadline, .coming-deadlines li")?.toggleAttribute("data-deadline-soon", countdownSoon(days));
    const row = node.closest(".tracked-row");
    if (row) { row.toggleAttribute("data-deadline-soon", countdownSoon(days)); row.toggleAttribute("data-deadline-passed", days < 0); }
  }
}

// The facts block of a funding, call or event card. Unknown eligibility reads
// "check the official call/page"; only an affirmative assessment says eligible.
export function opportunityFacts(item) {
  const o = item.opportunity;
  if (!o) return "";
  const isEvent = o.kind === "event";
  const deadlineTime = (iso, label) => `<time datetime="${esc(iso)}">${esc(label)}</time><span class="deadline-countdown" data-deadline="${esc(iso)}"></span>`;
  const dates = o.eventDeadlines ?? (o.deadlineIso ? [{ name: "Deadline", iso: o.deadlineIso, label: o.deadlineLabel }] : []);
  const word = isEvent ? "page" : "call";
  const head = isEvent
    ? `<p class="opportunity-key"><span class="opportunity-fact"><span class="fact-label">Date:</span> ${esc(o.eventDatesLabel || "Not stated")}</span> · <span class="opportunity-fact opportunity-where"><span class="fact-label">Where:</span> ${esc(o.location)}${o.format ? ` · ${esc(o.format)}` : ""}</span></p>`
      + dates.map(d => `<p class="opportunity-deadline"><span class="fact-label">${esc(d.name)}:</span> ${deadlineTime(d.iso, d.label)}</p>`).join("")
    : `<p class="opportunity-key opportunity-deadline">${o.deadlineIso ? `<span class="fact-label">Closes:</span> ${deadlineTime(o.deadlineIso, o.deadlineLabel)}` : esc(o.deadlineLabel)}</p>`
      + `<p class="opportunity-line"><span class="opportunity-fact"><span class="fact-label">Amount:</span> ${esc(o.amount)}</span>${["Open", "Recurring", "Unknown"].includes(o.status) ? "" : ` · <span class="opportunity-status">${esc(o.status)}</span>`}</p>`;
  const eligible = o.eligibility === "Potentially eligible";
  return `<div class="opportunity-facts" data-opportunity-kind="${isEvent ? "event" : o.kind === "call" ? "call" : "funding"}">${head}`
    + `<p class="opportunity-eligibility"${eligible ? "" : " data-needs-verification"}><span class="fact-label">Eligibility:</span> ${eligible ? "Potentially eligible" : `check the official ${word}`}${o.eligibilityNote ? ` · <span class="opportunity-note">${esc(o.eligibilityNote)}</span>` : ""}</p>`
    + `<p class="opportunity-links"><a href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener">Official ${word}</a> <button class="add-calendar" type="button" data-calendar>Add to calendar</button> <span class="opportunity-note">${esc(o.official)}</span></p></div>`;
}
const INTERESTED_ARIA = { true: "Interested: stop tracking this deadline", false: "Interested: track this deadline" };
function interestedButton(item) {
  const t = item.opportunity.tracked, on = Boolean(item.interested);
  return `<button class="interested-btn${on ? " active" : ""}" type="button" aria-pressed="${on}" aria-label="${INTERESTED_ARIA[on]}" title="Track this deadline in Coming deadlines" data-track-date="${esc(t.iso)}" data-track-label="${esc(t.label)}" data-track-word="${esc(t.word)}" data-track-kind="${esc(t.kind)}"><span class="interested-icon" aria-hidden="true">${on ? "⚑" : "⚐"}</span><span class="interested-label">Interested</span></button>`;
}
// Funding calls stay open for weeks, so only the reader's own "I know this" retires one.
const KNOWN_ARIA = { true: "Show this again in future digests", false: "Mark as known so it stops appearing" };
function knownButton(item) {
  const on = Boolean(item.known);
  return `<button class="bookmark-btn known-btn${on ? " active" : ""}" type="button" aria-pressed="${on}" aria-label="${KNOWN_ARIA[on]}"><span class="known-icon" aria-hidden="true">${on ? "✓" : "⊘"}</span><span class="known-label">${on ? "Known" : "Mark known"}</span></button>`;
}
const DEADLINE_SECTIONS = new Set(["opportunities", "events"]);

// Coming deadlines (web._tracked_deadlines): upcoming dates of Interested items.
export function comingDeadlines(tracked, todayIso, onPage = new Set(), limit = 6) {
  const upcoming = (tracked || []).filter((r) => r.dateIso && r.dateIso >= todayIso);
  return { rows: upcoming.slice(0, limit).map((r) => ({ ...r, onPage: onPage.has(r.key) })),
    more: Math.max(0, upcoming.length - limit), total: (tracked || []).length };
}
function comingRow(r) {
  const link = r.onPage ? `href="#item-${esc(r.key)}" data-open-item="item-${esc(r.key)}"` : `href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener"`;
  return `<li data-tracked-id="${esc(r.key)}" data-date="${esc(r.dateIso)}"><a ${link}><span class="coming-date"><span class="coming-word">${esc(r.dateWord)}</span> <time datetime="${esc(r.dateIso)}">${esc(r.dateLabel)}</time><span class="deadline-countdown" data-deadline="${esc(r.dateIso)}"></span></span><span class="coming-title">${esc(r.title)}</span><span class="coming-kind">${esc(r.kind)}</span></a></li>`;
}
export function renderComingDeadlines(coming) {
  return `<aside class="coming-deadlines" id="coming-deadlines" aria-labelledby="coming-deadlines-title"${coming.rows.length ? "" : " hidden"}><div class="coming-deadlines-head"><h2 class="coming-deadlines-title" id="coming-deadlines-title">Coming deadlines</h2><a class="coming-manage" href="#/saved?show=tracked">All tracked${coming.more ? ` · ${coming.more} more` : ""}</a></div><ul id="coming-deadlines-list">${coming.rows.map(comingRow).join("")}</ul></aside>`;
}
// The Saved page's "Tracked deadlines": every Interested item, soonest first.
export function renderTracked(rows) {
  if (!rows?.length) return "";
  return `<section class="tracked-deadlines" id="tracked" aria-labelledby="tracked-title" tabindex="-1"><h2 id="tracked-title">Tracked deadlines</h2><p class="archive-meta">Items you marked Interested. Dates and eligibility come from the listing; confirm them on the official page.</p><ul class="tracked-list">${rows.map((r) => {
    const event = r.kind === "Event";
    const when = r.dateIso ? `<span class="coming-word">${esc(r.dateWord)}</span> <time datetime="${esc(r.dateIso)}">${esc(r.dateLabel)}</time><span class="deadline-countdown" data-deadline="${esc(r.dateIso)}"></span>` : esc(r.dateLabel);
    const facts = `${esc(r.kind)} · <span class="venue">${esc(r.source)}</span>${event && r.eventDatesLabel ? ` · ${esc(r.eventDatesLabel)}` : ""}${event && r.location ? ` · ${esc(r.location)}` : ""}${!event && r.amount ? ` · ${esc(r.amount)}` : ""}`;
    const eligibility = `Eligibility: ${r.eligibility === "Potentially eligible" ? "Potentially eligible" : `check the official ${event ? "page" : "call"}`}${r.eligibilityNote ? ` · ${esc(r.eligibilityNote)}` : ""}`;
    return `<li class="tracked-row" data-item-id="${esc(r.key)}" data-tracked="true"><div class="tracked-when">${when}</div><div class="tracked-body"><a class="tracked-title" href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">${esc(r.title)}</a><div class="saved-meta">${facts}</div><div class="saved-meta">${eligibility} · <button class="add-calendar" type="button" data-calendar>Add to calendar</button></div></div><button class="btn untrack-btn" type="button" aria-pressed="true" aria-label="Stop tracking ${esc(r.title)}">Stop tracking</button></li>`;
  }).join("")}</ul></section>`;
}
// Today's digest names an enabled funding or events section that had nothing qualified.
// Any digest names one whose sources all failed.
export function emptyDeadlineSections({ digest, profile, todayId }) {
  if (!digest) return [];
  const shown = new Set((digest.items || []).map((it) => it.section));
  return ["opportunities", "events"].filter((k) => !shown.has(k)
    && (digest.failedDeadlineSections?.includes(k) || (digest.id === todayId && profile?.sections?.[k]?.on)));
}
const FAILED_SECTION_NOTES = {
  opportunities: "Funding sources could not be reached during this brew, so calls may be missing. Your papers are not affected. Brew again later to check for calls.",
  events: "Event sources could not be reached during this brew, so events may be missing. Your papers are not affected. Brew again later to check for events.",
};
export const failedSectionNote = (key, digest) => (digest?.failedDeadlineSections?.includes(key)
  ? `<div class="empty-section-note" role="note">${FAILED_SECTION_NOTES[key]}</div>` : "");
const EMPTY_SECTION_NOTES = {
  opportunities: "No qualified new funding calls were selected in this brew. Calls that do not pass the topic, deadline, official-source, and eligibility checks remain excluded.",
  events: "No qualified new events were selected in this brew. Events that do not pass the topic, date, official-source, and eligibility checks remain excluded.",
};
function sectionToggle(title, count) {
  return `<summary class="section-toggle"><span class="section-heading"><span class="section-mark" aria-hidden="true"></span>${esc(title)}</span><span class="section-toggle-side"><span class="section-count">${count}</span><span class="section-chevron" aria-hidden="true">⌄</span></span></summary>`;
}
export function renderEmptySection(key, digest = null) {
  const failed = failedSectionNote(key, digest);
  if (failed) return `<details class="section-block empty-section" data-section="${key}" open>${sectionToggle(sectionTitle(key), "Unavailable")}${failed}</details>`;
  return `<details class="section-block empty-section" data-section="${key}">${sectionToggle(sectionTitle(key), 0)}<div class="empty-section-note">${EMPTY_SECTION_NOTES[key]}</div></details>`;
}
// The brew's ingest step names enabled deadline sections with no records today (run.html.j2).
export function emptyDeadlineNote(sections = []) {
  const names = (sections || []).filter((x) => x === "opportunities" || x === "events").map((x) => (x === "opportunities" ? "funding" : x));
  return names.length ? ` No qualifying ${names.join(" or ")} records today.` : "";
}

// ---- Pip / tea break (_pip.html.j2; the controller is reader/pip.mjs) ----
export function pipMarkup(note) {
  const text = String(note || "");
  return `<section class="tea-break" id="tea-break" data-note-kind="${text.startsWith("Lab joke") ? "joke" : "fact"}" aria-label="Pip">
    <div class="pip-stage">
      <button class="tea-leaf-drop" id="tea-another" type="button" aria-label="Drop a tea leaf into Pip’s cup for another science fact or joke" title="Drop a tea leaf into Pip’s cup">
        <span class="tea-leaf-shape" aria-hidden="true"></span>
      </button>
      <div class="tea-pet" id="tea-pet" role="button" tabindex="0" aria-label="Pip. Select for a fact or joke; drag or use arrow keys to move." aria-expanded="false" aria-controls="pip-dialog" aria-describedby="pip-move-help">
        <span class="pet-steam one"></span><span class="pet-steam two"></span>
        <span class="pet-cup" aria-hidden="true">
          <span class="pet-rim"><span class="pet-ripple"></span></span>
          <span class="pet-eye left"></span><span class="pet-eye right"></span>
          <span class="pet-cheek left"></span><span class="pet-cheek right"></span><span class="pet-mouth"></span>
        </span>
        <span class="pet-saucer"></span>
      </div>
      <span class="tea-leaf-count" aria-label="Tea leaves given to Pip"><span id="tea-leaf-count">0</span>/10</span>
    </div>
    <span class="sr-only" id="pip-move-help">Enter opens a fact or joke. Arrow keys move Pip, Home resets the position, and Escape closes the note.</span>
    <div class="tea-dialog" id="pip-dialog">
      <span class="tea-break-copy" id="tea-note-text" aria-live="polite">${esc(text)}</span>
    </div>
  </section>`;
}
// Mounts the day's Pip in #pip-slot (digest, saved and settings pages); no notes, no Pip.
async function addPip(digestId) {
  const slot = $("#pip-slot");
  if (!slot) return;
  let notes = [];
  try { notes = await app.services.teaNotes(digestId); } catch { notes = []; }
  if (!slot.isConnected || !notes.length) { syncPipToggle(); return; }
  try {
    const { mountPip } = await import("./pip.mjs");
    if (!slot.isConnected) return;
    slot.innerHTML = pipMarkup(notes[0]);
    app.unmountPip?.();
    app.unmountPip = mountPip(slot, { digestId, notes });
  } catch { slot.innerHTML = ""; }
  syncPipToggle();
}
function syncPipToggle() {
  const button = $("#pip-toggle");
  if (button) button.hidden = !document.querySelector(".tea-break");
}

// Highlighted text (web: finding_segments / abstract_segments): matches in <mark>.
const marked = (segments, text, cls) => (segments?.length
  ? segments.map((seg) => (seg.match ? `<mark class="${cls}">${esc(seg.text)}</mark>` : esc(seg.text))).join("") : esc(text));

// _version_links.html.j2: other versions of the work, and an indexed open copy.
function versionLinks(item) {
  const links = item.versionLinks || [];
  const list = links.length ? `<ul class="version-links" aria-label="Other versions of ${esc(item.title)}">${links.map((l) =>
    `<li><span class="version-lead">${esc(l.lead)}${l.venue ? ` <cite class="version-venue">${esc(l.venue)}</cite>` : ""}</span>${l.status ? ` · <strong class="version-status">${esc(l.status)}</strong>` : ""}${l.href ? ` · <a href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${esc(l.linkText)}</a>` : ""}</li>`).join("")}</ul>` : "";
  const copy = item.openCopy ? `<p class="version-links"><a class="open-copy-link" href="${esc(item.openCopy.url)}" target="_blank" rel="noopener noreferrer">${esc(item.openCopy.label)}</a></p>` : "";
  return list + copy;
}

// _article_figure.html.j2: loaded only when opened, without a referrer.
function articleFigure(item) {
  const f = item.figure;
  if (!f) return "";
  return `<details class="article-figure" data-figure-kind="${esc(f.kind)}">
  <summary><span class="figure-label">${esc(f.label)}</span> · <span class="figure-hint figure-show">show image</span><span class="figure-hint figure-hide">hide image</span></summary>
  <p class="figure-hint">Showing it loads the image from the publisher’s host, without a referrer. Images never affect ranking.</p>
  <figure>
    <a class="figure-link" href="${esc(f.url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Open ${esc(f.label.toLowerCase())} full size for ${esc(item.title)}">
      <img data-src="${esc(f.url)}" alt="${esc(f.alt || f.label)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" crossorigin="anonymous">
    </a>
    <figcaption>${esc(f.label)} supplied in the ${esc(item.venue || "publisher")} feed · <a class="figure-full" href="${esc(f.url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open full size</a> · <a href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">Article and image credit</a>.
      <span class="figure-unavailable" role="status" hidden>The image host did not allow an embedded preview. <button type="button" class="figure-retry">Retry image</button> or <a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">open it directly</a>.</span></figcaption>
  </figure>
</details>`;
}

function shortAuthors(authors) {
  const names = String(authors || "").split(/;\s*/).filter(Boolean);
  return names.length > 2 ? `${names[0]} et al.` : names.join(" and ");
}

export function renderItem(item, { todayId } = {}) {
  const research = item.section === "research";
  const date = item.publishedAt ? item.publishedAt.slice(0, 10) : "";
  const byline = item.byline || shortAuthors(item.authors);
  const s = item.summary || {};
  const typeLabel = item.typeLabel ? `<span class="type-label">${esc(item.typeLabel)}</span>` : "";
  const pub = item.publicationLabel && item.publicationLabel !== "Publication" ? `<span class="publication-label">${esc(item.publicationLabel)}</span>` : "";
  const uncertain = !item.abstract;
  const supported = Boolean(item.matchTerm);
  // The kicker names the interest whose words the text contains, else the best match.
  const termsFound = item.topicSupport?.status === "text_supported";
  const kickerTopic = termsFound && item.topicSupport.topic ? item.topicSupport.topic : item.topic;
  const topicLine = item.topic ? `<p class="match-topic${uncertain || !supported ? " topic-support" : ""}"${uncertain ? " data-reading-uncertainty" : ""}><strong>${esc(kickerTopic)}</strong>${uncertain ? " · Title only; fit needs checking" : ""}</p>` : "";
  const kicker = topicLine || pub ? `<div class="item-kicker">${topicLine}${pub}</div>` : "";
  const finding = item.findingLabel || "Key finding";
  const lead = s.keyFinding
    ? `<div class="summary-primary" aria-label="${esc(finding)} for ${esc(item.label)}"><div class="summary-label">${esc(finding)}</div><div class="summary-text">${marked(item.findingSegments, s.keyFinding, "finding-term")}</div></div>
       ${s.whyRead ? `<div class="summary-field reading-context-field" data-summary-label="Why read"><div class="summary-label">Why read</div><div class="summary-text">${esc(s.whyRead)}</div></div>` : ""}`
    : item.plainSummary ? `<div class="summary">${marked(item.findingSegments, item.plainSummary, "finding-term")}</div>` : "";
  const commentaries = item.relatedCommentaries?.length ? `<ul class="related-commentaries" aria-label="Commentary on ${esc(item.title)}">${item.relatedCommentaries.map((c) =>
    `<li><span class="publication-label">${esc(c.publicationLabel)}</span> · <a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">${esc(c.title)}</a></li>`).join("")}</ul>` : "";
  const interest = primaryTopic(item);
  const noTopic = (research && !item.topic && !item.abstract ? `<p class="topic-support">Title only; fit needs checking</p>` : "")
    + (item.reasonLine && !interest ? `<div class="reason-line">${esc(item.reasonLine)}</div>` : "");
  const abstract = item.abstract
    ? `<div class="summary-field article-abstract"${item.abstractOnCard ? " hidden" : ""}><div class="summary-label">${research ? "Abstract" : "Text"}${item.abstractSource ? ` <span class="abstract-source">via ${esc(item.abstractSource)}</span>` : ""}</div><div class="summary-text">${marked(item.abstractSegments, item.abstract, "match-term")}</div></div>`
    : item.abstractMissing ? `<div class="summary-field article-abstract-missing"><div class="summary-label">Abstract</div><div class="summary-text">${esc(item.abstractMissing)}</div></div>` : "";
  const signal = interest && item.abstract && (item.matchTerm || termsFound)
    ? `<p class="signal-line">${item.matchTerm ? `Text contains “${esc(item.matchTerm)}”${(item.abstractSegments || []).some((g) => g.match) ? " (marked in the abstract)" : ""}.`
      : "Topic terms found in the supplied text."}</p>` : "";
  const reasons = (item.whyShown || []).length ? `${item.whyShown.map(esc).join("; ")}.`
    : "Selected because it looks relevant to your profile and carries useful editorial signals for today’s read.";
  const why = `${interest ? `Best-matching interest: ${esc(interest)}. ` : ""}${reasons}${item.selectionNote ? ` ${esc(item.selectionNote)}` : ""}`;
  const fullAuthors = item.authors && item.authors !== byline ? summaryField("Authors", item.authors, " article-authors") : "";
  // A listing's date is when it was posted; a listed event shows its own dates instead.
  const listing = Boolean(item.opportunity);
  const showDate = date && !(listing && item.opportunity.kind === "event");
  const published = showDate
    ? ` <span class="published">${listing ? "Posted " : ""}<time datetime="${esc(date)}">${esc(item.publishedLabel || dateLabel(date, todayId))}</time></span>` : "";
  const authors = byline ? ` <span class="authors">${esc(byline)}</span>` : "";
  const deadlineSection = DEADLINE_SECTIONS.has(item.section);
  return `<div class="item" data-item-id="${esc(item.key)}" id="item-${esc(item.key)}" data-section="${esc(item.section)}" data-priority="${esc(item.priority || "read")}" data-top-pick="${!!item.topPick}" data-topic="${esc(item.topic)}" data-source-bucket="${esc(item.sourceBucket)}" data-reviewed="${item.grade != null}" data-current-grade="${item.grade ?? ""}" data-bookmarked="${!!item.saved}"${deadlineSection ? ` data-known="${!!item.known}" data-interested="${!!item.interested}"` : ""}>
    <div class="item-main">
      <div class="item-heading">${typeLabel}${kicker}
        <a class="title-link" href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener">${esc(item.title)}</a></div>
      <div class="item-copy">
        <div class="paper-meta"><div class="meta"><span class="venue">${esc(item.venue)}</span>${published}${authors}</div>
        ${versionLinks(item)}${opportunityFacts(item)}${noTopic}</div>
        ${lead}${commentaries}
        <details class="item-details"><summary>Details</summary><div class="item-details-body">
          <div class="ai-copy"><button class="copy-for-ai btn" type="button" data-ai-item title="Copy title, authors, DOI and abstract as a prompt for an AI assistant">Copy for AI</button><span class="sr-only" role="status"></span></div>
          ${s.keyFinding ? summaryField("Caveat", s.caveat) : ""}
          ${(item.otherFields || []).map(([label, text]) => `<div class="summary-field"><div class="summary-label">${esc(label)}</div><div class="summary-text">${esc(text)}</div></div>`).join("")}
          ${fullAuthors}${abstract}${signal}
          <div class="why-copy"><strong>Why this pick?</strong> ${why}</div>
        </div></details>
        <div class="save-state${item.grade != null ? " saved" : ""}" aria-live="polite"></div>
      </div>
    </div>
    ${articleFigure(item)}
    <div class="vote-panel">${feedbackControls(item, item.label)}
      <div class="item-actions">${bookmarkButton(item)}${deadlineSection && item.opportunity ? interestedButton(item) : ""}
        <details class="item-more"><summary aria-label="More actions for ${esc(item.label)}">More</summary>
          <div class="item-more-menu">${deadlineSection ? knownButton(item) : ""}<button class="copy-summary btn" type="button">Copy summary</button>${research ? `<button class="btn zotero-file ris-download" type="button">Download for Zotero</button>` : ""}</div>
        </details></div><span class="copy-status" role="status"></span></div>
  </div>`;
}

// Keep provider errors and raw queries out of the reading view.
export function sourceCoverage(rows = []) {
  const count = status => rows.filter(s => s.status === status).length;
  const failed = count("failed"), partial = count("partial"), retained = count("retained");
  const notice = [failed && `${failed} unavailable`, partial && `${partial} limited`,
    retained && `${retained} earlier ${retained === 1 ? "copy" : "copies"}`].filter(Boolean).join(" · ");
  const details = [...rows].sort((a, b) => Number(a.status === "ok") - Number(b.status === "ok")).map(s => {
    const state = s.expired ? "expired" : s.status === "failed" ? "unavailable" : s.venueFallback
      ? "RSS unavailable. OpenAlex coverage may differ." : s.status === "partial" ? "limited results"
      : s.status === "retained" ? "earlier copy" : s.items === 0 ? "no items returned" : "responded";
    const n = (s.items > 0 && s.status !== "failed") ? ` · ${esc(s.items)} item${s.items === 1 ? "" : "s"}` : "";
    const when = Number.isFinite(Date.parse(s.fetchedAt))
      ? ` · collected ${esc(new Date(s.fetchedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}` : "";
    const newest = !when && s.newest ? ` · ${esc(dateLabel(s.newest))}` : "";
    const authors = s.authorChecks
      ? ` · unique author matches for ${esc(s.authorChecks.matched)} of ${esc(s.authorChecks.requested)} names` : "";
    return `<li>${esc(s.source)} / ${state}${n}${when}${newest}${authors}</li>`;
  }).join("");
  return { notice, details, responded: rows.length - failed - retained };
}

// Public feed age uses the oldest collection time available in the feed.
export function feedFreshness(generatedAt, now = Date.now()) {
  const fetched = Date.parse(generatedAt || "");
  if (!Number.isFinite(fetched) || fetched > now + 300000) return null;
  const hours = Math.max(0, (now - fetched) / 3600000);
  if (hours > 48) return { level: "expired", hours,
    message: `Some public sources are ${Math.floor(hours)} hours old and have expired. A new brew may have reduced coverage; your saved digest is kept if research coverage fails.` };
  if (hours > 24) return { level: "warning", hours,
    message: `Some public sources were last collected ${Math.floor(hours)} hours ago. Check source coverage after brewing.` };
  return { level: "fresh", hours, message: "" };
}

export function renderResearchTopics(rows, topics = []) {
  const list = rows.map(({ name, matched, shown, topSources }) => {
    const index = topics.findIndex(t => t.name === name);
    const edit = index < 0 ? "" : `<a href="#/settings?focus=${index}" aria-label="Edit focus for ${esc(name)}">Edit focus</a>`;
    const counts = matched ? `${esc(matched)} passed · ${esc(shown)} shown` : "No papers passed the filter";
    const sources = Array.isArray(topSources) && topSources.filter(Array.isArray).map(([source, count]) => `${esc(source)} (${esc(count)})`).join(", ");
    return `<li><div class="topic-heading"><strong>${esc(name)}</strong>${edit}</div>
      ${counts}${sources ? `<span>Top sources · ${sources}</span>` : ""}</li>`;
  });
  return `<section class="source-coverage research-topics" aria-label="Research by topic">
    <h3 class="about-heading">Research by topic</h3>
    <p>Papers that passed the relevance filter, grouped by primary topic.</p>
    <ul>${list.join("")}</ul></section>`;
}

export function renderRelatedResearch(rows = []) {
  const links = rows.filter((r) => r?.related?.title && safeUrl(r.related.url) !== "#");
  if (!links.length) return "";
  const label = links.length === 1 ? links[0].name : `${links.length} more papers`;
  return `<details class="overflow-shelf" id="related-research">
    <summary>Explore ${esc(label)}</summary>
    <p class="overflow-note">Beyond this edition’s picks · Topic words appear in the title or abstract.</p>
    <ul class="overflow-list">${links.map(({ name, related: r }) => `<li>
      <a href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">${esc(r.title)}</a>
      <span class="overflow-meta">${[r.preprint && "Preprint", r.source, name, r.term !== name && r.term].filter(Boolean).map(esc).join(" · ")}</span>
    </li>`).join("")}</ul>
  </details>`;
}

// "N more qualified picks didn't fit today's reading mode" (digest_web.html.j2 overflow shelf).
export function renderOverflow(overflow = []) {
  if (!overflow.length) return "";
  const all = overflow.every((o) => o.pinned);
  const n = overflow.length;
  return `<details class="overflow-shelf" id="overflow-shelf">
    <summary><span>${n} more qualified pick${n === 1 ? "" : "s"} didn’t fit today’s reading mode</span>
      <span class="overflow-hint">check them out, or run them again tomorrow</span></summary>
    <div class="overflow-body">
      <p class="overflow-note">More matches that did not fit in today’s serving size. Saving pins them for one more ranking pass against tomorrow’s fresh papers.</p>
      <ul class="overflow-list">${overflow.map((o) => `<li class="overflow-row" data-item-id="${esc(o.key)}">
        <a href="${esc(safeUrl(o.url))}" target="_blank" rel="noopener">${esc(o.title)}</a>
        <span class="overflow-meta">${esc(o.venue)}${o.section ? ` · ${esc(sectionTitle(o.section))}` : ""}</span>
        <span class="overflow-votes" role="group" aria-label="Rate ${esc(o.title)}">${[[100, "Must read"], [70, "Relevant"], [40, "Hmmm"], [10, "Not for me"]]
          .map(([g, label]) => `<button class="overflow-vote${o.grade === g ? " active" : ""}" data-grade="${g}" type="button">${label}</button>`).join("")}
          <span class="overflow-vote-state" aria-live="polite"></span></span></li>`).join("")}</ul>
      <button class="btn primary" id="overflow-save-btn" type="button"${all ? " disabled" : ""}>${all ? "Saved for tomorrow ✓" : "Save all for tomorrow"}</button>
    </div></details>`;
}

export function renderSavedCard(item) {
  const s = item.summary || {};
  const meta = [sectionTitle(item.section), `<span class="venue">${esc(item.venue)}</span>`,
    item.publicationLabel && item.publicationLabel !== "Publication" ? esc(item.publicationLabel) : "",
    item.publishedAt ? `Published <time datetime="${esc(item.publishedAt.slice(0, 10))}">${esc(dateLabel(item.publishedAt))}</time>` : "",
    item.savedAt ? `Saved ${esc(new Date(item.savedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }))}` : ""]
    .filter(Boolean).join(" · ");
  const authors = shortAuthors(item.authors);
  return `<article class="saved-card" data-item-id="${esc(item.key)}" data-current-grade="${item.grade ?? ""}" data-saved-state="saved">
    <div class="saved-content">
      <a class="saved-title" href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener">${esc(item.title)}</a>
      ${authors ? `<div class="saved-meta authors">${esc(authors)}</div>` : ""}
      <div class="saved-meta">${meta}</div>
      ${s.keyFinding ? `<div class="summary-primary"><div class="summary-label">Key finding</div><div class="summary-text">${esc(s.keyFinding)}</div></div>` : ""}
      ${s.keyFinding && s.whyRead ? `<div class="reading-context-field" data-summary-label="Why read"><div class="summary-label">Why read</div><div class="summary-text">${esc(s.whyRead)}</div></div>` : ""}
      <details class="item-details"><summary>${item.abstract ? "Abstract and details" : "Details"}</summary><div class="item-details-body">
        ${summaryField("Authors", item.authors, " article-authors")}${summaryField("Abstract", item.abstract, " article-abstract")}${summaryField("Caveat", s.caveat)}
      </div></details>
      <div class="saved-feedback">${feedbackControls(item, item.title)}
        <button class="copy-summary btn" type="button">Copy summary</button>${item.section === "research" ? `<button class="btn zotero-file ris-download" type="button">Download for Zotero</button>` : ""}<span class="copy-status" role="status"></span></div>
      <div class="save-state" aria-live="polite"></div>
    </div>
    <button class="btn remove-saved" type="button" aria-label="Remove ${esc(item.title)} from saved reading">Remove</button>
    <div class="saved-removal" hidden><strong>${esc(item.title)}</strong><button class="btn undo-saved" type="button">Undo</button><span class="removal-state" role="status" tabindex="-1"></span></div>
  </article>`;
}

// ============================================================================
// The page (runs only in a browser)
// ============================================================================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pendingRatings = new Set();

const app = {
  services: null, info: null, profile: null, route: null, digest: null, settingsDirty: false,
  brewing: null, ownsDesk: true, channel: null, ignoreHash: false,
};

function announce(text) { const a = $("#announcements"); if (a) { a.textContent = ""; a.textContent = text; } }
function setStatus(text) { const s = $("#status"); s.textContent = text; s.title = text; }
let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
}
function showError(message) {
  $("#app-error-message").textContent = message;
  $("#app-error").hidden = false;
  setStatus("Action needs attention");
}
// Brew messages promise that the saved digest is safe. A first brew has none.
export function firstBrewMessage(message) {
  return message.replace("Your saved digest is unchanged", "No digest was created")
    .replace("Your saved digests are still here; brew again", "Brew again")
    .replace(/ so (?:generic feeds do|a partial slate does) not replace the current (?:personalized )?digest/, " and no digest was created");
}
function errorText(error) { return String(error?.message || error || "Something went wrong."); }
function storageTrouble(error) {
  if (error?.kind !== "storage") return false;
  const text = `Changes are available in this tab but could not be saved to browser storage: ${errorText(error)}. Export a backup before closing this tab.`;
  const w = $("#storage-warning"); w.textContent = text; w.hidden = false;
  setStatus("Storage needs attention. Open More, then Backup & transfer to save your changes.");
  return true;
}

// ---- Display preferences (same localStorage keys as the old site) ---------
const PREF_KEYS = { theme: "dailydigest-theme", display: "dailydigest-display", pip: "dailydigest-pip" };
const readPref = (k) => { try { return localStorage.getItem(PREF_KEYS[k]) || ""; } catch { return ""; } };
function applyPrefs() {
  const theme = readPref("theme");
  const dark = theme ? theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.display = readPref("display") === "compact" ? "compact" : "comfortable";
  $("#theme-toggle")?.setAttribute("aria-pressed", String(dark));
  $("#display-toggle")?.setAttribute("aria-pressed", String(document.documentElement.dataset.display === "compact"));
  document.documentElement.dataset.pip = readPref("pip") === "hidden" ? "hidden" : "visible";
  $("#pip-toggle")?.setAttribute("aria-pressed", String(document.documentElement.dataset.pip !== "hidden"));
}
async function setPref(key, value) {
  try { localStorage.setItem(PREF_KEYS[key], value); } catch { /* private mode */ }
  applyPrefs();
  try { await app.services.setPrefs({ [key]: value }); } catch (error) { storageTrouble(error); }
}

// ---- Greeting --------------------------------------------------------------
function greet(name) {
  const key = "dailydigest-reading-visits";
  let history; try { history = JSON.parse(localStorage.getItem(key)); } catch { history = {}; }
  history = recordVisit(history, Date.now());
  try { localStorage.setItem(key, JSON.stringify(history)); } catch { /* ignore */ }
  return greetingPhrase({ hour: new Date().getHours(), ...history }) + (name ? `, ${name}` : "");
}

// ---- Router ------------------------------------------------------------------
function go(hash, { replace = false } = {}) {
  if (replace) { history.replaceState(history.state, "", hash); render(); } else if (location.hash === hash) render();
  else location.hash = hash;
}
let lastHash = globalThis.location?.hash ?? "";
function onHashChange() {
  if (app.ignoreHash) { app.ignoreHash = false; return; }
  if (app.settingsDirty && app.route?.page === "settings" && parseRoute(location.hash).page !== "settings") {
    if (!confirm("Discard unsaved settings changes?")) { app.ignoreHash = true; location.hash = lastHash; return; }
    app.settingsDirty = false;
  }
  render();
}

async function render() {
  lastHash = location.hash;
  const route = parseRoute(location.hash);
  app.route = route;
  if (app.brewing) $("#brew-activity").hidden = route.page === "brew";
  else if (route.page === "brew") $("#brew-activity").hidden = true;
  if (!app.profile && !["welcome", "settings", "saved"].includes(route.page)) { go("#/welcome", { replace: true }); return; }
  $("#app-error").hidden = true;
  const desk = $("#desk");
  if (route.page === "welcome") { showStartup(); return; }
  $("#startup").hidden = true; desk.hidden = false;
  if (route.page !== app.lastPage || route.id !== app.lastId) scrollTo(0, 0);
  app.lastPage = route.page; app.lastId = route.id;
  document.documentElement.dataset.page = route.page === "study" ? "saved" : route.page === "missing" ? "digest" : route.page;
  $("#display-toggle").hidden = route.page !== "digest";
  // Old page titles, as the shell showed them ("<frame title> · DailyDigest").
  const PAGE_TITLES = { digest: "DailyDigest", saved: "Saved reading", settings: "Set up DailyDigest", brew: "Brew today’s digest", study: "Useful research picks per digest" };
  document.title = route.page === "digest" ? "DailyDigest" : `${PAGE_TITLES[route.page] || "Page not found"} · DailyDigest`;
  desk.setAttribute("aria-busy", "true");
  app.unmountPip?.(); app.unmountPip = null;
  syncPipToggle();
  try {
    if (route.page === "digest") await renderDigestPage(route);
    else if (route.page === "saved") await renderSavedPage(route);
    else if (route.page === "settings") await renderSettingsPage(route.params.focus);
    else if (route.page === "brew") await renderBrewPage(route);
    else if (route.page === "study") await renderStudyPage();
    else { desk.innerHTML = `<main class="wrap" id="page-content" tabindex="-1"><div class="card"><h1>Page not found</h1><p><a class="btn" href="#/">Today’s digest</a></p></div></main>`; }
  } catch (error) {
    if (!storageTrouble(error)) showError(errorText(error));
  } finally { desk.removeAttribute("aria-busy"); syncPipToggle(); }
  setStatus(app.ownsDesk ? (navigator.onLine === false ? "Offline · your saved reading is here" : "Saved in this profile") : $("#status").textContent);
}

// ============================================================================
// Digest page
// ============================================================================

async function renderDigestPage(route) {
  const todayId = localToday(Date.now(), app.profile?.timeZone);
  const list = await app.services.listDigests();
  const latest = list[0]?.id || null;
  const requested = route.id;
  let id = requested || (list.some((d) => d.id === todayId) ? todayId : null);
  let missingNotice = "";
  if (requested && !list.some((d) => d.id === requested)) { missingNotice = "That digest is no longer saved. Showing today’s reading desk."; id = list.some((d) => d.id === todayId) ? todayId : null; }
  const digest = id ? await app.services.getDigest(id) : null;
  app.digest = digest;
  const stats = await app.services.feedbackStats();
  const items = digest?.items || [];
  const tracked = await app.services.trackedDeadlines().catch(() => []);
  const coming = comingDeadlines(tracked, todayId, new Set(items.map((it) => it.key)));
  const emptyDeadline = emptyDeadlineSections({ digest, profile: app.profile, todayId });
  const mode = app.profile?.readingMode || "usual";
  const modes = readingModes(app.profile?.sections);
  const modeHint = modes.find((m) => m.value === mode)?.hint;
  const viewId = digest?.id || todayId;
  const options = [...(list.some((d) => d.id === todayId) ? [] : [{ id: todayId, synthetic: true }]), ...list];
  const index = list.findIndex((d) => d.id === viewId);
  const previous = index >= 0 ? list[index + 1] : list[0] && list[0].id !== viewId ? list[0] : null;
  const sections = SECTION_META.map(([key, title]) => ({ key, title, items: items.filter((it) => it.section === key) }))
    .concat([...new Set(items.map((it) => it.section))].filter((k) => !SECTION_TITLE.has(k)).map((key) => ({ key, title: sectionTitle(key), items: items.filter((it) => it.section === key) })))
    .filter((s) => s.items.length);
  const topics = new Map((app.profile?.topics || []).map(t => [t.name, 0]));
  for (const item of items) {
    const topic = primaryTopic(item);
    if (topic) topics.set(topic, (topics.get(topic) || 0) + 1);
  }
  const coverage = sourceCoverage(digest?.sourceCheck || []);
  const empty = !items.length;
  const emptyState = empty ? (digest
    ? `<div class="empty"><p>A digest was brewed for ${digest.id === todayId ? "today" : esc(digest.id)}, but no matching items were found.</p><p>Adjust section sizes or profile terms in Settings, then brew again.</p></div>`
    : `<div class="empty"><p>No digest has been brewed today.</p><p>Use the brew button to fetch fresh sources and watch progress live.</p>${latest && latest !== todayId ? `<p><button class="btn primary" type="button" data-open-digest="${esc(latest)}">Open latest saved digest · ${esc(dateLabel(latest, todayId))}</button></p>` : ""}</div>`) : "";
  const mix = sourceMix(items);
  const useful = usefulnessLine(items);
  const perTopic = (app.profile?.topics || []).map(({ name }) => ({ name, n: topics.get(name) }));
  $("#desk").innerHTML = `<main class="wrap" id="page-content" tabindex="-1">
  <a class="skip-link" href="#digest-content">Skip to recommendations</a>
  <div class="reading-progress${empty ? " empty" : ""}" id="reading-progress" role="progressbar" aria-label="Digest reading progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-valuetext="0% of digest read"><div class="reading-progress-fill" id="reading-progress-fill"></div><span class="reading-progress-leaf" id="reading-progress-leaf" aria-hidden="true"></span></div>
  <header class="topbar"><div class="edition-heading"><h1 id="page-salutation">${esc(greet(app.profile?.name))}</h1>
      <div class="edition-nav">
        ${previous ? `<a class="edition-previous" href="#/digest/${esc(previous.id)}" rel="prev" aria-label="Previous digest">Previous</a>` : ""}
        <label class="sr-only" for="digest-date">Choose digest date</label>
        <select id="digest-date" aria-label="Choose digest date">${options.map((d) => `<option value="${d.synthetic ? "/" : esc(d.id)}"${d.id === viewId ? " selected" : ""}>${esc(digestOptionLabel(d.id, todayId))}</option>`).join("")}</select>
        <time class="digest-date sr-only" datetime="${esc(viewId)}">${esc(viewId)}</time>
      </div>
    </div>
    <div class="actions reading-toolbar">
      <form class="compact-brew-form" id="header-brew">
        <label class="compact-brew" for="reading-mode-select"><span class="sr-only">Digest size</span>
          <select id="reading-mode-select" name="reading_mode" aria-label="Choose digest size" aria-describedby="reading-mode-hint">${modes.map((m) => `<option value="${m.value}" data-hint="${esc(m.hint)}"${m.value === mode ? " selected" : ""}>${m.label}</option>`).join("")}</select></label>
        <button class="btn primary" type="submit"${app.brewing ? " disabled" : ""}>Brew</button>
      </form>
      <span class="brew-size-hint" id="reading-mode-hint">${esc(modeHint)}</span>
      <a class="btn" href="#/saved">Saved</a>
      <a class="btn" href="#/settings">Settings</a>
    </div></header>
  ${missingNotice ? `<p class="notice" role="status">${esc(missingNotice)}</p>` : ""}
  <section class="digest-card" id="digest-content" tabindex="-1">
    ${sections.length > 1 ? `<nav class="contents-links" aria-label="In this digest">${sections.map((s, i) => `<a href="#section-${s.key}" data-section-link="${s.key}"${i === 0 ? ' aria-current="true"' : ""}>${esc(({ opportunities: "Funding", events: "Events" })[s.key] || s.title)} <span>${s.items.length}</span></a>`).join("")}</nav>` : ""}
    ${empty ? "" : `<div class="reader-tools" aria-label="Digest filters">
      <div class="digest-lookup">
        <label class="sr-only" for="digest-search">Search this digest</label><input id="digest-search" class="digest-search" type="search" placeholder="Search digest" autocomplete="off">
        ${topics.size ? `<select id="topic-filter" aria-label="Filter by primary topic. Counts for this edition."><option value="">All topics</option>${[...topics].map(([name, n]) => `<option value="${esc(name)}"${n ? "" : " disabled"}>${esc(name)} · ${n}</option>`).join("")}</select>` : ""}
      </div>
      <div class="tool-group" role="group" aria-label="Filter recommendations">
        <button class="filter-chip active" data-filter="all" type="button" aria-pressed="true">All</button>
        <button class="filter-chip" data-filter="priority" data-filter-group="status" data-filter-value="priority" type="button" aria-pressed="false" title="Show the strongest picks from every section">Top picks</button>
        <button class="filter-chip" data-filter="unreviewed" data-filter-group="status" data-filter-value="unreviewed" type="button" aria-pressed="false">Unrated</button>
      </div>
      <div class="reader-tools-side">
        <details class="more-filters"><summary>Sources</summary>
          <div class="filter-panel">
          <div class="tool-group" role="group" aria-label="Filter by source type">
            <button class="filter-chip" data-filter="published" data-filter-group="source" data-filter-value="published" type="button" aria-pressed="false">Published journals</button>
            <button class="filter-chip" data-filter="preprints" data-filter-group="source" data-filter-value="preprints" type="button" aria-pressed="false">Preprints</button>
            <button class="filter-chip" data-filter="ai-cs" data-filter-group="source" data-filter-value="ai-cs" type="button" aria-pressed="false">AI / CS</button>
          </div></div></details>
        <div class="filter-count" id="filter-count" role="status">${items.length} of ${items.length}</div>
      </div></div>`}
    ${renderComingDeadlines(coming)}
    ${emptyState}
    ${sections.map((s, i) => `<details class="section-block" id="section-${s.key}" data-section="${s.key}"${i === 0 ? " open" : ""}>
      ${sectionToggle(s.title, s.items.length)}${failedSectionNote(s.key, digest)}
      <div class="section-tools"><button class="copy-for-ai btn" type="button" data-ai-scope="section" aria-label="Copy for AI · ${esc(s.title)}" title="Copy the visible items in this section as one prompt">Copy for AI</button><span class="sr-only" role="status"></span></div>
      ${s.items.map((it) => renderItem(it, { todayId })).join("")}
    </details>`).join("")}
    ${emptyDeadline.map((key) => renderEmptySection(key, digest)).join("")}
    <p class="empty filter-empty" id="filter-empty" hidden>No items match this view.</p>
    ${renderOverflow(digest?.overflow || [])}
    ${renderRelatedResearch(digest?.researchByTopic)}
    <div class="footer">${coverage.notice ? `Latest source check · ${coverage.notice}. <a href="#source-details" id="see-coverage">See source coverage</a> ` : ""}Your reading history and ratings are saved locally.</div>
  </section>
  ${app.profile?.name ? "" : `<form class="name-prompt" id="name-prompt"><label for="name-prompt-input">First name</label> <input id="name-prompt-input" type="text" autocomplete="given-name" placeholder="What should DailyDigest call you?"> <button class="btn" type="submit">Save</button></form>`}
  <div id="pip-slot"></div>
  <details class="about-brew"><summary><span>About this digest</span><span class="about-summary">${esc(digest?.summarizer || "Extractive (local, no AI)")} · personalization and diagnostics</span></summary>
    <div class="about-body">
      <aside class="learning-summary source-coverage" aria-label="Your reading feedback"><h3 class="about-heading">Your feedback</h3>
        <p id="learning-summary-message">${esc(learningMessage(stats))}</p>
        <p id="usefulness-summary"${useful ? "" : " hidden"}>${esc(useful)}</p>
        <a href="#/study">Review useful research picks per digest</a>
        <details><summary>What the feedback means</summary><p>Keyboard: <kbd>j</kbd> and <kbd>k</kbd> move between items, <kbd>1</kbd>–<kbd>4</kbd> rate the current item from Must read to Not for me, and <kbd>s</kbd> saves it.</p><p>A low rating on its own teaches DailyDigest to show fewer papers on similar topics. If the topic still fits and you’ve seen the paper before, choose “Not new to me” to record that reason.</p><p>Useful counts Must read and Relevant ratings. Rating doesn’t reorder the digest you’re reading, and an unrated paper counts as unknown, not as a miss.</p></details>
      </aside>
      ${digest?.researchByTopic?.length ? renderResearchTopics(digest.researchByTopic, app.profile?.topics)
        : perTopic.length ? `<section class="source-coverage" aria-label="Your interests"><h3 class="about-heading">Your interests · ${perTopic.length} configured</h3><ul>${perTopic.map((t) => `<li>${esc(t.name)} · ${t.n} selected</li>`).join("")}</ul></section>` : ""}
      <section id="source-details" class="source-coverage" aria-label="Source coverage and freshness" tabindex="-1"><h3 class="about-heading">Latest source check</h3>
        ${digest?.sourceCheck?.length ? `<p>${coverage.responded} of ${digest.sourceCheck.length} sources responded${coverage.notice ? ` · ${coverage.notice}` : ""}.</p>
          <p class="source-check-time">Checked <time datetime="${esc(new Date(digest.brewedAt).toISOString())}">${esc(new Date(digest.brewedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</time>${digest.feedGeneratedAt ? ` · Oldest public feed update: ${esc(new Date(digest.feedGeneratedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}` : ""}</p>
          ${Date.now() - digest.brewedAt > 86400000 || (feedFreshness(digest.feedGeneratedAt)?.hours ?? 0) > 24 ? "<p>The check or public feed data is over 24 hours old. Brew again to check for updates.</p>" : ""}
          <details><summary>See source details</summary><ul tabindex="0" aria-label="Source results">${coverage.details}</ul></details>
          <p class="hint">Limited results mean some searches or details could not be read, or a page limit was reached. An earlier copy comes from a previous refresh. Collection dates can differ from publication dates.</p>`
          : `<p>No source check recorded yet. Brew a digest to check your selected sources.</p>`}
      </section>
      <section class="ranking-panel" aria-live="polite"><h3 class="ranking-kicker about-heading">Personalization</h3>
        <div class="ranking-counts" id="ranking-counts"${stats.signed ? "" : " hidden"}>
          <span class="count-pill good">Relevant <span id="vote-good">${stats.good}</span></span>
          <span class="count-pill bad">Not for me <span id="vote-bad">${stats.bad}</span></span>
          <span class="count-pill">Ratings toward preference ranking <span id="vote-signed">${stats.signed}</span>${stats.signed >= stats.threshold ? "" : `<span id="vote-threshold-part"> of <span id="vote-threshold">${stats.threshold}</span> needed</span>`}</span>
        </div>
      </section>
      ${mix.length ? `<div class="source-mix"><h3 class="panel-title about-heading">Today’s source mix</h3>${mix.map((m) => `<div class="mix-row"><span>${esc(m.source)}</span><div class="mix-track"><div class="mix-fill" style="width: ${m.pct}%;"></div></div><span>${m.n}</span></div>`).join("")}</div>` : ""}
      ${digest?.notShown?.length ? `<details class="audit-panel diagnostic-drawer"><summary>Not shown today</summary><div class="audit-body">
        <p class="audit-summary">${items.filter((it) => it.sourceBucket === "published_journal").length} published-journal picks shown. ${digest.notShown.length} high-quality candidates were considered but did not make today’s shown list.</p>
        <ul class="audit-list">${digest.notShown.slice(0, 5).map((a) => `<li><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a><span class="audit-score">${esc(a.source)} · ${esc(a.score)}</span></li>`).join("")}</ul>
      </div></details>` : ""}
      ${digest?.funnel ? `<details class="brew-diagnostics"><summary>Brew diagnostics</summary><p>Candidate flow from recent source items through reviewed-item filtering, quality gates, and cross-source dedupe.</p><ul><li>${digest.funnel.recent} recent</li><li>${digest.funnel.after_filters} after reviewed and previously-shown filters</li><li>${digest.funnel.after_quality_gate} after quality gate</li><li>${items.length} shown</li></ul></details>` : ""}
    </div></details>
</main>`;
  wireDigestPage(route);
}

// The figure loader (_base.html.j2): fetch the image only when the reader opens
// it, first without cookies, then once as a plain image; never with a referrer.
function wireFigures() {
  $$(".article-figure").forEach((preview) => {
    const image = $("img[data-src]", preview);
    if (!image) return;
    const unavailable = $(".figure-unavailable", preview), retry = $(".figure-retry", preview);
    let state = "idle", restoreFocus = false;
    const load = () => {
      if (!preview.open || state === "loading") return;
      restoreFocus = document.activeElement === retry;
      state = "loading"; unavailable.hidden = true; image.hidden = false;
      image.removeAttribute("src"); image.src = image.dataset.src;
    };
    image.addEventListener("error", () => {
      if (state === "loading" && image.hasAttribute("crossorigin")) {
        image.removeAttribute("crossorigin"); image.removeAttribute("src"); image.src = image.dataset.src; return;
      }
      state = "error"; image.hidden = true; unavailable.hidden = false;
      if (restoreFocus) retry.focus();
    });
    image.addEventListener("load", () => { state = "loaded"; image.hidden = false; unavailable.hidden = true; if (restoreFocus) $(".figure-link", preview).focus(); });
    retry.addEventListener("click", load);
    preview.addEventListener("toggle", () => { if (state === "idle") load(); });
  });
}

function wireOverflow() {
  const digestId = app.digest?.id;
  $$(".overflow-row").forEach((row) => {
    const state = $(".overflow-vote-state", row);
    $$(".overflow-vote", row).forEach((btn) => btn.addEventListener("click", async () => {
      const buttons = $$(".overflow-vote", row);
      buttons.forEach((b) => { b.disabled = true; });
      state.textContent = "Recording response…";
      try {
        await app.services.rate(row.dataset.itemId, Number(btn.dataset.grade));
        buttons.forEach((b) => b.classList.toggle("active", b === btn));
        state.textContent = "Saved";
        // A positive rating means "I want this": pin it so it competes in the next brew.
        if (Number(btn.dataset.grade) >= 70) { await app.services.pinForTomorrow(digestId, [row.dataset.itemId]); state.textContent = "Saved · pinned for tomorrow"; }
      } catch (error) { state.textContent = errorText(error); }
      finally { buttons.forEach((b) => { b.disabled = false; }); }
    }));
  });
  $("#overflow-save-btn")?.addEventListener("click", async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    try {
      const { pinned } = await app.services.pinForTomorrow(digestId, $$(".overflow-row").map((r) => r.dataset.itemId));
      button.textContent = "Saved for tomorrow ✓";
      toast(`${pinned} picks will compete again in tomorrow's brew`);
    } catch (error) { button.disabled = false; toast(errorText(error)); }
  });
}

function wireDigestPage(route) {
  const root = $("#page-content");
  const state = { q: route.params.q || "", topic: route.params.topic || "", source: route.params.source || "", status: route.params.status || "" };
  const doneKey = `dailydigest-feedback-done:${app.digest?.id || ""}`;
  const doneKeys = new Set(JSON.parse(sessionStorage.getItem(doneKey) || "[]"));
  const byKey = new Map((app.digest?.items || []).map((it) => [it.key, it]));
  const search = $("#digest-search");
  if (search) search.value = state.q;
  if ($("#topic-filter")) $("#topic-filter").value = state.topic;

  function applyFilters() {
    const active = state.q || state.topic || state.source || state.status;
    let shown = 0;
    for (const card of $$(".item", root)) {
      const ok = itemMatches(byKey.get(card.dataset.itemId), state, { doneKeys });
      card.hidden = !ok; if (ok) shown++;
    }
    for (const block of $$(".section-block", root)) {
      const visible = $$(".item", block).filter((c) => !c.hidden).length;
      block.hidden = !!active && !visible;
      if (active && visible) block.open = true;
      const link = $(`[data-section-link="${block.dataset.section}"] span`, root);
      if (!block.matches(".empty-section")) $(".section-count", block).textContent = visible;
      if (link) link.textContent = visible;
    }
    const related = $("#related-research", root);
    if (related) related.hidden = !!active;
    const total = byKey.size;
    // The old page's filter runs on load too, so it always reads "N of M".
    if ($("#filter-count")) $("#filter-count").textContent = `${active ? shown : total} of ${total}`;
    $("#filter-empty").hidden = !(active && !shown);
    for (const chip of $$(".filter-chip", root)) {
      const on = chip.dataset.filter === "all" ? !active : (state[chip.dataset.filterGroup] || "").split(",").includes(chip.dataset.filterValue);
      chip.classList.toggle("active", on); chip.setAttribute("aria-pressed", String(on));
    }
    const params = Object.fromEntries(Object.entries(state).filter(([, v]) => v));
    history.replaceState(history.state, "", routeHash("digest", { id: route.id, params }));
    lastHash = location.hash;
  }
  applyFilters();
  search?.addEventListener("input", () => { state.q = search.value.trim(); applyFilters(); });
  $("#topic-filter")?.addEventListener("change", (e) => { state.topic = e.target.value; applyFilters(); });
  root.addEventListener("click", (event) => {
    const chip = event.target.closest(".filter-chip");
    if (!chip) return;
    if (chip.dataset.filter === "all") { Object.assign(state, { q: "", topic: "", source: "", status: "" }); if (search) search.value = ""; $("#topic-filter") && ($("#topic-filter").value = ""); }
    else {
      const group = chip.dataset.filterGroup, value = chip.dataset.filterValue;
      const set = new Set((state[group] || "").split(",").filter(Boolean));
      set.has(value) ? set.delete(value) : set.add(value);
      state[group] = [...set].join(",");
    }
    applyFilters();
  });
  $("#reading-mode-select").addEventListener("change", (e) => {
    $("#reading-mode-hint").textContent = e.target.selectedOptions[0].dataset.hint;
  });
  $("#header-brew").addEventListener("submit", (e) => { e.preventDefault(); startBrewRoute($("#reading-mode-select").value); });
  wireOverflow();
  wireFigures();
  $("#digest-date").addEventListener("change", (e) => go(e.target.value === "/" ? "#/" : `#/digest/${e.target.value}`));
  root.querySelector("[data-open-digest]")?.addEventListener("click", (e) => go(`#/digest/${e.currentTarget.dataset.openDigest}`));
  $("#see-coverage")?.addEventListener("click", (e) => {
    e.preventDefault();
    $(".about-brew").open = true;
    $("#source-details details").open = true;
    $("#source-details").focus();
  });
  $("#name-prompt")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("#name-prompt-input").value.trim(); if (!name) return;
    try { app.profile = await app.services.saveProfile({ ...app.profile, name }); render(); } catch (error) { if (!storageTrouble(error)) toast(errorText(error)); }
  });
  for (const link of $$("[data-section-link]", root)) {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const block = $(`#section-${link.dataset.sectionLink}`); block.open = true;
      $$("[data-section-link]", root).forEach((l) => l.removeAttribute("aria-current")); link.setAttribute("aria-current", "true");
      block.scrollIntoView({ block: "start" }); $("summary", block).focus({ preventScroll: true });
    });
  }
  // Copy section for AI: only the items shown (filters apply).
  for (const button of $$('[data-ai-scope="section"]', root)) {
    button.addEventListener("click", async () => {
      const block = button.closest(".section-block");
      const items = $$(".item", block).filter((c) => !c.hidden).map((c) => byKey.get(c.dataset.itemId));
      if (!items.length) { report(button, "Nothing shown to copy", "Nothing shown"); return; }
      const date = $("#digest-date").selectedOptions[0]?.textContent.split(" · ")[0];
      const text = await app.services.copyForAI(items, { scope: "section", sectionName: sectionTitle(block.dataset.section), date });
      const research = block.dataset.section === "research";
      const noun = research ? (items.length === 1 ? "paper" : "papers") : (items.length === 1 ? "item" : "items");
      await copyText(button, text, `Copied ${items.length} ${noun} as an AI prompt`, "prompt");
    });
  }
  // Coming deadlines: an item on this page opens in place (filters cleared if they hide it).
  root.addEventListener("click", (event) => {
    const link = event.target.closest("[data-open-item]");
    if (!link) return;
    const target = document.getElementById(link.dataset.openItem);
    if (!target) return;
    event.preventDefault();
    if (target.hidden || target.closest("[hidden]")) $('.filter-chip[data-filter="all"]', root)?.click();
    const section = target.closest("details.section-block"); if (section) section.open = true;
    target.scrollIntoView({ block: "start" }); $(".title-link", target)?.focus({ preventScroll: true });
  });
  const refreshComing = async () => {
    const strip = $("#coming-deadlines");
    if (!strip) return;
    const rows = await app.services.trackedDeadlines().catch(() => null);
    if (!rows || !strip.isConnected) return;
    strip.outerHTML = renderComingDeadlines(comingDeadlines(rows, localToday(Date.now(), app.profile?.timeZone), new Set(byKey.keys())));
    paintCountdowns($("#coming-deadlines"));
  };
  paintCountdowns(root);
  wireCards(root, byKey, { doneKeys, doneKey, refresh: applyFilters, onTracked: refreshComing });
  wireReadingProgress();
  wireKeyboard(root);
  addPip(app.digest?.id || localToday(Date.now(), app.profile?.timeZone));
}

// The button reports what happened, so nothing else on the page moves.
function report(button, message, label) {
  button.dataset.label ||= button.textContent;
  button.textContent = label;
  const status = button.parentElement.querySelector("[role=status]");
  if (status) status.textContent = message;
  clearTimeout(button.resetTimer);
  button.resetTimer = setTimeout(() => { button.textContent = button.dataset.label; }, 2500);
}
async function copyText(button, text, message, kind) {
  const menu = button.closest(".item-more");
  const anchor = menu || button;
  const holder = anchor.parentElement;
  if (menu) menu.open = false;
  const feedback = (msg, label) => {
    if (kind === "prompt") report(button, msg, label);
    else button.closest(".item, .saved-card").querySelector(".copy-status").textContent = msg;
  };
  try {
    await navigator.clipboard.writeText(text);
    holder.querySelector(".copy-fallback")?.remove();
    feedback(message, "Copied");
  } catch {
    let fallback = holder.querySelector(".copy-fallback");
    if (!fallback) {
      fallback = document.createElement("textarea"); fallback.className = "copy-fallback"; fallback.readOnly = true;
      fallback.setAttribute("aria-label", kind === "prompt" ? "Prompt to copy" : "Summary to copy");
      anchor.after(fallback);
    }
    fallback.value = text; fallback.focus(); fallback.select();
    feedback(kind === "prompt" ? "Select and copy the prompt below" : "Select and copy the summary", "Copy below");
  }
}

// "Add to calendar": the item's .ics file, made in this browser.
async function downloadCalendar(key, status) {
  try {
    const { filename, blob } = await app.services.calendarFile(key);
    download(filename, blob);
    if (status) status.textContent = "Calendar file downloaded. Open it to add the date to your calendar.";
  } catch (error) {
    if (!storageTrouble(error)) { if (status) status.textContent = errorText(error); toast("Could not make the calendar file"); }
  }
}

function download(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Rating, reasons, save, copy and RIS on digest cards and saved cards.
function wireCards(root, byKey, { doneKeys = new Set(), doneKey = "", refresh = () => {}, saved = false, onTracked = () => {} } = {}) {
  const queues = new Map();
  const cardOf = (el) => el.closest(".item, .saved-card");
  const stateOf = (card) => card.querySelector(".save-state");
  const showGrade = (card, grade) => {
    card.dataset.currentGrade = grade ?? "";
    card.dataset.reviewed = String(grade != null);
    for (const b of $$(".vote-btn", card)) { const on = Number(b.dataset.grade) === grade; b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on)); }
    $(".reason-block", card).hidden = !canHaveReasons(grade);
    $(".clear-rating", card).hidden = grade == null;
    stateOf(card)?.classList.toggle("saved", grade != null);
  };
  const queueFor = (card) => {
    const key = card.dataset.itemId;
    if (!queues.has(key)) {
      const item = byKey.get(key);
      queues.set(key, createRatingQueue({
        initial: item.grade ?? null, pending: pendingRatings,
        send: (grade) => app.services.rate(key, grade),
        select: (grade) => showGrade(card, grade),
        busy: (on) => card.setAttribute("aria-busy", String(on)),
        success: (_r, grade) => {
          const label = gradeLabel(grade);
          item.grade = grade;
          if (!canHaveReasons(grade)) { item.reasons = []; $$(".reason-chip", card).forEach((c) => { c.classList.remove("active"); c.setAttribute("aria-pressed", "false"); }); }
          stateOf(card).textContent = grade == null ? (saved ? "Rating cleared; this item stays saved." : "Rating cleared; saved reading is unchanged.") : (saved ? "Rating saved. Reasons are optional." : "Rating recorded.");
          if (grade != null && !saved) { toast(`${label} response recorded`); $(".feedback-done", card).hidden = false; }
          updateStats();
        },
        failure: (error) => {
          if (storageTrouble(error)) return;
          stateOf(card).textContent = `${saved ? "Rating was not saved." : "Response was not saved."} ${errorText(error)}`;
          card.classList.add("flash"); setTimeout(() => card.classList.remove("flash"), 1200);
        },
      }));
    }
    return queues.get(key);
  };
  root.addEventListener("click", async (event) => {
    const target = event.target;
    const card = cardOf(target);
    if (!card || !byKey.has(card.dataset.itemId)) return;
    const key = card.dataset.itemId, item = byKey.get(key);
    const vote = target.closest(".vote-btn");
    if (vote) {
      const grade = Number(vote.dataset.grade);
      stateOf(card).textContent = "Recording response…";
      queueFor(card)(item.grade === grade && vote.getAttribute("aria-pressed") === "true" ? grade : grade);
      return;
    }
    if (target.closest(".clear-rating")) { stateOf(card).textContent = "Recording response…"; queueFor(card)(null); $(".feedback-done", card).hidden = true; return; }
    if (target.closest(".feedback-done")) {
      doneKeys.add(key); if (doneKey) sessionStorage.setItem(doneKey, JSON.stringify([...doneKeys]));
      $(".feedback-done", card).hidden = true; refresh(); return;
    }
    const chip = target.closest(".reason-chip");
    if (chip) {
      if (!canHaveReasons(item.grade)) {
        if (!saved) { stateOf(card).textContent = "Choose Hmmm or Not for me before adding a reason."; toast("Choose a read response first"); }
        return;
      }
      const reasons = new Set(item.reasons || []);
      const adding = !reasons.has(chip.dataset.reason);
      adding ? reasons.add(chip.dataset.reason) : reasons.delete(chip.dataset.reason);
      stateOf(card).textContent = adding ? "Saving reason..." : "Removing reason...";
      try {
        const result = await app.services.setReasons(key, [...reasons]);
        item.reasons = result.reasons;
        if (!saved) updateStats();
        chip.classList.toggle("active", adding); chip.setAttribute("aria-pressed", String(adding));
        const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        stateOf(card).textContent = saved ? (adding ? "Reason saved." : "Reason removed.") : `${adding ? "Reason saved" : "Reason removed"} at ${time}`;
      } catch (error) { if (!storageTrouble(error)) stateOf(card).textContent = `Reason change was not saved. ${errorText(error)}`; }
      return;
    }
    const interestedBtn = target.closest(".interested-btn");
    if (interestedBtn) {
      const was = Boolean(item.interested);
      interestedBtn.disabled = true;
      stateOf(card).textContent = was ? "Removing from tracked deadlines…" : "Tracking this deadline…";
      try {
        await app.services.setInterested(key, !was);
        item.interested = !was;
        card.dataset.interested = String(item.interested);
        interestedBtn.classList.toggle("active", item.interested);
        interestedBtn.setAttribute("aria-pressed", String(item.interested));
        interestedBtn.setAttribute("aria-label", INTERESTED_ARIA[item.interested]);
        $(".interested-icon", interestedBtn).textContent = item.interested ? "⚑" : "⚐";
        const message = item.interested ? (interestedBtn.dataset.trackDate ? "Tracking this deadline in Coming deadlines" : "Tracked · no date stated, see Saved")
          : "No longer tracking this deadline";
        stateOf(card).textContent = message; toast(message);
        await onTracked();
      } catch (error) {
        if (!storageTrouble(error)) { stateOf(card).textContent = "Tracking was not saved. Try again."; toast("Could not update tracked deadlines"); }
      } finally { interestedBtn.disabled = false; }
      return;
    }
    const knownBtn = target.closest(".known-btn");
    if (knownBtn) {
      const was = Boolean(item.known);
      const menu = knownBtn.closest(".item-more"); if (menu) menu.open = false;
      knownBtn.disabled = true;
      stateOf(card).textContent = "Updating known status…";
      try {
        await app.services.setKnown(key, !was);
        item.known = !was;
        card.dataset.known = String(item.known);
        knownBtn.classList.toggle("active", item.known);
        knownBtn.setAttribute("aria-pressed", String(item.known));
        knownBtn.setAttribute("aria-label", KNOWN_ARIA[item.known]);
        $(".known-icon", knownBtn).textContent = item.known ? "✓" : "⊘";
        $(".known-label", knownBtn).textContent = item.known ? "Known" : "Mark known";
        const message = item.known ? "Marked known - it won't come back" : "Un-marked - it can appear again";
        stateOf(card).textContent = message; toast(message);
      } catch (error) {
        if (!storageTrouble(error)) { stateOf(card).textContent = "Known status was not saved. Try again."; toast("Could not update the known flag"); }
      } finally { knownBtn.disabled = false; }
      return;
    }
    if (target.closest("[data-calendar]")) {
      await downloadCalendar(key, card.querySelector(".copy-status"));
      return;
    }
    const bookmark = target.closest(".bookmark-btn");
    if (bookmark) {
      const next = !item.saved;
      bookmark.querySelector(".bookmark-label").textContent = "Saving…";
      stateOf(card).textContent = next ? "Saving item…" : "Removing saved item…";
      try {
        await app.services.setSaved(key, next);
        item.saved = next;
        bookmark.outerHTML = bookmarkButton(item);
        card.dataset.bookmarked = String(next);
        stateOf(card).textContent = next ? "Saved for later" : "Removed from saved items";
        toast(next ? "Saved for later" : "Removed from saved items");
      } catch (error) {
        bookmark.querySelector(".bookmark-label").textContent = item.saved ? "Saved" : "Save";
        if (!storageTrouble(error)) { stateOf(card).textContent = "Saved-item change was not saved. Try again."; toast("Saved-item change failed"); }
      }
      return;
    }
    const aiItem = target.closest("[data-ai-item]");
    if (aiItem) { await copyText(aiItem, await app.services.copyForAI([item], { scope: "item" }), "Prompt copied; paste it into your AI assistant", "prompt"); return; }
    const copy = target.closest(".copy-summary");
    if (copy) {
      await copyText(copy, await app.services.copySummary(item), "Summary copied", "summary");
      return;
    }
    if (target.closest(".ris-download")) {
      const { filename, text } = await app.services.ris([item]);
      download(filename, new Blob([text], { type: "application/x-research-info-systems" }));
      card.querySelector(".copy-status").textContent = "Zotero file downloaded. Open it to add the paper to Zotero.";
      const menu = target.closest(".item-more"); if (menu) menu.open = false;
    }
  });
  // One More menu at a time; outside click or Escape closes it.
  root.addEventListener("toggle", (event) => {
    if (event.target.matches?.(".item-more") && event.target.open) $$(".item-more[open]", root).forEach((m) => { if (m !== event.target) m.open = false; });
  }, true);
}

async function updateStats() {
  try {
    const stats = await app.services.feedbackStats();
    if ($("#learning-summary-message")) $("#learning-summary-message").textContent = learningMessage(stats);
    if ($("#ranking-counts")) {
      $("#ranking-counts").hidden = !stats.signed;
      $("#vote-good").textContent = stats.good; $("#vote-bad").textContent = stats.bad; $("#vote-signed").textContent = stats.signed;
      $("#vote-threshold-part")?.toggleAttribute("hidden", stats.signed >= stats.threshold);
    }
    if (app.digest && $("#usefulness-summary")) {
      const line = usefulnessLine(app.digest.items);
      $("#usefulness-summary").textContent = line; $("#usefulness-summary").hidden = !line;
    }
  } catch { /* counts refresh on the next page */ }
}

let progressHandler;
function wireReadingProgress() {
  window.removeEventListener("scroll", progressHandler);
  progressHandler = () => {
    const bar = $("#reading-progress"); if (!bar) return;
    const content = $("#digest-content");
    const rect = content.getBoundingClientRect();
    const span = Math.max(1, rect.height - innerHeight * 0.6);
    const pct = Math.max(0, Math.min(100, Math.round((-rect.top + innerHeight * 0.4) / span * 100)));
    $("#reading-progress-fill").style.width = `${pct}%`;
    $("#reading-progress-leaf").style.left = `${pct}%`;
    bar.setAttribute("aria-valuenow", String(pct)); bar.setAttribute("aria-valuetext", `${pct}% of digest read`);
    $("#back-to-top").hidden = scrollY < innerHeight;
  };
  window.addEventListener("scroll", progressHandler, { passive: true });
  progressHandler();
}

let keyHandler;
function wireKeyboard(root) {
  document.removeEventListener("keydown", keyHandler);
  keyHandler = (event) => {
    if (app.route?.page !== "digest" || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest?.("input, select, textarea, #display-menu, dialog")) return;
    const cards = $$(".item", root).filter((c) => !c.hidden && c.closest(".section-block")?.open !== false);
    const current = document.activeElement?.closest?.(".item");
    const index = cards.indexOf(current);
    if (event.key === "j" || event.key === "k") {
      const next = cards[event.key === "j" ? Math.min(cards.length - 1, index + 1) : Math.max(0, index - 1)];
      if (next) { event.preventDefault(); $(".title-link", next).focus(); next.scrollIntoView({ block: "nearest" }); }
    } else if (current && /^[1-4]$/.test(event.key)) {
      event.preventDefault(); $$(".vote-btn", current)[Number(event.key) - 1].click();
    } else if (current && event.key === "s") { event.preventDefault(); $(".bookmark-btn:not(.known-btn)", current).click(); }
  };
  document.addEventListener("keydown", keyHandler);
}

// ============================================================================
// Saved page
// ============================================================================

async function renderSavedPage(route) {
  const query = String(route.params.q || "").trim().slice(0, 200);
  const page = Math.max(1, Number(route.params.page) || 1);
  const limit = 50;
  const { total, items } = await app.services.listSaved({ query, offset: (page - 1) * limit, limit });
  // Funding, calls and events marked Interested, soonest date first (first page, no search).
  const tracked = !query && page === 1 ? await app.services.trackedDeadlines().catch(() => []) : [];
  const pages = Math.max(1, Math.ceil(total / limit));
  const count = `${total} saved item${total === 1 ? "" : "s"}${query ? ` matching “${query}”` : ""}`;
  $("#desk").innerHTML = `<main class="wrap" id="page-content" tabindex="-1">
  <header class="saved-header"><div><h1>Saved reading</h1></div>
    <div class="saved-actions"><button class="btn" type="button" id="saved-export">Export</button><a class="btn" href="#/">Today’s digest</a><a class="btn" href="#/settings">Settings</a></div></header>
  ${renderTracked(tracked)}
  <form class="search-card" id="saved-search" role="search"><input name="q" type="search" value="${esc(query)}" placeholder="Search by title, author, DOI, source, or text" aria-label="Search saved reading"><button class="btn primary" type="submit">Search</button></form>
  <p class="archive-meta" id="archive-count">${esc(count)}</p>
  <div class="saved-list" id="saved-list">${items.map(renderSavedCard).join("")}</div>
  ${items.length ? "" : `<p class="empty">${query ? `No saved items match “${esc(query)}”.` : "Nothing saved yet. Use Save on any digest item to keep it here."}</p>`}
  <div id="pip-slot"></div>
  <details class="saved-rating-help"><summary>About ratings</summary><p>Ratings shape future digests. Hmmm and Not for me push similar papers down; the reason you pick tells DailyDigest whether it was the topic, the level or access.</p></details>
  ${pages > 1 ? `<nav class="pager" aria-label="Saved reading pages">${page > 1 ? `<a class="btn" href="${routeHash("saved", { params: { q: query, page: page - 1 } })}">Previous page</a>` : ""}<span>Page ${page} of ${pages}</span>${page < pages ? `<a class="btn" href="${routeHash("saved", { params: { q: query, page: page + 1 } })}">Next page</a>` : ""}</nav>` : ""}
</main>`;
  const root = $("#page-content");
  const byKey = new Map(items.map((it) => [it.key, it]));
  let remaining = total;
  $("#saved-export").addEventListener("click", async () => {
    await openData("backup");
    $('[data-export="saved"]').focus();
  });
  $("#saved-search").addEventListener("submit", (e) => { e.preventDefault(); go(routeHash("saved", { params: { q: e.target.q.value.trim() } })); });
  wireCards(root, byKey, { saved: true });
  wireTracked(root);
  if (route.params.show === "tracked" && $("#tracked")) { $("#tracked").scrollIntoView({ block: "start" }); $("#tracked").focus({ preventScroll: true }); }
  addPip(localToday(Date.now(), app.profile?.timeZone));
  root.addEventListener("click", async (event) => {
    const card = event.target.closest(".saved-card"); if (!card) return;
    const key = card.dataset.itemId;
    const removal = $(".saved-removal", card), state = $(".removal-state", card);
    if (event.target.closest(".remove-saved")) {
      state.textContent = "Removing…";
      try {
        await app.services.setSaved(key, false);
        $(".saved-content", card).hidden = true; $(".remove-saved", card).hidden = true; removal.hidden = false;
        state.textContent = "Removed from saved reading."; state.focus();
        remaining--; $("#archive-count").textContent = `${remaining} saved item${remaining === 1 ? "" : "s"}${query ? ` matching “${query}”` : ""}`;
      } catch (error) { if (!storageTrouble(error)) { removal.hidden = false; state.textContent = "Could not remove this item. Try again."; } }
    } else if (event.target.closest(".undo-saved")) {
      state.textContent = "Restoring…";
      try {
        await app.services.setSaved(key, true);
        $(".saved-content", card).hidden = false; $(".remove-saved", card).hidden = false; removal.hidden = true;
        toast("Restored to saved reading");
        remaining++; $("#archive-count").textContent = `${remaining} saved item${remaining === 1 ? "" : "s"}${query ? ` matching “${query}”` : ""}`;
      } catch (error) { if (!storageTrouble(error)) state.textContent = "Could not restore this item. Try again."; }
    }
  });
}

// Stop tracking keeps the row, so a slip is one click to undo.
function wireTracked(root) {
  const list = $("#tracked", root);
  if (!list) return;
  paintCountdowns(list);
  list.addEventListener("click", async (event) => {
    const row = event.target.closest(".tracked-row");
    if (!row) return;
    if (event.target.closest("[data-calendar]")) { await downloadCalendar(row.dataset.itemId, null); return; }
    const button = event.target.closest(".untrack-btn");
    if (!button) return;
    const tracked = row.dataset.tracked === "true";
    button.disabled = true;
    try {
      await app.services.setInterested(row.dataset.itemId, !tracked);
      row.dataset.tracked = tracked ? "false" : "true";
      button.textContent = tracked ? "Track again" : "Stop tracking";
      button.setAttribute("aria-pressed", tracked ? "false" : "true");
    } catch (error) { if (!storageTrouble(error)) button.textContent = "Not saved · try again"; }
    finally { button.disabled = false; }
  });
}

// ============================================================================
// Reading study page
// ============================================================================

async function renderStudyPage() {
  const stats = await app.services.feedbackStats();
  const rows = stats.useful.slice(0, 14);
  $("#desk").innerHTML = `<main class="wrap" id="page-content" tabindex="-1"><div class="card study-card">
    <nav class="settings-nav"><a class="btn" href="#/">Back to reading</a></nav>
    <h1>Useful research picks per digest</h1>
    <p class="lede">Each row counts the research cards shown in one saved digest. When a card includes several versions of a paper, its displayed version supplies the rating. “Useful” means Must read or Relevant. The same paper can appear in more than one digest.</p>
    ${rows.length ? `<table><caption>Up to 14 recent digests · current ratings</caption><thead><tr><th scope="col">Digest</th><th scope="col">Useful</th><th scope="col">Rated</th><th scope="col">Unrated</th></tr></thead><tbody>${rows.map((r) => `<tr><th scope="row"><a href="#/digest/${esc(r.digestId)}">${esc(r.digestId)}</a></th><td>${r.useful}</td><td>${r.rated}</td><td>${r.shown - r.rated}</td></tr>`).join("")}</tbody></table>`
      : `<p>No saved research slates yet. Rate papers after your next brew to build this study.</p>`}
    <p class="hint">Missing ratings and older neutral votes without an explicit grade count as unrated.</p>
  </div></main>`;
}

// ============================================================================
// Brew page
// ============================================================================

// A Brew button starts the brew once: reloading the brew page does not brew again.
function startBrewRoute(mode) {
  if (app.brewing) { go("#/brew"); return; }
  const token = Math.random().toString(36).slice(2);
  sessionStorage.setItem("dailydigest-brew-start", token);
  go(routeHash("brew", { params: { mode, start: token } }));
}

async function renderBrewPage(route) {
  if (app.brewing) {
    $("#desk").replaceChildren(app.brewing.page);
    return;
  }
  const modes = readingModes(app.profile?.sections);
  const mode = modes.some((m) => m.value === route.params.mode) ? route.params.mode : (app.profile?.readingMode || "usual");
  const list = await app.services.listDigests();
  $("#desk").innerHTML = `<main class="wrap" id="page-content" tabindex="-1"><div class="card brew-card">
  <section id="choice-panel">
    <div class="eyebrow">Your daily reading ritual</div>
    <h1>Choose your digest size</h1>
    <p class="lede">Every size checks the same sources and ranks them the same way; only the number of picks changes.</p>
    <form id="brew-form"><fieldset class="mode-fieldset"><legend>Digest size</legend><div class="mode-grid">
      ${modes.map((m) => `<div class="mode-option"><input id="mode-${m.value}" name="reading_mode" type="radio" value="${m.value}"${m.value === mode ? " checked" : ""}><label class="mode-card" for="mode-${m.value}"><span class="mode-icon" aria-hidden="true">${m.icon}</span><span class="mode-title">${m.label}</span><span class="mode-voice">${m.voice}</span><span class="mode-count">${m.count}</span></label></div>`).join("")}
    </div></fieldset>
    <p class="hint">Brewing runs in this browser. Keep this tab open until it finishes.</p>
    <button class="btn primary brew-button" id="brew-button" type="submit">Brew today’s digest</button></form>
  </section>
  <section id="progress-panel" hidden>
    <div class="cup" aria-hidden="true"><div class="steam s1"></div><div class="steam s2"></div><div class="steam s3"></div><div class="body"></div><div class="handle"></div></div>
    <h1 id="brew-title">Brewing your digest</h1>
    <div class="brew-progress"><span id="detail" aria-live="polite">Starting…</span><span id="brew-time" role="timer">0:00</span></div>
    <div class="progress-shell" id="progress-shell" role="progressbar" aria-label="Brewing progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="6"><div class="progress-bar" id="progress-bar" style="width: 6%"></div></div>
    <p class="serving-note" id="brew-note">Keep this tab open.${list.length ? " Your previous digest stays available until the new one is saved." : ""}</p>
    <p id="brew-deadlines" hidden></p>
    <div class="err" id="err" role="alert" hidden></div>
    <button class="btn retry" id="retry-button" type="button" hidden>Try again</button>
    <button class="btn retry" id="cancel-button" type="button">Stop before publishing</button>
  </section>
  <p>${list.length ? `<a href="#/digest/${esc(list[0].id)}">Read latest saved digest</a>` : `<a href="#/settings">Settings</a>`}</p>
</div></main>`;
  $("#brew-form").addEventListener("submit", (e) => { e.preventDefault(); runBrew(new FormData(e.target).get("reading_mode")); });
  $("#retry-button").addEventListener("click", () => runBrew(new FormData($("#brew-form")).get("reading_mode")));
  $("#cancel-button").addEventListener("click", () => {
    if (!app.brewing) return;
    app.brewing.controller.abort();
    $("#cancel-button").textContent = "Stop requested"; $("#cancel-button").disabled = true;
  });
  const token = route.params.start;
  if (token && sessionStorage.getItem("dailydigest-brew-start") === token) {
    sessionStorage.removeItem("dailydigest-brew-start");
    runBrew(mode);
  }
}

async function runBrew(mode) {
  if (app.brewing) return;
  // The reader may leave this page and return while the same worker is running.
  const page = $("#page-content");
  const find = selector => $(selector, page);
  const activity = $("#brew-activity"), status = $("#brew-status"), action = $("#brew-action");
  activity.hidden = true;
  action.textContent = "View progress";
  action.onclick = () => go("#/brew");
  find("#choice-panel").hidden = true; find("#progress-panel").hidden = false;
  const err = find("#err"); err.hidden = true; find("#retry-button").hidden = true;
  find("#cancel-button").hidden = false; find("#cancel-button").disabled = false; find("#cancel-button").textContent = "Stop before publishing";
  find("#brew-title").textContent = "Brewing your digest";
  find("#progress-panel").dataset.state = "";
  find("#brew-deadlines").hidden = true;
  find("#brew-note").hidden = false;
  const started = performance.now(), time = find("#brew-time");
  const updateTime = () => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  updateTime();
  const timer = setInterval(updateTime, 1000);
  let shown = 6;
  const onProgress = ({ stage, detail, fraction, emptyDeadlineSections: none }) => {
    const note = emptyDeadlineNote(none);
    if (note) {
      find("#brew-deadlines").hidden = false;
      find("#brew-deadlines").textContent = note;
    }
    if (detail) status.textContent = find("#detail").textContent = detail;
    shown = Math.max(shown, Math.round((fraction ?? 0) * 100));
    find("#progress-bar").style.width = `${shown}%`; find("#progress-shell").setAttribute("aria-valuenow", String(shown));
    if (stage === "done") setStatus("Digest ready");
  };
  setStatus("Brewing…");
  onProgress({ detail: "Starting…" });
  const controller = new AbortController();
  app.brewing = { controller, page };
  app.updates?.refresh();
  try {
    if (navigator.onLine === false) throw Object.assign(new Error("You’re offline. Your saved digests are still here; brew again when you’re back online."), { kind: "offline" });
    if ((app.profile?.readingMode || "usual") !== mode) {
      app.profile = await app.services.saveProfile({ ...app.profile, readingMode: mode });
    }
    const result = await app.services.brew({ mode, signal: controller.signal, onProgress });
    showFreshness(result.feedGeneratedAt);
    onProgress({ stage: "done", detail: "Ready", fraction: 1 });
    find("#cancel-button").hidden = true;
    const target = `#/digest/${result.digestId}`;
    if (app.route.page === "brew") go(target);
    else {
      status.textContent = "Your new digest is ready.";
      action.textContent = "Open digest";
      action.onclick = () => { activity.hidden = true; go(target); };
    }
  } catch (error) {
    const stopped = error.kind === "cancelled";
    const title = stopped ? "Brew stopped" : "This brew needs attention";
    const wording = stopped ? "Brew stopped before publication. Your saved digest is unchanged." : errorText(error);
    const saved = await app.services.listDigests().catch(() => null);
    const message = saved?.length === 0 ? firstBrewMessage(wording) : wording;
    setStatus(title);
    if (app.route.page !== "brew") {
      status.textContent = message;
      action.textContent = "Dismiss";
      action.onclick = () => { activity.hidden = true; };
    } else {
      find("#progress-panel").dataset.state = "paused";
      find("#brew-note").hidden = true;
      find("#cancel-button").hidden = true;
      find("#brew-title").textContent = title;
      find("#detail").textContent = stopped ? message : "Brew interrupted";
      if (!stopped) {
        err.textContent = message;
        if (message.startsWith("OpenAlex")) {
          const link = document.createElement("a");
          link.href = "#/settings?focus=openalex";
          link.textContent = "OpenAlex key settings";
          err.append(" ", link);
        }
        err.hidden = false;
      }
      find("#retry-button").hidden = false;
    }
    storageTrouble(error);
  } finally {
    clearInterval(timer);
    app.brewing = null;
    app.updates?.refresh();
    const button = $("#header-brew button");
    if (button) button.disabled = false;
  }
}

// ============================================================================
// Settings page (first use and returning)
// ============================================================================

const SECTION_SETTINGS = [
  { key: "industry", name: "Industry", aria: "Include Industry", count: "Maximum industry items", short: "Industry", desc: "Biotechnology companies, deals, products, and sector developments." },
  { key: "ai", name: "AI tools & methods", aria: "Include AI tools and methods", count: "Maximum AI items", short: "AI tools", desc: "Useful models, software, benchmarks, and scientific workflows." },
  { key: "regulatory", name: "Clinical & Regulatory", aria: "Include Clinical and Regulatory", count: "Maximum regulatory items", short: "Clinical", desc: "Clinical trials, approvals, safety updates, and policy changes." },
  { key: "world", name: "World news", aria: "Include World news", count: "Maximum world items", short: "World", desc: "Major events outside the scientific and biotechnology sections." },
  { key: "opportunities", name: "Funding & Opportunities", aria: "Include Funding and Opportunities", count: "Maximum opportunities items", short: "Funding", desc: "Grants for researchers in your country: Grants.gov and NIH (US), EU Funding & Tenders (EU and associated countries, including the UK and Switzerland), and national funders such as UKRI and SNSF. Not every funder is covered; check eligibility at the source." },
  { key: "events", name: "Events & Calls", aria: "Include Events and Calls", count: "Maximum events items", short: "Events", desc: "Conferences, workshops and courses (EMBL, EMBO, Keystone, Cold Spring Harbor, FASEB and others, in person and online), plus fellowships and awards such as MSCA, HFSP and EMBO. Not every organiser is covered; check dates and eligibility at the source." },
];
// "Your details for funding and event matching" (setup.html.j2), OpportunityProfile field names.
const OPPORTUNITY_FIELDS = [
  { key: "career_stage", id: "opportunity-career-stage", name: "opportunity_career_stage", label: "Career stage", placeholder: "Postdoctoral researcher", required: true },
  { key: "institution_type", id: "opportunity-institution-type", name: "opportunity_institution_type", label: "Institution type", placeholder: "Nonprofit university", required: true },
  { key: "country", id: "opportunity-country", name: "opportunity_country", label: "Current country", placeholder: "United States", required: true, autocomplete: "country-name" },
  { key: "applicant_role", id: "opportunity-applicant-role", name: "opportunity_applicant_role", label: "Applicant role", placeholder: "Fellow or co-investigator", required: true },
];
const OPPORTUNITY_PREFERENCES = [
  { key: "opportunity_types", id: "opportunity-types", label: "Opportunity types", placeholder: "grant, fellowship, travel support" },
  { key: "event_types", id: "event-types", label: "Event types", placeholder: "conference, workshop, course" },
  { key: "event_regions", id: "event-regions", label: "Event regions", placeholder: "North America, Europe, online" },
  { key: "event_formats", id: "event-formats", label: "Event formats", placeholder: "in person, online, hybrid" },
];
export function opportunityProfileForm(o, enabled) {
  const value = (key) => (Array.isArray(o?.[key]) ? o[key].join(",") : String(o?.[key] ?? ""));
  const field = (f, required) => `<div><label for="${f.id}">${esc(f.label)}</label><input id="${f.id}" name="${f.name || f.key}" type="text"${required ? " data-opportunity-required" : ""}${f.autocomplete ? ` autocomplete="${f.autocomplete}"` : ""} placeholder="${esc(f.placeholder)}" value="${esc(value(f.key))}"${enabled ? (required ? " required" : "") : " disabled"}></div>`;
  return `<div class="opportunity-profile" id="opportunity-profile"${enabled ? "" : " hidden"}>
        <h3>Your details for funding and event matching</h3>
        <p class="hint">Used only to match calls and events to you, and kept on this device. Your research topics are reused, so there’s no need to describe your research again. US funding searches send your research topics to Grants.gov and the NIH Guide.</p>
        <div class="field-grid">${OPPORTUNITY_FIELDS.map((f) => field(f, true)).join("")}</div>
        <details class="opportunity-advanced"><summary>Optional matching preferences</summary>
          <p class="hint">Add only constraints or preferences that apply to you.</p>
          <div class="field-grid">${OPPORTUNITY_PREFERENCES.map((f) => field(f, false)).join("")}
            <div><label for="minimum-lead-days">Minimum preparation time (days)</label><input id="minimum-lead-days" name="minimum_lead_days" type="number" min="0" max="365" value="${esc(o?.minimum_lead_days ?? 7)}"${enabled ? "" : " disabled"}></div>
          </div>
        </details>
      </div>`;
}
const csvList = (text) => String(text || "").split(",").map((x) => x.trim()).filter(Boolean);
const BACKENDS = [
  { value: "extractive", label: "Local extractive", title: "Extractive", lead: "recommended for the first run.", desc: "Free. No account, API key, or paid AI subscription." },
  { value: "api", label: "OpenAI-compatible API", title: "OpenAI-compatible API", lead: "optional richer summaries.", desc: "OpenAI, OpenRouter, Ollama, vLLM, or another compatible endpoint. Online providers use separate API billing.", url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { value: "anthropic", label: "Anthropic Claude API", title: "Anthropic Claude API", lead: "native Messages API.", desc: "Uses an Anthropic Console API key and API billing; a Claude chat subscription is not an API key.", url: "https://api.anthropic.com/v1", model: "claude-haiku-4-5-20251001" },
  { value: "claude_cli", label: "Signed-in Claude Code", title: "Signed-in Claude Code", desktop: true },
  { value: "codex_cli", label: "Signed-in Codex", title: "Signed-in Codex", desktop: true },
];
export function summaryMethods(connection = {}, selected = "") {
  const advertised = connection.connected && connection.capabilities?.summarize;
  const methods = BACKENDS.filter(b => !b.desktop);
  for (const backend of DESKTOP_METHODS) {
    const b = BACKENDS.find(m => m.value === backend);
    const value = "desktop:" + backend;
    const disabled = !Array.isArray(advertised) || !advertised.includes(backend);
    if (!b.desktop && disabled && selected !== value) continue;
    const label = b.title + " via desktop app";
    methods.push({ value, label, title: label, desktop: true, disabled,
      desc: disabled ? "Connect a desktop app that offers this method. Until then, summaries stay local."
        : "The desktop app uses its configured model. Keep it open while brewing." });
  }
  return methods;
}

const PROVIDER_HINT = { anthropic: "Recommended economical model: Claude Haiku 4.5.", api: "Online API accounts are billed separately from chat subscriptions." };

function settingsRow(id, title, value, tooltip, body, { open = false, cls = "settings-row settings-disclosure", valueId = "" } = {}) {
  return `<details class="${cls}" id="${id}"${open ? " open" : ""}><summary title="${esc(tooltip)}"><span>${esc(title)}</span><span${valueId ? ` id="${valueId}"` : ""} class="settings-value">${esc(value)}</span></summary>${body}</details>`;
}
const helpFor = (html, title = "") => `<details class="settings-help"><summary${title ? ` title="${esc(title)}"` : ""}>Help &amp; details</summary>${html}</details>`;
const HELP_ICON = '<svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.5"></circle><path d="M7.8 7.5a2.3 2.3 0 0 1 4.5.5c0 1.7-2.3 1.8-2.3 3.4M10 13.3v1"></path></svg>';

// Editable starting points. No topic expansion or search terms are added on load.
const SOFT_MATTER_EXAMPLES = [
  ["Colloids and polymers", "colloids, gels, emulsions, polymer networks, rheology"],
  ["Flow and jamming", "How do colloidal gels and concentrated suspensions flow, jam and yield under shear?"],
  ["Liquid crystals", "Orientational order, defects and phase transitions in nematic liquid crystals."],
  ["Active matter", "Collective motion and phase separation in active matter and self-propelled particles."],
  ["Hydrogels and elastomers", "Mechanical properties and swelling of crosslinked polymer networks, elastomers and hydrogels."],
  ["Biomolecular condensates", "Phase separation of biomolecules, coacervation and the material properties of protein condensates."],
];

export function focusExamples(row) {
  if (row.name.trim().toLowerCase() !== "soft matter") return "";
  return `<select data-focus-example aria-label="Try a Soft matter focus"${row.description ? " hidden" : ""}>
    <option value="">Try a Soft matter example…</option>
    ${SOFT_MATTER_EXAMPLES.map(([label, text]) => `<option value="${esc(text)}">${esc(label)}</option>`).join("")}
  </select>`;
}

async function renderSettingsPage(focusIndex) {
  const saved = await app.services.getProfile();
  const access = await app.services.openAlexAccess();
  const remembered = access === "saved";
  const firstUse = !saved;
  const imported = app.importedInterests;
  app.importedInterests = null;
  const base = { ...(saved || (await import("./services.mjs")).defaultProfile()), ...imported };
  const draft = JSON.parse(sessionStorage.getItem("dailydigest-topic-draft") || "null");
  // Topic rows: name, weight, aliases, description.
  let rows = (base.topics || []).map((t) => ({ name: t.name, weight: t.priority, aliases: t.aliases || "", description: t.description || "" }));
  if (!rows.length && draft?.length) rows = draft.map((name) => ({ name, weight: null, aliases: "" }));
  if (!rows.length) rows = [{ name: "", weight: 100, aliases: "", editing: true }];
  if (rows.some((r) => r.weight == null)) percentages(rows.map(() => 1)).forEach((w, i) => { rows[i].weight = w; });
  let weightsEdited = false;
  const profile = structuredClone(base);
  const methods = summaryMethods(await app.services.companionStatus(), profile.summary.backend);
  // A legacy CLI preference stays dormant until a desktop method is chosen.
  const selected = methods.find(m => m.value === profile.summary.backend) || methods[0];
  let downweight = [...(profile.downweight || [])];
  let removed = null;

  const sectionValue = () => ["Research", ...SECTION_SETTINGS.filter((s) => profile.sections[s.key]?.on).map((s) => s.short)].join(" · ");
  const desk = $("#desk");
  desk.innerHTML = `<main class="wrap" id="page-content" tabindex="-1"><div class="card">
  ${firstUse ? "" : `<nav class="settings-nav" aria-label="Settings navigation"><a class="btn" href="#/">← Back to today’s digest</a></nav>`}
  <h1>${firstUse ? "Welcome to DailyDigest" : "DailyDigest settings"}</h1>
  ${imported ? `<p class="lede" role="status">Review your imported interests. Saving replaces your topics and research preferences. Your other settings, ratings and saved items stay here.</p>` : firstUse ? `<p class="lede">Add a topic and brew. You can change everything later.</p>` : ""}
  <div class="errors" id="settings-errors" role="alert" aria-live="assertive" tabindex="-1" hidden></div>
  <form id="settings-form" class="settings-refined" novalidate>
    <div class="step topic-step">
      <h2>Research topics</h2>
      <div id="interests-label">What would you like to read about?</div>
      <p class="hint" id="topic-spelling-note">As you edit a topic in Setup, PubMed may receive its wording for a spelling check.</p>
      <div id="interest-editor" role="group" aria-labelledby="interests-label">
        <div class="interest-list-head" aria-hidden="true"><span></span><span>Priority</span><span></span></div>
        <div id="interest-rows"></div>
        <div id="topic-undo" role="status" hidden><span>Topic removed. </span><button type="button" class="btn" id="topic-undo-button">Undo</button></div>
        <div class="interest-actions"><button type="button" class="btn" id="add-interest">Add topic</button><button type="button" class="btn priority-control" id="even-interests">Distribute evenly</button><button type="button" class="btn priority-control" id="normalize-interests">Normalize to 100%</button><output class="priority-control" id="interest-total" aria-live="polite"></output><details id="priority-options" class="settings-disclosure"><summary>Balance priorities</summary><p class="hint">Priorities guide relative emphasis, not paper counts. Valid edits redistribute the other topics proportionally. Keep a total of 100%.</p></details></div>
      </div>
      ${firstUse ? `<details id="profile-examples" class="settings-help"><summary>Use an example</summary><div class="example-start"><label for="example-discipline">Field</label>
        <select id="example-discipline"><option value="biomolecular">Biomolecular research</option><option value="engineering">Materials &amp; engineering</option><option value="chemistry">Chemistry &amp; catalysis</option><option value="ecology">Ecology &amp; environment</option><option value="astronomy">Physics &amp; astronomy</option></select>
        <button class="btn" id="use-example-profile" type="button">Load example</button></div></details><p class="example-note" id="example-note" role="status"></p>` : ""}
      <details class="settings-disclosure settings-help settings-topic-help" id="search-tips"><summary aria-label="Research topic help" title="How priorities, search terms and wording checks work.">${HELP_ICON}</summary>
        <div class="settings-topic-help-body"><p class="hint">Priorities set relative emphasis. Other names can add established abbreviations or synonyms to searches.</p><p class="hint">After you finish typing, only the topic name is checked with PubMed. Suggestions appear beside the topic; your wording changes only if you accept one. PubMed may not recognize specialist terms from every field.</p>
        <aside id="browser-storage-note" class="browser-storage-note" aria-label="Your data in this browser"><p>Saved in this browser. Other browsers and profiles have separate data. <button type="button" class="btn" data-shell-action="backup">Backup &amp; transfer</button><button type="button" class="btn" data-shell-action="guide">Quick guide</button></p></aside></div>
      </details>
    </div>
    ${firstUse && !imported ? `<div class="settings-actions"><p class="hint" id="settings-save-status" role="status" aria-live="polite"></p><button class="brew" type="submit" data-after="brew">Brew</button></div><h2 class="optional-settings-label">Optional settings</h2>` : ""}
    ${settingsRow("digest-sections", "Digest sections", sectionValue(), "Choose sections and maximum items. Research is always included.", `<div class="step">
      <p class="hint">Research is always included. Turn on any other sections you want.</p>
      <div class="section-options">
        <div class="section-option section-required"><div><div class="section-heading"><strong class="section-name">Research</strong><span class="always-included">Always included</span></div><p class="section-desc">Papers and findings matched to your research interests.</p></div>
          <div class="count-field"><label for="top_research">Maximum research items</label><input id="top_research" name="top_research" type="number" min="1" max="30" required value="${esc(profile.topResearch)}"></div></div>
        ${SECTION_SETTINGS.map((s) => `<div class="section-option"><div><div class="section-heading"><span class="switch"><input id="include_${s.key}" name="include_${s.key}" type="checkbox" value="true" role="switch" aria-label="${esc(s.aria)}"${profile.sections[s.key]?.on ? " checked" : ""}><label class="switch-track" for="include_${s.key}" aria-hidden="true"></label></span><label class="section-name" for="include_${s.key}">${esc(s.name)}</label></div><p class="section-desc">${esc(s.desc)}</p></div>
          <div class="count-field"><label for="top_${s.key}">${esc(s.count)}</label><input id="top_${s.key}" name="top_${s.key}" type="number" min="${profile.sections[s.key]?.on ? 1 : 0}" max="30" value="${esc(profile.sections[s.key]?.max ?? 0)}"${profile.sections[s.key]?.on ? "" : " disabled"}></div></div>`).join("")}
      </div>
      <div class="hint">The numbers are maximums. A digest shows fewer when there aren’t enough strong matches.</div>
      <label class="article-type-check"><input type="checkbox" name="publication_enrichment" value="true" aria-describedby="article-type-hint"${profile.publicationEnrichment ? " checked" : ""}> Verify article types online</label>
      <p class="hint" id="article-type-hint">Looks up each pick’s DOI in Europe PMC and Crossref to tell reviews, comments and corrections apart from research papers. Only DOIs are sent; your profile and ratings stay here.</p>
      ${opportunityProfileForm(profile.opportunityProfile, Boolean(profile.sections.opportunities?.on || profile.sections.events?.on))}</div>`)}
    ${settingsRow("summary-options", "Summaries", selected.label, "Choose local summaries or an explicitly configured provider.", `
      ${helpFor(`<p class="hint">Local extractive summaries are made in this browser. API methods send a short excerpt of each pick to the provider you choose. To use Claude Code or Codex, open Website in the desktop app’s settings and choose Connect Reader. Then select a desktop method here.</p>`)}
      <div class="settings-provider-choice"><label for="summary-backend">Method</label>
      <select id="summary-backend" name="llm_backend">${methods.map((b) => `<option value="${b.value}"${b.value === selected.value ? " selected" : ""}${b.disabled ? " disabled" : ""}>${esc(b.title)}</option>`).join("")}</select></div>
      <p class="hint" id="backend-desc"></p>
      <p class="hint" data-companion-note hidden></p>
      <details class="settings-disclosure"><summary>What does an AI provider receive?</summary><p class="hint">For each pick: its title, source, section, date, an internal ID, up to 1,500 characters of the abstract, and short contribution, claim and evidence labels (which may name your topics). Desktop methods also send authors and article URLs to the linked app. For personalisation: up to 20 of your topics and the first 400 characters of your research goal. A catch-up briefing adds up to 60 titles and sources and how many days you were away. Local extractive sends nothing.</p></details>
      <div class="api-fields" id="api-fields">
        <div id="api-auth-fields">
          <label for="llm_base_url">Base URL</label><input type="url" id="llm_base_url" name="llm_base_url" value="${esc(profile.summary.baseUrl)}">
          <label for="llm_api_key">API key</label><input type="password" id="llm_api_key" name="llm_api_key" placeholder="Provider API key" value="${profile.summary.hasKey ? "***" : ""}" autocomplete="off">
          ${profile.summary.hasKey ? `<label class="article-type-check"><input type="checkbox" name="remove_llm_api_key" value="true"> Remove the saved API key</label>` : ""}
          <p class="hint">An API key entered here is saved in this browser. To keep it on your own computer instead, set it up in the desktop app. Backups leave keys out unless you choose to include them.</p>
        </div>
        <label for="llm_model">Model</label><input type="text" id="llm_model" name="llm_model" value="${esc(profile.summary.model)}">
        <div class="hint" id="provider-hint"></div>
        <div id="connection-check-controls"><button class="btn" type="button" id="test-api-connection">Test API connection</button>
          <p class="hint" id="connection-check-note">Only when clicked: tests the API directly from this browser with a small request that may be billed. Testing does not save settings.</p>
          <p class="hint" id="connection-check-status" role="status" aria-live="polite"></p></div>
      </div>`, { cls: "step settings-disclosure settings-row", valueId: "summary-current" })}
    ${access === null ? "" : settingsRow("openalex-settings", "OpenAlex access", remembered ? "Saved in this browser" : access ? "This page only" : "Optional", "Use your own key when anonymous searches are busy.", `
      <label for="openalex-key">OpenAlex API key</label>
      <input id="openalex-key" type="password" autocomplete="off" aria-describedby="openalex-hint" placeholder="${access ? "Leave blank to keep this key" : "Optional"}">
      <p class="hint" id="openalex-hint">If anonymous searches are busy, use a <a href="https://openalex.org/settings/api-key" target="_blank" rel="noopener noreferrer">free OpenAlex key</a>. Sent only to OpenAlex. By default, reloading clears it.</p>
      <label><input type="checkbox" id="remember-openalex-key" autocomplete="off" ${remembered ? "checked" : ""} aria-describedby="openalex-privacy"> Remember this key in this browser</label>
      <p class="hint" id="openalex-privacy">Private devices only. Other pages on this host can read the key. Backups exclude it.${remembered ? ' Uncheck and save to keep it only until reload.' : ''}</p>
      ${access ? '<label><input type="checkbox" id="remove-openalex-key" autocomplete="off"> Remove this key when saving</label>' : ""}`)}
    ${settingsRow("author-settings", "Researchers to follow", "", "Follow full researcher names. Ambiguous identities are not guessed.", `
      <label for="authors_of_interest">Researchers to follow</label>
      <textarea id="authors_of_interest" name="authors_of_interest" rows="3" placeholder="A researcher’s full name&#10;Another researcher’s full name">${esc(profile.authors)}</textarea>
      ${helpFor(`<p class="hint" id="authors-hint">Use full names. Unique exact-name matches are searched in OpenAlex; ambiguous names are skipped. Labs match author bylines only. See identity checks under the digest’s source details.</p>`)}`)}
    ${settingsRow("advanced-interests", "Examples & background", "", "Add useful paper titles and background topics to refine matching.", `
      <label for="seed_works">Paper titles, descriptions, or DOIs</label>
      <textarea id="seed_works" name="seed_works" rows="3" aria-describedby="seed-works-hint" placeholder="A paper title you found useful&#10;Another title, or a short description of the work">${esc(profile.seedWorks)}</textarea>
      <p class="hint" id="seed-works-hint">One per line. Paste a title, a short description, or a DOI. Saving looks up DOIs in this desk’s local archive.</p>
      <label for="context_keywords">Background interests</label>
      <textarea id="context_keywords" name="context_keywords" rows="3" aria-describedby="context-keywords-hint" placeholder="A nearby field to stay informed about&#10;A background method or research area">${esc(profile.contextKeywords)}</textarea>
      <p class="hint" id="context-keywords-hint">Topics to stay informed about with less influence on research relevance than your core interests.</p>
      ${helpFor(`<p class="hint">One entry per line, up to 20 entries of 300 characters in each field. These refine matching; they do not guarantee a pick.</p>`)}`)}
    ${settingsRow("profile-options", "About you", "", "Your current goal, name and topics to see less often.", `
      <label for="bio">Current research or learning goal (optional)</label>
      <textarea id="bio" name="bio" rows="2" aria-describedby="bio-hint" placeholder="I’m learning how ... works and need clear reviews.&#10;I’m developing ... and looking for methods I can use.">${esc(profile.bio)}</textarea>
      <div class="hint" id="bio-hint">What would make a paper useful for your current work?</div>
      <div class="field-grid"><div><label for="name">First name</label><input id="name" name="name" type="text" autocomplete="given-name" placeholder="Ada" value="${esc(profile.name)}"></div></div>
      <label for="dw-text">Topics to see less often</label>
      <div class="chip-input" id="dw-input"><input type="text" id="dw-text" placeholder="e.g. cryptocurrency, stock market predictions" aria-describedby="downweight-hint"></div>
      <div class="hint" id="downweight-hint">Type a topic and press comma or Enter. Picks mentioning these topics appear less often. Examples are not saved automatically.</div>`)}
    ${firstUse && !imported ? "" : `<div class="settings-actions"><p class="hint" id="settings-save-status" role="status" aria-live="polite"></p><button class="brew" type="submit" data-after="save">${imported ? "Save interests" : "Save changes"}</button><button class="btn" type="button" id="cancel-settings">${imported ? "Cancel import" : "Reset changes"}</button></div>`}
  </form></div><div id="pip-slot"></div></main>`;

  const form = $("#settings-form");
  $("#remove-openalex-key")?.addEventListener("change", (event) => {
    $("#openalex-key").disabled = $("#remember-openalex-key").disabled = event.target.checked;
  });
  const status = $("#settings-save-status");
  const markDirty = () => { app.settingsDirty = true; if (!firstUse) status.textContent = "Unsaved changes."; updateSummaries(); };

  // ---- Topic rows ----
  const rowsEl = $("#interest-rows");
  function renderRows(focus) {
    rowsEl.innerHTML = rows.map((r, i) => `<div class="interest-row${r.editing ? " editing" : ""}" data-row="${i}">
      <div class="interest-heading"><div><span class="interest-title" data-interest-title${r.editing ? " hidden" : ""}>${esc(r.name || "New topic")}</span>
        <label class="interest-name-field"${r.editing ? "" : " hidden"}>Topic<input data-interest-name aria-describedby="topic-spelling-note" aria-label="Research topic ${i + 1}" type="text" required maxlength="160" placeholder="e.g. battery materials" value="${esc(r.name)}"></label></div>
        <label class="interest-weight-label"><span class="sr-only">Priority percentage</span><span class="interest-weight-wrap"><input data-interest-weight type="number" min="1" max="${101 - rows.length}" step="1" required aria-label="Priority percentage ${i + 1}" value="${esc(r.weight)}"><span aria-hidden="true">%</span></span></label>
        <button class="interest-edit-button" data-interest-edit type="button" aria-expanded="${!!r.editing}" aria-label="${r.editing ? "Finish editing" : "Edit"} research topic ${i + 1}" aria-controls="interest-edit-${i + 1}">${r.editing ? "Done" : "Edit"}</button></div>
      <div class="interest-edit-panel" id="interest-edit-${i + 1}"${r.editing ? "" : " hidden"}>
        <details class="topic-aliases"${r.aliases || r.description ? " open" : ""}>
          <summary>Other names &amp; focus (optional)</summary>
          <label>Other names, one per line<textarea data-interest-aliases rows="2" maxlength="500" aria-label="Other names, one per line, topic ${i + 1}" placeholder="e.g. quantum error correction&#10;QEC">${esc(r.aliases)}</textarea></label>
          <label>Topic focus<textarea data-interest-description rows="2" maxlength="600" placeholder="Which methods or questions matter to you?">${esc(r.description || "")}</textarea></label>
          <div class="focus-examples">${focusExamples(r)}</div>
          <p class="hint">Use a question or a few terms for local matching. Other names can go to PubMed, OpenAlex and enabled funding searches.</p>
        </details>
        <button class="interest-remove-button" data-interest-remove type="button" aria-label="Remove research topic ${i + 1}">Remove topic</button>
      </div>
      <div class="interest-spelling" aria-busy="false"${r.spelling ? "" : " hidden"}><p class="hint" aria-live="polite">${esc(r.spelling?.text || "")}</p><div class="interest-actions"><button type="button" class="btn" data-spell-accept${r.spelling?.suggestion ? "" : " hidden"}>Use suggestion</button><button type="button" class="btn" data-spell-keep${r.spelling?.suggestion ? "" : " hidden"}>Keep wording</button><button type="button" class="btn" data-spell-retry${r.spelling?.retry ? "" : " hidden"}>Retry</button></div></div>
    </div>`).join("");
    const total = priorityTotal(rows.map((r) => r.weight));
    $("#interest-total").textContent = total.text;
    $("#interest-editor").classList.toggle("single-topic", rows.length === 1 && total.valid);
    $("#add-interest").disabled = rows.length >= 10;
    if (focus) rowsEl.querySelector(`[data-row="${focus.row}"] ${focus.sel}`)?.focus();
  }
  renderRows();
  const rowOf = (el) => Number(el.closest("[data-row]")?.dataset.row);
  function editTopic(i, focus = false) {
    const r = rows[i];
    r.snapshot = { name: r.name, aliases: r.aliases, description: r.description };
    r.editing = true;
    renderRows({ row: i, sel: "[data-interest-name]" });
    if (focus) {
      const field = $(`[data-row="${i}"] [data-interest-description]`, rowsEl);
      field.closest("details").open = true;
      field.focus();
      field.scrollIntoView({ block: "center" });
    }
  }
  const spellTimers = new Map(), spellCache = new Map();
  let lastSpellAt = 0;
  rows.forEach((r) => { r.checked = r.name.trim(); }); // loaded topics are never auto-checked
  async function checkSpelling(i) {
    const r = rows[i]; if (!r || !r.name.trim()) return;
    const name = r.name.trim();
    if (rows.some((o, j) => j !== i && o.name.trim().toLowerCase() === name.toLowerCase())) { r.spelling = { text: "Another topic already uses that name." }; renderRows(); return; }
    if (r.checked === name) return; // loaded and already-checked wording is not sent again
    r.checked = name;
    try {
      // Requests at least 350 ms apart; answers are cached for the page.
      let suggestion = spellCache.get(name.toLowerCase());
      if (suggestion === undefined) {
        const wait = lastSpellAt + 350 - Date.now();
        if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
        lastSpellAt = Date.now();
        ({ suggestion = null } = await app.services.checkTopicWording(name));
        spellCache.set(name.toLowerCase(), suggestion);
      }
      if (rows[i] !== r || r.name.trim() !== name) return;
      r.spelling = suggestion ? { text: `PubMed suggests “${suggestion}”.`, suggestion } : null;
    } catch { r.checked = null; r.spelling = { text: "Couldn’t check spelling.", retry: true }; }
    renderRows();
  }
  rowsEl.addEventListener("input", (e) => {
    const i = rowOf(e.target); const r = rows[i];
    if (e.target.matches("[data-interest-name]")) {
      r.name = e.target.value; r.spelling = null; markDirty();
      $(".focus-examples", e.target.closest("[data-row]")).innerHTML = focusExamples(r);
      clearTimeout(spellTimers.get(i));
      if (!e.isComposing) spellTimers.set(i, setTimeout(() => checkSpelling(i), 700));
    } else if (e.target.matches("[data-interest-aliases]")) { r.aliases = e.target.value; markDirty(); }
    else if (e.target.matches("[data-interest-description]")) {
      r.description = e.target.value;
      const example = $("[data-focus-example]", e.target.closest("[data-row]"));
      if (example) example.hidden = !!r.description;
      markDirty();
    }
    else if (e.target.matches("[data-interest-weight]")) { r.weight = e.target.value === "" ? "" : Number(e.target.value); markDirty(); $("#interest-total").textContent = priorityTotal(rows.map((x) => x.weight)).text; }
  });
  rowsEl.addEventListener("compositionend", (e) => {
    if (e.target.matches("[data-interest-name]")) { const i = rowOf(e.target); clearTimeout(spellTimers.get(i)); spellTimers.set(i, setTimeout(() => checkSpelling(i), 700)); }
  });
  rowsEl.addEventListener("focusout", (e) => {
    if (e.target.matches("[data-interest-name]")) { const i = rowOf(e.target); clearTimeout(spellTimers.get(i)); checkSpelling(i); }
  });
  rowsEl.addEventListener("change", (e) => {
    if (e.target.matches("[data-focus-example]") && e.target.value) {
      const field = $("[data-interest-description]", e.target.closest("[data-row]"));
      if (!field.value) {
        field.value = e.target.value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      }
      e.target.value = "";
      return;
    }
    if (!e.target.matches("[data-interest-weight]")) return;
    const i = rowOf(e.target);
    const next = commitPriority(rows.map((r) => r.weight), i, Number(e.target.value));
    if (next) { next.forEach((w, k) => { rows[k].weight = w; }); weightsEdited = true; }
    renderRows();
  });
  rowsEl.addEventListener("keydown", (e) => {
    if (!e.target.matches("[data-interest-name]")) return;
    const i = rowOf(e.target);
    if (e.key === "Enter") { e.preventDefault(); if (rows[i].name.trim()) { rows[i].editing = false; renderRows({ row: i, sel: "[data-interest-edit]" }); checkSpelling(i); } }
    if (e.key === "Escape" && rows[i].snapshot) { Object.assign(rows[i], rows[i].snapshot, { editing: false }); renderRows({ row: i, sel: "[data-interest-edit]" }); }
  });
  rowsEl.addEventListener("click", (e) => {
    const i = rowOf(e.target); const r = rows[i]; if (!r) return;
    if (e.target.closest("[data-interest-edit]")) {
      if (r.editing && r.name.trim()) { r.editing = false; renderRows({ row: i, sel: "[data-interest-edit]" }); }
      else editTopic(i);
    } else if (e.target.closest("[data-interest-remove]")) {
      removed = { row: rows[i], index: i, weights: rows.map((x) => x.weight) };
      rows.splice(i, 1);
      if (rows.length) percentages(rows.map((x) => Math.max(1, Number(x.weight) || 1))).forEach((w, k) => { rows[k].weight = w; });
      else rows.push({ name: "", weight: 100, aliases: "", editing: true });
      $("#topic-undo").hidden = false; markDirty(); renderRows();
      $("#topic-undo-button").focus();
    } else if (e.target.closest("[data-spell-accept]")) { r.name = r.spelling.suggestion; r.checked = r.name; r.spelling = null; markDirty(); renderRows(); }
    else if (e.target.closest("[data-spell-keep]")) { r.spelling = null; renderRows(); }
    else if (e.target.closest("[data-spell-retry]")) { r.spelling = null; r.checked = null; checkSpelling(i); }
  });
  $("#topic-undo-button").addEventListener("click", () => {
    if (!removed) return;
    if (rows.length === 1 && !rows[0].name.trim()) rows.length = 0;
    rows.splice(removed.index, 0, removed.row);
    if (rows.length === removed.weights.length) removed.weights.forEach((w, k) => { rows[k].weight = w; });
    else percentages(rows.map((x) => Math.max(1, Number(x.weight) || 1))).forEach((w, k) => { rows[k].weight = w; });
    removed = null; $("#topic-undo").hidden = true; markDirty(); renderRows();
  });
  $("#add-interest").addEventListener("click", () => {
    if (rows.length >= 10) return;
    const weights = weightsAfterAdd(rows.map((r) => r.weight), weightsEdited);
    rows.push({ name: "", weight: 1, aliases: "", editing: true });
    weights.forEach((w, k) => { rows[k].weight = w; });
    markDirty(); renderRows({ row: rows.length - 1, sel: "[data-interest-name]" });
  });
  $("#even-interests").addEventListener("click", () => { percentages(rows.map(() => 1)).forEach((w, k) => { rows[k].weight = w; }); weightsEdited = false; markDirty(); renderRows(); });
  $("#normalize-interests").addEventListener("click", () => { percentages(rows.map((r) => Math.max(0, Number(r.weight) || 0))).forEach((w, k) => { rows[k].weight = w; }); weightsEdited = true; markDirty(); renderRows(); });
  $("#priority-options").addEventListener("toggle", (e) => $("#interest-editor").classList.toggle("show-priorities", e.target.open));
  $("#use-example-profile")?.addEventListener("click", (e) => {
    if (rows.some((r) => r.name.trim())) return;
    rows = EXAMPLES[$("#example-discipline").value].map((name) => ({ name, weight: 1, aliases: "" }));
    percentages(rows.map(() => 1)).forEach((w, k) => { rows[k].weight = w; });
    e.target.disabled = true;
    $("#example-note").textContent = "Example loaded. Make it your own, then save when you’re ready.";
    markDirty(); renderRows();
  });

  // ---- Sections ----
  for (const s of SECTION_SETTINGS) {
    const toggle = $(`#include_${s.key}`), count = $(`#top_${s.key}`);
    toggle.addEventListener("change", () => {
      count.disabled = !toggle.checked; count.min = toggle.checked ? "1" : "0";
      if (toggle.checked && !(Number(count.value) >= 1)) count.value = "1";
      profile.sections[s.key] = { on: toggle.checked, max: Number(count.value) || 0 }; markDirty();
    });
    count.addEventListener("input", () => { profile.sections[s.key] = { on: toggle.checked, max: Number(count.value) || 0 }; markDirty(); });
  }
  // The matching details show, and are required, only while funding or events is on.
  const opportunityPanel = $("#opportunity-profile");
  function refreshOpportunityProfile() {
    const enabled = ["opportunities", "events"].some((k) => $(`#include_${k}`).checked);
    opportunityPanel.hidden = !enabled;
    $$("input, textarea", opportunityPanel).forEach((field) => { field.disabled = !enabled; });
    $$("[data-opportunity-required]", opportunityPanel).forEach((field) => { field.required = enabled; });
  }
  for (const k of ["opportunities", "events"]) $(`#include_${k}`).addEventListener("change", refreshOpportunityProfile);
  refreshOpportunityProfile();

  // ---- Summaries ----
  const backendSelect = $("#summary-backend");
  let lastBackend = backendSelect.value, methodChanged = false;
  function refreshBackend() {
    const b = methods.find((x) => x.value === backendSelect.value);
    const prev = methods.find((x) => x.value === lastBackend);
    $("#backend-desc").textContent = b.desc;
    $("#api-fields").hidden = !["api", "anthropic"].includes(b.value);
    $("#api-auth-fields").hidden = !["api", "anthropic"].includes(b.value);
    $("#connection-check-controls").hidden = !["api", "anthropic"].includes(b.value);
    $("#provider-hint").textContent = PROVIDER_HINT[b.value] || "";
    $("#llm_base_url").placeholder = b.url || "https://api.openai.com/v1";
    $("#llm_model").placeholder = b.model || "";
    if (b.url && (!$("#llm_base_url").value || $("#llm_base_url").value === prev?.url)) $("#llm_base_url").value = b.url;
    if (b.model && (!$("#llm_model").value || $("#llm_model").value === prev?.model)) $("#llm_model").value = b.model;
    const note = $("[data-companion-note]");
    note.hidden = !b.desktop;
    note.textContent = "On Brew, the app receives selected articles and a short profile for the chosen AI provider. Missing summaries use local extracts.";
    lastBackend = b.value;
  }
  refreshBackend();
  backendSelect.addEventListener("change", () => { methodChanged = true; refreshBackend(); markDirty(); });
  $("#test-api-connection").addEventListener("click", async () => {
    const out = $("#connection-check-status");
    out.textContent = "Testing this API connection…";
    try {
      const r = await app.services.testSummaryConnection({ backend: backendSelect.value, baseUrl: $("#llm_base_url").value.trim(), model: $("#llm_model").value.trim(), apiKey: $("#llm_api_key").value });
      out.textContent = r.message;
    } catch { out.textContent = "Connection test unavailable. Check your settings and try again."; }
  });

  // ---- Chips: topics to see less often ----
  const dwInput = $("#dw-text");
  function renderChips() {
    $$(".chip", $("#dw-input")).forEach((c) => c.remove());
    for (const topic of downweight) {
      const chip = document.createElement("button");
      chip.type = "button"; chip.className = "chip"; chip.textContent = `${topic} ✕`; chip.setAttribute("aria-label", `Remove ${topic}`);
      chip.addEventListener("click", () => { downweight = downweight.filter((t) => t !== topic); markDirty(); renderChips(); dwInput.focus(); });
      dwInput.before(chip);
    }
  }
  const addChip = (value) => { const v = value.trim().replace(/,$/, "").trim(); if (v && !downweight.includes(v)) { downweight.push(v); markDirty(); renderChips(); } dwInput.value = ""; };
  dwInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addChip(dwInput.value); }
    else if (e.key === "Backspace" && !dwInput.value && downweight.length) { downweight.pop(); markDirty(); renderChips(); }
  });
  dwInput.addEventListener("blur", () => addChip(dwInput.value));
  renderChips();

  // ---- Live row values ----
  function updateSummaries() {
    const val = (id, text) => { const el = $(`#${id} > summary .settings-value`); if (el) el.textContent = text; };
    const on = SECTION_SETTINGS.filter((s) => $(`#include_${s.key}`).checked);
    val("digest-sections", on.length ? ["Research", ...on.map((s) => s.short)].join(" · ") : "Research only · add funding, events and more");
    val("summary-options", methods.find((b) => b.value === backendSelect.value)?.label || "");
    const authors = $("#authors_of_interest").value.split("\n").filter((l) => l.trim()).length;
    val("author-settings", authors ? `${authors} researcher${authors === 1 ? "" : "s"}` : "None yet");
    const seeds = $("#seed_works").value.split("\n").filter((l) => l.trim());
    const dois = seeds.filter((l) => doiFromQuery(l)).length;
    const background = $("#context_keywords").value.split("\n").filter((l) => l.trim()).length;
    const parts = [seeds.length - dois ? `${seeds.length - dois} example${seeds.length - dois === 1 ? "" : "s"}` : "", dois ? `${dois} DOI${dois === 1 ? "" : "s"} to look up` : "", background ? `${background} background topic${background === 1 ? "" : "s"}` : ""].filter(Boolean);
    val("advanced-interests", parts.length ? parts.join(" · ") : "Papers you liked, nearby fields");
    const bio = $("#bio").value.trim();
    val("profile-options", bio ? (bio.length > 72 ? `${bio.slice(0, 71)}…` : bio) : "Your goal, name, topics to see less");
  }
  updateSummaries();
  form.addEventListener("input", (e) => { if (!e.target.closest("#interest-rows")) markDirty(); });
  $("#cancel-settings")?.addEventListener("click", async () => {
    app.settingsDirty = false;
    if (imported && firstUse) { go("#/welcome"); return; }
    await renderSettingsPage();
    $("#settings-save-status").textContent = "Form reset.";
  });
  for (const b of $$("[data-shell-action]", form)) b.addEventListener("click", () => (b.dataset.shellAction === "guide" ? openGuide() : openData("backup")));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const after = event.submitter?.dataset.after || (firstUse && !imported ? "brew" : "save");
    const errorsBox = $("#settings-errors");
    const fail = (messages, field) => {
      errorsBox.innerHTML = `<ul>${messages.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>`;
      errorsBox.hidden = false;
      status.textContent = "Changes have not been saved. Correct the highlighted fields.";
      $$(".settings-row", form).forEach((d) => { d.open = true; });
      if (field) { const el = form.querySelector(`[name="${field}"], #${field}`); el?.closest("details")?.setAttribute("open", ""); }
      errorsBox.focus();
      setStatus("Settings need correction · changes have not been saved.");
    };
    const total = priorityTotal(rows.map((r) => r.weight));
    if (rows.length > 1 && !total.valid) { $("#priority-options").open = true; $("#interest-editor").classList.add("show-priorities"); fail(["Use whole-number percentages totaling 100% for your research interests."]); return; }
    const fd = new FormData(form);
    const apiKey = fd.get("llm_api_key");
    const next = {
      ...profile, name: String(fd.get("name") || "").trim(),
      topics: rows.filter((r) => r.name.trim()).map((r) => ({ name: r.name.trim(), priority: rows.length > 1 ? Number(r.weight) : 100, aliases: r.aliases, description: r.description || "" })),
      bio: String(fd.get("bio") || ""), seedWorks: String(fd.get("seed_works") || ""), authors: String(fd.get("authors_of_interest") || ""),
      contextKeywords: String(fd.get("context_keywords") || ""), downweight,
      topResearch: Number(fd.get("top_research")),
      sections: Object.fromEntries(SECTION_SETTINGS.map((s) => [s.key, { on: $(`#include_${s.key}`).checked, max: Number($(`#top_${s.key}`).value) || 0 }])),
      publicationEnrichment: fd.get("publication_enrichment") === "true",
      // Kept as saved while both deadline sections are off.
      opportunityProfile: opportunityPanel.hidden ? profile.opportunityProfile ?? null : {
        ...(profile.opportunityProfile || {}),
        ...Object.fromEntries(OPPORTUNITY_FIELDS.map((f) => [f.key, String(fd.get(f.name) || "").trim()])),
        ...Object.fromEntries(OPPORTUNITY_PREFERENCES.map((f) => [f.key, csvList(fd.get(f.key))])),
        minimum_lead_days: String(fd.get("minimum_lead_days") ?? "").trim() === "" ? 7 : Number(fd.get("minimum_lead_days")) },
      summary: { ...profile.summary, backend: methodChanged ? backendSelect.value : profile.summary.backend, baseUrl: $("#llm_base_url").value.trim(), model: $("#llm_model").value.trim() },
      timeZone: profile.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    if (fd.get("remove_llm_api_key") === "true") next.apiKey = "";
    else if (apiKey && apiKey !== "***") next.apiKey = apiKey;
    const key = $("#openalex-key")?.value.trim();
    const remove = $("#remove-openalex-key")?.checked;
    const remember = $("#remember-openalex-key")?.checked;
    if (remember && !key && !access) {
      fail(["Enter an OpenAlex key or uncheck Remember."], "openalex-key");
      return;
    }
    const openAlex = key || remove || (access && remember !== remembered) ? { key, remove, remember } : undefined;
    status.textContent = "Saving…";
    try {
      app.profile = await app.services.saveProfile(next, { openAlex });
      app.settingsDirty = false;
      sessionStorage.removeItem("dailydigest-topic-draft");
      errorsBox.hidden = true;
      setStatus("Saved in this profile");
      if (after === "brew") startBrewRoute(app.profile.readingMode || "usual");
      else go("#/");
    } catch (error) {
      if (storageTrouble(error)) return;
      fail(error.errors?.map((e) => e.message) || [errorText(error)], error.errors?.[0]?.field);
    }
  });
  if (focusIndex === "openalex" && access !== null) {
    $("#openalex-settings").open = true;
    $("#openalex-key").focus();
  }
  if (saved && !imported && /^\d$/.test(focusIndex) && rows[focusIndex]) editTopic(Number(focusIndex), true);
  if (imported || (draft && firstUse)) markDirty();
  addPip(localToday(Date.now(), app.profile?.timeZone));
}

// ============================================================================
// Startup / first visit
// ============================================================================

function showStartup() {
  document.documentElement.dataset.page = "startup";
  $("#desk").hidden = true;
  const s = $("#startup"); s.hidden = false; s.dataset.state = "";
  $("#startup-title").textContent = app.profile ? "Your reading desk is ready" : "DailyDigest";
  $("#startup-topics-form").hidden = !!app.profile;
  markStages("ready");
  $("#startup-status").textContent = "";
  setStatus("Ready to read");
  const draft = sessionStorage.getItem("dailydigest-topic-draft-text");
  if (draft && !$("#startup-topics").value) $("#startup-topics").value = draft;
  if (app.profile) go("#/", { replace: true });
}
function markStages(active) {
  const order = ["data", "ready"];
  $$("#startup-stages li").forEach((li) => {
    const i = order.indexOf(li.dataset.startupStage), at = order.indexOf(active);
    li.dataset.state = i < at ? "done" : i === at ? "active" : "";
  });
}

// ============================================================================
// Shell: guide, data dialog, restore, release notice, backup reminder, tabs
// ============================================================================

const GUIDE_SEEN = "dailydigest-guide-seen";
let guideStep = 0;
function openGuide() {
  const dialog = $("#quick-guide");
  const steps = $$("[data-guide-step]", dialog);
  const show = (i) => {
    guideStep = Math.max(0, Math.min(steps.length - 1, i));
    steps.forEach((s, k) => { s.hidden = k !== guideStep; });
    $("#guide-position").textContent = `${guideStep + 1} of ${steps.length}`;
    $("#guide-previous").disabled = guideStep === 0;
    $("#guide-next").hidden = guideStep === steps.length - 1;
    $("#guide-finish").hidden = guideStep !== steps.length - 1;
    $("h1", steps[guideStep]).focus();
  };
  dialog.showModal(); show(0);
  $("#guide-previous").onclick = () => show(guideStep - 1);
  $("#guide-next").onclick = () => show(guideStep + 1);
}
function closeGuide() {
  $("#quick-guide").close();
  try { localStorage.setItem(GUIDE_SEEN, "1"); } catch { /* ignore */ }
  $("#open-guide").removeAttribute("data-first-run");
}

async function openData(section) {
  const dialog = $("#data-settings");
  await refreshDataDialog();
  $("#portable-status").textContent = "";
  if (!dialog.open) dialog.showModal();
  if (section === "companion") {
    $("#companion-menu").open = true;
    $("#companion-menu summary").focus();
  }
  if (section === "backup") {
    $("#export").focus();
    dialog.scrollTop = 0;
  }
}
async function refreshDataDialog() {
  const info = await app.services.start();
  const last = info.backup.lastExportAt;
  $("#backup-status").textContent = last ? `Last backup download started: ${new Date(last).toLocaleString()}. Keep the file private.` : "No backup export recorded on this device.";
  await refreshCompanion();
  if (info.storage?.usage != null && info.storage?.quota) {
    $("#storage-usage").textContent = `Site storage: about ${Math.round(info.storage.usage / 1e6)} MB used of ${Math.round(info.storage.quota / 1e6)} MB available to this origin.`;
  }
  await refreshStorageProtection();
  await refreshLinkedBackup();
  const copies = await app.services.recoveryCopies().catch(() => []);
  $("#retained-recovery").hidden = !copies.length; $("#retained-recovery-help").hidden = !copies.length;
}

async function refreshCompanion() {
  const c = await app.services.companionStatus().catch(() => ({ connected: false }));
  const available = summaryMethods(c).filter(m => m.desktop && !m.disabled);
  $("#companion-status").textContent = !c.connected ? "Not connected." : available.length
    ? "Connected. Choose a desktop method in Settings → Summaries." : "Connected.";
  $("#companion-connected").hidden = !c.connected;
  $("#companion-get").hidden = c.connected;
  $("#app-connected").hidden = !c.connected;
}

const STORAGE_PROMPT = `dailydigest-reader:storage-prompt:${globalThis.location?.pathname}`;
async function refreshStorageProtection() {
  try {
    const st = await app.services.storageState();
    $("#storage-status").textContent = st.status;
    $("#protect-storage").disabled = st.buttonDisabled;
    let dismissed = false;
    try { dismissed = localStorage.getItem(STORAGE_PROMPT) === "dismissed"; } catch { /* optional */ }
    // The banner waits for the first digest: before that there is nothing to lose.
    $("#storage-consent").hidden = !st.showBanner || dismissed || !app.info?.latestDigestId;
  } catch { $("#storage-consent").hidden = true; }
}
function dismissStoragePrompt() {
  $("#storage-consent").hidden = true;
  try { localStorage.setItem(STORAGE_PROMPT, "dismissed"); } catch { /* optional */ }
}
async function protectStorage() {
  $("#protect-storage").disabled = true; $("#consent-protect-storage").disabled = true;
  try {
    const { persisted, message } = await app.services.protectStorage();
    $("#storage-status").textContent = message; setStatus(message);
    $("#protect-storage").disabled = persisted;
    dismissStoragePrompt();
  } catch (error) {
    $("#storage-status").textContent = `Storage protection unavailable: ${errorText(error)}`;
    $("#protect-storage").disabled = false;
  } finally { $("#consent-protect-storage").disabled = false; }
}

async function refreshLinkedBackup(state) {
  try {
    state ??= await app.services.linkedBackupState();
  } catch (error) { $("#linked-backup-status").textContent = errorText(error); return; }
  $("#linked-backup-status").textContent = state.status;
  const c = state.controls;
  $("#link-backup").hidden = !state.support.supported;
  if (!state.support.supported) $("#linked-backup-help").textContent = state.support.help || $("#linked-backup-help").textContent;
  $("#reconnect-backup").hidden = !c?.reconnect;
  $("#write-linked-backup").hidden = !c?.saveNow; $("#write-linked-backup").disabled = Boolean(c?.saveNowDisabled);
  $("#restore-linked-backup").hidden = !c?.restore;
  $("#forget-linked-backup").hidden = !c?.forget;
  $("#automatic-backup-label").hidden = !c?.automaticVisible;
  $("#automatic-backup").checked = Boolean(c?.automaticChecked); $("#automatic-backup").disabled = Boolean(c?.automaticDisabled);
}

function wireBackupTools() {
  const act = async (button, work) => {
    button.disabled = true;
    try { await refreshLinkedBackup(await work()); } catch (error) { if (error.name !== "AbortError") $("#linked-backup-status").textContent = errorText(error); }
    finally { button.disabled = false; }
  };
  $("#link-backup").addEventListener("click", (e) => act(e.currentTarget, () => app.services.linkBackupFile()));
  $("#reconnect-backup").addEventListener("click", (e) => act(e.currentTarget, () => app.services.reconnectBackupFile()));
  $("#write-linked-backup").addEventListener("click", (e) => act(e.currentTarget, async () => { await app.services.saveLinkedCopy(); announce("Backup copy saved."); return null; }));
  $("#automatic-backup").addEventListener("change", (e) => act(e.currentTarget, () => app.services.setLinkedAutomatic(e.currentTarget.checked)));
  $("#forget-linked-backup").addEventListener("click", (e) => act(e.currentTarget, () => app.services.forgetBackupFile()));
  $("#restore-linked-backup").addEventListener("click", async () => {
    if (!confirm("Replace this browser's interests, ratings, saved papers and reading history with the linked backup? Your current data will be kept as a recovery copy in this browser.")) return;
    try { const { summary } = await app.services.restoreLinkedCopy(); await afterReplace(summary); } catch (error) { $("#linked-backup-status").textContent = errorText(error); }
  });
  $("#retained-recovery").addEventListener("click", async () => {
    try { const out = await app.services.recoveryCopyExport(); if (out) { download(out.filename, out.blob); announce("Recovery copy downloaded. Keep the file private."); } }
    catch (error) { showError(errorText(error)); }
  });
  $("#protect-storage").addEventListener("click", protectStorage);
  $("#consent-protect-storage").addEventListener("click", protectStorage);
  $("#dismiss-storage-consent").addEventListener("click", dismissStoragePrompt);
  globalThis.addEventListener("dailydigest:linked-backup-error", (e) => { $("#linked-backup-status").textContent = e.detail?.message || "Automatic copies paused."; });
}

// After a restore, import or fresh start: reopen the desk from what was stored.
async function afterReplace(summary) {
  app.info = await app.services.start(); app.profile = app.info.profile;
  if ($("#data-settings").open) $("#data-settings").close();
  $("#transfer-message").textContent = summary;
  $("#transfer-notice").hidden = false;
  if (!app.profile) history.replaceState(null, "", "#/welcome");
  await render();
}

// The public feed's age matters once a brew uses it (browser/app.mjs showSourceFreshness).
function showFreshness(generatedAt) {
  const f = feedFreshness(generatedAt);
  const box = $("#source-freshness");
  box.textContent = f?.message || ""; box.hidden = !f?.message;
}

// The old website's reading desk, still in this browser: offer it once per tab.
const OLD_SITE_DISMISSED = `dailydigest-reader:old-site-offer:${globalThis.location?.pathname}`;
function showOldSiteOffer(oldSite) {
  let dismissed = false;
  try { dismissed = localStorage.getItem(OLD_SITE_DISMISSED) === "dismissed"; } catch { /* optional */ }
  if (!oldSite?.found || dismissed) return;
  const box = $("#old-site-offer");
  box.hidden = false;
  $("#old-site-dismiss").onclick = () => { box.hidden = true; try { localStorage.setItem(OLD_SITE_DISMISSED, "dismissed"); } catch { /* optional */ } };
  $("#old-site-import").onclick = async () => {
    const { needsReplace } = await app.services.findOldSite();
    if (needsReplace && !confirm("This reader already has its own reading desk. Replace it with the one from the earlier website? The current one is kept as a recovery copy in this browser.")) return;
    $("#old-site-import").disabled = true;
    $("#old-site-status").textContent = "Bringing over your earlier reading desk… Keep this tab open.";
    try {
      const { summary, report } = await app.services.importOldSite({ replace: needsReplace });
      const c = report?.counts || {};
      if (!(c.votes || c.saved || c.digests || c.items || c.known)) {
        // Nothing came over: keep the offer, so the reader can try again.
        $("#old-site-status").textContent = `${summary} Nothing was found to bring over; you can try again.`;
        return;
      }
      box.hidden = true;
      try { localStorage.setItem(OLD_SITE_DISMISSED, "dismissed"); } catch { /* optional */ }
      await afterReplace(summary);
    } catch (error) { $("#old-site-status").textContent = errorText(error); }
    finally { $("#old-site-import").disabled = false; }
  };
}

async function importPortable(file) {
  const status = $("#portable-status");
  try {
    if (app.brewing) throw new Error("Finish or stop the brew before importing.");
    if (app.settingsDirty) throw new Error("Save or reset your Settings changes before importing.");
    if (file.size > 128 * 1024 * 1024) throw new Error("Choose a JSON file under 128 MB.");
    const data = JSON.parse(await file.text());
    if (Array.isArray(data)) {
      if (!data.length || !data[0]?.title) throw new Error("Choose a Saved reading JSON file.");
      const sample = data.slice(0, 2).map(row => String(row?.title || "").slice(0, 90)).join("\n");
      if (!confirm(`Add saved reading from ${file.name} (${data.length} items)? Existing items and ratings stay unchanged.\n\n${sample}`)) return;
      const added = await app.services.importSaved(data);
      $("#transfer-message").textContent = `Added ${added} of ${data.length} saved items.${added < data.length ? " Skipped duplicates." : ""}`;
      $("#transfer-notice").hidden = false;
      $("#data-settings").close();
      go("#/saved");
    } else {
      app.importedInterests = parseInterests(data);
      $("#data-settings").close();
      go("#/settings");
    }
  } catch (error) {
    status.textContent = error instanceof SyntaxError ? "Choose the JSON export, not a Markdown or RIS file." : errorText(error);
    status.scrollIntoView({ block: "nearest" });
  }
}

let pendingRestore = null;
function confirmRestore(file) {
  pendingRestore = file;
  $("#restore-description").textContent = "Replace this browser's interests, ratings, saved papers and reading history with this backup? Changes from different browsers are not merged.";
  $("#restore-confirmation").showModal();
  $("#restore-cancel").focus();
}
async function doRestore() {
  const file = pendingRestore; pendingRestore = null;
  $("#restore-confirmation").close();
  if (!file) return;
  if (file.size > 128 * 1024 * 1024) { showError("Backup exceeds the 128 MB restore limit."); return; }
  const progress = $("#restore-progress");
  progress.hidden = false; progress.textContent = "Checking and restoring your backup… Keep this tab open.";
  try {
    const { summary, credentialsIncluded } = await app.services.restoreBackup(file);
    progress.textContent = summary;
    app.info = await app.services.start(); app.profile = app.info.profile;
    $("#data-settings").open && $("#data-settings").close();
    if (!app.profile) history.replaceState(null, "", "#/welcome");
    $("#transfer-message").textContent = credentialsIncluded === false
      ? `${summary} This backup excludes credentials. Reconnect any online provider in Settings.`
      : summary;
    $("#transfer-notice").hidden = false;
    setTimeout(() => { progress.hidden = true; }, 4000);
    if ($("#startup").dataset.state === "error") { location.reload(); return; } // restored from the recovery tools
    go("#/");
  } catch (error) {
    progress.hidden = true;
    showError(`Backup import failed: ${errorText(error)}`);
    $("#export")?.focus();
  }
}

function showReleaseNotice(release) {
  if (!release?.unseen) return;
  const box = $("#release-notice");
  $("#release-message").textContent = "DailyDigest was updated. Here's what's new.";
  const notes = $("#release-notes");
  notes.innerHTML = (release.notes || []).slice(0, 3).map((n) => `<h3>${esc(n.title || `Version ${n.version}`)}</h3><ul>${(n.changes || []).map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`).join("");
  notes.hidden = false;
  $("#release-reload").hidden = true;
  $("#release-dismiss").textContent = "Got it";
  box.hidden = false;
  // A listener, not onclick: the update notice (pwa.mjs) owns onclick on the same buttons.
  $("#release-dismiss").addEventListener("click", async () => { box.hidden = true; await app.services.markReleaseSeen(release.version); }, { once: true });
}

export function backupReminderText(lastExportAt, canLinkFile) {
  const reminder = lastExportAt
    ? `Your last backup export started on ${new Date(lastExportAt).toLocaleDateString()}.`
    : "Keep a copy of your reading desk before switching browsers or profiles.";
  return reminder + (canLinkFile ? " Download a backup or link a backup file." : " Download a backup.");
}

function showBackupReminder(backup) {
  if (!backup?.remind) return;
  $("#backup-reminder-text").textContent = backupReminderText(backup.lastExportAt, typeof globalThis.showSaveFilePicker === "function");
  $("#backup-reminder").hidden = false;
}

// Only one tab writes at a time: the first tab holds a Web Lock; another tab
// waits and can ask the first to hand over (browser/tab-handoff.mjs wording).
const LOCK = "dailydigest-reader-desk";
let releaseLock = null;
function acquireDesk() {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return undefined; }
      resolve(true);
      return new Promise((release) => { releaseLock = release; });
    });
  });
}
function waitForDesk() {
  return new Promise((resolve) => {
    navigator.locks.request(LOCK, () => { resolve(); return new Promise((release) => { releaseLock = release; }); });
  });
}
function wireTabHandoff() {
  if (!("BroadcastChannel" in globalThis)) return;
  app.channel = new BroadcastChannel("dailydigest-reader");
  app.channel.addEventListener("message", ({ data }) => {
    if (data?.type !== "handoff-request" || !app.ownsDesk) return;
    let reason = "";
    if (app.brewing) reason = "Finish or stop the brew in the other tab, then try switching again.";
    else if (app.settingsDirty) reason = "Save the unsaved settings in the other tab before switching, or leave its Settings page.";
    else if (pendingRatings.size) reason = "The other tab is still finishing an action. Try switching again in a moment.";
    if (reason) { app.channel.postMessage({ type: "handoff-refused", reason }); announce(`This reading desk stays open. ${reason}`); return; }
    app.ownsDesk = false;
    releaseLock?.(); releaseLock = null;
    $("#desk").hidden = true;
    const s = $("#startup"); s.hidden = false; s.dataset.state = "moved";
    $("#startup-topics-form").hidden = true; $("#tab-wait-actions").hidden = false;
    $("#tab-wait-text").textContent = "Your latest changes were saved before moving. Use this tab instead to switch back.";
    $("#startup-title").textContent = "Reading desk moved to another tab";
    setStatus("Reading desk moved to another tab");
    app.channel.postMessage({ type: "handoff-done" });
  });
}
async function showTabWait() {
  const s = $("#startup"); s.hidden = false; s.dataset.state = "waiting";
  $("#desk").hidden = true; $("#startup-topics-form").hidden = true;
  $("#startup-title").textContent = "DailyDigest is open in another tab";
  $("#tab-wait-actions").hidden = false;
  $("#tab-wait-text").textContent = "DailyDigest is open in another tab, and only one tab can use it at a time. Your data is safe. Switching here saves the other tab first; if it is brewing or has unsaved settings, finish those there.";
  setStatus("Switch to your other DailyDigest tab, or use this tab instead.");
  if (!app.channel) { $("#use-this-tab").hidden = true; $("#startup-status").textContent = "Switch to your other DailyDigest tab, or close it and Retry startup here."; }
  await waitForDesk();
  app.ownsDesk = true;
  $("#tab-wait-actions").hidden = true;
}

// ============================================================================
// Boot
// ============================================================================

// Read the desktop app's key, then take it out of the address bar and history.
// Keep the key only until this tab can try pairing, even if another tab owns the desk.
const PENDING_CONNECT = `dailydigest:pending-connect:${globalThis.location?.pathname}`;
function takeConnectLink() {
  let link = parseConnectLink(location.hash);
  if (link || /^#connect=/.test(location.hash)) history.replaceState(history.state, "", location.pathname + location.search);
  try {
    if (link) sessionStorage.setItem(PENDING_CONNECT, JSON.stringify(link));
    else link = JSON.parse(sessionStorage.getItem(PENDING_CONNECT) || "null");
  } catch { /* connecting still works in this page load */ }
  return link;
}

async function connectDesktopApp(link) {
  // A browser that blocks loopback requests would otherwise retry on every reload.
  try { sessionStorage.removeItem(PENDING_CONNECT); } catch { /* storage unavailable */ }
  try {
    await app.services.companionConnect({ address: link.endpoint, key: link.token });
    await refreshCompanion();
    announce("Connected to the desktop app.");
    if (link.bring) { await openData("companion"); $("#companion-push").click(); }
  } catch (error) { await openData("companion"); $("#companion-status").textContent = errorText(error); }
}

// The page's startup error (also used when the release guard stops the page).
function startupFailed(error) {
  const s = $("#startup"); s.dataset.state = "error";
  $("#startup-title").textContent = "Couldn't open your reading desk";
  $("#startup-status").textContent = errorText(error);
  $("#startup-topics-form").hidden = true;
  $("#retry").hidden = false;
  setStatus("Couldn't open your reading desk");
}

async function boot() {
  // A page and modules from different releases reload once, before storage opens.
  try { if (!guardReaderRelease()) return; } catch (error) { wireShell(); startupFailed(error); return; }
  if (await needsIsolationReload().catch(() => false)) { location.reload(); return; }
  applyPrefs();
  const install = createInstallPrompt({ onChange: (available) => { $("#install").hidden = !available; } });
  $("#install").addEventListener("click", () => install.prompt());
  const connectLink = takeConnectLink();
  try { if (!localStorage.getItem(GUIDE_SEEN)) $("#open-guide").setAttribute("data-first-run", ""); } catch { /* ignore */ }
  wireShell();
  wireTabHandoff();
  markStages("data");
  if (!(await acquireDesk())) { app.ownsDesk = false; await showTabWait(); }
  try {
    app.services = await (await import("./services.mjs")).connectServices();
    app.info = await app.services.start();
  } catch (error) {
    startupFailed(error);
    // The store opened but the desk would not: offer the recovery tools.
    $("#recovery-tools").hidden = !app.services?.recoveryExport;
    return;
  }
  app.profile = app.info.profile;
  // As the old guide.mjs: a saved desk needs no first-visit cue.
  if (app.profile) $("#open-guide").removeAttribute("data-first-run");
  for (const b of ["#open-guide", "#open-more", "#open-backup", "#open-restore"]) $(b).disabled = false;
  if (!app.profile && !location.hash.startsWith("#/settings")) history.replaceState(null, "", "#/welcome");
  window.addEventListener("hashchange", onHashChange);
  await render();
  showReleaseNotice(app.info.release);
  showBackupReminder(app.info.backup);
  showOldSiteOffer(app.info.oldSite);
  // The installable app: its service worker, and "A new version of DailyDigest is ready."
  const registration = await registerReaderSW().catch(() => null);
  app.updates = bindUpdateNotice({ registration, isBusy: () => Boolean(app.brewing),
    beforeReload: async () => { if (app.settingsDirty) throw new Error("Save or cancel your Settings changes before updating."); } });
  refreshStorageProtection();
  refreshCompanion();
  if (connectLink) await connectDesktopApp(connectLink);
}

function wireShell() {
  const more = $("#open-more"), menu = $("#more-menu");
  const closeMenu = (focus) => { menu.hidden = true; more.setAttribute("aria-expanded", "false"); if (focus) more.focus(); };
  more.addEventListener("click", () => { const open = menu.hidden; menu.hidden = !open; more.setAttribute("aria-expanded", String(open)); if (open) $("button", menu).focus(); });
  menu.addEventListener("keydown", (e) => {
    const items = $$("button:not([disabled])", menu); const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); closeMenu(true); }
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  document.addEventListener("pointerdown", (e) => { if (!menu.hidden && !e.target.closest(".more-menu")) closeMenu(false); });
  $("#open-backup").addEventListener("click", () => { closeMenu(true); openData("backup"); });
  $("#open-restore").addEventListener("click", () => { closeMenu(true); $("#import").click(); });
  $("#open-desktop-app").addEventListener("click", async () => {
    closeMenu(true);
    const c = app.services ? await app.services.companionStatus() : { connected: false };
    if (c.connected) openData("companion"); else window.open("../browser/desktop-app.html", "_blank", "noopener");
  });
  $("#app-connected").addEventListener("click", () => openData("companion"));
  $("#open-guide").addEventListener("click", openGuide);
  $("#close-guide").addEventListener("click", closeGuide);
  $("#guide-finish").addEventListener("click", closeGuide);
  $("#quick-guide").addEventListener("cancel", () => closeGuide());
  $("#quick-guide").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeGuide(); });
  $$("[data-guide-action]").forEach((b) => b.addEventListener("click", () => { closeGuide(); openData(b.dataset.guideAction); }));
  $("#close-data-settings").addEventListener("click", () => $("#data-settings").close());
  $("#data-settings").addEventListener("click", (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  for (const button of $$("[data-export]")) button.addEventListener("click", async () => {
    const status = $("#portable-status");
    button.disabled = true;
    status.textContent = "Preparing your file…";
    try {
      const { filename, type, text } = await portableExport(app.services, button.dataset.export, button.value);
      download(filename, new Blob([text], { type }));
      status.textContent = `Download started for ${filename}.`;
    } catch (error) {
      status.textContent = errorText(error);
    } finally { button.disabled = false; }
  });
  $("#export").addEventListener("click", async () => {
    const include = $("#include-credentials").checked;
    if (include && !confirm("Include saved credentials except the OpenAlex key? Keep the downloaded file private.")) return;
    try {
      const { filename, blob } = await app.services.exportBackup({ includeCredentials: include });
      download(filename, blob);
      $("#backup-reminder").hidden = true;
      announce("Browser backup exported.");
      await refreshDataDialog();
    } catch (error) { showError(errorText(error)); }
  });
  $("#import").addEventListener("change", (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) confirmRestore(file); });
  $("#portable-import").addEventListener("change", e => {
    const file = e.target.files[0];
    e.target.value = "";
    if (file) importPortable(file);
  });
  $("#startup-import").addEventListener("click", async () => {
    await openData("backup");
    $("#portable-import").focus();
    $("#portable").scrollIntoView({ block: "center" });
  });
  $("#startup-restore").addEventListener("click", () => $("#import").click());
  $("#restore-cancel").addEventListener("click", () => { pendingRestore = null; $("#restore-confirmation").close(); });
  $("#restore-proceed").addEventListener("click", doRestore);
  wireBackupTools();
  $("#recovery-export").addEventListener("click", async () => {
    try { const out = await app.services.recoveryExport(); download(out.filename, out.blob); $("#startup-status").textContent = out.message; }
    catch (error) { $("#startup-status").textContent = errorText(error); }
  });
  $("#recovery-import").addEventListener("change", (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) confirmRestore(file); });
  $("#recovery-reset").addEventListener("click", async () => {
    if (!confirm("Start with empty browser data? Download your original data first if you need a separate copy.")) return;
    try { await app.services.startFresh(); location.reload(); } catch (error) { $("#startup-status").textContent = errorText(error); }
  });
  $("#companion-push").addEventListener("click", async () => {
    if (!confirm("Send this reading desk (topics, papers and ratings) to the desktop app? It replaces the app's current one, which the app keeps as a backup.")) return;
    $("#companion-status").textContent = "Sending your reading desk to the desktop app…";
    try { const { summary } = await app.services.companionPush(); $("#companion-status").textContent = summary || "Sent. The desktop app is restarting with this reading desk."; }
    catch (error) { $("#companion-status").textContent = errorText(error); }
  });
  $("#companion-disconnect").addEventListener("click", async () => { await app.services.companionDisconnect(); await refreshDataDialog(); });
  $("#backup-reminder-open").addEventListener("click", () => openData("backup"));
  $("#backup-reminder-dismiss").addEventListener("click", async () => { $("#backup-reminder").hidden = true; await app.services.markBackupReminder("later"); });
  $("#reload-app").addEventListener("click", () => location.reload());
  $("#dismiss-error").addEventListener("click", () => { $("#app-error").hidden = true; });
  $("#dismiss-transfer").addEventListener("click", () => { $("#transfer-notice").hidden = true; });
  $("#retry").addEventListener("click", () => location.reload());
  $("#use-this-tab").addEventListener("click", () => {
    $("#startup-status").textContent = "Asking the other tab to save and switch…";
    app.channel?.postMessage({ type: "handoff-request" });
    const timer = setTimeout(() => { $("#startup-status").textContent = "Could not reach the other DailyDigest tab. Switch to it, or close it and retry here."; }, 4000);
    const onReply = ({ data }) => {
      if (data?.type === "handoff-refused") { clearTimeout(timer); $("#startup-status").textContent = data.reason; }
      if (data?.type === "handoff-done") { clearTimeout(timer); app.channel.removeEventListener("message", onReply); }
    };
    app.channel?.addEventListener("message", onReply);
  });
  // First visit: topics typed here go to Settings to be reviewed and saved.
  $("#startup-topics").addEventListener("input", (e) => sessionStorage.setItem("dailydigest-topic-draft-text", e.target.value));
  $("#startup-topics-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const { ok, topics } = parseTopicDraft($("#startup-topics").value);
    if (!ok) { $("#startup-topics-message").textContent = "Use up to ten topics, each at most 160 characters. Adjust percentages on the next page."; return; }
    sessionStorage.setItem("dailydigest-topic-draft", JSON.stringify(topics));
    go("#/settings");
  });
  $("#open-example").addEventListener("click", () => $("#example-dialog").showModal());
  $("#example-dialog").addEventListener("close", () => $("#startup-topics").focus());
  // Display menu.
  const display = $("#display-menu");
  $("#theme-toggle").addEventListener("click", () => setPref("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
  $("#display-toggle").addEventListener("click", () => setPref("display", document.documentElement.dataset.display === "compact" ? "comfortable" : "compact"));
  // Show Pip (_base.html.j2): hidden while the page has no Pip.
  $("#pip-toggle").addEventListener("click", () => {
    setPref("pip", document.documentElement.dataset.pip === "hidden" ? "visible" : "hidden");
    document.dispatchEvent(new Event("pipvisibilitychange"));
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && display.open) { display.open = false; $("summary", display).focus(); } });
  document.addEventListener("pointerdown", (e) => { if (display.open && !e.target.closest("#display-menu")) display.open = false; });
  $("#back-to-top").addEventListener("click", () => {
    scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    $("#page-content")?.focus({ preventScroll: true });
  });
  window.addEventListener("scroll", () => { $("#back-to-top").hidden = scrollY < innerHeight; }, { passive: true });
  window.addEventListener("beforeunload", (e) => { if (app.brewing || app.settingsDirty || pendingRatings.size) { e.preventDefault(); e.returnValue = ""; } });
  window.addEventListener("online", () => render());
  window.addEventListener("offline", () => setStatus("Offline · your saved reading is here"));
  const bar = $(".browser-bar");
  new ResizeObserver(() => document.documentElement.style.setProperty("--browser-bar-height", `${bar.offsetHeight}px`)).observe(bar);
}

if (typeof document !== "undefined" && document.getElementById("desk")) boot();
