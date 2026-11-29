// Offline shell + cached model files. Bump VER when app files change.
const VER = 'hdw-v7';
const SHELL = ['./', 'index.html', 'app.js', 'sense.js', 'manifest.json', 'icon-180.png', 'icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const cdn = /jsdelivr\.net|tfhub\.dev|storage\.googleapis\.com|kaggle/.test(u.host);
  if (u.origin === location.origin){
    // network first for app files so updates arrive, cache as fallback
    e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(VER).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
  } else if (cdn){
    e.respondWith(caches.match(e.request).then(m => m || fetch(e.request).then(r => { if (r.ok || r.type === 'opaque'){ const c = r.clone(); caches.open(VER).then(x => x.put(e.request, c)); } return r; })));
  }
});
