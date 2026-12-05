'use strict';

/* =========================================================
 * バイクマップ（試作品）
 *  - 地図: Leaflet + OpenStreetMap
 *  - 場所検索: Nominatim
 *  - ルート検索: Valhalla（バイク用設定。高速・有料道路の回避に対応）
 *  - 給油所: アプリに同梱したデータ（OpenStreetMap の amenity=fuel を tools/update_fuel.py で取り出したもの）
 * ========================================================= */

const CONFIG = {
  defaultCenter: [35.681236, 139.767125], // 東京駅
  defaultZoom: 13,
  valhallaUrl: 'https://valhalla1.openstreetmap.de',
  nominatimUrl: 'https://nominatim.openstreetmap.org',
  fuelMinZoom: 12, // ルートがないとき、これより広い範囲では給油所を探さない（重くなるため）
  fuelRouteDistanceM: 300, // ルートからこの距離以内の給油所だけ出す
  fuelMaxNoRoute: 20, // ルートがないときに出す最大件数
};

const $ = (id) => document.getElementById(id);

const state = {
  myLatLng: null,
  following: false,
  from: null, // { latlng, label }
  to: null,
  activeInput: null,
  fuelVisible: false,
  theme: 'day',
  appliedStyle: 'day', // 地図に今読み込まれているスタイル
  lastRoute: null,
};

/* ---------------- 地図 ---------------- */

const isTouch = window.matchMedia('(pointer: coarse)').matches;

const map = L.map('map', { zoomControl: false, zoomSnap: 0.25 })
  .setView(CONFIG.defaultCenter, CONFIG.defaultZoom);

// スマホは指でピンチ拡大できるので、ボタンはPCのときだけ出す（画面をすっきりさせる）
if (!isTouch) L.control.zoom({ position: 'bottomleft' }).addTo(map);

/* ---------------- 地図の見た目（昼／夜） ----------------
 * 走行中に見やすいよう、色の少ないシンプルな地図（OpenFreeMap）を使い、
 * さらに建物・歩道・空港などの細かい情報を消す。
 * 地図は白黒寄り、ルート線だけを強い色で太く描いて、道筋が一目で分かるようにする。 */
const THEMES = {
  day: {
    style: 'https://tiles.openfreemap.org/styles/positron',
    // 淡いグレーの地図に、濃い青の太線＋白フチ＋黒い外フチ
    route: { outer: '#0b1a33', casing: '#ffffff', main: '#0057ff' },
  },
  night: {
    style: 'https://tiles.openfreemap.org/styles/dark',
    // 黒い地図に、明るい黄色の太線＋黒フチ
    route: { outer: '#000000', casing: '#000000', main: '#ffd60a' },
  },
};

// 走行中には要らない情報（建物・歩道・空港・桟橋・一方通行の矢印・地名以外の細かい文字）
const HIDDEN_LAYERS = /building|path|aeroway|pier|oneway|landcover|landuse|poi|housenumber|railway_service|railway_minor|boundary_3/;

// 夜の地図の道路色。元のままだと黒に沈むので、道の格に応じて明るさを付ける
const NIGHT_ROAD_COLORS = [
  [/motorway.*casing|major.*casing/, '#000000'],
  [/motorway/, '#8a8a8a'],
  [/major/, '#555555'],
  [/minor/, '#262626'],
];

// 高速道路の色。ルート線（昼は青・夜は黄色）より目立たず、灰色の道路とははっきり区別できる緑
const MOTORWAY_COLORS = {
  day: { main: '#3aa57a', casing: '#1f6e50' },
  night: { main: '#2b8a62', casing: '#000000' },
};

