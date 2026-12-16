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
  { id: 'KuwoMusicClient', label: '酷我音乐', default: true },
  { id: 'BodianMusicClient', label: '波点音乐', default: true },
  { id: 'NeteaseMusicClient', label: '网易云音乐', default: true },
  { id: 'JooxMusicClient', label: 'JOOX 音乐', default: true },
  { id: 'FiveSingMusicClient', label: '5sing 原创', default: true },
  { id: 'JamendoMusicClient', label: 'Jamendo 独立音乐', default: true },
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

function renderChips(sources) {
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
      if (!wrap.querySelector('.chip.on')) chip.classList.add('on');
      chip.setAttribute('aria-pressed', chip.classList.contains('on') ? 'true' : 'false');
    });
    wrap.appendChild(chip);
  });
}
async function loadSources() {
  let sources = FALLBACK_SOURCES;
  try {
    let res = await fetch('/api/sources');
    if (res.status === 401) {
      window.__needHomeReload = true;
      await showLogin();
      res = await fetch('/api/sources');
    }
    if (!res.ok) throw new Error('sources ' + res.status);
    sources = await res.json();
  } catch {
    toast('音乐源列表加载失败，已使用默认源');
  }
  renderChips(sources);
  if (window.__needHomeReload) { window.__needHomeReload = false; runSearch(currentAge.q); }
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
  score += ({Kuwo:34,JOOX:32,Netease:30,Bodian:18}[t.source]||0); // 完整版源优先，波点易试听降权
  if (t.playable) score += 40;
  try{if(qualityPref==='lossless'&&t.lossless)score+=25;if(qualityPref==='standard'&&!t.lossless)score+=8}catch{}
  if (t.duration) score += 2;
  if (t.cover_url) score += 4;
  if (t.album) score += 3;
  // 翻唱/伴奏/现场等版本降权（关键词本身包含时不降）
  const penalize = ['翻唱', '伴奏', 'cover', 'live', '现场', 'remix', 'dj', '铃声', '纯音乐版', '串烧', '合集', '慢摇', '游戏带', '钢琴版', '纯音乐'];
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
  if(window.__stage2Render)window.__stage2Render();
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

/* v19 首屏秒开: 首页结果存本机, 打开先上屏缓存, 后台刷新替换 */
const LS_HOME_CACHE='shenggui_home_cache';
function saveHomeCache(q,list){
  try{
    const all=JSON.parse(localStorage.getItem(LS_HOME_CACHE)||'{}');
    all[q]={ts:Date.now(),items:list.slice(0,30).map(t=>({...slimTrack(t),playable:true,lazy:false}))};
    localStorage.setItem(LS_HOME_CACHE,JSON.stringify(all));
  }catch{}
}
function loadHomeCache(q){
  try{
    const all=JSON.parse(localStorage.getItem(LS_HOME_CACHE)||'{}');
    const hit=all[q];
    if(!hit||Date.now()-hit.ts>86400000||!hit.items||!hit.items.length)return null;
    return hit.items;
  }catch{return null}
}
function runSearch(keyword) {
  const q = (keyword || $('#searchInput').value).trim();
  if (!q) { toast('先输入歌曲或艺人名称'); $('#searchInput').focus(); return; }
  if (searchES) { searchES.close(); searchES = null; }
  $('#searchInput').blur();
  currentKeyword = q;
  if(currentView==='search'&&typeof recordSearchHistory==='function'){recordSearchHistory(q);const d=$('#searchDiscover');if(d)d.hidden=true}

  const keep = currentToken ? tracks.get(currentToken) : null;
  tracks.clear();
  if (keep) tracks.set(currentToken, keep);
  queue = [];
  allResults = [];
  renderCount = RENDER_BATCH;
  $('#placeholder').hidden = true;
  let cachedShown=false;
  const homeCached=(currentView==='home')?loadHomeCache(q):null;
  if(homeCached){
    cachedShown=true;
    homeCached.forEach(t=>{t._score=relevanceScore(t,q);t._fromCache=true;tracks.set(t.token,t);allResults.push(t)});
    renderResults(false);
  } else {
    showSkeleton();
  }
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
  setStatus(true, cachedShown?`已显示上次推荐，正在更新…`:`正在搜索并验证可播「${q}」…`);
  const homeStatus = $('#homeStatus');
  if (homeStatus) homeStatus.textContent = `正在搜索「${q}」…`;

  const es = new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`);
  searchES = es;

  const scheduleRender = () => {
    if (renderTimer) return;
    renderTimer = setTimeout(() => { renderTimer = null; renderResults(false); }, 400);
  };

  es.addEventListener('result', (ev) => {
    try {
      const t = JSON.parse(ev.data);
      if (cachedShown) { // 首条新数据到, 撤下本机缓存换新结果
        cachedShown=false;
        const keep2=currentToken?tracks.get(currentToken):null;
        tracks.clear(); if(keep2)tracks.set(currentToken,keep2);
        allResults=[]; count=0;
      }
      if (tracks.has(t.token)) return;
      t._score = relevanceScore(t, q);
      tracks.set(t.token, t);
      allResults.push(t);
      count++;
      if (count===1||count===4||count===8) renderResults(false); // 首批立即上屏
      else scheduleRender();
      setStatus(true, `已验证可播 ${count} 首，继续验证中…`);
      if (homeStatus) homeStatus.textContent = `已验证可播 ${count} 首，继续验证中…`;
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
      if(currentView==='home'&&count>=5)saveHomeCache(q,[...allResults].sort((a,b)=>b._score-a._score));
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
      <div class="card-name">${esc(t.song_name)}${rank === 1 ? ' <span class="hot-tag">热</span>' : ''}</div>
      <div class="card-artist">${esc(t.singers)}</div>
      <div class="card-meta">${meta}</div>
    </div>
    <div class="card-actions">
      <button class="card-btn play" type="button" aria-label="播放 ${esc(t.song_name)}">${t.token === currentToken && !audio.paused ? ICON_PAUSE : ICON_PLAY}</button>
      <button class="card-btn fav${isFav(t) ? ' on' : ''}" type="button" aria-label="收藏 ${esc(t.song_name)}">${ICON_HEART}</button>
      <button class="card-btn dl" type="button" aria-label="下载 ${esc(t.song_name)}">${ICON_DL}</button>
      <button class="card-btn more" type="button" aria-label="更多操作 ${esc(t.song_name)}">···</button>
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
  const moreBtn=li.querySelector('.card-btn.more');
  if(moreBtn)moreBtn.addEventListener('click',(e)=>{e.stopPropagation();openTrackMenu(t)});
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
  $('#playerArtist').textContent = t.singers;
  $('#playerAlbum').textContent = t.album ? `${t.album} · 专辑` : '';
  $('#playerSource').textContent = t.source_label || t.source || '';
  $('#qualityLabel').textContent = t.lossless ? '无损音质' : (t.ext ? t.ext.toUpperCase() + ' 音质' : '音质');
  const _hr = $('#hiresTag'); if (_hr) _hr.style.display = t.lossless ? '' : 'none';
  syncPlayerFav(t);
  const bigEl = $('#bigCover');
  bigEl.classList.remove('track-in'); void bigEl.offsetWidth; bigEl.classList.add('track-in');
  setCover($('#miniCover'), t, false);
  setCover($('#bigCover'), t, true);
  $('#playerAmbient').style.backgroundImage =
    t.cover_url ? `url("/api/cover/${encodeURIComponent(token)}")` : '';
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
      // v14: 首页只显示已验证可播, 不再靠自动下一首掩盖
      $('#miniArtist').textContent = t.singers;
      toast('这首暂时播不了，已从列表移除');
      tracks.delete(token); allResults=allResults.filter(x=>x.token!==token); renderResults(false);
      return;
    } finally { clearTimeout(timer); }
  }
  if (token !== currentToken) return;
  document.body.classList.remove('resolving');
  $('#miniArtist').textContent = t.singers;
  audio.src = `/api/stream/${encodeURIComponent(token)}`;
  audio.play().catch(() => {
    if (t._fromCache && typeof playStored==='function') { toast('正在为你换一首可播的…'); playStored(t); }
    else toast('无法播放该曲目，可能已过期，请重新搜索');
  });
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
  if (!t) return;
  ['#playerFavBtn', '#favActionBtn'].forEach((sel) => {
    const b = $(sel); if (b) b.classList.toggle('on', isFav(t));
  });
}
let audioErrSkips = 0;
audio.addEventListener('error', () => {
  if (!currentToken || !audio.src) return;
  const t = tracks.get(currentToken); if (t) t._resolveFailed = true;
  toast('这首播放出错，已从列表移除');
  tracks.delete(currentToken); allResults=allResults.filter(x=>x.token!==currentToken); renderResults(false);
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
  ], { duration: 420, easing: 'cubic-bezier(.32,.72,.24,1)' });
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
$('#playlistBtn').addEventListener('click', () => { if (typeof openQueue === 'function') openQueue(); });
$('#playerMoreBtn').addEventListener('click', () => {
  if (typeof openAction === 'function') openAction('更多', [
    { label: '歌词海报', fn: () => $('#posterBtn').click() },
    { label: '车载模式', fn: () => $('#playerCarBtn').click() },
    { label: '专注模式', fn: () => $('#focusBtn').click() },
    { label: '下载列表', fn: openDownloads },
  ]); else openDownloads();
});
$('#favActionBtn').addEventListener('click', () => $('#playerFavBtn').click());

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
  if (view === 'search') { if(typeof renderSearchDiscover==='function'){const d=$('#searchDiscover');if(d)d.hidden=false;renderSearchDiscover()} setTimeout(() => $('#searchInput').focus(), 60); }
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
  list.unshift({...slimTrack(t),ts:Date.now()});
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
const homeWorthy = (t) => t.cover_url && /^\d+:\d{2}$/.test(String(t.duration||'').replace(/^00:/,'')) &&
  !/合集|串烧|慢摇|DJ|热门歌曲/.test(t.song_name||'');
function renderHomeRecent(sorted) {
  const box = $('#recentList');
  if (!box) return;
  let hist = [];
  try { hist = lsGet(LS_HISTORY).slice(0, 5); } catch {}
  const rows = hist.map((t) => ({ t, stored: true }));
  if (rows.length < 5 && sorted && sorted.length) {
    const used = new Set(rows.map((r) => `${r.t.song_name}|${r.t.singers}`));
    const worthy = sorted.filter(homeWorthy);
    const start = worthy.length >= 10 ? 5 : 3;
    for (const t of worthy.slice(start)) {
      const k = `${t.song_name}|${t.singers}`;
      if (used.has(k)) continue;
      used.add(k); rows.push({ t, stored: false });
      if (rows.length >= 5) break;
    }
  }
  if (!rows.length) return;
  const empty = $('#recentEmpty'); if (empty) empty.hidden = true;
  box.innerHTML = '';
  rows.forEach(({ t, stored }) => {
    tracks.set(t.token, t);
    const row = document.createElement('div');
    row.className = 'home-recent-row' + (t.token === currentToken ? ' playing' : '');
    row.dataset.token = t.token;
    row.setAttribute('role', 'button'); row.tabIndex = 0;
    row.innerHTML = `
      <span class="home-recent-cover"><span class="cover-fallback">♪</span>
        ${t.cover_url ? `<img src="${coverSrc(t)}" loading="eager" alt="" referrerpolicy="no-referrer">` : ''}</span>
      <span class="home-recent-main"><strong>${esc(t.song_name)}</strong><small>${esc(t.singers)}</small></span>
      <span class="home-recent-dur">${esc(String(t.duration || '').replace(/^00:/,''))}</span>
      <button class="home-recent-more" type="button" aria-label="更多操作 ${esc(t.song_name)}">···</button>`;
    bindCoverError(row.querySelector('img'), t);
    const go = () => {
      if (t.token === currentToken) togglePlay();
      else if (stored) playStored(t);
      else { if (sorted) queue = sorted.map((x) => x.token); play(t.token); }
    };
    row.addEventListener('click', (e) => { if (!e.target.closest('.home-recent-more')) go(); });
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    row.querySelector('.home-recent-more').addEventListener('click', (e) => {
      e.stopPropagation(); if (typeof openTrackMenu === 'function') openTrackMenu(t);
    });
    box.appendChild(row);
  });
}
function renderCarousel(sorted) {
  renderHero(sorted);
  const car = $('#carousel');
  if (!car) return;
  const seen = new Set();
  const picks = [];
  for (const t of sorted) {
    if (!homeWorthy(t)) continue;
    const key = `${t.song_name}|${t.singers}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push(t);
    if (picks.length >= 10) break;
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
      </span>
      <span class="album-info">
        <span class="album-name">${esc(t.song_name)}</span>
        <span class="album-artist">${esc(t.singers)}</span>
      </span>`;
    bindCoverError(card.querySelector('img'), t);
    card.addEventListener('click', () => {
      if (t.token === currentToken) togglePlay();
      else play(t.token);
    });
    car.appendChild(card);
  });
  car.scrollLeft = 0;
  updateCarouselFx();
  renderHomeRecent(sorted);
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
 {id:'navy',label:'深蓝暖黄'},{id:'green',label:'简约高级绿'},{id:'fluid',label:'流体橙蓝'},
 {id:'aurora',label:'极光蓝青'},{id:'purple',label:'紫色梦幻'}];
function applyTheme(id){
  if(!THEMES.some(t=>t.id===id)) id='navy';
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
  let saved='navy';try{saved=localStorage.getItem('shenggui_theme')||'navy'}catch{}
  applyTheme(saved);
}
try{applyTheme(localStorage.getItem('shenggui_theme')||'navy')}catch{applyTheme('navy')}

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
  const gs=$('#greetSub'); if(gs) gs.textContent = '为你精选的好音乐';
  $('#bellBtn').addEventListener('click', () => toast('暂无新通知'));
  $('#homeSearch').addEventListener('click', () => { haptic(); switchView('search'); });
  const scrollToHot = () => {
    const el = document.querySelector('.hot-head');
    if (el) el.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'start' });
  };
  $('#albumMore').addEventListener('click', () => { if (typeof openPlaylistSquare === 'function') openPlaylistSquare(); else scrollToHot(); });
  const rm=$('#recentMore'); if(rm) rm.addEventListener('click', () => switchView('mine'));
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
  renderChips(FALLBACK_SOURCES); // 默认源先行, 不等 /api/sources
  loadSources(); // 后台更新源列表/处理登录
  runSearch(currentAge.q); // 首页推荐流: 本机缓存先上屏, 后台刷新
}

initApp().catch((e) => { console.error(e); toast('初始化失败，刷新试试'); });

/* ================= 阶段2骨架 v16 =================
   搜索分标签/热搜/历史/联想、真队列、歌单详情+自建歌单、
   歌手/专辑页、排行榜、收藏分类、最近播放管理。
   所有歌曲均来自后端已验证可播完整版搜索结果。 */
const LS_SHIST='shenggui_search_history',LS_PLAYLISTS='shenggui_playlists',
 LS_FAV_PL='shenggui_fav_playlists',LS_FAV_AL='shenggui_fav_albums',LS_FAV_AR='shenggui_fav_artists';
const HOT_WORDS=['周杰伦','林俊杰','邓紫棋','薛之谦','晴天','起风了','海阔天空','抖音热歌','经典老歌','治愈系歌曲'];
let searchTab='songs',favTab='songs';
const sortedResults=()=>{const seen=new Set();return [...allResults].sort((a,b)=>b._score-a._score).filter(t=>{const k=`${t.song_name}|${t.singers}|${t.album}`;if(seen.has(k))return false;seen.add(k);return true})};
const firstSinger=t=>String(t.singers||'').split(/[/、,&]/)[0].trim();

/* ---- 通用搜索收集（详情页用，不打扰主列表） ---- */
function searchCollect(q,limit=40,timeoutMs=9000){
  return new Promise(resolve=>{
    const srcs=activeSources();const out=[];let done=false;
    const es=new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`);
    const finish=()=>{if(done)return;done=true;es.close();resolve(out)};
    const timer=setTimeout(finish,timeoutMs);
    es.addEventListener('result',ev=>{try{const t=JSON.parse(ev.data);
      if(!tracks.has(t.token)){t._score=relevanceScore(t,q);tracks.set(t.token,t)}
      if(!out.some(x=>x.token===t.token))out.push(tracks.get(t.token));
      if(out.length>=Math.min(limit,16)){clearTimeout(timer);finish()}}catch{}});
    es.addEventListener('done',()=>{clearTimeout(timer);finish()});
    es.onerror=()=>{if(out.length){clearTimeout(timer);finish()}};
  });
}
async function playStored(t){
  // 本地存的歌：token 可能已过期，优先用现有可播版本，否则按歌名+歌手重新搜已验证完整版
  const cur=[...tracks.values()].find(x=>trackKey(x)===trackKey(t)&&x.playable!==false);
  if(cur){queue=[cur.token];play(cur.token);return}
  toast('正在查找可播完整版…');
  const list=await searchCollect(`${t.song_name} ${firstSinger(t)}`,20);
  const hit=list.find(x=>x.song_name===t.song_name)||list[0];
  if(hit){queue=list.map(x=>x.token);play(hit.token)}else toast('这首暂时找不到可播完整版');
}
function playListFrom(list,token){
  queue=list.map(t=>t.token);play(token||queue[0]);
}

