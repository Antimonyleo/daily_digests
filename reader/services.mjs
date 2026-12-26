// The one interface the reader's pages call. Pages never touch IndexedDB,
// the feed, the worker or the network directly: everything goes through an
// object with the methods documented below. Two implementations exist:
//   - reader/demo-services.mjs: fictional, in this browser tab only (?demo);
//   - reader/real-services.mjs: the reader's own data in IndexedDB
//     (store.mjs), the brew in reader/worker.mjs (feed.mjs, embed.mjs,
//     searches.mjs, digest.mjs, text.mjs), backups (backup.mjs) and the
//     one-click import of the old site (import-old.mjs).
//
// Shapes (plain objects, JSON-serializable):
//
// Profile = {
//   name: string,                       // "First name" (Settings > Name & topics…)
//   topics: [{name, priority|null, aliases: string, description: string}],  // 1–10; priorities sum to 100 or are all null
//   bio: string,                        // "Current research or learning goal"
//   seedWorks: string,                  // "Example papers" (one per line)
//   authors: string,                    // "Researchers to follow" (one per line)
//   contextKeywords: string,            // "Background interests" (one per line)
//   downweight: string[],               // "Topics to see less often"
//   topResearch: number,                // "Maximum research items" 1–30
//   sections: {industry|ai|regulatory|world|opportunities|events: {on: boolean, max: number}},  // max 0–30
//   opportunityProfile: OpportunityProfile|null,  // "Your details for funding and event matching"
//   publicationEnrichment: boolean,     // "Look up paper details online"
//   summary: {backend: "extractive"|"api"|"anthropic"|"desktop:<method>", baseUrl, model, hasKey: boolean},
//   timeZone: string,                   // IANA, detected on first save
//   readingMode: "full"|"usual"|"minimal",  // digest size (the "reading amount")
// }
//
// OpportunityProfile = {               // opportunities.OpportunityProfile field names
//   career_stage, institution_type, country, applicant_role: string,  // required when either section is on
//   opportunity_types, event_types, event_regions, event_formats: string[],
//   minimum_lead_days: number,          // 0–365, default 7
// }
//
// DigestItem = {
//   key, label ("R1"), section, title, url, venue, authors, publishedAt (ISO|null),
//   abstract, doi, preprint: boolean, sourceBucket, topic (best-matching interest|""),
//   topPick: boolean, priority: "spotlight"|"read"|"skim",
//   summary: {keyFinding, whyRead, caveat},   // any may be ""
//   grade: 100|70|40|10|null, reasons: string[], saved: boolean,
//   optional card text (reader/text.mjs cardText): byline, findingLabel,
//   publicationLabel, typeLabel, abstractSource, abstractMissing, selectionNote,
//   funding and events cards only: opportunity: Opportunity|null, interested: boolean, known: boolean,
// }
// Opportunity = real-services opportunityView(): the brew's per-pick facts (opportunities.mjs
//   opportunityDisplay) with their dates ready for the card (ics.mjs trackedDate):
//   {kind: "event"|"call"|"funding", status, deadlineLabel, deadlineIso, amount,
//    eligibility: "Potentially eligible"|"Eligibility needs verification", eligibilityReason, eligibilityNote,
//    eventDatesLabel, location, format, official: "Verified official source"|"Verify source",
//    tracked: {iso, label, word: "Closes"|"Deadline"|"Starts", kind: "Funding"|"Call"|"Event"}}
// TrackedItem = {key, title, url, source, kind, dateIso, dateLabel, dateWord, eventDatesLabel,
//   location, amount, eligibility, eligibilityNote}   (ics.mjs trackedView, web._tracked_view)
// Digest = {id: "YYYY-MM-DD", brewedAt (ms), mode, summarizer: string,
//   items: DigestItem[], funnel: {window_days, recent, after_filters, after_quality_gate},
//   sourceCheck: [{source, status: "ok"|"failed"|"stale", newest (ISO|null)}],
//   feedGeneratedAt: ISO|null, overflow?: OverflowItem[], notShown?: object[],
//   researchByTopic?: {name, matched, shown, topSources?: [string, number][], related?: {title, url, source, preprint, term}}[]}
// OverflowItem = {key, title, url, venue, section, grade, pinned: boolean}
//
// Errors: methods reject with an Error whose `.kind` is one of
//   "cancelled" (the reader stopped a brew), "degraded" (too few sources
//   answered: the previous digest stays), "offline", "storage", "invalid"
//   (with `.errors: [{field, message}]`), "unavailable" (feature not wired).

