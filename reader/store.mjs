// The reader's own data, kept in this browser: papers it has seen, rated,
// saved or pinned, its digests, profile and settings.
//
// Everything sits behind a tiny adapter (get/put/delete/scan per object store,
// inside one transaction), so the same code runs over IndexedDB in the browser
// and over memory in node tests. `history()` hands brewDigest
// (reader/digest.mjs) exactly the history it reads, and `recordDigest()` saves
// a brew the way pipeline.run_all + store.publish_digest do: the digest, what
// it showed, and the "save for tomorrow" pins it used up, in one transaction.
//
// API for the page (app.mjs), all async:
//   const store = await openBrowserStore();            // or openStore(memoryAdapter()) in tests
//   Ratings:   vote(item, {value, grade, at, vec}), clearVote(key), addReason(key, r), removeReason(key, r)
//   Marks:     setKnown / setSaved / setInterested(item | key, on, {at, vec}), pin(item, {digestId, vec}), unpin(key)
//   Values:    getProfile/setProfile, getSettings/setSettings, getUiPrefs/setUiPrefs, getSecrets/setSecret(name, value)
//   Brewing:   history({now, digestId, minTopicRelevance}) -> brewDigest's history;
//              recordDigest({digestId, now, result, mode, windowDays, vectorOf}); markViewed(digestId, keys?)
//   Vectors:   personalVectors() -> [[key, Float32Array]] for feed.setPersonal; missingVectors({now}) -> [{key, text}]
//              to embed once; putVectors(entries); refreshRecords(feed.items) on every feed load
//   Reading:   getItem(key), digest(id), digests(), counts()
//   Deadlines: setInterested(item, on) tracks, setInterested(key, false) is "Stop tracking";
//              setKnown(item, on) / setKnown(key, false) is "Mark known" (manual only);
//              trackedItems() -> [{key, at, record}] oldest mark first, for ics.mjs trackedViews/comingDeadlines
//   Pip:       teaDeckForDay(day), teaNoteLastShown(), recordTeaDeck(day, cards), teaBrewInputs(digestId) (tea.mjs)
//   Settings:  resolvePaperExamples(entries, {feedItems}) -> {resolved, missing}: seed works by DOI; when
//              `missing` is non-empty show SEED_WORKS_MESSAGE + missing.join(", ")
//   Upkeep:    prune({now, retentionDays}) after each brew (prune.py's retention rules)
//   Safety:    recoveryCopies() -> [{name, at, reason, counts}] (newest first, at most three),
//              recoveryCopy(name) -> stores; reset({now}) for "Start a fresh reading desk";
//              replaceAll(stores, {recovery: {reason, at}}) keeps the replaced desk as a recovery copy.
//   Backups, the old-site import and the app hand-over live in backup.mjs and import-old.mjs.
import { SHOWN_LOOKBACK_DAYS, REASON_PENALTIES } from "./digest.mjs";
import { fold } from "./profile.mjs";
import { SELECT_DEFAULTS } from "./select.mjs";

const DAY = 86400000;
export const STORE_SCHEMA_VERSION = 1;
export const DATABASE_NAME = "dailydigest-reader";
// Facet coverage looks back a week (pipeline._apply_topic_selection_preferences).
export const FACET_LOOKBACK_DAYS = 7;
// Vectors brewDigest can still ask for: near-duplicates look back 7 days,
// publication versions 14; keep shown papers' vectors a little longer.
export const SHOWN_VECTOR_DAYS = 16;
// pipeline.SECTION_LABEL_PREFIX
export const SECTION_LABEL_PREFIX = Object.freeze({ research: "R", industry: "I", ai: "A", regulatory: "G",
  world: "W", opportunities: "F", events: "E" });
export const ALLOWED_REASONS = Object.freeze(Object.keys(REASON_PENALTIES));
// Settings.retention_days: digests and papers nothing else holds last this long.
export const RETENTION_DAYS = 30;
// "Up to three copies are retained." (the restore dialog)
export const MAX_RECOVERY_COPIES = 3;
export const SEED_WORKS_MESSAGE = "Replace each unmatched DOI with its paper title or a short description. ";
// Device-only credential. Never export, retain in recovery copies or accept from a backup.
export const OPENALEX_SECRET = "READER_OPENALEX_KEY";
// Recovery copies live in kv under "recovery:<time>:<n>"; they never enter a
// backup, a dump or the counts.
export const isRecoveryName = (name) => typeof name === "string" && (name === "recovery" || name.startsWith("recovery:"));
// Caches a brew rebuilds on its own; backups leave them out.
export const isLocalCacheName = (name) => name === "searchVectors" || name === "opportunityQuery";