function simplifyStyle(gl, theme) {
  gl.getStyle().layers.forEach((layer) => {
    // 地名は日本語だけにして文字を減らす（英語との2段表示をやめる）
    if (layer.type === 'symbol' && layer.layout?.['text-field']) {
      gl.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:ja'], ['get', 'name']]);
    }
    if (HIDDEN_LAYERS.test(layer.id)) {
      gl.setLayoutProperty(layer.id, 'visibility', 'none');
      return;
    }
    if (theme === 'night' && layer.type === 'line' && /^highway_/.test(layer.id)) {
      const hit = NIGHT_ROAD_COLORS.find(([re]) => re.test(layer.id));
      if (hit) gl.setPaintProperty(layer.id, 'line-color', hit[1]);
    }
    // 高速道路は緑系で色分けする（日本の道路地図でなじみのある色）
    if (layer.type === 'line' && /motorway/.test(layer.id)) {
      const c = MOTORWAY_COLORS[theme];
      gl.setPaintProperty(layer.id, 'line-color', /casing/.test(layer.id) ? c.casing : c.main);
    }
  });
}

const baseLayer = L.maplibreGL({
  style: THEMES.day.style,
  attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
}).addTo(map);
const glMap = baseLayer.getMaplibreMap();
glMap.on('style.load', () => simplifyStyle(glMap, state.theme));
if (glMap.isStyleLoaded()) simplifyStyle(glMap, state.theme);

const routeLayer = L.layerGroup().addTo(map);
const fuelLayer = L.layerGroup().addTo(map);
let meMarker = null;
let accuracyCircle = null;
let fromMarker = null;
let toMarker = null;

const pinIcon = (type) => L.divIcon({
  className: '',
  html: `<div class="pin ${type}"></div>`,
  iconSize: [30, 30],
  iconAnchor: [15, 30],
  popupAnchor: [0, -28],
});

/* ---------------- ユーティリティ ---------------- */

