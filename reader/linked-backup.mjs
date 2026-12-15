// Keeping the reading desk safe beyond this browser's storage: a backup file
// in the reader's own folder with automatic copies, and browser storage
// protection. Ported from the old site (browser/linked-backup.mjs and the
// storage parts of browser/app.mjs); the wording is the old site's.
//
// API for the page (app.mjs):
//
//   const linked = createLinkedBackup(linkedBackupStore(indexedDB));
//   await linked.open();                       // never prompts, reads or writes
//   const support = linkedBackupSupport(window);
//   if (!support.supported) show support.status and support.help, hide "Link a backup file".
//   const handle = await chooseBackupFile(window);  // the file picker
//   await linked.connect(handle);
//   const info = await linked.inspect();       // {linked, name, permission, auto, updatedAt, writable, exists, missing, ...}
//   linkedBackupStatus(info)                   // the status line under "A copy in your own folder"
//   await saveLinkedCopy({ store, linked })    // "Save a copy now"; returns {updatedAt}
//   await linked.setAutomatic(true | false);   // automatic copies
//   await linked.requestAccess();              // "Reconnect" (prompts)
//   await restoreLinkedCopy({ store, linked }) // "Restore this copy"; then reload
//   await linked.disconnect();                 // forget the file; the file stays
//   const scheduler = createBackupScheduler({ save: () => saveLinkedCopy({store, linked}),
//     canSave: () => ready && auto && !brewing, onError: (e) => show(`Automatic copies paused: ${e.message}`) });
//   scheduler.changed() after every saved change; scheduler.cancel() before a restore or reset.
//
//   await protectAfterFirstBrew({ navigator, localStorage })   // quiet persist() after the first brew
//   await requestStorageProtection(navigator.storage)          // the "Protect browser storage" button
//   await storageProtectionState({ navigator, window })        // status line, button and banner state
import { exportBackup, restoreBackup, MAX_BACKUP_BYTES } from "./backup.mjs";

export const LINKED_BACKUP_DATABASE = "dailydigest-reader:backup-file";
export const LINKED_BACKUP_NAME = "dailydigest-reader-backup.json";

async function revision(body) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, "0")).join("");
}

// Where the file handle is remembered: its own small database, so a file
// handle never enters the reading desk's backups.
export function linkedBackupStore(indexedDB, name = LINKED_BACKUP_DATABASE) {
  async function access(write, value) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("settings");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction("settings", write ? "readwrite" : "readonly");
        const store = transaction.objectStore("settings");
        const request = write ? store.put(value, "linked-backup") : store.get("linked-backup");
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error("Could not remember the backup file."));
      });
    } finally { db.close(); }
  }
  return { load: () => access(false), store: (value) => access(true, value) };
}

