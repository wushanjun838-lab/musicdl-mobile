'use strict';
/* 简约毛玻璃 v26：首页 / 搜索 / 我的 / 播放页。
   只显示后端逐首验证可播的完整版；播不了的从列表移除，不自动切下一首。 */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };
const durText = (t) => {
  const d = String(t.duration || '').trim();
  if (/^\d+:\d{2}/.test(d)) return d.replace(/^0(?=\d:)/, '');
  const n = parseFloat(d); return Number.isFinite(n) && n > 0 ? fmt(n) : '';
};
const trackKey = (t) => (t.song_name || '') + '|' + (t.singers || '');
const loadJSON = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k) || '') ?? fallback; } catch { return fallback; } };

let queue = [], index = -1, current = null, lyrics = [], searchES = null;
let toastTimer = null, lastScreen = 'home', handlingFail = false, recordedToken = '';
let homeTracks = [], searchTracks = [];
let recentTracks = loadJSON('recentTracks', []);
let favTracks = loadJSON('favTracks', []);
let searchHistory = loadJSON('searchHistory', []);
const favs = new Set(loadJSON('favs', []));
for (const t of favTracks) favs.add(trackKey(t));
const replayCache = new Map();

function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}
$('#toast').addEventListener('click', () => { $('#toast').hidden = true; });

const hour = new Date().getHours();
$('#greeting').textContent = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';

function show(id) {
  for (const el of document.querySelectorAll('.screen')) el.classList.toggle('active', el.id === id);
  $('#player').setAttribute('aria-hidden', id === 'player' ? 'false' : 'true');
  $('#mini').hidden = !current || id === 'player';
  $('#tabbar').hidden = id === 'player';
  document.querySelectorAll('#tabbar button').forEach((b) =>
    b.classList.toggle('on', b.dataset.tab === id));
  if (id !== 'player') lastScreen = id;
  if (id === 'mine') renderMine();
}
document.querySelectorAll('#tabbar button').forEach((b) =>
  b.addEventListener('click', () => show(b.dataset.tab)));
$('#goSearch').addEventListener('click', () => { show('search'); setTimeout(() => $('#searchInput').focus(), 60); });
$('#goMine').addEventListener('click', () => show('mine'));
$('#cancelBtn').addEventListener('click', () => { $('#search').classList.remove('searching'); show('home'); });
$('#moreBtn').addEventListener('click', () => {
  show('search'); $('#searchInput').value = '热门歌曲'; syncClear();
  runSearch('热门歌曲', 'search');
});
$('#closePlayer').addEventListener('click', () => show(lastScreen));

/* ---------- 搜索：热搜 / 历史 / 联想 ---------- */
const HOT = ['周杰伦', '林俊杰', '薛之谦', '邓紫棋', '陈奕迅', 'Beyond',
             '起风了', '孤勇者', '民谣', '经典老歌', '抖音热歌', '粤语'];
$('#hotChips').innerHTML = HOT.map((w) => `<button type="button">${esc(w)}</button>`).join('');
function doSearch(q) {
  q = String(q || '').trim(); if (!q) return;
  $('#searchInput').value = q; syncClear();
  suggestSeq++;
  $('#suggestBox').hidden = true;
  $('#search').classList.add('searching');
  searchHistory = [q, ...searchHistory.filter((w) => w !== q)].slice(0, 10);
  localStorage.setItem('searchHistory', JSON.stringify(searchHistory));
  renderHistory();
  runSearch(q, 'search');
}
$('#hotChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (b) doSearch(b.textContent);
});
function renderHistory() {
  $('#historyBox').hidden = !searchHistory.length;
  $('#historyChips').innerHTML = searchHistory.map((w) =>
    `<button type="button">${esc(w)}</button>`).join('');
}
$('#historyChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (b) doSearch(b.textContent);
});
$('#clearHistory').addEventListener('click', () => {
  searchHistory = []; localStorage.removeItem('searchHistory'); renderHistory();
});
renderHistory();

