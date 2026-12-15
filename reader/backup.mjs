// Backups of the reader's own data, and "bring over to the app".
//
// A backup is one JSON file, format "dailydigest-reader-v1" (gzip when the
// browser can compress): every object store, vectors as base64 float32. API
// keys stay out unless the reader ticks "include credentials", as the old
// site's export did (runtime.export_portable_snapshot). Restoring checks size,
// format and every record before it replaces anything, keeps the reader's own
// keys when the backup omitted them, and keeps the replaced data as a recovery
// copy (store.recoveryCopies; up to three, never inside a backup).
// A backup the old site exported ("dailydigest-browser-v1") restores through
// the old-site import.
//
// "Bring over to the app" builds what the desktop app accepts from the website
// (desktop_link.stage_import via PUT /link/state): a "dailydigest-browser-v1"
// snapshot whose data/digest.db is a SQLite database in the app's own schema.
//
// API for the page (app.mjs); file results are {text | bytes, type, filename}:
//   exportBackup(store, {includeCredentials, compress})   "Download backup"
//   restoreBackup(store, fileOrText)                      "Restore backup" (confirm first; pause folder copies)
//   rawRecoveryExport(store)                              "Download original data" (dailydigest-raw-recovery.json,
//                                                         keys included: show RECOVERY_DOWNLOADED_MESSAGE)
//   recoveryCopyExport(store, {name})                     "Download previous recovery copy" (null when none;
//                                                         store.recoveryCopies() lists them)
//   store.reset()                                         "Start a fresh reading desk" (store.mjs)
//   exportForApp(store) + appStateRequestBody(snapshot)   "Bring this reading desk to the app"
import { STORES, STORE_SCHEMA_VERSION, isLocalCacheName, isRecoveryName } from "./store.mjs";
import { importOldSnapshot, loadSqlJs, parseSimpleYaml, OLD_SNAPSHOT_FORMAT, MAX_IMPORT_CHARACTERS } from "./import-old.mjs";

export const BACKUP_FORMAT = "dailydigest-reader-v1";
export const MAX_BACKUP_BYTES = MAX_IMPORT_CHARACTERS;
const MAX_RECORDS = 2_000_000;
const DIMENSION = 384;

// ---- Encoding helpers -------------------------------------------------------------

function toBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
function fromBase64(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4) throw new Error("Backup contains invalid encoded data.");
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(text, "base64"));
  const binary = atob(text);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
const encodeVector = (vec) => ({ $f32: toBase64(new Uint8Array(Float32Array.from(vec).buffer)) });
function decodeVector(value) {
  const bytes = fromBase64(value?.$f32);
  if (bytes.length !== DIMENSION * 4) throw new Error("Backup contains a vector of the wrong size.");
  const copy = new Uint8Array(bytes); // aligned
  return new Float32Array(copy.buffer);
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BACKUP_BYTES) { await reader.cancel(); throw new Error("Backup exceeds the restore limit."); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---- Backup ------------------------------------------------------------------------

function backupBody(dump, { includeCredentials, now }) {
  const stores = {};
  for (const name of Object.keys(STORES)) {
    let rows = dump[name] || [];
    if (name === "kv") rows = rows.filter((r) => !isRecoveryName(r.name) && !isLocalCacheName(r.name));
    if (name === "secrets" && !includeCredentials) rows = [];
    if (name === "vectors") rows = rows.map((r) => ({ key: r.key, vec: encodeVector(r.vec) }));
    stores[name] = rows;
  }
  return { format: BACKUP_FORMAT, schemaVersion: STORE_SCHEMA_VERSION, createdAt: new Date(now).toISOString(),
    credentialsIncluded: Boolean(includeCredentials),
    omittedCredentialKeys: includeCredentials ? [] : (dump.secrets || []).map((s) => s.name), stores };
}

// The reader's calendar day (their own zone unless given), not UTC's.
export function localDay(now, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(now));
}