let toastTimer = null;
function toast(message, ms = 2500) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function formatDistance(m) {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

function formatDuration(sec) {
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分`;
  return `${Math.floor(min / 60)} 時間 ${min % 60} 分`;
}

function latLngLabel(latlng) {
  return `${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)}`;
}

/* ---------------- 現在地（バイクのマーク） ----------------
 * 真上から見たバイクと、ヘッドライトの光で「向いている方向」を示す。
 * 向きは、走っているときは GPS の進行方向、止まっているときはスマホのコンパスを使う。 */

const BIKE_SVG = `
<svg class="bike-svg" viewBox="0 0 96 96" aria-hidden="true">
  <defs>
    <linearGradient id="beamGrad" x1="0" y1="1" x2="0" y2="0">
      <stop offset="0" stop-color="#ffd60a" stop-opacity="0.95"/>
      <stop offset="1" stop-color="#ffd60a" stop-opacity="0.25"/>
    </linearGradient>
  </defs>
  <!-- ヘッドライトの光と、その先の矢印（向きが分かるときだけ出す） -->
  <g class="bike-beam">
    <path d="M37 38 L20 6 Q48 -2 76 6 L59 38 Z" fill="url(#beamGrad)" stroke="#b58900" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M48 -10 L60 8 L48 3 L36 8 Z" fill="#ff7a1a" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>
  </g>
  <!-- 土台の円（どんな地図の上でも目立つように白フチ） -->
  <circle cx="48" cy="54" r="22" fill="#ff7a1a" stroke="#fff" stroke-width="4"/>
  <!-- 真上から見たバイク（上が前） -->
  <rect x="45" y="30" width="6" height="13" rx="3" fill="#111"/>
  <rect x="45" y="64" width="6" height="14" rx="3" fill="#111"/>
  <rect x="34" y="41" width="28" height="4.5" rx="2.2" fill="#111"/>
  <circle cx="34" cy="43.2" r="3" fill="#fff"/>
  <circle cx="62" cy="43.2" r="3" fill="#fff"/>
  <ellipse cx="48" cy="51" rx="7.5" ry="8" fill="#111"/>
  <rect x="43.5" y="56" width="9" height="11" rx="4" fill="#2a2a2a"/>
  <!-- ライダーのヘルメット -->
  <circle cx="48" cy="56" r="6.5" fill="#fff" stroke="#111" stroke-width="2"/>
  <path d="M43.2 53.5 Q48 50.5 52.8 53.5" stroke="#ff7a1a" stroke-width="2.4" fill="none" stroke-linecap="round"/>
</svg>`;

const bikeIcon = L.divIcon({
  className: 'bike-marker',
  html: `<div class="bike-rot">${BIKE_SVG}</div>`,
  iconSize: [96, 96],
  iconAnchor: [48, 54], // 土台の円の中心が現在地
});

const heading = {
  value: null, // 北を0度とした時計回りの角度
  shown: 0, // 画面上の回転角（359°→1°で逆回りしないよう、連続した値で持つ）
  gpsAt: 0, // 最後に GPS の進行方向を使った時刻
};

function setHeading(deg, source) {
  if (deg == null || Number.isNaN(deg)) return;
  // 走行中は GPS の進行方向を優先し、その間はコンパスの値を無視する
  if (source === 'compass' && Date.now() - heading.gpsAt < 3000) return;
  if (source === 'gps') heading.gpsAt = Date.now();
  heading.value = ((deg % 360) + 360) % 360;
  const diff = ((heading.value - heading.shown) % 360 + 540) % 360 - 180;
  heading.shown += diff;
  updateBikeMarker();
}

function updateBikeMarker() {
  const el = meMarker?.getElement();
  if (!el) return;
  el.classList.toggle('has-heading', heading.value != null);
  el.classList.toggle('following', state.following);
  el.querySelector('.bike-rot').style.transform = `rotate(${heading.shown}deg)`;
}

// コンパス（止まっているときの向き）
let compassStarted = false;
function onOrientation(e) {
  let deg = null;
  if (typeof e.webkitCompassHeading === 'number') {
    deg = e.webkitCompassHeading; // iPhone
  } else if (e.absolute && typeof e.alpha === 'number') {
    deg = 360 - e.alpha; // Android
  }
  if (deg == null) return;
  const screenAngle = screen.orientation?.angle ?? window.orientation ?? 0;
  setHeading(deg + screenAngle, 'compass');
}

async function startCompass() {
  if (compassStarted) return;
  try {
    // iPhone はボタンを押したときに許可を求める必要がある
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      if (await DeviceOrientationEvent.requestPermission() !== 'granted') return;
    }
  } catch { return; }
  compassStarted = true;
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrientation);
  else window.addEventListener('deviceorientation', onOrientation);
}

function updateMyPosition(pos) {
  const latlng = L.latLng(pos.coords.latitude, pos.coords.longitude);
  const firstFix = !state.myLatLng;
  state.myLatLng = latlng;

  // 時速 5km くらい以上で動いているときだけ GPS の進行方向を信じる
  if (pos.coords.speed != null && pos.coords.speed > 1.5 && pos.coords.heading != null) {
    setHeading(pos.coords.heading, 'gps');
  }

  if (!meMarker) {
    meMarker = L.marker(latlng, { icon: bikeIcon, zIndexOffset: 1000, interactive: false }).addTo(map);
    updateBikeMarker();
    accuracyCircle = L.circle(latlng, {
      radius: pos.coords.accuracy,
      color: '#2f8cff', weight: 1, fillOpacity: 0.08,
    }).addTo(map);
  } else {
    meMarker.setLatLng(latlng);
    accuracyCircle.setLatLng(latlng).setRadius(pos.coords.accuracy);
  }

  if (firstFix) map.setView(latlng, 15);
  else if (state.following) map.panTo(latlng);
}

function startWatchingPosition() {
  if (!('geolocation' in navigator)) {
    toast('この端末では現在地を取得できません');
    return;
  }
  navigator.geolocation.watchPosition(updateMyPosition, (err) => {
    const msg = {
      1: '位置情報の利用が許可されていません',
      2: '現在地を取得できませんでした',
      3: '現在地の取得がタイムアウトしました',
    }[err.code] || '現在地を取得できませんでした';
    toast(msg);
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}

$('locateBtn').addEventListener('click', () => {
  if (state.myLatLng) map.setView(state.myLatLng, Math.max(map.getZoom(), 15));
  else toast('現在地を取得中です…');
});

let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch { /* 対応していない端末では何もしない */ }
}
// アプリに戻ってきたとき、追従中なら画面オンを掛け直す
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.following) keepScreenOn(true);
});

function setFollowing(on) {
  state.following = on;
  keepScreenOn(on);
  $('followBtn').classList.toggle('active', on);
  updateBikeMarker();
  if (on && state.myLatLng) map.setView(state.myLatLng, Math.max(map.getZoom(), 16));
}

$('followBtn').addEventListener('click', () => {
  startCompass(); // ボタンを押したこのタイミングでないと、iPhone ではコンパスの許可を求められない
  setFollowing(!state.following);
  toast(state.following ? '現在地に追従します' : '追従をオフにしました');
});

// 手で地図を動かしたら追従を止める
map.on('dragstart', () => { if (state.following) setFollowing(false); });

/* ---------------- 場所検索（Nominatim） ---------------- */

async function searchPlaces(query) {
  const params = new URLSearchParams({
    q: query, format: 'jsonv2', limit: '6', 'accept-language': 'ja', countrycodes: 'jp',
  });
  // 今見ている範囲の近くを優先する
  const b = map.getBounds();
  params.set('viewbox', [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].join(','));
  const res = await fetch(`${CONFIG.nominatimUrl}/search?${params}`);
  if (!res.ok) throw new Error(`検索エラー (${res.status})`);
  return res.json();
}

async function reverseGeocode(latlng) {
  try {
    const params = new URLSearchParams({
      lat: latlng.lat, lon: latlng.lng, format: 'jsonv2', 'accept-language': 'ja', zoom: '17',
    });
    const res = await fetch(`${CONFIG.nominatimUrl}/reverse?${params}`);
    if (!res.ok) return latLngLabel(latlng);
    const data = await res.json();
    return data.name || shortAddress(data.display_name) || latLngLabel(latlng);
  } catch {
    return latLngLabel(latlng);
  }
}

// 「番地, 町, 市, 県, 郵便番号, 日本」のような長い住所を短くする
function shortAddress(displayName) {
  if (!displayName) return '';
  return displayName.split(',').map((s) => s.trim())
    .filter((s) => s !== '日本' && !/^\d{3}-?\d{4}$/.test(s))
    .slice(0, 3).reverse().join(' ');
}

function hideSuggestions() {
  $('suggestions').classList.add('hidden');
  $('suggestions').innerHTML = '';
}

function showSuggestions(results) {
  const list = $('suggestions');
  list.innerHTML = '';
  if (!results.length) {
    list.innerHTML = '<li>見つかりませんでした</li>';
  }
  results.forEach((r) => {
    const li = document.createElement('li');
    const name = r.name || shortAddress(r.display_name);
    li.innerHTML = `${escapeHtml(name)}<small>${escapeHtml(shortAddress(r.display_name))}</small>`;
    li.addEventListener('click', () => {
      const latlng = L.latLng(Number(r.lat), Number(r.lon));
      setPoint(state.activeInput === $('fromInput') ? 'from' : 'to', latlng, name);
      hideSuggestions();
      map.setView(latlng, 15);
    });
    list.appendChild(li);
  });
  list.classList.remove('hidden');
}

const onSearchInput = debounce(async (input) => {
  const q = input.value.trim();
  if (q.length < 2) { hideSuggestions(); return; }
  try {
    showSuggestions(await searchPlaces(q));
  } catch (e) {
    toast(e.message);
  }
}, 600); // Nominatim の利用規約（1秒1回まで）に配慮して間隔を空ける

['fromInput', 'toInput'].forEach((id) => {
  const input = $(id);
  input.addEventListener('focus', () => { state.activeInput = input; });
  input.addEventListener('input', () => {
    // 手で書き換えたら、決まっていた地点は取り消す
    if (id === 'fromInput') state.from = null; else state.to = null;
    onSearchInput(input);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); onSearchInput(input); }
  });
});

/* ---------------- 出発地・目的地 ---------------- */

function setPoint(kind, latlng, label) {
  state[kind] = { latlng, label };
  $(kind === 'from' ? 'fromInput' : 'toInput').value = label;

  const existing = kind === 'from' ? fromMarker : toMarker;
  if (existing) map.removeLayer(existing);
  const marker = L.marker(latlng, { icon: pinIcon(kind === 'from' ? 'start' : 'goal'), draggable: true })
    .addTo(map)
    .bindPopup(escapeHtml(label));
  // ピンをドラッグして位置を調整できる
  marker.on('dragend', async () => {
    const p = marker.getLatLng();
    state[kind] = { latlng: p, label: latLngLabel(p) };
    $(kind === 'from' ? 'fromInput' : 'toInput').value = await reverseGeocode(p);
    state[kind].label = $(kind === 'from' ? 'fromInput' : 'toInput').value;
    if (state.to) searchRoute();
  });
  if (kind === 'from') fromMarker = marker; else toMarker = marker;
}

// 地図を長押し（PCでは右クリック）で目的地にする
map.on('contextmenu', async (e) => {
  openRoutePanel(true);
  setPoint('to', e.latlng, '取得中…');
  const label = await reverseGeocode(e.latlng);
  if (state.to && state.to.latlng.equals(e.latlng)) {
    state.to.label = label;
    $('toInput').value = label;
    toMarker.setPopupContent(escapeHtml(label));
  }
  searchRoute();
});

/* ---------------- ルート検索（Valhalla・バイク用設定） ---------------- */

// Valhalla の経路形状（精度6の encoded polyline）を [lat, lng] の配列に戻す
function decodePolyline(str, precision = 6) {
  const factor = 10 ** precision;
  const coords = [];
  let index = 0, lat = 0, lng = 0;
  while (index < str.length) {
    for (const axis of [0, 1]) {
      let result = 0, shift = 0, byte;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (axis === 0) lat += delta; else lng += delta;
    }
    coords.push([lat / factor, lng / factor]);
  }
  return coords;
}

async function fetchRoute(from, to, avoid) {
  const motorcycle = {};
  // 0 = できるだけ使わない、1 = 積極的に使う
  if (avoid.motorway) motorcycle.use_highways = 0;
  if (avoid.toll) motorcycle.use_tolls = 0;
  const body = {
    locations: [{ lat: from.lat, lon: from.lng }, { lat: to.lat, lon: to.lng }],
    costing: 'motorcycle',
    costing_options: { motorcycle },
    units: 'kilometers',
    directions_type: 'none',
  };
  const res = await fetch(`${CONFIG.valhallaUrl}/route?json=${encodeURIComponent(JSON.stringify(body))}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.trip) {
    if (res.status === 429) throw new Error('ルート検索が混み合っています。少し待ってから試してください');
    if (data.error_code === 442 || data.error_code === 171) throw new Error('この2地点を結ぶルートが見つかりませんでした');
    throw new Error(`ルート検索に失敗しました (${data.error || res.status})`);
  }
  const { trip } = data;
  return {
    distance: trip.summary.length * 1000,
    duration: trip.summary.time,
    hasHighway: trip.summary.has_highway,
    hasToll: trip.summary.has_toll,
    latlngs: trip.legs.flatMap((leg) => decodePolyline(leg.shape)),
  };
}

