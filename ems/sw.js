/* =====================================================================
   구급 문진 · 관제 시연 — Service Worker
   - 전략: Network-first (온라인이면 항상 서버 최신본, 실패하면 캐시)
   - 배포 직후 새 버전이 바로 반영되도록 install 에서 skipWaiting,
     activate 에서 clients.claim + 옛 캐시 삭제
   - Supabase Realtime / 외부 도메인 요청은 절대 개입하지 않음
   ===================================================================== */
'use strict';

var VERSION = 'ems-pwa-v14';
var CACHE = 'ems-demo-' + VERSION;
var OFFLINE_HTML = 'index.html';

/* 첫 설치 시 미리 받아둘 파일 (실패해도 설치는 계속) */
var CORE = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './config.js',
  './pre-ktas-data.json',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-64.png',
  './vendor/supabase.js',
  './vendor/qrcode.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil((async function () {
    var cache = await caches.open(CACHE);
    await Promise.all(CORE.map(function (url) {
      // cache: 'reload' — HTTP 캐시에 남은 옛 사본 대신 서버에서 받아온다
      return cache.add(new Request(url, { cache: 'reload' })).catch(function () { /* 건너뜀 */ });
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    var keys = await caches.keys();
    await Promise.all(keys.map(function (k) {
      return (k.indexOf('ems-demo-') === 0 && k !== CACHE) ? caches.delete(k) : Promise.resolve(false);
    }));
    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.disable(); } catch (e) { /* 무시 */ }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;                     // POST 등은 그대로 통과

  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;      // Supabase·CDN 등 외부 통신은 손대지 않음
  if (url.pathname.slice(-6) === '/sw.js') return;      // SW 스크립트 자체는 캐시 제외

  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  var cache = await caches.open(CACHE);
  try {
    var res = await fetch(req, { cache: 'no-cache' });
    if (res && res.ok && res.type === 'basic') {
      cache.put(req, res.clone()).catch(function () { /* 저장 실패 무시 */ });
    }
    return res;
  } catch (err) {
    // 오프라인: 같은 경로의 캐시본(쿼리 무시) → 없으면 index.html
    var hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      var idx = await cache.match(OFFLINE_HTML);
      if (idx) return idx;
    }
    return new Response('오프라인 상태이고 저장된 사본이 없습니다.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

/* 페이지에서 즉시 업데이트를 요청할 때 */
self.addEventListener('message', function (event) {
  var data = event.data || {};
  if (data === 'SKIP_WAITING' || data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (data.type === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'VERSION', version: VERSION });
  }
});
