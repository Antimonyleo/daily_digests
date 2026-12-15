// Bring the old website's reading desk into this reader, in one click.
//
// The old site ran the Python app in the browser and kept its private files
// (data/digest.db, data/profile.yaml, data/ui_prefs.json, .env, ...) as one
// JSON snapshot, format "dailydigest-browser-v1", in IndexedDB database
// `dailydigest:<site path>`, object store "state", key "snapshot"
// (browser/worker.mjs, browser/storage.mjs, browser/runtime.py). Its backup
// file is the same snapshot. This module reads that snapshot without changing
// it, opens digest.db with sql.js (loaded only for this), and converts the
// tables the reader uses into the new store. The SQL reader is injected:
// `openDatabase(bytes) -> {all(sql) -> rows, close()}`.
import { STORES, ALLOWED_REASONS, itemText } from "./store.mjs";

export const OLD_SNAPSHOT_FORMAT = "dailydigest-browser-v1";
export const OLD_STATE_STORE = "state";
export const OLD_SNAPSHOT_KEY = "snapshot";
export const MAX_IMPORT_CHARACTERS = 128 * 1024 * 1024; // storage.mjs / companion.MAX_STATE
const MAX_IMPORT_FILES = 10000;
const EMBED_MODEL = "BAAI/bge-small-en-v1.5";
const DIMENSION = 384;

export const oldDatabaseName = (siteUrl) => `dailydigest:${new URL(".", siteUrl).pathname}`;

// ---- Reading the old snapshot (never written to) -------------------------------

// The old site's saved desk, or null when this browser never had one. Opening
// a missing database would create it; the upgrade is aborted so nothing is.
export async function readOldSnapshot({ indexedDB = globalThis.indexedDB, siteUrl = globalThis.location?.href } = {}) {
  const name = oldDatabaseName(siteUrl);
  if (typeof indexedDB.databases === "function") {
    const list = await indexedDB.databases();
    if (!list.some((d) => d.name === name)) return null;
  }
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onupgradeneeded = () => { open.transaction.abort(); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => (open.error?.name === "AbortError" ? resolve(null) : reject(open.error));
  });
  if (!db) return null;
  try {
    if (!db.objectStoreNames.contains(OLD_STATE_STORE)) return null;
    const read = (fn) => new Promise((resolve, reject) => {
      const req = fn(db.transaction(OLD_STATE_STORE, "readonly").objectStore(OLD_STATE_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const snapshot = await read((s) => s.get(OLD_SNAPSHOT_KEY));
    if (typeof snapshot === "string") return { payload: snapshot, key: OLD_SNAPSHOT_KEY };
    // As the old recovery export: the newest retained copy when the desk itself is gone.
    const keys = (await read((s) => s.getAllKeys())).filter((k) => typeof k === "string" && k.startsWith("recovery:"))
      .sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]) || a.localeCompare(b));
    if (!keys.length) return null;
    const copy = await read((s) => s.get(keys.at(-1)));
    return typeof copy === "string" ? { payload: copy, key: keys.at(-1) } : null;
  } finally {
    db.close();
  }
}

function base64Bytes(text) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(text, "base64"));
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function validBase64(value) {
  if (value.length % 4 !== 0) return false;
  const end = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  for (let i = 0; i < end; i++) {
    const c = value.charCodeAt(i);
    if (!(c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c === 43 || c === 47)) return false;
  }
  return true;
}

// Check and decode a snapshot (storage.validateRecoverySnapshot). A backup file
// is held to the import limits; the browser's own saved copy is not.
export function decodeOldSnapshot(payload, { enforceLimits = true } = {}) {
  if (typeof payload !== "string") throw new Error("Unsupported DailyDigest backup format.");
  if (enforceLimits && payload.length > MAX_IMPORT_CHARACTERS) throw new Error("Backup exceeds the import limit.");
  const snapshot = JSON.parse(payload);
  if (snapshot?.format !== OLD_SNAPSHOT_FORMAT) throw new Error("Unsupported DailyDigest backup format.");
  if (!snapshot.files || Array.isArray(snapshot.files) || typeof snapshot.files !== "object") {
    throw new Error("Unsupported DailyDigest backup format.");
  }
  const names = Object.keys(snapshot.files);
  if (enforceLimits && names.length > MAX_IMPORT_FILES) throw new Error("Backup exceeds the import limit.");
  const files = new Map();
  for (const name of names) {
    const parts = name.split("/");
    if (name !== ".env" && name !== ".settings-transaction.json" && (parts.length < 2 || parts[0] !== "data")
      || parts.some((p) => !p || p === "." || p === "..") || name.includes("\\")) {
      throw new Error("Backup contains an invalid private path.");
    }
    const value = snapshot.files[name];
    if (typeof value !== "string" || !validBase64(value)) throw new Error("Backup contains invalid encoded data.");
    files.set(name, base64Bytes(value));
  }
  if (!files.has("data/digest.db")) throw new Error("This backup holds no reading desk database.");
  return { files, credentialsIncluded: snapshot.credentialsIncluded !== false,
    omittedCredentialKeys: snapshot.omittedCredentialKeys || [] };
}

// ---- sql.js, loaded only to import ----------------------------------------------

// Self-hosted like the old site's Pyodide (browser/build.py downloads it from
// the jsDelivr CDN at a pinned version and checks its hash). The build step
// must copy both files beside the reader and fill in the hashes below; until
// then the importer refuses to load anything.
export const SQLJS = Object.freeze({
  // npm sql.js 1.17.0 (MIT), tarball sha512-HNdo5+2eSTEm7iLcfXUd2mjZX3Oe+5mJ0uDgIpirS7gSLHhZIw9kWDWxNcDVeFGEIBxJlkgo525g0CZJoH8GgA==
  version: "1.17.0",
  script: "vendor/sql.js/sql-wasm.js",
  wasm: "vendor/sql.js/sql-wasm.wasm",
  scriptIntegrity: "sha384-o9sSRwR4Uvda2Zu4YdRBgsSybZmTPOsq8vagmU5DPs+UOjuqhOnaUwUfH0sTimHM", // enforced by the browser (SRI)
  wasmSha256: "6918fd54c1192011b85af0365a819411285bb5579b9ae6a7308778a1750a2765", // checked before compiling
});

