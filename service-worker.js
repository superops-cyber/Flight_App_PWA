const CACHE_NAME = 'flightdeck-shell-v36';
const ASSETS = [
  './index.html',
  './manifest.json',
  './flight-http-transport.js',
  './flight-oauth-transport.js',
  './flight-oauth-development.js',
  './flight-package-storage.js',
  './tool-coordinates.js',
  './tool-sync.js',
  './offline-manuals.js',
  './survey-photo-storage.js',
  './inclinometer_hud_standalone.html',
  './material-icons.css',
  './material-icons.ttf',
  'https://cdnjs.cloudflare.com/ajax/libs/materialize/1.0.0/css/materialize.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/materialize/1.0.0/js/materialize.min.js',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS.map(url => new Request(
      new URL(url, self.registration.scope), { cache: 'reload', mode: 'cors' }
    ))))
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME && (key === 'flightdeck-cache-v1' || key.startsWith('flightdeck-shell-'))) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const shellUrl = new URL('./index.html', self.registration.scope);
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope);
  const inclinometerUrl = new URL('./inclinometer_hud_standalone.html', scope);
  if (url.origin === inclinometerUrl.origin && url.pathname === inclinometerUrl.pathname) {
    e.respondWith(caches.open(CACHE_NAME).then(async cache => (await cache.match(inclinometerUrl.href)) || fetch(e.request)));
    return;
  }
  const shellNavigation = e.request.mode === 'navigate' && url.origin === scope.origin &&
    (url.pathname === scope.pathname || url.pathname === shellUrl.pathname);
  if (shellNavigation) {
    e.respondWith(caches.open(CACHE_NAME).then(async cache => (await cache.match(shellUrl.href)) || fetch(e.request)));
    return;
  }
  if (ASSETS.some(asset => new URL(asset, scope).href === url.href)) {
    e.respondWith(caches.open(CACHE_NAME).then(async cache => (await cache.match(e.request)) || fetch(e.request)));
  }
});