// Object stores and the field each is keyed by.
export const STORES = Object.freeze({
  items: "key", // {key, seq, record, partial?}: the paper as the feed carried it
  votes: "key", // {key, value, grade, at, logId}: the current rating (votes)
  voteLog: "id", // {id, key, value, grade, at, cleared?}: every rating action (feedback_events)
  reasons: "key", // {key, reasons}: reason chips on a non-positive rating (vote_reasons)
  digests: "id", // {id, createdAt, runId, runAt, itemCount, mode, windowDays, funnel, picks, missedTopJournals}
  shown: "id", // {id, key, digestId, at, section, kind}: papers a digest showed
  known: "key", // {key, at}: "I've seen this" (known_items)
  saved: "key", // {key, at}: Saved (bookmarks)
  interested: "key", // {key, at}: tracked deadlines (interested_items)
  carryover: "key", // {key, pinnedDigestId, at, order}: "save for tomorrow" (carryover_items)
  vectors: "key", // {key, vec: Float32Array}: this paper's comparison vector
  kv: "name", // {name, value}: profile, settings (opportunityProfile), uiPrefs, meta, teaDecks, carriedFiles
  secrets: "name", // {name, value}: API keys; never leave this device unless asked
});
const STORE_NAMES = Object.keys(STORES);

// ---- Adapters -----------------------------------------------------------------

// An adapter runs `work(tx)` in one transaction over the named stores. tx offers
// get(store, key), put(store, value), delete(store, key), scan(store) and
// clear(store), each returning a promise. A failure anywhere leaves nothing
// written. With IndexedDB, `work` must await only tx calls (an await on
// anything else lets the browser commit the transaction early).

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

export function memoryAdapter(initial = {}) {
  let data = Object.fromEntries(STORE_NAMES.map((name) => [name, new Map(
    (initial[name] || []).map((value) => [value[STORES[name]], clone(value)]))]));
  let queue = Promise.resolve();
  const run = async (names, mode, work) => {
    const staged = mode === "readwrite" ? Object.fromEntries(names.map((n) => [n, new Map(data[n])])) : data;
    const known = (name) => {
      if (!names.includes(name)) throw new Error(`Store ${name} is outside this transaction`);
      return staged[name];
    };
    const writable = () => { if (mode !== "readwrite") throw new Error("Read-only transaction"); };
    const tx = {
      get: async (name, key) => clone(known(name).get(key)),
      put: async (name, value) => {
        writable();
        const key = value?.[STORES[name]];
        if (key === undefined || key === null) throw new Error(`A ${name} record needs ${STORES[name]}`);
        known(name).set(key, clone(value));
      },
      delete: async (name, key) => { writable(); known(name).delete(key); },
      clear: async (name) => { writable(); known(name).clear(); },
      scan: async (name) => [...known(name).values()].map(clone),
    };
    const result = await work(tx);
    if (mode === "readwrite") data = { ...data, ...staged };
    return result;
  };
  return {
    // Transactions run one at a time, as IndexedDB serializes overlapping writers.
    transaction(names, mode, work) {
      const next = queue.then(() => run(names, mode, work));
      queue = next.catch(() => {});
      return next;
    },
    close() {},
  };
}

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export async function indexedDBAdapter(indexedDB, name = DATABASE_NAME) {
  const open = indexedDB.open(name, STORE_SCHEMA_VERSION);
  open.onupgradeneeded = () => {
    const db = open.result;
    for (const [store, keyPath] of Object.entries(STORES)) {
      if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath });
    }
  };
  const db = await request(open);
  return {
    transaction(names, mode, work) {
      const txn = db.transaction(names, mode);
      const done = new Promise((resolve, reject) => {
        txn.oncomplete = resolve;
        txn.onerror = () => reject(txn.error);
        txn.onabort = () => reject(txn.error || new Error("Browser storage transaction aborted"));
      });
      const tx = {
        get: (store, key) => request(txn.objectStore(store).get(key)),
        put: (store, value) => request(txn.objectStore(store).put(value)),
        delete: (store, key) => request(txn.objectStore(store).delete(key)),
        clear: (store) => request(txn.objectStore(store).clear()),
        scan: (store) => request(txn.objectStore(store).getAll()),
      };
      return (async () => {
        let result;
        try {
          result = await work(tx);
        } catch (error) {
          try { txn.abort(); } catch { /* already finished */ }
          await done.catch(() => {});
          throw error;
        }
        await done;
        return result;
      })();
    },
    close() { db.close(); },
  };
}

// ---- Records -------------------------------------------------------------------

// Fields brewDigest adds to a feed record while scoring; never stored.
const SCORING_FIELDS = ["vec", "text", "id", "reasonPenalty"];

export function storedRecord(item) {
  const record = { ...item };
  for (const field of SCORING_FIELDS) delete record[field];
  // A feed record's [manifest, row] vector pointer means nothing after today.
  delete record.vector;
  return record;
}

// What a rating teaches beyond the paper's vector (digest.reasonPenaltyMap).
export const ratedRecord = (record) => ({ source: record.source || "", bucket: record.bucket || "",
  facts: { ctype: record.facts?.ctype || "" }, identity: [...(record.identity || [])] });