const input = $('#searchInput');
function syncClear() { input.closest('.search-pill').classList.toggle('has-text', !!input.value); }
let suggestTimer = null, suggestSeq = 0;
input.addEventListener('input', () => {
  syncClear();
  clearTimeout(suggestTimer);
  const q = input.value.trim();
  if (!q) { $('#suggestBox').hidden = true; return; }
  suggestTimer = setTimeout(async () => {
    const seq = ++suggestSeq;
    try {
      const r = await fetch('/api/suggest?q=' + encodeURIComponent(q));
      const d = await r.json();
      if (seq !== suggestSeq || input.value.trim() !== q) return;
      const list = (d.suggestions || []).filter((w) => w !== q);
      $('#suggestBox').hidden = !list.length;
      $('#suggestList').innerHTML = list.map((w) =>
        `<button type="button"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span>${esc(w)}</span></button>`).join('');
    } catch { /* 联想失败不打扰 */ }
  }, 300);
});
$('#suggestList').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (b) doSearch(b.textContent.trim());
});
$('#clearBtn').addEventListener('click', () => {
  input.value = ''; syncClear(); $('#suggestBox').hidden = true;
  $('#search').classList.remove('searching'); input.focus();
});
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault(); input.blur(); doSearch(input.value);
});

/* ---------- 列表渲染 ---------- */
function coverSrc(t) {
  return '/api/cover/' + encodeURIComponent(t.token);
}
function rowHTML(t, i) {
  const playing = current && trackKey(current) === trackKey(t);
  return `<button type="button" class="row${playing ? ' playing' : ''}" data-i="${i}">
    <img class="cover" src="${esc(coverSrc(t))}" data-fb="${esc(t.cover_url || '')}" alt="" loading="lazy"
      onerror="if(this.dataset.fb&&this.src!==this.dataset.fb)this.src=this.dataset.fb;else this.style.opacity=0">
    <span class="meta"><span class="name">${esc(t.song_name)}</span>
    <span class="sub">${esc(t.singers)}${t.album && t.album !== 'NULL' ? ' · ' + esc(t.album) : ''}</span></span>
    <span class="dur">${esc(durText(t))}</span>
    <span class="row-play"><svg viewBox="0 0 24 24">${playing && !audio.paused
      ? '<path class="fill" d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/>'
      : '<path class="fill" d="M8 5v14l11-7z"/>'}</svg></span>
    <span class="row-bar"><i></i></span></button>`;
}
function bindRows(el, tracks) {
  el.querySelectorAll('.row:not([data-bound])').forEach((row) => {
    row.dataset.bound = '1';
    row.addEventListener('click', () => {
      const i = Number(row.dataset.i);
      if (current && tracks[i] && trackKey(tracks[i]) === trackKey(current)
          && !audio.paused) { show('player'); return; }
      if (current && tracks[i] && trackKey(tracks[i]) === trackKey(current)
          && audio.src) { togglePlay(); return; }
      queue = tracks; playAt(i, row);
    });
  });
}
function renderList(el, tracks) {
  el.innerHTML = tracks.map(rowHTML).join('');
  bindRows(el, tracks);
  updateProgressUI();
}
function skeleton(el) { el.innerHTML = '<div class="skel"></div>'.repeat(5); }

function renderMine() {
  const recent = recentTracks.map((t) => ({ ...t, library: true }));
  const fav = favTracks.map((t) => ({ ...t, library: true }));
  renderList($('#recentList'), recent);
  renderList($('#favList'), fav);
  $('#recentEmpty').hidden = !!recent.length;
  $('#favEmpty').hidden = !!fav.length;
  $('#favCount').textContent = fav.length ? '共 ' + fav.length + ' 首' : '';
  // 队列引用与渲染数组一致，点播/移除都作用在同一份数据上
  $('#recentList')._tracks = recent;
  $('#favList')._tracks = fav;
}
$('#clearRecent').addEventListener('click', () => {
  recentTracks = []; localStorage.removeItem('recentTracks'); renderMine();
  toast('最近播放已清空');
});