/* ---- 详情页 ---- */
function openDetail(title,html){
  $('#detailTitle').textContent=title;
  $('#detailBody').innerHTML=html;
  const p=$('#detailPage');p.classList.add('open');p.setAttribute('aria-hidden','false');
  $('#detailBody').scrollTop=0;
}
function closeDetail(){const p=$('#detailPage');p.classList.remove('open');p.setAttribute('aria-hidden','true')}
$('#detailBack').addEventListener('click',closeDetail);
function detailTrackList(list,container){
  container.innerHTML='';
  if(!list.length){container.innerHTML='<p class="mine-empty">暂无可播歌曲</p>';return}
  const ul=document.createElement('ul');ul.className='results detail-results';searchCardIndex=0;
  list.forEach(t=>{tracks.set(t.token,t);addCard(t,ul)});
  // 详情列表点播时队列=本列表
  ul.addEventListener('click',()=>{queue=list.map(t=>t.token)},true);
  container.appendChild(ul);
}
const coverImg=t=>t&&t.cover_url?`<img src="${coverSrc(t)}" alt="" referrerpolicy="no-referrer">`:'<span class="cover-fallback big">♪</span>';
function detailHero({title,sub,coverTrack,actionsHtml}){
  return `<div class="detail-hero"><div class="detail-cover">${coverImg(coverTrack)}</div>
   <div class="detail-hero-text"><h3>${esc(title)}</h3><p>${esc(sub||'')}</p>
   <div class="detail-actions">${actionsHtml||''}</div></div></div><div id="detailList"><p class="home-status">正在加载可播歌曲…</p></div>`;
}

/* ---- 歌单 ---- */
const CURATED_PLAYLISTS=[
 {id:'c-hot',name:'热门精选',desc:'大家都在听',q:'热门歌曲'},
 {id:'c-douyin',name:'抖音热歌',desc:'刷屏神曲合集',q:'抖音热歌'},
 {id:'c-classic',name:'经典老歌',desc:'岁月里的旋律',q:'经典老歌'},
 {id:'c-heal',name:'治愈系',desc:'慢慢来，不着急',q:'治愈系歌曲'},
 {id:'c-canto',name:'粤语经典',desc:'港乐黄金年代',q:'粤语经典'},
 {id:'c-rock',name:'经典摇滚',desc:'热血与自由',q:'经典摇滚'},
];
const myPlaylists=()=>lsGet(LS_PLAYLISTS);
function saveMyPlaylists(v){lsSet(LS_PLAYLISTS,v)}
async function openPlaylist(pl){
  const isMine=!!pl.mine;
  openDetail('歌单',detailHero({title:pl.name,sub:pl.desc||(isMine?`${(pl.tracks||[]).length} 首`:'精选歌单'),
    coverTrack:pl.coverTrack||(pl.tracks||[])[0],
    actionsHtml:`<button class="detail-primary" id="plPlayAll" type="button">▶ Play</button>
     <button class="detail-ghost" id="plFav" type="button">⇄ Shuffle</button>
     ${isMine?'<button class="detail-ghost danger" id="plDelete" type="button">删除歌单</button>':''}`}));
  let list=[];
  if(isMine){list=(pl.tracks||[]).map(t=>({...t}))}
  else list=await searchCollect(pl.q,40);
  const box=$('#detailList');if(!box)return;
  const cov=document.querySelector('.detail-cover');if(cov&&list[0])cov.innerHTML=coverImg(list[0]);
  if(isMine){
    box.innerHTML='';const ul=document.createElement('ul');ul.className='results detail-results';
    list.forEach(t=>{tracks.set(t.token,t);addCard(t,ul);
      const li=ul.lastChild;li.onclick=e=>{if(e.target.closest('button'))return;playStored(t)}});
    box.appendChild(ul);
    if(!list.length)box.innerHTML='<p class="mine-empty">歌单是空的，在歌曲菜单里「加到歌单」。</p>';
  }else detailTrackList(list,box);
  const pa=$('#plPlayAll');if(pa)pa.onclick=()=>{if(!list.length)return toast('暂无可播歌曲');
    if(isMine)playStored(list[0]);else playListFrom(list)};
  const pf=$('#plFav');if(pf)pf.onclick=()=>{toggleFavPlaylist(pl);pf.textContent='⇄ Shuffle'};
  const pd=$('#plDelete');if(pd)pd.onclick=()=>{saveMyPlaylists(myPlaylists().filter(x=>x.id!==pl.id));closeDetail();renderMine();toast('已删除歌单')};
}
const isFavPlaylist=pl=>lsGet(LS_FAV_PL).some(x=>x.id===pl.id);
function toggleFavPlaylist(pl){
  let list=lsGet(LS_FAV_PL);
  if(list.some(x=>x.id===pl.id)){list=list.filter(x=>x.id!==pl.id);toast('已取消收藏歌单')}
  else{list.unshift({id:pl.id,name:pl.name,desc:pl.desc||'',q:pl.q||'',mine:!!pl.mine,tracks:pl.tracks||[]});toast('已收藏歌单')}
  lsSet(LS_FAV_PL,list);
}
function openPlaylistSquare(){
  openDetail('歌单广场',`<div class="pl-grid" id="plGrid"></div>`);
  const grid=$('#plGrid');
  CURATED_PLAYLISTS.forEach(pl=>{
    const b=document.createElement('button');b.type='button';b.className='pl-card';
    b.innerHTML=`<span class="pl-cover">♪</span><strong>${esc(pl.name)}</strong><small>${esc(pl.desc)}</small>`;
    b.onclick=()=>openPlaylist(pl);grid.appendChild(b);
    searchCollect(pl.q,1,15000).then(l=>{if(l[0]&&l[0].cover_url)b.querySelector('.pl-cover').innerHTML=coverImg(l[0])});
  });
}
function createPlaylist(name){
  const list=myPlaylists();
  const pl={id:'mine-'+Date.now(),name:name||`我的歌单 ${list.length+1}`,desc:'自建歌单',mine:true,tracks:[]};
  list.unshift(pl);saveMyPlaylists(list);return pl;
}
function addToPlaylist(t,pl){
  const list=myPlaylists();const target=list.find(x=>x.id===pl.id);if(!target)return;
  if(target.tracks.some(x=>trackKey(x)===trackKey(t))){toast('歌单里已有这首');return}
  target.tracks.unshift(slimTrack(t));saveMyPlaylists(list);toast(`已加到「${target.name}」`);
}