let routeRequestId = 0;

async function searchRoute() {
  hideSuggestions();
  const from = state.from?.latlng || state.myLatLng;
  const to = state.to?.latlng;

  if (!to) {
    toast($('toInput').value.trim()
      ? '候補の中から目的地を選んでください'
      : '目的地を入力するか、地図を長押ししてください');
    return;
  }
  if (!from) {
    toast('現在地が取得できていません。出発地を入力してください');
    return;
  }

  const avoid = { motorway: $('avoidMotorway').checked, toll: $('avoidToll').checked };

  const myId = ++routeRequestId;
  const btn = $('searchRouteBtn');
  btn.disabled = true;
  btn.textContent = '検索中…';

  try {
    const route = await fetchRoute(from, to, avoid);
    if (myId !== routeRequestId) return; // 古い結果は捨てる
    // 「避ける」は “できるだけ” なので、避けきれなかったときは知らせる
    const notes = [];
    if (avoid.motorway && route.hasHighway) notes.push('高速道路');
    if (avoid.toll && route.hasToll) notes.push('有料道路');
    const note = notes.length ? `※ ${notes.join('・')}を一部通ります（避けられない区間があります）` : '';
    drawRoute(route, note);
  } catch (e) {
    if (myId === routeRequestId) toast(e.message, 4000);
  } finally {
    if (myId === routeRequestId) {
      btn.disabled = false;
      btn.textContent = 'ルート検索';
    }
  }
}