export async function exportBackup(store, { includeCredentials = false, now = Date.now(), compress = false,
  timeZone } = {}) {
  const text = JSON.stringify(backupBody(await store.dump(), { includeCredentials, now }));
  const stamp = localDay(now, timeZone);
  if (compress && typeof CompressionStream === "function") {
    return { bytes: await gzip(text), type: "application/gzip", filename: `dailydigest-reader-backup-${stamp}.json.gz` };
  }
  return { text, type: "application/json", filename: `dailydigest-reader-backup-${stamp}.json` };
}

// ---- Recovery tools ----------------------------------------------------------------

export const RAW_RECOVERY_FILENAME = "dailydigest-raw-recovery.json";
export const RECOVERY_COPY_FILENAME = "dailydigest-original-recovery.json";
export const RECOVERY_DOWNLOADED_MESSAGE = "Original browser data downloaded. Recovery files can contain credentials; keep this file private.";

// "Download original data": everything this browser holds, as stored, API
// keys and recovery copies included, without checking it first, so it still
// works when the desk itself will not open. Its `stores` restore as a backup;
// `recoveryCopies` keep the retained copies (each restorable on its own once
// cut out). A vector that cannot be encoded stays as stored.
export async function rawRecoveryExport(store, { now = Date.now() } = {}) {
  const dump = await store.dump({ withRecovery: true });
  const tolerant = (rows) => rows.map((r) => {
    try { return { key: r.key, vec: encodeVector(r.vec) }; } catch { return r; }
  });
  const encode = (stores) => {
    const out = {};
    for (const [name, rows] of Object.entries(stores || {})) {
      out[name] = !Array.isArray(rows) ? rows : name === "vectors" ? tolerant(rows)
        : name === "kv" ? rows.filter((r) => !isRecoveryName(r?.name) && !isLocalCacheName(r?.name)) : rows;
    }
    return out;
  };
  const copies = (dump.kv || []).filter((e) => isRecoveryName(e?.name)).map((e) => ({ name: e.name, at: e.value?.at ?? null,
    reason: e.value?.reason ?? null, stores: encode(e.value?.stores) }));
  const body = { format: BACKUP_FORMAT, schemaVersion: STORE_SCHEMA_VERSION, createdAt: new Date(now).toISOString(),
    credentialsIncluded: true, omittedCredentialKeys: [], raw: true, stores: encode(dump), recoveryCopies: copies };
  return { text: JSON.stringify(body), type: "application/json", filename: RAW_RECOVERY_FILENAME };
}

