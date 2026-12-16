'use strict';

/* 声轨 · musicdl 手机版前端：SSE 流式搜索 / 卡片列表 / 迷你+全屏播放器 / 下载抽屉 / PWA */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();      // token -> payload
let queue = [];                // 当前搜索结果的播放顺序
let currentToken = null;
let searchES = null;
let scrubbing = false;
let searchCardIndex = 0;
let allResults = [];       // 本次搜索全部结果（相关性排序后）
let renderCount = 0;       // 已渲染条数（无限滚动分批渲染）
let currentKeyword = '';
const RENDER_BATCH = 60;
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function haptic() { if (!REDUCED_MOTION && navigator.vibrate) { try { navigator.vibrate(10); } catch { /* 忽略 */ } } }

const ICON_PLAY = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>';
const ICON_HEART = '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path d="M12 20.5C6 16.5 3 13.3 3 9.6 3 6.9 5 5 7.5 5c1.8 0 3.4 1 4.5 2.6C13.1 6 14.7 5 16.5 5 19 5 21 6.9 21 9.6c0 3.7-3 6.9-9 10.9z" fill="currentColor"/></svg>';
const ICON_DL = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 3v12m0 0l-4.5-4.5M12 14l4.5-4.5M4.5 19.5h15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* 封面走后端代理优先（防盗链/直连失败），失败再直连，最后留占位 */
const coverSrc = (t) => `/api/cover/${encodeURIComponent(t.token)}`;
function bindCoverError(img, t) {
  if (!img) return;
  img.addEventListener('error', () => {
    if (!img.dataset.retry) { img.dataset.retry='1'; img.src=coverSrc(t)+'?r=1'; }
    else if (!img.dataset.direct && t.cover_url) { img.dataset.direct = '1'; img.src = t.cover_url; }
    else img.remove();
  });
}
const _coverPreloaded=new Set();
function preloadCovers(list){(list||[]).slice(0,16).forEach(t=>{if(t.cover_url&&!_coverPreloaded.has(t.token)){_coverPreloaded.add(t.token);const i=new Image();i.src=coverSrc(t);}})}

/* ---------------- 音乐源 ---------------- */
const FALLBACK_SOURCES = [
  { id: 'QQMusicClient', label: 'QQ音乐', default: false },
  { id: 'KuwoMusicClient', label: '酷我音乐', default: true },
  { id: 'BodianMusicClient', label: '波点音乐', default: true },
  { id: 'NeteaseMusicClient', label: '网易云音乐', default: true },
  { id: 'QianqianMusicClient', label: '千千音乐', default: false },
  { id: 'JooxMusicClient', label: 'JOOX', default: true },
  { id: 'FiveSingMusicClient', label: '5sing', default: true },
  { id: 'StreetVoiceMusicClient', label: '街声', default: true },
  { id: 'JamendoMusicClient', label: 'Jamendo', default: true },
  { id: 'MiguMusicClient', label: '咪咕音乐', default: false },
  { id: 'KugouMusicClient', label: '酷狗音乐', default: false },
  { id: 'SodaMusicClient', label: '汽水音乐', default: false },
];

/* ---------------- 访问密码（后端设了 MUSICDL_ACCESS_PASSWORD 时） ---------------- */
function showLogin() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99;display:flex;align-items:center;justify-content:center;background:rgba(8,10,18,.55);backdrop-filter:blur(14px) saturate(1.4);-webkit-backdrop-filter:blur(14px) saturate(1.4);padding:24px';
    overlay.innerHTML = `
      <form style="width:100%;max-width:340px;padding:28px 24px;border-radius:24px;background:rgba(255,255,255,.10);border:1px solid rgba(255,255,255,.22);box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 24px 60px rgba(0,0,0,.45);color:#fff;text-align:center">
        <div style="font-size:20px;font-weight:600;margin-bottom:6px">声轨</div>
        <div style="font-size:13px;opacity:.65;margin-bottom:18px">输入访问密码继续</div>
        <input type="password" autocomplete="current-password" placeholder="访问密码"
          style="width:100%;box-sizing:border-box;padding:13px 16px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(0,0,0,.28);color:#fff;font-size:16px;outline:none">
        <div class="login-err" style="min-height:18px;font-size:12px;color:#ff9d9d;margin:8px 0 2px"></div>
        <button type="submit" style="width:100%;padding:13px;border:none;border-radius:14px;background:rgba(120,140,255,.85);color:#fff;font-size:16px;font-weight:600;cursor:pointer">进入</button>
      </form>`;
    document.body.appendChild(overlay);
    const form = overlay.querySelector('form');
    const input = overlay.querySelector('input');
    const err = overlay.querySelector('.login-err');
    input.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: input.value }),
        });
        if (!res.ok) { err.textContent = '密码不对，再试一次'; input.select(); return; }
        overlay.remove();
        resolve();
      } catch {
        err.textContent = '连不上后端，检查网络后再试';
      }
    });
  });
}

async function loadSources() {
  let sources = FALLBACK_SOURCES;
  try {
    let res = await fetch('/api/sources');
    if (res.status === 401) {
      await showLogin();
      res = await fetch('/api/sources');
    }
    if (!res.ok) throw new Error('sources ' + res.status);
    sources = await res.json();
  } catch {
    toast('音乐源列表加载失败，已使用默认源');
  }
  const wrap = $('#chips');
  wrap.innerHTML = '';
  sources.forEach((src) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (src.default ? ' on' : '');
    chip.dataset.id = src.id;
    chip.setAttribute('aria-pressed', src.default ? 'true' : 'false');
    chip.innerHTML = `<span class="dot"></span>${esc(src.label)}`;
    chip.addEventListener('click', () => {
      chip.classList.toggle('on');
      if (!wrap.querySelector('.chip.on')) chip.classList.add('on'); // 至少保留一个源
      chip.setAttribute('aria-pressed', chip.classList.contains('on') ? 'true' : 'false');
    });
    wrap.appendChild(chip);
  });
}
const activeSources = () => [...document.querySelectorAll('.chip.on')].map((c) => c.dataset.id);
const sourceLabel = (id) => {
  const chip = document.querySelector(`.chip[data-id="${CSS.escape(id)}"]`);
  return chip ? chip.textContent.trim() : id;
};

/* ---------------- 搜索（SSE 逐条） ---------------- */
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

function relevanceScore(t, q) {
  const name = (t.song_name || '').toLowerCase();
  const singers = (t.singers || '').toLowerCase();
  const album = (t.album || '').toLowerCase();
  const kw = q.toLowerCase();
  let score = 0;
  if (name === kw) score += 120;
  else if (name.startsWith(kw)) score += 70;
  else if (name.includes(kw)) score += 45;
  if (singers === kw) score += 60;
  else if (singers.includes(kw) && name !== kw) score += 35;
  if (album.includes(kw) && name !== kw) score += 5;
  score += ({Kuwo:34,JOOX:32,Bodian:18}[t.source]||0); // 完整版源优先，波点易试听降权
  if (t.playable) score += 40;
  if (t.duration) score += 2;
  if (t.cover_url) score += 4;
  if (t.album) score += 3;
  // 翻唱/伴奏/现场等版本降权（关键词本身包含时不降）
  const penalize = ['翻唱', '伴奏', 'cover', 'live', '现场', 'remix', 'dj', '铃声', '纯音乐版'];
  for (const w of penalize) {
    if (!kw.includes(w) && (name.includes(w) || album.includes(w))) score -= 18;
  }
  if (t.source === 'FiveSing') score -= 25; // 翻唱源
  if (t.source === 'StreetVoice' || t.source === 'Jamendo') score -= 6;
  return score;
}

