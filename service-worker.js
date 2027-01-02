// CACHE_NAME is stamped by scripts/stamp-service-worker.mjs from the contents
// of the files below, so any runtime change ships a fresh cache automatically.
const CACHE_NAME = "rook-cache-6e384266cb085a4d";
const CACHE_NAME_PREFIX = "rook-cache-";
const OFFLINE_URL = "index.html"; // Use relative path
// Play vs. Bots: the one other page of a release, opened from the app.
const PLAY_URL = "play.html";

const urlsToCache = [
  "./index.html",
  "./play.html",
  "./css/tailwind.css",
  "./css/app.min.css",
  "./css/probability-explanation.css",
  "./css/stats.css",
  "./js/analytics.js",
  "./js/app.bundle.js",
  "./js/probability-explanation.bundle.js",
  "./js/stats.bundle.js",
  "./js/voice-score.bundle.js",
  "./js/firebase-init.js",
  "./manifest.json",
  "./icons/icon-192x192.png",
  "./icons/icon-512x512.png",
  "./vendor/fonts/fraunces-latin.woff2",
  "./vendor/fonts/big-shoulders-display-latin-900.woff2",
  "./vendor/canvas-confetti.min.js"
];

// The app shell lives at the scope root; any other same-origin navigation
// (a direct hit on a script, style, or image) must never overwrite it.
function isAppShellUrl(url) {
  const scopePath = new URL(self.registration.scope).pathname;
  return url.pathname === scopePath || url.pathname === `${scopePath}${OFFLINE_URL}`;
}

function isPlayPageUrl(url) {
  return url.pathname === `${new URL(self.registration.scope).pathname}${PLAY_URL}`;
}

// Look only in this version's cache. caches.match() would search every cache
// on the origin, and other apps on the shared GitHub Pages origin keep theirs.
async function matchAppCache(request) {
  const cache = await caches.open(CACHE_NAME);
  return cache.match(request);
}

async function getCachedOfflineShell() {
  return matchAppCache(OFFLINE_URL);
}

// Fills the cache with one whole release or, if any file fails, with none of it.
async function storeRelease() {
  const cache = await caches.open(CACHE_NAME);
  // Always install from the origin server, never from a stale HTTP cache.
  await cache.addAll(urlsToCache.map((url) => new Request(url, { cache: "reload" })));
}

// Other apps on the shared GitHub Pages origin delete caches that are not
// theirs. With the whole release gone, this page loads from the network as if
// there were no worker, and the release is stored again behind it.
let refill = null;
function fromNetwork(event, request) {
  refill = refill || storeRelease().catch(() => {}).then(() => { refill = null; });
  event.waitUntil(refill);
  return fetch(request);
}

// The shell and its lazy code form one release, stored together. A single file
// missing beside a stored shell is refused: the network's copy could belong to
// another release than the shell this tab is running.
async function releaseAsset(event, request) {
  const cachedResponse = await matchAppCache(request);
  if (cachedResponse) return cachedResponse;
  return (await getCachedOfflineShell()) ? Response.error() : fromNetwork(event, request);
}

async function navigationResponse(event) {
  const cachedShell = await getCachedOfflineShell();
  return cachedShell || fromNetwork(event, event.request);
}

// Like the shell, the play page comes from this release's cache: it opens
// offline and never runs ahead of the app that links to it.
async function playPageResponse(event) {
  const cachedPage = await matchAppCache(PLAY_URL);
  return cachedPage || fromNetwork(event, event.request);
}

// iOS requests only the launch screen for this device. Keep that image offline.
async function launchScreen(request) {
  const cache = await caches.open(CACHE_NAME);
  const existing = await cache.match(request);
  if (existing) return existing;
  const response = await fetch(request);
  if (response.ok && response.type === "basic") await cache.put(request, response.clone());
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(storeRelease());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const requestUrl = new URL(event.request.url);

  if (requestUrl.origin !== self.location.origin) return;

  if (event.request.mode === "navigate") {
    if (isAppShellUrl(requestUrl)) event.respondWith(navigationResponse(event));
    else if (isPlayPageUrl(requestUrl)) event.respondWith(playPageResponse(event));
    return;
  }
  // Leave other Pages projects and server routes to the browser.
  const releaseUrl = new URL(requestUrl.pathname, self.location.origin);
  if (urlsToCache.some(path => new URL(path, self.registration.scope).href === releaseUrl.href)) {
    event.respondWith(releaseAsset(event, releaseUrl.href));
  } else if (releaseUrl.href.startsWith(self.registration.scope)
      && /^icons\/startup-\d+x\d+\.png$/.test(releaseUrl.href.slice(self.registration.scope.length))) {
    event.respondWith(launchScreen(releaseUrl.href));
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) => Promise.all(
        cacheNames
          // Only this app's previous versions; other apps on the origin keep their caches.
          .filter((cacheName) => cacheName.startsWith(CACHE_NAME_PREFIX) && cacheName !== CACHE_NAME)
          .map((cacheName) => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});