// 3重線（外フチ・内フチ・本線）で、どんな背景でも道筋がはっきり見えるようにする
function paintRouteLine(latlngs) {
  routeLayer.clearLayers();
  const c = THEMES[state.theme].route;
  const opts = { lineJoin: 'round', lineCap: 'round', interactive: false };
  L.polyline(latlngs, { ...opts, color: c.outer, weight: 18, opacity: 0.35 }).addTo(routeLayer);
  L.polyline(latlngs, { ...opts, color: c.casing, weight: 14, opacity: 1 }).addTo(routeLayer);
  return L.polyline(latlngs, { ...opts, color: c.main, weight: 9, opacity: 1 }).addTo(routeLayer);
}

function applyTheme(theme) {
  state.theme = theme;
  if (theme !== state.appliedStyle) {
    glMap.setStyle(THEMES[theme].style, { diff: false }); // diff だと style.load が来ないことがある
    state.appliedStyle = theme;
  }
  document.body.dataset.theme = theme;
  $('themeBtn').setAttribute('aria-label', theme === 'day' ? '夜の表示にする' : '昼の表示にする');
  $('themeBtn').title = $('themeBtn').getAttribute('aria-label');
  localStorage.setItem('bikemap-theme', theme);
  if (state.lastRoute) paintRouteLine(state.lastRoute.latlngs);
}

