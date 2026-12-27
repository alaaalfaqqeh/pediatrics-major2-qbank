const CACHE_NAME = 'peds-qbank-v5.0.0';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=5.0.0',
  './nelson-embed.css?v=5.0.0',
  './data.js?v=5.0.0',
  './nelson-data.js?v=5.0.0',
  './firebase-config.js?v=5.0.0',
  './nelson-embed.js?v=5.0.0',
  './app.js?v=5.0.0',
  './manifest.webmanifest',
  './icons/icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = event.request.url || '';
  if (url.indexOf(self.location.origin) !== 0) return;
  if (url.indexOf('version.json') !== -1 || url.indexOf('.apk') !== -1 || url.indexOf('pediatrics-qbank-offline.html') !== -1 || url.indexOf('firebase-applet-config.json') !== -1) {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((c) => c || caches.match('./index.html')))
  );
});
