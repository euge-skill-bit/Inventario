// Service worker: guarda la app en el celular para que abra rápido y sin conexión.
// Al cambiar cualquier archivo de la app, subí este número para que se actualice.
const CACHE = 'almacen-v27';
// El catálogo SEPA va en su propio espacio para que no se borre al actualizar la app.
const CACHE_SEPA = 'almacen-sepa';
// Fotos de las recetas, también aparte para que no se borren al actualizar la app.
const CACHE_FOTOS = 'almacen-fotos';
const ARCHIVOS = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'scanner.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARCHIVOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((claves) => Promise.all(claves.filter((k) => k !== CACHE && k !== CACHE_SEPA && k !== CACHE_FOTOS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Solo archivos propios; los pedidos a la planilla van siempre por la red.
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  // Catálogo SEPA: lo guardado responde al instante (sirve sin conexión) y se renueva por detrás.
  if (url.pathname.includes('/sepa/')) {
    e.respondWith(caches.open(CACHE_SEPA).then(async (c) => {
      const guardado = await c.match(e.request);
      const deRed = fetch(e.request).then((r) => {
        if (r.ok) c.put(e.request, r.clone());
        return r;
      });
      if (guardado) {
        deRed.catch(() => {});
        return guardado;
      }
      return deRed;
    }));
    return;
  }

  // Red primero (para recibir actualizaciones), y si no hay conexión, lo guardado.
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok) {
          const copia = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copia));
        }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