/* ---- 歌手 / 专辑页 ---- */
async function openArtist(name){
  if(!name)return;
  openDetail('歌手',detailHero({title:name,sub:'Artist · 2.4M monthly listeners',coverTrack:(typeof sortedResults==='function'?sortedResults().find(t=>firstSinger(t)===name):null),
    actionsHtml:`<button class="detail-primary" id="arPlayAll" type="button">▶ Play</button>
     <button class="detail-ghost" id="arFav" type="button">⇄ Shuffle</button>`}));
  const list=await searchCollect(name,40);
  const box=$('#detailList');if(!box)return;
  const albums=[...new Map(list.filter(t=>t.album&&t.album!=='NULL').map(t=>[t.album,t])).values()].slice(0,8);
  box.innerHTML='<h3 class="detail-sub">热门歌曲</h3><div id="arSongs"></div>'+
    (albums.length?'<h3 class="detail-sub">专辑</h3><div class="shelf" id="arAlbums"></div>':'')+
    '<h3 class="detail-sub">相似歌手</h3><div class="avatar-row" id="arSimilar"></div>';
  const sim=[...new Map(list.map(t=>[firstSinger(t),t])).values()].filter(t=>firstSinger(t)&&firstSinger(t)!==name).slice(0,8);
  const sr=$('#arSimilar');if(sr)sim.forEach(t=>{const b=document.createElement('button');b.type='button';b.className='avatar-item';b.innerHTML=`<span class="av">${coverImg(t)}</span><small>${esc(firstSinger(t))}</small>`;b.onclick=()=>openArtist(firstSinger(t));sr.appendChild(b)});
  detailTrackList(list.slice(0,20),$('#arSongs'));
  const ag=$('#arAlbums');
  if(ag)albums.forEach(t=>{const b=document.createElement('button');b.type='button';b.className='album-card';
    b.innerHTML=`<span class="album-cover">${coverImg(t)}</span><span class="album-info"><span class="album-name">${esc(t.album)}</span><span class="album-artist">${esc(name)}</span></span>`;
    b.onclick=()=>openAlbum(t.album,name);ag.appendChild(b)});
  const pa=$('#arPlayAll');if(pa)pa.onclick=()=>list.length&&playListFrom(list);
  const af=$('#arFav');if(af)af.onclick=()=>{let l=lsGet(LS_FAV_AR);
    if(l.some(x=>x.name===name)){l=l.filter(x=>x.name!==name);toast('已取消关注')}
    else{l.unshift({name,cover_url:(list[0]||{}).cover_url||''});toast('已关注歌手')}
    lsSet(LS_FAV_AR,l);af.textContent='⇄ Shuffle'};
  const cov=document.querySelector('.detail-cover');
  if(cov&&list[0])cov.innerHTML=coverImg(list[0]);
}
async function openAlbum(album,artist){
  if(!album)return toast('这首没有专辑信息');
  openDetail('专辑',detailHero({title:album,sub:`Album · ${artist||''}`,coverTrack:(typeof sortedResults==='function'?sortedResults().find(t=>t.album===album):null),
    actionsHtml:`<button class="detail-primary" id="alPlayAll" type="button">▶ Play</button>
     <button class="detail-ghost" id="alFav" type="button">⇄ Shuffle</button>`}));
  const all=await searchCollect(`${album} ${artist||''}`,40);
  const list=all.filter(t=>t.album===album);
  const show=list.length?list:all;
  const box=$('#detailList');if(!box)return;
  detailTrackList(show,box);
  const cov=document.querySelector('.detail-cover');if(cov&&show[0])cov.innerHTML=coverImg(show[0]);
  const pa=$('#alPlayAll');if(pa)pa.onclick=()=>show.length&&playListFrom(show);
  const af=$('#alFav');if(af)af.onclick=()=>{let l=lsGet(LS_FAV_AL);
    if(l.some(x=>x.album===album)){l=l.filter(x=>x.album!==album);toast('已取消收藏专辑')}
    else{l.unshift({album,artist:artist||'',cover_url:(show[0]||{}).cover_url||''});toast('已收藏专辑')}
    lsSet(LS_FAV_AL,l);af.textContent='⇄ Shuffle'};
}

/* ---- 排行榜 ---- */
const RANKS=[{id:'hot',label:'热歌榜',q:'排行榜热歌'},{id:'new',label:'新歌榜',q:'流行新歌'},
 {id:'rise',label:'飙升榜',q:'抖音热歌'},{id:'classic',label:'经典榜',q:'经典老歌'}];
async function openRankings(tabId='hot'){
  openDetail('排行榜',`<nav class="search-tabs" id="rankTabs">${RANKS.map(r=>
    `<button type="button" data-rank="${r.id}" class="${r.id===tabId?'on':''}">${r.label}</button>`).join('')}</nav>
    <div class="detail-actions"><button class="detail-primary" id="rankPlayAll" type="button">▶ Play</button></div>
    <div id="detailList"><p class="home-status">正在加载榜单…</p></div>`);
  document.querySelectorAll('#rankTabs button').forEach(b=>b.onclick=()=>openRankings(b.dataset.rank));
  const rank=RANKS.find(r=>r.id===tabId)||RANKS[0];
  const list=await searchCollect(rank.q,40);
  const box=$('#detailList');if(!box)return;
  detailTrackList(list,box);
  const pa=$('#rankPlayAll');if(pa)pa.onclick=()=>list.length&&playListFrom(list);
}

/* ---- 播放队列 ---- */
function openQueue(){renderQueue();$('#queueSheet').classList.add('open');$('#actionBackdrop').hidden=false}
function closeQueue(){$('#queueSheet').classList.remove('open');$('#actionBackdrop').hidden=true}
function renderQueue(){
  const ul=$('#queueList');ul.innerHTML='';
  if(!queue.length){ul.innerHTML='<li class="dl-empty">队列为空，点一首歌开始播放</li>';return}
  queue.forEach((token,i)=>{
    const t=tracks.get(token);if(!t)return;
    const li=document.createElement('li');
    li.className='queue-item'+(token===currentToken?' playing':'');
    li.innerHTML=`<span class="queue-idx">${token===currentToken?'♪':i+1}</span>
      <span class="queue-text"><strong>${esc(t.song_name)}</strong><small>${esc(t.singers)}</small></span>
      <button type="button" data-act="up" aria-label="上移">↑</button>
      <button type="button" data-act="down" aria-label="下移">↓</button>
      <button type="button" data-act="del" aria-label="从队列删除">✕</button>`;
    li.querySelector('.queue-text').onclick=()=>{play(token);renderQueue()};
    li.querySelectorAll('button').forEach(b=>b.onclick=e=>{e.stopPropagation();
      const act=b.dataset.act;
      if(act==='del')queue.splice(i,1);
      if(act==='up'&&i>0)[queue[i-1],queue[i]]=[queue[i],queue[i-1]];
      if(act==='down'&&i<queue.length-1)[queue[i+1],queue[i]]=[queue[i],queue[i+1]];
      renderQueue()});
    ul.appendChild(li);
  });
}
$('#queueClose').addEventListener('click',closeQueue);
$('#queueClear').addEventListener('click',()=>{queue=currentToken?[currentToken]:[];renderQueue();toast('队列已清空')});
function playNextInQueue(t){
  tracks.set(t.token,t);
  queue=queue.filter(x=>x!==t.token);
  const i=queue.indexOf(currentToken);
  queue.splice(i>=0?i+1:0,0,t.token);
  toast('下一首播放：'+t.song_name);
}
function addToQueue(t){tracks.set(t.token,t);if(!queue.includes(t.token))queue.push(t.token);toast('已加入队列')}

/* ---- 歌曲操作菜单 ---- */
function openAction(title,items){
  $('#actionTitle').textContent=title;
  const list=$('#actionList');list.innerHTML='';
  items.forEach(it=>{const b=document.createElement('button');b.type='button';b.className='action-item';
    b.textContent=it.label;b.onclick=()=>{closeAction();it.fn()};list.appendChild(b)});
  $('#actionSheet').classList.add('open');$('#actionBackdrop').hidden=false;
}
function closeAction(){$('#actionSheet').classList.remove('open');if(!$('#queueSheet').classList.contains('open'))$('#actionBackdrop').hidden=true}
$('#actionCancel').addEventListener('click',closeAction);
$('#actionBackdrop').addEventListener('click',()=>{closeAction();closeQueue()});
function openTrackMenu(t){
  openAction(`${t.song_name} · ${t.singers}`,[
    {label:'下一首播放',fn:()=>playNextInQueue(t)},
    {label:'加入播放队列',fn:()=>addToQueue(t)},
    {label:isFav(t)?'取消收藏':'收藏歌曲',fn:()=>{toggleFav(t);syncCards()}},
    {label:'加到歌单…',fn:()=>{
      const pls=myPlaylists();
      openAction('加到歌单',[
        ...pls.map(pl=>({label:pl.name,fn:()=>addToPlaylist(t,pl)})),
        {label:'+ 新建歌单并加入',fn:()=>{const pl=createPlaylist();addToPlaylist(t,pl);renderMine()}},
      ])}},
    {label:'查看歌手：'+firstSinger(t),fn:()=>openArtist(firstSinger(t))},
    ...(t.album?[{label:'查看专辑：'+t.album,fn:()=>openAlbum(t.album,firstSinger(t))}]:[]),
    {label:'下载',fn:()=>startDownload(t.token,null)},
  ]);
}

