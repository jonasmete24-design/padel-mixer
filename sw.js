const CACHE_NAME = 'berlinistan-padel-v4';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './icon.png',
  './icon-maskable.png',
  './apple-touch-icon.png',
  './manifest.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Statische CDN-Assets (Tailwind CSS, QRCode.js & Firebase-SDK) per Stale-While-Revalidate cachen
  const isCacheableCdnAsset =
    url.hostname === 'cdn.tailwindcss.com' ||
    (url.hostname === 'cdnjs.cloudflare.com' && url.pathname.includes('qrcode.min.js')) ||
    (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/'));
  if (isCacheableCdnAsset) {
    event.respondWith(
      caches.open(CACHE_NAME).then(cache =>
        cache.match(event.request).then(cached => {
          const networkFetch = fetch(event.request)
            .then(response => {
              if (response && (response.ok || response.type === 'opaque')) {
                cache.put(event.request, response.clone());
              }
              return response;
            })
            .catch(() => cached || Response.error());
          return cached || networkFetch;
        })
      )
    );
    return;
  }

  // Firebase-Requests (Realtime Database, Auth, Storage, SDK & Google APIs) immer live durchlassen
  if (
    url.hostname.includes('firebase') ||
    url.hostname.includes('firebaseio.com') ||
    url.hostname.includes('firebasedatabase.app') ||
    url.hostname.includes('firebasestorage.app') ||
    url.hostname.includes('googleapis.com') ||
    url.pathname.includes('firebase')
  ) {
    return;
  }

  // Sonstige externe Requests nicht abfangen
  if (url.origin !== self.location.origin) return;

  // Großes App-Icon direkt aus dem Cache bedienen (inkl. ?v=2 Query)
  if (url.pathname.endsWith('/icon.png')) {
    event.respondWith(
      caches.match(event.request, { ignoreSearch: true }).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(response => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('./icon.png', copy));
          }
          return response;
        });
      })
    );
    return;
  }

  // App-Shell (index.html, style.css, app.js, manifest.json): Network-First mit Offline-Cache-Fallback
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.ok) {
          const copy = response.clone();
          const cleanUrl = new URL(url.pathname, self.location.origin).href;
          caches.open(CACHE_NAME).then(cache => cache.put(cleanUrl, copy));
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request, { ignoreSearch: true }).then(cached => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return caches.match('./index.html', { ignoreSearch: true });
          }
          return Response.error();
        })
      )
  );
});
