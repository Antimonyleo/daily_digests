// The reader as an installable app: its service worker (reader/sw.js), the
// "A new version of DailyDigest is ready." notice, the install prompt and a
// guard against a page whose HTML and modules come from different releases.
// Mirrors browser/sw.js registration and the old site's update check
// (browser/app.mjs checkRelease), reading reader/build.json.
// reader/build.py writes the two constants below; "dev" is an unbuilt checkout.
export const READER_RELEASE = "dev";
export const READER_VERSION = "";

const BUILD_INFO = "./build.json";
export const UPDATE_READY = "A new version of DailyDigest is ready.";
export const UPDATE_BUSY = "A new version of DailyDigest is ready. Finish or stop this brew before updating.";

// Is dotted version a newer than b?
export function versionNewer(a, b) {
  const x = String(a || "").split(".").map(Number), y = String(b || "").split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/**
 * Call first, before opening the reader's storage. A cached page from one
 * release with modules from another gets one cache-busting reload; if that
 * does not help, an Error asks the reader to reload. Returns false while the
 * reload is under way, true when the page is consistent.
 */
export function guardReaderRelease({ doc = globalThis.document, location = globalThis.location } = {}) {
  const page = doc?.querySelector?.('meta[name="dailydigest-reader-release"]')?.content;
  if (READER_RELEASE === "dev" || !page || page === READER_RELEASE) return true;
  const fresh = new URL(location.href);
  if (fresh.searchParams.get("__dd_release") !== READER_RELEASE) {
    fresh.searchParams.set("__dd_release", READER_RELEASE);
    location.replace(fresh.href);
    return false;
  }
  throw new Error("Application release changed. Reload this page to finish updating.");
}

// Two CPU sessions share the work on desktops with enough memory and cores.
// Devices with unknown capacity or mobile power limits keep their usual path.
export function readerThreads(nav) {
  if (!(nav?.deviceMemory >= 8 && nav.hardwareConcurrency >= 8) || nav.userAgentData?.mobile) return 1;
  return nav.hardwareConcurrency >= 12 ? 3 : 2;
}

/**
 * Register reader/sw.js for this folder. isolate: serve the reader cross-origin
 * isolated, which multicore compute needs (as the old site's Compute choice).
 * Resolves to the registration, or null where there is no service worker
 * (unsupported, insecure, or an unbuilt checkout).
 */
export async function registerReaderSW({ nav = globalThis.navigator, isolate = readerThreads(nav) > 1, base = import.meta.url } = {}) {
  if (READER_RELEASE === "dev" || !nav?.serviceWorker || globalThis.isSecureContext === false) return null;
  const url = new URL("./sw.js", base);
  if (isolate) url.searchParams.set("isolate", "1");
  return nav.serviceWorker.register(url, { scope: new URL("./", base).pathname });
}

// Isolation headers take effect on navigation. Reload at most once, before
// showing the first form. A slow installation must not block the desk.
export async function needsIsolationReload({ nav = navigator, isolated = globalThis.crossOriginIsolated,
  storage = sessionStorage, base = import.meta.url } = {}) {
  const sw = nav.serviceWorker;
  const wanted = readerThreads(nav) > 1;
  const key = "dailydigest-reader:isolation-reload";
  if (!sw || storage.getItem(key)) return false;
  const controlled = () => {
    if (!sw.controller) return false;
    const url = new URL(sw.controller.scriptURL);
    return url.pathname === new URL("./sw.js", base).pathname && url.searchParams.has("isolate") === wanted;
  };
  // The old site's worker can isolate this page without covering our workers.
  if (isolated === wanted && (!wanted || controlled())) return false;
  const ready = async () => {
    if (!await registerReaderSW({ nav, base, isolate: wanted })) return false;
    if (!controlled()) await new Promise(resolve => sw.addEventListener("controllerchange", resolve, { once: true }));
    return controlled();
  };
  const timeout = new Promise(resolve => setTimeout(() => resolve(false), 2000));
  if (!await Promise.race([ready(), timeout])) return false;
  storage.setItem(key, "1");
  return true;
}

/**
 * Ask whether a newer release is published. Resolves to null (none, dismissed,
 * offline or unbuilt) or {release, version, notes: [{version, date, title,
 * changes}]} with the notes newer than this page's version.
 */
export async function checkForUpdate({ fetcher = globalThis.fetch, base = import.meta.url, dismissed = "" } = {}) {
  if (READER_RELEASE === "dev") return null;
  try {
    const url = new URL(BUILD_INFO, base);
    // Never this release's version token; the service worker leaves "?check" uncached.
    url.search = "?check";
    const response = await fetcher(url, { cache: "no-store", credentials: "omit" });
    if (!response.ok) return null;
    const info = await response.json();
    const next = info?.release;
    if (typeof next !== "string" || !next || next === READER_RELEASE || next === dismissed) return null;
    const notes = (info.release_notes || []).filter((r) => !READER_VERSION || versionNewer(r.version, READER_VERSION));
    return { release: next, version: String(info.version || ""), notes };
  } catch {
    return null; // an unavailable check never interrupts reading or brewing
  }
}

/**
 * Drive the page's release notice (#release-notice, #release-message,
 * #release-reload "Update now", #release-dismiss "Later", #release-notes):
 * check now, every five minutes and whenever the tab becomes visible.
 * isBusy() keeps "Update now" disabled during a brew; beforeReload() saves
 * pending edits and may throw an Error whose message is shown instead.
 * Returns {check, refresh, stop}: refresh() re-reads isBusy().
 */
export function bindUpdateNotice({ doc = globalThis.document, isBusy = () => false, beforeReload = async () => {},
  registration = null, intervalMs = 300000, check = checkForUpdate, location = globalThis.location } = {}) {
  const $ = (id) => doc.getElementById(id);
  const box = $("release-notice"), message = $("release-message"), reload = $("release-reload"),
    later = $("release-dismiss"), notesBox = $("release-notes");
  let dismissed = "", pending = null;
  const refresh = () => {
    if (!pending) return;
    reload.disabled = Boolean(isBusy());
    message.textContent = reload.disabled ? UPDATE_BUSY : UPDATE_READY;
  };
  const show = (update) => {
    pending = update;
    notesBox?.replaceChildren(...update.notes.slice(0, 3).map((n) => {
      const block = doc.createElement("section"), heading = doc.createElement("h3"), list = doc.createElement("ul");
      heading.textContent = n.title || `Version ${n.version}`;
      list.replaceChildren(...(n.changes || []).map((c) => Object.assign(doc.createElement("li"), { textContent: c })));
      block.append(heading, list);
      return block;
    }) || []);
    if (notesBox) notesBox.hidden = !update.notes.length;
    reload.hidden = false;
    reload.textContent = "Update now";
    later.textContent = "Later";
    box.dataset.release = update.release;
    box.hidden = false;
    refresh();
  };
  const run = async () => {
    if (doc.hidden || (pending && !box.hidden)) return null;
    const update = await check({ dismissed });
    if (update) show(update);
    return update;
  };
  later.onclick = () => { if (pending) dismissed = pending.release; pending = null; box.hidden = true; };
  reload.onclick = async () => {
    if (isBusy()) { refresh(); return; }
    reload.disabled = true;
    try {
      await beforeReload();
      await registration?.update?.().catch(() => {});
      location.reload();
    } catch (error) {
      reload.disabled = false;
      message.textContent = error?.message || String(error);
    }
  };
  const visible = () => { if (!doc.hidden) run(); };
  doc.addEventListener("visibilitychange", visible);
  const timer = setInterval(run, intervalMs);
  run();
  return { check: run, refresh, stop: () => { clearInterval(timer); doc.removeEventListener("visibilitychange", visible); } };
}

/**
 * The browser's install offer. onChange(available) fires when it appears or
 * goes; prompt() shows it and resolves to "accepted", "dismissed" or null.
 */
export function createInstallPrompt({ target = globalThis, onChange = () => {} } = {}) {
  let offer = null;
  target.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    offer = event;
    onChange(true);
  });
  target.addEventListener("appinstalled", () => { offer = null; onChange(false); });
  return {
    get available() { return Boolean(offer); },
    async prompt() {
      if (!offer) return null;
      const current = offer;
      offer = null;
      onChange(false);
      await current.prompt();
      return (await current.userChoice)?.outcome ?? null;
    },
  };
}
