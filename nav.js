'use strict';

/* =========================================================
 * 音声案内
 *  - ルート検索（Valhalla）の「曲がる場所」データから、聞きやすい日本語の案内文を作る
 *  - 現在地がルートのどこにいるかを計算し、曲がる場所の手前で読み上げる
 *  - ルートを外れたら、現在地から探し直す
 *  - 読み上げはブラウザ内蔵の音声（Web Speech API）を使う
 * app.js の後に読み込む（state・map・searchRoute などを使う）
 * ========================================================= */

// 曲がる場所の種類（Valhalla の maneuver type）ごとの言い方
const MANEUVER_PHRASES = {
  4: '目的地です', 5: '目的地は右側です', 6: '目的地は左側です',
  9: '斜め右方向です', 10: '右方向です', 11: '大きく右方向です',
  12: 'Uターンです', 13: 'Uターンです',
  14: '大きく左方向です', 15: '左方向です', 16: '斜め左方向です',
  17: '直進してランプに入ります', 18: '右のランプに入ります', 19: '左のランプに入ります',
  20: '右の出口に進みます', 21: '左の出口に進みます',
  22: '道なりに直進です', 23: '右方向です', 24: '左方向です',
  25: '合流します', 37: '合流します', 38: '合流します',
  26: 'ロータリーに入ります', 27: 'ロータリーを出ます',
  28: 'フェリーに乗ります', 29: 'フェリーを降ります',
};
// 画面の矢印の向き（上が直進。度数で時計回り）。null は目的地の旗
const MANEUVER_ARROWS = {
  4: null, 5: null, 6: null,
  9: 45, 10: 90, 11: 135, 12: 180, 13: 180, 14: -135, 15: -90, 16: -45,
  17: 0, 18: 45, 19: -45, 20: 45, 21: -45, 22: 0, 23: 30, 24: -30,
  25: 0, 37: 0, 38: 0, 26: 0, 27: 0, 28: 0, 29: 0,
};
const PLACE_TYPES = new Set([9, 10, 11, 14, 15, 16, 23, 24]); // 「◯◯交差点を」と言える種類
const DESTINATION_TYPES = new Set([4, 5, 6]);
const HAS_JAPANESE = /[぀-ヿ㐀-鿿]/;

const pickJapanese = (names) => (names || []).find((n) => HAS_JAPANESE.test(n)) || '';

// 例：「半蔵門を右方向です。その先、日比谷通りです」
function buildManeuverText(m) {
  const phrase = MANEUVER_PHRASES[m.type];
  if (!phrase) return null; // 出発・道なりなど、案内しない種類
  if (DESTINATION_TYPES.has(m.type)) return phrase;

  const streets = m.street_names || [];
  // 交差点名・JCT名：高速の分岐は標識の名前、一般道は案内文の先頭（「半蔵門/Hanzomonを…」）から取る
  let place = m.sign?.exit_name_elements?.[0]?.text || '';
  if (!place && PLACE_TYPES.has(m.type)) {
    const head = (m.instruction || '').split('を')[0];
    const first = head.split('/')[0].trim();
    if (head !== m.instruction && HAS_JAPANESE.test(first) && !streets.includes(first) && first !== '分岐') place = first;
  }
  let text = phrase;
  if (place && PLACE_TYPES.has(m.type)) text = `${place}を${phrase}`;
  else if (m.type === 23 || m.type === 24) text = `分岐を${phrase}`;

  const toward = pickJapanese((m.sign?.exit_toward_elements || []).map((e) => e.text));
  const street = pickJapanese(streets);
  if (toward) text += `。${toward}方面です`;
  else if (street && street !== place) text += `。その先、${street}です`;
  return text;
}

// 読み上げ用の距離：「300メートル先」「1.5キロ先」
function spokenDistance(m) {
  if (m >= 1000) {
    const km = m >= 2000 ? Math.round(m / 1000) : Math.round(m / 100) / 10;
    return `${km}キロ先`;
  }
  return `${Math.max(100, Math.round(m / 100) * 100)}メートル先`;
}

const nav = {
  active: false,
  muted: false,
  route: null,
  cum: [], // ルートの各点までの距離（メートル）
  lat0: 0,
  maneuvers: [], // { type, text, at（ルート上の位置 m）, arrow, done: Set }
  progressIdx: 0,
  offCount: 0,
  rerouting: false,
  lastRerouteAt: 0,
  lastSpoken: '',
};