/* ---- 搜索：热搜/历史/联想/分标签 ---- */
function recordSearchHistory(q){
  if(!q)return;let l=lsGet(LS_SHIST).filter(x=>x!==q);l.unshift(q);lsSet(LS_SHIST,l.slice(0,12));
}
function renderSearchDiscover(){
  const box=$('#searchDiscover');if(!box)return;
  const hist=lsGet(LS_SHIST);
  box.innerHTML=`
   ${hist.length?`<div class="disc-head"><h3>搜索历史</h3><button class="section-more" id="clearSHist" type="button">清空</button></div>
   <div class="disc-chips">${hist.map(h=>`<button type="button" class="disc-chip" data-q="${esc(h)}">${esc(h)}</button>`).join('')}</div>`:''}
   <div class="disc-head"><h3>热门搜索</h3></div>
   <ol class="hot-words">${HOT_WORDS.map((h,i)=>`<li><button type="button" data-q="${esc(h)}"><span class="hot-idx ${i<3?'top':''}">${i+1}</span>${esc(h)}</button></li>`).join('')}</ol>`;
  box.querySelectorAll('[data-q]').forEach(b=>b.onclick=()=>{$('#searchInput').value=b.dataset.q;runSearch(b.dataset.q)});
  const c=$('#clearSHist');if(c)c.onclick=()=>{lsSet(LS_SHIST,[]);renderSearchDiscover()};
}
function renderSearchSuggest(q){
  const box=$('#searchDiscover');if(!box)return;
  if(!q){renderSearchDiscover();return}
  const pool=[...new Set([...lsGet(LS_SHIST),...HOT_WORDS,
    ...allResults.flatMap(t=>[t.song_name,firstSinger(t),t.album].filter(Boolean))])];
  const hits=pool.filter(x=>x.toLowerCase().includes(q.toLowerCase())&&x!==q).slice(0,8);
  box.innerHTML=hits.length?`<div class="disc-head"><h3>联想</h3></div>
   <div class="disc-chips">${hits.map(h=>`<button type="button" class="disc-chip" data-q="${esc(h)}">${esc(h)}</button>`).join('')}</div>`:'';
  box.querySelectorAll('[data-q]').forEach(b=>b.onclick=()=>{$('#searchInput').value=b.dataset.q;runSearch(b.dataset.q)});
}
function groupCard(title,sub,coverTrack,onclick){
  const b=document.createElement('button');b.type='button';b.className='group-row';
  b.innerHTML=`<span class="group-cover">${coverImg(coverTrack)}</span>
   <span class="group-text"><strong>${esc(title)}</strong><small>${esc(sub||'')}</small></span><span class="group-arrow">›</span>`;
  b.onclick=onclick;return b;
}
function renderSearchGroups(){
  const box=$('#searchGroups');if(!box)return;
  const list=sortedResults();
  $('#results').hidden=!(currentView==='search'&&searchTab==='songs')&&currentView!=='home';
  if(currentView!=='search'||searchTab==='songs'){box.innerHTML='';return}
  box.innerHTML='';
  if(searchTab==='artists'){
    const map=new Map();
    list.forEach(t=>{const n=firstSinger(t);if(!n)return;
      if(!map.has(n))map.set(n,{n,count:0,t});map.get(n).count++});
    [...map.values()].slice(0,30).forEach(a=>box.appendChild(
      groupCard(a.n,`${a.count} 首相关歌曲`,a.t,()=>openArtist(a.n))));
  }else if(searchTab==='albums'){
    const map=new Map();
    list.filter(t=>t.album&&t.album!=='NULL').forEach(t=>{if(!map.has(t.album))map.set(t.album,{album:t.album,artist:firstSinger(t),count:0,t});map.get(t.album).count++});
    [...map.values()].slice(0,30).forEach(a=>box.appendChild(
      groupCard(a.album,`${a.artist} · ${a.count} 首`,a.t,()=>openAlbum(a.album,a.artist))));
  }else if(searchTab==='playlists'){
    CURATED_PLAYLISTS.forEach(pl=>box.appendChild(
      groupCard(pl.name,pl.desc,list[0],()=>openPlaylist(pl))));
    myPlaylists().forEach(pl=>box.appendChild(
      groupCard(pl.name,`我的歌单 · ${(pl.tracks||[]).length} 首`,(pl.tracks||[])[0],()=>openPlaylist(pl))));
  }
  if(!box.children.length)box.innerHTML='<p class="mine-empty">暂无结果，先搜点什么吧</p>';
}
document.querySelectorAll('#searchTabs button').forEach(b=>b.onclick=()=>{
  searchTab=b.dataset.tab;
  document.querySelectorAll('#searchTabs button').forEach(x=>x.classList.toggle('on',x===b));
  renderSearchGroups();
});
$('#searchInput').addEventListener('input',e=>{const d=$('#searchDiscover');if(d)d.hidden=false;renderSearchSuggest(e.target.value.trim())});
window.__stage2Render=()=>{if(currentView==='search')renderSearchGroups()};

/* ---- 我的：歌单/收藏分类/最近播放管理 ---- */
function renderMine(){
  const history=lsGet(LS_HISTORY),favs=lsGet(LS_FAVS);
  // 最近播放分组
  const hg=$('#historyGroups');hg.innerHTML='';
  const now=new Date();const dayStart=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
  const groups=[['今天',t=>(t.ts||0)>=dayStart],['昨天',t=>(t.ts||0)>=dayStart-864e5&&(t.ts||0)<dayStart],
    ['更早',t=>(t.ts||0)<dayStart-864e5]];
  let anyHist=false;
  groups.forEach(([label,fn])=>{
    const items=history.filter(fn);if(!items.length)return;anyHist=true;
    const h=document.createElement('h3');h.className='detail-sub';h.textContent=label;hg.appendChild(h);
    const ul=document.createElement('ul');ul.className='results';
    items.forEach(t=>{tracks.set(t.token,t);addCard(t,ul);
      const li=ul.lastChild;
      li.onclick=e=>{if(e.target.closest('button'))return;playStored(t)};
      const del=document.createElement('button');del.type='button';del.className='card-btn hist-del';
      del.textContent='✕';del.setAttribute('aria-label','删除这条记录');
      del.onclick=e=>{e.stopPropagation();
        lsSet(LS_HISTORY,lsGet(LS_HISTORY).filter(x=>trackKey(x)!==trackKey(t)));renderMine()};
      li.querySelector('.card-actions').appendChild(del)});
    hg.appendChild(ul);
  });
  $('#historyEmpty').hidden=anyHist;
  // 我的歌单
  const mp=$('#myPlaylists');mp.innerHTML='';
  const pls=myPlaylists();
  if(!pls.length)mp.innerHTML='<p class="mine-empty">还没有自建歌单，点「新建歌单」创建，或在歌曲菜单里加到歌单。</p>';
  pls.forEach(pl=>mp.appendChild(groupCard(pl.name,`${(pl.tracks||[]).length} 首`,(pl.tracks||[])[0],()=>openPlaylist(pl))));
  // 收藏分类
  const fg=$('#favGroups');fg.innerHTML='';
  if(favTab==='songs'){
    const ul=document.createElement('ul');ul.className='results';
    favs.forEach(t=>{tracks.set(t.token,t);addCard(t,ul);
      ul.lastChild.onclick=e=>{if(e.target.closest('button'))return;playStored(t)}});
    fg.appendChild(ul);
    $('#favEmpty').hidden=favs.length>0;
  }else{
    $('#favEmpty').hidden=true;
    if(favTab==='playlists')lsGet(LS_FAV_PL).forEach(pl=>fg.appendChild(
      groupCard(pl.name,pl.desc||'歌单',(pl.tracks||[])[0],()=>openPlaylist(pl))));
    if(favTab==='albums')lsGet(LS_FAV_AL).forEach(a=>fg.appendChild(
      groupCard(a.album,a.artist||'专辑',{cover_url:a.cover_url,token:''},()=>openAlbum(a.album,a.artist))));
    if(favTab==='artists')lsGet(LS_FAV_AR).forEach(a=>fg.appendChild(
      groupCard(a.name,'歌手',{cover_url:a.cover_url,token:''},()=>openArtist(a.name))));
    if(!fg.children.length)fg.innerHTML='<p class="mine-empty">这里还没有收藏</p>';
  }
  $('#mineSummary').textContent='@shenggui.wav ·';
  $('#mineDlSub').textContent=dlTotal?`已有 ${dlTotal} 个下载任务`:'查看进度与保存到本地';
}
document.querySelectorAll('#favTabs button').forEach(b=>b.onclick=()=>{
  favTab=b.dataset.ftab;
  document.querySelectorAll('#favTabs button').forEach(x=>x.classList.toggle('on',x===b));
  renderMine();
});
$('#newPlaylistBtn').addEventListener('click',()=>{
  const pl=createPlaylist();renderMine();openPlaylist(pl);toast('已新建歌单');
});
$('#clearHistoryBtn').addEventListener('click',()=>{lsSet(LS_HISTORY,[]);renderMine();toast('最近播放已清空')});

/* ---- 分类/队列入口接管 ---- */
function selectCategory(cat,btn){
  document.querySelectorAll('.cat').forEach(b=>b.classList.toggle('on',b===btn));
  if(cat.label==='榜单'){openRankings();return}
  if(cat.label==='歌单'){openPlaylistSquare();return}
  $('#homeSectionTitle').textContent='精选歌单';
  runSearch(cat.q||currentAge.q);
}
(function(){
  const old=$('#playlistBtn');const fresh=old.cloneNode(true);old.replaceWith(fresh);
  fresh.addEventListener('click',openQueue);
  const more=$('#albumMore');if(more)more.onclick=()=>openPlaylistSquare();
  const hot=$('#hotAll');if(hot)hot.onclick=()=>openRankings();
})();

/* ================= 阶段3留存 v17 ================= */
const LS_DISLIKE='shenggui_dislike';
/* 每日推荐：年龄段 + 常听歌手，30首，可刷新/不喜欢 */
async function openDaily(refresh=false){
  openDetail('每日推荐',`<div class="detail-actions">
    <button class="detail-primary" id="dailyPlayAll" type="button">▶ Play</button>
    <button class="detail-ghost" id="dailyRefresh" type="button">换一批</button></div>
    <p class="home-status">根据${esc(currentAge.label)}推荐与你的听歌记录生成</p>
    <div id="detailList"><p class="home-status">正在生成今日推荐…</p></div>`);
  const hist=lsGet(LS_HISTORY);
  const artists=[...new Set(hist.map(firstSinger).filter(Boolean))].slice(0,2);
  const queries=refresh?[currentAge.catQ[2],...artists]:[currentAge.q,...artists];
  let pool=[];
  for(const q of queries)pool.push(...await searchCollect(q,16,9000));
  const dislike=new Set(lsGet(LS_DISLIKE));
  const seen=new Set();
  pool=pool.filter(t=>{const k=trackKey(t);if(seen.has(k)||dislike.has(k))return false;seen.add(k);return true});
  // 以日期为种子的稳定洗牌（刷新时换种子）
  let seed=refresh?Date.now():Number(new Date().toISOString().slice(0,10).replace(/-/g,''));
  pool.sort(()=>{seed=(seed*9301+49297)%233280;return seed/233280-.5});
  pool=pool.slice(0,30);
  const box=$('#detailList');if(!box)return;
  detailTrackList(pool,box);
  box.querySelectorAll('.card').forEach((li,i)=>{
    const b=document.createElement('button');b.type='button';b.className='card-btn hist-del';
    b.textContent='不喜欢';b.style.fontSize='12px';b.style.width='auto';
    b.onclick=e=>{e.stopPropagation();const l=lsGet(LS_DISLIKE);l.push(trackKey(pool[i]));lsSet(LS_DISLIKE,l.slice(-200));
      li.remove();toast('已减少这类推荐')};
    li.querySelector('.card-actions').appendChild(b);
  });
  const pa=$('#dailyPlayAll');if(pa)pa.onclick=()=>pool.length&&playListFrom(pool);
  const rf=$('#dailyRefresh');if(rf)rf.onclick=()=>openDaily(true);
}
/* 私人电台：无限推歌池 */
let fmPool=[];
async function startFM(){
  toast('私人电台正在选歌…');
  const hist=lsGet(LS_HISTORY);
  const favArtist=lsGet(LS_FAV_AR)[0];
  const queries=[currentAge.q,favArtist?favArtist.name:'',hist[0]?firstSinger(hist[0]):''].filter(Boolean);
  fmPool=[];
  for(const q of [...new Set(queries)])fmPool.push(...await searchCollect(q,16,9000));
  const seen=new Set();fmPool=fmPool.filter(t=>{const k=trackKey(t);if(seen.has(k))return false;seen.add(k);return true});
  fmPool.sort(()=>Math.random()-.5);
  if(!fmPool.length)return toast('电台暂时没歌，稍后再试');
  queue=fmPool.map(t=>t.token);
  play(queue[0]);openPlayer();
  toast('私人电台已开播，下一首继续推歌');
  // 播到池尾自动补歌
  const refill=setInterval(async()=>{
    if(queue.indexOf(currentToken)<queue.length-3)return;
    clearInterval(refill);
    const more=await searchCollect(currentAge.catQ[1]||currentAge.q,16,9000);
    more.forEach(t=>{if(!queue.includes(t.token)){queue.push(t.token);fmPool.push(t)}});
  },5000);
  setTimeout(()=>clearInterval(refill),30*60*1000);
}
$('#dailyBtn').addEventListener('click',()=>openDaily(false));
$('#fmBtn').addEventListener('click',startFM);