let sqlJsPromise = null;
export function loadSqlJs({ base = globalThis.location?.href, document = globalThis.document,
  fetcher = globalThis.fetch, crypto = globalThis.crypto, pinned = SQLJS } = {}) {
  if (!pinned.scriptIntegrity || !pinned.wasmSha256) {
    return Promise.reject(new Error("This build does not include a verified copy of sql.js, so old data cannot be read."));
  }
  sqlJsPromise ??= (async () => {
    const wasmResponse = await fetcher(new URL(pinned.wasm, base), { credentials: "omit" });
    if (!wasmResponse.ok) throw new Error(`sql.js unavailable (${wasmResponse.status})`);
    const wasmBinary = await wasmResponse.arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", wasmBinary)),
      (b) => b.toString(16).padStart(2, "0")).join("");
    if (hash !== pinned.wasmSha256) throw new Error("sql.js does not match its pinned checksum");
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL(pinned.script, base).href;
      script.integrity = pinned.scriptIntegrity;
      script.crossOrigin = "anonymous";
      script.onload = resolve;
      script.onerror = () => reject(new Error("sql.js could not be loaded"));
      document.head.append(script);
    });
    return globalThis.initSqlJs({ wasmBinary });
  })().catch((error) => { sqlJsPromise = null; throw error; });
  return sqlJsPromise;
}

// ---- The old desk's write-ahead log ------------------------------------------
// The old site keeps digest.db in WAL mode, and its snapshot carries
// data/digest.db-wal beside it: the newest brew, ratings and saves live only in
// the WAL until a checkpoint. sql.js cannot read a WAL, so fold every committed
// frame into the database image first, as SQLite's own recovery would, and mark
// the image rollback-mode. Frames count only while their salts match the WAL
// header and the running checksum holds; anything after the last valid commit
// frame (a torn write) is ignored.
export function applyWal(dbBytes, walBytes) {
  if (!walBytes || walBytes.length < 32) return dbBytes;
  const wal = new DataView(walBytes.buffer, walBytes.byteOffset, walBytes.byteLength);
  const magic = wal.getUint32(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return dbBytes;
  const bigEndian = magic === 0x377f0683;
  const pageSize = wal.getUint32(8) === 1 ? 65536 : wal.getUint32(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1))) return dbBytes;
  const salt1 = wal.getUint32(16), salt2 = wal.getUint32(20);
  let s0 = 0, s1 = 0;
  const sum = (offset, length) => {
    for (let i = offset; i < offset + length; i += 8) {
      s0 = (s0 + wal.getUint32(i, !bigEndian) + s1) >>> 0;
      s1 = (s1 + wal.getUint32(i + 4, !bigEndian) + s0) >>> 0;
    }
  };
  sum(0, 24);
  if (s0 !== wal.getUint32(24) || s1 !== wal.getUint32(28)) return dbBytes;
  const frameSize = 24 + pageSize;
  const pending = new Map();
  let committed = null, dbPages = 0;
  for (let at = 32; at + frameSize <= walBytes.length; at += frameSize) {
    if (wal.getUint32(at + 8) !== salt1 || wal.getUint32(at + 12) !== salt2) break;
    sum(at, 8);
    sum(at + 24, pageSize);
    if (s0 !== wal.getUint32(at + 16) || s1 !== wal.getUint32(at + 20)) break;
    pending.set(wal.getUint32(at), at + 24);
    const commitSize = wal.getUint32(at + 4);
    if (commitSize) { committed = new Map(pending); dbPages = commitSize; }
  }
  if (!committed) return dbBytes;
  const out = new Uint8Array(dbPages * pageSize);
  out.set(dbBytes.subarray(0, Math.min(dbBytes.length, out.length)));
  for (const [page, offset] of committed) {
    if (page >= 1 && page <= dbPages) out.set(walBytes.subarray(offset, offset + pageSize), (page - 1) * pageSize);
  }
  out[18] = 1; out[19] = 1; // rollback journal: no WAL is expected beside this image
  return out;
}

// The real openDatabase: rows as plain objects, BLOBs as Uint8Array.
export async function sqlJsOpenDatabase(bytes, options) {
  const SQL = await loadSqlJs(options);
  const db = new SQL.Database(bytes);
  return {
    all(sql) {
      const statement = db.prepare(sql);
      const rows = [];
      try { while (statement.step()) rows.push(statement.getAsObject()); } finally { statement.free(); }
      return rows;
    },
    close() { db.close(); },
  };
}

// ---- Python's URL and identity rules (dedupe.candidate_identity_keys) ------------

const UTF8 = new TextEncoder();
const UTF8_DECODE = new TextDecoder("utf-8", { fatal: false });

// urllib.parse.unquote: %XX runs decoded as UTF-8, bad bytes replaced.
export function pyUnquote(text) {
  if (!text.includes("%")) return text;
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    UTF8_DECODE.decode(Uint8Array.from(run.match(/%../g), (h) => parseInt(h.slice(1), 16))));
}