/* ---------- 読み上げ ---------- */

// 「◯◯メートル先、…」。もうすぐそこなら「まもなく、…」
function distancePhrase(m, remain) {
  if (DESTINATION_TYPES.has(m.type) && remain < 120) return 'まもなく目的地です';
  return remain < 120 ? `まもなく、${m.text}` : `${spokenDistance(remain)}、${m.text}`;
}

/* ---------- 声の選び方 ----------
 * スマホに入っている日本語の声から、なるべく人間らしい高音質な声を選ぶ。
 * 利用者が「声を選ぶ」で決めた声があれば、それを使う。 */

const VOICE_KEY = 'bikemap-voice';

// 声の自然さの目安（名前から判断）。大きいほど優先
function voiceScore(v) {
  const n = v.name;
  let score = 0;
  if (/premium|プレミアム/i.test(n)) score += 60; // iPhone のいちばん自然な声
  if (/enhanced|拡張/i.test(n)) score += 50; // iPhone の高音質な声
  if (/natural|neural|online/i.test(n)) score += 55; // Edge・Windows の自然な声
  if (/google/i.test(n)) score += 40; // Android・Chrome の声
  if (/siri/i.test(n)) score += 45;
  if (!v.localService) score += 5; // ネット経由の声は高音質なことが多い
  if (/compact/i.test(n)) score -= 20; // 容量を抑えた低音質の声
  return score;
}

function japaneseVoices() {
  if (!('speechSynthesis' in window)) return [];
  return speechSynthesis.getVoices()
    .filter((v) => v.lang.replace('_', '-').toLowerCase().startsWith('ja'))
    .sort((a, b) => voiceScore(b) - voiceScore(a));
}

function currentVoice() {
  const voices = japaneseVoices();
  const saved = localStorage.getItem(VOICE_KEY);
  return voices.find((v) => v.voiceURI === saved) || voices[0] || null;
}

// queue: true なら、しゃべっている途中の言葉を止めずに後ろに続ける
function speak(text, { queue = false, force = false } = {}) {
  nav.lastSpoken = text;
  if ((nav.muted && !force) || !('speechSynthesis' in window)) return;
  if (!queue) speechSynthesis.cancel(); // 前の案内が残っていたら止めて、最新の案内を優先する
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  const voice = currentVoice();
  if (voice) u.voice = voice;
  // 標準の声は少し速く聞こえるので、ゆっくりめ。高音質な声はそのままの速さ
  u.rate = voice && voiceScore(voice) >= 40 ? 1.0 : 0.95;
  u.pitch = 1.0;
  speechSynthesis.speak(u);
}

/* ---------- 声を選ぶ画面 ---------- */

const SAMPLE_TEXT = '300メートル先、初台を左方向です。その先、山手通りです';

function voiceLabel(v) {
  const s = voiceScore(v);
  if (s >= 40) return '高音質';
  return '標準';
}

function renderVoiceList() {
  const voices = japaneseVoices();
  const current = currentVoice();
  const list = $('voiceList');
  if (!voices.length) {
    list.innerHTML = '<li class="voice-empty">この端末には日本語の声が見つかりませんでした</li>';
  } else {
    list.innerHTML = voices.map((v, i) => `
      <li>
        <button class="voice-item${current && v.voiceURI === current.voiceURI ? ' selected' : ''}" data-i="${i}">
          <span class="voice-name">${escapeHtml(v.name.replace(/ - Japanese \(Japan\)| \(日本語（日本）\)/, ''))}</span>
          <span class="voice-tag ${voiceScore(v) >= 40 ? 'good' : ''}">${voiceLabel(v)}</span>
        </button>
      </li>`).join('');
    list.querySelectorAll('.voice-item').forEach((el) => {
      el.addEventListener('click', () => {
        const v = voices[Number(el.dataset.i)];
        localStorage.setItem(VOICE_KEY, v.voiceURI);
        renderVoiceList();
        speak(SAMPLE_TEXT, { force: true }); // 選んだ声で試しに読み上げる
      });
    });
  }
  // 高音質の声がないときは、追加のしかたを出す
  $('voiceHint').classList.toggle('hidden', voices.some((v) => voiceScore(v) >= 40));
}

function openVoiceSheet() {
  renderVoiceList();
  $('voiceSheet').classList.remove('hidden');
}

