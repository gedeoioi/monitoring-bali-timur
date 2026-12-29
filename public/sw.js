// Service worker PWA: hanya cache aset statis. API, data, dan sesi
// TIDAK pernah di-cache. Nama cache membawa versi aplikasi: setiap
// update, cache lama dihapus saat service worker baru aktif.
const CACHE = 'monitoring-statis-v1.0.9';
const ASSETS = [
  '', 'index.html', 'style.css?v=1.0.9', 'app.js?v=1.0.9',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
  'fonts/inter-400.ttf', 'fonts/inter-700.ttf', 'fonts/poppins-400.woff2', 'fonts/poppins-500.woff2',
  'fonts/poppins-600.woff2', 'fonts/poppins-700.woff2',
  'fonts/poppins-800.woff2',
];
const assetUrls = () => ASSETS.map((a) => new URL(a, self.registration.scope).href);
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(assetUrls())).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const scopePath = new URL(self.registration.scope).pathname;
  const rel = url.pathname.startsWith(scopePath) ? url.pathname.slice(scopePath.length) : url.pathname;
  if (e.request.method !== 'GET' || rel.startsWith('api/')) return;
  // Network-first: halaman dan kode selalu versi terbaru bila server
  // menjawab; cache hanya cadangan saat server tidak terjangkau.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok && assetUrls().includes(url.href)) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: false })));
});