/* ---------- 搜索流：只收验证可播，流式追加不重排 ---------- */
const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg' };
function browserCanPlay(t) {
  const mime = MIME[(t.ext || '').toLowerCase()];
  return !mime || !!audio.canPlayType(mime);
}
async function ensureAuth() {
  try {
    const res = await fetch('/api/sources');
    if (res.status === 401) { $('#login').hidden = false; return false; }
  } catch { /* 网络问题交给搜索报错 */ }
  return true;
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('#loginPassword').value }) });
  if (res.ok) { $('#login').hidden = true; loadHome(); }
  else $('#loginError').textContent = '密码不对，再试一次';
});

function runSearch(q, which) {
  if (searchES) searchES.close();
  const isHome = which === 'home';
  const listEl = isHome ? $('#homeList') : $('#searchList');
  const statusEl = isHome ? $('#homeStatus') : $('#searchStatus');
  const countEl = isHome ? null : $('#resultCount');
  let tracks = [];
  if (isHome) homeTracks = tracks; else searchTracks = tracks;
  skeleton(listEl);
  if (countEl) countEl.textContent = '';
  statusEl.textContent = '正在找可播的歌曲…';
  const seen = new Set();
  let pending = [], timer = null, done = false, started = false;
  const flush = () => {
    timer = null;
    if (!pending.length) return;
    if (!started) { listEl.innerHTML = ''; started = true; }
    const base = tracks.length;
    tracks.push(...pending);
    listEl.insertAdjacentHTML('beforeend',
      pending.map((t, j) => rowHTML(t, base + j)).join(''));
    pending = [];
    bindRows(listEl, tracks);
    if (countEl) countEl.textContent = '共 ' + tracks.length + ' 首可播';
    statusEl.textContent = done ? '' : '已找到 ' + tracks.length + ' 首，继续找…';
    updateProgressUI();
  };
  const es = new EventSource('/api/search?q=' + encodeURIComponent(q));
  searchES = es;
  es.addEventListener('result', (ev) => {
    try {
      const t = JSON.parse(ev.data);
      if (!t.playable || t.lazy) return;          // 未验证绝不上屏
      if (!browserCanPlay(t)) return;             // 本机浏览器解不了的不显示
      const key = trackKey(t);
      if (seen.has(t.token) || seen.has(key)) return;
      seen.add(t.token); seen.add(key);
      pending.push(t);
      if (!started && pending.length >= 3) flush();
      else if (!timer) timer = setTimeout(flush, 600);
    } catch { /* 忽略坏数据 */ }
  });
  const finish = () => {
    if (done) return; done = true; es.close();
    if (searchES === es) searchES = null;
    flush();
    if (tracks.length) {
      statusEl.textContent = '';
      if (countEl) countEl.textContent = '共 ' + tracks.length + ' 首可播';
    } else {
      listEl.innerHTML = '';
      statusEl.textContent = '没有找到可播的歌曲，换个关键词试试';
    }
  };
  es.addEventListener('done', finish);
  es.onerror = () => { if (tracks.length || pending.length) finish(); };
  setTimeout(finish, 100000);
}
async function loadHome() {
  if (!(await ensureAuth())) return;
  runSearch('热门歌曲', 'home');
}