/* ---------- ルート上の位置 ---------- */

function prepareRoute(route) {
  nav.route = route;
  nav.lat0 = route.latlngs[0][0];
  const xy = route.latlngs.map(([lat, lng]) => toMeters(lat, lng, nav.lat0));
  nav.xy = xy;
  nav.cum = [0];
  for (let i = 1; i < xy.length; i++) {
    nav.cum.push(nav.cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  }
  nav.maneuvers = route.maneuvers
    .map((m) => ({
      type: m.type,
      text: buildManeuverText(m),
      at: nav.cum[Math.min(m.begin_shape_index, nav.cum.length - 1)],
      arrow: MANEUVER_ARROWS[m.type],
      done: new Set(),
    }))
    .filter((m) => m.text);
  nav.progressIdx = 0;
  nav.offCount = 0;
}

// 現在地に一番近いルート上の点を探す。{ along: 出発からの距離, off: ルートからのずれ }
function locateOnRoute(latlng) {
  const [px, py] = toMeters(latlng.lat, latlng.lng, nav.lat0);
  const { xy, cum } = nav;
  // ふだんは前回の位置の近くだけを探す（逆走や大きな飛びがあれば全体を探す）
  const ranges = [[Math.max(0, nav.progressIdx - 20), Math.min(xy.length - 1, nav.progressIdx + 400)], [0, xy.length - 1]];
  let best = null;
  for (const [from, to] of ranges) {
    for (let i = Math.max(1, from); i <= to; i++) {
      const [ax, ay] = xy[i - 1];
      const [bx, by] = xy[i];
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const off = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (!best || off < best.off) best = { off, idx: i, along: cum[i - 1] + t * Math.sqrt(len2) };
    }
    if (best && best.off < 60) break; // 近くで見つかれば全体は探さない
  }
  return best;
}

/* ---------- 画面 ---------- */

const ARROW_SVG = '<svg viewBox="0 0 48 48"><path d="M24 4 L38 20 H29 V44 H19 V20 H10 Z"/></svg>';
const FLAG_SVG = '<svg viewBox="0 0 48 48"><path d="M12 44 V5 H14 V7 H38 L32 15 L38 23 H14 V44 Z"/></svg>';

function updateBanner(next, remainToNext, remainTotal) {
  if (next) {
    $('navArrow').innerHTML = next.arrow == null ? FLAG_SVG : ARROW_SVG;
    $('navArrow').style.transform = next.arrow == null ? '' : `rotate(${next.arrow}deg)`;
    $('navDist').textContent = formatDistance(Math.max(0, remainToNext));
    $('navText').textContent = next.text.replace(/。/g, ' ');
  }
  const etaMin = nav.route ? Math.round((remainTotal / nav.route.distance) * nav.route.duration / 60) : 0;
  $('navRemain').textContent = `目的地まで ${formatDistance(Math.max(0, remainTotal))}・約${etaMin}分`;
}

/* ---------- 案内の本体 ---------- */

function onNavPosition(latlng, coords) {
  if (!nav.active || !nav.route || nav.rerouting) return;
  const here = locateOnRoute(latlng);
  if (!here) return;

  // ルートを外れたか（GPS の誤差を考えて、3回続けて外れていたら）
  const limit = Math.max(40, (coords?.accuracy || 0) * 1.5);
  nav.offCount = here.off > limit ? nav.offCount + 1 : 0;
  if (nav.offCount >= 3) {
    reroute(latlng);
    return;
  }
  nav.progressIdx = here.idx;

  const total = nav.cum[nav.cum.length - 1];
  const remainTotal = total - here.along;
  const next = nav.maneuvers.find((m) => m.at > here.along + 5);

  // 到着
  if (remainTotal < 25 || !next) {
    speak('目的地に到着しました。案内を終了します');
    stopNav();
    return;
  }

  const remain = next.at - here.along;
  updateBanner(next, remain, remainTotal);

  // 読み上げのタイミング：速いときは早めに
  const speed = coords?.speed || 0; // m/s
  const farAt = speed > 16 ? 1000 : 300; // 時速約60km以上なら1km手前から
  const nearAt = Math.max(50, speed * 5); // 約5秒前
  const dest = DESTINATION_TYPES.has(next.type);

  if (remain <= nearAt && !next.done.has('near')) {
    next.done.add('near').add('far');
    speak(dest ? 'まもなく目的地です' : `まもなく、${next.text}`);
  } else if (remain <= farAt && remain > nearAt + 50 && !next.done.has('far')) {
    next.done.add('far');
    speak(`${spokenDistance(remain)}、${next.text}`);
  }
}

async function reroute(latlng) {
  if (Date.now() - nav.lastRerouteAt < 15000) return; // 再検索しすぎないように
  nav.rerouting = true;
  nav.lastRerouteAt = Date.now();
  nav.offCount = 0;
  speak('ルートを外れました。新しいルートを探します');
  $('navText').textContent = '新しいルートを探しています…';
  await searchRoute({ from: latlng, navigating: true });
  nav.rerouting = false;
}

// 新しいルートが来たとき（案内開始・再検索のあと）
function onNavRoute(route) {
  prepareRoute(route);
  nav.rerouting = false;
  const first = nav.maneuvers[0];
  if (nav.active && first && state.myLatLng) {
    const here = locateOnRoute(state.myLatLng);
    const remain = first.at - (here?.along || 0);
    first.done.add('far');
    if (remain < 120) first.done.add('near');
    speak(distancePhrase(first, remain), { queue: true }); // 「新しいルートを探します」の後に続ける
    updateBanner(first, remain, nav.cum[nav.cum.length - 1] - (here?.along || 0));
  }
}

function startNav() {
  if (!state.lastRoute) return;
  if (!state.myLatLng) {
    toast('現在地が取得できていません。位置情報を許可してください', 4000);
    return;
  }
  nav.active = true;
  document.body.classList.add('navigating');
  $('navBanner').classList.remove('hidden');
  $('routePanel').classList.add('hidden');
  $('routeTabBtn').classList.remove('active');
  startCompass();
  setFollowing(true);
  map.setView(state.myLatLng, Math.max(map.getZoom(), 17));

  prepareRoute(state.lastRoute);
  // iPhone では、ボタンを押したこのタイミングで一度しゃべらせないと、その後の読み上げができない
  speak('案内を開始します');

  const here = locateOnRoute(state.myLatLng);
  if (!here || here.off > 100) {
    // 出発地が現在地と違う（または離れている）ときは、現在地から探し直す
    reroute(state.myLatLng);
    return;
  }
  const first = nav.maneuvers.find((m) => m.at > here.along + 5);
  if (first) {
    const remain = first.at - here.along;
    first.done.add('far');
    if (remain < 120) first.done.add('near');
    speak(distancePhrase(first, remain), { queue: true });
    updateBanner(first, remain, nav.cum[nav.cum.length - 1] - here.along);
  }
}

function stopNav() {
  if (!nav.active) return;
  nav.active = false;
  nav.rerouting = false;
  document.body.classList.remove('navigating');
  $('navBanner').classList.add('hidden');
  if (state.lastRoute) {
    $('routePanel').classList.remove('hidden');
    $('routeTabBtn').classList.add('active');
  }
}

function setMuted(muted) {
  nav.muted = muted;
  if (muted && 'speechSynthesis' in window) speechSynthesis.cancel();
  $('navMuteBtn').classList.toggle('muted', muted);
  $('navMuteBtn').setAttribute('aria-label', muted ? '音声をオンにする' : '音声をオフにする');
}

$('navStartBtn').addEventListener('click', startNav);
$('navEndBtn').addEventListener('click', () => {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  stopNav();
});
$('navMuteBtn').addEventListener('click', () => setMuted(!nav.muted));

navHooks.onPosition = onNavPosition;
navHooks.onRoute = onNavRoute;
navHooks.onRouteError = () => { nav.rerouting = false; };
navHooks.stop = stopNav;

$('voiceBtn').addEventListener('click', openVoiceSheet);
$('voiceSheetClose').addEventListener('click', () => $('voiceSheet').classList.add('hidden'));
$('voiceSheet').addEventListener('click', (e) => { if (e.target.id === 'voiceSheet') $('voiceSheet').classList.add('hidden'); });
$('voiceTestBtn').addEventListener('click', () => speak(SAMPLE_TEXT, { force: true }));

// 声の一覧は後から読み込まれることがあるので、届いたら一覧を作り直す
if ('speechSynthesis' in window) {
  speechSynthesis.getVoices();
  speechSynthesis.addEventListener?.('voiceschanged', () => {
    if (!$('voiceSheet').classList.contains('hidden')) renderVoiceList();
  });
}