function renderResults(resetScroll) {
  const seenTriple = new Set();
  const sorted = [...allResults].sort((a, b) => b._score - a._score).filter((t) => {
    const k = `${t.song_name}|${t.singers}|${t.album}`;
    if (seenTriple.has(k)) return false;
    seenTriple.add(k); return true;
  });
  queue = sorted.map((t) => t.token);
  const wrap = $('#results');
  wrap.innerHTML = '';
  searchCardIndex = 0;
  const n = Math.min(renderCount, sorted.length);
  for (let i = 0; i < n; i++) addCard(sorted[i]);
  const more = $('#loadMore');
  if (more) {
    more.hidden = sorted.length <= n;
    more.textContent = sorted.length > n
      ? `已显示 ${n} / ${sorted.length} 首，下滑继续加载` : '';
  }
  preloadCovers(sorted);
  renderCarousel(sorted);
  if (resetScroll) $('#resultsWrap').scrollTop = 0;
}

function showSkeleton() {
  const wrap = $('#results');
  wrap.innerHTML = Array.from({ length: 6 }, () =>
    '<li class="card skeleton" aria-hidden="true"><div class="card-cover"></div>' +
    '<div class="card-main"><div class="sk-line w60"></div><div class="sk-line w40"></div></div></li>'
  ).join('');
  const hero = $('#heroMain');
  if (hero && currentView === 'home') hero.classList.add('skeleton');
  const car = $('#carousel');
  if (car && currentView === 'home') {
    car.innerHTML = Array.from({ length: 3 }, () =>
      '<div class="album-card skeleton" aria-hidden="true"><div class="album-cover"></div></div>').join('');
  }
}

