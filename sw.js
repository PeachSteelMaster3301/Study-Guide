// 오프라인에서도 열리도록 화면 파일을 보관합니다. 인터넷이 되면 항상 최신 파일을 먼저 받습니다.
// shortcut: 느린 와이파이에서는 네트워크 응답을 끝까지 기다림, 답답하면 시간 제한을 추가할 것.
const CACHE = 'gonghak-note';
const FILES = ['./', './index.html', './style.css', './app.js', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)) }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