const ALWAYS_SAFE = /[A-Za-z0-9_.\-~]/;
// urllib.parse.quote(text, safe)
export function pyQuote(text, safe = "/") {
  let out = "";
  for (const ch of text) {
    if (ALWAYS_SAFE.test(ch) || safe.includes(ch)) { out += ch; continue; }
    for (const b of UTF8.encode(ch)) out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
const quotePlus = (text) => pyQuote(text, " ").replace(/ /g, "+");

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
// urllib.parse.urlsplit, for the URLs feeds carry.
export function pyUrlsplit(url) {
  url = url.replace(/[\t\r\n]/g, "").replace(/^[\x00-\x20]+/, "");
  let scheme = "", netloc = "", query = "", fragment = "";
  const m = SCHEME.exec(url);
  if (m) { scheme = m[1].toLowerCase(); url = url.slice(m[0].length); }
  if (url.startsWith("//")) {
    const rest = url.slice(2);
    const end = rest.search(/[/?#]/);
    netloc = end < 0 ? rest : rest.slice(0, end);
    url = end < 0 ? "" : rest.slice(end);
  }
  const hash = url.indexOf("#");
  if (hash >= 0) { fragment = url.slice(hash + 1); url = url.slice(0, hash); }
  const q = url.indexOf("?");
  if (q >= 0) { query = url.slice(q + 1); url = url.slice(0, q); }
  return { scheme, netloc, path: url, query, fragment };
}

// urlparse also splits ";params" off the last path segment.
function pyUrlparse(url) {
  const parts = pyUrlsplit(url);
  let params = "";
  const slash = parts.path.lastIndexOf("/");
  const semi = parts.path.indexOf(";", slash < 0 ? 0 : slash);
  if (semi >= 0) { params = parts.path.slice(semi + 1); parts.path = parts.path.slice(0, semi); }
  return { ...parts, params };
}

const USES_NETLOC = new Set(["", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https",
  "shttp", "snews", "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git", "git+ssh",
  "ws", "wss", "itms-services"]);

function pyUrlunparse({ scheme, netloc, path, params = "", query, fragment }) {
  let url = params ? `${path};${params}` : path;
  if (netloc || (scheme && USES_NETLOC.has(scheme) && url.slice(0, 2) !== "//")) {
    if (url && url[0] !== "/") url = `/${url}`;
    url = `//${netloc}${url}`;
  }
  if (scheme) url = `${scheme}:${url}`;
  if (query) url += `?${query}`;
  if (fragment) url += `#${fragment}`;
  return url;
}

function hostname(netloc) {
  let host = netloc.split("@").pop();
  if (host.startsWith("[")) return host.slice(1, host.indexOf("]")).toLowerCase() || null;
  host = host.split(":")[0];
  return host ? host.toLowerCase() : null;
}

const RSS_TRACKING = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]);
const TRACKING = new Set(["fbclid", "gclid", "mc_cid", "mc_eid"]);
const rstripSlash = (s) => s.replace(/\/+$/, "");

// dedupe.canonicalize_url
export function canonicalizeUrl(url) {
  if (!url) return url;
  const hash = url.indexOf("#");
  if (hash >= 0) url = url.slice(0, hash);
  const p = pyUrlparse(url);
  p.scheme = p.scheme.toLowerCase();
  p.netloc = p.netloc.toLowerCase();
  if (p.query) {
    p.query = p.query.split("&").filter((kv) => kv && !RSS_TRACKING.has(kv.split("=")[0].toLowerCase())).join("&");
  }
  return rstripSlash(pyUrlunparse(p));
}

function parseQsl(query) {
  const out = [];
  for (const field of query.split("&")) {
    if (!field) continue;
    const eq = field.indexOf("=");
    const [k, v] = eq < 0 ? [field, ""] : [field.slice(0, eq), field.slice(eq + 1)];
    out.push([pyUnquote(k.replace(/\+/g, " ")), pyUnquote(v.replace(/\+/g, " "))]);
  }
  return out;
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// dedupe._normalized_url
export function normalizedUrl(url) {
  const canon = canonicalizeUrl(url);
  if (!canon) return "";
  const p = pyUrlparse(canon);
  if (!p.scheme || !p.netloc) return rstripSlash(canon);
  const query = parseQsl(p.query)
    .filter(([k]) => !k.toLowerCase().startsWith("utm_") && !TRACKING.has(k.toLowerCase()))
    .sort((a, b) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]))
    .map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join("&");
  const path = rstripSlash(pyQuote(pyUnquote(p.path), "/:@")) || "/";
  return rstripSlash(pyUrlunparse({ scheme: p.scheme.toLowerCase(), netloc: p.netloc.toLowerCase().replace(/^www\./, ""),
    path, params: "", query, fragment: "" }));
}

const DOI = /^10\.\d{4,9}\/[^\s<>"?#]+$/i;
// publications.normalize_doi
export function normalizeDoi(value) {
  if (typeof value !== "string") return null;
  value = pyUnquote(value.trim());
  if (/^https?:\/\//i.test(value)) {
    const host = hostname(pyUrlsplit(value).netloc);
    if (host !== "doi.org" && host !== "dx.doi.org") return null;
    value = pyUrlsplit(value).path.replace(/^\/+/, "");
  }
  value = value.replace(/^doi:\s*/i, "").replace(/[.,;]+$/, "");
  const count = (ch) => value.split(ch).length - 1;
  while (value.endsWith(")") && count(")") > count("(")) value = value.slice(0, -1);
  return DOI.test(value) ? value.toLowerCase() : null;
}

const ARTICLE_PATH = /^(?:doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|articles?\/|content\/|(?:[\w-]+\/)?(?:abstract|pdf)\/)?(10\.\d{4,9}\/.+)$/is;
// publications.article_doi
export function articleDoi(value) {
  if (typeof value !== "string") return null;
  const direct = normalizeDoi(value);
  if (direct || !/^https?:\/\//i.test(value)) return direct;
  const parts = pyUrlsplit(value);
  const host = hostname(parts.netloc);
  if (!host) return null;
  const path = pyUnquote(parts.path).replace(/^\/+|\/+$/g, "");
  const article = ARTICLE_PATH.exec(path);
  if (article) return normalizeDoi(article[1]);
  if (host === "nature.com" || host === "www.nature.com") {
    const nature = /^articles\/([a-z0-9]+-[0-9]+-[0-9]+-[\da-z]+)$/i.exec(path);
    if (nature) return normalizeDoi(`10.1038/${nature[1]}`);
  }
  if (host === "journals.plos.org" && /^[\w-]+\/article$/.test(path)) {
    const ids = parseQsl(parts.query).filter(([k, v]) => k === "id" && v !== "").map(([, v]) => v);
    if (ids.length === 1) return normalizeDoi(ids[0]);
  }
  return null;
}

const ARXIV = /^(?:arxiv:)?((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(?:v\d+)?$/i;
function arxivId(url, externalId, source) {
  const values = [];
  const parts = pyUrlparse(pyUnquote(url || ""));
  const host = hostname(parts.netloc) || "";
  if (host === "arxiv.org" || host.endsWith(".arxiv.org")) {
    const m = /^\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/s.exec(parts.path);
    if (m) values.push(m[1]);
  }
  if (source.includes("arxiv")) values.push(externalId);
  for (const value of values) {
    const m = ARXIV.exec(pyUnquote(value || "").trim());
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function pmid(url, externalId, source) {
  const m = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i.exec(url);
  if (m) return m[1];
  return source.includes("pubmed") && /^\d+$/.test(externalId) ? externalId : null;
}

const ISSUE_SUFFIX = /\s*\((?:adv\.?\s*mater\.?|small|angew\.?\s*chem\.?|chem\.?\s*sci\.?|jacs|acs\s*nano|nano\s*lett\.?|science|nature)[^)]*\b\d{1,3}\/\d{4}\)$/i;
const casefold = (s) => s.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
export const normalizedTitleKey = (title) =>
  casefold(title.trim().replace(ISSUE_SUFFIX, "")).replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function eventSuffix(section, metadata) {
  return (section === "opportunities" || section === "events") && metadata?.record_type === "event" && metadata.event_start
    ? `@${metadata.event_start}` : "";
}

// The durable identity keys of a stored paper: what the feed lists as
// `identity` (candidate_identity_keys without same-day title keys).
export function identityKeys(row, metadata = {}) {
  const url = String(row.url || ""), externalId = String(row.external_id || "");
  const source = String(row.source || "").toLowerCase(), title = String(row.title || "");
  const keys = [];
  const doi = [String(metadata?.doi || ""), externalId, url].map(articleDoi).find(Boolean);
  if (doi) keys.push(`doi:${doi}`);
  if (typeof metadata?.published_doi === "string") {
    const published = articleDoi(metadata.published_doi);
    if (published && !keys.includes(`doi:${published}`)) keys.push(`doi:${published}`);
  }
  const pm = pmid(url, externalId, source);
  if (pm) keys.push(`pmid:${pm}`);
  const ax = arxivId(url, externalId, source);
  if (ax) keys.push(`arxiv:${ax}`);
  const normalized = normalizedUrl(url);
  if (normalized) keys.push(`url:${normalized}${eventSuffix(row.section, metadata)}`);
  if (metadata && (row.section === "opportunities" || row.section === "events")) {
    if (metadata.record_type === "event") {
      const start = String(metadata.event_start || ""), name = normalizedTitleKey(title);
      if (start && name) keys.push(`event:${name}:${start}`);
    } else {
      const official = String(metadata.official_id || "").trim().toUpperCase();
      if (official) keys.push(`opportunity:${official}`);
    }
  }
  return keys;
}

// ---- Small readers for the old files ----------------------------------------------

// SQLite DATETIME as SQLAlchemy writes it: UTC wall time, optional offset.
export function sqlTime(value) {
  if (value == null || value === "") return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(value).trim());
  if (!m) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const ms = m[3] ? Number(`0${m[3]}`.slice(0, 5)) * 1000 : 0;
  let zone = m[4] || "Z";
  if (zone !== "Z" && !zone.includes(":")) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${zone}`) + Math.round(ms);
}
const isoOf = (ms) => (ms == null ? null : new Date(ms).toISOString().replace(".000Z", "+00:00").replace("Z", "+00:00"));

// python-dotenv's KEY=value lines, as browser/runtime.py writes them (JSON-quoted).
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, "");
    const m = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (value.startsWith('"')) {
      const end = value.search(/(?<!\\)"/g) === 0 ? value.slice(1).search(/(?<!\\)"/) + 1 : -1;
      value = value.slice(1, end > 0 ? end : undefined)
        .replace(/\\(["\\nrt])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      value = value.slice(1, end > 0 ? end : undefined);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[m[1]] = value;
  }
  return out;
}

// runtime._credential_key: what never leaves this device unless asked.
export const isCredentialKey = (key) => ["PASSWORD", "SECRET", "TOKEN", "API_KEY"].some((w) => key.toUpperCase().includes(w));

const SECTIONS = ["research", "industry", "ai", "regulatory", "world", "opportunities", "events"];
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v).trim());
// The app's settings (config.Settings, read from .env) that the reader uses.
export function readerSettingsFromEnv(env) {
  const get = (name) => env[name] ?? env[name.toLowerCase()];
  const num = (name) => { const v = get(name); return v == null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v); };
  const settings = {};
  for (const section of SECTIONS) {
    if (section !== "research" && get(`INCLUDE_${section.toUpperCase()}`) != null) {
      (settings.enabled ??= {})[section] = truthy(get(`INCLUDE_${section.toUpperCase()}`));
    }
    if (num(`TOP_${section.toUpperCase()}`) != null) (settings.top ??= {})[section] = num(`TOP_${section.toUpperCase()}`);
    if (num(`MIN_${section.toUpperCase()}`) != null) (settings.min ??= {})[section] = num(`MIN_${section.toUpperCase()}`);
  }
  const fields = { adaptive: "ADAPTIVE_SECTION_SIZES", minTopicRelevance: "MIN_TOPIC_RELEVANCE",
    minNewsQuality: "MIN_NEWS_QUALITY", minOpportunityRelevance: "MIN_OPPORTUNITY_RELEVANCE",
    maxResearchBacklog: "MAX_RESEARCH_BACKLOG", maxPreprintFrac: "MAX_PREPRINT_RESEARCH_FRAC",
    maxLowImpactFrac: "MAX_LOW_IMPACT_RESEARCH_FRAC", lowImpactFloor: "LOW_IMPACT_RELEVANCE_FLOOR",
    finalScoreFloorFrac: "RESEARCH_FINAL_SCORE_FLOOR_FRAC", finalScoreMinKeep: "RESEARCH_FINAL_SCORE_MIN_KEEP",
    minWindowDays: "MIN_WINDOW_DAYS", maxBackfillDays: "MAX_BACKFILL_DAYS" };
  for (const [field, name] of Object.entries(fields)) {
    if (field === "adaptive") { if (get(name) != null) settings.adaptive = truthy(get(name)); continue; }
    if (num(name) != null) settings[field] = num(name);
  }
  if (get("USER_TZ")) settings.timeZone = get("USER_TZ");
  const llm = {};
  for (const [field, name] of [["backend", "LLM_BACKEND"], ["model", "LLM_MODEL"], ["baseUrl", "LLM_BASE_URL"]]) {
    if (get(name)) llm[field] = get(name);
  }
  if (Object.keys(llm).length) settings.llm = llm;
  return settings;
}

// A YAML reader for what yaml.safe_dump writes (the app's profile.yaml): block
// mappings and lists, plain or quoted scalars (folded across lines), empty {}
// and []. Anything else throws, and the import keeps the text for review.
const DQ_ESCAPES = { 0: "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b",
  " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: " ", P: " " };

function unescapeDoubleQuoted(text) {
  return text.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/gs, (_, code) => {
    if (code.length > 1) return String.fromCodePoint(parseInt(code.slice(1), 16));
    if (!(code in DQ_ESCAPES)) throw new Error(`Unsupported YAML escape \\${code}`);
    return DQ_ESCAPES[code];
  });
}

const oddBackslashes = (s) => /(?:^|[^\\])(?:\\\\)*\\$/.test(s);

// YAML line folding: a break is a space, each blank line a newline; in double
// quotes a break after an odd backslash joins the lines directly.
function foldLines(segments, doubleQuoted) {
  let out = segments[0], blanks = 0;
  for (let k = 1; k < segments.length; k++) {
    const seg = segments[k].replace(/^[ \t]+/, ""), last = k === segments.length - 1;
    if (!seg && !last) { blanks += 1; continue; }
    if (doubleQuoted && !blanks && oddBackslashes(out)) out = out.slice(0, -1) + seg;
    else out = out.replace(/[ \t]+$/, "") + (blanks ? "\n".repeat(blanks) : " ") + seg;
    blanks = 0;
  }
  return out;
}

function resolvePlain(plain) {
  if (plain === "{}") return {};
  if (plain === "[]") return [];
  if (/^[[{&*!|>%@`"']/.test(plain) || /: |\s#|:$/.test(plain)) throw new Error(`Unsupported YAML: ${plain}`);
  if (/^(?:null|Null|NULL|~)?$/.test(plain)) return null;
  if (/^(?:true|True|TRUE|yes|Yes|YES|on|On|ON)$/.test(plain)) return true;
  if (/^(?:false|False|FALSE|no|No|NO|off|Off|OFF)$/.test(plain)) return false;
  if (/^[-+]?(?:0|[1-9][0-9_]*)$/.test(plain)) return Number(plain.replace(/_/g, ""));
  if (/^[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?$|^\.[0-9_]+(?:[eE][-+][0-9]+)?$/.test(plain)) {
    return Number(plain.replace(/_/g, "").replace(/\.$/, ""));
  }
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(plain)) return plain.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(plain)) return NaN;
  // Octal, hex, binary, sexagesimal and dates resolve to other types in YAML 1.1.
  if (/^[-+]?0[0-7_]+$|^[-+]?0x[0-9a-fA-F_]+$|^[-+]?0b[01_]+$|^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/.test(plain)
    || /^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::\d\d)?))?)?$/.test(plain)) {
    throw new Error(`Unsupported YAML: ${plain}`);
  }
  return plain;
}