function runSearch(keyword) {
  const q = (keyword || $('#searchInput').value).trim();
  if (!q) { toast('先输入歌曲或艺人名称'); $('#searchInput').focus(); return; }
  if (searchES) { searchES.close(); searchES = null; }
  $('#searchInput').blur();
  currentKeyword = q;

  const keep = currentToken ? tracks.get(currentToken) : null;
  tracks.clear();
  if (keep) tracks.set(currentToken, keep);
  queue = [];
  allResults = [];
  renderCount = RENDER_BATCH;
  $('#placeholder').hidden = true;
  showSkeleton(); // 立即给反馈，点击不再像没反应
  const sBtn = $('#searchBtn');
  sBtn.disabled = true;
  sBtn.classList.add('searching');
  sBtn.textContent = '搜索中…';
  $('#resultsWrap').scrollTop = 0;

  const srcs = activeSources();
  const pending = new Set(srcs);
  const problems = [];
  let count = 0;
  let finished = false;
  let renderTimer = null;
  setStatus(true, `正在全网搜索「${q}」…`);
  const homeStatus = $('#homeStatus');
  if (homeStatus) homeStatus.textContent = `正在搜索「${q}」…`;

  const es = new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`);
  searchES = es;

  const scheduleRender = () => {
    if (renderTimer) return;
    renderTimer = setTimeout(() => { renderTimer = null; renderResults(false); }, 1500);
  };

  es.addEventListener('result', (ev) => {
    try {
      const t = JSON.parse(ev.data);
      if (tracks.has(t.token)) return;
      t._score = relevanceScore(t, q);
      tracks.set(t.token, t);
      allResults.push(t);
      count++;
      if (count === 1) renderResults(false); // 首批立即上屏
      else scheduleRender();
      setStatus(true, `已找到 ${count} 首，验证可播中…`);
      if (homeStatus) homeStatus.textContent = `已找到 ${count} 首，验证可播中…`;
    } catch { /* 单条数据损坏不影响其余结果 */ }
  });
  es.addEventListener('verified', (ev) => {
    try { const d = JSON.parse(ev.data); const t = tracks.get(d.token);
      if (t) { t.playable = true; t.pending = false; } } catch {}
  });
  es.addEventListener('remove', (ev) => {
    try { const d = JSON.parse(ev.data);
      if (tracks.delete(d.token)) { allResults = allResults.filter((x) => x.token !== d.token); count = Math.max(0, count - 1); scheduleRender(); } } catch {}
  });
  es.addEventListener('source_done', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
    if (d.timed_out) problems.push(`${sourceLabel(d.source)}响应超时`);
  });
  es.addEventListener('source_error', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
    problems.push(`${sourceLabel(d.source)}搜索失败`);
    if (d.message) console.warn('[search]', d.source, d.message);
  });
  const finish = (interrupted) => {
    if (finished) return;
    finished = true;
    es.close();
    if (searchES === es) searchES = null;
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    const sBtn = $('#searchBtn');
    sBtn.disabled = false;
    sBtn.classList.remove('searching');
    sBtn.textContent = '搜索';
    if (count === 0) {
      $('#results').innerHTML = '';
      const car = $('#carousel'); if (car) car.innerHTML = '';
      $('#placeholder').hidden = false;
      $('#placeholderTitle').textContent = interrupted ? '搜索连接中断' : '没有找到结果';
      $('#placeholderText').textContent = problems.length
        ? problems.join('；') + '。换个关键词，或启用更多音乐源再试。'
        : '换个关键词，或在上方启用更多音乐源再试。';
      setStatus(false, '');
      if (homeStatus) homeStatus.textContent = '没有找到结果，换个分类试试';
    } else {
      renderResults(false);
      setStatus(false, `共 ${count} 首可播` + (problems.length ? `（${problems.join('；')}）` : ''));
      if (homeStatus) homeStatus.textContent = `共 ${count} 首可播 · 点专辑卡或歌曲播放`;
    }
  };
  es.addEventListener('done', () => finish(false));
  es.onerror = () => finish(count === 0);
}

function setStatus(busy, text) {
  $('#searchStatus').innerHTML = (busy ? '<span class="spin"></span>' : '') + esc(text || '');
}

/* ---------------- 结果卡片 ---------------- */
function addCard(t, container) {
  const li = document.createElement('li');
  li.className = 'card' + (t.token === currentToken ? ' playing' : '');
  if (!REDUCED_MOTION) li.style.animationDelay = `${Math.min(searchCardIndex % 8, 7) * 50}ms`;
  searchCardIndex++;
  li.dataset.token = t.token;
  const meta = [
    `<span class="tag">${esc(t.source_label || t.source)}</span>`,
    t.duration ? `<span class="tag">${esc(t.duration)}</span>` : '',
    t.file_size ? `<span class="tag">${esc(t.file_size)}</span>` : '',
    t.ext ? `<span class="tag${t.lossless ? ' lossless' : ''}">${esc(t.ext.toUpperCase())}${t.lossless ? ' 无损' : ''}</span>` : '',
  ].join('');
  const rank = searchCardIndex; // addCard 调用前已自增，rank 即序号
  li.innerHTML = `
    <span class="card-rank" aria-hidden="true">${rank}</span>
    <div class="card-cover">
      <span class="cover-fallback">♪</span>
      ${t.cover_url ? `<img src="${coverSrc(t)}" loading="${rank<=12?'eager':'lazy'}" fetchpriority="${rank<=8?'high':'auto'}" decoding="async" alt="" referrerpolicy="no-referrer">` : ''}
      <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
    </div>
    <div class="card-main">
      <div class="card-name">${esc(t.song_name)}${rank === 1 ? ' <span class="hot-tag">HOT</span>' : ''}</div>
      <div class="card-artist">${esc(t.singers)}${t.album ? ' · ' + esc(t.album) : ''}</div>
      <div class="card-meta">${meta}</div>
    </div>
    <div class="card-actions">
      <button class="card-btn play" type="button" aria-label="播放 ${esc(t.song_name)}">${t.token === currentToken && !audio.paused ? ICON_PAUSE : ICON_PLAY}</button>
      <button class="card-btn fav${isFav(t) ? ' on' : ''}" type="button" aria-label="收藏 ${esc(t.song_name)}">${ICON_HEART}</button>
      <button class="card-btn dl" type="button" aria-label="下载 ${esc(t.song_name)}">${ICON_DL}</button>
    </div>`;
  bindCoverError(li.querySelector('img'), t);
  li.addEventListener('click', () => {
    if (t.token === currentToken) togglePlay();
    else play(t.token);
  });
  li.addEventListener('pointermove', (e) => {
    const r = li.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    li.style.setProperty('--mx', `${x * 100}%`);
    li.style.setProperty('--my', `${y * 100}%`);
    if (li.classList.contains('playing') && !REDUCED_MOTION) {
      li.style.transform = `perspective(700px) rotateX(${(0.5 - y) * 6}deg) rotateY(${(x - 0.5) * 6}deg)`;
    }
  });
  li.addEventListener('pointerleave', () => { li.style.transform = ''; });
  li.querySelector('.card-btn.dl').addEventListener('click', (e) => {
    e.stopPropagation();
    startDownload(t.token, e.currentTarget);
  });
  li.querySelector('.card-btn.fav').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFav(t);
    e.currentTarget.classList.toggle('on', isFav(t));
  });
  (container || $('#results')).appendChild(li);
}

function syncCards() {
  document.querySelectorAll('.card').forEach((card) => {
    const isCurrent = card.dataset.token === currentToken;
    card.classList.toggle('playing', isCurrent);
    const btn = card.querySelector('.card-btn.play');
    if (btn) btn.innerHTML = isCurrent && !audio.paused ? ICON_PAUSE : ICON_PLAY;
  });
}

/* ---------------- 播放 ---------------- */
function setCover(el, t, big) {
  el.innerHTML = `<span class="cover-fallback${big ? ' big' : ''}">♪</span>`;
  if (!t || !t.cover_url) return;
  const img = new Image();
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.onload = () => { el.innerHTML = ''; el.appendChild(img); };
  img.onerror = () => {
    if (!img.dataset.direct) { img.dataset.direct = '1'; img.src = t.cover_url; }
  };
  img.src = coverSrc(t);
}

async function play(token, skipCount = 0) {
  const t = tracks.get(token);
  if (!t) return;
  haptic();
  currentToken = token;
  if (!queue.includes(token)) queue = [token];
  // 先上屏歌曲信息，解析直链期间给明确加载反馈
  $('#miniPlayer').dataset.empty = 'false';
  $('#miniTitle').textContent = t.song_name;
  $('#miniArtist').textContent = t.lazy ? '正在解析播放地址…' : t.singers;
  $('#playerTitle').textContent = t.song_name;
  $('#playerArtist').textContent = '· ' + t.singers;
  $('#playerAlbum').textContent = t.album ? `${t.album} · 专辑` : '';
  $('#playerSource').textContent = t.source_label || t.source || '';
  $('#qualityLabel').textContent = t.lossless ? '无损音质' : (t.ext ? t.ext.toUpperCase() + ' 音质' : '音质');
  syncPlayerFav(t);
  const bigEl = $('#bigCover');
  bigEl.classList.remove('track-in'); void bigEl.offsetWidth; bigEl.classList.add('track-in');
  setCover($('#miniCover'), t, false);
  setCover($('#bigCover'), t, true);
  $('#playerAmbient').style.backgroundImage =
    t.cover_url ? `url("${t.cover_url}")` : '';
  document.body.classList.add('resolving');
  syncCards();
  if (t.lazy) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000); // 硬超时，绝不无限解析
    try {
      const res = await fetch(`/api/resolve/${encodeURIComponent(token)}`,
        { method: 'POST', signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (token !== currentToken) return;
      if (!res.ok || data.error) throw new Error(data.error || 'resolve failed');
      Object.assign(t, data.track);
      t.lazy = false; t.playable = true;
      tracks.set(token, t);
    } catch {
      if (token !== currentToken) return;
      document.body.classList.remove('resolving');
      t._resolveFailed = true;
      // 自动跳到下一首能听的（上限 8 首），不让用户卡在解析中
      const i = queue.indexOf(token);
      const nextTok = skipCount < 8
        ? queue.slice(i + 1).find((x) => { const n = tracks.get(x); return n && !n._resolveFailed; })
        : null;
      if (nextTok) {
        toast('这首播不了，自动播放下一首…');
        play(nextTok, skipCount + 1);
      } else {
        $('#miniArtist').textContent = t.singers;
        toast('这首暂时播不了，换一首试试');
      }
      return;
    } finally { clearTimeout(timer); }
  }
  if (token !== currentToken) return;
  document.body.classList.remove('resolving');
  $('#miniArtist').textContent = t.singers;
  audio.src = `/api/stream/${encodeURIComponent(token)}`;
  audio.play().catch(() => toast('无法播放该曲目，可能已过期，请重新搜索'));
  $('#seekBar').value = 0;
  updateSeekFill(0);
  $('#curTime').textContent = '0:00';
  $('#durTime').textContent = t.duration || '0:00';
  syncCards();
  recordHistory(t);
  // 后台预解析下一首，点下一首秒开
  const ni = queue.indexOf(token);
  const nextTok = queue[ni + 1];
  const nextTrack = nextTok && tracks.get(nextTok);
  if (nextTrack && nextTrack.lazy) {
    fetch(`/api/resolve/${encodeURIComponent(nextTok)}`, { method: 'POST' })
      .then((r) => r.json()).then((d) => {
        if (d && d.track) { Object.assign(nextTrack, d.track); nextTrack.lazy = false; nextTrack.playable = true; }
      }).catch(() => {});
  }
  updateMediaSession(t);
  loadLyrics(token);
}

function togglePlay() {
  if (!currentToken) {
    if (queue.length) play(queue[0]);
    else toast('先搜索并选择一首歌');
    return;
  }
  if (audio.paused) audio.play().catch(() => toast('无法播放该曲目'));
  else audio.pause();
}

function step(dir) {
  if (!queue.length) return;
  const i = queue.indexOf(currentToken);
  const next = queue[(i + dir + queue.length) % queue.length];
  if (next && next !== currentToken) play(next);
  else if (next) { audio.currentTime = 0; audio.play().catch(() => {}); }
}

$('#miniPlayBtn').addEventListener('click', togglePlay);
$('#playBtn').addEventListener('click', togglePlay);
$('#miniNextBtn').addEventListener('click', () => step(1));
$('#nextBtn').addEventListener('click', () => step(1));
$('#prevBtn').addEventListener('click', () => step(-1));
let loopMode = 'list'; // list 列表循环 / one 单曲循环
audio.addEventListener('ended', () => {
  if (loopMode === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); }
  else step(1);
});
function syncPlayerFav(t) {
  const b = $('#playerFavBtn');
  if (b && t) b.classList.toggle('on', isFav(t));
}
let audioErrSkips = 0;
audio.addEventListener('error', () => {
  if (!currentToken || !audio.src) return;
  const t = tracks.get(currentToken); if (t) t._resolveFailed = true;
  if (audioErrSkips < 8 && queue.length > 1) {
    audioErrSkips++;
    toast('这首播放出错，自动播放下一首…');
    step(1);
  } else toast('播放出错，请换一首试试');
});
audio.addEventListener('playing', () => { audioErrSkips = 0; });

function syncPlayIcons() {
  const playing = !audio.paused && !audio.ended;
  document.body.classList.toggle('is-playing', playing);
  $('#bigCover').classList.toggle('playing', !!currentToken);
  // 注意：SVG 元素的 hidden 属性不反射，必须用 toggleAttribute 改 DOM 属性
  document.querySelectorAll('.ic-play').forEach((el) => el.toggleAttribute('hidden', playing));
  document.querySelectorAll('.ic-pause').forEach((el) => el.toggleAttribute('hidden', !playing));
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch { /* 忽略 */ }
  }
  syncCards();
}
audio.addEventListener('play', syncPlayIcons);
audio.addEventListener('pause', syncPlayIcons);
audio.addEventListener('ended', syncPlayIcons);

/* 进度 */
const fmt = (s) => (!isFinite(s) || s < 0 ? '0:00' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
function updateSeekFill(pct) { $('#seekBar').style.setProperty('--p', pct + '%'); }

function metaSec(t){const a=String(t?.duration||'').split(':').map(Number);return a.length&&a.every(isFinite)?a.reduce((x,y)=>x*60+y,0):0}
function switchSource(t){
  const alts=allResults.filter(x=>x.token!==t.token&&x.song_name===t.song_name&&x.singers===t.singers&&!x._resolveFailed)
    .sort((a,b)=>({Kuwo:0,JOOX:1,Bodian:2}[a.source]??3)-({Kuwo:0,JOOX:1,Bodian:2}[b.source]??3));
  if(alts.length){toast(`已切换到${alts[0].source_label||alts[0].source}完整版`);play(alts[0].token);return true}
  return false;
}
audio.addEventListener('loadedmetadata', () => {
  $('#durTime').textContent = fmt(audio.duration);
  const t=tracks.get(currentToken);
  if(t&&audio.duration>0&&audio.duration<45&&metaSec(t)>=90&&!t._previewSwitched){
    t._previewSwitched=true;t._resolveFailed=true;
    toast('这是30秒试听，正在切换完整版…');
    if(!switchSource(t)) step(1);
  }
});
const _srcEl=$('#playerSource');
if(_srcEl){_srcEl.title='点此切换来源';_srcEl.style.cursor='pointer';_srcEl.addEventListener('click',()=>{const t=tracks.get(currentToken);if(t&&!switchSource(t))toast('没有其他来源版本')})}
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0;
  const c = audio.currentTime || 0;
  $('#curTime').textContent = fmt(c);
  const pct = d ? (c / d) * 100 : 0;
  $('#miniProgressFill').style.width = pct + '%';
  if (!scrubbing) { $('#seekBar').value = Math.round(pct * 10); updateSeekFill(pct); }
  if (!scrubbing) syncLyric(c); // 拖动时歌词高亮跟随磁吸点，不被播放进度抢回
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && d) {
    try {
      navigator.mediaSession.setPositionState({ duration: d, position: Math.min(c, d), playbackRate: audio.playbackRate || 1 });
    } catch { /* 忽略 */ }
  }
});
const seekBar = $('#seekBar');
const seekBubble = $('#seekBubble');
let bubbleTimer = null;
let lastBubbleText = '';
seekBar.addEventListener('input', () => {
  scrubbing = true;
  let pct = seekBar.value / 10;
  let snapped = false;
  if (audio.duration && lyricLines.length) {
    const t = (pct / 100) * audio.duration;
    let nearest = null;
    for (const l of lyricLines) {
      if (!nearest || Math.abs(l.t - t) < Math.abs(nearest.t - t)) nearest = l;
    }
    if (nearest && Math.abs(nearest.t - t) <= 1.2) {
      pct = (nearest.t / audio.duration) * 100;
      seekBar.value = Math.round(pct * 10);
      snapped = true;
      syncLyric(nearest.t, true);
    }
  }
  updateSeekFill(pct);
  const label = audio.duration ? fmt((pct / 100) * audio.duration) : '0:00';
  if (audio.duration) $('#curTime').textContent = label;
  seekBubble.textContent = snapped ? `♪ ${label}` : label;
  seekBubble.style.setProperty('--bx', `${Math.min(94, Math.max(6, pct))}%`);
  seekBubble.classList.add('show');
  seekBubble.classList.toggle('snapped', snapped);
  if (label !== lastBubbleText && !REDUCED_MOTION) {
    lastBubbleText = label;
    seekBubble.animate(
      [{ transform: 'translate(-50%,4px) scale(.96)' }, { transform: 'translate(-50%,0) scale(1)' }],
      { duration: 140, easing: 'cubic-bezier(.34,1.4,.64,1)' });
  }
  clearTimeout(bubbleTimer);
});
seekBar.addEventListener('change', () => {
  if (audio.duration) audio.currentTime = (seekBar.value / 1000) * audio.duration;
  scrubbing = false;
  haptic();
  bubbleTimer = setTimeout(() => seekBubble.classList.remove('show', 'snapped'), 650);
});

/* MediaSession 系统控制 */
function updateMediaSession(t) {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.song_name,
      artist: t.singers,
      album: t.album || '',
      artwork: t.cover_url ? [{ src: `/api/cover/${encodeURIComponent(t.token)}`, sizes: '512x512' }] : [],
    });
    navigator.mediaSession.setActionHandler('play', () => audio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => step(-1));
    navigator.mediaSession.setActionHandler('nexttrack', () => step(1));
    navigator.mediaSession.setActionHandler('seekto', (d) => {
      if (d.seekTime != null && audio.duration) audio.currentTime = Math.min(d.seekTime, audio.duration);
    });
  } catch { /* 部分浏览器不支持，忽略 */ }
}

/* ---------------- 全屏播放页 ---------------- */
function flipCover(fromEl, toRect, done) {
  const from = fromEl.getBoundingClientRect();
  const clone = document.createElement('div');
  clone.className = 'flip-clone';
  clone.innerHTML = fromEl.innerHTML;
  Object.assign(clone.style, {
    left: from.left + 'px', top: from.top + 'px',
    width: from.width + 'px', height: from.height + 'px',
  });
  document.body.appendChild(clone);
  const dx = toRect.left - from.left;
  const dy = toRect.top - from.top;
  const sx = toRect.width / from.width;
  const sy = toRect.height / from.height;
  const anim = clone.animate([
    { transform: 'translate(0,0) scale(1,1)', borderRadius: '14px' },
    { transform: `translate(${dx}px,${dy}px) scale(${sx},${sy})`, borderRadius: '24px' },
  ], { duration: 340, easing: 'cubic-bezier(.32,.72,.24,1)' });
  anim.onfinish = () => { clone.remove(); if (done) done(); };
}
function openPlayer() {
  if (!currentToken) { toast('先搜索并选择一首歌'); return; }
  const page = $('#playerPage');
  const big = $('#bigCover');
  page.classList.add('open');
  page.setAttribute('aria-hidden', 'false');
  if (!REDUCED_MOTION) {
    const target = big.getBoundingClientRect();
    big.style.visibility = 'hidden';
    flipCover($('#miniCover'), target, () => { big.style.visibility = ''; });
  }
  syncLyric(audio.currentTime || 0, true);
}
function closePlayer() {
  const page = $('#playerPage');
  if (!page.classList.contains('open')) return;
  if (!REDUCED_MOTION && currentToken) {
    flipCover($('#bigCover'), $('#miniCover').getBoundingClientRect());
  }
  page.classList.remove('open');
  page.setAttribute('aria-hidden', 'true');
}
$('#miniMain').addEventListener('click', openPlayer);
$('#playerCloseBtn').addEventListener('click', closePlayer);
$('#playerDlBtn').addEventListener('click', (e) => {
  if (currentToken) startDownload(currentToken, e.currentTarget);
});
$('#playerFavBtn').addEventListener('click', () => {
  const t = currentToken && tracks.get(currentToken);
  if (!t) { toast('先选一首歌'); return; }
  toggleFav(t); syncPlayerFav(t); syncCards();
});
$('#loopBtn').addEventListener('click', () => {
  loopMode = loopMode === 'list' ? 'one' : 'list';
  $('#loopBtn').classList.toggle('on', loopMode === 'one');
  $('#loopOne').hidden = loopMode !== 'one';
  haptic(); toast(loopMode === 'one' ? '单曲循环' : '列表循环');
});
$('#qualityBtn').addEventListener('click', () => {
  const t = currentToken && tracks.get(currentToken);
  toast(t ? `${t.source_label || t.source} · ${t.ext ? t.ext.toUpperCase() : ''}${t.lossless ? ' 无损' : ''}${t.file_size ? ' · ' + t.file_size : ''}` : '先选一首歌');
});
$('#shareBtn').addEventListener('click', async () => {
  const t = currentToken && tracks.get(currentToken);
  if (!t) { toast('先选一首歌'); return; }
  const text = `${t.song_name} - ${t.singers}`;
  try {
    if (navigator.share) await navigator.share({ title: text, text, url: location.href });
    else { await navigator.clipboard.writeText(`${text} ${location.href}`); toast('已复制分享链接'); }
  } catch { /* 用户取消分享 */ }
});
$('#playlistBtn').addEventListener('click', () => {
  closePlayer();
  toast(queue.length ? `播放列表共 ${queue.length} 首` : '播放列表为空');
  const el = document.querySelector('#results .card.playing') || document.querySelector('.hot-head');
  if (el) setTimeout(() => el.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'center' }), 80);
});
$('#playerMoreBtn').addEventListener('click', openDownloads);

/* ---------------- 歌词 ---------------- */
let lyricLines = [];
let lyricActive = -1;

async function loadLyrics(token) {
  lyricLines = [];
  lyricActive = -1;
  const box = $('#lyrics');
  box.innerHTML = '<div class="lyric-empty">加载歌词…</div>';
  try {
    const res = await fetch(`/api/lyric/${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error('lyric ' + res.status);
    const { lyric } = await res.json();
    if (token !== currentToken) return; // 已切歌，丢弃旧结果
    lyricLines = parseLRC(lyric);
    if (!lyricLines.length) { box.innerHTML = '<div class="lyric-empty">暂无歌词</div>'; return; }
    box.innerHTML = '';
    lyricLines.forEach((l, i) => {
      const d = document.createElement('div');
      d.className = 'lr';
      d.dataset.i = i;
      d.textContent = l.text;
      d.addEventListener('click', () => { if (audio.duration) audio.currentTime = l.t; });
      box.appendChild(d);
    });
    syncLyric(audio.currentTime || 0, true);
  } catch {
    if (token === currentToken) box.innerHTML = '<div class="lyric-empty">暂无歌词</div>';
  }
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  for (const line of String(text).split('\n')) {
    const times = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content || !times.length) continue;
    for (const m of times) {
      out.push({ t: (+m[1]) * 60 + (+m[2]) + (m[3] ? +('0.' + m[3]) : 0), text: content });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function syncLyric(c, force) {
  if (!lyricLines.length) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) {
    if (lyricLines[i].t <= c + 0.2) idx = i; else break;
  }
  if (idx === lyricActive && !force) return;
  lyricActive = idx;
  const box = $('#lyrics');
  box.querySelectorAll('.lr.active').forEach((e) => e.classList.remove('active'));
  const el = box.querySelector(`.lr[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    if ($('#playerPage').classList.contains('open')) {
      box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: force ? 'auto' : 'smooth' });
    }
  }
}

/* ---------------- 下载 ---------------- */
let dlTotal = 0;
function openDownloads() {
  $('#dlSheet').classList.add('open');
  $('#dlSheet').setAttribute('aria-hidden', 'false');
  $('#sheetBackdrop').hidden = false;
}
function closeDownloads() {
  $('#dlSheet').classList.remove('open', 'full');
  $('#dlSheet').setAttribute('aria-hidden', 'true');
  $('#sheetBackdrop').hidden = true;
}
const _dlBtn = $('#dlOpenBtn'); if (_dlBtn) _dlBtn.addEventListener('click', openDownloads);
$('#dlCloseBtn').addEventListener('click', closeDownloads);
$('#sheetBackdrop').addEventListener('click', closeDownloads);

function setDlBtnState(btn, state) {
  if (!btn) return;
  if (state === 'downloading') {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.classList.add('busy', 'downloading');
    btn.innerHTML = '<span class="dl-spin"></span>';
  } else if (state === 'done') {
    btn.classList.remove('busy', 'downloading');
    btn.classList.add('done');
    btn.textContent = '✓ 完成';
    setTimeout(() => setDlBtnState(btn, 'idle'), 2600);
  } else {
    btn.classList.remove('busy', 'downloading', 'done');
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }
}
async function startDownload(token, btn) {
  const t = tracks.get(token);
  if (!t) return;
  haptic();
  setDlBtnState(btn, 'downloading');
  try {
    const res = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      toast(data.error || '下载启动失败，请重试');
      setDlBtnState(btn, 'idle');
      return;
    }
    toast('已开始下载，可在右上角查看进度');
    trackDownload(data.download_id, addDlItem(t), btn);
  } catch {
    toast('网络错误，下载启动失败');
    setDlBtnState(btn, 'idle');
  }
}

function addDlItem(t) {
  const empty = $('#dlEmpty');
  if (empty) empty.remove();
  const li = document.createElement('li');
  li.className = 'dl-item';
  li.innerHTML = `
    <div class="dl-name">${esc(t.song_name)} · ${esc(t.singers)}</div>
    <div class="dl-bar"><i></i></div>
    <div class="dl-stat"><span class="prog">准备中…</span><span class="spd"></span></div>`;
  $('#dlList').prepend(li);
  dlTotal++;
  const badge = $('#dlBadge');
  badge.textContent = dlTotal;
  badge.hidden = false;
  return li;
}

function trackDownload(id, item, btn) {
  const es = new EventSource(`/api/download/${encodeURIComponent(id)}/progress`);
  const done = (state) => { es.close(); setDlBtnState(btn, state || 'idle'); };
  es.addEventListener('progress', (ev) => {
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    const bar = item.querySelector('.dl-bar i');
    const prog = item.querySelector('.prog');
    const spd = item.querySelector('.spd');
    if (d.status === 'error') {
      item.classList.add('error');
      prog.textContent = '下载失败';
      spd.textContent = (d.message || '').slice(0, 28);
      done('idle');
      return;
    }
    const total = d.total || 0;
    const got = d.downloaded || 0;
    bar.style.width = (total ? Math.min(100, (got / total) * 100) : 8) + '%';
    prog.textContent = mb(got) + (total ? ' / ' + mb(total) : '');
    spd.textContent = d.status === 'downloading' && d.speed ? mb(d.speed) + '/s' : '';
    if (d.status === 'done') {
      bar.style.width = '100%';
      prog.textContent = mb(d.total || got);
      spd.textContent = '已完成';
      if (!item.querySelector('.dl-save')) {
        const a = document.createElement('a');
        a.className = 'dl-save';
        a.href = `/api/file/${encodeURIComponent(id)}`;
        a.textContent = '保存到本地';
        a.setAttribute('download', '');
        item.appendChild(a);
      }
      toast('下载完成，点「保存到本地」存进手机');
      done('done');
    }
  });
  es.onerror = () => {
    // 进度连接中断不等于下载失败，提示用户稍后在列表中确认
    item.querySelector('.spd').textContent = '进度连接中断';
    done('idle');
  };
}
const mb = (b) => (b / 1048576).toFixed(1) + ' MB';

/* ---------------- Toast / PWA ---------------- */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  $('#installBtn').hidden = false;
});
$('#installBtn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  try { await deferredInstall.userChoice; } catch { /* 忽略 */ }
  deferredInstall = null;
  $('#installBtn').hidden = true;
});
window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; });

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      reg.update().catch(() => {});
    }).catch((err) => {
      console.warn('[pwa] service worker 注册失败', err);
    });
    let swReloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (swReloaded) return;
      swReloaded = true;
      location.reload(); // 新版 SW 接管后刷新一次，避免新旧文件混搭
    });
  });
}

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  if (e.code === 'Escape') { closePlayer(); closeDownloads(); }
});

/* 大封面 3D 倾斜光影：触点微倾 ≤6° + 镜面高光，松手弹簧回正 */
(function initTilt() {
  const cover = $('#bigCover');
  if (REDUCED_MOTION) return;
  let active = false;
  const move = (e) => {
    if (!active) return;
    const r = cover.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    cover.style.setProperty('--mx', `${x * 100}%`);
    cover.style.setProperty('--my', `${y * 100}%`);
    cover.style.setProperty('--glare', '1');
    cover.style.transform =
      `perspective(800px) rotateX(${(0.5 - y) * 12}deg) rotateY(${(x - 0.5) * 12}deg) scale(1.02)`;
  };
  cover.addEventListener('pointerdown', (e) => {
    active = true;
    cover.classList.add('tilting');
    cover.setPointerCapture(e.pointerId);
    move(e);
  });
  cover.addEventListener('pointermove', move);
  const end = () => {
    active = false;
    cover.classList.remove('tilting');
    cover.style.transform = '';
    cover.style.setProperty('--glare', '0');
  };
  cover.addEventListener('pointerup', end);
  cover.addEventListener('pointercancel', end);
})();

/* 下载抽屉阻尼拖拽：半屏 / 全屏 / 关闭三锚点，速度判定 + 橡皮筋阻尼 */
(function initSheetDrag() {
  const sheet = $('#dlSheet');
  const head = $('#sheetHead');
  let startY = 0; let dy = 0; let lastY = 0; let lastT = 0; let velocity = 0; let dragging = false;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    startY = lastY = e.clientY;
    lastT = performance.now();
    dy = 0; velocity = 0;
    sheet.classList.add('dragging');
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const now = performance.now();
    if (now > lastT) velocity = (e.clientY - lastY) / (now - lastT); // px/ms，向下为正
    lastY = e.clientY; lastT = now;
    dy = e.clientY - startY;
    const shown = dy < 0 ? dy * 0.35 : dy; // 向上拉橡皮筋阻尼
    sheet.style.transform = `translate(-50%, ${shown}px)`;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (dy > 120 || velocity > 0.55) {
      sheet.classList.remove('full');
      closeDownloads();
    } else if (dy < -70 || velocity < -0.55) {
      sheet.classList.add('full');
      haptic();
    } else if (dy > 40) {
      sheet.classList.remove('full'); // 回到半屏锚点
    }
    dy = 0;
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
})();


/* ---------------- App 结构：首页 / 搜索 / 我的 ---------------- */
/* 年龄段推歌：只换首页歌曲内容，界面（简约高级绿/字号/配色）不变 */
const AGE_GROUPS = [
  { id: 'teen', label: '青少年', desc: '抖音热歌 · 流行新歌', q: '抖音热歌',
    catQ: ['抖音热歌', '流行新歌', '排行榜热歌', '华语流行', '周杰伦', '治愈系歌曲'] },
  { id: 'youth', label: '青年', desc: '流行 · 独立 · 治愈', q: '热门歌曲',
    catQ: ['热门歌曲', '精选歌单', '排行榜热歌', '经典专辑', '周杰伦', '治愈系歌曲'] },
  { id: 'middle', label: '中年', desc: '经典老歌 · 粤语 · 摇滚', q: '经典老歌',
    catQ: ['经典老歌', '怀旧金曲', '粤语经典', '经典摇滚', 'Beyond', '邓丽君'] },
  { id: 'senior', label: '长辈', desc: '怀旧金曲 · 戏曲 · 民歌', q: '怀旧金曲',
    catQ: ['怀旧金曲', '经典老歌', '戏曲', '民歌经典', '邓丽君', '红歌经典'] },
];
const BASE_CATEGORIES = [
  { label: '推荐', q: null },
  { label: '歌单', q: '精选歌单' },
  { label: '榜单', q: '排行榜热歌' },
  { label: '专辑', q: '经典专辑' },
  { label: '歌手', q: '周杰伦' },
  { label: '电台', q: '治愈系歌曲' },
];
let currentAge = (() => {
  try {
    const saved = localStorage.getItem('shenggui_age');
    return AGE_GROUPS.find((a) => a.id === saved) || AGE_GROUPS[1];
  } catch { return AGE_GROUPS[1]; }
})();
const CATEGORIES = BASE_CATEGORIES;
const TILES = [
  { title: '周杰伦', sub: '晴天 · 稻香 · 夜曲', q: '周杰伦', glow: 'rgba(255,150,60,.85)' },
  { title: '经典老歌', sub: '岁月里的旋律', q: '经典老歌', glow: 'rgba(255,90,110,.8)' },
  { title: '抖音热歌', sub: '刷屏神曲合集', q: '抖音热歌', glow: 'rgba(255,190,90,.85)' },
  { title: '伤感情歌', sub: '深夜单曲循环', q: '伤感情歌', glow: 'rgba(190,110,200,.8)' },
];
let currentView = 'home';

function switchView(view) {
  const navView = view;
  if (view === 'library') view = 'mine';
  currentView = view;
  document.querySelectorAll('.nav-item').forEach((b) => {
    const on = b.dataset.view === navView;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  document.body.dataset.view = view;
  $('#catbar').hidden = view !== 'home';
  const hs = $('#homeSearch'); if (hs) hs.hidden = view !== 'home';
  $('#homeHero').hidden = view !== 'home';
  $('#searchHead').hidden = view !== 'search';
  $('#mineSection').hidden = view !== 'mine';
  $('#results').hidden = view === 'mine';
  $('#placeholder').hidden = true;
  if (view === 'mine') renderMine();
  if (view === 'search') setTimeout(() => $('#searchInput').focus(), 60);
  $('#resultsWrap').scrollTop = 0;
}

function selectCategory(cat, btn) {
  document.querySelectorAll('.cat').forEach((b) => b.classList.toggle('on', b === btn));
  $('#homeSectionTitle').textContent = '精选歌单';
  runSearch(cat.q || currentAge.q);
}
function renderCategories() {
  const catbar = $('#catbar');
  catbar.innerHTML = '';
  BASE_CATEGORIES.forEach((cat, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cat' + (i === 0 ? ' on' : '');
    b.textContent = cat.label;
    b.addEventListener('click', () => selectCategory({ label: cat.label, q: currentAge.catQ[i] }, b));
    catbar.appendChild(b);
  });
}
function applyAge(id, reload) {
  const age = AGE_GROUPS.find((a) => a.id === id) || AGE_GROUPS[1];
  currentAge = age;
  try { localStorage.setItem('shenggui_age', age.id); } catch { /* 忽略 */ }
  document.querySelectorAll('.age-opt').forEach((b) => {
    const on = b.dataset.age === age.id;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  renderCategories();
  if (reload) {
    switchView('home');
    runSearch(age.q);
  }
}
function initAges() {
  const wrap = $('#agePicker'); if (!wrap) return;
  wrap.innerHTML = '';
  AGE_GROUPS.forEach((age) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'age-opt';
    b.dataset.age = age.id; b.setAttribute('role', 'radio');
    b.innerHTML = `<strong>${age.label}</strong><small>${age.desc}</small>`;
    b.addEventListener('click', () => { applyAge(age.id, true); toast('已切换为' + age.label + '推荐'); });
    wrap.appendChild(b);
  });
}

/* 本地存储：最近播放 / 收藏（APK WebView DOM storage 同样可用） */
const LS_HISTORY = 'shenggui_history';
const LS_FAVS = 'shenggui_favs';
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k)) || []; } catch { return []; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 存储满时忽略 */ } };
const trackKey = (t) => `${t.source}|${t.song_name}|${t.singers}`;
const slimTrack = (t) => ({
  token: t.token, source: t.source, source_label: t.source_label,
  song_name: t.song_name, singers: t.singers, album: t.album, ext: t.ext,
  file_size: t.file_size, duration: t.duration, cover_url: t.cover_url,
  has_lyric: t.has_lyric, lossless: t.lossless,
});
function recordHistory(t) {
  const list = lsGet(LS_HISTORY).filter((x) => trackKey(x) !== trackKey(t));
  list.unshift(slimTrack(t));
  lsSet(LS_HISTORY, list.slice(0, 50));
}
const isFav = (t) => lsGet(LS_FAVS).some((x) => trackKey(x) === trackKey(t));
function toggleFav(t) {
  const list = lsGet(LS_FAVS);
  const i = list.findIndex((x) => trackKey(x) === trackKey(t));
  if (i >= 0) { list.splice(i, 1); toast('已取消收藏'); }
  else { list.unshift(slimTrack(t)); toast('已收藏到「我的」'); }
  lsSet(LS_FAVS, list.slice(0, 200));
  haptic();
}

function renderMineList(el, emptyEl, items) {
  el.innerHTML = '';
  emptyEl.hidden = items.length > 0;
  items.forEach((t) => {
    tracks.set(t.token, t);
    addCard(t, el);
  });
}
function renderMine() {
  const history = lsGet(LS_HISTORY);
  const favs = lsGet(LS_FAVS);
  renderMineList($('#historyList'), $('#historyEmpty'), history);
  renderMineList($('#favList'), $('#favEmpty'), favs);
  $('#mineSummary').textContent =
    `最近播放 ${history.length} 首 · 收藏 ${favs.length} 首（保存在本机）`;
  $('#mineDlSub').textContent = dlTotal ? `已有 ${dlTotal} 个下载任务` : '查看进度与保存到本地';
}


/* ---------------- 首页专辑卡片横滑（cover-flow 式） ----------------
   借鉴 Bramus/Addy Osmani 纯 CSS cover-flow（scroll-snap 居中吸附）+
   JS 按距中心距离缩放/透明度/旋转，安卓 WebView 也流畅。 */
let heroToken = null;
function renderHero(sorted) {
  const hero = $('#heroMain');
  if (!hero) return;
  const t = sorted.find((x) => x.cover_url) || sorted[0];
  if (!t) return;
  heroToken = t.token;
  hero.classList.remove('skeleton');
  hero.dataset.token = t.token;
  $('#heroName').textContent = t.song_name;
  $('#heroArtist').textContent = `${t.singers}${t.album ? ' · ' + t.album : ''}`;
  $('#heroTags').innerHTML = [
    t.source_label || t.source,
    t.lossless ? '无损' : (t.ext ? t.ext.toUpperCase() : ''),
  ].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join('');
  const avatar = document.querySelector('.greet-avatar');
  if (avatar && t.cover_url) { avatar.style.backgroundImage = `url("${coverSrc(t)}")`; avatar.textContent = ''; }
  const cover = $('#heroCover');
  cover.innerHTML = '<span class="cover-fallback big">♪</span>' +
    (t.cover_url ? `<img src="${coverSrc(t)}" alt="" referrerpolicy="no-referrer">` : '');
  bindCoverError(cover.querySelector('img'), t);
}
function renderCarousel(sorted) {
  renderHero(sorted);
  const car = $('#carousel');
  if (!car) return;
  const seen = new Set();
  const picks = [];
  for (const t of sorted) {
    if (!t.cover_url || t.token === heroToken) continue;
    const key = `${t.song_name}|${t.singers}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push(t);
    if (picks.length >= 12) break;
  }
  car.innerHTML = '';
  picks.forEach((t) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'album-card' + (t.token === currentToken ? ' playing' : '');
    card.dataset.token = t.token;
    card.innerHTML = `
      <span class="album-cover">
        <span class="cover-fallback big">♪</span>
        <img src="${coverSrc(t)}" loading="lazy" alt="" referrerpolicy="no-referrer">
        <span class="album-info">
          <span class="album-name">${esc(t.song_name)}</span>
          <span class="album-artist">${esc(t.singers)}</span>
          <span class="album-sub">▶ ${esc(t.source_label || t.source)}${t.duration ? ' · ' + esc(t.duration) : ''}</span>
        </span>
      </span>`;
    bindCoverError(card.querySelector('img'), t);
    card.addEventListener('click', () => {
      if (t.token === currentToken) togglePlay();
      else play(t.token);
    });
    car.appendChild(card);
  });
  const first = car.querySelector('.album-card');
  if (first && car.dataset.kw !== currentKeyword) {
    car.dataset.kw = currentKeyword;
    const fr = first.getBoundingClientRect();
    const cr = car.getBoundingClientRect();
    car.scrollLeft += (fr.left + fr.width / 2) - (cr.left + cr.width / 2);
  }
  updateCarouselFx();
}

