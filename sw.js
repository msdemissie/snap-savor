const CACHE = "snap-savor-v8";

// Big, immutable assets are safe to serve cache-first.
const MEDIA = [
  "img/hero_meal.jpg",
  "img/feature_bowl.jpg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

// Code + markup. These change on every deploy, so they are fetched
// network-first and only fall back to cache when offline.
const SHELL = ["./", "index.html", "styles.css", "app.js", "manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(MEDIA.concat(SHELL)).catch(() => c.addAll(MEDIA)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isShellRequest(request, url) {
  if (request.mode === "navigate") return true;
  return /\.(?:html|css|js|webmanifest)$/.test(url.pathname);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Never intercept API calls or anything off-origin.
  if (url.origin !== self.location.origin || url.pathname.endsWith("/analyze") || url.pathname.endsWith("/daily-summary")) return;

  if (isShellRequest(req, url)) {
    // Network-first: always pick up a new deploy when online.
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match("index.html")))
    );
    return;
  }

  // Cache-first for images/icons.
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      if (res && res.status === 200 && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }))
  );
});