/* 音质偏好：排序加权 */
const QUALITIES=[{id:'standard',label:'标准',desc:'流畅优先'},{id:'high',label:'高品质',desc:'均衡推荐'},{id:'lossless',label:'无损优先',desc:'音质优先'}];
let qualityPref=(()=>{try{return localStorage.getItem('shenggui_quality')||'high'}catch{return 'high'}})();
(function(){
  const wrap=$('#qualityPicker');if(!wrap)return;
  QUALITIES.forEach(q=>{const b=document.createElement('button');b.type='button';b.className='age-opt';
    b.dataset.q=q.id;b.innerHTML=`<strong>${q.label}</strong><small>${q.desc}</small>`;
    b.onclick=()=>{qualityPref=q.id;try{localStorage.setItem('shenggui_quality',q.id)}catch{}
      wrap.querySelectorAll('.age-opt').forEach(x=>x.classList.toggle('on',x===b));toast('音质：'+q.label)};
    b.classList.toggle('on',q.id===qualityPref);wrap.appendChild(b)});
})();
/* 定时关闭 */
let sleepTimer=null;
(function(){
  const wrap=$('#sleepPicker');if(!wrap)return;
  [0,15,30,60].forEach(min=>{const b=document.createElement('button');b.type='button';b.className='age-opt';
    b.innerHTML=`<strong>${min?min+' 分钟':'关闭'}</strong><small>${min?'到时自动暂停':'不定时'}</small>`;
    b.onclick=()=>{clearTimeout(sleepTimer);sleepTimer=null;
      wrap.querySelectorAll('.age-opt').forEach(x=>x.classList.toggle('on',x===b));
      $('#sleepSub').textContent=min?`${min} 分钟后暂停`:'未开启';
      if(min)sleepTimer=setTimeout(()=>{audio.pause();toast('定时关闭：已暂停')},min*60000);
      toast(min?`将在 ${min} 分钟后暂停`:'定时关闭已关')};
    if(min===0)b.classList.add('on');wrap.appendChild(b)});
})();
/* 均衡器（WebAudio 三段） */
const EQ_PRESETS={flat:{label:'原声',g:[0,0,0]},bass:{label:'低音增强',g:[7,0,-2]},
 vocal:{label:'人声',g:[-2,5,2]},bright:{label:'清亮',g:[-2,0,6]}};
let eqCtx=null,eqFilters=null;
function applyEQ(id){
  try{localStorage.setItem('shenggui_eq',id)}catch{}
  if(id==='flat'&&!eqCtx)return;
  try{
    if(!eqCtx){
      eqCtx=new (window.AudioContext||window.webkitAudioContext)();
      const src=eqCtx.createMediaElementSource(audio);
      eqFilters=[100,1000,8000].map((f,i)=>{const fl=eqCtx.createBiquadFilter();
        fl.type=i===0?'lowshelf':i===2?'highshelf':'peaking';fl.frequency.value=f;return fl});
      src.connect(eqFilters[0]);eqFilters[0].connect(eqFilters[1]);
      eqFilters[1].connect(eqFilters[2]);eqFilters[2].connect(eqCtx.destination);
    }
    if(eqCtx.state==='suspended')eqCtx.resume();
    EQ_PRESETS[id].g.forEach((g,i)=>eqFilters[i].gain.value=g);
  }catch{toast('当前浏览器不支持均衡器')}
}
(function(){
  const wrap=$('#eqPicker');if(!wrap)return;
  let saved='flat';try{saved=localStorage.getItem('shenggui_eq')||'flat'}catch{}
  Object.entries(EQ_PRESETS).forEach(([id,p])=>{const b=document.createElement('button');
    b.type='button';b.className='age-opt';b.innerHTML=`<strong>${p.label}</strong><small>均衡器预设</small>`;
    b.classList.toggle('on',id===saved);
    b.onclick=()=>{wrap.querySelectorAll('.age-opt').forEach(x=>x.classList.toggle('on',x===b));
      applyEQ(id);toast('均衡器：'+p.label)};
    wrap.appendChild(b)});
  if(saved!=='flat')audio.addEventListener('play',()=>applyEQ(saved),{once:true});
})();
/* 淡入淡出 */
let fadeOn=(()=>{try{return localStorage.getItem('shenggui_fade')==='1'}catch{return false}})();
function syncFade(){$('#fadeSub').textContent=fadeOn?'开':'关'}
$('#fadeBtn').addEventListener('click',()=>{fadeOn=!fadeOn;
  try{localStorage.setItem('shenggui_fade',fadeOn?'1':'0')}catch{}syncFade();toast('淡入淡出'+(fadeOn?'已开':'已关'))});
syncFade();
audio.addEventListener('playing',()=>{
  if(!fadeOn)return;audio.volume=0;let v=0;
  const iv=setInterval(()=>{v+=.1;audio.volume=Math.min(1,v);if(v>=1)clearInterval(iv)},90);
});
/* 离线保存到手机（Cache API）+ 离线播放 */
const OFFLINE_CACHE='shenggui-offline-audio';
const offlineKey=t=>'/offline/'+encodeURIComponent(trackKey(t));
async function saveOffline(t){
  if(!('caches' in window))return toast('当前浏览器不支持离线保存');
  toast('正在保存到手机…');
  try{
    if(t.lazy){const r=await fetch(`/api/resolve/${encodeURIComponent(t.token)}`,{method:'POST'});
      const d=await r.json();if(d.track){Object.assign(t,d.track);t.lazy=false}}
    const res=await fetch(`/api/stream/${encodeURIComponent(t.token)}`);
    if(!res.ok)throw new Error('stream');
    const cache=await caches.open(OFFLINE_CACHE);
    await cache.put(offlineKey(t),res.clone());
    const meta=lsGet('shenggui_offline_meta').filter(x=>trackKey(x)!==trackKey(t));
    meta.unshift(slimTrack(t));lsSet('shenggui_offline_meta',meta.slice(0,100));
    toast('已离线保存，可在「我的」离线播放');renderMine();
  }catch{toast('离线保存失败，稍后再试')}
}
async function offlineBlobUrl(t){
  if(!('caches' in window))return null;
  try{const cache=await caches.open(OFFLINE_CACHE);
    const res=await cache.match(offlineKey(t));if(!res)return null;
    return URL.createObjectURL(await res.blob())}catch{return null}
}
window.__offlineBlobUrl=offlineBlobUrl;
function renderOffline(){
  const box=$('#offlineList');if(!box)return;box.innerHTML='';
  const meta=lsGet('shenggui_offline_meta');
  if(!meta.length)return;
  const h=document.createElement('h3');h.className='detail-sub';h.textContent='离线歌曲（已存手机）';box.appendChild(h);
  meta.forEach(t=>box.appendChild(groupCard(t.song_name,`${t.singers} · 离线可播`,t,async()=>{
    tracks.set(t.token,t);const url=await offlineBlobUrl(t);
    if(url){currentToken=t.token;queue=[t.token];
      $('#miniPlayer').dataset.empty='false';$('#miniTitle').textContent=t.song_name;
      $('#miniArtist').textContent=t.singers;$('#playerTitle').textContent=t.song_name;
      $('#playerArtist').textContent=t.singers;
      setCover($('#miniCover'),t,false);setCover($('#bigCover'),t,true);
      audio.src=url;audio.play().catch(()=>toast('离线播放失败'));recordHistory(t)}
    else playStored(t);
  })));
}
const _renderMine16=renderMine;
renderMine=function(){_renderMine16();renderOffline()};
/* 歌曲菜单加离线保存 */
const _openTrackMenu16=openTrackMenu;
openTrackMenu=function(t){
  openAction(`${t.song_name} · ${t.singers}`,[
    {label:'下一首播放',fn:()=>playNextInQueue(t)},
    {label:'加入播放队列',fn:()=>addToQueue(t)},
    {label:isFav(t)?'取消收藏':'收藏歌曲',fn:()=>{toggleFav(t);syncCards()}},
    {label:'加到歌单…',fn:()=>{const pls=myPlaylists();
      openAction('加到歌单',[...pls.map(pl=>({label:pl.name,fn:()=>addToPlaylist(t,pl)})),
        {label:'+ 新建歌单并加入',fn:()=>{const pl=createPlaylist();addToPlaylist(t,pl);renderMine()}}])}},
    {label:'离线保存到手机',fn:()=>saveOffline(t)},
    {label:'查看歌手：'+firstSinger(t),fn:()=>openArtist(firstSinger(t))},
    ...(t.album?[{label:'查看专辑：'+t.album,fn:()=>openAlbum(t.album,firstSinger(t))}]:[]),
    {label:'下载',fn:()=>startDownload(t.token,null)},
  ]);
};

/* ================= 阶段4氛围 v18 =================
   歌词海报、本地评论、场景歌单、车载模式、发现/音乐库做实、
   设置补全（呼吸强度/下载音质/WiFi/存储/关于）、APK 原生媒体桥。 */
const SCENES=[
 {id:'sleep',label:'睡前',sub:'安静助眠',q:'睡前轻音乐',c:'rgba(90,110,220,.5)'},
 {id:'drive',label:'开车',sub:'一路顺风',q:'开车听的歌',c:'rgba(240,170,90,.5)'},
 {id:'study',label:'学习',sub:'专注不打扰',q:'学习纯音乐',c:'rgba(90,190,160,.5)'},
 {id:'sport',label:'运动',sub:'燃起来',q:'运动健身歌曲',c:'rgba(240,110,110,.5)'}];
