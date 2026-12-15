// The one interface the reader's pages call. Pages never touch IndexedDB,
// the feed, the worker or the network directly: everything goes through an
// object with the methods documented below. Two implementations exist:
//   - reader/demo-services.mjs: fictional, in this browser tab only (?demo);
//   - the real one, wired from reader/store.mjs, embed.mjs, searches.mjs,
//     text.mjs and feed.mjs (see connectServices below; not wired yet).
//
// Shapes (plain objects, JSON-serializable):
//
// Profile = {
//   name: string,                       // "First name" (Settings > Name & topics…)
//   topics: [{name, priority|null, aliases: string}],  // 1–10; priorities sum to 100 or are all null
//   bio: string,                        // "Current research or learning goal"
//   seedWorks: string,                  // "Example papers" (one per line)
//   authors: string,                    // "Researchers to follow" (one per line)
//   contextKeywords: string,            // "Background interests" (one per line)
//   downweight: string[],               // "Topics to see less often"
//   topResearch: number,                // "Maximum research items" 1–30
//   sections: {industry|ai|regulatory|world: {on: boolean, max: number}},  // max 0–30
//   publicationEnrichment: boolean,     // "Look up paper details online"
//   summary: {backend: "extractive"|"api"|"anthropic", baseUrl, model, hasKey: boolean},
//   timeZone: string,                   // IANA, detected on first save
//   readingMode: "full"|"usual"|"minimal",  // digest size (the "reading amount")
// }
//
// DigestItem = {
//   key, label ("R1"), section, title, url, venue, authors, publishedAt (ISO|null),
//   abstract, doi, preprint: boolean, sourceBucket, topic (best-matching interest|""),
//   topPick: boolean, priority: "spotlight"|"read"|"skim",
//   summary: {keyFinding, whyRead, caveat},   // any may be ""
//   grade: 100|70|40|10|null, reasons: string[], saved: boolean,
// }
// Digest = {id: "YYYY-MM-DD", brewedAt (ms), mode, summarizer: string,
//   items: DigestItem[], funnel: {window_days, recent, after_filters, after_quality_gate},
//   sourceCheck: [{source, status: "ok"|"failed"|"stale", newest (ISO|null)}]}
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
  saveProfile: "(Profile) -> Profile",
  // PubMed spelling check of one edited topic name (network, only after typing stops).
  checkTopicWording: "(name) -> {suggestion: string|null}",
  // A small paid test call to the configured summary API (only when clicked).
  testSummaryConnection: "({backend, baseUrl, model, apiKey}) -> {ok, message}",
  // ---- Brew ----------------------------------------------------------------------
  // Runs off the main thread (reader/worker.mjs). onProgress({stage, detail,
  // fraction}) with stage in ingest|dedupe|rank|summarize|render|done.
  // Resolves only when the new digest is stored; a degraded run rejects
  // {kind:"degraded"} and leaves the previous digest in place.
  brew: "({mode, signal, onProgress}) -> {digestId, count}",
  // ---- Digests -------------------------------------------------------------------
  listDigests: "-> [{id, brewedAt, count}] newest first",
  getDigest: "(id) -> Digest|null",
  // ---- Ratings, reasons, saved -------------------------------------------------------
  rate: "(key, grade 100|70|40|10|null) -> {grade}",
  setReasons: "(key, reasons[]) -> {reasons}",
  setSaved: "(key, saved) -> {saved}",
  listSaved: "({query, offset, limit}) -> {total, items: (DigestItem & {savedAt})[]}",
  feedbackStats: "-> {good, bad, signed, threshold, useful: [{digestId, useful, rated, shown}]}",
  // ---- Text (reader/text.mjs) ------------------------------------------------------------
  copyForAI: "(items DigestItem[], {scope: 'item'|'section', sectionName, date}) -> string",
  copySummary: "(item) -> string",
  ris: "(items) -> {filename, text}",
  // ---- Data -------------------------------------------------------------------------------
  exportBackup: "({includeCredentials}) -> {filename, blob}",
  // Replaces (never merges) after the page has confirmed; keeps a recovery copy.
  restoreBackup: "(File) -> {summary: string}",
  protectStorage: "-> {persisted: boolean}",
  // Desktop app ("Bring this reading desk to the app"): status, connect from
  // the #connect= link the app opens, push the reading desk, disconnect.
  companionStatus: "-> {connected: boolean, address: string|null}",
  companionConnect: "({address, key}) -> {connected}",
  companionPush: "-> {summary: string}",
  companionDisconnect: "-> {connected: false}",
  // ---- Display preferences (theme, compact view) ------------------------------------------
  getPrefs: "-> {theme: 'light'|'dark'|'', display: 'comfortable'|'compact'}",
  setPrefs: "(partial) -> prefs",
  // ---- Release notice -----------------------------------------------------------------------
  markReleaseSeen: "(version) -> void",
  markBackupReminder: "('later') -> void",
});

// A new reader's settings before the first save (old SETTINGS defaults:
// optional sections start off on first use, with these maximums).
const SECTION_DEFAULTS = { industry: { on: false, max: 6 }, ai: { on: false, max: 4 },
  regulatory: { on: false, max: 3 }, world: { on: false, max: 3 } };

export function defaultProfile() {
  return { name: "", topics: [], bio: "", seedWorks: "", authors: "", contextKeywords: "", downweight: [],
    topResearch: 12, sections: structuredClone(SECTION_DEFAULTS), publicationEnrichment: false,
    summary: { backend: "extractive", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", hasKey: false },
    timeZone: "", readingMode: "usual" };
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
 * otherwise the real modules are wired. Until they are, this rejects with
 * kind "unavailable" so the page shows an honest error, never demo data.
 */
export async function connectServices(location = globalThis.location) {
  const demo = /[?&#]demo\b/.test(`${location?.search || ""}${location?.hash || ""}`);
  if (demo) {
    const { createDemoServices } = await import("./demo-services.mjs");
    // ?demo&release shows the "what's new" notice once, for trying it out.
    return checkServices(createDemoServices({ simulateRelease: /[?&]release\b/.test(location?.search || "") }));
  }
  // Wiring point for the real modules (store.mjs, embed.mjs, searches.mjs,
  // text.mjs, feed.mjs). Not yet available in this build.
  throw serviceError("unavailable", "This reader build is not wired to its storage yet. Open it with ?demo to try the fictional demo.");
}
