'use strict';
/* 简约毛玻璃 v25：首页 / 搜索 / 播放页。音乐源走后端默认合并，验证可播才上屏。 */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };
const durText = (t) => {
  const d = String(t.duration || '').trim();
  if (/^\d+:\d{2}/.test(d)) return d.replace(/^0(?=\d:)/, '');
  const n = parseFloat(d); return Number.isFinite(n) && n > 0 ? fmt(n) : '';
};
let queue = [], index = -1, current = null, lyrics = [], searchES = null, toastTimer = null, failChain = 0;
const favs = new Set(JSON.parse(localStorage.getItem('favs') || '[]'));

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
}
$('#goSearch').addEventListener('click', () => { show('search'); setTimeout(() => $('#searchInput').focus(), 60); });
$('#cancelBtn').addEventListener('click', () => show('home'));
$('#moreBtn').addEventListener('click', () => { show('search'); runSearch('热门歌曲', $('#searchList'), $('#searchStatus'), $('#resultCount')); });
$('#closePlayer').addEventListener('click', () => show('home'));

const HOT = ['周杰伦', 'Beyond', '起风了', '薛之谦', '林俊杰', '民谣'];
$('#hotChips').innerHTML = HOT.map((w) => `<button type="button">${esc(w)}</button>`).join('');
$('#hotChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $('#searchInput').value = b.textContent; syncClear();
  runSearch(b.textContent, $('#searchList'), $('#searchStatus'), $('#resultCount'));
});
const input = $('#searchInput');
function syncClear() { input.closest('.search-pill').classList.toggle('has-text', !!input.value); }
input.addEventListener('input', syncClear);
$('#clearBtn').addEventListener('click', () => { input.value = ''; syncClear(); input.focus(); });
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = input.value.trim(); if (!q) return;
  input.blur();
  runSearch(q, $('#searchList'), $('#searchStatus'), $('#resultCount'));
});

function coverSrc(t) { return '/api/cover/' + encodeURIComponent(t.token); }
function rowHTML(t, i) {
  const playing = current && current.token === t.token;
  return `<button type="button" class="row${playing ? ' playing' : ''}" data-i="${i}">
    <img class="cover" src="${coverSrc(t)}" alt="" loading="lazy" onerror="this.style.opacity=0">
    <span class="meta"><span class="name">${esc(t.song_name)}</span>
    <span class="sub">${esc(t.singers)}${t.album && t.album !== 'NULL' ? ' · ' + esc(t.album) : ''}</span></span>
    <span class="dur">${esc(durText(t))}</span>
    <span class="row-play"><svg viewBox="0 0 24 24">${playing && !audio.paused
      ? '<path class="fill" d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/>'
      : '<path class="fill" d="M8 5v14l11-7z"/>'}</svg></span>
    <span class="row-bar"><i></i></span></button>`;
}
function renderList(el, tracks) {
  el.innerHTML = tracks.map(rowHTML).join('');
  el.querySelectorAll('.row').forEach((row) => row.addEventListener('click', () => {
    const i = Number(row.dataset.i);
    if (current && tracks[i].token === current.token) { togglePlay(); return; }
    queue = tracks; playAt(i);
  }));
  updateProgressUI();
}
function skeleton(el) { el.innerHTML = '<div class="skel"></div>'.repeat(5); }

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