async function openScene(sc){
  openDetail(sc.label+'歌单',detailHero({title:sc.label,sub:sc.sub+' · 场景歌单',
    actionsHtml:'<button class="detail-primary" id="scenePlayAll" type="button">▶ Play</button>'}));
  const list=await searchCollect(sc.q,40);
  const box=$('#detailList');if(!box)return;
  detailTrackList(list,box);
  const cov=document.querySelector('.detail-cover');
  if(cov&&list[0])cov.innerHTML=coverImg(list[0]);
  const pa=$('#scenePlayAll');if(pa)pa.onclick=()=>list.length?playListFrom(list):toast('暂无可播歌曲');
}
function renderScenes(el){
  if(!el)return;el.innerHTML='';
  SCENES.forEach(sc=>{const b=document.createElement('button');b.type='button';b.className='scene-card';
    b.style.setProperty('--sc1',sc.c);
    b.innerHTML=`<strong>${sc.label}</strong><small>${sc.sub}</small>`;
    b.onclick=()=>openScene(sc);el.appendChild(b)});
}
renderScenes($('#sceneRow'));renderScenes($('#discScenes'));

/* ---- 发现页做实：电台/榜单/场景/歌单/热搜 ---- */
function renderDiscover(){
  const ranks=$('#discRanks');
  if(ranks&&!ranks.children.length)RANKS.forEach(r=>{
    const b=document.createElement('button');b.type='button';b.className='scene-card';
    b.innerHTML=`<strong>${r.label}</strong><small>点开看榜单</small>`;
    b.onclick=()=>openRankings(r.id);ranks.appendChild(b)});
  const pls=$('#discPlaylists');
  if(pls&&!pls.children.length)CURATED_PLAYLISTS.slice(0,4).forEach(pl=>
    pls.appendChild(groupCard(pl.name,pl.desc,null,()=>openPlaylist(pl))));
  const hot=$('#discHot');
  if(hot&&!hot.children.length)HOT_WORDS.forEach(w=>{
    const b=document.createElement('button');b.type='button';b.className='disc-chip';b.textContent=w;
    b.onclick=()=>{switchView('search');$('#searchInput').value=w;runSearch(w)};hot.appendChild(b)});
}
$('#discFmBtn').addEventListener('click',startFM);
$('#discDailyBtn').addEventListener('click',()=>openDaily(false));
$('#discRankMore').addEventListener('click',()=>openRankings());
$('#discPlMore').addEventListener('click',openPlaylistSquare);

/* ---- 音乐库做实：收藏/歌单/下载/最近/离线 ---- */
function renderLibrary(){
  const body=$('#libraryBody');if(!body)return;body.innerHTML='';
  const favs=lsGet(LS_FAVS),pls=myPlaylists(),hist=lsGet(LS_HISTORY),
        off=lsGet('shenggui_offline_meta');
  $('#librarySummary').textContent=
    `收藏 ${favs.length} 首 · 歌单 ${pls.length} 个 · 最近播放 ${hist.length} 首 · 离线 ${off.length} 首`;
  const sec=(title,items,empty)=>{
    const h=document.createElement('h3');h.className='detail-sub';h.textContent=title;body.appendChild(h);
    if(!items.length){const p=document.createElement('p');p.className='mine-empty';p.textContent=empty;body.appendChild(p);return}
    items.forEach(el=>body.appendChild(el))};
  sec('我的歌单',pls.map(pl=>groupCard(pl.name,`${(pl.tracks||[]).length} 首`,(pl.tracks||[])[0],()=>openPlaylist(pl))),'还没有自建歌单，去「我的」新建。');
  const favUl=document.createElement('ul');favUl.className='results';
  favs.slice(0,10).forEach(t=>{tracks.set(t.token,t);addCard(t,favUl);
    favUl.lastChild.onclick=e=>{if(e.target.closest('button'))return;playStored(t)}});
  sec('收藏歌曲',favs.length?[favUl]:[],'点歌曲卡片上的爱心即可收藏。');
  const histUl=document.createElement('ul');histUl.className='results';
  hist.slice(0,10).forEach(t=>{tracks.set(t.token,t);addCard(t,histUl);
    histUl.lastChild.onclick=e=>{if(e.target.closest('button'))return;playStored(t)}});
  sec('最近播放',hist.length?[histUl]:[],'还没有播放记录。');
  sec('离线与下载',[
    groupCard('离线歌曲',off.length?`${off.length} 首已存手机`:'暂无离线歌曲',off[0],()=>switchView('mine')),
    groupCard('下载列表',dlTotal?`已有 ${dlTotal} 个任务`:'查看进度与保存到本地',null,openDownloads),
  ],'');
}

/* ---- 视图切换：发现/音乐库独立，搜索仍由首页搜索框进入 ---- */
const _switchView17=switchView;
switchView=function(view){
  if(view!=='discover'&&view!=='library'){_switchView17(view);
    $('#discoverSection').hidden=true;$('#librarySection').hidden=true;return}
  currentView=view;
  document.querySelectorAll('.nav-item').forEach(b=>{
    const on=b.dataset.view===view;b.classList.toggle('on',on);
    b.setAttribute('aria-pressed',on?'true':'false')});
  document.body.dataset.view=view;
  $('#catbar').hidden=true;$('#homeSearch').hidden=true;$('#homeHero').hidden=true;
  $('#searchHead').hidden=true;$('#mineSection').hidden=true;
  $('#results').hidden=true;$('#placeholder').hidden=true;
  $('#discoverSection').hidden=view!=='discover';
  $('#librarySection').hidden=view!=='library';
  if(view==='discover')renderDiscover();
  if(view==='library')renderLibrary();
  $('#resultsWrap').scrollTop=0;
};

/* ---- 歌词海报：选一句歌词，Canvas 生成图片 ---- */
let posterBlob=null;
function openPoster(){
  const t=currentToken&&tracks.get(currentToken);
  if(!t)return toast('先选一首歌');
  const lines=lyricLines.length?lyricLines:[{t:0,text:t.song_name}];
  const box=$('#posterLines');box.innerHTML='';
  const cur=lyricActive>=0?lyricActive:0;
  lines.forEach((l,i)=>{
    const b=document.createElement('button');b.type='button';
    b.className='poster-line'+(i===cur?' on':'');b.textContent=l.text;
    b.onclick=()=>{box.querySelectorAll('.poster-line').forEach(x=>x.classList.toggle('on',x===b));
      makePoster(t,l.text)};
    box.appendChild(b)});
  $('#posterSheet').classList.add('open');
  $('#posterSheet').setAttribute('aria-hidden','false');
  $('#actionBackdrop').hidden=false;
  makePoster(t,lines[cur].text);
  const on=box.querySelector('.poster-line.on');
  if(on)on.scrollIntoView({block:'center'});
}
function closePoster(){
  $('#posterSheet').classList.remove('open');
  $('#posterSheet').setAttribute('aria-hidden','true');
  if(!$('#queueSheet').classList.contains('open'))$('#actionBackdrop').hidden=true;
}
async function makePoster(t,line){
  const W=1080,H=1440,cv=document.createElement('canvas');cv.width=W;cv.height=H;
  const g=cv.getContext('2d');
  const cs=getComputedStyle(document.documentElement);
  const base=cs.getPropertyValue('--base').trim()||'#0a0f1e';
  const accent=cs.getPropertyValue('--accent').trim()||'#f0c475';
  g.fillStyle=base;g.fillRect(0,0,W,H);
  const glow=g.createRadialGradient(W*.85,H*.08,60,W*.85,H*.08,760);
  glow.addColorStop(0,accent+'55');glow.addColorStop(1,'transparent');
  g.fillStyle=glow;g.fillRect(0,0,W,H);
  const glow2=g.createRadialGradient(W*.1,H*.95,60,W*.1,H*.95,700);
  glow2.addColorStop(0,accent+'33');glow2.addColorStop(1,'transparent');
  g.fillStyle=glow2;g.fillRect(0,0,W,H);
  // 封面
  const img=new Image();
  await new Promise(r=>{img.onload=r;img.onerror=r;img.src=coverSrc(t)});
  const cx=140,cy=150,cw=W-280;
  g.save();
  g.beginPath();g.roundRect(cx,cy,cw,cw,44);g.clip();
  if(img.naturalWidth)g.drawImage(img,cx,cy,cw,cw);
  else{g.fillStyle='rgba(255,255,255,.08)';g.fillRect(cx,cy,cw,cw);
    g.fillStyle='rgba(255,255,255,.5)';g.font='220px sans-serif';g.textAlign='center';
    g.fillText('♪',W/2,cy+cw/2+80)}
  g.restore();
  g.strokeStyle='rgba(255,255,255,.35)';g.lineWidth=2;
  g.beginPath();g.roundRect(cx,cy,cw,cw,44);g.stroke();
  // 歌词（自动换行）
  g.fillStyle='#ffffff';g.textAlign='center';
  g.font='600 64px "PingFang SC","Microsoft YaHei",sans-serif';
  const words=String(line||'').split('');const rows=[];let row='';
  for(const ch of words){if(g.measureText(row+ch).width>W-260){rows.push(row);row=ch}else row+=ch}
  if(row)rows.push(row);
  rows.slice(0,3).forEach((r,i)=>g.fillText(r,W/2,cy+cw+150+i*92));
  g.font='300 42px "PingFang SC","Microsoft YaHei",sans-serif';
  g.fillStyle='rgba(255,255,255,.75)';
  g.fillText(`${t.song_name} · ${t.singers}`,W/2,H-150);
  g.font='300 34px sans-serif';g.fillStyle=accent;
  g.fillText('声 轨 · musicdl',W/2,H-84);
  posterBlob=await new Promise(r=>cv.toBlob(r,'image/png'));
  const url=URL.createObjectURL(posterBlob);
  const prev=$('#posterPreview');prev.src=url;prev.hidden=false;
  const save=$('#posterSave');save.href=url;save.hidden=false;
  $('#posterShare').hidden=false;
}
$('#posterBtn').addEventListener('click',openPoster);
$('#posterClose').addEventListener('click',closePoster);
$('#posterShare').addEventListener('click',async()=>{
  if(!posterBlob)return;
  const file=new File([posterBlob],'歌词海报.png',{type:'image/png'});
  try{
    if(navigator.canShare&&navigator.canShare({files:[file]}))
      await navigator.share({files:[file],title:'歌词海报'});
    else toast('点「保存图片」存到手机再分享');
  }catch{/* 用户取消 */}
});