let carouselRaf = null;
function updateCarouselFx() {
  const car = $('#carousel');
  if (!car) return;
  const cr = car.getBoundingClientRect();
  const center = cr.left + cr.width / 2;
  car.querySelectorAll('.album-card').forEach((card) => {
    const r = card.getBoundingClientRect();
    const cardCenter = r.left + r.width / 2;
    const dist = Math.min(1, Math.abs(cardCenter - center) / (cr.width * 0.62));
    card.style.transform = '';
    card.style.opacity = String(1 - dist * 0.12);
    card.classList.toggle('center', dist < 0.18);
  });
}
(function initCarouselFx() {
  const car = $('#carousel');
  if (!car) return;
  car.addEventListener('scroll', () => {
    if (carouselRaf) return;
    carouselRaf = requestAnimationFrame(() => { carouselRaf = null; updateCarouselFx(); });
  }, { passive: true });
})();

/* 无限滚动：滑到底部继续渲染下一批（结果全量在内存，渲染分批） */
(function initLoadMore() {
  const wrap = $('#resultsWrap');
  wrap.addEventListener('scroll', () => {
    if (currentView === 'mine') return;
    if (wrap.scrollTop + wrap.clientHeight < wrap.scrollHeight - 600) return;
    if (renderCount >= allResults.length) return;
    renderCount += RENDER_BATCH;
    const seenTriple = new Set();
  const sorted = [...allResults].sort((a, b) => b._score - a._score).filter((t) => {
    const k = `${t.song_name}|${t.singers}|${t.album}`;
    if (seenTriple.has(k)) return false;
    seenTriple.add(k); return true;
  });
    const list = $('#results');
    const from = list.querySelectorAll('.card:not(.skeleton)').length;
    for (let i = from; i < Math.min(renderCount, sorted.length); i++) addCard(sorted[i]);
    const more = $('#loadMore');
    if (more) {
      more.hidden = sorted.length <= renderCount;
      more.textContent = sorted.length > renderCount
        ? `已显示 ${Math.min(renderCount, sorted.length)} / ${sorted.length} 首，下滑继续加载` : '';
    }
  }, { passive: true });
})();

