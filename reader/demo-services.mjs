// Fictional stand-in for the reader's services (reader/services.mjs), so the
// pages can be tried before the real store, embedding, searches and text
// modules are wired. Everything stays in this browser's localStorage under one
// demo key; the brew is real (reader/worker.mjs runs brewDigest on the
// fictional golden feed in reader/fixtures/), nothing is sent anywhere.
import { serviceError, defaultProfile, backupReminderDue, restoreSummary, validateProfile } from "./services.mjs";
// The same card facts and tracked rows as the reader's own data (ics.mjs, web.py).
import { opportunityView, trackedRow } from "./real-services.mjs";
import { isSemanticVote } from "./digest.mjs";
import { trackedViews } from "./ics.mjs";

const KEY = "dailydigest-reader-demo-v1";
export const DEMO_RELEASE = { version: "2026.12.14", date: "2026-12-14",
  changes: ["The reading desk now opens without downloading the app.", "Brewing takes seconds instead of minutes."] };

const firstSentence = (text) => {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const match = clean.match(/^.*?[.!?](?=\s|$)/);
  return match ? match[0] : clean;
};

export function localDay(ms, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || undefined, year: "numeric", month: "2-digit",
    day: "2-digit" }).format(new Date(ms));
}

// One worker pick -> the page's DigestItem.
export function pickToItem(pick, index, counters) {
  const it = pick.item;
  const section = pick.section;
  counters[section] = (counters[section] || 0) + 1;
  const prefix = { research: "R", industry: "I", ai: "A", regulatory: "C", world: "W" }[section] || "N";
  const research = section === "research";
  const topic = pick.attribution?.primary || "";
  return {
    key: it.key, label: `${prefix}${counters[section]}`, section, title: it.title, url: it.url,
    venue: it.source, authors: it.authors || "", publishedAt: it.published_at || null,
    abstract: it.abstract || "", doi: it.metadata?.doi || "", preprint: !!it.facts?.preprint,
    sourceBucket: it.bucket || "", topic: research ? topic : "",
    topPick: counters[section] <= (research ? 3 : 1),
    priority: index < 2 ? "spotlight" : research ? "read" : "skim",
    summary: research && it.abstract
      ? { keyFinding: firstSentence(it.abstract), whyRead: topic ? `It matches your interest in ${topic}.` : "", caveat: it.facts?.preprint ? "Preprint, not yet peer reviewed." : "" }
      : { keyFinding: "", whyRead: "", caveat: "" },
    score: pick.score,
    // "Why this pick?" as the brew gives it (digest.mjs whyShown/topicSupport).
    interest: research ? topic : "",
    whyShown: pick.whyShown || [],
    topicSupport: pick.topicSupport || null,
  };
}