export function parseSimpleYaml(text) {
  const raw = String(text).replace(/^﻿/, "").split(/\r?\n/);
  if (raw.some((l) => /^\s*(?:---|\.\.\.|%)/.test(l) && !/^\s*-{3}\s*$/.test(l) || /^\t/.test(l))) {
    throw new Error("Unsupported YAML document markers or tabs");
  }
  let i = 0;
  const blank = (l) => /^\s*(?:#.*)?$/.test(l) || /^-{3}\s*$/.test(l);
  const indentOf = (l) => l.length - l.trimStart().length;
  const skip = () => { while (i < raw.length && blank(raw[i])) i++; };
  const isItem = (l) => /^\s*-(?: |$)/.test(l);
  const restAfter = (line, col) => {
    const rest = line.slice(col);
    if (rest.trim() && !/^\s+#/.test(rest)) throw new Error(`Unsupported YAML after a value: ${rest}`);
  };

  // A quoted scalar starting at raw[i][col]; leaves i after its last line.
  function quoted(col) {
    const q = raw[i][col];
    const segments = [];
    let cur = "", line = i, c = col + 1;
    for (;;) {
      const s = raw[line];
      if (c >= s.length) {
        segments.push(cur);
        cur = ""; line += 1; c = 0;
        if (line >= raw.length) throw new Error("Unterminated quoted YAML scalar");
        continue;
      }
      const ch = s[c];
      if (q === "'" && ch === "'") {
        if (s[c + 1] === "'") { cur += "'"; c += 2; continue; }
        break;
      }
      if (q === '"' && ch === "\\") { cur += s.slice(c, c + 2); c += 2; continue; }
      if (q === '"' && ch === '"') break;
      cur += ch; c += 1;
    }
    segments.push(cur);
    restAfter(raw[line], c + 1);
    i = line + 1;
    const folded = foldLines(segments, q === '"');
    return q === '"' ? unescapeDoubleQuoted(folded) : folded;
  }

  // A plain scalar from raw[i] at col, continued on lines deeper than `parent`.
  function plain(col, parent) {
    const first = raw[i].slice(col).replace(/\s+#.*$/, "").trimEnd();
    const segments = [first];
    i += 1;
    let j = i, pending = 0;
    while (j < raw.length) {
      if (/^\s*$/.test(raw[j])) { pending += 1; j += 1; continue; }
      if (indentOf(raw[j]) <= parent || /^\s*#/.test(raw[j])) break;
      for (; pending; pending--) segments.push("");
      segments.push(raw[j].trim());
      j += 1;
      i = j;
    }
    return resolvePlain(foldLines(segments, false));
  }

  function scalarAt(col, parent) {
    const ch = raw[i][col];
    return ch === "'" || ch === '"' ? quoted(col) : plain(col, parent);
  }

  function key(line, col) {
    if (line[col] === "'" || line[col] === '"') {
      const saved = i;
      // Read the quoted key on its own line.
      const q = line[col];
      let end = col + 1;
      for (; end < line.length; end++) {
        if (line[end] === q) {
          if (q === "'" && line[end + 1] === "'") { end++; continue; }
          if (q === '"' && line[end - 1] === "\\" && !oddBackslashes(line.slice(col + 1, end - 1))) continue;
          break;
        }
      }
      const after = line.slice(end + 1);
      const m = /^:(?: +|$)/.exec(after);
      if (!m) throw new Error(`Unsupported YAML key: ${line.trim()}`);
      const body = line.slice(col + 1, end);
      i = saved;
      return [q === '"' ? unescapeDoubleQuoted(body) : body.replace(/''/g, "'"), end + 1 + m[0].length];
    }
    const m = /^([^#'"][^#]*?):(?: +|$)/.exec(line.slice(col));
    if (!m) throw new Error(`Unsupported YAML line: ${line.trim()}`);
    const name = resolvePlain(m[1].trim());
    return [name === null ? "null" : String(name), col + m[0].length];
  }

  function node(parent) {
    skip();
    if (i >= raw.length) return null;
    const indent = indentOf(raw[i]);
    if (indent < parent) return null;
    return isItem(raw[i]) ? list(indent) : mapping(indent);
  }

  // The value after "key:" or "- " at column col of raw[i], for a node at `indent`.
  function valueAt(col, indent, allowSameIndentList) {
    const line = raw[i];
    if (col >= line.length || /^\s*(?:#.*)?$/.test(line.slice(col))) {
      i += 1;
      skip();
      if (i < raw.length && (indentOf(raw[i]) > indent || (allowSameIndentList && indentOf(raw[i]) === indent && isItem(raw[i])))) {
        return isItem(raw[i]) ? list(indentOf(raw[i])) : mapping(indentOf(raw[i]));
      }
      return null;
    }
    return scalarAt(col, indent);
  }

  function mapping(indent) {
    const out = {};
    for (skip(); i < raw.length && indentOf(raw[i]) === indent && !isItem(raw[i]); skip()) {
      const [name, col] = key(raw[i], indent);
      if (Object.hasOwn(out, name)) throw new Error(`Duplicate YAML key ${name}`);
      let at = col;
      while (raw[i][at] === " ") at++;
      out[name] = valueAt(at, indent, true);
    }
    if (i < raw.length && indentOf(raw[i]) > indent) throw new Error(`Unexpected YAML indentation: ${raw[i].trim()}`);
    return out;
  }

  function list(indent) {
    const out = [];
    for (skip(); i < raw.length && indentOf(raw[i]) === indent && isItem(raw[i]); skip()) {
      let col = indent + 1;
      while (raw[i][col] === " ") col++;
      const rest = raw[i].slice(col);
      const nested = isItem(rest) || (!/^['"]/.test(rest) && /^[^#]*?:(?: |$)/.test(rest))
        || /^'(?:[^']|'')*':(?: |$)|^"(?:[^"\\]|\\.)*":(?: |$)/.test(rest);
      if (rest && !rest.startsWith("#") && nested) {
        // A block that starts on the dash line: read it at the column it starts.
        raw[i] = " ".repeat(col) + rest;
        out.push(isItem(raw[i]) ? list(col) : mapping(col));
        continue;
      }
      out.push(valueAt(col, indent, false));
    }
    return out;
  }

  skip();
  if (i >= raw.length) return null;
  const top = indentOf(raw[i]);
  const looksLikeBlock = isItem(raw[i]) || /^\s*(?:'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^#'"][^#]*?):(?: |$)/.test(raw[i]);
  const result = looksLikeBlock ? node(top) : scalarAt(top, -1);
  skip();
  if (i < raw.length) throw new Error(`Unsupported YAML: ${raw[i].trim()}`);
  return result;
}

// ---- Converting the old database ---------------------------------------------------

const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (text, crypto = globalThis.crypto) => hex(await crypto.subtle.digest("SHA-256", UTF8.encode(text)));

// browser/reader_feed.item_key
export const itemKey = async (source, externalId) => (await sha256Hex(`${source}\n${externalId}`)).slice(0, 20);

// The vectors the old site cached, by embed.active_embedding_signature with the
// browser's CPU backend (the one public feed vectors come from).
export async function oldVectorModel(backend = "browser-onnx") {
  return `${EMBED_MODEL}:${(await sha256Hex(["embedding-v3", backend, EMBED_MODEL, ""].join("\0"))).slice(0, 16)}`;
}

function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

const TABLES = ["items", "votes", "feedback_events", "vote_reasons", "digests", "digest_items", "digest_item_features",
  "impressions", "email_digest_items", "known_items", "bookmarks", "interested_items", "carryover_items",
  "item_embeddings", "tea_deck_days"];

// opportunities.OpportunityProfile(**yaml.safe_load(text)): pydantic's lax
// coercion of each field, unknown keys ignored. Throws where the app does.
const OPPORTUNITY_TEXT = { description: [0, 4000], career_stage: [2, 120], institution_type: [2, 120], country: [2, 120],
  applicant_role: [2, 160], citizenship_or_residency: [0, 240] };
const OPPORTUNITY_REQUIRED = ["career_stage", "institution_type", "country", "applicant_role"];
const OPPORTUNITY_LISTS = ["opportunity_types", "event_types", "event_regions", "event_formats"];
const PY_EDGE_SPACE = /^[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
const pyStrip = (text) => text.replace(PY_EDGE_SPACE, "");
const pyStrOf = (v) => (v === true ? "True" : v === false ? "False" : v == null ? "None" : Array.isArray(v) || typeof v === "object"
  ? JSON.stringify(v) : String(v));
export function opportunityProfileFromYaml(yamlText) {
  const data = parseSimpleYaml(yamlText) ?? {};
  if (typeof data !== "object" || Array.isArray(data)) throw new Error("Opportunity profile must be a YAML mapping");
  const has = (k) => Object.hasOwn(data, k);
  const out = {};
  for (const [field, [min, max]] of Object.entries(OPPORTUNITY_TEXT)) {
    if (!has(field)) {
      if (OPPORTUNITY_REQUIRED.includes(field)) throw new Error(`${field}: field required`);
      out[field] = "";
      continue;
    }
    const value = pyStrip(pyStrOf(data[field] || ""));
    const length = [...value].length;
    if (length < min || length > max) throw new Error(`${field}: length must be ${min}-${max}`);
    out[field] = value;
  }
  for (const field of OPPORTUNITY_LISTS) {
    let value = has(field) ? data[field] : [];
    if (value == null) value = [];
    if (typeof value === "string") value = value.split(",");
    if (!Array.isArray(value)) value = [];
    out[field] = [...new Set(value.map((item) => pyStrip(pyStrOf(item))).filter(Boolean))];
  }
  const travel = has("requires_travel_support") ? data.requires_travel_support : false;
  const truth = { 0: false, off: false, f: false, false: false, n: false, no: false, 1: true, on: true, t: true, true: true, y: true, yes: true };
  if (typeof travel === "boolean") out.requires_travel_support = travel;
  else if (typeof travel === "number" && (travel === 0 || travel === 1)) out.requires_travel_support = travel === 1;
  else if (typeof travel === "string" && Object.hasOwn(truth, travel.toLowerCase())) out.requires_travel_support = truth[travel.toLowerCase()];
  else throw new Error("requires_travel_support: not a boolean");
  let lead = has("minimum_lead_days") ? data.minimum_lead_days : 7;
  if (typeof lead === "boolean") lead = Number(lead);
  else if (typeof lead === "string" && /^\s*[+-]?\d+(?:\.0*)?\s*$/.test(lead)) lead = Number(lead.trim());
  if (typeof lead !== "number" || !Number.isInteger(lead) || lead < 0 || lead > 365) throw new Error("minimum_lead_days: 0-365 days");
  out.minimum_lead_days = lead;
  return out;
}

// Read the tables the reader needs (missing ones in older databases are empty).
export function readOldTables(db) {
  const present = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
  return Object.fromEntries(TABLES.map((t) => [t, present.has(t) ? db.all(`SELECT * FROM ${t}`) : []]));
}

// A reader over rows already read (a JSON dump of the tables, BLOBs as
// {"$base64": ...}): what node tests use in place of sql.js.
export function rowsDatabase(tables) {
  return {
    all(sql) {
      if (/^SELECT name FROM sqlite_master WHERE type='table'$/.test(sql)) return Object.keys(tables).map((name) => ({ name }));
      const m = /^SELECT \* FROM (\w+)$/.exec(sql);
      if (!m || !tables[m[1]]) throw new Error(`Unsupported query: ${sql}`);
      return tables[m[1]].map((row) => ({ ...row }));
    },
    close() {},
  };
}

const blobBytes = (value) => (value instanceof Uint8Array ? value : value?.$base64 ? base64Bytes(value.$base64) : null);

// Old tables and files → the new store's records, plus a report.
// feedItems: today's feed, whose records are exact for papers it lists.
export async function convertOldDesk(tables, files, { feedItems = [], vectorModels = null, now = Date.now() } = {}) {
  const text = (name) => (files.has(name) ? UTF8_DECODE.decode(files.get(name)) : null);
  const feed = new Map(feedItems.map((it) => [it.key, it]));
  const sourceBuckets = new Map();
  for (const it of feedItems) {
    if (it.section !== "research") continue;
    const seen = sourceBuckets.get(it.source);
    sourceBuckets.set(it.source, seen === undefined || seen === it.bucket ? it.bucket : null);
  }
  const report = { counts: {}, approximate: 0, partialPins: [], vectorsImported: 0, needsEmbedding: 0, warnings: [] };

  // Which papers the reader has a relation to; the rest of the old pool stays behind.
  const latestRun = new Map();
  for (const imp of tables.impressions) {
    const at = sqlTime(imp.created_at);
    const best = latestRun.get(imp.digest_id);
    if (!best || at > best.at) latestRun.set(imp.digest_id, { at, run: imp.run_id });
  }
  const wanted = new Set();
  for (const t of ["votes", "feedback_events", "vote_reasons", "digest_items", "email_digest_items", "known_items",
    "bookmarks", "interested_items", "carryover_items"]) for (const r of tables[t]) wanted.add(Number(r.item_id));
  for (const imp of tables.impressions) if (Number(imp.selected) && Number(imp.viewed)) wanted.add(Number(imp.item_id));
  const legacyReasons = parseJson(text("data/vote_reasons.json") ?? "{}", {});
  if (legacyReasons && typeof legacyReasons === "object") for (const id of Object.keys(legacyReasons)) wanted.add(Number(id));

  const featureBucket = new Map(); // item_id -> source_bucket of its latest digest features
  for (const f of [...tables.digest_item_features].sort((a, b) => (sqlTime(a.created_at) ?? 0) - (sqlTime(b.created_at) ?? 0))) {
    const bucket = parseJson(f.features_json || "{}", {})?.source_bucket;
    if (bucket) featureBucket.set(Number(f.item_id), bucket);
  }

  const itemsById = new Map();
  const out = Object.fromEntries(Object.keys(STORES).map((n) => [n, []]));
  for (const row of tables.items) {
    const id = Number(row.id);
    if (!wanted.has(id)) continue;
    const key = await itemKey(row.source, row.external_id);
    const metadata = parseJson(row.metadata_json || "{}", {});
    const published = sqlTime(row.published_at), fetched = sqlTime(row.fetched_at);
    const section = row.section || "";
    let record, partial = false;
    const exact = feed.get(key);
    if (exact) {
      record = { ...exact };
      delete record.vector;
    } else {
      partial = true;
      report.approximate += 1;
      const bucket = featureBucket.get(id) ?? (section !== "research" ? section || "other"
        : sourceBuckets.get(row.source) || "unknown_journal");
      record = { key, section, source: row.source || "", title: row.title || "", abstract: row.abstract || "",
        authors: row.authors || "", url: row.url || "", published_at: isoOf(published), first_seen: isoOf(fetched),
        window_date: isoOf((section === "opportunities" || section === "events" || published == null) ? fetched : published),
        metadata: metadata && typeof metadata === "object" ? metadata : {}, bucket,
        facts: { ctype: section === "research" ? "research" : "article", section },
        identity: identityKeys(row, metadata), approximate: true };
    }
    record.external_id = row.external_id;
    if (row.summary) record.summary = row.summary;
    itemsById.set(id, { key, row, record });
    // When the old site fetched it: retention counts from there (store.prune).
    out.items.push({ key, seq: id, ...(fetched != null ? { storedAt: fetched } : {}), record, ...(partial ? { partial: true } : {}) });
  }
  const keyOf = (id) => itemsById.get(Number(id))?.key;

  // Ratings: the latest per paper (votes, legacy duplicates tolerated).
  const latest = new Map();
  for (const v of tables.votes) {
    const id = Number(v.item_id), at = sqlTime(v.created_at);
    const best = latest.get(id);
    if (!best || (at ?? -Infinity) > (best.at ?? -Infinity) || ((at ?? -Infinity) === (best.at ?? -Infinity) && Number(v.id) > best.logId)) {
      latest.set(id, { at, logId: Number(v.id), value: Number(v.value), grade: v.grade == null ? null : Number(v.grade) });
    }
  }
  for (const [id, v] of latest) if (keyOf(id)) out.votes.push({ key: keyOf(id), ...v });
  for (const e of tables.feedback_events) {
    if (keyOf(e.item_id)) {
      out.voteLog.push({ id: Number(e.id), key: keyOf(e.item_id), value: Number(e.value),
        grade: e.grade == null ? null : Number(e.grade), at: sqlTime(e.recorded_at) });
    }
  }
  const reasonsById = new Map();
  for (const [id, list] of Object.entries(legacyReasons || {})) if (Array.isArray(list) && list.length) reasonsById.set(Number(id), list);
  for (const r of tables.vote_reasons) reasonsById.set(Number(r.item_id), parseJson(r.reasons_json, []));
  for (const [id, list] of reasonsById) {
    const reasons = (Array.isArray(list) ? list : []).filter((x) => typeof x === "string");
    if (keyOf(id) && reasons.length) out.reasons.push({ key: keyOf(id), reasons });
    const unknown = reasons.filter((x) => !ALLOWED_REASONS.includes(x));
    if (unknown.length) report.warnings.push(`Unrecognised reason chips kept: ${unknown.join(", ")}`);
  }

  // Digests and what they showed.
  const digestItems = new Map();
  for (const di of [...tables.digest_items].sort((a, b) => Number(a.id) - Number(b.id))) {
    if (!digestItems.has(di.digest_id)) digestItems.set(di.digest_id, []);
    digestItems.get(di.digest_id).push(di);
  }
  const features = new Map(tables.digest_item_features.map((f) => [`${f.digest_id}\n${f.item_id}`, parseJson(f.features_json || "{}", {})]));
  const impressionsOf = new Map();
  for (const imp of tables.impressions) {
    const run = latestRun.get(imp.digest_id);
    if (run && imp.run_id === run.run && Number(imp.selected)) impressionsOf.set(`${imp.digest_id}\n${imp.item_id}`, imp);
  }
  for (const d of tables.digests) {
    const createdAt = sqlTime(d.created_at);
    const run = latestRun.get(d.id);
    const picks = [];
    for (const di of digestItems.get(d.id) || []) {
      const key = keyOf(di.item_id);
      if (!key) continue;
      const imp = impressionsOf.get(`${d.id}\n${di.item_id}`);
      const pick = { key, label: di.item_label, section: itemsById.get(Number(di.item_id)).row.section || "",
        score: di.score == null ? null : Number(di.score), primaryFacet: imp?.primary_facet || "",
        primaryFacetScore: imp?.primary_facet_score == null ? null : Number(imp.primary_facet_score),
        topicScore: imp?.topic_score == null ? null : Number(imp.topic_score), viewed: Boolean(imp && Number(imp.viewed)) };
      const feature = features.get(`${d.id}\n${di.item_id}`);
      if (feature && Object.keys(feature).length) pick.features = feature;
      picks.push(pick);
      out.shown.push({ id: `digest\n${d.id}\n${key}`, key, digestId: d.id, at: createdAt, section: pick.section, kind: "digest" });
    }
    out.digests.push({ id: d.id, createdAt, runId: run?.run ?? null, runAt: run?.at ?? createdAt,
      itemCount: d.item_count == null ? picks.length : Number(d.item_count), mode: null, windowDays: null, funnel: null,
      picks, imported: true });
  }
  for (const imp of tables.impressions) {
    const key = keyOf(imp.item_id);
    if (!key || !Number(imp.selected) || !Number(imp.viewed)) continue;
    out.shown.push({ id: `viewed\n${imp.digest_id}\n${imp.run_id}\n${key}`, key, digestId: imp.digest_id,
      at: sqlTime(imp.created_at), section: imp.section || "", kind: "viewed", runId: imp.run_id });
  }
  for (const e of tables.email_digest_items) {
    const key = keyOf(e.item_id);
    if (key) out.shown.push({ id: `email\n${e.digest_id}\n${e.run_id}\n${key}`, key, digestId: e.digest_id,
      at: sqlTime(e.sent_at), section: itemsById.get(Number(e.item_id)).row.section || "", kind: "email",
      runId: e.run_id, label: e.item_label });
  }
  // Rebrews can repeat an impression id; keep one per id.
  out.shown = [...new Map(out.shown.map((s) => [s.id, s])).values()];

  for (const [table, store] of [["known_items", "known"], ["bookmarks", "saved"], ["interested_items", "interested"]]) {
    for (const r of tables[table]) if (keyOf(r.item_id)) out[store].push({ key: keyOf(r.item_id), at: sqlTime(r.created_at) });
  }
  for (const c of tables.carryover_items) {
    const key = keyOf(c.item_id);
    if (!key) continue;
    out.carryover.push({ key, pinnedDigestId: c.pinned_digest_id ?? null, at: sqlTime(c.created_at), order: Number(c.id) });
    if (out.items.find((it) => it.key === key)?.partial) report.partialPins.push(key);
  }

  // Vectors the old site computed with the same model as the feed, for the
  // paper's current text.
  const accepted = new Set(vectorModels || [await oldVectorModel()]);
  for (const e of tables.item_embeddings) {
    const entry = itemsById.get(Number(e.item_id));
    const bytes = blobBytes(e.vector);
    if (!entry || !accepted.has(e.model) || Number(e.dim) !== DIMENSION || !bytes || bytes.length !== DIMENSION * 4) continue;
    if (e.text_hash !== await sha256Hex(itemText(entry.row))) continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    out.vectors.push({ key: entry.key, vec: Float32Array.from({ length: DIMENSION }, (_, d) => view.getFloat32(d * 4, true)) });
  }
  report.vectorsImported = out.vectors.length;

  // Pip's served decks (tea_deck_days): which cards came up when.
  const teaDecks = {};
  for (const row of tables.tea_deck_days || []) {
    const notes = parseJson(row.notes_json, null);
    if (row.day != null && Array.isArray(notes)) teaDecks[String(row.day)] = notes.map(String);
  }
  if (Object.keys(teaDecks).length) out.kv.push({ name: "teaDecks", value: teaDecks });

  // Files: profile, interface preferences, settings and credentials.
  const profileText = text("data/profile.yaml");
  if (profileText != null) {
    let parsed = null;
    try { parsed = parseSimpleYaml(profileText); } catch (error) {
      report.warnings.push(`profile.yaml kept as text for review: ${error.message}`);
    }
    out.kv.push({ name: "profile", value: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null });
    out.kv.push({ name: "profileYaml", value: profileText });
    report.profile = parsed ? "read" : "kept as text";
  }
  const prefs = text("data/ui_prefs.json");
  if (prefs != null) {
    const value = parseJson(prefs, null);
    if (value && typeof value === "object") out.kv.push({ name: "uiPrefs", value });
  }
  const env = text(".env") != null ? parseEnv(text(".env")) : {};
  const plain = Object.fromEntries(Object.entries(env).filter(([k]) => !isCredentialKey(k)));
  const settings = { ...readerSettingsFromEnv(plain), appEnv: plain };
  // data/opportunities.yaml as opportunities.load_opportunity_profile reads it.
  // An unreadable profile stays carried as text; eligibility then stays
  // "needs verification", as the app shows it without a profile.
  const opportunityText = text("data/opportunities.yaml");
  if (opportunityText != null) {
    try { settings.opportunityProfile = opportunityProfileFromYaml(opportunityText); } catch (error) {
      report.warnings.push(`opportunities.yaml kept as text for review: ${error.message}`);
    }
  }
  out.kv.push({ name: "settings", value: settings });
  for (const [name, value] of Object.entries(env)) if (isCredentialKey(name) && value) out.secrets.push({ name, value });
  // Small sidecars the reader does not use but the app does: carried as-is to "bring over".
  const carried = {};
  for (const name of ["data/opportunities.yaml", "data/sources.local.yaml"]) if (text(name) != null) carried[name] = text(name);
  if (Object.keys(carried).length) out.kv.push({ name: "carriedFiles", value: carried });
  const otherFiles = [...files.keys()].filter((n) => !["data/digest.db", "data/digest.db-wal", "data/digest.db-shm", "data/profile.yaml", "data/ui_prefs.json", ".env",
    "data/vote_reasons.json", ...Object.keys(carried)].includes(n));
  if (otherFiles.length) report.keptBehind = otherFiles;

  const maxOf = (list, f) => list.reduce((m, x) => Math.max(m, f(x) || 0), 0);
  out.kv.push({ name: "meta", value: {
    itemSeq: maxOf(tables.items, (r) => Number(r.id)),
    voteLog: Math.max(maxOf(tables.feedback_events, (r) => Number(r.id)), maxOf(tables.votes, (r) => Number(r.id))),
    pinOrder: maxOf(tables.carryover_items, (r) => Number(r.id)),
    importedFrom: { format: OLD_SNAPSHOT_FORMAT, at: now },
  } });
  for (const name of Object.keys(STORES)) report.counts[name] = out[name].length;
  const vectorKeys = new Set(out.vectors.map((v) => v.key));
  const needVector = new Set([...out.votes, ...out.carryover, ...out.saved].map((x) => x.key));
  for (const s of out.shown) if (s.at >= now - 16 * 86400000) needVector.add(s.key);
  report.needsEmbedding = [...needVector].filter((k) => !vectorKeys.has(k)).length;
  return { stores: out, report };
}

// ---- One click --------------------------------------------------------------------

// A reader is empty until it holds papers, ratings, digests or a profile;
// settings, keys and vectors alone do not count.
async function hasOwnData(store) {
  const counts = await store.counts();
  const own = Object.entries(counts).some(([name, n]) => n > 0 && !["kv", "secrets", "vectors"].includes(name));
  return own || (await store.getProfile()) != null;
}

// Import the old site's desk (a snapshot payload, from readOldSnapshot or a
// backup file) into `store`. An empty reader takes it directly; a reader with
// its own ratings needs replace: true; whatever it held is kept as a recovery
// copy (store.recoveryCopies). Secrets the snapshot omitted stay as they were.
export async function importOldSnapshot(store, payload, { openDatabase = sqlJsOpenDatabase, feedItems = [], replace = false,
  fromBackupFile = false, now = Date.now(), vectorModels = null } = {}) {
  const decoded = decodeOldSnapshot(payload, { enforceLimits: fromBackupFile });
  const hasData = await hasOwnData(store);
  if (hasData && !replace) {
    const error = new Error("This reader already has its own ratings or digests. Confirm replacing them to import.");
    error.code = "reader-not-empty";
    throw error;
  }
  const db = await openDatabase(applyWal(decoded.files.get("data/digest.db"), decoded.files.get("data/digest.db-wal")));
  let tables;
  try { tables = readOldTables(db); } finally { db.close?.(); }
  const { stores, report } = await convertOldDesk(tables, decoded.files, { feedItems, vectorModels, now });
  if (!decoded.credentialsIncluded || !stores.secrets.length) {
    const kept = await store.getSecrets();
    const present = new Set(stores.secrets.map((s) => s.name));
    for (const [name, value] of Object.entries(kept)) if (!present.has(name)) stores.secrets.push({ name, value });
  }
  await store.replaceAll(stores, { recovery: { reason: "import", at: now } });
  return { ...report, replaced: hasData, credentialsIncluded: decoded.credentialsIncluded };
}