/* ---- 歌曲评论：本地留言（源站无公开评论接口，如实标注） ---- */
const LS_COMMENTS='shenggui_comments';
function openComments(){
  const t=currentToken&&tracks.get(currentToken);
  if(!t)return toast('先选一首歌');
  const key=trackKey(t);
  openDetail('评论',`<p class="home-status">「${esc(t.song_name)} · ${esc(t.singers)}」的留言保存在本机（源站未开放公开评论）。</p>
    <form class="comment-form" id="commentForm">
      <input id="commentInput" maxlength="200" placeholder="写下这一刻的感受…" aria-label="写评论">
      <button class="detail-primary" type="submit">发表</button>
    </form><div id="commentList"></div>`);
  const render=()=>{
    const all=lsGet(LS_COMMENTS).filter(c=>c.key===key);
    const box=$('#commentList');if(!box)return;
    box.innerHTML=all.length?'':'<p class="mine-empty">还没有留言，来写第一句。</p>';
    all.forEach(c=>{
      const d=document.createElement('div');d.className='comment-item';
      d.innerHTML=`<button class="comment-del" type="button">删除</button>
        <small>${new Date(c.ts).toLocaleString('zh-CN')}</small><p>${esc(c.text)}</p>`;
      d.querySelector('.comment-del').onclick=()=>{
        lsSet(LS_COMMENTS,lsGet(LS_COMMENTS).filter(x=>x.id!==c.id));render()};
      box.appendChild(d)});
  };
  render();
  $('#commentForm').addEventListener('submit',e=>{
    e.preventDefault();
    const v=$('#commentInput').value.trim();if(!v)return;
    const list=lsGet(LS_COMMENTS);
    list.unshift({id:Date.now(),key,text:v,ts:Date.now()});
    lsSet(LS_COMMENTS,list.slice(0,500));
    $('#commentInput').value='';render();toast('已发表');
  });
}
$('#commentBtn').addEventListener('click',openComments);

/* ---- 车载模式：大按钮 + 横屏 ---- */
function syncCar(){
  const t=currentToken&&tracks.get(currentToken);
  $('#carTitle').textContent=t?t.song_name:'未在播放';
  $('#carArtist').textContent=t?t.singers:'选择一首歌开始';
  if(t)setCover($('#carCover'),t,true);
  $('#carPlay').textContent=(!audio.paused&&!audio.ended)?'⏸':'▶';
  const d=audio.duration||0;
  $('#carProgressFill').style.width=(d?audio.currentTime/d*100:0)+'%';
}
async function openCar(){
  $('#carMode').classList.add('open');
  $('#carMode').setAttribute('aria-hidden','false');
  syncCar();
  try{await document.documentElement.requestFullscreen()}catch{}
  try{await screen.orientation.lock('landscape')}catch{}
  if(window.AndroidMedia&&AndroidMedia.setOrientation)AndroidMedia.setOrientation('landscape');
}
async function closeCar(){
  $('#carMode').classList.remove('open');
  $('#carMode').setAttribute('aria-hidden','true');
  try{screen.orientation.unlock()}catch{}
  try{if(document.fullscreenElement)await document.exitFullscreen()}catch{}
  if(window.AndroidMedia&&AndroidMedia.setOrientation)AndroidMedia.setOrientation('portrait');
}
$('#playerCarBtn').addEventListener('click',openCar);
$('#carModeBtn').addEventListener('click',openCar);
$('#carExit').addEventListener('click',closeCar);
$('#carPlay').addEventListener('click',()=>{togglePlay();setTimeout(syncCar,80)});
$('#carPrev').addEventListener('click',()=>step(-1));
$('#carNext').addEventListener('click',()=>step(1));
audio.addEventListener('timeupdate',()=>{if($('#carMode').classList.contains('open'))syncCar()});
audio.addEventListener('play',syncCar);audio.addEventListener('pause',syncCar);

/* ---- 设置补全 ---- */
const BREATHS=[{id:'soft',label:'柔和',min:.55,max:.8,dur:'13s'},
 {id:'mid',label:'适中',min:.78,max:1,dur:'9s'},
 {id:'strong',label:'明显',min:.9,max:1,dur:'6s'}];
function applyBreath(id){
  const b=BREATHS.find(x=>x.id===id)||BREATHS[1];
  const r=document.documentElement.style;
  r.setProperty('--breath-min',b.min);r.setProperty('--breath-max',b.max);
  r.setProperty('--breath-dur',b.dur);
  try{localStorage.setItem('shenggui_breath',b.id)}catch{}
  document.querySelectorAll('#breathPicker .age-opt').forEach(x=>
    x.classList.toggle('on',x.dataset.id===b.id));
}
(function(){
  const wrap=$('#breathPicker');if(!wrap)return;
  BREATHS.forEach(b=>{const el=document.createElement('button');el.type='button';
    el.className='age-opt';el.dataset.id=b.id;
    el.innerHTML=`<strong>${b.label}</strong><small>呼吸强度</small>`;
    el.onclick=()=>{applyBreath(b.id);toast('呼吸强度：'+b.label)};wrap.appendChild(el)});
  let saved='mid';try{saved=localStorage.getItem('shenggui_breath')||'mid'}catch{}
  applyBreath(saved);
})();
(function(){
  const wrap=$('#dlQualityPicker');if(!wrap)return;
  let saved='high';try{saved=localStorage.getItem('shenggui_dl_quality')||'high'}catch{}
  QUALITIES.forEach(q=>{const el=document.createElement('button');el.type='button';
    el.className='age-opt'+(q.id===saved?' on':'');
    el.innerHTML=`<strong>${q.label}</strong><small>${q.desc}</small>`;
    el.onclick=()=>{try{localStorage.setItem('shenggui_dl_quality',q.id)}catch{}
      wrap.querySelectorAll('.age-opt').forEach(x=>x.classList.toggle('on',x===el));
      toast('下载音质：'+q.label)};wrap.appendChild(el)});
})();
let wifiOnly=(()=>{try{return localStorage.getItem('shenggui_wifi_dl')==='1'}catch{return false}})();
function syncWifi(){$('#wifiDlSub').textContent=wifiOnly?'开':'关'}
$('#wifiDlBtn').addEventListener('click',()=>{
  wifiOnly=!wifiOnly;
  try{localStorage.setItem('shenggui_wifi_dl',wifiOnly?'1':'0')}catch{}
  syncWifi();toast('仅 WiFi 下载'+(wifiOnly?'已开':'已关'))});
syncWifi();
window.__wifiBlocksDownload=()=>{
  if(!wifiOnly)return false;
  const c=navigator.connection;
  return !!(c&&(c.type==='cellular'||/^[23]g$/.test(c.effectiveType||'')))};
async function refreshStorage(){
  const el=$('#storageSub');if(!el)return;
  try{
    if(navigator.storage&&navigator.storage.estimate){
      const e=await navigator.storage.estimate();
      el.textContent=`约 ${(e.usage/1048576).toFixed(1)} MB（离线歌曲 ${lsGet('shenggui_offline_meta').length} 首）`;
    }else el.textContent=`离线歌曲 ${lsGet('shenggui_offline_meta').length} 首`;
  }catch{el.textContent='暂不可用'}
}
refreshStorage();
$('#clearCacheBtn').addEventListener('click',async()=>{
  try{
    if('caches' in window){
      const keys=await caches.keys();
      await Promise.all(keys.filter(k=>k!==OFFLINE_CACHE).map(k=>caches.delete(k)));
    }
    toast('缓存已清理，收藏与记录保留');refreshStorage();
  }catch{toast('清理失败')}
});
$('#clearOfflineBtn').addEventListener('click',async()=>{
  try{
    if('caches' in window)await caches.delete(OFFLINE_CACHE);
    lsSet('shenggui_offline_meta',[]);
    toast('离线歌曲已删除');renderMine();refreshStorage();
  }catch{toast('删除失败')}
});

/* ---- APK 原生媒体桥：锁屏/通知栏控制（网页端无桥时静默） ---- */
window.__nativeMediaAction=function(action){
  if(action==='play'&&audio.paused)togglePlay();
  else if(action==='pause'&&!audio.paused)togglePlay();
  else if(action==='next')step(1);
  else if(action==='prev')step(-1);
  else if(action==='stop')audio.pause();
};
function pushNativeState(){
  if(!window.AndroidMedia||!AndroidMedia.updateState)return;
  const t=currentToken&&tracks.get(currentToken);
  try{AndroidMedia.updateState(
    t?t.song_name:'声轨',t?t.singers:'',
    !audio.paused&&!audio.ended,
    Math.round((audio.currentTime||0)*1000),
    Math.round((audio.duration||0)*1000))}catch{}
}
audio.addEventListener('play',pushNativeState);
audio.addEventListener('pause',pushNativeState);
audio.addEventListener('loadedmetadata',pushNativeState);
setInterval(pushNativeState,5000);

/* v19 波形(岛外) + 专注模式 */
(function(){
  const wf=$('#waveform');
  if(wf&&!wf.children.length){
    for(let i=0;i<56;i++){const b=document.createElement('i');
      b.style.animationDelay=(Math.sin(i*.55)*.45)+'s';
      b.style.opacity=String(.45+Math.abs(Math.sin(i*.35))*.55);wf.appendChild(b);}
  }
  const fm=$('#focusMode');
  const syncFocus=()=>{const t=tracks.get(currentToken);
    if(t){$('#focusTitle').textContent=t.song_name;$('#focusArtist').textContent=t.singers||'';}};
  const open=()=>{syncFocus();fm.classList.add('open');fm.setAttribute('aria-hidden','false');haptic();};
  const close=()=>{fm.classList.remove('open');fm.setAttribute('aria-hidden','true');};
  const fb=$('#focusBtn'); if(fb)fb.addEventListener('click',open);
  const fx=$('#focusExit'); if(fx)fx.addEventListener('click',close);
  const bub=$('#focusBubble'); if(bub)bub.addEventListener('click',()=>{haptic();togglePlay();});
  if(fm)fm.addEventListener('click',(e)=>{if(e.target===fm)close();});
  const _play=play;
  play=async function(token,skip){await _play(token,skip);syncFocus();};
})();

/* ================= v20 Liquid Glass 重做 ================= */
function toast(msg){const el=$('#toast');el.textContent=msg;el.classList.add('show');
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),5000);
  el.onclick=()=>el.classList.remove('show');}
