// Lets the page install as an app and open instantly. Only the page's own files are cached.
// Anything from Supabase (your data) always goes straight to the network and is never cached.
const CACHE = "goldbot-shell-v1";
const SHELL = ["./", "index.html", "style.css", "app.js", "config.js",
  "lightweight-charts.standalone.production.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;   // never touch data requests
  e.respondWith(fetch(e.request).then((r) => {                                     // newest files when online
    const copy = r.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return r;
  }).catch(() => caches.match(e.request)));                                        // cached files when offline
});
