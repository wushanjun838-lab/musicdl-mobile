'use strict';
/* 声轨 PWA Service Worker v6：只缓存应用外壳，绝不缓存 /api/。
   静态资源网络优先（新版立即生效，避免新 HTML 配旧 JS/CSS 点击无反应），
   离线时回退缓存。 */
const CACHE = 'shenggui-shell-v10';
const SHELL = [
  '/',
  '/static/style.css?v=10',
  '/static/app.js?v=10',
  '/manifest.webmanifest',
  '/static/icons/icon-192.png',
  '/static/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }
  // 网络优先，成功后更新缓存；失败回退缓存（离线可用）
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return resp;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((cached) => cached || caches.match('/')))
  );
});