/* ---------- 播放 ---------- */
async function resolveLibraryTrack(t, row) {
  const key = trackKey(t);
  if (replayCache.has(key)) return replayCache.get(key);
  if (row) row.classList.add('loading');
  toast('正在为你找可播版本…');
  try {
    const r = await fetch('/api/replay', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ song_name: t.song_name, singers: t.singers }) });
    const d = await r.json();
    if (!r.ok || !d.track) throw new Error('replay');
    replayCache.set(key, d.track);
    return d.track;
  } finally {
    if (row) row.classList.remove('loading');
  }
}
async function playAt(i, row) {
  if (i < 0 || i >= queue.length) return;
  /* 已有足够歌曲时停掉后台搜索验证，把带宽和解析并发让给播放，
     避免边验证边播导致点开转圈。 */
  if (searchES && queue.length >= 20) {
    searchES.close(); searchES = null;
    $('#homeStatus').textContent = '';
    $('#searchStatus').textContent = '';
  }
  index = i;
  let t = queue[i];
  try {
    if (t.library) {
      t = await resolveLibraryTrack(t, row);
      queue[i] = t;
    }
    current = t;
    recordedToken = '';
    updateNowPlaying();
    show('player');
    if (current.lazy) {
      const r = await fetch('/api/resolve/' + encodeURIComponent(current.token),
                            { method: 'POST' });
      if (!r.ok) throw new Error('resolve');
      const d = await r.json();
      if (d.track) { current = d.track; queue[i] = current; updateNowPlaying(); }
    }
    audio.src = '/api/stream/' + encodeURIComponent(current.token);
    await audio.play();
  } catch (err) {
    if (err && err.name === 'AbortError') return;  // 被新播放打断，不算失败
    failCurrent();
  }
  if (current) loadLyric(current);
  refreshPlayingRows();
}
function failCurrent() {
  /* 播不了就从列表移除并如实提示，绝不自动切下一首掩盖。 */
  if (handlingFail || !current) return;
  handlingFail = true;
  const badKey = trackKey(current);
  for (const arr of [queue, homeTracks, searchTracks]) {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (trackKey(arr[i]) === badKey) arr.splice(i, 1);
    }
  }
  renderList($('#homeList'), homeTracks);
  renderList($('#searchList'), searchTracks);
  current = null; index = -1;
  audio.removeAttribute('src'); audio.load();
  $('#mini').hidden = true;
  show(lastScreen);
  toast('这首播不了，已从列表移除');
  setTimeout(() => { handlingFail = false; }, 500);
}
function refreshPlayingRows() {
  document.querySelectorAll('.row').forEach((row) => {
    const list = row.closest('.list');
    const tracks = list.id === 'homeList' ? homeTracks
      : list.id === 'searchList' ? searchTracks
      : list._tracks || [];
    const t = tracks[Number(row.dataset.i)];
    row.classList.toggle('playing', !!(current && t && trackKey(t) === trackKey(current)));
  });
  updatePlayIcons();
}
function updateNowPlaying() {
  if (!current) return;
  $('#playerName').textContent = current.song_name;
  $('#playerArtist').textContent = current.singers;
  const img = $('#playerCover');
  img.style.opacity = 1;
  img.onerror = () => {
    if (current.cover_url && img.src !== current.cover_url) img.src = current.cover_url;
    else img.style.opacity = 0;
  };
  img.src = coverSrc(current);
  $('#miniName').textContent = current.song_name;
  $('#miniArtist').textContent = current.singers;
  const mc = $('#miniCover');
  mc.style.opacity = 1;
  mc.onerror = () => { mc.style.opacity = 0; };
  mc.src = coverSrc(current);
  $('#lyricLine').textContent = '';
  updateFav();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: current.song_name,
      artist: current.singers, album: current.album || '',
      artwork: [{ src: coverSrc(current), sizes: '512x512' }] });
  }
}
async function loadLyric(t) {
  lyrics = [];
  try {
    const r = await fetch('/api/lyric/' + encodeURIComponent(t.token));
    const d = await r.json();
    for (const line of String(d.lyric || '').split('\n')) {
      const m = line.match(/\[(\d+):(\d+(?:\.\d+)?)\](.*)/);
      if (m && m[3].trim()) lyrics.push({ time: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() });
    }
    lyrics.sort((a, b) => a.time - b.time);
  } catch { /* 无歌词不打扰 */ }
}
function togglePlay() {
  if (!current) return;
  if (audio.paused) audio.play().catch(() => failCurrent());
  else audio.pause();
}
$('#playBtn').addEventListener('click', togglePlay);
$('#prevBtn').addEventListener('click', () =>
  playAt(index - 1 < 0 ? queue.length - 1 : index - 1));
