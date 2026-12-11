// 通信が切れていてもアプリを開けるように、画面のファイルを端末に置いておく。
const CACHE = 'rsm-v2';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'core.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // 計測の通信には手を出さない
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // 置いてあるファイルをすぐ返し、つながっていれば裏で新しいものに入れ替える
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      const fresh = fetch(e.request)
        .then((r) => {
          if (r.ok) cache.put(e.request, r.clone());
          return r;
        })
        .catch(() => hit);
      return hit || fresh;
    }),
  );
});