const THEMES=[
 {id:'green',label:'简约高级绿'},{id:'navy',label:'深蓝暖黄'},{id:'fluid',label:'流体橙蓝'},
 {id:'aurora',label:'极光蓝青'},{id:'purple',label:'紫色梦幻'}];
function applyTheme(id){
  if(!THEMES.some(t=>t.id===id)) id='green';
  document.documentElement.dataset.theme=id;
  try{localStorage.setItem('shenggui_theme',id)}catch{}
  document.querySelectorAll('.theme-opt').forEach(b=>{
    const on=b.dataset.theme===id;b.classList.toggle('on',on);b.setAttribute('aria-checked',on?'true':'false')});
}
function initThemes(){
  const wrap=$('#themePicker'); if(!wrap) return;
  wrap.innerHTML='';
  THEMES.forEach(t=>{
    const b=document.createElement('button');b.type='button';b.className='theme-opt';
    b.dataset.theme=t.id;b.setAttribute('role','radio');
    b.innerHTML=`<span class="theme-swatch sw-${t.id}"></span><span>${t.label}</span>`;
    b.addEventListener('click',()=>{applyTheme(t.id);toast('已切换为'+t.label)});
    wrap.appendChild(b);
  });
  let saved='green';try{saved=localStorage.getItem('shenggui_theme')||'green'}catch{}
  applyTheme(saved);
}
try{applyTheme(localStorage.getItem('shenggui_theme')||'green')}catch{applyTheme('green')}