$('themeBtn').addEventListener('click', () => applyTheme(state.theme === 'day' ? 'night' : 'day'));

function drawRoute(route, note) {
  state.lastRoute = route;
  const line = paintRouteLine(route.latlngs);

  $('routeInfo').innerHTML = `
    <div><span class="label">距離</span><span class="big">${formatDistance(route.distance)}</span></div>
    <div><span class="label">時間（目安）</span><span class="big">${formatDuration(route.duration)}</span></div>
    ${note ? `<div class="note">${escapeHtml(note)}</div>` : ''}`;

  // 入力欄をたたんで地図を広く見せる。キーボードも閉じる
  document.activeElement?.blur();
  setPanelCompact(true);
  requestAnimationFrame(() => {
    // パネルやボタンに隠れない範囲にルート全体を収める（縦向き：下にバー／横向き：右にバー）
    const top = $('routePanel').getBoundingClientRect().bottom + 40;
    const bar = $('bottomBar').getBoundingClientRect();
    const barAtBottom = bar.top > window.innerHeight / 2;
    const bottom = barAtBottom ? window.innerHeight - bar.top + 16 : 24;
    const right = (barAtBottom ? 0 : window.innerWidth - bar.left) + 84;
    map.fitBounds(line.getBounds(), { paddingTopLeft: [40, top], paddingBottomRight: [right, bottom] });
  });
  setFollowing(false);
  if (state.fuelVisible) loadFuelStations({ announce: true });
}

function setPanelCompact(compact) {
  $('routePanel').classList.toggle('compact', compact);
}

function clearRoute() {
  routeLayer.clearLayers();
  state.lastRoute = null;
  if (fromMarker) map.removeLayer(fromMarker);
  if (toMarker) map.removeLayer(toMarker);
  fromMarker = toMarker = null;
  state.from = state.to = null;
  $('fromInput').value = '';
  $('toInput').value = '';
  $('routeInfo').innerHTML = '';
  setPanelCompact(false);
  hideSuggestions();
  if (state.fuelVisible) loadFuelStations();
}

$('searchRouteBtn').addEventListener('click', searchRoute);
$('clearRouteBtn').addEventListener('click', clearRoute);
$('editRouteBtn').addEventListener('click', () => setPanelCompact(false));
$('closeRouteBtn').addEventListener('click', () => { clearRoute(); openRoutePanel(false); });
['avoidMotorway', 'avoidToll'].forEach((id) => {
  $(id).addEventListener('change', () => { if (state.to) searchRoute(); });
});

function openRoutePanel(open) {
  $('routePanel').classList.toggle('hidden', !open);
  // ルートが出ていない状態で開いたら、すぐ目的地を打てるようにする
  if (open && !state.lastRoute && !isTouch) $('toInput').focus();
  $('routeTabBtn').classList.toggle('active', open);
}