// "Download previous recovery copy": one retained copy (default: the newest)
// as an ordinary backup, API keys included since they were the reader's own.
// Returns null when no copy is kept.
export async function recoveryCopyExport(store, { name = null, now = Date.now() } = {}) {
  const chosen = name ?? (await store.recoveryCopies())[0]?.name;
  if (!chosen) return null;
  const stores = await store.recoveryCopy(chosen);
  if (!stores) return null;
  const text = JSON.stringify(backupBody(stores, { includeCredentials: true, now }));
  return { text, type: "application/json", filename: RECOVERY_COPY_FILENAME };
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const finiteOrNull = (v) => v === null || Number.isFinite(v);

// Every record of a reader backup, checked before anything is replaced.
export function validateBackup(body) {
  const match = /^dailydigest-reader-v(\d+)$/.exec(String(body?.format ?? ""));
  if (!match) throw new Error("Unsupported DailyDigest backup format.");
  if (Number(match[1]) > Number(BACKUP_FORMAT.split("-v").pop()) || body.schemaVersion > STORE_SCHEMA_VERSION) {
    throw new Error("This backup comes from a newer version of DailyDigest. Reload the page to get the newest version, then try again.");
  }
  if (body.schemaVersion !== STORE_SCHEMA_VERSION || !isObject(body.stores)) throw new Error("Unsupported DailyDigest backup format.");
  const unknown = Object.keys(body.stores).filter((n) => !Object.hasOwn(STORES, n));
  if (unknown.length) throw new Error(`Backup contains unknown data: ${unknown.join(", ")}`);
  let total = 0;
  const stores = {};
  for (const [name, keyPath] of Object.entries(STORES)) {
    const rows = body.stores[name] ?? [];
    if (!Array.isArray(rows)) throw new Error(`Backup ${name} is not a list.`);
    total += rows.length;
    if (total > MAX_RECORDS) throw new Error("Backup exceeds the restore limit.");
    const seen = new Set();
    stores[name] = rows.map((row) => {
      const bad = (why) => { throw new Error(`Backup ${name} record is invalid: ${why}.`); };
      if (!isObject(row)) bad("not an object");
      const key = row[keyPath];
      if (name === "voteLog" ? !Number.isSafeInteger(key) : typeof key !== "string" || !key) bad(`missing ${keyPath}`);
      if (seen.has(key)) bad(`repeated ${keyPath}`);
      seen.add(key);
      if (["votes", "voteLog"].includes(name) && (![-1, 0, 1].includes(row.value) || !finiteOrNull(row.at ?? null)
        || !(row.grade === null || row.grade === undefined || Number.isInteger(row.grade)))) bad("rating");
      if (name === "items" && (!isObject(row.record) || !Number.isSafeInteger(row.seq))) bad("paper");
      if (name === "reasons" && (!Array.isArray(row.reasons) || !row.reasons.every((r) => typeof r === "string"))) bad("reasons");
      if (name === "digests" && (!Array.isArray(row.picks) || !row.picks.every((p) => isObject(p) && typeof p.key === "string"))) bad("picks");
      if (name === "shown" && (typeof row.key !== "string" || typeof row.digestId !== "string" || !finiteOrNull(row.at ?? null))) bad("shown");
      if (name === "carryover" && !Number.isFinite(row.order)) bad("pin order");
      if (name === "secrets" && typeof row.value !== "string") bad("value");
      if (name === "kv" && isRecoveryName(row.name)) bad("local-only entry");
      if (name === "vectors") return { key, vec: decodeVector(row.vec) };
      return row;
    });
  }
  return stores;
}

async function readInput(input) {
  let bytes;
  if (typeof input === "string") {
    if (input.length > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the restore limit.");
    return input;
  }
  if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else if (typeof input?.arrayBuffer === "function") {
    if (input.size > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the restore limit.");
    bytes = new Uint8Array(await input.arrayBuffer());
  } else throw new Error("Unsupported DailyDigest backup format.");
  if (bytes.length > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the restore limit.");
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// Replace the reader's data with a backup file (text, bytes or a File).
export async function restoreBackup(store, input, { now = Date.now(), openDatabase, feedItems = [] } = {}) {
  const text = await readInput(input);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error("This file is not a DailyDigest backup."); }
  if (body?.format === OLD_SNAPSHOT_FORMAT) {
    const report = await importOldSnapshot(store, text, { openDatabase, feedItems, replace: true, fromBackupFile: true, now });
    return { kind: "old-site", ...report };
  }
  const stores = validateBackup(body);
  const previous = await store.dump();
  if (!body.credentialsIncluded) {
    const present = new Set(stores.secrets.map((s) => s.name));
    for (const secret of previous.secrets || []) if (!present.has(secret.name)) stores.secrets.push(secret);
  }
  await store.replaceAll(stores, { recovery: { reason: "restore", at: now } });
  return { kind: "backup", counts: Object.fromEntries(Object.entries(stores).map(([n, rows]) => [n, rows.length])),
    credentialsIncluded: Boolean(body.credentialsIncluded) };
}

// ---- Bring over to the desktop app ---------------------------------------------------

// The app's own DDL (store.py, as SQLAlchemy creates it) for the tables the
// reader fills. tests/test_reader_store.py checks each statement against a
// fresh app database; the app creates its other tables when it opens the file.
// SQLAlchemy writes each column on its own tab-indented line after ", ".
const table = (name, lines) => `CREATE TABLE ${name} (\n\t${lines.join(", \n\t")}\n)`;
export const APP_SCHEMA = [
  table("items", [
    "id INTEGER NOT NULL",
    "source VARCHAR NOT NULL",
    "section VARCHAR NOT NULL",
    "external_id VARCHAR NOT NULL",
    "url VARCHAR NOT NULL",
    "title TEXT NOT NULL",
    "abstract TEXT",
    "authors TEXT",
    "published_at DATETIME",
    "fetched_at DATETIME",
    "summary TEXT",
    "summary_signature VARCHAR",
    "summary_backend VARCHAR",
    "score FLOAT",
    "digest_id VARCHAR",
    "item_label VARCHAR",
    "metadata_json TEXT NOT NULL",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_source_external UNIQUE (source, external_id)",
  ]),
  table("votes", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "value INTEGER NOT NULL",
    "grade INTEGER",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_votes_item_id UNIQUE (item_id)",
    "CONSTRAINT ck_vote_value CHECK (value IN (-1, 0, 1))",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("feedback_events", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "value INTEGER NOT NULL",
    "grade INTEGER",
    "recorded_at DATETIME NOT NULL",
    "PRIMARY KEY (id)",
    "CONSTRAINT ck_feedback_event_value CHECK (value IN (-1, 0, 1))",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("vote_reasons", [
    "item_id INTEGER NOT NULL",
    "reasons_json TEXT NOT NULL",
    "PRIMARY KEY (item_id)",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("bookmarks", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_bookmarks_item_id UNIQUE (item_id)",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("known_items", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_known_items_item_id UNIQUE (item_id)",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("interested_items", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_interested_items_item_id UNIQUE (item_id)",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("carryover_items", [
    "id INTEGER NOT NULL",
    "item_id INTEGER NOT NULL",
    "pinned_digest_id VARCHAR",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_carryover_item_id UNIQUE (item_id)",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("digests", [
    "id VARCHAR NOT NULL",
    "created_at DATETIME",
    "item_count INTEGER",
    "sent_at DATETIME",
    "PRIMARY KEY (id)",
  ]),
  table("digest_items", [
    "id INTEGER NOT NULL",
    "digest_id VARCHAR NOT NULL",
    "item_id INTEGER NOT NULL",
    "item_label VARCHAR NOT NULL",
    "score FLOAT",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_digest_items_item UNIQUE (digest_id, item_id)",
    "CONSTRAINT uq_digest_items_label UNIQUE (digest_id, item_label)",
    "FOREIGN KEY(digest_id) REFERENCES digests (id) ON DELETE CASCADE",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("digest_item_features", [
    "id INTEGER NOT NULL",
    "digest_id VARCHAR NOT NULL",
    "item_id INTEGER NOT NULL",
    "item_label VARCHAR",
    "final_score FLOAT",
    "features_json TEXT NOT NULL",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "CONSTRAINT uq_digest_item_features UNIQUE (digest_id, item_id)",
    "FOREIGN KEY(digest_id) REFERENCES digests (id) ON DELETE CASCADE",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("impressions", [
    "id INTEGER NOT NULL",
    "run_id VARCHAR NOT NULL",
    "digest_id VARCHAR NOT NULL",
    "item_id INTEGER NOT NULL",
    "section VARCHAR NOT NULL",
    "position INTEGER NOT NULL",
    "final_score FLOAT",
    "model_version VARCHAR",
    "selected BOOLEAN NOT NULL",
    "viewed BOOLEAN NOT NULL",
    "primary_facet VARCHAR",
    "primary_facet_score FLOAT",
    "topic_score FLOAT",
    "created_at DATETIME",
    "PRIMARY KEY (id)",
    "FOREIGN KEY(digest_id) REFERENCES digests (id) ON DELETE CASCADE",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("email_digest_items", [
    "run_id VARCHAR NOT NULL",
    "item_label VARCHAR NOT NULL",
    "digest_id VARCHAR NOT NULL",
    "item_id INTEGER NOT NULL",
    "sent_at DATETIME NOT NULL",
    "PRIMARY KEY (run_id, item_label)",
    "FOREIGN KEY(digest_id) REFERENCES digests (id) ON DELETE CASCADE",
    "FOREIGN KEY(item_id) REFERENCES items (id) ON DELETE CASCADE",
  ]),
  table("tea_deck_days", [
    "day VARCHAR NOT NULL",
    "notes_json TEXT NOT NULL",
    "PRIMARY KEY (day)",
  ]),
  "CREATE INDEX ix_items_digest_id ON items (digest_id)",
  "CREATE INDEX ix_items_fetched_at ON items (fetched_at)",
  "CREATE INDEX ix_items_published_at ON items (published_at)",
  "CREATE INDEX ix_items_section ON items (section)",
  "CREATE INDEX ix_items_source ON items (source)",
  "CREATE INDEX ix_votes_item_id ON votes (item_id)",
  "CREATE INDEX ix_feedback_events_item_id ON feedback_events (item_id)",
  "CREATE INDEX ix_feedback_events_recorded_at ON feedback_events (recorded_at)",
  "CREATE INDEX ix_bookmarks_item_id ON bookmarks (item_id)",
  "CREATE INDEX ix_known_items_item_id ON known_items (item_id)",
  "CREATE INDEX ix_interested_items_item_id ON interested_items (item_id)",
  "CREATE INDEX ix_carryover_items_item_id ON carryover_items (item_id)",
  "CREATE INDEX ix_carryover_items_pinned_digest_id ON carryover_items (pinned_digest_id)",
  "CREATE INDEX ix_digest_items_digest_id ON digest_items (digest_id)",
  "CREATE INDEX ix_digest_items_item_id ON digest_items (item_id)",
  "CREATE INDEX ix_digest_item_features_digest_id ON digest_item_features (digest_id)",
  "CREATE INDEX ix_digest_item_features_item_id ON digest_item_features (item_id)",
  "CREATE INDEX ix_impressions_digest_id ON impressions (digest_id)",
  "CREATE INDEX ix_impressions_item_id ON impressions (item_id)",
  "CREATE INDEX ix_impressions_run_id ON impressions (run_id)",
  "CREATE INDEX ix_email_digest_items_digest_id ON email_digest_items (digest_id)",
  "CREATE INDEX ix_email_digest_items_item_id ON email_digest_items (item_id)",
];

// SQLAlchemy's SQLite DATETIME text: UTC wall time with microseconds.
export function sqlDateTime(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  return `${new Date(ms).toISOString().slice(0, 23).replace("T", " ")}000`;
}
// json.dumps defaults: ", " and ": " separators, non-ASCII escaped.
export function pyJson(value) {
  const ascii = (s) => s.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`;
  if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${ascii(JSON.stringify(k))}: ${pyJson(v)}`).join(", ")}}`;
  return ascii(JSON.stringify(value ?? null));
}

// The rows the app's database gets: [[sql, params], ...] in order.
export function appDatabaseStatements(dump) {
  const out = APP_SCHEMA.map((sql) => [sql, []]);
  const insert = (table, row) => {
    const cols = Object.keys(row);
    out.push([`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => row[c])]);
  };
  const items = [...(dump.items || [])].sort((a, b) => a.seq - b.seq);
  const idOf = new Map(items.map((it) => [it.key, it.seq]));
  const digests = [...(dump.digests || [])].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1));
  const latestPick = new Map(); // item key -> [digest id, label, score] of its newest digest
  for (const d of digests) for (const p of d.picks) latestPick.set(p.key, [d.id, p.label, p.score]);
  const report = { missingExternalId: 0 };
  const seenExternal = new Set();
  for (const it of items) {
    const r = it.record;
    let external = r.external_id;
    if (!external) { external = `reader:${it.key}`; report.missingExternalId += 1; }
    if (seenExternal.has(`${r.source}\n${external}`)) external = `${external}#${it.key}`;
    seenExternal.add(`${r.source}\n${external}`);
    const pick = latestPick.get(it.key);
    insert("items", { id: it.seq, source: r.source || "", section: r.section || "", external_id: external,
      url: r.url || "", title: r.title || "", abstract: r.abstract || "", authors: r.authors || "",
      published_at: sqlDateTime(r.published_at ? Date.parse(r.published_at) : null),
      fetched_at: sqlDateTime(r.first_seen ? Date.parse(r.first_seen) : null), summary: r.summary || "",
      score: pick?.[2] ?? null, digest_id: pick?.[0] ?? null, item_label: pick?.[1] ?? null,
      metadata_json: pyJson(isObject(r.metadata) ? r.metadata : {}) });
  }
  const have = (key) => idOf.has(key);
  for (const v of [...(dump.votes || [])].sort((a, b) => (a.logId ?? 0) - (b.logId ?? 0))) {
    if (have(v.key)) insert("votes", { item_id: idOf.get(v.key), value: v.value, grade: v.grade ?? null, created_at: sqlDateTime(v.at) });
  }
  for (const e of [...(dump.voteLog || [])].sort((a, b) => a.id - b.id)) {
    if (have(e.key) && e.at != null) insert("feedback_events", { item_id: idOf.get(e.key), value: e.value, grade: e.grade ?? null,
      recorded_at: sqlDateTime(e.at) });
  }
  for (const r of dump.reasons || []) if (have(r.key) && r.reasons.length) insert("vote_reasons", { item_id: idOf.get(r.key), reasons_json: pyJson(r.reasons) });
  for (const [store, table] of [["saved", "bookmarks"], ["known", "known_items"], ["interested", "interested_items"]]) {
    for (const m of [...(dump[store] || [])].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
      if (have(m.key)) insert(table, { item_id: idOf.get(m.key), created_at: sqlDateTime(m.at) });
    }
  }
  // Pip's served decks (tea_deck_days), so the app keeps rotating where the reader left off.
  const teaDecks = (dump.kv || []).find((e) => e.name === "teaDecks")?.value || {};
  for (const day of Object.keys(teaDecks).sort()) {
    if (Array.isArray(teaDecks[day])) insert("tea_deck_days", { day, notes_json: pyJson(teaDecks[day].map(String)) });
  }
  for (const c of [...(dump.carryover || [])].sort((a, b) => a.order - b.order)) {
    if (have(c.key)) insert("carryover_items", { item_id: idOf.get(c.key), pinned_digest_id: c.pinnedDigestId ?? null, created_at: sqlDateTime(c.at) });
  }
  const digestIds = new Set(digests.map((d) => d.id));
  for (const s of dump.shown || []) {
    if (!digestIds.has(s.digestId)) {
      digestIds.add(s.digestId);
      digests.push({ id: s.digestId, createdAt: s.at, itemCount: 0, picks: [], placeholder: true });
    }
  }
  for (const d of digests) {
    insert("digests", { id: d.id, created_at: sqlDateTime(d.createdAt), item_count: d.itemCount ?? d.picks.length, sent_at: null });
    const positions = {};
    for (const p of d.picks) {
      if (!have(p.key)) continue;
      const itemId = idOf.get(p.key);
      insert("digest_items", { digest_id: d.id, item_id: itemId, item_label: p.label, score: p.score ?? null, created_at: sqlDateTime(d.createdAt) });
      const features = p.features || { primary_facet: p.primaryFacet || "", primary_facet_score: p.primaryFacetScore ?? 0,
        topic_score: p.topicScore ?? 0 };
      insert("digest_item_features", { digest_id: d.id, item_id: itemId, item_label: p.label, final_score: p.score ?? 0,
        features_json: pyJson(features), created_at: sqlDateTime(d.runAt ?? d.createdAt) });
      positions[p.section] = (positions[p.section] ?? -1) + 1;
      insert("impressions", { run_id: d.runId || `${d.id}@reader`, digest_id: d.id, item_id: itemId, section: p.section || "",
        position: positions[p.section], final_score: p.score ?? null, model_version: "reader-js", selected: 1, viewed: p.viewed ? 1 : 0,
        primary_facet: p.primaryFacet || "", primary_facet_score: p.primaryFacetScore ?? null, topic_score: p.topicScore ?? null,
        created_at: sqlDateTime(d.runAt ?? d.createdAt) });
    }
  }
  // Earlier runs the reader viewed (impressions), and e-mailed digests.
  const latestRun = new Map(digests.map((d) => [d.id, d.runId]));
  const emailLabels = new Map();
  for (const s of dump.shown || []) {
    if (s.kind === "digest" || !have(s.key) || s.at == null) continue;
    if (s.kind === "email") {
      const run = s.runId || `email:${s.digestId}`;
      const n = (emailLabels.get(run) || 0) + 1;
      emailLabels.set(run, n);
      insert("email_digest_items", { run_id: run, item_label: s.label || `M${n}`, digest_id: s.digestId,
        item_id: idOf.get(s.key), sent_at: sqlDateTime(s.at) });
      continue;
    }
    if (s.runId && s.runId === latestRun.get(s.digestId)) continue; // written with the digest's picks
    insert("impressions", { run_id: s.runId || `viewed:${s.id}`, digest_id: s.digestId, item_id: idOf.get(s.key),
      section: s.section || "", position: 0, final_score: null, model_version: "reader-js", selected: 1, viewed: 1,
      primary_facet: "", primary_facet_score: null, topic_score: null, created_at: sqlDateTime(s.at) });
  }
  out.push(["PRAGMA user_version = 1", []]);
  return { statements: out, report };
}

// sql.js builds the file (loaded only for this).
export async function sqlJsCreateDatabase(statements, options) {
  const SQL = await loadSqlJs(options);
  const db = new SQL.Database();
  try {
    db.run("BEGIN");
    for (const [sql, params] of statements) db.run(sql, params);
    db.run("COMMIT");
    return db.export();
  } finally {
    db.close();
  }
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const UTF8 = new TextEncoder();

// The snapshot the app's /link/state accepts. .env is the app's own and is
// never sent; the reader's settings stay in the reader.
export async function exportForApp(store, { createDatabase = sqlJsCreateDatabase } = {}) {
  const dump = await store.dump();
  const { statements, report } = appDatabaseStatements(dump);
  const files = { "data/digest.db": toBase64(await createDatabase(statements)) };
  const kv = new Map((dump.kv || []).map((e) => [e.name, e.value]));
  const profile = kv.get("profile"), original = kv.get("profileYaml");
  let profileText = null;
  if (typeof original === "string") {
    let parsed;
    try { parsed = parseSimpleYaml(original); } catch { parsed = undefined; }
    if (profile == null || sameValue(parsed, profile)) profileText = original;
  }
  // JSON is YAML: the app reads it with yaml.safe_load and rewrites it in its own style.
  if (profileText == null && profile != null) profileText = `${JSON.stringify(profile, null, 2)}\n`;
  if (profileText != null) files["data/profile.yaml"] = toBase64(UTF8.encode(profileText));
  if (isObject(kv.get("uiPrefs"))) files["data/ui_prefs.json"] = toBase64(UTF8.encode(JSON.stringify(kv.get("uiPrefs"))));
  for (const [name, text] of Object.entries(kv.get("carriedFiles") || {})) {
    if (/^data\/[A-Za-z0-9._-]+$/.test(name) && typeof text === "string") files[name] = toBase64(UTF8.encode(text));
  }
  const snapshot = JSON.stringify({ format: OLD_SNAPSHOT_FORMAT, files });
  return { snapshot, report: { ...report, files: Object.keys(files), bytes: snapshot.length,
    tooLarge: snapshot.length > MAX_IMPORT_CHARACTERS } };
}

// What the app's link endpoint takes: PUT {link}/state, header
// X-DailyDigest-Token, body {"snapshot": "..."} (companion.StateInput).
export const appStateRequestBody = (snapshot) => JSON.stringify({ snapshot });