// Fictional funding calls and events (opportunities.mjs opportunityDisplay
// shapes), dated from the brew day so countdowns and Coming deadlines show.
const addDays = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
export function demoOpportunities(digestId) {
  const d = (n) => addDays(digestId, n);
  return [
    { key: "demo-opp-1", section: "opportunities", title: "Seed grants for early-career laboratory methods", venue: "Northwind Science Foundation",
      url: "https://example.org/northwind/seed-grants", publishedAt: `${d(-3)}T00:00:00Z`,
      abstract: "Fictional demo call: one-year awards for new laboratory methods led by researchers within ten years of their doctorate.",
      metadata: { deadline: d(9) },
      display: { kind: "funding", status: "Open", deadline: d(9), amount: "$20,000–$50,000", eligibility: "Potentially eligible",
        eligibility_reason: "Career stage and country match the call", eligibility_note: "Career stage and country match the call",
        event_dates: "", location: "Not stated", format: "", official: "Verified official source" } },
    { key: "demo-opp-2", section: "opportunities", title: "Collaborative instrument-sharing awards", venue: "Example Research Council",
      url: "https://example.org/erc-demo/instrument-sharing", publishedAt: `${d(-10)}T00:00:00Z`,
      abstract: "Fictional demo call: support for shared instruments across two or more institutions.",
      metadata: { deadline: d(52), deadlines: [{ date: d(24), label: "Letter of intent" }] },
      display: { kind: "funding", status: "Forecasted", deadline: d(52), amount: "Up to €250,000", eligibility: "Eligibility needs verification",
        eligibility_reason: "Applicant country is not stated in the call", eligibility_note: "Applicant country is not stated in the call",
        event_dates: "", location: "Not stated", format: "", official: "Verify source" } },
    { key: "demo-evt-1", section: "events", title: "Winter workshop on quantitative imaging", venue: "Lakeside Institute",
      url: "https://example.org/lakeside/imaging-workshop", publishedAt: `${d(-5)}T00:00:00Z`,
      abstract: "Fictional demo event: three days of talks and hands-on sessions on quantitative light microscopy.",
      metadata: { deadline: d(18), event_start: d(61), event_end: d(63) },
      display: { kind: "event", status: "Open", deadline: d(18), amount: "Amount not stated", eligibility: "Eligibility needs verification",
        eligibility_reason: "Check official requirements", eligibility_note: "",
        event_dates: `${d(61)}–${d(63)}`, location: "Lyon, France", format: "Hybrid", official: "Verified official source" } },
    { key: "demo-evt-2", section: "events", title: "Travel fellowships for summer courses", venue: "Example Biology Society",
      url: "https://example.org/ebs/travel-fellowships", publishedAt: `${d(-1)}T00:00:00Z`,
      abstract: "Fictional demo call: travel support for course participants.",
      metadata: { deadline: "Recurring call; see the official page for this round" },
      display: { kind: "call", status: "Recurring", deadline: "Recurring call; see the official page for this round", amount: "Up to $1,500",
        eligibility: "Eligibility needs verification", eligibility_reason: "Check official requirements", eligibility_note: "",
        event_dates: "", location: "Not stated", format: "", official: "Verified official source" } },
  ];
}
export const DEMO_TEA_NOTES = [
  "Tiny fact — Demo note: a cup of tea cools faster when stirred, because stirring keeps bringing warm liquid to the surface.",
  "Lab joke — Demo note: the centrifuge was unbalanced, so it went to therapy. It is still spinning the story.",
  "Tiny fact — Demo note: a leaf's colour comes from the light it reflects; chlorophyll absorbs most of the red and blue.",
  "Lab joke — Demo note: my experiment worked first time. I am now repeating it to find out what went wrong.",
];
const icsText = (lines) => lines.join("\r\n");