$('#nextBtn').addEventListener('click', () => playAt((index + 1) % queue.length));
$('#mini').addEventListener('click', (e) => {
  if (e.target.closest('#miniPlay')) { togglePlay(); return; }
  show('player');
});
function updateFav() {
  const key = current ? trackKey(current) : '';
  $('#favBtn').classList.toggle('on', favs.has(key));
}
$('#favBtn').addEventListener('click', () => {
  if (!current) return;
  const key = trackKey(current);
  if (favs.has(key)) {
    favs.delete(key);
    favTracks = favTracks.filter((t) => trackKey(t) !== key);
    toast('已取消收藏');
  } else {
    favs.add(key);
    favTracks = [{ ...current, library: undefined },
                 ...favTracks.filter((t) => trackKey(t) !== key)];
    toast('已收藏');
  }
  localStorage.setItem('favs', JSON.stringify([...favs]));
  localStorage.setItem('favTracks', JSON.stringify(favTracks.slice(0, 100)));
  updateFav();
});
const ICON_PLAY = '<path class="fill" d="M8 5v14l11-7z"/>';
const ICON_PAUSE = '<path class="fill" d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/>';
function updatePlayIcons() {
  const icon = audio.paused ? ICON_PLAY : ICON_PAUSE;
  $('#playIcon').innerHTML = icon;
  $('#miniIcon').innerHTML = icon;
  document.querySelectorAll('.row.playing .row-play svg').forEach((s) => { s.innerHTML = icon; });
}
function updateProgressUI() {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  const p = d ? c / d : 0;
  const bar = $('#progress');
  bar.value = Math.round(p * 1000);
  bar.style.setProperty('--p', (p * 100) + '%');
  $('#curTime').textContent = fmt(c);
  $('#durTime').textContent = fmt(d);
  $('#miniProgress').style.width = (p * 100) + '%';
  document.querySelectorAll('.row.playing .row-bar i').forEach((i) => { i.style.width = (p * 100) + '%'; });
  if (lyrics.length) {
    let line = '';
    for (const l of lyrics) { if (l.time <= c) line = l.text; else break; }
    if (line) $('#lyricLine').textContent = line;
  }
}
audio.addEventListener('play', updatePlayIcons);
audio.addEventListener('pause', updatePlayIcons);
audio.addEventListener('timeupdate', updateProgressUI);
audio.addEventListener('loadedmetadata', updateProgressUI);
audio.addEventListener('ended', () => { if (queue.length > 1) playAt((index + 1) % queue.length); });
audio.addEventListener('playing', () => {
  updatePlayIcons();
  /* 真正播起来才记最近播放 */
  if (current && recordedToken !== current.token) {
    recordedToken = current.token;
    const key = trackKey(current);
    recentTracks = [{ ...current, library: undefined, played_at: Date.now() },
                    ...recentTracks.filter((t) => trackKey(t) !== key)].slice(0, 50);
    localStorage.setItem('recentTracks', JSON.stringify(recentTracks));
  }
});
audio.addEventListener('error', () => {
  if (!current || !audio.src) return;
  failCurrent();
});
$('#progress').addEventListener('input', (e) => {
  if (audio.duration) audio.currentTime = (Number(e.target.value) / 1000) * audio.duration;
});
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  navigator.mediaSession.setActionHandler('previoustrack', () => $('#prevBtn').click());
  navigator.mediaSession.setActionHandler('nexttrack', () => $('#nextBtn').click());
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
loadHome();