/** Every method a services object must provide, with its contract. */
export const SERVICE_CONTRACT = Object.freeze({
  // ---- Start-up --------------------------------------------------------------
  // -> {firstVisit: boolean, profile: Profile|null, latestDigestId: string|null,
  //     release: {version, notes: [{version, date, changes: string[]}], unseen: boolean},
  //     backup: {lastExportAt: number|null, changesSince: number, remind: boolean},
  //     storage: {persisted: boolean|null, usage: number|null, quota: number|null}}
  start: "Open the reader's storage and say what the first view needs.",
  // ---- Profile / Settings -------------------------------------------------------
  getProfile: "-> Profile|null",
  // Validates and saves; rejects {kind:"invalid", errors:[{field,message}]}.
  openAlexAccess: "-> 'saved' | 'page' | '' | null (demo)",
  saveProfile: "(Profile, {openAlex?: {key, remember, remove}}?) -> Profile",
  // PubMed spelling check of one edited topic name (network, only after typing stops).
  checkTopicWording: "(name) -> {suggestion: string|null}",
  // A small paid test call to the configured summary API (only when clicked).
  testSummaryConnection: "({backend, baseUrl, model, apiKey}) -> {ok, message}",
  // ---- Brew ----------------------------------------------------------------------
  // Runs off the main thread (reader/worker.mjs). onProgress({stage, detail,
  // fraction}) with stage in ingest|dedupe|rank|summarize|render|done.
  // Resolves only when the new digest is stored; a degraded run rejects
  // {kind:"degraded"} and leaves the previous digest in place.
  // The ingest progress event may carry emptyDeadlineSections: ["opportunities"|"events"]
  // (enabled sections with no qualifying records today).
  brew: "({mode, signal, onProgress}) -> {digestId, count}",
  // ---- Digests -------------------------------------------------------------------
  listDigests: "-> [{id, brewedAt, count}] newest first",
  getDigest: "(id) -> Digest|null",
  // ---- Ratings, reasons, saved -------------------------------------------------------
  rate: "(key, grade 100|70|40|10|null) -> {grade}",
  setReasons: "(key, reasons[]) -> {reasons}",
  setSaved: "(key, saved) -> {saved}",
  importSaved: "(rows) -> number of newly saved items",
  listSaved: "({query, offset, limit}) -> {total, items: (DigestItem & {savedAt})[]}",
  feedbackStats: "-> {good, bad, signed, topicRatings, threshold, useful: [{digestId, useful, rated, shown}]}",
  // "Save for tomorrow" (the overflow shelf): pin one, or every overflow pick of a digest.
  pinForTomorrow: "(digestId, keys[]) -> {pinned: number}",
  // ---- Funding and events -------------------------------------------------------------
  // Interested: track this item's date in Coming deadlines and on the Saved page.
  setInterested: "(key, on) -> {interested}",
  // Mark known: only the reader's own click retires an item from future digests.
  setKnown: "(key, on) -> {known}",
  // Every Interested funding, call or event item, soonest date first, undated last.
  trackedDeadlines: "-> TrackedItem[]",
  // "Add to calendar": one item as an iCalendar file.
  calendarFile: "(key) -> {filename, blob}",
  // ---- Pip / tea break ---------------------------------------------------------------------
  // Up to 32 notes for the day's Pip (each ≤ 2000 characters); [] shows no Pip.
  teaNotes: "(digestId) -> string[]",
  // ---- Text (reader/text.mjs) ------------------------------------------------------------
  copyForAI: "(items DigestItem[], {scope: 'item'|'section', sectionName, date}) -> string",
  copySummary: "(item) -> string",
  ris: "(items) -> {filename, text}",
  // ---- Data -------------------------------------------------------------------------------
  exportBackup: "({includeCredentials}) -> {filename, blob}",
  // Replaces (never merges) after the page has confirmed; keeps a recovery copy.
  restoreBackup: "(File) -> {summary: string}",
  protectStorage: "-> {persisted: boolean}",
  // The old website's reading desk, still in this browser's IndexedDB.
  findOldSite: "-> {found: boolean, needsReplace: boolean}",
  // Imports it; replace must be true when this reader already has its own data.
  importOldSite: "({replace}) -> {summary: string}",
  // Browser storage protection: {granted, canRequest, atRisk, status, buttonDisabled, showBanner}.
  storageState: "-> object",
  // Recovery tools (startup failure and Backup & transfer).
  recoveryExport: "-> {filename, blob, message}",
  recoveryCopies: "-> [{name, at, reason, counts}]",
  recoveryCopyExport: "-> {filename, blob} | null",
  startFresh: "-> {summary}",
  // "A copy in your own folder" (reader/linked-backup.mjs).
  linkedBackupState: "-> {support: {supported, status, help}, info, status, controls}",
  linkBackupFile: "-> linkedBackupState (opens the file picker)",
  reconnectBackupFile: "-> linkedBackupState",
  saveLinkedCopy: "-> {updatedAt}",
  setLinkedAutomatic: "(on) -> linkedBackupState",
  restoreLinkedCopy: "-> {summary}",
  forgetBackupFile: "-> linkedBackupState",
  // Desktop app ("Bring this reading desk to the app"): status, connect from
  // the #connect= link the app opens, push the reading desk, disconnect.
  companionStatus: "-> {connected: boolean, address: string|null}",
  companionConnect: "({address, key}) -> {connected}",
  companionPush: "-> {summary: string}",
  companionDisconnect: "-> {connected: false}",
  // ---- Display preferences (theme, compact view) ------------------------------------------
  getPrefs: "-> {theme: 'light'|'dark'|'', display: 'comfortable'|'compact', pip?: 'visible'|'hidden'}",
  setPrefs: "(partial) -> prefs",
  // ---- Release notice -----------------------------------------------------------------------
  markReleaseSeen: "(version) -> void",
  markBackupReminder: "('later') -> void",
});

