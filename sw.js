const CACHE_NAME = 'gbc-davao-v43';

// The app cannot run without these; install fails (and retries later) if one is missing.
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css?v=13',
  './app.js',
  './davao-data.js',
  './firebase-config.js'
];

// Nice to have offline; a missing file here never blocks installation.
const OPTIONAL_ASSETS = [
  './admin.html',
  './admin.js',
  './manifest.json',
  './gcash-qr.png',
  './images/washed-sand.jpg',
  './images/crushed-gravel.jpg',
  './images/escombro.jpg',
  './images/komatsu-pc30.jpg'
];

const fresh = url => new Request(url, { cache: 'reload' });

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      await cache.addAll(CORE_ASSETS.map(fresh));
      await Promise.allSettled(OPTIONAL_ASSETS.map(url => cache.add(fresh(url))));
    })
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
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.location.origin)) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
