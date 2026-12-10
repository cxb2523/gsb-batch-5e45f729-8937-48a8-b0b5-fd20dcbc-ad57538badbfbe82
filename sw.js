// 离线可用：联网时总是取最新的，并顺手存一份；断网时用存下的那份。
// 只管本站自己的文件。官方资源包由浏览器直接下载，不经过这里；本地才有的 downloads/ 也不管
const CACHE = 'seer-player-v2', SHELL = ['./', 'app.css', 'unity.js', 'data.js', 'data-moves.js', 'hashes.js', ...['render', 'library', 'poster', 'list', 'preview', 'battle', 'play', 'audio', 'main'].map(n => `js/${n}.js`), 'manifest.webmanifest', 'icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/downloads/')) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || Response.error())));
});
