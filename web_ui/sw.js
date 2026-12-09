/* FapTool PWA Service Worker: caches static game media (images/audio/fonts) while always hitting network for saves & APIs */
const MEDIA_CACHE = "faptool-game-media-v1";
const SHELL_CACHE = "faptool-shell-v1";
const STATIC_MEDIA_RE = /\.(png|jpg|jpeg|webp|gif|ogg|m4a|mp3|wav|woff|woff2|ttf|otf|rpgmvp|rpgmvo|ogg_|png_)$/i;

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      cache.addAll(["/icons/icon.svg", "/icons/pwa-192x192.png"]).catch(() => {})
    )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== MEDIA_CACHE && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API calls, saves, auth, pairing links, or mutable game data JSON
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/unlock") ||
    url.pathname.startsWith("/pair") ||
    url.pathname.startsWith("/lan") ||
    url.pathname.startsWith("/play") ||
    url.pathname.includes("/data/") ||
    url.pathname.includes("/save/")
  ) {
    return;
  }

  // Cache-first for heavy static game media assets (huge bandwidth savings on 4G/5G HTTPS)
  if (url.pathname.startsWith("/game/") && STATIC_MEDIA_RE.test(url.pathname)) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.status === 200) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          });
        })
      )
    );
  }
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_PRIVATE_CACHES") {
    event.waitUntil(caches.delete(MEDIA_CACHE).catch(() => {}));
  }
});