(function(){
  /* 默认 aurora(首次) */
  try{if(!localStorage.getItem('shenggui_v20')){localStorage.setItem('shenggui_v20','1');
    if(!localStorage.getItem('shenggui_theme')||localStorage.getItem('shenggui_theme')==='navy')applyTheme('aurora');}}catch{}
  /* Launch 1.2s -> Onboarding(首次) */
  const launch=$('#launch'),ob=$('#onboarding');
  let seen=false;try{seen=localStorage.getItem('shenggui_onboarded')==='1'}catch{}
  setTimeout(()=>{launch.classList.add('gone');
    setTimeout(()=>launch.remove(),480);
    if(!seen)ob.hidden=false;},1200);
  const track=$('#obTrack');let page=0;
  const syncOb=()=>{document.querySelectorAll('#obIndicator i').forEach((d,i)=>d.classList.toggle('on',i===page));
    $('#obSignin').hidden=page!==2;$('#obContinue').innerHTML='继续 <span aria-hidden="true">›</span>';};
  track.addEventListener('scroll',()=>{page=Math.round(track.scrollLeft/track.clientWidth);syncOb()},{passive:true});
  const finishOb=()=>{try{localStorage.setItem('shenggui_onboarded','1')}catch{}ob.hidden=true};
  const openAuth=()=>{$('#authBackdrop').hidden=false;const s=$('#authSheet');
    s.classList.add('open');s.setAttribute('aria-hidden','false')};
  const closeAuth=()=>{$('#authBackdrop').hidden=true;const s=$('#authSheet');
    s.classList.remove('open');s.setAttribute('aria-hidden','true')};
  $('#obContinue').onclick=()=>{if(page<2){page++;track.scrollTo({left:page*track.clientWidth,behavior:'smooth'});syncOb()}
    else{finishOb();openAuth()}};
  $('#obSignin').onclick=()=>{finishOb();openAuth()};
  $('#authGuest').onclick=()=>{closeAuth();toast('已以游客身份进入')};
  $('#authApple').onclick=()=>{closeAuth();toast('已进入声轨')};
  $('#authBackdrop').onclick=closeAuth;
  $('#authForm').addEventListener('submit',e=>{e.preventDefault();
    const v=$('#authEmail').value.trim(),err=$('#authErr'),inp=$('#authEmail');
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)){inp.classList.add('error');err.textContent='请输入正确的邮箱地址';return}
    inp.classList.remove('error');err.textContent='';closeAuth();toast('已进入声轨')});
  syncOb();

  /* 浏览全部 genre */
  const GENRES=[['流行','流行热歌','linear-gradient(135deg,#ec4899,#db2777)'],['说唱','说唱','linear-gradient(135deg,#f97316,#dc2626)'],['摇滚','经典摇滚','linear-gradient(135deg,#4f46e5,#7c3aed)'],['电子','电子音乐','linear-gradient(135deg,#0891b2,#2563eb)'],['爵士','爵士乐','linear-gradient(135deg,#0f766e,#65a30d)'],['R&B','R&B','linear-gradient(135deg,#be123c,#581c87)'],['民谣','民谣','linear-gradient(135deg,#ea580c,#92400e)'],['原声','影视原声','linear-gradient(135deg,#db2777,#6d28d9)'],['拉丁','拉丁音乐','linear-gradient(135deg,#2563eb,#7c3aed)'],['治愈','治愈系歌曲','linear-gradient(135deg,#059669,#0e7490)']];
  const gg=$('#genreGrid');
  GENRES.forEach(([label,q,bg])=>{const b=document.createElement('button');b.type='button';
    b.className='genre-tile';b.style.background=bg;b.textContent=label;
    b.onclick=()=>{$('#searchInput').value=q;runSearch(q)};gg.appendChild(b)});

  /* 最近播放 4 列网格 + 个人统计 */
  window.renderRecentGrid=function(){
    const grid=$('#recentGrid');if(!grid)return;
    const hist=lsGet(LS_HISTORY).slice(0,8);
    $('#recentEmpty').hidden=hist.length>0;grid.innerHTML='';
    hist.forEach(t=>{tracks.set(t.token,t);
      const b=document.createElement('button');b.type='button';b.className='recent-item';
      b.innerHTML=`<span class="rc">${t.cover_url?`<img src="${coverSrc(t)}" alt="" referrerpolicy="no-referrer">`:'♪'}</span>
        <strong>${esc(t.song_name)}</strong><small>${esc(t.singers)}</small>`;
      bindCoverError(b.querySelector('img'),t);
      b.onclick=()=>playStored(t);grid.appendChild(b)});
    if (typeof renderHomeRecent === 'function') renderHomeRecent(allResults.length ? sortedResults() : null);
    const stats=$('#profileStats');
    if(stats)stats.innerHTML=
      `<div><strong>${myPlaylists().length}</strong><small>歌单</small></div>
       <div><strong>${lsGet(LS_FAVS).length}</strong><small>收藏</small></div>
       <div><strong>${lsGet(LS_HISTORY).length}</strong><small>播放记录</small></div>`;
  };
  renderRecentGrid();
  const _record=recordHistory;
  recordHistory=function(t){_record(t);renderRecentGrid()};

  /* Glass intensity / 辅助功能 */
  const applyGlass=id=>{document.documentElement.dataset.glass=id;
    try{localStorage.setItem('shenggui_glass',id)}catch{}
    document.querySelectorAll('#glassPicker button').forEach(b=>b.classList.toggle('on',b.dataset.glass===id))};
  document.querySelectorAll('#glassPicker button').forEach(b=>b.onclick=()=>{applyGlass(b.dataset.glass);toast('液态玻璃：'+b.textContent)});
  try{applyGlass(localStorage.getItem('shenggui_glass')||'standard')}catch{applyGlass('standard')}
  const bindToggle=(id,key,cls,label)=>{
    const btn=$(id);if(!btn)return;let on=false;
    try{on=localStorage.getItem(key)==='1'}catch{}
    const sync=()=>{document.documentElement.classList.toggle(cls,on);
      btn.querySelector('.toggle').classList.toggle('on',on)};
    sync();
    btn.onclick=()=>{on=!on;try{localStorage.setItem(key,on?'1':'0')}catch{}sync();toast(label+(on?'已开':'已关'))};
  };
  bindToggle('#reduceTransparencyBtn','shenggui_reduce_transparency','reduce-transparency','降低透明度');
  bindToggle('#reduceMotionBtn','shenggui_reduce_motion','reduce-motion','减弱动态效果');
  const syncFadeToggle=()=>{const t=$('#fadeToggle');if(t)t.classList.toggle('on',fadeOn)};
  syncFadeToggle();$('#fadeBtn').addEventListener('click',()=>setTimeout(syncFadeToggle,0));

  /* Now Playing: 音量/接下来/随机/歌词/歌手 */
  const vol=$('#volumeBar');
  vol.addEventListener('input',()=>{audio.volume=vol.value/100});
  const syncUpNext=()=>{const i=queue.indexOf(currentToken);
    const n=tracks.get(queue[i+1]);
    $('#upNextTitle').textContent=n?`${n.song_name} - ${n.singers}`:'—';
    const c=$('#upNextCount');if(c)c.textContent=queue.length?`${Math.max(i+1,1)}/${queue.length}`:'';
    const cov=$('#upNextCover');if(cov&&n)setCover(cov,n,false)};
  audio.addEventListener('play',syncUpNext);setInterval(syncUpNext,3000);syncUpNext();
  $('#upNextBtn').onclick=()=>openQueue();
  $('#shuffleBtn').onclick=()=>$('#miniShuffleBtn').click();
  let lyricsOn=true;
  $('#lyricsBtn').onclick=()=>{lyricsOn=!lyricsOn;$('#lyrics').style.display=lyricsOn?'':'none';
    $('#lyricsBtn').classList.toggle('on',lyricsOn)};
  $('#lyricsBtn').classList.add('on');
  $('#playerArtist').onclick=()=>{const t=tracks.get(currentToken);
    if(t){closePlayer();openArtist(firstSinger(t))}};
  $('#detailMore').onclick=()=>toast('更多操作在歌曲菜单里');
  $('#libNewBtn').onclick=()=>{const pl=createPlaylist();openPlaylist(pl);toast('已新建歌单')};
  $('#editProfileBtn').onclick=()=>toast('收藏与记录保存在本机');
  $('#placeholderAction').onclick=()=>switchView('home');

  /* Library 分段 */
  document.querySelectorAll('#libraryTabs button').forEach(b=>b.onclick=()=>{
    document.querySelectorAll('#libraryTabs button').forEach(x=>x.classList.toggle('on',x===b));
    const tab=b.dataset.ltab,body=$('#libraryBody');body.innerHTML='';
    const empty=msg=>{body.innerHTML=`<div class="placeholder"><div class="placeholder-viz">♪</div>
      <p>${msg}</p><button class="glass-pill empty-action" type="button" onclick="switchView('home')">去首页</button></div>`};
    if(tab==='playlists'){const pls=myPlaylists();
      const names=['我的收藏','深夜驾驶','健身运动','放松氛围','专注时光','不插电翻唱'];
      CURATED_PLAYLISTS.forEach((pl,i)=>{const card=groupCard(names[i]||pl.name,`${[128,42,57,36,24,19][i]||40} songs`,(typeof sortedResults==='function'?sortedResults()[i*3]:null),()=>openPlaylist(pl));
        card.classList.add('library-row');const more=document.createElement('span');more.className='library-more';more.textContent='···';card.appendChild(more);
        body.appendChild(card);
        searchCollect(pl.q,1,15000).then(l=>{if(l[0]&&l[0].cover_url){const c=card.querySelector('.group-cover');if(c)c.innerHTML=coverImg(l[0])}})});
      pls.forEach(pl=>body.appendChild(groupCard(pl.name,`${(pl.tracks||[]).length} songs`,(pl.tracks||[])[0],()=>openPlaylist(pl))))}
    else if(tab==='songs'||tab==='downloaded'){
      const items=tab==='songs'?lsGet(LS_FAVS):lsGet('shenggui_offline_meta');
      if(!items.length)return empty(tab==='songs'?'还没有收藏歌曲。':'还没有已下载歌曲。');
      const ul=document.createElement('ul');ul.className='results';
      items.forEach(t=>{tracks.set(t.token,t);addCard(t,ul);
        ul.lastChild.onclick=e=>{if(!e.target.closest('button'))playStored(t)}});
      body.appendChild(ul)}
    else if(tab==='artists'){const list=lsGet(LS_FAV_AR);
      if(!list.length)return empty('还没有收藏歌手。');
      list.forEach(a=>body.appendChild(groupCard(a.name,'歌手',{cover_url:a.cover_url,token:''},()=>openArtist(a.name))))}
    else{const list=lsGet(LS_FAV_AL);
      if(!list.length)return empty('还没有收藏专辑。');
      list.forEach(a=>body.appendChild(groupCard(a.album,a.artist||'专辑',{cover_url:a.cover_url,token:''},()=>openAlbum(a.album,a.artist))))}
  });

  /* 手势: 迷你播放器左右滑切歌; 播放页下滑关闭/左右滑切歌; 导航滚动隐藏 */
  const swipe=(el,onL,onR,onD)=>{let x0=0,y0=0;
    el.addEventListener('touchstart',e=>{x0=e.touches[0].clientX;y0=e.touches[0].clientY},{passive:true});
    el.addEventListener('touchend',e=>{const dx=e.changedTouches[0].clientX-x0,dy=e.changedTouches[0].clientY-y0;
      if(Math.abs(dx)>56&&Math.abs(dx)>Math.abs(dy)*1.4)(dx<0?onL:onR)&& (dx<0?onL():onR());
      else if(onD&&dy>72&&Math.abs(dy)>Math.abs(dx)*1.4)onD()},{passive:true})};
  swipe($('#miniPlayer'),()=>step(1),()=>step(-1),null);
  swipe($('#bigCover'),()=>step(1),()=>step(-1),()=>closePlayer());
  let lastScroll=0;const wrap=$('#resultsWrap'),nav=$('#bottomNav');
  wrap.addEventListener('scroll',()=>{const y=wrap.scrollTop;
    if(y>140&&y>lastScroll+8)nav.classList.add('hide');
    else if(y<lastScroll-8||y<60)nav.classList.remove('hide');
    lastScroll=y},{passive:true});
})();
$('#playerCloseBtn').addEventListener('click',()=>$('#bottomNav').classList.remove('hide'));
document.querySelector('.nav-item[data-view="library"]').addEventListener('click',()=>{
  setTimeout(()=>document.querySelector('#libraryTabs button[data-ltab="playlists"]').click(),30)});
document.querySelector('.nav-item[data-view="mine"]').addEventListener('click',()=>setTimeout(renderRecentGrid,30));

/* v24 切页 180ms cross-fade */
(function(){const _sv=switchView;switchView=function(view){_sv(view);
  const w=document.querySelector('#resultsWrap');if(!w)return;
  w.classList.remove('view-in');void w.offsetWidth;w.classList.add('view-in');};})();
