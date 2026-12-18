/*
 * Service worker: makes the app installable and lets the app shell open offline.
 * Strategy: network-first for this site's own files (so a new deploy shows up immediately
 * when online), falling back to the cache when offline or slow. Requests to other origins,
 * including Supabase, are never touched or cached.
 * Bump CACHE_VERSION if you ever need to force every device to drop its old cache.
 */
const CACHE_VERSION = "v1";
const CACHE = "coursework-" + CACHE_VERSION;
const SHELL = [
  "./",
  "index.html",
  "css/style.css",
  "js/config.js",
  "js/util.js",
  "js/ui.js",
  "js/data/local.js",
  "js/data/supabase.js",
  "js/data/index.js",
  "js/views.js",
  "js/app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) {
        return Promise.all(SHELL.map(function (url) {
          return cache.add(new Request(url, { cache: "reload" })).catch(function () { /* skip a missing file */ });
        }));
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k.indexOf("coursework-") === 0 && k !== CACHE; })
          .map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    const t = setTimeout(function () { reject(new Error("timeout")); }, ms);
    promise.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await withTimeout(fetch(request), 5000);
    if (response && response.ok && response.type === "basic") cache.put(request, response.clone());
    return response;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    if (request.mode === "navigate") {
      const shell = (await cache.match("index.html")) || (await cache.match("./"));
      if (shell) return shell;
    }
    return Response.error();
  }
}

self.addEventListener("fetch", function (event) {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(networkFirst(request));
});