// Messages follow the old server wording (web.py parse/validate).
const COUNT_LABEL = { industry: "Industry items", ai: "AI tools and methods items", regulatory: "Clinical and regulatory items", world: "World news items",
  opportunities: "Funding and opportunities items", events: "Events and calls items" };
const OPPORTUNITY_REQUIRED = [["career_stage", "Career stage"], ["institution_type", "Institution type"],
  ["country", "Current country"], ["applicant_role", "Applicant role"]];
export function validateProfile(p, hasSavedKey = false) {
  const errors = [];
  const topics = (p.topics || []).filter((t) => t.name?.trim());
  if (!topics.length) errors.push({ field: "topics", message: "Add at least one research interest." });
  if (topics.length > 10) errors.push({ field: "topics", message: "Add at most 10 research interests." });
  const priorities = topics.map((t) => t.priority).filter((x) => x != null && x !== "");
  if (priorities.length && (priorities.length !== topics.length || priorities.some((x) => !Number.isInteger(Number(x)))
    || priorities.reduce((a, b) => a + Number(b), 0) !== 100)) {
    errors.push({ field: "topics", message: "Use whole-number percentages totaling 100% for your research interests." });
  }
  const seen = new Set();
  for (const t of topics) {
    const key = t.name.trim().toLowerCase();
    if (seen.has(key)) errors.push({ field: "topics", message: `Topic line ${[...seen].length + 1} duplicates '${t.name.trim()}'.` });
    seen.add(key);
    if (t.name.trim().length > 160) errors.push({ field: "topics", message: "Use up to 3 alternative terms (160 characters each) and a description of up to 600 characters." });
  }
  if (!(p.topResearch >= 1 && p.topResearch <= 30)) errors.push({ field: "top_research", message: "Research items must be between 1 and 30." });
  for (const [name, s] of Object.entries(p.sections || {})) {
    if (s.on && !(s.max >= 1 && s.max <= 30)) errors.push({ field: `top_${name}`, message: `${COUNT_LABEL[name] || name} must be between 1 and 30.` });
  }
  if (p.sections?.opportunities?.on || p.sections?.events?.on) {
    const o = p.opportunityProfile || {};
    for (const [key, label] of OPPORTUNITY_REQUIRED) {
      const value = String(o[key] ?? "").trim();
      if (!value) errors.push({ field: `opportunity_${key}`, message: `${label} is required when opportunities or events are enabled.` });
      else if (value.length < 2 || value.length > (key === "applicant_role" ? 160 : 120)) {
        errors.push({ field: `opportunity_${key}`, message: `${label}: use 2 to ${key === "applicant_role" ? 160 : 120} characters.` });
      }
    }
    const lead = o.minimum_lead_days ?? 7;
    if (!(Number.isInteger(Number(lead)) && Number(lead) >= 0 && Number(lead) <= 365)) {
      errors.push({ field: "minimum_lead_days", message: "Minimum preparation time must be between 0 and 365 days." });
    }
  }
  for (const [label, value] of [["Authors, labs and institutions", p.authors], ["Representative works", p.seedWorks], ["Background interests", p.contextKeywords]]) {
    const lines = String(value || "").split("\n").map((x) => x.trim()).filter(Boolean);
    if (lines.length > 20 || lines.some((x) => x.length > 300 || x.includes("\0"))) {
      errors.push({ field: label === "Representative works" ? "seed_works" : label === "Background interests" ? "context_keywords" : "authors_of_interest",
        message: `${label}: use at most 20 lines of 300 characters each, without null characters.` });
    }
  }
  const s = p.summary || {};
  if (s.backend === "api" || s.backend === "anthropic") {
    if (!s.baseUrl?.trim()) errors.push({ field: "llm_base_url", message: "API backend requires a base URL." });
    if (!(p.apiKey || (hasSavedKey && p.apiKey !== ""))) errors.push({ field: "llm_api_key", message: "API backend requires an API key." });
    if (!s.model?.trim()) errors.push({ field: "llm_model", message: "API backend requires a model name." });
    for (const [label, value] of [["API base URL", s.baseUrl], ["API key", p.apiKey], ["API model", s.model]]) {
      if (/[\r\n]/.test(value || "")) errors.push({ field: "llm_api_key", message: `${label} cannot contain line breaks.` });
    }
  }
  return errors;
}

