var CACHE_NAME = 'idea-pool-v8';
var ASSETS = [
  './index.html',
  './favicon.svg',
  './styles/tokens.css',
  './styles/app.css',
  './js/markdown.js',
  './js/dedup.js',
  './js/sync.js',
  './js/store.js',
  './js/ui.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(ASSETS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET' || event.request.url.indexOf('api.github.com') !== -1) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(function () {
      return caches.match(event.request);
    })
  );
});