async function initApp() {
  initAges();
  initThemes();
  applyAge(currentAge.id, false);
  const now=new Date();
  const gd=$('#greetDate'); if(gd) gd.textContent=`${now.getMonth()+1}月${now.getDate()}日 ${'星期'+'日一二三四五六'[now.getDay()]}`;
  // 分类胶囊（applyAge 已按年龄段渲染）
  // 首页瓷砖卡
  const grid = $('#tileGrid');
  TILES.forEach((tile) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tile';
    b.innerHTML = `<span class="tile-glow" style="background:${tile.glow}"></span>
      <h3>${esc(tile.title)}</h3><p>${esc(tile.sub)}</p>`;
    b.addEventListener('click', () => {
      document.querySelectorAll('.cat').forEach((c) =>
        c.classList.toggle('on', c.textContent === tile.title));
      $('#homeSectionTitle').textContent = '精选歌单';
      runSearch(tile.q);
    });
    grid.appendChild(b);
  });
  const hour = new Date().getHours();
  $('#greetTitle').textContent = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
  const gs=$('#greetSub'); if(gs) gs.textContent = hour<12?'今天，想听点什么？':hour<18?'下午，想听点什么？':'今晚，想听点什么？';
  $('#bellBtn').addEventListener('click', () => toast('暂无新通知'));
  $('#homeSearch').addEventListener('click', () => { haptic(); switchView('search'); });
  const scrollToHot = () => {
    const el = document.querySelector('.hot-head');
    if (el) el.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'start' });
  };
  $('#albumMore').addEventListener('click', scrollToHot);
  $('#hotAll').addEventListener('click', scrollToHot);
  $('#heroMain').addEventListener('click', () => {
    if (!heroToken) return;
    if (heroToken === currentToken) togglePlay(); else play(heroToken);
  });
  $('#miniShuffleBtn').addEventListener('click', () => {
    if (queue.length < 2) { toast('先选一首歌再随机播放'); return; }
    let next = currentToken;
    while (next === currentToken) next = queue[Math.floor(Math.random() * queue.length)];
    haptic(); play(next);
  });
  document.querySelectorAll('.nav-item').forEach((b) =>
    b.addEventListener('click', () => { haptic(); switchView(b.dataset.view); }));
  $('#mineDlBtn').addEventListener('click', openDownloads);
  $('#mineSourcesBtn').addEventListener('click', () => switchView('search'));
  $('#clearDataBtn').addEventListener('click', () => {
    lsSet(LS_HISTORY, []); lsSet(LS_FAVS, []);
    renderMine(); toast('已清除播放记录与收藏');
  });
  $('#logoutBtn').addEventListener('click', async () => {
    try { await fetch('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
    location.reload();
  });
  switchView('home');
  showSkeleton();
  await loadSources();
  runSearch(currentAge.q); // 首页推荐流（按年龄段推歌，后端预热缓存）
}

initApp().catch((e) => { console.error(e); toast('初始化失败，刷新试试'); });