$('routeTabBtn').addEventListener('click', () => {
  openRoutePanel($('routePanel').classList.contains('hidden'));
});

/* ---------------- 給油所（アプリに同梱したデータ） ----------------
 * data/fuel/ に、OpenStreetMap から取り出した全国の給油所を
 * 緯度・経度 1 度ごとのファイルに分けて入れてある（tools/update_fuel.py で更新）。
 * 必要な地域のファイルだけを読むので、通信量が少なく、外部サーバーの混雑にも左右されない。 */

const fuelIcon = L.divIcon({
  className: '',
  html: '<div class="fuel-marker">⛽</div>',
  iconSize: [28, 28],
  iconAnchor: [14, 14],
  popupAnchor: [0, -14],
});

const FUEL_DIR = 'data/fuel/';
let fuelIndex = null; // index.json の中身（{ updated, count, tiles }）
const fuelTiles = new Map(); // "35_139" → Promise<[{ lat, lon, name, brand, is24, self }]>
let fuelStations = []; // 今の表示範囲の候補
let fuelLoadId = 0;

async function getFuelIndex() {
  if (!fuelIndex) {
    const res = await fetch(`${FUEL_DIR}index.json`);
    if (!res.ok) throw new Error('給油所データを読み込めませんでした');
    fuelIndex = await res.json();
    fuelIndex.tileSet = new Set(fuelIndex.tiles);
  }
  return fuelIndex;
}

function loadFuelTile(key) {
  if (!fuelTiles.has(key)) {
    const p = fetch(`${FUEL_DIR}${key}.json`)
      .then((res) => {
        if (!res.ok) throw new Error('給油所データを読み込めませんでした');
        return res.json();
      })
      .then((rows) => rows.map(([lat, lon, name, brand, is24, self]) => ({ lat, lon, name, brand, is24, self })))
      .catch((e) => { fuelTiles.delete(key); throw e; }); // 失敗したら次回また読む
    fuelTiles.set(key, p);
  }
  return fuelTiles.get(key);
}

const tileKey = (lat, lon) => `${Math.floor(lat)}_${Math.floor(lon)}`;

// 必要なファイル：ルートがあればルートが通る地域（少し外側も）、なければ今見ている範囲
function neededFuelTiles() {
  const keys = new Set();
  if (state.lastRoute) {
    const m = 0.01; // 約1km。地域の境目の近くを通るときは隣の地域も読む
    state.lastRoute.latlngs.forEach(([lat, lon]) => {
      keys.add(tileKey(lat - m, lon - m)); keys.add(tileKey(lat - m, lon + m));
      keys.add(tileKey(lat + m, lon - m)); keys.add(tileKey(lat + m, lon + m));
    });
  } else {
    const b = map.getBounds();
    for (let lat = Math.floor(b.getSouth()); lat <= Math.floor(b.getNorth()); lat++) {
      for (let lon = Math.floor(b.getWest()); lon <= Math.floor(b.getEast()); lon++) keys.add(`${lat}_${lon}`);
    }
  }
  return [...keys];
}

// 緯度経度を、近い範囲で使える平面のメートル座標に直す
function toMeters(lat, lon, lat0) {
  return [lon * 111320 * Math.cos(lat0 * Math.PI / 180), lat * 110540];
}

// 点からルート（折れ線）までの最短距離（メートル）
function distanceToRoute(lat, lon, routeXY, lat0) {
  const [px, py] = toMeters(lat, lon, lat0);
  let best = Infinity;
  for (let i = 1; i < routeXY.length; i++) {
    const [ax, ay] = routeXY[i - 1];
    const [bx, by] = routeXY[i];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (d < best) best = d;
  }
  return best;
}

