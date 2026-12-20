// The reader's service worker. It keeps public application files only:
// - the shell (pages, modules, styles, icon) of this release, fetched from the
//   network first so an update arrives at once, from the cache when offline;
// - content-addressed files that never change under their URL (the embedding
//   model, the ONNX/transformers runtime, the vendored sql.js), cache first.
// - reader/build.json (where those files are), network first, for offline use.
// Everything else passes through untouched: the daily feed and its vectors,
// update checks, other sites, and anything carrying a reader's data.
// reader/build.py writes this release's CONFIG line.
const CONFIG = {"release": "dev", "shell": [], "immutable": ["./vendor/sql.js/"], "network": ["./build.json"]};
const scope = self.registration.scope;
const isolate = new URL(self.location.href).searchParams.get("isolate") === "1";
const absolute = (url) => new URL(url, scope).href;
const shellCache = `dailydigest-reader-shell:${scope}:${CONFIG.release}`;
const fileCache = `dailydigest-reader-files:${scope}`;
const shell = new Set(CONFIG.shell.map(absolute));
const immutable = CONFIG.immutable.map(absolute);
const network = new Set(CONFIG.network.map(absolute));
const pages = new Set([absolute("./"), absolute("./index.html")]);

self.addEventListener("install", (event) => {
  // A shell file that fails to download leaves the previous release in charge.
  event.waitUntil(caches.open(shellCache).then((cache) => cache.addAll([...shell])));
  self.skipWaiting();
});

// Drop earlier releases' shells, and stored model/runtime files this release no
// longer names (a new model bundle replaces the old one, it does not add to it).
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key.startsWith(`dailydigest-reader-shell:${scope}:`) && key !== shellCache)
    .map((key) => caches.delete(key)));
  const files = await caches.open(fileCache);
  for (const request of await files.keys()) {
    if (!immutable.some((prefix) => request.url.startsWith(prefix))) await files.delete(request);
  }
})().catch(() => {}).then(() => self.clients.claim())));

function isolated(response) {
  if (!isolate || response.type === "opaque" || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  // Keep public figure previews available without sending credentials.
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function networkFirst(request, key) {
  const cache = await caches.open(shellCache);
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic") await cache.put(key, response.clone());
    return response;
  } catch (error) {
    const saved = await cache.match(key, { ignoreSearch: pages.has(key) });
    if (saved) return saved;
    throw error;
  }
}

// Only the two public files named by this build can be prefetched. Join
// their writes on first use, falling back to the normal fetch on failure.
const preparing = new Map();
self.addEventListener("message", (event) => {
  if (event.data !== "prepare-model") return;
  for (const path of CONFIG.modelFiles || []) {
    const url = absolute(path);
    if (preparing.has(url)) continue;
    const job = cacheFirst(new Request(url), true).catch(() => {}).finally(() => preparing.delete(url));
    preparing.set(url, job);
    event.waitUntil(job);
  }
});

async function cacheFirst(request, preload = false) {
  if (!preload && preparing.has(request.url)) await preparing.get(request.url);
  const cache = await caches.open(fileCache);
  const saved = await cache.match(request.url);
  if (saved) return saved;
  const response = await fetch(request);
  // Only whole same-origin files; a range or error response is never stored.
  if (response.status === 200 && response.type === "basic") await cache.put(request.url, preload ? response : response.clone());
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  // An update check asks for the newest build.json (build.json?check, cache:
  // "no-store"); it is never stored, so an offline page keeps its own release's.
  if (request.method !== "GET" || request.cache === "no-store") return;
  const url = new URL(request.url);
  const page = url.origin + url.pathname;
  if (request.mode === "navigate" && pages.has(page)) {
    event.respondWith(networkFirst(request, page).then(isolated));
  } else if (shell.has(request.url) || network.has(request.url)) {
    event.respondWith(networkFirst(request, request.url).then(isolated));
  } else if (immutable.some((prefix) => request.url.startsWith(prefix))) {
    event.respondWith(cacheFirst(request).then(isolated));
  } else if (isolate && request.url.startsWith(scope)) {
    event.respondWith(fetch(request).then(isolated));
  }
});