function runSearch(q, listEl, statusEl, countEl, cacheKey) {
  if (searchES) searchES.close();
  const cached = cacheKey ? JSON.parse(localStorage.getItem(cacheKey) || 'null') : null;
  let tracks = [], shownCache = false;
  if (cached && cached.length) { tracks = cached; shownCache = true; renderList(listEl, tracks); statusEl.textContent = ''; }
  else skeleton(listEl);
  if (countEl) countEl.textContent = '';
  const es = new EventSource('/api/search?q=' + encodeURIComponent(q));
  searchES = es;
  let fresh = [], timer = null, done = false;
  const flush = () => {
    timer = null;
    if (!fresh.length) return;
    const score = (t) => {
      let v = 0; const ql = q.toLowerCase();
      if ((t.singers || '').toLowerCase().includes(ql)) v += 50;
      if ((t.song_name || '').toLowerCase() === ql) v += 40;
      if (/版|翻唱|口琴|钢琴|伴奏|live/i.test(t.song_name || '')) v -= 35;
      if (durText(t)) v += 10;
      v += ({ '网易云': 30, '酷我': 28, '波点': 26, 'JOOX': 24 }[t.source_label] || 0);
      if (t.ext === 'mp3') v += 25;
      if (t.lossless) v -= 45;
      return v;
    };
    tracks = [...fresh].sort((a, b) => score(b) - score(a));
    renderList(listEl, tracks);
    if (countEl) countEl.textContent = '共 ' + tracks.length + ' 首';
    statusEl.textContent = done ? '' : '正在验证可播…';
  };
  es.addEventListener('result', (ev) => {
    try {
      const t = JSON.parse(ev.data);
      if (fresh.some((x) => x.token === t.token)) return;
      if (/串烧|合集|慢摇|伴奏|钢琴版|游戏带/.test(t.song_name || '')) return;
      fresh.push(t);
      if (fresh.length === 1 || fresh.length === 5) flush();
      else if (!timer) timer = setTimeout(flush, 500);
    } catch { /* 忽略坏数据 */ }
  });
  es.addEventListener('remove', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      fresh = fresh.filter((x) => x.token !== d.token);
      if (!timer) timer = setTimeout(flush, 300);
    } catch { /* 忽略 */ }
  });
  const finish = () => {
    if (done) return; done = true; es.close();
    if (searchES === es) searchES = null;
    flush();
    if (fresh.length) {
      statusEl.textContent = '';
      if (cacheKey) localStorage.setItem(cacheKey, JSON.stringify(fresh.slice(0, 30)));
    } else if (!shownCache) {
      listEl.innerHTML = ''; statusEl.textContent = '没有找到可播的歌曲，换个关键词试试';
    } else statusEl.textContent = '';
  };
  es.addEventListener('done', finish);
  es.onerror = () => { if (fresh.length || shownCache) finish(); };
  setTimeout(finish, 60000);
}
async function loadHome() {
  if (!(await ensureAuth())) return;
  runSearch('热门歌曲', $('#homeList'), $('#homeStatus'), null, 'homeCacheV25c');
}

async function playAt(i) {
  if (i < 0 || i >= queue.length) return;
  index = i; current = queue[i];
  updateNowPlaying();
  show('player');
  try {
    if (current.lazy) {
      const r = await fetch('/api/resolve/' + encodeURIComponent(current.token), { method: 'POST' });
      if (!r.ok) throw new Error('resolve');
      const d = await r.json(); if (d.track) { current = d.track; queue[i] = current; updateNowPlaying(); }
    }
    audio.src = '/api/stream/' + encodeURIComponent(current.token);
    await audio.play();
  } catch { if (++failChain <= 3 && queue.length > 1) { toast('这首播不了，已为你换一首'); playAt((i + 1) % queue.length); } else toast('这首暂时播不了，换一首试试'); }
  loadLyric(current);
  refreshRows();
}
function updateNowPlaying() {
  if (!current) return;
  $('#playerName').textContent = current.song_name;
  $('#playerArtist').textContent = current.singers;
  const img = $('#playerCover');
  img.style.opacity = 1;
  img.onerror = () => { img.style.opacity = 0; };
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
    navigator.mediaSession.metadata = new MediaMetadata({ title: current.song_name, artist: current.singers,
      album: current.album || '', artwork: [{ src: coverSrc(current), sizes: '512x512' }] });
  }
}
function refreshRows() {
  document.querySelectorAll('.list').forEach((el) => {
    const tracks = el.id === 'homeList' ? homeTracks() : null;
    if (tracks) renderList(el, tracks);
  });
}
function homeTracks() {
  const rows = $('#homeList').querySelectorAll('.row');
  return rows.length && queue.length && $('#home').classList.contains('active') ? queue : null;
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
  if (audio.paused) audio.play().catch(() => toast('播放失败，换一首试试'));
  else audio.pause();
}
$('#playBtn').addEventListener('click', togglePlay);
$('#prevBtn').addEventListener('click', () => playAt(index - 1 < 0 ? queue.length - 1 : index - 1));
$('#nextBtn').addEventListener('click', () => playAt((index + 1) % queue.length));
$('#mini').addEventListener('click', (e) => {
  if (e.target.closest('#miniPlay')) { togglePlay(); return; }
  show('player');
});
function updateFav() {
  const key = current ? current.song_name + '|' + current.singers : '';
  $('#favBtn').classList.toggle('on', favs.has(key));
}
$('#favBtn').addEventListener('click', () => {
  if (!current) return;
  const key = current.song_name + '|' + current.singers;
  if (favs.has(key)) { favs.delete(key); toast('已取消收藏'); }
  else { favs.add(key); toast('已收藏'); }
  localStorage.setItem('favs', JSON.stringify([...favs]));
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
audio.addEventListener('error', () => {
  if (!current || !audio.src) return;
  if (++failChain <= 3 && queue.length > 1) { toast('这首播不了，已为你换一首'); playAt((index + 1) % queue.length); }
  else toast('播放中断，点播放重试或换一首');
});
audio.addEventListener('playing', () => { failChain = 0; });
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
