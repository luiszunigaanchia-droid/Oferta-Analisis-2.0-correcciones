'use strict';

const CACHE_PREFIX = 'oferta-correcciones-preanalitica-';
const CACHE_NAME = `${CACHE_PREFIX}v7.6.0`;
const NAVIGATION_TIMEOUT_MS = 3000;
const SCOPE_PATH = new URL(self.registration.scope).pathname;
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/db.js',
  './js/textos-incompletos.js',
  './js/textos-completados.js',
  './js/catalog.js',
  './js/app.js',
  './fonts/atkinson-hyperlegible-next-latin-400-normal.woff2',
  './fonts/atkinson-hyperlegible-next-latin-600-normal.woff2',
  './fonts/atkinson-hyperlegible-next-latin-700-normal.woff2',
  './fonts/ibm-plex-mono-latin-400-normal.woff2',
  './fonts/ibm-plex-mono-latin-600-normal.woff2',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './config/directorio_centros.json',
  './config/unidades_ejecutoras.json',
  './config/estado_clasificacion.json'
];

self.addEventListener('install', (event) => {
  // cache: 'reload' evita instalar copias antiguas guardadas en la caché HTTP.
  event.waitUntil(caches.open(CACHE_NAME).then((cache) =>
    cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return;

  if (request.mode === 'navigate') {
    const indexUrl = new URL('./index.html', self.registration.scope).toString();
    const network = fetch(request).then(async (response) => {
      if (response.ok) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(indexUrl, response.clone());
      }
      return response;
    });
    event.waitUntil(network.catch(() => null));
    event.respondWith((async () => {
      const fromCache = async () => (await caches.match(request)) || (await caches.match(indexUrl));
      // Con señal débil la red puede no responder ni fallar: tras 3 s se usa la copia guardada.
      const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS));
      try {
        const response = await Promise.race([network, timeout]);
        if (response) return response;
        const cached = await fromCache();
        return cached || (await network);
      } catch (_) {
        return (await fromCache()) || Response.error();
      }
    })());
    return;
  }

  // El catálogo vive en IndexedDB; no se duplica en la caché del service worker.
  if (url.pathname.endsWith('/data.json')) return;

  event.respondWith((async () => {
    const cached = await caches.match(request);
    const updatePromise = fetch(request).then(async (response) => {
      if (response.ok && response.type === 'basic') {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(request, response.clone());
      }
      return response;
    }).catch(() => null);

    if (cached) {
      event.waitUntil(updatePromise);
      return cached;
    }
    return (await updatePromise) || new Response('', { status: 504, statusText: 'Offline' });
  })());
});