// 地図をごちゃごちゃさせないよう、必要な給油所だけに絞る
//  - ルートがあるとき：ルートから CONFIG.fuelRouteDistanceM 以内だけ
//  - ルートがないとき：画面の中心に近い順に CONFIG.fuelMaxNoRoute 件だけ
function pickFuelStations() {
  const route = state.lastRoute;
  if (route) {
    const lat0 = route.latlngs[0][0];
    const bounds = L.latLngBounds(route.latlngs).pad(0.02);
    // 計算を軽くするため、ルートの点を 50m 間隔ぐらいに間引く
    const routeXY = [];
    route.latlngs.forEach(([lat, lng]) => {
      const p = toMeters(lat, lng, lat0);
      const last = routeXY[routeXY.length - 1];
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 50) routeXY.push(p);
    });
    return fuelStations.filter((f) => bounds.contains([f.lat, f.lon])
      && distanceToRoute(f.lat, f.lon, routeXY, lat0) <= CONFIG.fuelRouteDistanceM);
  }
  const center = map.getCenter();
  const view = map.getBounds();
  return fuelStations
    .filter((f) => view.contains([f.lat, f.lon]))
    .map((f) => ({ ...f, d: center.distanceTo([f.lat, f.lon]) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, CONFIG.fuelMaxNoRoute);
}

function renderFuelStations({ announce = false } = {}) {
  fuelLayer.clearLayers();
  if (!state.fuelVisible) return;
  const picked = pickFuelStations();
  picked.forEach(({ lat, lon, name: rawName, brand, is24, self }) => {
    const name = rawName || brand || '給油所';
    const details = [
      brand && brand !== name ? brand : '',
      is24 ? '24時間営業' : '',
      self === 1 ? 'セルフ' : (self === 0 ? 'フルサービス' : ''),
    ].filter(Boolean);
    const popup = document.createElement('div');
    popup.innerHTML = `<b>${escapeHtml(name)}</b>${details.map((d) => `<br>${escapeHtml(d)}`).join('')}
      <button class="popup-btn">ここへ行く</button>`;
    popup.querySelector('button').addEventListener('click', () => {
      map.closePopup();
      openRoutePanel(true);
      setPoint('to', L.latLng(lat, lon), name);
      searchRoute();
    });
    L.marker([lat, lon], { icon: fuelIcon }).bindPopup(popup).addTo(fuelLayer);
  });
  if (announce) {
    if (state.lastRoute) toast(picked.length ? `ルート沿いの給油所 ${picked.length} 件` : 'ルート沿いに給油所が見つかりませんでした');
    else toast(picked.length ? `近くの給油所 ${picked.length} 件` : 'この範囲に給油所は見つかりませんでした');
  }
}

async function loadFuelStations({ announce = false } = {}) {
  if (!state.fuelVisible) return;
  if (!state.lastRoute && map.getZoom() < CONFIG.fuelMinZoom) {
    fuelLayer.clearLayers();
    if (announce) toast('もう少し拡大すると給油所を表示します');
    return;
  }
  const myId = ++fuelLoadId;
  const btn = $('fuelBtn');
  try {
    const index = await getFuelIndex();
    const keys = neededFuelTiles().filter((k) => index.tileSet.has(k)); // 海の上などデータのない地域は読まない
    const pending = keys.some((k) => !fuelTiles.has(k));
    if (pending) btn.querySelector('span').textContent = '読込中…';
    const tiles = await Promise.all(keys.map(loadFuelTile));
    if (myId !== fuelLoadId) return; // もっと新しい読み込みが始まっている
    fuelStations = tiles.flat();
    renderFuelStations({ announce });
  } catch (e) {
    if (myId === fuelLoadId) toast(e.message, 4000);
  } finally {
    if (myId === fuelLoadId) btn.querySelector('span').textContent = '給油所';
  }
}

$('fuelBtn').addEventListener('click', () => {
  state.fuelVisible = !state.fuelVisible;
  $('fuelBtn').classList.toggle('active', state.fuelVisible);
  if (state.fuelVisible) {
    loadFuelStations({ announce: true });
  } else {
    fuelLoadId++; // 読み込み中のものは捨てる
    fuelLayer.clearLayers();
  }
});

map.on('moveend', debounce(loadFuelStations, 800));

/* ---------------- 起動 ---------------- */

// 前回選んだ表示。初回は時刻で決める（6〜18時は昼）
const hour = new Date().getHours();
applyTheme(localStorage.getItem('bikemap-theme') || (hour >= 6 && hour < 18 ? 'day' : 'night'));

startWatchingPosition();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
