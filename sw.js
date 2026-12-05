// アプリ本体だけをキャッシュし、電波が弱くても画面が開けるようにする。
// 地図タイルや検索結果は常にネットワークから取る。
// 給油所データ（data/fuel/）は一度読んだ地域だけ保存され、電波がなくても表示できる。
const CACHE = 'bike-map-v10';
const APP_FILES = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './nav.js',
  './voice-help.html',
  './manifest.json',
  './data/fuel/index.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js',
  'https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.1.3/leaflet-maplibre-gl.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isAppFile = url.origin === self.location.origin || url.hostname === 'unpkg.com';
  if (!isAppFile) return;

  // ネットワーク優先、失敗したらキャッシュ（更新がすぐ反映されるように）。
  // GitHub Pages はファイルを10分間ブラウザに保存させるので、毎回サーバーに新しい版があるか確かめる
  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      })
      .catch(() => caches.match(req)),
  );
});