// item_text: the text whose vector a paper carries.
export function itemText(record) {
  const title = String(record.title || "").trim(), abstract = String(record.abstract || "").trim();
  return abstract ? `${title}. ${abstract}` : title;
}

const toVector = (vec) => (vec == null ? null : vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec));

function labelPicks(picks) {
  const counters = {};
  return picks.map((pick) => {
    const prefix = SECTION_LABEL_PREFIX[pick.section || pick.item?.section || ""] || "X";
    counters[prefix] = (counters[prefix] || 0) + 1;
    return `${prefix}${counters[prefix]}`;
  });
}

// ---- The store ----------------------------------------------------------------

export function openStore(adapter) {
  const tx = (names, mode, work) => adapter.transaction(names, mode, work);
  const readAll = (names) => tx(names, "readonly", async (t) =>
    Object.fromEntries(await Promise.all(names.map(async (n) => [n, await t.scan(n)]))));

  async function nextCounter(t, name) {
    const meta = (await t.get("kv", "meta"))?.value || {};
    const value = (meta[name] || 0) + 1;
    await t.put("kv", { name: "meta", value: { ...meta, [name]: value } });
    return value;
  }

  // Keep the paper itself, so Saved and past digests render without the feed.
  async function keepItem(t, item, vec, at = Date.now()) {
    if (!item?.key) throw new Error("A paper needs its key");
    const existing = await t.get("items", item.key);
    const seq = existing?.seq ?? await nextCounter(t, "itemSeq");
    // storedAt plays fetched_at in retention: when this device first kept the paper.
    await t.put("items", { key: item.key, seq, storedAt: existing?.storedAt ?? at, record: storedRecord(item) });
    const vector = toVector(vec);
    if (vector) await t.put("vectors", { key: item.key, vec: vector });
    return seq;
  }

  const store = {
    adapter,

    async getItem(key) {
      return tx(["items"], "readonly", (t) => t.get("items", key));
    },

    // ---- Ratings (votes.py record_vote_by_id, clear_rating_by_id) ----
    async vote(item, { value, grade = null, at = Date.now(), vec = null }) {
      if (![-1, 0, 1].includes(value)) throw new Error("A rating is -1, 0 or 1");
      return tx(["items", "votes", "voteLog", "reasons", "kv", "vectors"], "readwrite", async (t) => {
        await keepItem(t, item, vec, at);
        const logId = await nextCounter(t, "voteLog");
        await t.put("voteLog", { id: logId, key: item.key, value, grade, at });
        await t.put("votes", { key: item.key, value, grade, at, logId });
        // A positive rating carries no reasons.
        if (value === 1) await t.delete("reasons", item.key);
      });
    },

    async clearVote(key, { at = Date.now() } = {}) {
      return tx(["votes", "voteLog", "reasons", "kv"], "readwrite", async (t) => {
        const had = await t.get("votes", key), reasons = await t.get("reasons", key);
        if (!had && !reasons) return false;
        await t.delete("votes", key);
        await t.delete("reasons", key);
        const logId = await nextCounter(t, "voteLog");
        await t.put("voteLog", { id: logId, key, value: 0, grade: null, at, cleared: true });
        return true;
      });
    },

    // Reason chips apply to a neutral or negative rating only.
    async addReason(key, reason) {
      if (!ALLOWED_REASONS.includes(reason)) return false;
      return tx(["votes", "reasons"], "readwrite", async (t) => {
        const vote = await t.get("votes", key);
        if (!vote || vote.value === 1) return false;
        const reasons = (await t.get("reasons", key))?.reasons || [];
        if (!reasons.includes(reason)) await t.put("reasons", { key, reasons: [...reasons, reason] });
        return true;
      });
    },

    async removeReason(key, reason) {
      return tx(["reasons"], "readwrite", async (t) => {
        const reasons = (await t.get("reasons", key))?.reasons || [];
        const left = reasons.filter((r) => r !== reason);
        if (left.length === reasons.length) return false;
        if (left.length) await t.put("reasons", { key, reasons: left });
        else await t.delete("reasons", key);
        return true;
      });
    },

    // ---- Marks: known, saved, interested ----
    async setMark(mark, item, on, { at = Date.now(), vec = null } = {}) {
      if (!["known", "saved", "interested"].includes(mark)) throw new Error(`Unknown mark ${mark}`);
      return tx(["items", mark, "kv", "vectors"], "readwrite", async (t) => {
        const key = typeof item === "string" ? item : item.key;
        const present = Boolean(await t.get(mark, key));
        if (present === Boolean(on)) return false;
        if (on) {
          if (typeof item === "string") {
            if (!await t.get("items", key)) throw new Error("Mark a paper with its record");
          } else {
            await keepItem(t, item, vec, at);
          }
          await t.put(mark, { key, at });
        } else {
          await t.delete(mark, key);
        }
        return true;
      });
    },
    setKnown(item, on, options) { return store.setMark("known", item, on, options); },
    async mergeSaved(entries, identity) {
      return tx(["items", "saved", "kv"], "readwrite", async t => {
        const saved = new Set((await t.scan("saved")).map(row => row.key));
        const keys = new Map();
        for (const { key, record } of await t.scan("items")) {
          const id = identity(record);
          if (!keys.has(id) || saved.has(key)) keys.set(id, key);
        }
        let added = 0;
        for (const { item, at } of entries) {
          const id = identity(item);
          let key = keys.get(id);
          if (saved.has(key)) continue;
          if (!key) {
            key = "import-" + crypto.randomUUID();
            await keepItem(t, { ...item, key }, null, at);
            keys.set(id, key);
          }
          await t.put("saved", { key, at });
          saved.add(key);
          added++;
        }
        return added;
      });
    },
    setSaved(item, on, options) { return store.setMark("saved", item, on, options); },
    setInterested(item, on, options) { return store.setMark("interested", item, on, options); },

    // ---- "Save for tomorrow" (store.add_carryover_items) ----
    async pin(item, { digestId = null, at = Date.now(), vec = null } = {}) {
      return tx(["items", "carryover", "kv", "vectors"], "readwrite", async (t) => {
        if (await t.get("carryover", item.key)) return false; // on_conflict_do_nothing
        await keepItem(t, item, vec, at);
        const order = await nextCounter(t, "pinOrder");
        await t.put("carryover", { key: item.key, pinnedDigestId: digestId, at, order });
        return true;
      });
    },
    async unpin(key) {
      return tx(["carryover"], "readwrite", async (t) => {
        if (!await t.get("carryover", key)) return false;
        await t.delete("carryover", key);
        return true;
      });
    },

    // ---- Profile, settings, interface preferences, credentials ----
    async getValue(name, fallback = null) {
      const entry = await tx(["kv"], "readonly", (t) => t.get("kv", name));
      return entry ? entry.value : fallback;
    },
    async setValue(name, value) {
      if (name === "meta" || isRecoveryName(name)) throw new Error(`${name} is managed by the store`);
      return tx(["kv"], "readwrite", (t) => t.put("kv", { name, value }));
    },
    getProfile() { return store.getValue("profile"); },
    setProfile(profile) { return store.setValue("profile", profile); },
    getSettings() { return store.getValue("settings", {}); },
    setSettings(settings) { return store.setValue("settings", settings); },
    getUiPrefs() { return store.getValue("uiPrefs", {}); },
    setUiPrefs(prefs) { return store.setValue("uiPrefs", prefs); },
    async getSecrets() {
      const rows = await tx(["secrets"], "readonly", (t) => t.scan("secrets"));
      return Object.fromEntries(rows.map((r) => [r.name, r.value]));
    },
    async setSecret(name, value) {
      return tx(["secrets"], "readwrite", (t) => (value == null || value === ""
        ? t.delete("secrets", name) : t.put("secrets", { name, value })));
    },

    // ---- Vectors ----
    async putVectors(entries) {
      return tx(["vectors"], "readwrite", async (t) => {
        for (const [key, vec] of entries) await t.put("vectors", { key, vec: toVector(vec) });
      });
    },
    // Every kept vector, for feed.loadFeed's setPersonal().
    async personalVectors() {
      const rows = await tx(["vectors"], "readonly", (t) => t.scan("vectors"));
      return rows.map((r) => [r.key, r.vec]);
    },
    // Papers brewDigest may compare that have no vector here: rated, pinned,
    // and recently shown. The UI embeds item_text with the local model once.
    async missingVectors({ now = Date.now() } = {}) {
      const s = await readAll(["items", "votes", "carryover", "shown", "vectors", "saved"]);
      const have = new Set(s.vectors.map((v) => v.key));
      const cutoff = now - SHOWN_VECTOR_DAYS * DAY;
      const wanted = new Set([...s.votes.map((v) => v.key), ...s.carryover.map((c) => c.key),
        // Imported bookmarks use text search. A vote or pin requests a vector above.
        ...s.saved.map((c) => c.key).filter(key => !key.startsWith("import-")), ...s.shown.filter((x) => x.at >= cutoff).map((x) => x.key)]);
      const items = new Map(s.items.map((it) => [it.key, it]));
      return [...wanted].filter((key) => !have.has(key) && items.has(key))
        .sort((a, b) => items.get(a).seq - items.get(b).seq)
        .map((key) => ({ key, text: itemText(items.get(key).record) }));
    },
    // Forget vectors no brew can ask for again; saved papers keep theirs for search.
    async pruneVectors({ now = Date.now() } = {}) {
      return tx(["vectors", "votes", "carryover", "shown", "saved"], "readwrite", async (t) => {
        const keep = new Set([...(await t.scan("votes")).map((v) => v.key),
          ...(await t.scan("carryover")).map((c) => c.key), ...(await t.scan("saved")).map((c) => c.key),
          ...(await t.scan("shown")).filter((x) => x.at >= now - SHOWN_VECTOR_DAYS * DAY).map((x) => x.key)]);
        let removed = 0;
        for (const row of await t.scan("vectors")) {
          if (!keep.has(row.key)) { await t.delete("vectors", row.key); removed += 1; }
        }
        return removed;
      });
    },

    // Upgrade kept papers from today's feed: an imported record whose paper the
    // feed lists takes the feed's exact facts, kind of source and identity.
    async refreshRecords(feedItems) {
      const byKey = new Map(feedItems.map((it) => [it.key, it]));
      return tx(["items"], "readwrite", async (t) => {
        let refreshed = 0;
        for (const row of await t.scan("items")) {
          const fresh = byKey.get(row.key);
          if (!fresh || !(row.partial || row.record.approximate)) continue;
          const record = storedRecord(fresh);
          for (const field of ["summary", "external_id"]) if (row.record[field] && !record[field]) record[field] = row.record[field];
          await t.put("items", { key: row.key, seq: row.seq, ...(row.storedAt != null ? { storedAt: row.storedAt } : {}), record });
          refreshed += 1;
        }
        return refreshed;
      });
    },

    // ---- Digests ----
    async digest(id) { return tx(["digests"], "readonly", (t) => t.get("digests", id)); },
    async digests() {
      const rows = await tx(["digests"], "readonly", (t) => t.scan("digests"));
      return rows.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    },

    // Persist one brew (pipeline.run_all → store.publish_digest, then
    // clear_carryover_items): the labelled picks, what they showed, and the pins
    // the brew evaluated. A same-day re-brew replaces the slate but keeps the
    // digest's creation time; picks the reader had already viewed stay shown.
    async recordDigest({ digestId, now = Date.now(), result, mode = "full", windowDays = null, vectorOf = null }) {
      if (!digestId || !result || !Array.isArray(result.picks)) throw new Error("recordDigest needs a digest id and a brew result");
      const seen = new Set(), picks = [];
      for (const pick of result.picks) {
        const key = pick.id ?? pick.item?.key;
        if (!key || seen.has(key)) continue; // store._dedupe_labeled_items
        seen.add(key);
        picks.push({ ...pick, key });
      }
      const labels = labelPicks(picks);
      const names = ["items", "digests", "shown", "carryover", "kv", "vectors"];
      return tx(names, "readwrite", async (t) => {
        const previous = await t.get("digests", digestId);
        const createdAt = previous?.createdAt ?? now;
        // Picks of the replaced run the reader viewed remain "shown", as
        // impressions of an earlier run do (selected and viewed).
        for (const old of previous?.picks || []) {
          if (old.viewed) {
            await t.put("shown", { id: `viewed\n${digestId}\n${previous.runId}\n${old.key}`, key: old.key,
              digestId, at: previous.runAt, section: old.section, kind: "viewed" });
          }
        }
        for (const row of await t.scan("shown")) {
          if (row.kind === "digest" && row.digestId === digestId) await t.delete("shown", row.id);
        }
        const runId = `${digestId}@${now}`;
        const stored = [];
        for (const [i, pick] of picks.entries()) {
          const item = pick.item || pick;
          const vec = item.vec ?? (vectorOf ? vectorOf(pick.key, item) : null);
          await keepItem(t, { ...item, key: pick.key }, vec, now);
          await t.put("shown", { id: `digest\n${digestId}\n${pick.key}`, key: pick.key, digestId, at: createdAt,
            section: pick.section || item.section || "", kind: "digest" });
          const a = pick.attribution || {};
          stored.push({ key: pick.key, label: labels[i], section: pick.section || item.section || "",
            score: pick.score ?? null, primaryFacet: a.primary || "", primaryFacetScore: a.primary ? a.primaryScore : null,
            topicScore: pick.feature?.topic ?? null, viewed: false });
        }
        for (const key of result.consumedPins || []) await t.delete("carryover", key);
        const digest = { id: digestId, createdAt, runId, runAt: now, itemCount: stored.length, mode, windowDays,
          funnel: result.funnel || null, picks: stored,
          // missed_top_journals, which Pip's brew cards read ("The nearest miss was ...").
          missedTopJournals: (result.notShown || []).map((m) => ({ source: m.source || "", score: m.score ?? null })) };
        await t.put("digests", digest);
        return digest;
      });
    },

    // The reader opened the digest (store.mark_digest_viewed): its latest run's
    // picks, or only those listed, count toward topic coverage.
    async markViewed(digestId, keys = null) {
      return tx(["digests"], "readwrite", async (t) => {
        const digest = await t.get("digests", digestId);
        if (!digest) return 0;
        const only = keys ? new Set(keys) : null;
        let count = 0;
        digest.picks = digest.picks.map((p) => {
          if (only && !only.has(p.key)) return p;
          count += 1;
          return { ...p, viewed: true };
        });
        await t.put("digests", digest);
        return count;
      });
    },

    // ---- What brewDigest reads ----
    // {votes, shown, known, carryover, facetHistory} for the brew of `digestId`
    // at `now`. minTopicRelevance is the reader's topic floor (settings).
    async history({ now = Date.now(), digestId = null,
      minTopicRelevance = SELECT_DEFAULTS.minTopicRelevance } = {}) {
      const s = await readAll(["items", "votes", "reasons", "shown", "known", "carryover", "digests"]);
      const items = new Map(s.items.map((it) => [it.key, it]));
      const reasons = new Map(s.reasons.map((r) => [r.key, r.reasons]));
      const recordOf = (key) => items.get(key)?.record || {};
      // Newest first, the later action first on equal times: latestVotes keeps
      // the first it meets, as votes ordered by created_at desc, id desc.
      const votes = s.votes.filter((v) => items.has(v.key))
        .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || b.logId - a.logId || 0)
        .map((v) => ({ key: v.key, value: v.value, grade: v.grade, reasons: [...(reasons.get(v.key) || [])],
          at: v.at, seq: items.get(v.key).seq, record: ratedRecord(recordOf(v.key)) }));
      const cutoff = now - SHOWN_LOOKBACK_DAYS * DAY;
      const shown = s.shown.filter((x) => x.at >= cutoff && items.has(x.key))
        .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
        .map((x) => ({ key: x.key, digestId: x.digestId, at: x.at, section: x.section || recordOf(x.key).section || "",
          identity: [...(recordOf(x.key).identity || [])] }));
      const known = s.known.filter((k) => items.has(k.key)).sort((a, b) => items.get(a.key).seq - items.get(b.key).seq)
        .map((k) => ({ key: k.key, identity: [...(recordOf(k.key).identity || [])] }));
      // A pin whose paper this device holds only partly (imported, not in the
      // feed since) cannot be scored like the brew; it waits for refreshRecords.
      const carryover = s.carryover.filter((c) => items.has(c.key) && !items.get(c.key).partial)
        .sort((a, b) => a.order - b.order)
        .map((c) => ({ item: { ...recordOf(c.key), key: c.key }, pinnedDigestId: c.pinnedDigestId ?? null }));
      return { votes, shown, known, carryover, facetHistory: facetHistory(s.digests, { now, digestId, minTopicRelevance }) };
    },

    async counts() {
      const s = await store.dump();
      return Object.fromEntries(STORE_NAMES.map((n) => [n, s[n].length]));
    },

    // ---- Tracked deadlines (store.interested_items) ----
    // Every tracked paper with its record, oldest mark first. Tracked and known
    // papers survive prune(), as voted and saved ones do.
    async trackedItems() {
      return tx(["interested", "items"], "readonly", async (t) => {
        const out = [];
        for (const mark of await t.scan("interested")) {
          const row = await t.get("items", mark.key);
          if (row) out.push({ key: mark.key, at: mark.at ?? null, seq: row.seq, record: row.record });
        }
        return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.seq - b.seq).map(({ key, at, record }) => ({ key, at, record }));
      });
    },

    // ---- Pip's tea deck (store.tea_deck_for_day, tea_note_last_shown, record_tea_deck) ----
    async teaDeckForDay(day) {
      const decks = await store.getValue("teaDecks", {});
      const notes = decks?.[String(day)];
      return Array.isArray(notes) ? notes.map(String) : null;
    },
    async teaNoteLastShown() {
      const decks = await store.getValue("teaDecks", {});
      const last = {};
      for (const [day, notes] of Object.entries(decks || {})) {
        if (!Array.isArray(notes)) continue;
        for (const note of notes.map(String)) if (day > (last[note] ?? "")) last[note] = day;
      }
      return last;
    },
    async recordTeaDeck(day, notes, { keepDays = 400 } = {}) {
      return tx(["kv"], "readwrite", async (t) => {
        const decks = { ...((await t.get("kv", "teaDecks"))?.value || {}) };
        decks[String(day)] = notes.map(String);
        const kept = Object.keys(decks).sort().reverse();
        for (const old of kept.slice(keepDays)) delete decks[old];
        await t.put("kv", { name: "teaDecks", value: decks });
      });
    },
    // What tea.brewObservations reads about a digest (tea_live._brew_observations).
    async teaBrewInputs(digestId) {
      return tx(["digests", "items", "votes"], "readonly", async (t) => {
        const digest = await t.get("digests", digestId);
        const voteTotal = (await t.scan("votes")).length;
        if (!digest) return { funnel: null, slate: 0, research: [], missed: [], voteTotal };
        const research = [];
        for (const pick of digest.picks || []) {
          if (!String(pick.label || "").startsWith("R")) continue;
          const row = await t.get("items", pick.key);
          if (row) research.push({ source: row.record?.source ?? "", published_at: row.record?.published_at ?? null });
        }
        return { funnel: digest.funnel || null, slate: (digest.picks || []).length, research,
          missed: digest.missedTopJournals || [], voteTotal };
      });
    },

    // Render a digest or the saved list without copying unrelated history,
    // vector caches, secrets or recovery backups out of IndexedDB.
    readingData(keys) {
      const marks = ["votes", "reasons", "saved", "interested", "known", "carryover"];
      return tx(["items", "kv", ...marks], "readonly", async t => {
        const data = Object.fromEntries(await Promise.all(marks.map(async name => [name, await t.scan(name)])));
        const wanted = keys ?? data.saved.map(row => row.key);
        const [profile, settings, ...items] = await Promise.all([
          t.get("kv", "profile"), t.get("kv", "settings"), ...wanted.map(key => t.get("items", key)),
        ]);
        return { ...data, profile: profile?.value || {}, settings: settings?.value || {}, items: items.filter(Boolean) };
      });
    },

    // ---- Whole-store copies (backup.mjs) ----
    // Every store, without recovery copies (withRecovery: true includes them).
    async dump({ withRecovery = false } = {}) {
      const s = await readAll(STORE_NAMES);
      s.secrets = s.secrets.filter((e) => e.name !== OPENALEX_SECRET);
      if (!withRecovery) s.kv = s.kv.filter((e) => !isRecoveryName(e.name));
      return s;
    },

    // Replace everything in one transaction. Callers validate first. With
    // `recovery`, a desk that held anything is kept as a recovery copy, and
    // only the newest MAX_RECOVERY_COPIES copies stay.
    async replaceAll(stores, { recovery = null } = {}) {
      return tx(STORE_NAMES, "readwrite", async (t) => {
        const current = Object.fromEntries(await Promise.all(STORE_NAMES.map(async (n) => [n, await t.scan(n)])));
        current.secrets = current.secrets.filter((e) => e.name !== OPENALEX_SECRET);
        let copies = current.kv.filter((e) => isRecoveryName(e.name));
        current.kv = current.kv.filter((e) => !isRecoveryName(e.name));
        if (recovery && STORE_NAMES.some((n) => current[n].length)) {
          const at = recovery.at ?? Date.now();
          const taken = new Set(copies.map((c) => c.name));
          let n = 0;
          while (taken.has(`recovery:${at}:${n}`)) n += 1;
          copies.push({ name: `recovery:${at}:${n}`, value: { at, reason: recovery.reason || "replace", stores: current } });
        }
        copies = copies.sort((a, b) => (a.value?.at ?? 0) - (b.value?.at ?? 0) || (a.name < b.name ? -1 : 1))
          .slice(-MAX_RECOVERY_COPIES);
        for (const name of STORE_NAMES) {
          await t.clear(name);
          for (const value of stores[name] || []) {
            if (name === "kv" && isRecoveryName(value.name)) continue;
            if (name === "secrets" && value.name === OPENALEX_SECRET) continue;
            await t.put(name, value);
          }
        }
        for (const copy of copies) await t.put("kv", copy);
      });
    },

    // The retained copies, newest first, for "Download previous recovery copy".
    async recoveryCopies() {
      const rows = await tx(["kv"], "readonly", (t) => t.scan("kv"));
      return rows.filter((e) => isRecoveryName(e.name)).sort((a, b) => (b.value?.at ?? 0) - (a.value?.at ?? 0))
        .map((e) => ({ name: e.name, at: e.value?.at ?? null, reason: e.value?.reason ?? null,
          counts: Object.fromEntries(Object.entries(e.value?.stores || {}).map(([n, rows2]) => [n, rows2.length])) }));
    },
    async recoveryCopy(name) {
      if (!isRecoveryName(name)) throw new Error("Invalid recovery copy.");
      const entry = await tx(["kv"], "readonly", (t) => t.get("kv", name));
      return entry?.value?.stores ?? null;
    },

    // "Start a fresh reading desk": everything goes, kept as a recovery copy.
    async reset({ now = Date.now() } = {}) {
      return store.replaceAll({}, { recovery: { reason: "reset", at: now } });
    },

    // Retention (prune.run_maintenance with Settings.retention_days): digests
    // older than the window go with what they showed; then papers first kept
    // before the window go unless rated (now or ever), saved, known, tracked,
    // pinned, or still part of a kept digest or shown list. Reasons and
    // vectors of removed papers go with them.
    async prune({ now = Date.now(), retentionDays = RETENTION_DAYS } = {}) {
      const cutoff = now - retentionDays * DAY;
      return tx(["items", "digests", "shown", "votes", "voteLog", "reasons", "saved", "known", "interested", "carryover",
        "vectors"], "readwrite", async (t) => {
        const removed = { digests: 0, shown: 0, items: 0, reasons: 0, vectors: 0 };
        const gone = new Set();
        for (const d of await t.scan("digests")) {
          if (d.createdAt != null && d.createdAt < cutoff) { await t.delete("digests", d.id); gone.add(d.id); removed.digests += 1; }
        }
        const keep = new Set();
        for (const s of await t.scan("shown")) {
          if (gone.has(s.digestId)) { await t.delete("shown", s.id); removed.shown += 1; } else keep.add(s.key);
        }
        for (const d of await t.scan("digests")) for (const p of d.picks || []) keep.add(p.key);
        for (const name of ["votes", "voteLog", "saved", "known", "interested", "carryover"]) {
          for (const row of await t.scan(name)) keep.add(row.key);
        }
        const items = await t.scan("items");
        const kept = new Set();
        for (const it of items) {
          const since = it.storedAt ?? (it.record?.first_seen ? Date.parse(it.record.first_seen) : null);
          if (keep.has(it.key) || since == null || !(since < cutoff)) { kept.add(it.key); continue; }
          await t.delete("items", it.key);
          removed.items += 1;
        }
        for (const r of await t.scan("reasons")) if (!kept.has(r.key)) { await t.delete("reasons", r.key); removed.reasons += 1; }
        for (const v of await t.scan("vectors")) if (!kept.has(v.key)) { await t.delete("vectors", v.key); removed.vectors += 1; }
        return removed;
      });
    },

    // Seed works (store.resolve_paper_examples): each DOI (in external_id, url
    // or metadata.doi) becomes the title of a research paper this device keeps
    // or today's feed lists, else of a paper whose recorded other edition
    // carries it; descriptions stay as written, repeated titles once.
    async resolvePaperExamples(entries, { feedItems = [] } = {}) {
      const { articleDoi, normalizeDoi } = await import("./import-old.mjs"); // import-old.mjs imports this module
      const identified = new Map(entries.map((e) => [e, normalizeDoi(e)]).filter(([, doi]) => doi));
      if (!identified.size) return { resolved: [...entries], missing: [] };
      const wanted = new Set(identified.values());
      const s = await readAll(["items", "digests"]);
      const titles = new Map();
      const clean = (title) => String(title || "").split(/\s+/).filter(Boolean).join(" ");
      const papers = [...s.items.sort((a, b) => a.seq - b.seq).map((it) => it.record), ...feedItems];
      for (const r of papers) {
        if (r.section !== "research" || !clean(r.title)) continue;
        for (const value of [r.external_id, r.url, r.metadata?.doi]) {
          const doi = articleDoi(value);
          if (doi && wanted.has(doi) && !titles.has(doi)) titles.set(doi, clean(r.title));
        }
      }
      // Then a paper whose recorded other edition (metadata.publication_versions)
      // carries the DOI: the latest digests' picks first, as the app reads its
      // archived features, then every other paper.
      const records = new Map(s.items.map((it) => [it.key, it.record]));
      const picked = [...s.digests].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .flatMap((d) => d.picks.map((p) => records.get(p.key)).filter(Boolean));
      for (const r of [...picked, ...papers]) {
        if (titles.size === wanted.size) break;
        const links = r.metadata?.publication_versions;
        if (r.section !== "research" || !clean(r.title) || !Array.isArray(links)) continue;
        for (const link of links) {
          if (!link || typeof link !== "object") continue;
          for (const doi of [articleDoi(link.doi), articleDoi(link.url)]) {
            if (doi && wanted.has(doi) && !titles.has(doi)) titles.set(doi, clean(r.title));
          }
        }
      }
      const resolved = [], missing = [];
      for (const entry of entries) {
        const title = identified.has(entry) ? titles.get(identified.get(entry)) : entry;
        if (title == null) missing.push(entry);
        else if (!resolved.includes(title)) resolved.push(title);
      }
      return { resolved, missing };
    },
  };
  return store;
}

// store.recent_viewed_facet_dates: the latest viewed digest per interest over
// the past week, counting only confident research matches of each digest's
// latest run; the digest's creation time is the date.
export function facetHistory(digests, { now, digestId, minTopicRelevance = SELECT_DEFAULTS.minTopicRelevance,
  days = FACET_LOOKBACK_DAYS }) {
  const out = new Map();
  const cutoff = now - days * DAY;
  for (const d of digests) {
    if (d.id === digestId || d.createdAt == null || d.createdAt < cutoff) continue;
    for (const p of d.picks || []) {
      if (p.section !== "research" || !p.viewed || !p.primaryFacet || p.primaryFacetScore == null
        || !(p.primaryFacetScore >= minTopicRelevance)) continue;
      const key = fold(p.primaryFacet);
      if (!key) continue;
      if (!out.has(key) || d.createdAt > out.get(key)) out.set(key, d.createdAt);
    }
  }
  return out;
}

export async function openBrowserStore(indexedDB = globalThis.indexedDB, name = DATABASE_NAME) {
  return openStore(await indexedDBAdapter(indexedDB, name));
}