export function createDemoServices({ storage = globalThis.localStorage, now = () => Date.now(), simulateRelease = false,
  makeWorker = () => new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" }) } = {}) {
  const load = () => {
    try { return JSON.parse(storage.getItem(KEY)) || null; } catch { return null; }
  };
  const initialState = () => ({ profile: null, digests: {}, votes: {}, saved: {}, interested: {}, known: {}, prefs: { theme: "", display: "comfortable" },
    releaseSeen: null, backup: { lastExportAt: null, changesSince: 0, laterAt: null }, companion: null, shown: [] });
  let state = load() || initialState();
  state.interested ||= {}; state.known ||= {};
  const save = () => {
    try { storage.setItem(KEY, JSON.stringify(state)); } catch (error) {
      throw serviceError("storage", `This browser would not save the change: ${error.message}`);
    }
  };
  const changed = () => { state.backup.changesSince += 1; save(); };
  const allItems = () => Object.values(state.digests).flatMap((d) => d.items);
  // A tracked or known item is kept after its digest is replaced, as the store keeps its record.
  const findItem = (key) => allItems().find((it) => it.key === key) || state.saved[key]?.item || state.kept?.[key];
  const tz = () => state.profile?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const decorate = (item) => {
    const { facts, ...rest } = item;
    const out = { ...rest, grade: state.votes[item.key]?.grade ?? null,
      reasons: state.votes[item.key]?.reasons ?? [], saved: !!state.saved[item.key] };
    if (facts) Object.assign(out, { opportunity: opportunityView(facts.display, facts.metadata, localDay(now(), tz())),
      interested: !!state.interested[item.key], known: !!state.known[item.key] });
    return out;
  };

  const validate = validateProfile;

  return {
    async start() {
      // The first visit records the release silently and starts the backup clock.
      if (state.releaseSeen == null) { state.releaseSeen = DEMO_RELEASE.version; save(); }
      if (simulateRelease && state.profile && state.releaseSeen === DEMO_RELEASE.version) state.releaseSeen = "2026.12.01";
      state.backup.firstOpenAt ??= now();
      const ids = Object.keys(state.digests).sort().reverse();
      return { firstVisit: !state.profile, profile: state.profile, latestDigestId: ids[0] || null,
        release: { version: DEMO_RELEASE.version, notes: [DEMO_RELEASE], unseen: !!state.profile && state.releaseSeen !== DEMO_RELEASE.version },
        backup: { lastExportAt: state.backup.lastExportAt, changesSince: state.backup.changesSince,
          remind: !!state.profile && backupReminderDue({ lastExportAt: state.backup.lastExportAt, firstOpenAt: state.backup.firstOpenAt,
            laterAt: state.backup.laterAt, now: now(), persisted: false, canLinkFile: false }) },
        storage: { persisted: null, usage: null, quota: null } };
    },
    async getProfile() { return state.profile ? structuredClone(state.profile) : null; },
    async openAlexAccess() { return null; }, // The demo makes no personal searches.
    async saveProfile(profile) {
      const next = { ...defaultProfile(), ...(state.profile || {}), ...profile };
      next.topics = (next.topics || []).filter((t) => t.name?.trim()).map((t) => ({ name: t.name.trim(),
        priority: t.priority === "" || t.priority == null ? null : Number(t.priority), aliases: t.aliases || "", description: t.description || "" }));
      const errors = validate(next, !!state.profile?.summary?.hasKey);
      if (errors.length) throw serviceError("invalid", errors[0].message, { errors });
      if (profile.apiKey !== undefined) {
        next.summary = { ...next.summary, hasKey: !!profile.apiKey || (next.summary.hasKey && profile.apiKey !== "") };
        delete next.apiKey;
      }
      next.timeZone ||= Intl.DateTimeFormat().resolvedOptions().timeZone;
      state.profile = next;
      changed();
      return structuredClone(next);
    },
    async checkTopicWording(name) {
      const fixes = { "nanoparticel": "nanoparticle", "orgami": "origami", "protien": "protein" };
      let suggestion = String(name);
      for (const [wrong, right] of Object.entries(fixes)) suggestion = suggestion.replace(new RegExp(wrong, "gi"), right);
      return { suggestion: suggestion !== name ? suggestion : null };
    },
    async testSummaryConnection({ backend, model }) {
      return backend === "extractive" ? { ok: true, message: "Local extractive summaries need no connection." }
        : { ok: false, message: `Demo only: no request was sent to ${model || "the provider"}.` };
    },
    async brew({ mode = "usual", signal, onProgress = () => {} } = {}) {
      if (!state.profile) throw serviceError("invalid", "Add your topics in Settings first.");
      const t = now();
      const digestId = localDay(t, tz());
      const ids = Object.keys(state.digests).sort();
      const last = ids.filter((id) => id !== digestId).pop();
      const history = {
        votes: Object.entries(state.votes).map(([key, v], seq) => ({ key, value: v.grade >= 70 ? 1 : -1, grade: v.grade,
          reasons: v.reasons, at: v.at, seq, record: findItem(key)?.record || { key, identity: [] } })),
        shown: state.shown, known: [], carryover: [],
      };
      const worker = makeWorker();
      const id = `brew-${t}`;
      try {
        const result = await new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => { worker.postMessage({ type: "cancel", id });
            reject(serviceError("cancelled", "Brew stopped. Your previous digest is unchanged.")); });
          worker.addEventListener("message", ({ data }) => {
            if (data.id !== id) return;
            if (data.type === "progress") onProgress(data);
            else if (data.type === "done") resolve(data.result);
            else if (data.type === "error") reject(serviceError(data.kind, data.message));
          });
          worker.addEventListener("error", (event) => reject(serviceError("failed", event.message || "The brewing worker stopped")));
          worker.postMessage({ type: "brew", id, input: { source: "demo", base: new URL("./", import.meta.url).href,
            now: t, digestId, timeZone: tz(), mode, lastDigestAt: last ? state.digests[last].brewedAt : null,
            // Funding and events are the demo's own fictional items (below), not the worker's.
            history, reader: null, sections: Object.fromEntries(Object.entries(state.profile?.sections || {})
              .filter(([name]) => name !== "opportunities" && name !== "events")), topResearch: state.profile?.topResearch } });
        });
        const failed = result.sources.filter((s) => !s.ok);
        if (failed.length > result.sources.length / 2) {
          throw serviceError("degraded", `Only ${result.sources.length - failed.length} of ${result.sources.length} sources answered, so your previous digest stays.`);
        }
        onProgress({ stage: "render", detail: "Saving your digest…", fraction: 0.95 });
        const counters = {};
        const items = result.picks.map((p, i) => {
          const item = pickToItem(p, i, counters);
          item.record = { key: p.item.key, identity: p.item.identity, source: p.item.source, bucket: p.item.bucket, facts: p.item.facts };
          return item;
        });
        // The demo feed has no funding or events; fictional ones stand in when
        // the reader turned those sections on (a known one stays out).
        for (const section of ["opportunities", "events"]) {
          const on = state.profile?.sections?.[section];
          if (!on?.on) continue;
          demoOpportunities(digestId).filter((o) => o.section === section && !state.known[o.key]).slice(0, on.max || 5).forEach((o, n) => {
            items.push({ key: o.key, label: `${section === "events" ? "E" : "F"}${n + 1}`, section, title: o.title, url: o.url, venue: o.venue,
              authors: "", publishedAt: o.publishedAt, abstract: o.abstract, doi: "", preprint: false, sourceBucket: "",
              topic: "", topPick: n === 0, priority: "read", summary: { keyFinding: "", whyRead: "", caveat: "" },
              plainSummary: o.abstract, whyShown: [], topicSupport: null,
              facts: { display: o.display, metadata: o.metadata }, record: { key: o.key, identity: [], source: o.venue } });
          });
        }
        state.digests[digestId] = { id: digestId, brewedAt: t, mode, summarizer: "Extractive", items,
          funnel: result.funnel, sourceCheck: result.sources.map((s) => ({ source: s.source, status: s.ok ? "ok" : "failed",
            items: s.items, newest: result.feedGeneratedAt })) };
        state.shown = state.shown.filter((s) => s.digestId !== digestId)
          .concat(items.map((it) => ({ key: it.key, digestId, at: t, section: it.section, identity: it.record.identity })));
        changed();
        onProgress({ stage: "done", detail: "Done!", fraction: 1 });
        return { digestId, count: items.length };
      } finally {
        worker.terminate();
      }
    },
    async listDigests() {
      return Object.values(state.digests).sort((a, b) => b.id.localeCompare(a.id))
        .map((d) => ({ id: d.id, brewedAt: d.brewedAt, count: d.items.length }));
    },
    async getDigest(id) {
      const d = state.digests[id];
      return d ? { ...d, items: d.items.map(decorate) } : null;
    },
    async rate(key, grade) {
      if (grade == null) delete state.votes[key];
      else state.votes[key] = { grade, reasons: grade <= 40 ? state.votes[key]?.reasons || [] : [], at: now() };
      changed();
      return { grade };
    },
    async setReasons(key, reasons) {
      if (!state.votes[key]) throw serviceError("invalid", "Rate the item before choosing a reason.");
      state.votes[key].reasons = [...new Set(reasons)];
      changed();
      return { reasons: state.votes[key].reasons };
    },
    async setSaved(key, saved) {
      if (saved) {
        const item = findItem(key);
        if (!item) throw serviceError("invalid", "That item is no longer available.");
        state.saved[key] = { savedAt: now(), item };
      } else delete state.saved[key];
      changed();
      return { saved };
    },
    async importSaved() { throw serviceError("invalid", "Open the regular Reader to import saved items outside this demo."); },
    async listSaved({ query = "", offset = 0, limit = 50 } = {}) {
      const q = query.trim().toLowerCase();
      const rows = Object.values(state.saved).sort((a, b) => b.savedAt - a.savedAt)
        .filter(({ item }) => !q || [item.title, item.authors, item.doi, item.venue, item.abstract,
          item.summary?.keyFinding].join(" ").toLowerCase().includes(q));
      return { total: rows.length, items: rows.slice(offset, offset + limit).map(({ item, savedAt }) => ({ ...decorate(item), savedAt })) };
    },
    async feedbackStats() {
      const votes = Object.values(state.votes);
      const useful = Object.values(state.digests).sort((a, b) => b.id.localeCompare(a.id)).map((d) => ({
        digestId: d.id, shown: d.items.filter((it) => it.section === "research").length,
        rated: d.items.filter((it) => it.section === "research" && state.votes[it.key]).length,
        useful: d.items.filter((it) => it.section === "research" && state.votes[it.key]?.grade >= 70).length }));
      return { good: votes.filter((v) => v.grade >= 70).length, bad: votes.filter((v) => v.grade <= 40).length,
        topicRatings: votes.filter((v) => isSemanticVote(v.grade >= 70 ? 1 : -1, v.reasons)).length,
        signed: votes.length, threshold: 30, useful };
    },
    async copyForAI(items, { scope = "item", sectionName = "", date = "" } = {}) {
      const describe = (it) => {
        const lines = [`Title: ${it.title}`];
        const source = [it.venue, it.publishedAt?.slice(0, 10)].filter(Boolean).join(" · ");
        if (source) lines.push(`Source: ${source}`);
        if (it.authors) lines.push(`Authors: ${it.authors}`);
        lines.push(it.doi ? `DOI: https://doi.org/${it.doi}` : `Link: ${it.url}`);
        const label = it.section === "research" ? "Abstract" : "Text";
        lines.push(it.abstract ? `${label}: ${it.abstract}` : `${label}: not available (title only)`);
        return lines;
      };
      if (scope === "item") {
        const it = items[0];
        const ask = it.section === "research"
          ? "Help me decide whether to read this paper in full. Using only the information below, give:\n1. the main finding in two sentences;\n2. the approach or method;\n3. why it matters;\n4. limitations or open questions.\nSay so if the abstract is not enough to tell."
          : "Using only the information below, summarize this item in three sentences and say who it matters to. Say so if the text is not enough to tell.";
        return `${ask}\n\n${describe(it).join("\n")}`;
      }
      const research = items[0]?.section === "research";
      const noun = research ? (items.length === 1 ? "paper" : "papers") : (items.length === 1 ? "item" : "items");
      const worth = research ? "reading in full" : "my attention";
      const where = `the ${sectionName} section of my DailyDigest${date ? ` (${date})` : ""}`;
      const top = Math.min(3, items.length);
      const ask = items.length === 1
        ? `Below is the only ${noun} in ${where}. Using only this information, give a one-line takeaway and say whether it is worth ${worth}.`
        : `Below are the ${items.length} ${noun} in ${where}. Using only this information, give a one-line takeaway for each, then name the ${top === 2 ? "two" : "three"} most worth ${worth} and why.`;
      return `${ask}\n\n${items.map((it, i) => { const l = describe(it); return `${i + 1}. ${l[0]}\n${l.slice(1).map((x) => `   ${x}`).join("\n")}`; }).join("\n\n")}`;
    },
    async copySummary(it) {
      const meta = [it.venue, it.authors].filter(Boolean).join(" · ");
      return [it.title, meta, it.url, "", it.summary?.keyFinding || it.abstract,
        it.summary?.whyRead ? `Why read: ${it.summary.whyRead}` : null,
        it.summary?.caveat ? `Caveat: ${it.summary.caveat}` : null].filter((x) => x != null).join("\n");
    },
    async ris(items) {
      const lines = items.flatMap((it) => ["TY  - JOUR", `TI  - ${it.title}`,
        ...String(it.authors || "").split(/;\s*/).filter(Boolean).map((a) => `AU  - ${a}`),
        it.venue ? `JO  - ${it.venue}` : null, it.publishedAt ? `PY  - ${it.publishedAt.slice(0, 4)}` : null,
        it.doi ? `DO  - ${it.doi}` : null, it.url ? `UR  - ${it.url}` : null,
        it.abstract ? `AB  - ${it.abstract}` : null, "ER  - ", ""].filter((x) => x != null));
      return { filename: items.length === 1 ? "dailydigest-item.ris" : "dailydigest-saved.ris", text: lines.join("\r\n") };
    },
    async exportBackup({ includeCredentials = false } = {}) {
      const copy = structuredClone(state);
      if (!includeCredentials && copy.profile) copy.profile.summary.hasKey = false;
      state.backup.lastExportAt = now();
      state.backup.changesSince = 0;
      save();
      const day = localDay(now(), tz());
      return { filename: `dailydigest-backup-${day}.json`,
        blob: new Blob([JSON.stringify({ kind: "dailydigest-reader-demo", version: 1, state: copy })], { type: "application/json" }) };
    },
    async restoreBackup(file) {
      let parsed;
      try { parsed = JSON.parse(await file.text()); } catch { throw serviceError("invalid", "This file is not a DailyDigest backup."); }
      if (parsed?.kind !== "dailydigest-reader-demo" || !parsed.state) throw serviceError("invalid", "This file is not a DailyDigest backup.");
      state = parsed.state;
      save();
      return { summary: restoreSummary({ digests: Object.keys(state.digests).length,
        votes: Object.keys(state.votes).length, saved: Object.keys(state.saved).length }) };
    },
    async pinForTomorrow(digestId, keys) { return { pinned: keys.length }; },
    async setInterested(key, on) {
      if (!findItem(key)?.facts) throw serviceError("invalid", "Only funding and event items can be tracked.");
      if (on) { state.interested[key] = now(); (state.kept ||= {})[key] = findItem(key); } else delete state.interested[key];
      changed();
      return { interested: !!on };
    },
    async setKnown(key, on) {
      if (!findItem(key)?.facts) throw serviceError("invalid", "Only funding and event items can be marked known.");
      if (on) { state.known[key] = now(); (state.kept ||= {})[key] = findItem(key); } else delete state.known[key];
      changed();
      return { known: !!on };
    },
    async trackedDeadlines() {
      const today = localDay(now(), tz());
      const entries = Object.entries(state.interested).sort((a, b) => a[1] - b[1]).map(([key]) => ({ key, item: findItem(key) }))
        .filter((e) => e.item?.facts).map(({ key, item }) => ({ key, record: { key, title: item.title, url: item.url, source: item.venue,
          section: item.section, metadata: item.facts.metadata, display: item.facts.display } }));
      const byKey = new Map(entries.map((e) => [e.record.metadata, e.record.display]));
      return trackedViews(entries, { display: (metadata) => byKey.get(metadata), today }).map(trackedRow);
    },
    async calendarFile(key) {
      const item = findItem(key);
      if (!item?.facts) throw serviceError("invalid", "That item has no date to add to a calendar.");
      const view = opportunityView(item.facts.display, item.facts.metadata, localDay(now(), tz()));
      const day = (view.tracked.iso || localDay(now(), tz())).replaceAll("-", "");
      const text = icsText(["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//DailyDigest//Demo//EN", "BEGIN:VEVENT",
        `UID:${key}@demo.dailydigest`, `DTSTAMP:${new Date(now()).toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
        `DTSTART;VALUE=DATE:${day}`, `SUMMARY:${view.tracked.word}: ${item.title}`, `URL:${item.url}`,
        "DESCRIPTION:Fictional demo item. Confirm dates and eligibility on the official page.", "END:VEVENT", "END:VCALENDAR", ""]);
      return { filename: `dailydigest-${key}.ics`, blob: new Blob([text], { type: "text/calendar" }) };
    },
    async teaNotes() { return [...DEMO_TEA_NOTES]; },
    async storageState() {
      return { granted: false, canRequest: true, atRisk: false, status: "Stored on this device. Export a backup before clearing browser data.",
        buttonDisabled: false, showBanner: false };
    },
    async recoveryExport() {
      return { filename: "dailydigest-raw-recovery.json", blob: new Blob([JSON.stringify(state)], { type: "application/json" }),
        message: "Original browser data downloaded. Recovery files can contain credentials; keep this file private." };
    },
    async recoveryCopies() { return []; },
    async recoveryCopyExport() { return null; },
    async startFresh() { state = initialState(); save(); return { summary: "Started a fresh reading desk." }; },
    async linkedBackupState() {
      const support = { supported: false, status: "Demo only: the fictional demo does not link a backup file.", help: null };
      return { support, info: { linked: false }, status: support.status, controls: null };
    },
    async linkBackupFile() { throw serviceError("unavailable", "Demo only: the fictional demo does not link a backup file."); },
    async reconnectBackupFile() { return this.linkedBackupState(); },
    async saveLinkedCopy() { throw serviceError("unavailable", "Demo only: the fictional demo does not link a backup file."); },
    async setLinkedAutomatic() { return this.linkedBackupState(); },
    async restoreLinkedCopy() { throw serviceError("unavailable", "Demo only: the fictional demo does not link a backup file."); },
    async forgetBackupFile() { return this.linkedBackupState(); },
    async findOldSite() { return { found: false, needsReplace: false }; },
    async importOldSite() { throw serviceError("unavailable", "Demo only: there is no earlier reading desk to bring over."); },
    async protectStorage() {
      const persisted = await globalThis.navigator?.storage?.persist?.().catch(() => false);
      return { persisted: !!persisted };
    },
    async companionStatus() { return { connected: !!state.companion, address: state.companion?.address ?? null }; },
    async companionConnect({ address }) {
      if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(address)) throw serviceError("invalid", "The desktop app address must be on this computer.");
      state.companion = { address }; save();
      return { connected: true };
    },
    async companionPush() {
      if (!state.companion) throw serviceError("unavailable", "Connect the desktop app first.");
      throw serviceError("unavailable", "Demo only: nothing was sent to the desktop app.");
    },
    async companionDisconnect() { state.companion = null; save(); return { connected: false }; },
    async getPrefs() { return { ...state.prefs }; },
    async setPrefs(partial) { state.prefs = { ...state.prefs, ...partial }; save(); return { ...state.prefs }; },
    async markReleaseSeen(version) { state.releaseSeen = version; save(); },
    async markBackupReminder() { state.backup.laterAt = now(); save(); },
  };
}