// Browser-only opt-in. A legacy CLI preference never authorizes a desktop request.
export const DESKTOP_METHODS = ["claude_cli", "codex_cli", "api", "anthropic"];

// The desktop app's "Connect the website" link: #connect=<its /link address>&key=<its key>[&bring=1].
export function parseConnectLink(hash) {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const endpoint = params.get("connect"), key = params.get("key");
  if (!endpoint || !key || !/^[A-Za-z0-9_-]{32,}$/.test(key)) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return null;
  return { endpoint: url.href.replace(/\/$/, ""), token: key, bring: params.get("bring") === "1" };
}

export const READER_CACHE = "readerCache"; // kv: {key, reader}

// The store's kv entry for what a digest page shows besides its picks:
// {summarizer, sourceCheck, feedGeneratedAt, overflow?, notShown?, researchByTopic?} (worker.mjs writes it).
export const DIGEST_EXTRAS = (id) => `digest:${id}`;

// Hooks for modules other agents own (linked backup, recovery tools, PWA and
// update polling): the services announce what happened on window as
// "dailydigest:<type>" events, e.g. "changed" after any saved change (a linked
// backup copies ~60 s later), "brew-start" / "brew-end" (never copy mid-brew),
// "restored". detail carries {reason}.
export function emitReaderEvent(type, detail = {}) {
  try { globalThis.dispatchEvent?.(new CustomEvent(`dailydigest:${type}`, { detail })); } catch { /* no DOM */ }
}

// A new reader's settings before the first save (old SETTINGS defaults:
// optional sections start off on first use, with these maximums).
const SECTION_DEFAULTS = { industry: { on: false, max: 6 }, ai: { on: false, max: 4 },
  regulatory: { on: false, max: 3 }, world: { on: false, max: 3 }, opportunities: { on: false, max: 5 }, events: { on: false, max: 5 } };

export function defaultProfile() {
  return { name: "", topics: [], bio: "", seedWorks: "", authors: "", contextKeywords: "", downweight: [],
    topResearch: 12, sections: structuredClone(SECTION_DEFAULTS), publicationEnrichment: false,
    summary: { backend: "extractive", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", hasKey: false },
    timeZone: "", readingMode: "usual", opportunityProfile: null };
}

export function restoreSummary({ digests = 0, votes = 0, saved = 0 } = {}) {
  const count = (n, label) => `${n} ${label}${n === 1 ? "" : "s"}`;
  return `Restored ${count(digests, "digest")}, ${count(votes, "rating")} and ${count(saved, "saved paper")}.`;
}

// Backup reminder (browser/app.mjs): 7 days after the last export or first
// open, 3 days when storage is not protected and no folder copy is possible.
export function backupReminderDue({ lastExportAt, firstOpenAt, laterAt, now, persisted, canLinkFile }) {
  if (laterAt && now - laterAt < 86400000) return false;
  const since = lastExportAt || firstOpenAt;
  if (!since) return false;
  const days = !persisted && !canLinkFile ? 3 : 7;
  return now - since >= days * 86400000;
}


export const SERVICE_METHODS = Object.freeze(Object.keys(SERVICE_CONTRACT));

/** Throws listing every missing method, so a half-wired object never ships. */
export function checkServices(services) {
  const missing = SERVICE_METHODS.filter((name) => typeof services?.[name] !== "function");
  if (missing.length) throw new Error(`Reader services are missing: ${missing.join(", ")}`);
  return services;
}

export function serviceError(kind, message, extra = {}) {
  return Object.assign(new Error(message), { kind }, extra);
}

/**
 * The services for this page. `?demo` (or #demo) selects the fictional demo;
 * otherwise the reader's own storage and brew (reader/real-services.mjs).
 * Never falls back to demo data.
 */
export async function connectServices(location = globalThis.location) {
  const demo = /[?&#]demo\b/.test(`${location?.search || ""}${location?.hash || ""}`);
  if (demo) {
    const { createDemoServices } = await import("./demo-services.mjs");
    // ?demo&release shows the "what's new" notice once, for trying it out.
    return checkServices(createDemoServices({ simulateRelease: /[?&]release\b/.test(location?.search || "") }));
  }
  if (!globalThis.indexedDB) {
    throw serviceError("unavailable", "This browser does not offer local storage for websites, so DailyDigest cannot keep your reading desk here.");
  }
  const { createRealServices } = await import("./real-services.mjs");
  return checkServices(await createRealServices());
}
