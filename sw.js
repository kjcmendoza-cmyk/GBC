const CACHE_NAME = 'gbc-davao-v45';
const ASSETS = [
  './',
  './index.html',
  './admin.html',
  './styles.css?v=14',
  './gbc-logo.jpg',
  './app.js',
  './admin.js',
  './davao-data.js',
  './firebase-config.js',
  './manifest.json',
  './washed-sand.jpg',
  './gravel.jpg',
  './escombro.jpg',
  './komatsu-pc30.jpg',
  './gcash-qr.png'
];

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
  caches.open(CACHE_NAME).then(cache =>
    Promise.allSettled(
      ASSETS.map(url => cache.add(new Request(url, { cache: 'reload' })))
    )
  )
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