// An optional disk copy. The browser database remains the working reading desk.
export function createLinkedBackup({ load, store }) {
  let record = null, writing = false, changingFile = false, configured = false, changes = Promise.resolve();
  function remember(update) {
    const pending = changes.then(async () => {
      const next = typeof update === "function" ? update(record) : update;
      await store(next); record = next; configured = true;
    });
    changes = pending.catch(() => {});
    return pending;
  }
  async function permission(selected = record) { return selected ? selected.handle.queryPermission({ mode: "readwrite" }) : "denied"; }
  async function requireAccess(selected = record) {
    if (!selected || await permission(selected) !== "granted") throw new Error("Reconnect your backup file to allow access.");
  }
  return {
    async open() { const previous = await load(); if (!configured) record = previous || null; },
    async connect(handle) {
      if (writing || changingFile) throw new Error("Wait for the backup copy or file change to finish.");
      changingFile = true;
      try {
        let expected = null;
        if (await handle.queryPermission({ mode: "readwrite" }) === "granted" && (await handle.getFile()).size === 0) expected = await revision("");
        await remember({ handle, revision: expected, auto: false, updatedAt: null });
      } finally { changingFile = false; }
    },
    async inspect() {
      if (!record) return { linked: false };
      const access = await permission();
      const info = { linked: true, name: record.handle.name, permission: access, auto: record.auto, updatedAt: record.updatedAt,
        writable: record.revision !== null };
      if (access !== "granted") return info;
      try {
        const file = await record.handle.getFile();
        return { ...info, exists: file.size > 0, size: file.size, modified: file.lastModified };
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
        return { ...info, exists: false, missing: true };
      }
    },
    requestAccess: () => (record ? record.handle.requestPermission({ mode: "readwrite" }) : Promise.resolve("denied")),
    async setAutomatic(auto) {
      if (!record) throw new Error("Choose a backup file first.");
      await remember((current) => ({ ...current, auto: Boolean(auto) }));
    },
    async read() {
      await requireAccess();
      const file = await record.handle.getFile();
      if (file.size > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the 128 MB restore limit.");
      const body = await file.text();
      return { body, revision: await revision(body) };
    },
    async accept(value) { await remember((current) => ({ ...current, revision: value })); },
    async write(body) {
      if (writing) throw new Error("A backup copy is already being saved.");
      if (changingFile) throw new Error("Wait for the backup file change to finish.");
      writing = true;
      const selected = record;
      let stream;
      try {
        await requireAccess(selected);
        // Hold the file lock while checking the revision and committing. A
        // different browser's changes must never be replaced by an older desk.
        stream = await selected.handle.createWritable({ mode: "exclusive" });
        const current = await revision(await (await selected.handle.getFile()).text());
        if (selected.revision === null || current !== selected.revision) {
          throw new Error("The existing backup changed or belongs to another reading desk. Restore it, or choose a new backup file.");
        }
        const next = await revision(body);
        await stream.write(body);
        await stream.close(); stream = null;
        const updatedAt = new Date().toISOString();
        // Disk commit succeeded even if IndexedDB is full. Keep its revision
        // in memory so another save in this tab does not conflict with itself.
        record = { ...record, revision: next, updatedAt }; configured = true;
        try { await remember((current) => ({ ...current, revision: next, updatedAt })); } catch (error) {
          throw new Error("Backup file saved, but this browser could not remember its revision. Reconnect it after reopening the site.", { cause: error });
        }
        return { updatedAt };
      } finally {
        if (stream) await stream.abort().catch(() => {});
        writing = false;
      }
    },
    async disconnect() {
      if (writing || changingFile) throw new Error("Wait for the backup copy or file change to finish.");
      changingFile = true;
      try { await remember(null); } finally { changingFile = false; }
    },
  };
}

// Automatic copies: coalesced, delayed, paused while saving is unsafe, and
// stopped after an error until the reader changes something again.
export function createBackupScheduler({ save, canSave, onError, delayMs = 60000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null, changed = 0, saved = 0, stopped = false, running = false;
  function schedule() {
    if (stopped || timer !== null || running || saved === changed) return;
    timer = setTimer(async () => {
      timer = null;
      if (!canSave()) { schedule(); return; }
      running = true;
      const version = changed;
      try { await save(); saved = version; } catch (error) { stopped = true; onError(error); } finally { running = false; schedule(); }
    }, delayMs);
  }
  return {
    changed() { changed++; stopped = false; schedule(); },
    cancel() { stopped = true; clearTimer(timer); timer = null; },
  };
}

// ---- The page's side -----------------------------------------------------------------

// Browsers without the File System Access API keep no link to a file.
export function linkedBackupSupport(win = globalThis) {
  const supported = typeof win?.showSaveFilePicker === "function";
  return supported ? { supported, status: null, help: null } : { supported,
    status: "This browser cannot keep a link to a backup file. Use Download backup and Restore backup instead.",
    help: "You can save a downloaded backup in any folder and restore it in another browser." };
}

export function chooseBackupFile(win = globalThis) {
  return win.showSaveFilePicker({ id: "dailydigest-backup", startIn: "documents", suggestedName: LINKED_BACKUP_NAME,
    types: [{ description: "DailyDigest backup", accept: { "application/json": [".json"] } }] });
}

const when = (value) => new Date(value).toLocaleString();
export function linkedBackupStatus(info) {
  const granted = info.permission === "granted";
  if (!info.linked) return "No backup file linked.";
  if (!granted) return `${info.name}: allow file access to check your backup.`;
  if (info.missing) return `${info.name} could not be found. Choose the file again or restore another backup.`;
  if (!info.writable && info.exists) {
    return `${info.name}: backup found, last modified ${when(info.modified)}. Restore it to use this reading desk, or choose a new file for a separate copy.`;
  }
  if (info.updatedAt) {
    return `${info.name}: last copy saved ${when(info.updatedAt)}. ${info.auto ? "Automatic copies are on while this tab is open." : "Automatic copies are off."}`;
  }
  return `${info.name} is linked. Save a copy now, or turn on automatic copies.`;
}

// Which controls the folder copy shows, from inspect().
export function linkedBackupControls(info, { ready = true, busy = false } = {}) {
  const granted = info.permission === "granted";
  return { automaticVisible: Boolean(info.linked && info.writable), automaticChecked: Boolean(info.auto),
    automaticDisabled: !granted || Boolean(info.missing), reconnect: Boolean(info.linked && !granted),
    saveNow: Boolean(info.writable && granted && !info.missing), saveNowDisabled: !ready || busy,
    restore: Boolean(info.exists && granted), forget: Boolean(info.linked) };
}

// One copy to the linked file, never with API keys. A copy that could not be
// restored must not replace the last usable file.
export async function saveLinkedCopy({ store, linked, now = Date.now() }) {
  const { text } = await exportBackup(store, { includeCredentials: false, now });
  if (text.length > MAX_BACKUP_BYTES) {
    throw new Error("This reading desk exceeds the 128 MB restore limit. Download a backup and keep it; automatic copies are paused.");
  }
  return linked.write(text);
}

// Restore the linked file's copy, then accept its revision so later copies
// continue that file instead of refusing it as another desk's.
export async function restoreLinkedCopy({ store, linked, ...options }) {
  const copy = await linked.read();
  const result = await restoreBackup(store, copy.body, options);
  await linked.accept(copy.revision).catch(() => {});
  return result;
}

// ---- Browser storage protection -------------------------------------------------------

// Firefox answers a storage-protection request with a permission prompt, so
// it stays the reader's click there. Other browsers decide quietly, and
// DailyDigest asks for them once the first digest is brewed.
export function quietStorageProtection(userAgent = "") {
  return !/firefox|fxios/i.test(userAgent);
}

export async function requestStorageProtection(storage) {
  if (!storage?.persist) return { granted: false, message: "This browser cannot request storage protection. Export backups regularly." };
  const granted = await storage.persist();
  return { granted, message: granted
    ? "Persistent storage granted. Keep backups for device changes or manual clearing."
    : "Persistent storage was not granted. Export backups regularly; this browser may clear site data." };
}

export const STORAGE_ASKED_KEY = "dailydigest-reader:storage-auto";

// Ask once, quietly, after the first brew; never where it would prompt.
// Returns true when a request was made.
export async function protectAfterFirstBrew({ navigator = globalThis.navigator, localStorage = globalThis.localStorage,
  key = STORAGE_ASKED_KEY, now = Date.now() } = {}) {
  try {
    if (!navigator?.storage?.persist || await navigator.storage.persisted?.()) return false;
    if (!quietStorageProtection(navigator.userAgent) || localStorage.getItem(key)) return false;
    localStorage.setItem(key, new Date(now).toISOString());
    await navigator.storage.persist();
    return true;
  } catch {
    return false; // The banner and Backup & transfer still offer it.
  }
}

// The storage line, the button and the banner, as the old site showed them.
// atRisk (unprotected and no file can be linked) shortens the backup reminder.
export async function storageProtectionState({ navigator = globalThis.navigator, window: win = globalThis } = {}) {
  let granted = false;
  try { granted = Boolean(await navigator?.storage?.persisted?.()); } catch { granted = false; }
  const canRequest = Boolean(navigator?.storage?.persist);
  return { granted, canRequest, atRisk: !granted && typeof win?.showSaveFilePicker !== "function",
    status: granted ? "Persistent storage is enabled." : "Stored on this device. Export a backup before clearing browser data.",
    buttonDisabled: granted || !canRequest, showBanner: !granted && canRequest };
}
