/* 短剧放映厅 · 前端逻辑 */
(() => {
  'use strict';

  const CFG = window.MR_CONFIG || {};
  const API = (CFG.API_BASE || '').replace(/\/+$/, '');
  let KEY = CFG.API_KEY || '';
  let SHARE = CFG.SHARECODE || '';
  const QUALITIES = ['1080p', '720p', '540p', '360p'];
  const Q_LABEL = { '1080p': '1080P 超清', '720p': '720P 高清', '540p': '540P 标清', '360p': '360P 兼容' };
  // 解码失败时逐档下降（1080p→720p→540p→360p），而不是一步跳到 360P：
  // 有些设备只是解不了最高档，降到 720p 还能看高清。
  function lowerQuality(q) {
    const i = QUALITIES.indexOf(q);
    return i < 0 ? '360p' : QUALITIES[Math.min(i + 1, QUALITIES.length - 1)];
  }
  // 高清档位是 HEVC(H.265)，浏览器是否支持取决于系统解码器
  const HEVC_OK = (() => {
    try {
      const v = document.createElement('video');
      return !!(v.canPlayType && (v.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"')
        || v.canPlayType('video/mp4; codecs="hev1.1.6.L120.90"')));
    } catch (e) { return false; }
  })();

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  };
  // 本地存储写入失败（几乎只有 QuotaExceededError）时置为 true。
  // 以前这里完全静默，配额一满就出现「进度莫名丢失、收藏没了」且无从排查；
  // 现在留个标记，由 UI 层提示用户去「我的 → 清空记录」腾空间。
  let storeQuotaHit = false;
  let quotaWarned = false;     // 配额告警本次会话是否已弹过
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) {
      try {
        localStorage.setItem(k, JSON.stringify(v));
        storeQuotaHit = false;      // 这次写成功了，说明空间已够，清掉标记
        return true;
      } catch (e) {
        storeQuotaHit = true;
        return false;
      }
    }
  };

  /* 记录存储：本机 / 账号两套，各用独立前缀，互不覆盖。
     目前只用本机；将来接登录（或 WebDAV 同步）时把 scope 切到 'account'，
     两套记录并存——切账号不会清掉本机数据，反过来也不会。 */
  const records = {
    scope: 'local',
    prefix() { return this.scope === 'account' ? 'acc.' : 'mr.'; },
    get(name, d) { return store.get(this.prefix() + name, d); },
    set(name, v) { return store.set(this.prefix() + name, v); },
    history() { return this.get('history', {}); },
    setHistory(v) { this.set('history', v); },
    favs() { return this.get('fav', {}); },
    setFavs(v) { this.set('fav', v); }
  };
  /* ---------------- 跨设备进度同步 ----------------
     同步码存在本机（mr.syncCode），填同一个码的设备共享一份观看进度。
     远端按 ts 合并：谁最近看过就以谁为准，手机 / 平板 / 电脑来回切不丢进度。 */
  const SYNC_CODE_KEY = 'mr.syncCode';
  const SYNC_PUSH_GAP = 8 * 1000;   // 上报节流：正常播放最多 8 秒一次
  let syncPushAt = 0;
  let syncPushTimer = 0;
  function syncCode() { return String(store.get(SYNC_CODE_KEY, '') || '').trim(); }
  function setSyncCode(code) { store.set(SYNC_CODE_KEY, String(code || '').trim()); }

  /** 把一次观看记录上报到云端（节流）。force=true 时立即上报（关播放器 / 播完用）。 */
  function syncPushOne(rec, force) {
    const code = syncCode();
    if (!code || !rec || !rec.id) return;
    const now = Date.now();
    const send = () => {
      syncPushAt = Date.now();
      syncPushTimer = 0;
      api('/progress/sync', {}, { method: 'POST', body: { code, records: { [rec.id]: rec } } })
        .catch(() => {});   // 同步失败不影响本地播放
    };
    if (force || now - syncPushAt >= SYNC_PUSH_GAP) { send(); return; }
    if (syncPushTimer) clearTimeout(syncPushTimer);
    syncPushTimer = setTimeout(send, SYNC_PUSH_GAP - (now - syncPushAt));
  }

  /** 预约记录补 id：它的 value 里没有 id（seriesId 是外层 key），后端靠这个做主键。 */
  function resvForSync() {
    const out = {};
    const all = reservations();
    Object.keys(all).forEach((sid) => {
      if (all[sid]) out[sid] = Object.assign({ id: sid }, all[sid]);
    });
    return out;
  }

  /** 上报某一类数据（favs/resv 变更时调用，立即上传不节流）。 */
  function syncPushKind(kind) {
    const code = syncCode();
    if (!code) return;
    let data;
    try {
      if (kind === 'favs') data = records.favs();
      else if (kind === 'resv') data = resvForSync();
      else if (kind === 'history') data = records.history();
      else return;
    } catch (e) { return; }
    api('/progress/sync', {}, { method: 'POST', body: { code, kind, records: data } }).catch(() => {});
  }

  /** 上报删除标记：让其它设备也删掉这条（收藏/预约/历史的取消）。 */
  function syncPushDelete(kind, id) {
    const code = syncCode();
    if (!code || !/^\d+$/.test(String(id))) return;
    api('/progress/sync', {}, { method: 'POST', body: {
      code, kind, records: { [id]: { id: String(id), deleted: true, ts: Date.now() } },
    } }).catch(() => {});
  }

  /** 全量上报本机三类数据（开同步时把本机已有数据一次性并到云端）。 */
  async function syncPushAll() {
    const code = syncCode();
    if (!code) return false;
    const bundles = [
      ['history', records.history()],
      ['favs', records.favs()],
      ['resv', resvForSync()],
    ];
    let ok = false;
    for (const [kind, data] of bundles) {
      try {
        await api('/progress/sync', {}, { method: 'POST', body: { code, kind, records: data } });
        ok = true;
      } catch (e) { /* 单类失败不影响其它 */ }
    }
    if (ok) syncPushAt = Date.now();
    return ok;
  }

  /**
   * 把某一类云端数据按 ts/at 合并到本地，返回合并进来的条数。
   * history 取 ts 新的；favs 取 ts 新的；resv 取 at 新的。
   */
  function applyRemote(kind, items) {
    const map = kind === 'favs' ? records.favs()
      : kind === 'resv' ? reservations() : records.history();
    let merged = 0;
    Object.keys(items || {}).forEach((sid) => {
      const r = items[sid];
      if (!r || !sid) return;
      const local = map[sid];
      const rt = Number(r.ts || r.at || 0);
      const lt = local ? Number(local.ts || local.at || 0) : 0;
      if (!local && r.deleted === true) return;   // 本机本来就没有，无需处理墓碑
      if (!local || rt > lt) {
        if (r.deleted === true) delete map[sid];  // 其它设备删了 → 本机也删
        else map[sid] = Object.assign({ id: sid }, r);
        merged++;
      }
    });
    if (merged) {
      if (kind === 'favs') records.setFavs(map);
      else if (kind === 'resv') {
        suppressResvSync = true;
        saveReservations(map);
        suppressResvSync = false;
      } else records.setHistory(map);
    }
    return merged;
  }

  /** 从云端拉取三类数据并分别合并，返回合并总条数。 */
  async function syncPull() {
    const code = syncCode();
    if (!code) return 0;
    let total = 0;
    for (const kind of ['history', 'favs', 'resv']) {
      let remote;
      try { remote = await api('/progress/sync', { code, kind }); } catch (e) { continue; }
      total += applyRemote(kind, (remote && remote.items) || {});
    }
    return total;
  }

  async function syncClearRemote() {
    const code = syncCode();
    if (!code) return false;
    try { await api('/progress/sync', { code }, { method: 'DELETE' }); return true; }
    catch (e) { return false; }
  }

  const fmtCount = (n) => {
    n = Number(n) || 0;
    if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
    return String(n);
  };
  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const m = Math.floor(s / 60), r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  };
  // 详情页分类标签配色：按标签文本稳定映射到 8 种冷暖渐变，参考红果桌面端的多彩标签
  const CAT_COLORS = ['金', '玫', '青', '紫', '蓝', '橙', '绿', '粉'];
  const catColor = (s) => {
    let h = 0;
    for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) >>> 0;
    return CAT_COLORS[h % CAT_COLORS.length];
  };
  /* 剧名/封面来自上游，插进 innerHTML 前要转义，否则剧名带引号会破坏整行 DOM */
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /* ---------------- 网络 ---------------- */
  /* 从后端拉当前密钥：后端轮换后这里会自动跟上，不用手改 config.js */
  let configFetchedAt = 0;
  /** 带超时的 fetch。AbortSignal.timeout 在旧版 Safari / 微信内置上不存在，
   *  所以用 AbortController + setTimeout 手写，兼容性最广。
   *  超时会抛 AbortError，调用方的 try/catch 照常接住。 */
  function fetchWithTimeout(url, init, ms) {
    if (typeof AbortController !== 'function') return fetch(url, init);   // 太老的环境只能直连
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms || 8000);
    const opts = Object.assign({}, init, { signal: ac.signal });
    return fetch(url, opts).finally(() => clearTimeout(timer));
  }

  async function refreshClientConfig(force) {
    const now = Date.now();
    if (!force && now - configFetchedAt < 60 * 1000) return false;
    try {
      // 必须有超时：boot() 里是 `await refreshClientConfig(true)`，
      // 没有超时的话，网络不通 / 服务端无响应时这个 fetch 会一直挂着，
      // 整个首屏初始化（画质、音量、主题、路由、首页数据）全被卡住，
      // 用户看到的是一片空白且不报错。3 秒拿不到就走原密钥继续。
      const r = await fetchWithTimeout(`${API}/client-config`, { cache: 'no-store' }, 3000);
      if (!r.ok) return false;
      const j = await r.json();
      let changed = false;
      if (j.api_key && j.api_key !== KEY) { KEY = j.api_key; changed = true; }
      if (typeof j.sharecode === 'string' && j.sharecode !== SHARE) { SHARE = j.sharecode; changed = true; }
      configFetchedAt = now;
      return changed;
    } catch (e) {
      return false;
    }
  }

  async function api(path, params = {}, opts = {}) {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') qs.set(k, v); });
    qs.set('api_key', KEY);
    if (SHARE) qs.set('sharecode', SHARE);
    const url = `${API}${path}?${qs.toString()}`;
    const init = opts.method ? {
      method: opts.method,
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    } : undefined;
    // 必须带超时：上游偶尔会卡住（SDK 自身重试最长可到几十秒），
    // 没有超时的话 fetch 一直挂着，首页骨架/列表 loading 就永远不结束。
    const ms = Number(opts.timeout) > 0 ? Number(opts.timeout) : 20000;
    let res = await fetchWithTimeout(url, init, ms);
    if (res.status === 401) {
      // 密钥被轮换过：拉一次最新密钥再重试
      if (await refreshClientConfig(true)) {
        qs.set('api_key', KEY);
        if (SHARE) qs.set('sharecode', SHARE);
        res = await fetchWithTimeout(`${API}${path}?${qs.toString()}`, init, ms);
      }
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('接口返回异常'); }
    if (!res.ok) throw new Error(data.detail || `请求失败 ${res.status}`);
    return data;
  }
  /* series_id 会一起带给后端：后端据此记 vid → series_id 映射，
     删除观看历史时按剧删缓存就不依赖易被风控的 getEpisodes。 */
  const streamUrl = (vid, quality, seriesId) =>
    `${API}/stream?vid=${encodeURIComponent(vid)}&quality=${encodeURIComponent(quality)}&api_key=${encodeURIComponent(KEY)}`
    + (seriesId ? `&series_id=${encodeURIComponent(seriesId)}` : '')
    + (SHARE ? `&sharecode=${encodeURIComponent(SHARE)}` : '');

  /* ---------------- 卡片 ---------------- */
  function normalize(item) {
    return {
      id: String(item.series_id || item.seriesId || item.id || ''),
      title: item.title || item.series_name || '未命名',
      cover: item.cover || item.series_cover || '',
      eps: Number(item.episode_cnt || item.episodeCount || 0),
      score: item.score || '',
      // 官网真实评分（「9.5」）。后端从 SDK tags 里的「9.5分」拎出来的；
      // 旧接口没有这个字段时退回本地 tags 里找一次，保证缓存里的老数据也能显示。
      rating: item.rating || (Array.isArray(item.tags)
        ? ((item.tags.find((t) => /^\d{1,2}(\.\d)?分$/.test(String(t || '').trim())) || '').replace(/分$/, ''))
        : ''),
      hot: item.hot || '',
      heat: Number(item.heat || 0),
      play: item.play_cnt || item.views || 0,
      tags: item.tags || item.category || [],
      intro: item.abstract || item.intro || item.description || '',
      rank: item.rank || 0,
      // 官方角标（新剧/预告）、榜单升降、平台推荐行
      tag: item.tag || '',
      change: item.change || null,
      promoted: !!item.promoted
    };
  }

  /* 热度角标：默认名次与热度同时显示，不再互相吞掉。
     首页与详情页「短剧推荐」传 { hideRank: true } 只保留热度；
     搜索、演员作品等其它列表仍显示 TOP 名次。
     score 是榜单自己的推荐值（如「994万推荐」），hot 是红果热度值，两者都保留。 */
  function badges(d, opts) {
    const hideRank = !!(opts && opts.hideRank);
    const hideHeat = !!(opts && opts.hideHeat);
    let s = '';
    if (d.rank && !hideRank) s += `<span class="badge rank">TOP ${d.rank}</span>`;
    if (hideHeat) return s;   // 首页横滑轨道：名次数字已占左上角，热度角标让位
    if (d.promoted) s += `<span class="badge promo">平台推荐</span>`;
    else if (d.hot) s += `<span class="badge heat">🔥 ${esc(d.hot)}</span>`;
    else if (d.score) s += `<span class="badge heat">${esc(d.score)}</span>`;
    return s;
  }

  function card(item, opts) {
    const d = normalize(item);
    // 搜索/演员作品等列表接口本身不带 rank，由调用方按列表顺序补名次；
    // 首页与短剧推荐走 hideRank 关掉 TOP，不影响其它列表。
    if (opts && opts.rank) d.rank = opts.rank;
    const node = el('div', 'card');
    const tags = Array.isArray(d.tags) ? d.tags : [];
    // 一行紧凑文案：全 84 集 · 9.4分 · 第1季 / 现代言情
    // 不再拼 score（「8378万热度」）——封面右上角的热度角标已经显示了，
    // 副标题里再写一遍只会把一行撑爆。
    const sub = [
      d.eps ? `全 ${d.eps} 集` : '',
      d.rating ? `${esc(d.rating)}分` : '',
      tags.slice(0, 2).join(' / '),
    ].filter(Boolean).join(' · ');
    // 分类/榜单网格的名次角标（1 金、2 银、3 铜、4 起透明底白字），
    // 和首页轨道同一套样式；由调用方传 rankNo（列表里的第几位）。
    const rankNo = (opts && opts.rankNo) || 0;
    const rankCls = rankNo >= 1 && rankNo <= 3 ? ` rank-${rankNo}` : '';
    node.innerHTML = `
      <div class="thumb">
        ${d.cover ? `<img loading="lazy" src="${d.cover}" alt="">` : ''}
        ${rankNo ? `<span class="badge no${rankCls}">${rankNo}</span>` : ''}
        ${badges(d, opts)}
        ${d.tag ? `<span class="badge tag">${esc(d.tag)}</span>` : ''}
        ${d.eps ? `<span class="ep-tag">${d.eps} 集</span>` : ''}
      </div>
      <div class="name">${d.title}</div>
      <div class="sub">${sub}</div>`;
    node.addEventListener('click', () => openDetail(d.id, d));
    return node;
  }

  /* ---------------- 首页 ---------------- */
  const home = { view: 'hot', page: 0, loading: false, done: false, items: [], selections: {} };
  // 顶部每个 tab 对应 SDK 的一个官方榜单分类，不再在热播榜二级栏里重复切分类。
  // 漫剧/真人剧/AI剧 已提升为顶部 tab（comic/real/ai），这里只保留榜单维度的映射。
  const VIEW_RANK = {
    hot:    { content: 'all',              board: 'ranklist_hot_play_sc' },
    series: { content: 'series_album',     board: 'series_album_hot_sc' },
    real:   { content: 'human',            board: 'human_hot_play' },
    comic:  { content: 'comic_series_rank',board: 'comic_series_hot_play' },
    ai:     { content: 'ai_playlet',       board: 'ai_playlet_hot_play' },
  };
  // 榜单状态：content=分类，board=官方榜单 ID
  const rankUI = { content: 'all', board: 'ranklist_hot_play_sc', cursor: '', meta: null };
  const grid = $('grid'), status = $('status'), sentinel = $('sentinel');
  // seriesId → 内容类别（真人剧/漫剧/AI剧/全部）。卡片经多次 normalize 会丢字段，
  // 所以用独立映射记录，详情页「短剧推荐」按它选同类热播榜。
  const cardCategory = new Map();
  const rememberCategory = (id, content) => {
    if (!id || !content) return;
    // 更具体的类别（human/comic/ai/series_album）覆盖笼统的 all；
    // 同类之间以最新一次为准。首页 banner 先把剧记成 all，后面的分类 tab 要能纠正它。
    const prev = cardCategory.get(String(id));
    if (prev !== content && (prev === 'all' || prev === undefined || content !== 'all')) {
      cardCategory.set(String(id), content);
    }
  };
  const homeHero = $('homeHero'), homeSections = $('homeSections'), topicBar = $('topicBar');
  const rankBar = $('rankBar');
  let homeFeedGen = 0;      // 首页增强区的代际，切 tab 时作废旧请求
  let bannerTimer = 0;      // Banner 自动轮播定时器
  let seasonRowCleanup = null; // 全季横滑轨道的事件清理

  /* 把上游条目数组归一成统一结构（Banner / 横滑轨道用）。
     content 传入时记入映射，供详情页「短剧推荐」按同类推荐。 */
  function toCards(items, content) {
    return (Array.isArray(items) ? items : []).map(normalize).filter((d) => {
      if (!d.id || !d.title) return false;
      if (content) rememberCategory(d.id, content);
      return true;
    });
  }

  /* 沉浸式背景 Banner：图片作页面顶部背景（向下 mask 渐隐），文案浮在图上。
     图片层与文案层分离，切换时两层同步；5 秒自动轮播、悬停暂停、指示点可点。 */
  function renderBanner(host, cards, bgOnly) {
    clearInterval(bannerTimer);
    if (!host) return;
    // 只要进入了渲染流程，骨架就必须退场：哪怕榜单为空（接口失败/上游抖动），
    // 也不能把骨架永远挂在页面上（之前空列表直接 return，骨架就一直卡着）。
    dropBootSkeleton();
    if (!cards.length) { host.innerHTML = ''; return; }
    document.body.classList.add('hero-bg-view');
    // 分类页只铺背景图，不要文案/标签/立即观看/指示点（bgOnly）
    if (bgOnly) document.body.classList.add('hero-bg-only');
    else document.body.classList.remove('hero-bg-only');
    const box = el('div', 'hero-banner');
    // 背景层：各 slide 的封面图（带渐隐 mask）
    const bg = el('div', 'home-hero-bg');
    bg.innerHTML = cards.map((d, i) => `
      <div class="hero-slide${i === 0 ? ' on' : ''}" data-i="${i}">
        ${d.cover ? `<img loading="${i === 0 ? 'eager' : 'lazy'}"${i === 0 ? ' fetchpriority="high"' : ''} src="${esc(d.cover)}" alt="">` : ''}
      </div>`).join('');
    box.appendChild(bg);
    box.appendChild(el('div', 'hero-scrim'));
    let copy = null, dots = [], chip = null, title = null, meta = null, desc = null;
    if (!bgOnly) {
      // 遮罩层 + 文案层（文案随轮播切换，避免每张图重复一份）
      // 结构对齐参考项目 duanju-web 的 hero：kicker → 标题 → meta → 简介 → 两个按钮
      copy = el('div', 'hero-copy');
      copy.innerHTML = `
        <span class="hero-chip"></span>
        <h2></h2>
        <div class="hero-meta"></div>
        <p class="hero-desc"></p>
        <div class="hero-actions">
          <button class="hero-play">▶ 立即观看</button>
          <button class="hero-detail">查看详情</button>
        </div>`;
      box.appendChild(copy);
      box.insertAdjacentHTML('beforeend',
        `<div class="hero-dots">${cards.map((_, i) => `<i class="${i === 0 ? 'on' : ''}"></i>`).join('')}</div>`);
      dots = [...box.querySelectorAll('.hero-dots i')];
      chip = copy.querySelector('.hero-chip');
      title = copy.querySelector('h2');
      meta = copy.querySelector('.hero-meta');
      desc = copy.querySelector('.hero-desc');
    }
    host.innerHTML = '';
    host.appendChild(box);
    const slides = [...bg.querySelectorAll('.hero-slide')];
    let idx = 0, paused = false;
    const go = (n) => {
      idx = ((n % cards.length) + cards.length) % cards.length;
      const d = cards[idx];
      slides.forEach((s, i) => s.classList.toggle('on', i === idx));
      if (!bgOnly) {
        dots.forEach((x, i) => x.classList.toggle('on', i === idx));
        chip.textContent = idx === 0 ? '重磅推荐' : '热播';
        title.textContent = d.title;
        // 上游的 score 已经是成品文案（「8297万热度」「994万推荐」），
        // 只有纯数字才补「分」，否则会拼成「8297万热度 分」。
        // 另外 textContent 不走 HTML 解析，这里不能 esc（会把 & 变成 &amp;）。
        const scoreTxt = d.score ? String(d.score).replace(/<[^>]*>/g, '') : '';
        const scoreFull = scoreTxt && /^[\d.]+$/.test(scoreTxt) ? scoreTxt + ' 分' : scoreTxt;
        // 顺序：全 N 集 · 热度 · 评分。评分紧跟在热度后面，
        // 两条数字型信息挨在一起，读起来是一组。
        const parts = [d.eps ? '全 ' + d.eps + ' 集' : '', scoreFull,
          d.rating ? d.rating + ' 分' : ''].filter(Boolean);
        meta.textContent = parts.join(' · ');
        desc.textContent = d.intro || '';
      }
    };
    go(0);
    if (!bgOnly) {
      // 整块可点进详情；指示点单独处理不冒泡
      box.addEventListener('click', (e) => {
        if (e.target.closest('.hero-dots')) return;
        openDetail(cards[idx].id, cards[idx]);
      });
      dots.forEach((d, i) => d.addEventListener('click', (e) => { e.stopPropagation(); go(i); }));
    }
    box.addEventListener('mouseenter', () => { paused = true; });
    box.addEventListener('mouseleave', () => { paused = false; });
    bannerTimer = setInterval(() => { if (!paused && player.hidden) go(idx + 1); }, 5000);
  }

  /* 首页横滑轨道卡片：左上角只放名次数字（1/2/3…），不放评分。
     评分只在详情页和榜单网格里出现，首页轨道保持干净。 */
  function hcard(d, opts) {
    const c = el('div', 'hcard');
    const rankNo = (opts && opts.rankNo) || 0;
    const rankCls = rankNo >= 1 && rankNo <= 3 ? ` rank-${rankNo}` : '';
    c.innerHTML = `
      <div class="thumb">
        ${d.cover ? `<img loading="lazy" src="${esc(d.cover)}" alt="">` : ''}
        ${rankNo ? `<span class="badge no${rankCls}">${rankNo}</span>` : ''}
        ${badges(d, opts)}
        ${d.tag ? `<span class="badge tag">${esc(d.tag)}</span>` : ''}
        ${d.eps ? `<span class="ep-tag">${d.eps} 集</span>` : ''}
      </div>
      <div class="name">${esc(d.title)}</div>`;
    c.addEventListener('click', () => openDetail(d.id, d));
    return c;
  }

  /* 分区横滑轨道：标题 + 可横向滑动的卡片行，「查看更多」切到对应分类 tab */
  function renderRow(name, arg, cards, hideMore) {
    if (!cards.length) return null;
    const sec = el('div', 'home-section');
    const title = el('div', 'sec-title');
    title.innerHTML = `<h2>${esc(name)}</h2>`
      + (hideMore ? '' : `<span class="more" data-arg="${esc(arg)}">查看更多</span>`);
    const row = el('div', 'hrow');
    // 左上角显示名次数字 1/2/3…；hideRank 关掉 badges() 里的「TOP N」角标，
    // 否则两个角标会叠在同一个位置。
    cards.forEach((d, i) => row.appendChild(hcard(d, { rankNo: i + 1, hideRank: true })));
    const more = title.querySelector('.more');
    if (more) more.addEventListener('click', () => switchTab(arg));
    sec.appendChild(title);
    sec.appendChild(row);
    return sec;
  }

  /* 首页增强区：Banner（热播榜前 6）+ 真人剧 / 漫剧 / AI短剧 / 系列剧 四条横滑轨道。
     手机端顶部 tab 行隐藏后，系列剧入口走这里的「查看更多」。 */
  let homeFeedTries = 0;   // 首页首屏连续空结果的次数（用于自动重试）
  function homeFeedEmpty(gen) {
    // 一份数据都没拿到：给出可点的重试，而不是把骨架永远挂在那里
    homeSections.innerHTML = '';
    const box = el('div', 'home-empty');
    box.innerHTML = '<p>内容加载失败，请检查网络后重试</p><button class="btn primary">重试</button>';
    const btn = box.querySelector('button');
    if (btn) btn.addEventListener('click', () => {
      if (gen !== homeFeedGen) return;
      homeSections.innerHTML = '';
      renderHomeFeed(gen);
    });
    homeSections.appendChild(box);
  }
  async function renderHomeFeed(gen) {
    if (!homeHero || !homeSections) return;
    // 服务端注入的首屏数据（index.html 里的 window.__BOOT_HOME__）：
    // 有就直接用，不用等 5 个接口往返——这是首屏最快的一条路。
    // 用完立即清掉，之后切 tab 回来会正常走接口拉最新数据。
    const boot = window.__BOOT_HOME__;
    window.__BOOT_HOME__ = null;
    let rank = null, real = null, comic = null, ai = null, series = null;
    try {
      if (boot) {
        rank = boot.rank; real = boot.real; comic = boot.comic; ai = boot.ai; series = boot.series;
      } else {
        // 三条分区轨道用筛选面板自带的「最高热度」排序（sort=hot_score），
        // 与分类 tab 默认口径一致，显示的是全类别热度最高的剧。
        const hotSel = JSON.stringify({ sort: ['hot_score'] });
        [rank, real, comic, ai, series] = await Promise.all([
          api('/rank', { board: 'ranklist_hot_play_sc', limit: 6 }, { timeout: 12000 }).catch(() => null),
          api('/catalog', { channel: 'real', page: 1, limit: 10, selections: hotSel }, { timeout: 12000 }).catch(() => null),
          api('/catalog', { channel: 'comic', page: 1, limit: 10, selections: hotSel }, { timeout: 12000 }).catch(() => null),
          api('/catalog', { channel: 'ai', page: 1, limit: 10, selections: hotSel }, { timeout: 12000 }).catch(() => null),
          api('/rank', { board: 'series_album_hot_sc', content: 'series_album', limit: 10 }, { timeout: 12000 }).catch(() => null),
        ]);
      }
    } catch (e) {
      // 单个接口失败已 catch 成 null，只有意外异常才到这里：按「没拿到数据」处理
    }
    if (gen !== homeFeedGen) return;   // 期间切走了视图
    const banner = toCards(rank && rank.items, 'all');
    renderBanner(homeHero, banner);
    homeSections.innerHTML = '';
    let rows = 0;
    [
      ['真人剧', 'real', real, 'human'],
      ['漫剧', 'comic', comic, 'comic_series_rank'],
      ['AI短剧', 'ai', ai, 'ai_playlet'],
      ['系列剧', 'series', series, 'series_album'],
    ].forEach(([name, arg, data, content]) => {
      const row = renderRow(name, arg, toCards(data && data.items, content).slice(0, 10));
      if (row) { homeSections.appendChild(row); rows += 1; }
    });
    // 这次渲染结束，骨架无论如何都退场（之前只在 Banner 有数据时才撤，
    // 榜单为空/接口全失败时骨架会永远挂在页面上，页面看起来像卡死）。
    dropBootSkeleton();
    if (!banner.length && !rows) {
      // 服务刚重启（更新后自动重启）/上游抖动时很常见：自动重试两次，再失败才给提示
      if (homeFeedTries < 2) {
        homeFeedTries += 1;
        const wait = 1200 * homeFeedTries;
        setTimeout(() => { if (gen === homeFeedGen) renderHomeFeed(gen); }, wait);
      } else {
        homeFeedTries = 0;
        homeFeedEmpty(gen);
      }
    } else {
      homeFeedTries = 0;
    }
  }

  /* 榜单切换栏：分类已提升到顶部 tab（热播榜=全部/系列剧/漫剧/真人剧/AI剧各一个 tab），
     这里只保留当前分类下的官方榜单行（推荐榜/热播榜/新剧榜…），不再重复分类切换。 */
  function renderRankBar(meta) {
    if (!rankBar) return;
    // 五个 tab 默认都是榜单数据源；选了筛选条件时走 catalog，隐藏榜单栏
    const hasFilter = home.selections && Object.keys(home.selections).length > 0;
    const isRankView = !!VIEW_RANK[home.view] && !hasFilter;
    if (!isRankView || !meta || !(meta.contents || []).length) {
      rankBar.hidden = true; rankBar.innerHTML = ''; return;
    }
    const groups = meta.contents;
    const want = VIEW_RANK[home.view] || VIEW_RANK.hot;
    const g = groups.find((x) => x.id === want.content) || groups[0];
    if (!(g.boards || []).some((b) => b.id === rankUI.board)) {
      rankUI.board = (g.boards && g.boards[0] && g.boards[0].id) || rankUI.board;
    }
    rankBar.hidden = false;
    rankBar.innerHTML = `<div class="rank-line">${(g.boards || []).map((b) =>
      `<button class="rank-chip${b.id === rankUI.board ? ' on' : ''}" data-board="${esc(b.id)}">${esc(b.name)}</button>`).join('')}</div>`;
    rankBar.onclick = (e) => {
      const btn = e.target.closest('.rank-chip');
      if (!btn || !btn.dataset.board) return;
      if (btn.dataset.board === rankUI.board) return;
      // 点击立刻切选中态，不等接口返回——否则点了没反应，要等数据回来才跳。
      rankBar.querySelectorAll('.rank-chip').forEach((b) =>
        b.classList.toggle('on', b === btn));
      reloadRank(btn.dataset.board);
    };
  }

  function reloadRank(board) {
    rankUI.board = board; rankUI.cursor = '';
    homeGen += 1;
    home.page = 0; home.loading = false; home.done = false; home.items = [];
    grid.innerHTML = ''; status.textContent = '';
    skeleton();
    loadHome();
  }

  function clearHomeExtras() {
    clearInterval(bannerTimer);
    document.body.classList.remove('hero-bg-view', 'hero-bg-only');
    if (homeHero) homeHero.innerHTML = '';
    if (homeSections) homeSections.innerHTML = '';
    if (topicBar) { topicBar.innerHTML = ''; topicBar.hidden = true; }
    if (rankBar) { rankBar.innerHTML = ''; rankBar.hidden = true; rankBar.onclick = null; }
  }

  /* 分类筛选：直接用 SDK shortFilterPanel 的官方筛选面板（体裁/主题/角色等 7 行），
     选中后走后端 shortFilter 重新取列表，不再拿已加载卡片的 tags 本地凑数。 */
  const FILTER_GENRE = { real: 'short_play', comic: 'comic_series', ai: 'ai_series' };
  // 筛选面板展开态：默认整体折叠，只显示一行摘要；展开后每行也能单独收起。
  const filterUI = { open: false, rows: {} };   // rows[key]=true 表示该行已展开

  function selectedLabels(rows) {
    const out = [];
    rows.forEach((row) => {
      const vals = home.selections[row.key] || [];
      vals.forEach((v) => {
        const opt = (row.options || []).find((o) => String(o.value !== undefined ? o.value : o.key || '') === String(v));
        if (opt) out.push({ key: row.key, name: row.name, label: String(opt.name || opt.label || '') });
      });
    });
    return out;
  }

  async function renderTopicBar() {
    if (!topicBar) return;
    if (home.view === 'index' || home.view === 'hot' || home.view === 'series' || home.view === 'mine') {
      topicBar.innerHTML = ''; topicBar.hidden = true; return;
    }
    try {
      const r = await api('/filters', { genre: FILTER_GENRE[home.view] || 'short_play' });
      const rows = ((r && r.rows) || []).filter((x) => x && x.key && x.key !== 'genre'
        && Array.isArray(x.options) && x.options.length);
      if (!rows.length) { topicBar.innerHTML = ''; topicBar.hidden = true; return; }
      topicBar.hidden = false;
      topicBar.className = 'topic-bar';
      const chosen = selectedLabels(rows);
      const extra = chosen.filter((x) => x.key !== 'sort');
      const summary = chosen.map((x) => `<span class="fs-tag">${esc(x.label)}</span>`).join('');

      if (!filterUI.open) {
        // 折叠态：一行摘要 + 展开按钮，不再让几十个标签占满首屏
        topicBar.innerHTML = `
          <div class="filter-bar">
            <button class="filter-open" data-act="open">筛选${extra.length ? ` <em>${extra.length}</em>` : ''} <span class="caret">▾</span></button>
            <div class="filter-summary">${summary || '<span class="muted">全部</span>'}</div>
          </div>`;
      } else {
        // 展开态：排序行默认展开，其余行按 rows[key] 决定
        topicBar.innerHTML = `
          <div class="filter-bar">
            <button class="filter-open" data-act="close">收起筛选 <span class="caret">▴</span></button>
            <button class="filter-reset" data-act="reset">重置</button>
          </div>
          ${rows.map((row) => {
            const rowOpen = row.key === 'sort' || filterUI.rows[row.key] === true;
            const vals = home.selections[row.key] || [];
            const cur = vals.map((v) => {
              const opt = (row.options || []).find((o) => String(o.value !== undefined ? o.value : o.key || '') === String(v));
              return opt ? String(opt.name || opt.label || '') : '';
            }).filter(Boolean).join('/');
            return `<div class="filter-row${rowOpen ? '' : ' folded'}">
              <button class="filter-label" data-act="row" data-key="${esc(row.key)}">${esc(row.name)}${cur ? ' · <b>' + esc(cur) + '</b>' : ''} <span class="caret">${rowOpen ? '▾' : '▸'}</span></button>
              <div class="filter-options">${row.options.slice(0, 30).map((o) => {
                const val = String(o.value !== undefined ? o.value : o.key || '');
                const on = vals.includes(val);
                return `<button class="topic-chip${on ? ' active' : ''}" data-key="${esc(row.key)}" data-val="${esc(val)}">${esc(o.label)}</button>`;
              }).join('')}</div>
            </div>`;
          }).join('')}`;
      }

      topicBar.onclick = (e) => {
        const act = e.target.closest('[data-act]');
        if (act) {
          const a = act.dataset.act;
          if (a === 'open') { filterUI.open = true; renderTopicBar(); return; }
          if (a === 'close') { filterUI.open = false; renderTopicBar(); return; }
          if (a === 'row') {
            const k = act.dataset.key;
            const isOpen = filterUI.rows[k] === undefined ? (k === 'sort') : filterUI.rows[k];
            filterUI.rows[k] = !isOpen;
            renderTopicBar(); return;
          }
          if (a === 'reset') {
            home.selections = (home.view !== 'hot' && home.view !== 'series') ? { sort: ['hot_score'] } : {};
            reloadCatalog(); return;
          }
        }
        const b = e.target.closest('.topic-chip');
        if (!b) return;
        const key = b.dataset.key, val = b.dataset.val;
        const cur = home.selections[key] || [];
        if (cur.includes(val)) {
          delete home.selections[key];
          if (key === 'sort' && home.view !== 'hot' && home.view !== 'series') {
            home.selections.sort = ['hot_score'];
          }
        } else {
          home.selections[key] = [val];
        }
        reloadCatalog();
      };
    } catch (e) {
      topicBar.innerHTML = ''; topicBar.hidden = true;
    }
  }

  function reloadCatalog() {
    homeGen += 1;
    home.page = 0; home.loading = false; home.done = false; home.items = [];
    grid.innerHTML = ''; status.textContent = '';
    // 取消全部筛选时回到该 tab 的官方热播榜，重置榜单状态与游标
    const want = VIEW_RANK[home.view];
    if (want) { rankUI.content = want.content; rankUI.board = want.board; rankUI.cursor = ''; }
    skeleton();
    loadHome();
  }

  function applyTopicFilter() {
    let shown = 0;
    [...grid.children].forEach((node) => {
      const d = node._card;
      const ok = !home.topic || (d && (Array.isArray(d.tags) ? d.tags : []).includes(home.topic));
      node.style.display = ok ? '' : 'none';
      if (ok) shown += 1;
    });
    status.textContent = home.topic
      ? `—「${home.topic}」共 ${shown} 部 —`
      : (home.done ? `— 共 ${home.items.length} 部，已经到底了 —` : '');
  }

  function skeleton(n = 6) {
    grid.innerHTML = '';
    for (let i = 0; i < n; i++) grid.appendChild(el('div', 'skeleton'));
  }

  let homeGen = 0;
  /* 首屏骨架（写死在 index.html 的 #bootSkel）只在 JS 就绪前顶住第一屏，
     第一次渲染任何视图时清掉；之后所有内容都由 JS 生成。 */
  function dropBootSkeleton() {
    const s = $('bootSkel');
    if (s && s.parentNode) s.parentNode.removeChild(s);
  }
  function resetHome(view) {
    // 注意：这里**不**清首屏骨架。骨架要一直顶到第一份真实内容画上去为止
    // （见 renderBanner / loadHome / renderMine 里的 dropBootSkeleton），
    // 否则 boot() 等 /client-config 的那几百毫秒里页面会先空一下再出内容。
    // 每次切视图都换一代，丢弃上一代还在飞行的请求结果，
    // 否则重复 reset 会让第二次请求又从 offset=0 开始，拿回重复数据后误判「到底了」
    homeGen += 1;
    homeFeedGen += 1;
    home.started = true;
    home.view = view; home.page = 0; home.loading = false; home.done = false; home.items = [];
    home.topic = '';
    // 底部导航选中态跟着视图走（函数声明会提升，这里调用没问题）
    setTabbarActive(view);
    // 分类 tab 默认就用筛选面板自带的「最高热度」官方排序（sort=hot_score），
    // 而不是自己绕去映射榜单 ID。该选项会在面板里显示选中态。
    home.selections = VIEW_RANK[view] && view !== 'hot' && view !== 'series'
      ? { sort: ['hot_score'] } : {};
    // 榜单翻页游标必须清零：否则切走再点回热播榜会从上次的位置续取，
    // 表现为「每次点击榜单 tab 都换一批剧」。
    rankUI.cursor = '';
    // 热播榜与系列剧 tab 各自绑定官方榜单分类与默认榜；切回来时恢复各自的选择。
    const want = VIEW_RANK[view];
    if (want) { rankUI.content = want.content; rankUI.board = want.board; }
    // 筛选面板每次切 tab 回到折叠态
    filterUI.open = false; filterUI.rows = {};
    grid.innerHTML = ''; status.textContent = '';
    clearHomeExtras();
    if (view === 'mine') return renderMine();
    if (view === 'index') {
      // 首页：只展示 Banner + 三条分区轨道，不再堆下方榜单网格
      home.done = true;
      renderHomeFeed(homeFeedGen);
      return;
    }
    // 热播榜与三个分类：加载网格列表
    skeleton();
    loadHome();
  }

  async function loadHome() {
    if (!home.started || home.loading || home.done) return;
    const gen = homeGen;
    home.loading = true;
    status.innerHTML = '<span class="loading-dot"></span><span class="loading-dot"></span><span class="loading-dot"></span>';
    try {
      let items = [];
      let more = false;
      let rankResult = null;
      // 热播榜/系列剧 tab 走官方榜单接口；真人剧/漫剧/AI短剧走筛选流，
      // 默认 selections 里带 sort=hot_score（筛选面板「全部推荐→最高热度」），
      // 这本来就是官方的按热度排序，不必自己映射榜单 ID。
      const isRankTab = home.view === 'hot' || home.view === 'series';
      const hasFilter = home.selections && Object.keys(home.selections).length > 0;
      if (isRankTab) {
        // 官方榜单每页只有 10~12 条，用 SDK cursor 续页，不再拿 offset×30 硬切
        const params = { board: rankUI.board, limit: 30 };
        if (rankUI.content && rankUI.content !== 'all') params.content = rankUI.content;
        if (rankUI.cursor) params.cursor = rankUI.cursor;
        else params.offset = home.page * 30;
        rankResult = await api('/rank', params);
        items = rankResult.items || [];
        more = !!rankResult.has_more;
      } else {
        const params = { channel: home.view, page: home.page + 1 };
        if (hasFilter) params.selections = JSON.stringify(home.selections);
        const r = await api('/catalog', params);
        items = r.items || [];
        more = !!r.has_more;
      }

      if (gen !== homeGen) return;   // 期间切换了视图，这批数据作废
      if (rankResult) {
        if (rankResult.contents && rankResult.contents.length) rankUI.meta = { contents: rankResult.contents };
        rankUI.cursor = String(rankResult.cursor || '');
        if (home.page === 0) renderRankBar(rankUI.meta);
      } else if (rankBar && !rankBar.hidden) {
        // 筛选模式下隐藏榜单切换栏，避免残留上一次的榜单 chips
        rankBar.hidden = true; rankBar.innerHTML = ''; rankBar.onclick = null;
      }
      if (home.page === 0) {
        grid.innerHTML = '';
        // 各分类页也继承首页的轮播背景：用本分类首批数据渲染 Banner（含文案/立即观看）
        if (homeHero && homeSections) {
          renderBanner(homeHero, toCards(items).slice(0, 6), true);  // 分类页只要背景图
          homeSections.innerHTML = '';
        }
      }
      const seen = new Set(home.items.map((x) => x.id));
      let added = 0;
      items.forEach((it) => {
        const d = normalize(it);
        if (d.id && seen.has(d.id)) return;   // 跨页去重
        if (d.id) seen.add(d.id);
        home.items.push(d);
        // 记住这张卡片来自哪个 tab（全部/真人剧/漫剧/AI剧），详情页「短剧推荐」
        // 按同一类别推热度最高的剧（用户要求：看漫剧推漫剧、看真人剧推真人剧）。
        // 注意：card(it) 内部会重新 normalize，不能直接往 d 上挂字段，必须走映射。
        rememberCategory(d.id, (VIEW_RANK[home.view] || {}).content || 'all');
        // 名次角标用列表里的实际位次（跨页累加，不是每页从 1 重数）
        const node = card(it, { hideRank: true, rankNo: home.items.length });
        node._card = d;                        // 题材筛选时按 tags 过滤用
        grid.appendChild(node);
        added += 1;
      });
      if (added > 0) dropBootSkeleton();   // 有真实卡片了，骨架退场

      home.page += 1;
      if (added === 0 || !more || home.items.length >= 600) home.done = true;
      if (home.topic) applyTopicFilter();      // 已选题材时，新翻页数据沿用过滤
      else status.textContent = home.items.length === 0
        ? '暂无内容'
        : (home.done ? `— 共 ${home.items.length} 部，已经到底了 —` : '');
      if (home.page === 1) renderTopicBar();   // 首屏数据到位后聚合题材 chips
    } catch (e) {
      if (gen === homeGen) {
        status.textContent = e.message || '加载失败';
        home.done = true;
      }
    } finally {
      if (gen === homeGen) {
        home.loading = false;
        dropBootSkeleton();   // 分类页首屏请求结束（成功或失败），骨架都不该再留着
      }
    }
    maybeFill();
  }

  /* 首屏没填满视口时继续拉，避免「一屏只有 30 个」的错觉 */
  function maybeFill() {
    if (home.done || home.view === 'mine' || home.view === 'index') return;
    // 正在加载就等它结束再判断，否则这次机会被吞掉，页面会停在 24 条
    if (home.loading) { setTimeout(maybeFill, 300); return; }
    const rect = sentinel.getBoundingClientRect();
    if (rect.top < window.innerHeight + 1200) {
      setTimeout(() => { if (!home.done && !home.loading) loadHome(); }, 150);
    }
  }

  /* 记录「这部剧看过哪些分集」，删缓存时才知道要删哪些文件 */
  function rememberVid(seriesId, vid) {
    if (!seriesId || !vid) return;
    const map = store.get('mr.vids', {});
    const arr = map[seriesId] || [];
    if (!arr.includes(vid)) {
      arr.push(vid);
      map[seriesId] = arr.slice(-300);
      store.set('mr.vids', map);
    }
  }

  /* 把该剧**全部分集**记进索引，而不只是看过的那几集。
     原因：播放时会预热下一集（预载缓存），它从没被「播放」过，
     旧的 rememberVid 只记当前集，导致删历史时预热的那集缓存残留。
     后端 getEpisodes 受上游风控影响经常取不到分集列表（实测
     「App 未返回剧集列表（空 data）」），靠后端补全不可靠，
     所以这里在前端就把整部剧的 vid 名单存好，删缓存时一次删干净。
     只在实际播放时记录，避免「只是点开详情没看」也占索引。 */
  function rememberVidList(seriesId, episodes) {
    if (!seriesId || !Array.isArray(episodes) || !episodes.length) return;
    const map = store.get('mr.vids', {});
    const arr = map[seriesId] || [];
    const set = new Set(arr);
    for (const e of episodes) {
      const v = e && e.vid ? String(e.vid) : '';
      if (v) set.add(v);
    }
    map[seriesId] = Array.from(set).slice(-300);
    store.set('mr.vids', map);
  }

  /* 删本地记录时同步删后端解密缓存。
     传 series_id 让后端补全该剧全部分集：前端只记得看过的那几集，
     预热提前落盘的下一集缓存不在这里，只按 vid 删会漏。 */
  async function purgeCache(seriesId, extraVid) {
    if (!seriesId) return null;
    const map = store.get('mr.vids', {});
    const vids = new Set(map[seriesId] || []);
    if (extraVid) vids.add(extraVid);
    const qs = new URLSearchParams({ series_id: seriesId, api_key: KEY });
    if (vids.size) qs.set('vid', Array.from(vids).join(','));
    if (SHARE) qs.set('sharecode', SHARE);
    try {
      const r = await fetch(`${API}/cache/delete?${qs.toString()}`);
      return await r.json();
    } catch (e) {
      return null;
    }
  }

  /* ---------------- 我的 ---------------- */
  const ICON_USER = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><circle cx="12" cy="8" r="4" fill="currentColor"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7z" fill="currentColor"/></svg>';

  /* 待播信息：官方「预计12月16日上线」+「84.3万人预约」。
     这两个数只有官方上新日历（newReleases）里有，详情接口 getSeries 拿不到
     （status/created_at/follow_count 都不是）。后端 /sdk/upcoming 把日历里
     今天起所有未上线作品压成一条列表并全局缓存 10 分钟，这里第一次进「我的」
     拉一次，拿到后重渲染预约列表。
     匹配不到就保持原文案——官方只在上线前一周内才预告，更早的预约本来就没有
     这两个数，不能编。 */
  let upcomingMap = null;        // series_id -> item
  let upcomingByTitle = null;    // title -> item（老记录 nextId 不可靠时的兜底）
  let upcomingLoading = false;
  function loadUpcoming(done) {
    if (upcomingMap || upcomingLoading) return;
    upcomingLoading = true;
    api('/sdk/upcoming', {}).then((r) => {
      const byId = {}, byTitle = {};
      ((r && r.items) || []).forEach((x) => {
        const sid = String(x.series_id || '');
        if (sid) byId[sid] = x;
        if (x.title) byTitle[String(x.title)] = x;
      });
      upcomingMap = byId;
      upcomingByTitle = byTitle;
      if (done) done(byId);
    }).catch(() => { upcomingMap = {}; upcomingByTitle = {}; })
      .then(() => { upcomingLoading = false; });
  }
  /** 取某条预约对应那一季的官方待播信息；没有则返回 null。
   *
   *  绝不能只信 nextId：实测有预约记录的 nextId 指向了**别的剧**（「真实千金宝…
   *  第十八季」那条显示成了「聚宝仙盆之杂灵根才是真BOSS第十八季」的预约人数）。
   *  这个字段本来就被标记过不可靠（旧版本错存过 undefined / 当前季 id），
   *  所以 id 命中后必须再用季名核对一遍，对不上就退回按季名精确匹配；
   *  都对不上宁可不显示，也不能把别的剧的预约人数挂在这部剧上。 */
  function upcomingOf(r) {
    if (!upcomingMap) return null;
    const want = String(r.nextTitle || '').trim();
    const sid = String(r.nextId || '');
    const byId = (sid && sid !== 'undefined' && sid !== String(r.id)) ? upcomingMap[sid] : null;
    // id 命中且季名一致（或两边都没有季名）才采信
    if (byId && (!want || !byId.title || byId.title === want)) return byId;
    const byTitle = (want && upcomingByTitle) ? upcomingByTitle[want] : null;
    return byTitle || null;
  }

  function renderMine() {
    dropBootSkeleton();
    const hist = records.history();
    const fav = records.favs();
    const resv = reservations();
    const rows = Object.values(hist).sort((a, b) => b.ts - a.ts).slice(0, 12);
    const favs = Object.values(fav).sort((a, b) => b.ts - a.ts).slice(0, 12);
    const resvs = Object.keys(resv).map((sid) => Object.assign({ id: sid }, resv[sid]))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    const allHist = Object.values(hist);
    const totalEp = allHist.reduce((n, r) => n + (Number(r.index) || 0), 0);
    grid.innerHTML = '';
    status.textContent = '';
    const wrap = el('div', 'mine');
    wrap.style.gridColumn = '1 / -1';
    wrap.innerHTML = `
      <div class="mine-hero">
        <div class="mh-glow"></div>
        <div class="mh-main">
          <div class="mh-avatar">${ICON_USER}</div>
          <div class="mh-info">
            <h2>我的片单</h2>
            <div class="mh-stats">
              <span><b>${allHist.length}</b>部看过</span>
              <span><b>${totalEp}</b>集</span>
              <span><b>${favs.length}</b>部收藏</span>
              <span><b>${resvs.length}</b>部预约</span>
            </div>
          </div>
        </div>
      </div>
      <div class="mine-tabs" id="mineTabs">
        <button class="mt on" data-tab="history">继续观看${allHist.length ? `<i>${allHist.length}</i>` : ''}</button>
        <button class="mt" data-tab="fav">我的收藏${favs.length ? `<i>${favs.length}</i>` : ''}</button>
        <button class="mt" data-tab="resv">我的预约${resvs.length ? `<i>${resvs.length}</i>` : ''}</button>
      </div>
      <div class="mine-panel" data-panel="history"><div class="mini-list" id="historyList"></div></div>
      <div class="mine-panel" data-panel="fav" hidden><div class="mini-list" id="favList"></div></div>
      <div class="mine-panel" data-panel="resv" hidden><div class="mini-list" id="reserveList"></div></div>
      <div class="mine-settings">
        <div class="ms-head">设置</div>
        <div class="ms-sync" id="syncBox">
          <div class="ms-sync-head">
            <span class="ms-sync-title">多设备同步</span>
            <span class="ms-sync-state" id="syncState"></span>
          </div>
          <div class="ms-sync-body" id="syncBody">
            <input id="syncCodeInput" class="ms-sync-input" type="text" maxlength="32"
              placeholder="起个同步码，如 mycode123" autocomplete="off" spellcheck="false">
            <button class="ms-sync-gen" id="syncGenBtn" type="button" title="随机生成一个">生成</button>
            <button class="ms-sync-btn" id="syncEnableBtn">开启</button>
          </div>
          <div class="ms-sync-tip" id="syncTip"></div>
        </div>
        <button class="ms-row" id="cacheRow">
          <span>播放缓存</span><span class="ms-val" id="cacheVal">读取中…</span>
        </button>
        <button class="ms-row" id="clearCacheBtn">
          <span>清空观看历史</span><span class="ms-arrow">›</span>
        </button>
        <button class="ms-row" id="resetDeviceBtn">
          <span>更换播放设备</span><span class="ms-arrow">›</span>
        </button>
        <button class="ms-row" id="diagBtn">
          <span>播放链路检测</span><span class="ms-val" id="diagVal"></span><span class="ms-arrow">›</span>
        </button>
        <button class="ms-row" id="versionRow"><span>版本与更新</span><span class="ms-val" id="verVal">—</span><span class="ms-arrow">›</span></button>
      </div>`;
    const reserveList = wrap.querySelector('#reserveList');
    const historyList = wrap.querySelector('#historyList');
    const favList = wrap.querySelector('#favList');
    if (resvs.length) {
      resvs.forEach((r) => reserveList.appendChild(reserveRow(r)));
      // 首次进来拉一次待播信息，拿到后重渲染一遍（只在仍停留在「我的」时刷）
      if (!upcomingMap) loadUpcoming(() => { if (home.view === 'mine') renderMine(); });
    } else reserveList.innerHTML = '<div class="empty">还没有预约。在详情页点「预约下一季」，下一季上线时会提醒你</div>';
    if (rows.length) rows.forEach((r) => historyList.appendChild(miniRow(r, true)));
    else historyList.innerHTML = '<div class="empty">还没有观看记录，去首页挑一部吧</div>';
    if (favs.length) favs.forEach((r) => favList.appendChild(miniRow(r, false)));
    else favList.innerHTML = '<div class="empty">还没有收藏，详情页点「收藏」即可加入</div>';
    grid.appendChild(wrap);

    // Tab 切换：三个列表不再垂直堆叠
    const tabs = wrap.querySelector('#mineTabs');
    if (tabs) {
      tabs.addEventListener('click', (ev) => {
        const b = ev.target.closest('.mt');
        if (!b) return;
        tabs.querySelectorAll('.mt').forEach((x) => x.classList.toggle('on', x === b));
        wrap.querySelectorAll('.mine-panel').forEach((p) => {
          p.hidden = p.dataset.panel !== b.dataset.tab;
        });
      });
    }

    // 缓存占用：读一次 /cache/info，点一下可清理
    const cacheVal = $('cacheVal');
    const cacheRow = $('cacheRow');
    const loadCache = async () => {
      try {
        const c = await api('/cache/info', {});
        const mb = Number(c.mb || 0);
        const cap = Number(c.limit_mb || 0);
        if (!c.files) { if (cacheVal) cacheVal.textContent = '暂无缓存'; return; }
        // 带上限显示，用户一眼能看出自动清理有没有在起作用
        if (cacheVal) {
          const cur = `${mb.toFixed(mb >= 100 ? 0 : 1)}MB`;
          cacheVal.textContent = cap > 0 ? `${cur} / ${cap}MB` : cur;
        }
      } catch (e) { if (cacheVal) cacheVal.textContent = '读取失败'; }
    };
    loadCache();
    if (cacheRow) {
      cacheRow.addEventListener('click', async () => {
        if (cacheVal) cacheVal.textContent = '清理中…';
        const qs = new URLSearchParams({ all: '1', api_key: KEY });
        if (SHARE) qs.set('sharecode', SHARE);
        try {
          const r = await fetch(`${API}/cache/delete?${qs.toString()}`);
          const j = await r.json().catch(() => null);
          toast(j && j.freed_mb ? `已清理 ${j.freed_mb}MB 缓存` : '缓存已清理');
        } catch (e) { toast('清理失败，稍后再试'); }
        loadCache();
      });
    }

    // ---- 多设备同步设置 ----
    bindSyncSettings();

    // 版本与更新：点开弹窗（检查更新在弹窗里做）
    const verVal = $('verVal');
    if (verVal) {
      api('/version', {}).then((v) => { verVal.textContent = v.display || v.version || '—'; })
        .catch(() => { verVal.textContent = '—'; });
    }
    const verRow = $('versionRow');
    if (verRow) verRow.addEventListener('click', openVersionDialog);

    const rd = $('resetDeviceBtn');
    if (rd) rd.addEventListener('click', openDevDialog);
    // 播放链路检测：逐段跑「详情→分集→取址→解密→减壳」，把每一步结果摊开，
    // 哪一环坏了直接看得到，不用再靠猜。
    const dg = $('diagBtn');
    if (dg) dg.addEventListener('click', openDiagDialog);
    const cc = $('clearCacheBtn');
    if (cc) {
      cc.addEventListener('click', async () => {
        // 清空历史记录：观看记录与 vid 索引清掉，收藏不动；
        // 后端缓存沿用原来的全清能力（缓存可随时重新生成）。
        const removed = Object.keys(records.history()).length;
        records.setHistory({});
        store.set('mr.vids', {});
        renderMine();
        const head = removed > 0 ? `已清空 ${removed} 条记录` : '记录已清空';
        const qs = new URLSearchParams({ all: '1', api_key: KEY });
        if (SHARE) qs.set('sharecode', SHARE);
        try {
          const r = await fetch(`${API}/cache/delete?${qs.toString()}`);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = await r.json().catch(() => null);
          // 缓存删不掉时如实说，别提示「已清空」骗人（文件被占用时很常见）
          const failed = (j && j.failed) || 0;
          const mb = (j && j.freed_mb) || 0;
          if (failed > 0) toast(`${head}；${failed} 个缓存文件删不掉（正被占用），稍后自动清理`);
          else if (mb > 0) toast(`${head}，释放 ${mb}MB 缓存`);
          else toast(head);
        } catch (e) {
          toast('记录已清空；缓存清理请求失败，可稍后重试');
        }
      });
    }
  }

  /* 收藏/历史记录的剧名和封面补全。
     旧版本在详情页还没加载完时允许点收藏，把空 title/cover 写进了记录，
     「我的收藏」就出现整张空卡片（标题空、封面裂图、"共?集"）。
     这里按 series_id 去查一次详情，补回真名和封面并回写，同一 id 只补一次。
     查询失败也不影响列表显示（占位文案兜底），下次渲染再试。 */
  const favBackfillDone = new Set();
  const favBackfillBusy = new Set();
  function backfillFavMeta(seriesId) {
    const sid = String(seriesId || '');
    if (!sid || favBackfillDone.has(sid) || favBackfillBusy.has(sid)) return;
    favBackfillBusy.add(sid);
    api('/detail', { series_id: sid }).then((d) => {
      favBackfillBusy.delete(sid);
      const m = (d && d.meta) || {};
      const title = String(m.title || '').trim();
      if (!title) return;                       // 还是查不到，下次渲染再试
      favBackfillDone.add(sid);
      let dirty = false;
      // 收藏和观看历史都可能有这条脏记录，两处一起补。
      //
      // 注意必须用箭头包一层：records.favs 这类方法是**未绑定**的引用，
      // 解构出来单独调用时 this 是 undefined（IIFE 是严格模式），
      // 会在 records.get 里读 this.prefix 时抛 TypeError。
      // 那样 favBackfillBusy 永远不释放、favBackfillDone 永远为空，
      // 「剧名待补全」再也补不回来，而且每次渲染都会重打一次 /detail。
      for (const [get, set] of [
        [() => records.favs(), (v) => records.setFavs(v)],
        [() => records.history(), (v) => records.setHistory(v)],
      ]) {
        const box = get();
        const rec = box[sid];
        if (!rec) continue;
        if (!String(rec.title || '').trim()) { rec.title = title; dirty = true; }
        if (!String(rec.cover || '').trim() && m.cover) { rec.cover = m.cover; dirty = true; }
        if (!Number(rec.eps) && Number(m.episode_cnt)) { rec.eps = Number(m.episode_cnt); dirty = true; }
        if (dirty) set(box);
      }
      if (dirty && home.view === 'mine') renderMine();
    }).catch(() => { favBackfillBusy.delete(sid); });
  }

  function miniRow(r, withProgress) {
    const node = el('div', 'mini-row');
    // 空标题/空封面说明这条记录是脏数据（详情没加载完就点了收藏，旧版本会写空值）。
    // 兜底显示占位文案而不是一片空白，同时丢给 backfillFavMeta 去后台补真名。
    const title = String(r.title || '').trim();
    const hasCover = !!(r.cover && String(r.cover).trim());
    if (!title) backfillFavMeta(r.id);
    const sub = withProgress
      ? `看到第 ${r.index} 集${r.eps ? ' · 共 ' + r.eps + ' 集' : ''}`
      : `共 ${r.eps || '?'} 集`;
    // 用文字按钮，不说「解密缓存」这种技术黑话：历史叫「删除」，收藏叫「取消收藏」
    const delText = withProgress ? '删除' : '取消收藏';
    const delTitle = withProgress ? '删除这条观看记录' : '取消收藏';
    // 继续观看显示进度条，一眼看出看到哪了
    const pct = withProgress && r.eps
      ? Math.max(2, Math.min(100, Math.round((Number(r.index) || 0) / Number(r.eps) * 100)))
      : 0;
    node.innerHTML = `
      ${hasCover ? `<img loading="lazy" src="${esc(r.cover)}" alt="">`
        : '<div class="cover-ph">🎬</div>'}
      <div class="info">
        <div class="t">${esc(title || '（剧名待补全）')}</div>
        <div class="s">${sub}</div>
        ${pct ? `<div class="mini-progress"><i style="width:${pct}%"></i></div>` : ''}
      </div>
      <div class="go">${withProgress ? '继续' : '播放'}</div>
      <button class="row-del" aria-label="${delTitle}" title="${delTitle}">${delText}</button>`;

    node.addEventListener('click', async (ev) => {
      if (ev.target.closest('.row-del')) {
        ev.stopPropagation();
        // 不用 window.confirm：嵌入式预览里弹窗会被拦下，点了像没反应。
        const box = withProgress ? records.history() : records.favs();
        delete box[r.id];
        if (withProgress) records.setHistory(box); else records.setFavs(box);
        syncPushDelete(withProgress ? 'history' : 'favs', r.id);   // 删除同步到其它设备
        node.style.opacity = '.4';
        // 删记录时同步清掉这部剧已缓存的分集（先取 vid 列表，再清索引）
        await purgeCache(r.id, r.vid);
        const vm = store.get('mr.vids', {});
        if (vm[r.id]) { delete vm[r.id]; store.set('mr.vids', vm); }
        if (!withProgress) syncFavBtn();   // 详情页开着同一部剧时同步收藏按钮
        toast(withProgress ? '已删除记录' : '已取消收藏');
        renderMine();
        return;
      }
      // 观看历史点「继续」直接续播到上次的集数；收藏点「播放」仍进详情选集
      if (withProgress) {
        closePlayer();
        openDetail(r.id, r).then(() => playEpisode(r.index || 1));
      } else {
        openDetail(r.id, r);
      }
    });
    return node;
  }

  /** 「我的预约」列表里的一行：点进详情，可取消预约。 */
  function reserveRow(r) {
    const node = el('div', 'mini-row reserve-row');
    const kind = r.kind || '季';
    // 已上线就展示新季（用户反馈：列表里还显示旧的一季，容易以为没更新）
    const online = !!r.online;
    // 有下一季名字就显示它（万妖图录传第十六季）；老记录没有则退回剧名基名，
    // 避免「…第十五季」这种当季标题让人以为约错了季。
    const shownTitle = r.nextTitle || r.base || r.title || '未命名';
    const shownCover = (r.nextCover || r.cover);
    const cover = shownCover
      ? `<img loading="lazy" src="${esc(shownCover)}" alt="">`
      : `<div class="cover-ph">📅</div>`;
    // 记录里的 num 是「当前季」（内部用它去找 num+1），但给用户看的应该是
    // 「预约的那一季」= num+1，否则在第15季点预约会显示成「已预约第15季」，
    // 看着像约了已经上线的当季（用户反馈的坑）。
    const wantNum = (r.num || 1) + 1;
    // 未上线时优先显示官方待播信息：「预计12月16日上线 · 84.3万人预约」。
    // 拿不到（官方还没预告）才退回原来的「已预约第 X 季 · 上线时提醒你」。
    const up = online ? null : upcomingOf(r);
    const sub = online
      ? `第 ${r.nextNum || wantNum} ${kind}已上线 · 点开直接看`
      : (up && up.note
        ? `${esc(up.note)}${up.heat ? ' · ' + esc(up.heat) : ''}`
        : `已预约第 ${wantNum} ${kind} · 上线时提醒你`);
    node.innerHTML = `${cover}
      <div class="info">
        <div class="t">${esc(shownTitle)}</div>
        <div class="s${online ? ' online' : ''}">${sub}</div>
      </div>
      <button class="row-del" aria-label="取消预约" title="取消预约">取消预约</button>`;
    node.addEventListener('click', async (ev) => {
      if (ev.target.closest('.row-del')) {
        ev.stopPropagation();
        cancelReservation(r.id);
        syncReserveBtn();
        toast('已取消预约');
        renderMine();
        return;
      }
      // 预约的是「下一季」：如果它已经上线，直接进新季，别再把用户带到旧季去
      // （用户反馈：上线后从「我的预约」点进去，播的还是前一季）。
      // 预约时已经记下下一季 id → 直接进它；老记录没有才现查
      // 和详情页「全季」用同一套权威数据：实时查 /series-seasons，按季号取
      // 预约的那一季（r.num+1），用返回的真实 series_id 跳转。
      // 绝不能信本地存的 r.nextId——旧版本把它错存成过 undefined，
      // 也错存成过当前季 id（第一季），点第二季就跳回第一季。
      //
      // 关键：接口调用必须有超时兜底。上一版 await 接口，一旦它慢/失败，
      // 点击就卡住；失败后走到 tid===r.id 又直接 return，用户看到「点了不动」。
      // 这里接口成功用真实 id，失败/超时用本地 nextId（只要它不是当前季）。
      let tid = String(r.nextId || '');
      if (tid === 'undefined' || tid === String(r.id)) tid = '';
      let target = {
        id: tid,
        title: r.nextTitle || r.title,
        cover: r.nextCover || r.cover,
      };
      if (r.base && r.num) {
        const withTimeout = Promise.race([
          api('/series-seasons', { series_id: r.id }).catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        const resp = await withTimeout;
        if (resp && resp.ok === true) {
          // pickNextSeason 内部跳过 sid 本身，保证拿的是下一季而非当前季
          const next = pickNextSeason(resp.items, r.num + 1, r.id, true);
          if (next && next.id && String(next.id) !== String(r.id)) {
            tid = String(next.id);
            target = { id: tid, title: next.title, cover: next.cover };
          }
        }
      }
      // 到这里 tid 一定是「真实下一季」或「本地有效的 nextId」，不会是当前季。
      // 只有两者都拿不到才提示，绝不再静默 return。
      if (!tid || tid === 'undefined' || tid === String(r.id)) {
        toast('这一季暂时打不开，稍后再试');
        return;
      }
      openDetail(tid, target);
    });
    return node;
  }

  /** 「我的 → 多设备同步」：输入同步码开启 / 关闭、手动立即同步、清除云端进度。 */
  function bindSyncSettings() {
    const box = $('syncBox'), state = $('syncState'), body = $('syncBody');
    const input = $('syncCodeInput'), enable = $('syncEnableBtn'), tip = $('syncTip');
    const gen = $('syncGenBtn');
    if (!box || !state || !body || !input || !enable || !tip) return;

    const paint = () => {
      const c = syncCode();
      if (c) {
        state.textContent = '已开启';
        state.className = 'ms-sync-state on';
        input.value = c;
        input.readOnly = true;          // 已开启时码固定，避免误改后对不上
        if (gen) gen.hidden = true;
        enable.textContent = '关闭';
        tip.innerHTML = '这个码是 <b>' + esc(c) + '</b>。在其它设备上填同一个码点「开启」，'
          + '观看进度、收藏、预约就会自动互通。<br>'
          + '<button class="ms-sync-link" id="syncNowBtn">立即同步</button> · '
          + '<button class="ms-sync-link danger" id="syncClearBtn">清除云端进度</button>';
        const nowBtn = $('syncNowBtn');
        if (nowBtn) nowBtn.addEventListener('click', async () => {
          nowBtn.disabled = true;
          const okPull = await syncPull();
          const okPush = await syncPushAll();
          nowBtn.disabled = false;
          toast(okPull || okPush ? `已同步${okPull ? `，拉回 ${okPull} 条` : ''}` : '同步失败，稍后再试');
          renderMine();
        });
        const clearBtn = $('syncClearBtn');
        if (clearBtn) clearBtn.addEventListener('click', async () => {
          if (!confirm('清除云端这个同步码下的所有观看进度？本机记录会保留。')) return;
          clearBtn.disabled = true;
          const ok = await syncClearRemote();
          clearBtn.disabled = false;
          toast(ok ? '云端进度已清除' : '清除失败，稍后再试');
        });
      } else {
        state.textContent = '未开启';
        state.className = 'ms-sync-state';
        enable.textContent = '开启';
        input.readOnly = false;
        if (gen) gen.hidden = false;
        // 第一次用最容易懵：讲清楚「码是你自己起的」+「两步走」+「同步哪些数据」
        tip.innerHTML = '<b>第一次用：</b>随便起一个码（或点「生成」），点「开启」。<br>'
          + '<b>其它设备：</b>填同一个码点「开启」，就会自动同步。<br>'
          + '同步内容：观看进度、收藏、预约。这个码只是分组用的，不是账号密码，别忘了。';
      }
    };
    paint();

    // 一键生成好记的随机码，省得用户自己想（很多人卡在「输什么」）
    if (gen) {
      gen.addEventListener('click', () => {
        if (syncCode()) return;   // 已开启不处理
        const chars = 'abcdefghijkmnpqrstuvwxyz23456789';   // 去掉易混的 l/o/0/1
        let out = 'sync-';
        for (let i = 0; i < 8; i++) out += chars[Math.floor(Math.random() * chars.length)];
        input.value = out;
        input.focus();
      });
    }

    enable.addEventListener('click', async () => {
      const c = syncCode();
      if (c) {
        // 关闭同步：清本机码，云端数据留着（下次填回同一个码还能取回）
        setSyncCode('');
        toast('已关闭多设备同步');
        paint();
        return;
      }
      const val = input.value.trim();
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(val)) {
        toast('同步码需 4-32 位字母、数字、下划线或连字符');
        return;
      }
      setSyncCode(val);
      enable.disabled = true;
      const okPush = await syncPushAll();
      const got = await syncPull();
      enable.disabled = false;
      paint();
      toast(okPush ? `同步已开启${got ? `，拉回 ${got} 条进度` : ''}` : '同步已开启（首次上报失败，播放时会自动重试）');
      if (got) renderMine();
    });
  }

  /* ---------------- 搜索 ---------------- */
  const searchPage = $('searchPage'), searchGrid = $('searchGrid'), searchStatus = $('searchStatus');
  const HOT_WORDS = ['总裁', '重生', '战神', '穿越', '复仇', '萌宝', '甜宠', '逆袭'];

  /* 搜索筛选：openhongguo SDK SearchFilter（真人剧/漫剧/AI剧/影视剧/未看过）。 */
  const SEARCH_FILTERS = [
    ['', '全部'], ['real', '真人剧'], ['comic', '漫剧'],
    ['ai', 'AI剧'], ['film', '影视剧'], ['new', '未看过'],
  ];
  let searchFilter = '';
  // show=false 时只重建不显示：搜索页初始状态不该出现这排筛选，
  // 只有真正搜出结果后才展示（用户反馈「全部/真人剧/漫剧那行多余」）。
  function renderSearchFilters(show) {
    const box = $('searchFilters');
    if (!box) return;
    box.innerHTML = '';
    SEARCH_FILTERS.forEach(([val, label]) => {
      const b = el('button', 'sf-chip' + (searchFilter === val ? ' active' : ''), label);
      b.addEventListener('click', () => {
        if (searchFilter === val) return;
        searchFilter = val;
        renderSearchFilters(true);
        if ($('searchInput').value.trim()) doSearch();
      });
      box.appendChild(b);
    });
    box.hidden = !show;
  }

  /* openhongguo SDK 搜索增强：真实热搜/联想/提示词。接口失败时静默回退到本地默认。 */
  async function loadHotWords() {
    const box = $('hotWords');
    if (!box || box.dataset.live) return;
    box.dataset.live = '1';
    try {
      const r = await api('/sdk/hot', {});
      const words = (r && r.guesses) || [];
      const boardWords = (r && r.boards && r.boards[0] && r.boards[0].items) || [];
      const merged = [...new Set([...words, ...boardWords])].slice(0, 20);
      if (!merged.length) return;
      box.innerHTML = '';
      merged.forEach((w) => {
        const b = el('button', 'word', w);
        b.addEventListener('click', () => { $('searchInput').value = w; doSearch(); });
        box.appendChild(b);
      });
      box.dataset.init = '1';
      // 热搜榜：官方角标（新剧/预告）来自这里，点条目直接进详情
      const rows = (r && r.boards && r.boards[0] && r.boards[0].rows) || [];
      const hr = $('hotRank');
      if (hr && rows.length) {
        hr.innerHTML = `<div class="panel-head"><h3>热搜榜</h3><span class="ph-sub">实时</span></div>`
          + rows.slice(0, 10).map((x, i) => `
            <div class="hr-item" data-id="${esc(x.series_id || '')}" data-title="${esc(x.title)}">
              <span class="hr-no${i < 3 ? ' top' : ''}">${i + 1}</span>
              <span class="hr-t">${esc(x.title)}</span>
              ${x.tag ? `<span class="hr-tag">${esc(x.tag)}</span>` : ''}
              <span class="hr-heat">${esc(x.heat || '')}</span>
            </div>`).join('');
        hr.querySelectorAll('.hr-item').forEach((node) => {
          node.addEventListener('click', () => {
            const id = node.dataset.id;
            if (id) openDetail(id, { id, title: node.dataset.title });
            else { $('searchInput').value = node.dataset.title; doSearch(); }
          });
        });
        hr.hidden = false;
      }
    } catch (e) { /* 保留本地默认热词 */ }
  }
  /* openhongguo SDK searchCues：搜索框提示词轮播（用户没输入、没聚焦时才换） */
  let cueTimer = 0;
  async function loadSearchCues() {
    if (cueTimer) return;
    try {
      const r = await api('/sdk/cues', {});
      const cues = (r && r.items || []).map(String).filter((s) => s && s !== '书名');
      if (!cues.length) return;
      let i = 0;
      const input = $('searchInput');
      cueTimer = setInterval(() => {
        if (!$('searchPage').hidden && document.activeElement !== input && !input.value) {
          input.placeholder = cues[i % cues.length];
        }
        i += 1;
      }, 3500);
    } catch (e) { /* 提示词失败不影响搜索 */ }
  }

  const SEARCH_HIST_KEY = 'mr.searches';

  function getSearchHist() {
    const arr = store.get(SEARCH_HIST_KEY, []);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : [];
  }
  function pushSearchHist(q) {
    q = String(q || '').trim();
    if (!q) return;
    const arr = getSearchHist().filter((x) => x !== q);
    arr.unshift(q);
    store.set(SEARCH_HIST_KEY, arr.slice(0, 10));
  }

  function renderSearchHist() {
    const box = $('searchHist');
    const hist = getSearchHist();
    box.innerHTML = '';
    if (!hist.length) { box.hidden = true; return; }
    const head = el('div', 'sh-head');
    head.appendChild(el('span', 'sh-title', '搜索历史'));
    const clear = el('button', 'sh-clear', '清空');
    clear.addEventListener('click', () => { store.set(SEARCH_HIST_KEY, []); renderSearchHist(); });
    head.appendChild(clear);
    box.appendChild(head);
    const chips = el('div', 'sh-chips');
    hist.forEach((w) => {
      const b = el('button', 'word', esc(w));
      b.addEventListener('click', () => { $('searchInput').value = w; doSearch(); });
      chips.appendChild(b);
    });
    box.appendChild(chips);
    box.hidden = false;
  }

  /* ---- 实时联想（复用 /search，防抖 + 取消旧请求）---- */
  let suggestTimer = null;
  let suggestSeq = 0;
  let suggestAbort = null;

  function hideSuggest() {
    // 必须同时取消防抖定时器和在飞请求：只清 DOM 的话，
    // 防抖到点后联想会再次弹出来盖住搜索结果（表现为「封面没显示」）。
    if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = null; }
    if (suggestAbort) { try { suggestAbort.abort(); } catch (e) { /* 已结束 */ } suggestAbort = null; }
    suggestSeq += 1;   // 让在飞的响应回来时判定为过期，不再渲染
    const box = $('suggestList');
    if (!box) return;
    box.hidden = true;
    box.innerHTML = '';
  }

  function renderSuggest(items, q) {
    const box = $('suggestList');
    box.innerHTML = '';
    if (!items.length) {
      if (q) box.appendChild(el('div', 'sg-empty', '没有找到相关短剧，按回车试试'));
      box.hidden = !q;
      return;
    }
    items.slice(0, 8).forEach((it) => {
      const d = normalize(it);
      if (!d.id) return;
      const row = el('button', 'sg-row');
      row.innerHTML = (d.cover ? `<img src="${esc(d.cover)}" alt="">` : '<span class="sg-ph"></span>')
        + `<span class="sg-info"><span class="sg-name">${esc(d.title)}</span>`
        + `<span class="sg-sub">${d.eps ? '全 ' + d.eps + ' 集' : ''}${(Array.isArray(d.tags) && d.tags.length) ? (d.eps ? ' · ' : '') + esc(d.tags.slice(0, 2).join(' / ')) : ''}</span></span>`
        + '<span class="sg-go">›</span>';
      // 用 mousedown 阻止默认，避免输入框失焦导致点击丢失
      row.addEventListener('mousedown', (e) => e.preventDefault());
      row.addEventListener('click', () => {
        hideSuggest();
        $('searchInput').value = d.title;
        pushSearchHist(d.title);
        renderSearchHist();
        openDetail(d.id, d);
      });
      box.appendChild(row);
    });
    box.hidden = false;
  }

  /** SDK 联想词是纯文本，点选后直接按该词搜索（不是打开详情）。 */
  function renderTextSuggest(words) {
    const box = $('suggestList');
    box.innerHTML = '';
    words.slice(0, 10).forEach((w) => {
      const text = String(w || '').trim();
      if (!text) return;
      const row = el('button', 'sg-row');
      row.innerHTML = '<span class="sg-ph-text"></span>'
        + `<span class="sg-info"><span class="sg-name">${esc(text)}</span></span>`
        + '<span class="sg-go">›</span>';
      row.addEventListener('mousedown', (e) => e.preventDefault());
      row.addEventListener('click', () => {
        hideSuggest();
        $('searchInput').value = text;
        pushSearchHist(text);
        renderSearchHist();
        doSearch();
      });
      box.appendChild(row);
    });
    box.hidden = false;
  }

  async function fetchSuggest(q) {
    const seq = ++suggestSeq;
    if (suggestAbort) { try { suggestAbort.abort(); } catch (e) { /* ignore */ } }
    suggestAbort = new AbortController();
    try {
      // SDK 联想词优先：纯文本，点选后按词搜索
      let words = [];
      try {
        const r = await api('/sdk/suggest', { q });
        if (seq !== suggestSeq) return;
        words = (r && r.items) || [];
      } catch (e) { /* 回落 /search */ }
      // 先出文字联想（快），不 return：接着补带封面的卡片结果，
      // 回来就替换成缩略图版，用户能直接看到剧集封面。
      if (words.length) renderTextSuggest(words);
      const qs = new URLSearchParams({ q, limit: 6, api_key: KEY, fast: '1' });
      if (SHARE) qs.set('sharecode', SHARE);
      const res = await fetch(`${API}/search?${qs.toString()}`, { signal: suggestAbort.signal });
      if (seq !== suggestSeq) return;
      const data = await res.json();
      if (seq !== suggestSeq) return;
      const items = data.results || [];
      // 有带封面的结果才替换；否则保留文字联想，别把列表清空
      if (items.length) renderSuggest(items, q);
      else if (!words.length) renderSuggest([], q);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq === suggestSeq) renderSuggest([], q);
    }
  }

  function onSearchInput() {
    const q = $('searchInput').value.trim();
    const home = $('searchHome');
    const hasHist = getSearchHist().length > 0;
    // 输入为空：回到搜索首页（历史/热搜榜/猜你想搜），收起结果与筛选
    if (home) home.hidden = q !== '';
    $('searchHist').hidden = q !== '' || !hasHist;
    if (suggestTimer) clearTimeout(suggestTimer);
    if (!q) {
      hideSuggest();
      searchGrid.innerHTML = '';
      searchStatus.textContent = '';
      renderSearchFilters(false);
      return;
    }
    suggestTimer = setTimeout(() => fetchSuggest(q), 260);
  }

  function openSearch() {
    document.body.classList.remove('hero-bg-view');
    searchPage.hidden = false;
    const hw = $('hotWords');
    if (!hw.dataset.init) {
      HOT_WORDS.forEach((w) => {
        const b = el('button', 'word', w);
        b.addEventListener('click', () => { $('searchInput').value = w; doSearch(); });
        hw.appendChild(b);
      });
      hw.dataset.init = '1';
    }
    loadHotWords(); // 异步替换为 SDK 真实热搜（失败则用本地默认）
    loadSearchCues(); // SDK 搜索框提示词轮播
    // 初始态不显示筛选行：没有关键词时筛选没有意义（用户反馈多余）
    renderSearchFilters(false);
    hideSuggest();
    $('searchInput').value = '';
    renderSearchHist();
    const home = $('searchHome');
    if (home) home.hidden = false;
    setTimeout(() => $('searchInput').focus(), 120);
  }

  async function doSearch() {
    const q = $('searchInput').value.trim();
    if (!q) return;
    hideSuggest();
    pushSearchHist(q);
    renderSearchHist();
    const home = $('searchHome');
    if (home) home.hidden = true;
    searchGrid.innerHTML = '';
    searchStatus.innerHTML = '搜索中…';
    renderSearchFilters(true);
    try {
      // 上游翻页慢，20 条足够首屏；要更多靠后续再搜
      const params = { q, limit: 20 };
      if (searchFilter) params.filter = searchFilter;
      const r = await api('/search', params);
      const items = r.results || [];
      const fk = SEARCH_FILTERS.find(([v]) => v === searchFilter);
      searchStatus.textContent = items.length
        ? `共 ${items.length} 个结果${fk && searchFilter ? '（' + fk[1] + '）' : ''}`
        : '没有找到相关短剧';
      items.forEach((it, i) => searchGrid.appendChild(card(it, { rank: i + 1 })));
    } catch (e) {
      searchStatus.textContent = e.message || '搜索失败';
    }
  }

  /* ---------------- 详情 ---------------- */
  const detailPage = $('detailPage');
  let detail = { seriesId: '', meta: null, episodes: [] };
  let detailNext = null;        // 当前详情页检测到的下一季；null = 没有/未检测
  let detailNextToken = 0;      // 竞态 token：切剧后丢弃旧的异步检测结果

  /* 演员主页：SDK person + personWorks。详情页演员 chip 点进来。 */
  const personPage = $('personPage');
  let personCursor = '', personLoading = false, personId = '';
  let personToken = 0;

  // 详情页演员 chip 传的是 actor_id（18位），person/personWorks 需要 user_id（16位）。
  // 用演员榜做 actor_id→user_id 映射（缓存），否则主页永远只显示占位名和空作品。
  let celebMapPromise = null;
  // 演员榜同时提供 actor_id→user_id 映射和 jpeg 头像。
  // person 接口返回的头像常是 .heic（浏览器解不了），用演员榜的 .jpeg 兜底。
  async function celebMap() {
    if (!celebMapPromise) {
      celebMapPromise = api('/sdk/celebrities').then((r) => {
        const ids = new Map(), avatars = new Map(), ranks = new Map();
        for (const c of ((r && r.items) || [])) {
          const a = String(c.actor_id || ''), u = String(c.user_id || a);
          if (a) ids.set(a, u);
          if (c.avatar) { avatars.set(u, c.avatar); if (a) avatars.set(a, c.avatar); }
          // 演员榜名次 + 升降（0新上榜/1上升/2下降/3不变）
          const rk = { position: Number(c.position || 0), change: c.change || null };
          if (u) ranks.set(u, rk);
          if (a) ranks.set(a, rk);
        }
        return { ids, avatars, ranks };
      }).catch(() => ({ ids: new Map(), avatars: new Map(), ranks: new Map() }));
    }
    return celebMapPromise;
  }
  async function resolveUserId(id) {
    if (!/^\d+$/.test(String(id))) return String(id);
    try {
      const m = await celebMap();
      return m.ids.get(String(id)) || String(id);
    } catch (e) { return String(id); }
  }
  async function celebAvatar(id) {
    if (!id) return '';
    try { return (await celebMap()).avatars.get(String(id)) || ''; } catch (e) { return ''; }
  }
  async function celebRank(id) {
    if (!id) return null;
    try { return (await celebMap()).ranks.get(String(id)) || null; } catch (e) { return null; }
  }
  // 榜单升降：沿用国内习惯，上升红、下降绿、新上榜红、不变灰
  function rankChangeHtml(ch) {
    if (!ch || !ch.kind) {
      if (ch && ch.kind === 0) return '<span class="rc up">新上榜</span>';
      return '';
    }
    if (ch.kind === 1) return `<span class="rc up">↑${ch.places || 0}</span>`;
    if (ch.kind === 2) return `<span class="rc down">↓${ch.places || 0}</span>`;
    return '<span class="rc same">—</span>';
  }

  async function openPerson(userId, name) {
    if (!userId || !personPage) return;
    const token = ++personToken;
    // actor_id → user_id（演员榜映射），拿不到就用原 id（小演员可能不在榜上）
    const realId = await resolveUserId(userId);
    if (token !== personToken) return;   // 期间又点了别的演员，丢弃这次结果
    personId = realId;
    detailPage.hidden = true;
    personPage.hidden = false;
    document.body.style.overflow = 'hidden';
    personPage.scrollTop = 0;
    $('personName').textContent = name || '演员主页';
    $('personHead').innerHTML = '<span class="muted">加载中…</span>';
    $('personGrid').innerHTML = '';
    $('personStatus').textContent = '';
    $('personCount').textContent = '';
    personCursor = '';
    try {
      const p = await api('/sdk/person', { user_id: personId });
      if (token !== personToken) return;
      // person 头像常是 .heic（浏览器不支持），优先用演员榜的 .jpeg；再用 person 里非 heic 的
      const boardAv = await celebAvatar(realId) || await celebAvatar(userId);
      const avatar = (boardAv && !/\.heic\b/i.test(boardAv))
        ? boardAv
        : (p.avatar && !/\.heic\b/i.test(p.avatar) ? p.avatar : boardAv || p.avatar || '');
      const tags = (Array.isArray(p.tags) ? p.tags : (p.labels || []))
        .map((t) => `<span class="chip">${esc(typeof t === 'string' ? t : (t.name || t.text || ''))}</span>`).join('');
      const desc = p.description || '';
      const cr = await celebRank(realId) || await celebRank(userId);
      $('personHead').innerHTML = `
        <div class="ph-cover"></div>
        <div class="ph-main">
          <div class="ph-avatar">${avatar
            ? `<img src="${esc(avatar)}" alt="" onerror="this.style.display='none';this.parentNode.classList.add('no-img')">`
            : ''}<span class="ph-fallback">👤</span></div>
          <div class="ph-info">
            <h2>${esc(p.name || name || '演员')}</h2>
            ${cr && cr.position ? `<div class="ph-rank">演员榜第 ${cr.position} 名 ${rankChangeHtml(cr.change)}</div>` : ''}
            <div class="chips">${tags}</div>
            <div class="ph-stat">
              <span><b>${fmtCount(p.followers || 0)}</b> 粉丝</span>
              <span><b>${fmtCount(p.likes || 0)}</b> 获赞</span>
            </div>
            <p class="ph-desc"${desc.length > 90 ? ' data-long="1"' : ''}>${esc(desc)}</p>
          </div>
        </div>`;
      const descEl = $('personHead').querySelector('.ph-desc[data-long]');
      if (descEl) descEl.addEventListener('click', () => descEl.classList.toggle('open'));
    } catch (e) {
      $('personHead').innerHTML = `<div class="ph-info"><h2>${esc(name || '演员')}</h2></div>`;
    }
    await loadPersonWorks();
  }

  async function loadPersonWorks() {
    if (personLoading || !personId) return;
    personLoading = true;
    const uid = personId;
    try {
      const r = await api('/sdk/person-works', { user_id: uid, cursor: personCursor, limit: 30 });
      if (uid !== personId) return;
      const grid = $('personGrid');
      // 作品接口不带 rank，按列表顺序补 TOP 名次；翻页时接着上一页累加
      const baseRank = grid.children.length;
      (r.items || []).forEach((it, i) => grid.appendChild(card(it, { rank: baseRank + i + 1 })));
      personCursor = String(r.cursor || r.next_offset || '');
      $('personCount').textContent = grid.children.length ? `${grid.children.length} 部` : '';
      $('personStatus').innerHTML = r.has_more && personCursor
        ? '<button class="text-btn" id="personMore">加载更多</button>' : '— 已全部显示 —';
      const more = $('personMore');
      if (more) more.addEventListener('click', loadPersonWorks);
    } catch (e) { $('personStatus').textContent = '暂无作品'; }
    personLoading = false;
  }

  async function openDetail(seriesId, seed, keepHash) {
    if (!seriesId) return;
    // 记住入口类别：从哪个 tab 点进来的，「短剧推荐」就按同类推热度最高的。
    // 优先 seed 显式带；否则查渲染卡片时记录的映射（normalize 会丢 content 字段）。
    const fromSeed = seed && seed.content;
    const fromMap = cardCategory.get(String(seriesId));
    if (fromSeed || fromMap) {
      try { store.set('mr.content.' + seriesId, fromSeed || fromMap); } catch (e) { /* 忽略 */ }
    }
    document.body.classList.remove('hero-bg-view');
    if (!keepHash) history.replaceState(null, '', '#/d/' + seriesId);
    detail = { seriesId, meta: null, episodes: [] };
    setDetailBtnsEnabled(true);     // 新剧进来先复位，别带着上一部失败时的禁用态
    detailNext = null;              // 切剧先清掉上一部的下一季状态
    detailNextToken += 1;           // 让上一部未完成的探测结果作废
    const sh = $('seasonsHead'); const sl = $('seasonList');
    if (sh) sh.hidden = true;
    if (sl) { sl.hidden = true; sl.innerHTML = ''; }   // 先清空全季，避免闪上一部
    if (seasonRowCleanup) { seasonRowCleanup(); seasonRowCleanup = null; }
    detailPage.hidden = false;
    // 详情页自己是 fixed 全屏滚动容器，必须锁住 body，
    // 否则首页那条滚动条会留在最右边，出现两条滑轨（外侧那条还拖不动）
    document.body.style.overflow = 'hidden';
    detailPage.scrollTop = 0;
    $('detailTitle').textContent = seed ? seed.title : '加载中…';
    $('detailCover').src = seed && seed.cover ? seed.cover : '';
    $('heroBg').style.backgroundImage = seed && seed.cover ? `url("${seed.cover}")` : '';
    $('detailChips').innerHTML = '';
    $('detailIntro').textContent = seed ? seed.intro : '';
    $('epGrid').innerHTML = '';
    delete $('epGrid').dataset.init;   // 切剧重置分卷定位
    const esg = $('epSheetGrid'); if (esg) delete esg.dataset.init;
    epPage = 0;
    $('epCount').textContent = '';
    // 相关推荐：切剧先清空，避免闪上一部的推荐
    recommendToken += 1;
    const rh = $('recommendHead'); const rg = $('recommendGrid');
    if (rh) rh.hidden = true;
    if (rg) { rg.hidden = true; rg.innerHTML = ''; }
    const ch = $('commentsHead'); const cb = $('commentList');
    if (ch) ch.hidden = true;
    if (cb) { cb.hidden = true; cb.innerHTML = ''; }

    try {
      let r;
      try {
        r = await api('/detail', { series_id: seriesId });
      } catch (err) {
        r = await api('/episodes', { series_id: seriesId });
      }
      const m = r.meta || {};
      detail.meta = m;
      detail.episodes = r.episodes || [];
      const cover = m.cover || (seed && seed.cover) || '';
      $('detailTitle').textContent = m.title || (seed && seed.title) || '';
      $('detailCover').src = cover;
      $('heroBg').style.backgroundImage = cover ? `url("${cover}")` : '';
      const statusText = (m.status && !/^全\s*\d+\s*集$/.test(m.status)) ? m.status : '';
      // 参考红果桌面端：热度🔥 / 评分⭐ / 彩色分类标签，冷暖渐变错落
      const metaChips = [];
      if (m.hot || m.heat) {
        const hotText = m.hot || fmtCount(m.heat);
        metaChips.push(`<span class="chip hot">🔥 ${esc(hotText)}热度</span>`);
      }
      if (m.score) metaChips.push(`<span class="chip score">⭐ ${esc(m.score)}评分</span>`);
      if (m.episode_cnt) metaChips.push(`<span class="chip ep">共 ${m.episode_cnt} 集${statusText ? ' · ' + esc(statusText) : ''}</span>`);
      if (m.play_cnt) metaChips.push(`<span class="chip play">${fmtCount(m.play_cnt)} 次播放</span>`);
      const cats = (m.category && m.category.length ? m.category : (m.tags || [])).slice(0, 8);
      const catHtml = cats.map((c) => `<span class="chip cat c${catColor(c)}">${esc(c)}</span>`).join('');
      const celebs = Array.isArray(m.celebrities) ? m.celebrities : [];
      $('detailChips').innerHTML = metaChips.join('')
        + (cats.length ? `<span class="chip-cats">${catHtml}</span>` : '')
        + celebs.map((c) => `<button class="chip actor-chip" data-uid="${esc(c.user_id)}">${esc(c.name || '演员')} ›</button>`).join('');
      $('detailChips').querySelectorAll('.actor-chip').forEach((b) => {
        b.addEventListener('click', () => openPerson(b.dataset.uid, b.textContent.replace(/\s*›$/, '')));
      });
      // 简介折叠：内容超过 3 行才显示「展开」按钮
      const introEl = $('detailIntro');
      const toggle = $('introToggle');
      if (toggle) {
        introEl.classList.remove('open');
        toggle.hidden = true;
        // 用 scrollHeight 判断是否真的溢出（line-clamp 3 行）
        requestAnimationFrame(() => {
          if (introEl.scrollHeight > introEl.clientHeight + 2) {
            toggle.hidden = false;
            toggle.textContent = '简介 ▾';
          }
        });
      }
      $('detailIntro').textContent = m.abstract || (seed && seed.intro) || '暂无简介';
      $('epCount').textContent = detail.episodes.length
        ? `${detail.episodes.length} 集` : '暂未放出';
      renderEpisodes();
      syncPlayBtn();
      syncFavBtn();
      syncReserveBtn();
      probeDetailNext(seriesId);    // 有下一季就把按钮升级成「看第X季 →」
      renderSeasons();              // 列出官方同系列全部季（多个同季版本都列，用户自选）
      // 打开详情页就把「大概率要点的那一集」丢给后端预取（有观看记录则续播那集，
      // 否则第 1 集）：等用户真去点播放时缓存多半已经就绪，首播不用再等解密。
      // 后端有并发去重与缓存，重复进详情页不会重复下载。
      const resumeIdx = (records.history()[detail.seriesId] || {}).index;
      const likely = detail.episodes.find((ep) => ep.index === (resumeIdx || 1))
        || detail.episodes[0];
      if (likely) prewarm(likely.vid, play.quality);
      loadComments(seriesId);
      loadRecommend(seriesId);
    } catch (e) {
      // 失败时 detail.meta 仍是 null、episodes 是空数组（初始化值），
      // 页面会停在「加载中…」和空选集区：用户点收藏会看到「剧集信息还在
      // 加载」，点播放直接 return 毫无反应，看起来像页面坏了。
      // 这里把状态和提示都明确下来，让用户知道该返回重试。
      $('detailIntro').textContent = '加载失败：' + (e.message || '网络异常') + '（可返回后重新进入）';
      $('detailTitle').textContent = $('detailTitle').textContent === '加载中…'
        ? '加载失败' : $('detailTitle').textContent;
      $('epCount').textContent = '加载失败';
      $('epGrid').innerHTML = '<div class="empty">剧集列表加载失败，返回后重新进入即可</div>';
      $('recommendHead').hidden = true;
      $('recommendGrid').innerHTML = '';
      // 按钮回到「不可操作」状态，避免用户反复点没反应还不知道为什么。
      // openDetail 开头会统一复位（见那里的 setDetailBtnsEnabled）。
      setDetailBtnsEnabled(false);
    }
  }

  /** 详情页三个主按钮的统一启停。加载失败时禁用，避免用户反复点却毫无反应。 */
  function setDetailBtnsEnabled(on) {
    for (const id of ['playFirst', 'favBtn', 'reserveBtn']) {
      const b = $(id);
      if (b) b.disabled = !on;
    }
  }

  let recommendToken = 0;

  /**
   * 短剧推荐：按当前剧所属内容类别（真人剧/漫剧/AI剧/全部）取该类别热播榜，
   * 显示热度最高的几部，排除当前剧。用户要求：看漫剧推漫剧、看真人剧推真人剧。
   */
  const CONTENT_BOARD = {
    all: 'ranklist_hot_play_sc',
    series_album: 'series_album_hot_sc',
    human: 'human_hot_play',
    comic_series_rank: 'comic_series_hot_play',
    ai_playlet: 'ai_playlet_hot_play',
  };
  async function loadRecommend(seriesId) {
    const head = $('recommendHead'); const box = $('recommendGrid');
    if (!head || !box) return;
    const token = ++recommendToken;
    head.hidden = true; box.hidden = true; box.innerHTML = '';
    let content = 'all';
    try { content = store.get('mr.content.' + seriesId, 'all') || 'all'; } catch (e) { /* 忽略 */ }
    const board = CONTENT_BOARD[content] || 'ranklist_hot_play_sc';
    try {
      const r = await api('/rank', { board, limit: 30, content });
      if (token !== recommendToken || detail.seriesId !== seriesId) return;
      const all = (r && r.items) || [];
      if (!all.length) {
        // 该类别榜单为空时回退全部热播榜，避免空区
        const fallback = await api('/rank', { board: 'ranklist_hot_play_sc', limit: 30, content: 'all' });
        if (token !== recommendToken || detail.seriesId !== seriesId) return;
        all.splice(0, all.length, ...((fallback && fallback.items) || []));
      }
      const items = all.filter((it) => String(it.series_id || it.id) !== String(seriesId));
      if (!items.length) return;
      $('recommendTitle').textContent = '短剧推荐';
      box.innerHTML = '';
      items.slice(0, 12).forEach((it) => {
        // 推荐卡片继承当前类别，点进去后「短剧推荐」仍是同类
        rememberCategory(String(it.series_id || it.id), content);
        box.appendChild(card(it, { hideRank: true }));   // 短剧推荐不显示 TOP 角标
      });
      head.hidden = false;
      box.hidden = false;
    } catch (e) { /* 推荐非核心，失败静默 */ }
  }

  /** 热评：复用官方 commentapi，按点赞排序展示，失败则整块隐藏。 */
  let commentsToken = 0;
  async function loadComments(seriesId) {
    const head = $('commentsHead'); const box = $('commentList');
    if (!head || !box) return;
    const token = ++commentsToken;
    head.hidden = true; box.hidden = true;
    const first = (detail.episodes || [])[0];
    if (!first || !first.vid) return;
    const bookId = (detail.meta && detail.meta.novel && detail.meta.novel.book_id) || seriesId;
    try {
      const r = await api('/comments', { series_id: seriesId, vid: first.vid, book_id: bookId, limit: 6 });
      if (token !== commentsToken || detail.seriesId !== seriesId) return;
      const items = (r && r.items) || [];
      if (!items.length) return;
      box.innerHTML = '';
      const count = $('commentsCount');
      if (count) count.textContent = items.length + ' 条';
      items.forEach((it) => {
        const node = el('div', 'comment-item');
        const uid = String(it.uid || '');
        const name = uid ? '用户 ' + uid.slice(-4) : '热心的观众';
        const initial = name.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(-1) || '观';
        const likes = Number(it.likes) || 0;
        node.innerHTML = `
          <div class="ci-avatar">${esc(initial)}</div>
          <div class="ci-body">
            <div class="ci-head"><span class="ci-name">${esc(name)}</span><span class="ci-date">${esc(it.date || '')}</span></div>
            <div class="ci-text">${esc(it.text)}</div>
            <div class="ci-like">♥ ${likes >= 10000 ? fmtCount(likes) : likes}</div>
          </div>`;
        box.appendChild(node);
      });
      head.hidden = false;
      box.hidden = false;
    } catch (e) { /* 热评非核心，失败静默 */ }
  }

  // 选集分卷：每 50 集一页（参考红果桌面端「第1-50集 / 第51-100集…」）。
  // 默认打开「正在看」那一集所在的分卷；切剧会重置。
  const EP_PAGE_SIZE = 50;
  let epPage = 0;
  function renderEpisodes() {
    const box = $('epGrid');
    const pages = $('epPages');
    box.innerHTML = '';
    const eps = detail.episodes || [];
    if (!eps.length) {
      pages.hidden = true;
      // 新上线/待上线的季可能只有详情、还没放出分集。
      // 别留一片空白让用户以为坏了。
      box.innerHTML = '<div class="empty">这一季还没有放出分集，稍后再来看看</div>';
      return;
    }
    const hist = records.history()[detail.seriesId];
    const pageCount = Math.ceil(eps.length / EP_PAGE_SIZE);
    // 首次进入定位到观看记录所在分卷，否则沿用当前分卷（但别越界）
    if (epPage >= pageCount) epPage = 0;
    if (hist && hist.index && box.dataset.init !== '1') {
      epPage = Math.min(pageCount - 1, Math.floor((hist.index - 1) / EP_PAGE_SIZE));
    }
    box.dataset.init = '1';

    // 分卷标签：>1 页才显示
    if (pageCount > 1) {
      pages.hidden = false;
      pages.innerHTML = '';
      for (let p = 0; p < pageCount; p++) {
        const from = p * EP_PAGE_SIZE + 1;
        const to = Math.min((p + 1) * EP_PAGE_SIZE, eps.length);
        const tab = el('button', 'ep-page' + (p === epPage ? ' on' : ''), `第${from}-${to}集`);
        tab.addEventListener('click', () => {
          epPage = p;
          renderEpisodes();
        });
        pages.appendChild(tab);
      }
    } else {
      pages.hidden = true;
    }

    const from = epPage * EP_PAGE_SIZE;
    const slice = eps.slice(from, from + EP_PAGE_SIZE);
    slice.forEach((ep) => {
      const b = el('button', 'ep', String(ep.index));
      if (hist && hist.index === ep.index) b.classList.add('playing');
      else if (hist && ep.index < hist.index) b.classList.add('watched');
      b.addEventListener('click', () => playEpisode(ep.index));
      box.appendChild(b);
    });
  }

  /** 播放按钮文案：有观看记录就显示「继续观看第 N 集」，否则「立即播放」。 */
  function syncPlayBtn() {
    const btn = $('playFirst');
    if (!btn) return;
    const hist = records.history()[detail.seriesId];
    btn.textContent = hist && hist.index
      ? `▶ 继续观看第 ${hist.index} 集`
      : '▶ 立即播放';
  }

  function syncFavBtn() {
    const fav = records.favs();
    const on = !!fav[detail.seriesId];
    const btn = $('favBtn');
    btn.textContent = on ? '已收藏' : '收藏';
    btn.classList.toggle('on', on);
  }

  function syncReserveBtn() {
    const btn = $('reserveBtn');
    if (!btn) return;
    // 已经找到下一季：按钮变成「看X季 →」，不再误导用户去预约一个已存在的季。
    // 文案直接沿用该季标题里的写法（二季 / 第二季 / 第2季），和命名风格一致。
    if (detailNext) {
      const m = String(detailNext.title || '').match(/(第?\s*[0-9零〇一二两三四五六七八九十百]+\s*[季部])\s*$/);
      const label = m ? ('看' + m[1].replace(/\s/g, '')) : '看下一季';
      btn.textContent = label + ' →';
      btn.classList.remove('ghost', 'on');
      btn.classList.add('primary');
      btn.title = detailNext.title || '';
      return;
    }
    // 没找到下一季：原来的预约开关
    btn.classList.remove('primary');
    btn.classList.add('ghost');
    btn.removeAttribute('title');
    const on = isReserved(detail.seriesId);
    btn.textContent = on ? '已预约✓' : '预约下一季';
    btn.classList.toggle('on', on);
  }

  /**
   * 详情页打开后探测下一季，把「预约下一季」升级成「看第X季 →」。
   * 复用 lookupNextSeason 的缓存/去重，不额外打接口；切剧后用 token 丢弃旧结果。
   */
  function probeDetailNext(sid) {
    const token = ++detailNextToken;
    detailNext = null;
    syncReserveBtn();
    lookupNextSeason(false).then((r) => {
      if (token !== detailNextToken || detail.seriesId !== sid) return;
      detailNext = r.next || null;
      syncReserveBtn();
    }).catch(() => { /* 查不到就维持预约按钮，不影响主流程 */ });
  }

  /* ---------------- 播放器 ---------------- */
  const player = $('player');
  // video 永远指向「当前正在播」的那个 <video>，videoBack 指向备用/预载的那个。
  // 换集时交换这两个引用和 is-back 标记，下面 60 多处 video.* 与所有常驻事件
  // 都不用改；预载好的下一集切回可见就能直接出画面，省掉 src/load() 的首帧等待。
  let video = $('video'), videoBack = $('videoBack');

  // 每个 <video> 各自维护一份「本集专用」监听（loadedmetadata/playing/error）。
  // 元素被回收成备用前必须清干净，否则旧集残留监听会在下一集误触发降档/续播。
  const dynListeners = new WeakMap();
  function dynOn(el, type, fn, opts) {
    el.addEventListener(type, fn, opts);
    let arr = dynListeners.get(el);
    if (!arr) dynListeners.set(el, arr = []);
    arr.push([type, fn]);
  }
  function dynClear(el) {
    const arr = dynListeners.get(el);
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) el.removeEventListener(arr[i][0], arr[i][1]);
    dynListeners.set(el, []);
  }

  const play = {
    seriesId: '', index: 0, quality: CFG.DEFAULT_QUALITY || '1080p', speed: 1,
    idleTimer: 0, seekDragging: false,
    view: { aspect: 'contain', rotate: 0 },   // 画面模式与旋转（会持久化）
    locked: false,                            // 控件锁定（防误触，不持久化）
    hintTimer: 0,                             // 锁定态下解锁条的自动淡出计时
    holdTimer: 0, holdActive: false,          // 长按三倍速
    holdFired: false,                         // 本次手势是否已触发长按（用于吞掉随后的 click）
    panelSwallow: false,                      // 本次 click 只是「收面板」，不要暂停
    sleepAt: 0, sleepTimer: 0,                // 定时停止
    crossSeason: false                        // 跨季连播（持久化，默认关）
  };

  /** 用户是否主动进了 iOS 原生全屏（而不是系统自己退出）。
   *  声明放在这里而不是 nativeFsResume 旁边：closePlayer 比它更早执行，
   *  放后面虽然靠函数调用时机侥幸不炸，但会形成 TDZ 引用隐患（同 notifyBannerShown）。 */
  let nativeFsWant = false;

  /** 换集/换源期间主动退出全屏的窗口期。此刻的 webkitendfullscreen
   *  不是用户操作，不该清掉 nativeFsWant（我们要在换源后重进）。
   *  同样提前声明：bindNativeFsEvents 在模块顶层就会读到它。 */
  let nativeFsSwitching = false;

  function toast(msg, ms = 1800) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    // 同一个元素反复显示时 CSS 动画不会自动重播，手动重置一次，保证每次都有淡入
    t.style.animation = 'none';
    void t.offsetWidth;        // 强制重排，让下面的动画重新开始
    t.style.animation = '';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function currentEp() { return detail.episodes[play.index - 1]; }

  /* 首帧等待提示：解密代理首次要下载+解密整集，慢时给用户明确反馈 */
  const hint = { timer: 0, t0: 0 };
  function showHint(text) {
    const box = $('playerHint');
    box.hidden = false;
    hint.t0 = Date.now();
    hint.text = text;
    const paint = () => {
      const sec = Math.floor((Date.now() - hint.t0) / 1000);
      $('playerHintText').textContent = text + (sec >= 2 ? `（已等 ${sec}s）` : '');
    };
    paint();
    clearInterval(hint.timer);
    hint.timer = setInterval(paint, 1000);
  }
  function hideHint() {
    clearInterval(hint.timer);
    $('playerHint').hidden = true;
  }

  /* 预热：让后端提前下载并解密，点播时直接命中缓存 */
  function prewarm(vid, quality) {
    if (!vid) return;
    const qs = new URLSearchParams({ vid, quality: quality || play.quality, api_key: KEY });
    if (SHARE) qs.set('sharecode', SHARE);
    fetch(`${API}/prewarm?${qs.toString()}`).catch(() => {});
  }

  /**
   * 看一集就往后预下载 2 集（不含当前集，当前集由正常播放流程下载）。
   * 窗口 = 本集 + 后两集 = 3 个 vid；其中 slice(1) 的 2 集是预热目标。
   * 缓存淘汰改由后端 LRU（上限 20 个、按观看时间）负责，多设备各看各的不会互相删。
   */
  const PREWARM_AHEAD = 2;
  function cacheWindow(fromIndex) {
    const out = [];
    for (let i = fromIndex; i < fromIndex + PREWARM_AHEAD + 1 && i <= detail.episodes.length; i++) {
      const ep = detail.episodes[i - 1];
      if (ep && ep.vid) out.push(String(ep.vid));
    }
    return out;
  }

  /** 通知后端「这几集是最近在看的」：只刷新 mtime 供 LRU 排序，不删任何缓存。 */
  function keepCacheWindow(vids) {
    if (!vids || vids.length === 0) return;
    const qs = new URLSearchParams({ vids: vids.join(','), api_key: KEY });
    if (SHARE) qs.set('sharecode', SHARE);
    fetch(`${API}/cache/keep?${qs.toString()}`).catch(() => {});
  }

  /* ---------------- 无缝换集：后台预载下一集 ----------------
     当前集真正开始播放后才启动，避免抢当前集的取址/解密队列。
     只预载紧邻的下一集；预载失败不打扰用户，换集时照旧走 loadSource 兜底。
     /stream 命中缓存只要 5~15ms，剩下那些「卡一下」全是 video.load() 解析
     元数据 + 解码首帧的开销，所以要把解码提前到播放过程中做完。 */
  let nextPreloadToken = 0;
  let nextPreloaded = null;   // { vid, quality, el }

  function resetNextPreload() {
    nextPreloadToken += 1;
    nextPreloaded = null;
  }

  function preloadNextEpisode() {
    if (player.hidden || !detail.episodes.length || play.index >= detail.episodes.length) return;
    const ep = detail.episodes[play.index];   // 0-based：当前 index+1 就是下一集
    if (!ep || !ep.vid) return;
    const vid = String(ep.vid);
    if (nextPreloaded && nextPreloaded.vid === vid && nextPreloaded.quality === play.quality) return;

    const token = ++nextPreloadToken;
    nextPreloaded = null;
    const el = videoBack;
    dynClear(el);                 // 清掉它当「当前集」时残留的监听
    el.pause();
    el.playbackRate = play.speed;
    el.volume = video.volume;
    // 备用元素一律保持静音：它只在后台解码，绝不允许出声。
    // 以前这里跟当前集同步 muted，预载踢帧后再「恢复静音状态」，iOS 上
    // pause() 有时要等一帧才真正生效，这段空档里下一集的声音就跟着漏出来，
    // 和当前集混在一起 = 用户听到的「两个声音」。换集时 trySeamless 会把
    // 声音状态重新写回去，所以这里不需要提前同步。
    el.muted = true;
    let kicked = false;           // 每次换源只踢一次解码，避免反复 play 把声音反复带出来
    const markReady = () => {
      if (token !== nextPreloadToken || el !== videoBack || el.readyState < 2) return;
      nextPreloaded = { vid, quality: play.quality, el };
    };
    dynOn(el, 'loadeddata', markReady);
    dynOn(el, 'canplay', markReady);
    // 移动浏览器（iOS WebKit / 安卓 WebView / 微信内置）对「只 load 不播」的 video
    // 常只加载元数据、不解码首帧：readyState 停在 1，loadeddata/canplay 不来，
    // markReady 永不触发 → 下一集没有预载 → 换集只能现拉解码，表现就是「卡一下」。
    // 静音 play() 一下强制它解码首帧（静音可绕过自动播放限制），解码后立刻暂停归零。
    // play 被拒也不影响：load() 本身仍可能触发 loadeddata，走原来的路径。
    const kickDecode = () => {
      if (kicked) return;
      if (token !== nextPreloadToken || el !== videoBack) return;
      kicked = true;
      el.muted = true;
      const p = el.play();
      if (p && p.then) {
        p.then(() => {
          if (token !== nextPreloadToken || el !== videoBack) return;
          el.pause();
          // iOS 上 play() 的 promise resolve 时视频往往已经推进了几百毫秒，
          // 这里必须归零，否则备用元素会带着残值被 trySeamless 换上去，
          // 新集一开播进度条就在中间甚至直接跳完（2026-12-15 修的 iOS bug）。
          // seekable 为空时赋值会被浏览器忽略，所以放在 try 里且随后校验。
          try { el.currentTime = 0; } catch (e) { /* 元数据未就绪时忽略 */ }
          // pause() 在 iOS / 微信内置上偶尔要等一帧才真正停下；这期间元素
          // 仍是「在播」状态。下一帧再确认一次，还在播就强制静音并补一次
          // pause，保证它不会带着声音继续往下播。
          setTimeout(() => {
            if (el !== videoBack) return;      // 已经换上去当当前集了，别动它
            if (el.paused) return;
            el.muted = true;
            el.pause();
          }, 80);
        }).catch(() => {
          /* 自动播放被拒：保持静音，继续等 loadeddata / canplay。
             这里绝不能解除静音——被拒的 play() 在部分机型上会延后生效，
             一旦延后成功就是「静音开播 → 立刻恢复有声」，正好是两个声音的来源。 */
        });
      }
    };
    dynOn(el, 'loadedmetadata', kickDecode);
    el.src = streamUrl(vid, play.quality, detail.seriesId);
    el.load();
  }

  /** 目标集已经在备用播放器里解码好就直接互换，返回 true 表示完全跳过 loadSource。 */
  function trySeamless(index) {
    const ep = detail.episodes[index - 1];
    if (!ep || !ep.vid) return false;
    // iOS 原生全屏时绝不能做元素身份互换。
    //
    // 原生全屏（webkitEnterFullscreen）是绑在**具体那个 <video> 元素**上的，
    // 不是绑在页面上。下面的无缝换集要把 video / videoBack 两个元素互换身份，
    // 而全屏状态留在旧元素上——旧元素随即被设成 videoBack、src 被移除，
    // 于是 iOS 的全屏层里只剩一张卡在最后一帧的死图，盖在页面最顶层不退出，
    // 真正在播的新集反而在它下面、不在全屏里。
    // 用户看到的就是「看完的视频盖在上面不退出，自动连播不是全屏」。
    // 所以全屏中直接走普通换源路径，由 nativeFsResume 在换源后重进全屏。
    if (video && video.webkitDisplayingFullscreen) return false;
    const hit = nextPreloaded;
    if (!hit || hit.vid !== String(ep.vid) || hit.quality !== play.quality
        || hit.el !== videoBack || videoBack.readyState < 2 || videoBack.error) return false;

    // 进度必须在 play.index 改写之前存；force 绕过 ended 的早退
    saveProgress(true);
    loadToken += 1;             // 让旧集还在飞的 probe / 解码兜底全部失效
    netRetry = 0;
    nextPreloadToken += 1;      // 防止刚换上来的元素再被 markReady 写回旧状态
    const old = video, incoming = videoBack;
    const keepVol = old.volume, keepMuted = old.muted;

    // 交换身份：之后 video.* 与常驻监听都指向新元素，旧元素 pause 时
    // `e.target !== video` 守卫会丢弃它的事件，不会闪大播放键/错存进度。
    // 注意：这里先灭旧、再亮新，但两者在同一帧完成——CSS 给 .is-back 加了
    // will-change:opacity + translateZ(0)，移动端提前为备用视频建好独立合成层，
    // opacity 0↔1 同帧生效，不会出现「新视频还没上屏、旧视频已透明」的闪黑帧。
    old.id = 'videoBack';
    incoming.id = 'video';
    old.classList.add('is-back');
    incoming.classList.remove('is-back');
    video = incoming;
    videoBack = old;
    nextPreloaded = null;
    // 元素身份换了，新元素上还没有 iOS 全屏进出监听（见 bindNativeFsEvents）
    bindNativeFsEvents(video);
    bindNativeFsEvents(videoBack);

    // 先静音再暂停：iOS / 微信内置上 pause() 偶有一帧延迟，先掐掉声音
    // 才能保证「旧集不会和新集同时出声」。旧元素随后整段释放，不需要恢复声音。
    old.muted = true;
    old.pause();
    dynClear(old);
    // 换下的旧视频立刻释放 src 并 load() 清空：移动端（尤其微信 WebView）同时
    // 能持有的解码器很少，旧视频若继续占着 src/解码资源，新集和下一集预载会抢不到
    // 解码器，反而卡顿。它此刻已加 is-back 变透明，清画面看不见。
    old.removeAttribute('src');
    old.load();
    old.style.cssText = '';

    video.volume = keepVol;
    video.muted = keepMuted;
    video.playbackRate = play.speed;
    // 新集必须从 0 开始。
    //
    // 为什么需要显式归零：备用元素为了踢解码在后台静音 play() 过一段
    // （见 kickDecode），它的 currentTime 是那次播放留下的残值。iOS WebKit
    // 上「pause() 之后设 currentTime=0」是异步的，如果 trySeamless 恰好在这
    // 之前换上来，新集就带着残值开播——用户看到的正是「换下一集进度条直接
    // 跳到中间甚至结尾」。
    //
    // 旧实现用「currentTime > 0.5 就不归零」来保护续播，但那个判据是错的：
    // iOS 上 play() 的 promise resolve 时元素常已推进几百毫秒，残值本身就
    // 会 > 0.5，守卫直接把「该清的残值」当成「续播已设好」放过了。残值大小
    // 取决于 iOS 那一帧推进了多少，所以表现为偶发——残值接近结尾时就是
    // 「下一集进度直接到底」。
    // 而且续播（playEpisode 里的 video.currentTime = resume）在 trySeamless
    // 返回之后才执行，这个时刻根本不可能已经设过续播。
    // 改用显式标记：这里一律归零，并把元素标记成「续播尚未落定」，
    // 等 playEpisode 设完续播再清掉标记，避免 loadedmetadata 迟到时覆盖续播。
    incoming.__pendingSeek = null;   // 还没人设过续播位置
    const seekToZero = () => {
      if (video !== incoming) return;          // 期间又换集了，别动别人的进度
      if (incoming.__pendingSeek !== null) return;  // 续播已接管，别覆盖
      try { incoming.currentTime = 0; } catch (e) { /* 元数据未就绪，下面再补 */ }
    };
    seekToZero();
    dynOn(video, 'loadedmetadata', seekToZero, { once: true });
    // 兜底：pause() 万一没在当帧生效，下一帧再确认旧元素确实停了。
    // 它此刻已经是 videoBack，仍在播就等于「旧集声音」跟着新集一起响。
    setTimeout(() => {
      if (old !== videoBack || old.paused) return;
      old.muted = true;
      old.pause();
    }, 80);
    hideHint();

    // 无缝换集绕过了 loadSource 的解码兜底：如果这一集是 HEVC(hvc1)，
    // 浏览器解不了会黑屏有声音（videoWidth 恒为 0）。这里补同样的检测：
    // 换上来后 4 秒还没有画面就自动降一档重新加载。
    //
    // 失效判断不能用 nextPreloadToken（它会被下一次预载改写，导致兜底被
    // 无辜取消）；这里捕获 loadToken 快照 + 元素身份双重确认。
    if (play.quality !== '360p') {
      const tokenAt = loadToken;
      const elAt = video;
      setTimeout(() => {
        if (tokenAt !== loadToken || elAt !== video) return;  // 已换集/换源
        if (elAt.videoWidth !== 0) return;                    // 有画面，正常
        if (elAt.readyState < 2) return;                      // 还没解析完，交给 error 分支
        const lower = lowerQuality(play.quality);
        toast('这台设备解不了 ' + play.quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
        play.quality = lower;
        store.set('mr.quality', lower);
        $('qualityBtn').textContent = lower.replace('p', 'P');
        loadSource(detail.episodes[play.index - 1].vid, lower, elAt.currentTime || 0, true);
      }, 4000);
    }
    return true;
  }

  /**
   * 播放器标题：剧名跑马灯 + 集数徽章。
   * 短标题静止居中，长标题来回滚动；外层 #playerTitle 的 textContent 仍是完整
   * 「剧名 · 第 N 集」，与旧实现一致（测试/无障碍依赖这点）。
   */
  /** 播放并兜底「移动端自动播放被拒」。
   *  换集后新的 <video> 元素没有用户手势授权，iOS / 微信内置常拒绝 play()；
   *  被拒后原来只显示播放键，但锁定状态下播放键被 CSS 隐藏（.player.locked
   *  .player-center{opacity:0}）、点画面也只闪解锁条不播 → 停在黑场首帧 = 持续黑屏。
   *  这里先静音重试（静音自动播放各端都允许），成功再恢复声音；仍失败才显示播放键，
   *  且锁定状态自动解锁，保证用户能手动恢复。 */
  function playWithFallback(el, wantMuted) {
    const p = el.play();
    if (!p || typeof p.then !== 'function') return;
    p.catch(() => {
      el.muted = true;
      const p2 = el.play();
      if (!p2 || typeof p2.then !== 'function') return;
      p2.then(() => {
        // 用户在这次异步等待期间可能已经暂停：不该再自动改状态，
        // 否则会绕开用户的暂停意图。
        if (el.paused) return;
        el.muted = !!wantMuted;
      }).catch(() => {
          $('bigPlay').classList.remove('hide');
          if (play.locked) setLocked(false);
        });
    });
  }

  async function playEpisode(index) {
    if (!detail.episodes.length) return;
    // 备用播放器里已经解码好的集直接切过去；必须在 play.index 改写前判断
    const seamless = trySeamless(index);
    play.index = Math.min(Math.max(1, index), detail.episodes.length);
    const ep = currentEp();
    if (!ep) return;
    // 播放了预约等来的新季 → 预约自动销账（用户要求「播放后自动消失」）
    consumeReservation(detail.seriesId);
    hideNextSeason();
    closePanels();            // 换集时把上一集留着的面板收掉
    rememberVid(detail.seriesId, ep.vid);   // 兜底名单：后端取不到剧集列表时仍能删当前集
    // 同时把整部剧的 vid 名单记全，保证预热落盘的分集在删缓存时不会漏
    rememberVidList(detail.seriesId, detail.episodes);
    player.hidden = false;
    document.body.style.overflow = 'hidden';
    history.replaceState(null, '', '#/w/' + detail.seriesId + '/' + play.index);
    $('playerTitle').textContent = `${detail.meta ? detail.meta.title : ''} · 第 ${ep.index} 集`;
    $('qualityBtn').textContent = (play.quality || 'auto').replace('p', 'P');
    $('bigPlay').classList.add('hide');
    $('seekPlayed').style.width = '0%';
    $('seekBuffer').style.width = '0%';
    applyView();             // 旋转/画面模式跨集保持，但要按当前容器重算尺寸

    const hist = records.history()[detail.seriesId];
    const resume = hist && hist.index === ep.index ? hist.t : 0;

    if (seamless) {
      // 画面已经在备用元素里解码好了：不碰 src、不 load()，也不弹「正在准备」。
      // 只需把弹幕时间轴接到新集，然后立刻起播。
      loadDanmaku(ep.vid);
      dmAlign();
      if (resume > 3 && resume < (video.duration || 0) - 5) {
        // 标记续播已接管，否则 trySeamless 里那个 once 的 seekToZero
        // 如果晚于此处触发（元数据迟到），会把续播位置打回 0。
        video.__pendingSeek = resume;
        video.currentTime = resume;
        toast(`已续播 ${fmtTime(resume)}`);
        dmAlign();
      }
      playWithFallback(video, video.muted);
    } else {
      showHint(`正在准备 ${(play.quality || '').toUpperCase()} 片源，首次播放需服务端解密`);
      loadSource(ep.vid, play.quality, resume, true);
      loadDanmaku(ep.vid);    // 弹幕与片源并行拉，互不阻塞
    }
    // iOS 原生全屏下换集：改 src + load() 会把 <video> 踢出系统全屏，
    // 这里尝试重进（成功则全屏连播不断，失败则正常退出，见 nativeFsResume）。
    // seamless 分支不用调：trySeamless 里已经挡掉了「正在原生全屏」的情况
    // （那种情况强制走普通换源），而且 seamless 会交换 video / videoBack 的
    // 元素身份，nativeFsResume 捕获的旧元素此时已被 removeAttribute('src')，
    // 重试阶梯只会打在死元素上，白等几轮。
    if (!seamless) nativeFsResume();

    // 看一集就往后预热 5 集 + 弹幕预取 + 标记活跃：当前集一开始加载就排队，
    // 不再依赖 playing 事件（禁自动播放 / 用户暂停时 playing 不来，预热就永远不发）。
    // 后端取址队列区分优先级：预热是 low，排在用户点播（high）后面，
    // 提前排队不会抢当前集的取址位，用户连点下一集时缓存多半已就绪。
    // 缓存不再按窗口删文件——后端统一 LRU（上限 20 个、按观看时间淘汰），
    // 多设备共用一个后端时各看各的，谁也不会把对方正在看的缓存删掉。
    // 注意：这里绝不能用 loadToken 做竞态守卫——loadSource 里的重试/降清晰度
    // 都会 ++loadToken（见 loadSource 首行），首播慢时 3 秒内几乎必然重试，
    // 结果整个「预热 + 活跃标记」被跳过，表现就是「后面几集没缓存」。
    // 改用只在换集时才递增的 windowSeq：同一集内的源重试不影响窗口任务。
    const myWindow = ++windowSeq;
    const windowIds = cacheWindow(play.index);
    if (windowIds.length > 1) {
      // 立即把窗口标记成活跃（刷新 mtime），不依赖 3 秒定时器能否跑起来。
      keepCacheWindow(windowIds);
      setTimeout(() => {
        if (myWindow !== windowSeq || player.hidden) return;
        for (const vid of windowIds.slice(1)) prewarm(vid, play.quality);  // 后两集
        prefetchDanmaku(windowIds.slice(1));   // 后两集弹幕先拉到内存，换集零等待
        keepCacheWindow(windowIds);            // 预热排队后再标记一次活跃
      }, 3000);
    }

    // 无缝切过来的这一集已经能播，立刻排上下一集的预载；
    // 常规路径则等 playing 事件再预载，避免和当前集抢取址队列。
    if (seamless) preloadNextEpisode();

    renderEpisodes();
    updateQualityMenu();
    if (!$('epSheet').hidden) renderEpSheet();
    prefetchNextSeason();   // 最后两集时提前查下一季（命中缓存后季末提示不再等搜索）
  }

  /* 播放源加载：区分「解码不支持」与「网络/解密慢」，后者绝不降档 */
  let loadToken = 0;
  let netRetry = 0;
  // 缓存窗口/预热的竞态守卫：只在「换集」时递增，不受同集内 loadSource 重试影响。
  let windowSeq = 0;

  /* 探测这个 URL 给的是视频还是错误 JSON。
     注意：360P 是后端 302 到 CDN，跨域重定向会让 fetch 抛错（CORS），
     这种情况返回 unknown，交给 <video> 自己判断，不能当成失败去重试。 */
  async function probeSource(url) {
    try {
      const r = await fetch(url, { headers: { Range: 'bytes=0-1' }, cache: 'no-store' });
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      return { video: ct.indexOf('video/') === 0, status: r.status, unknown: false };
    } catch (e) {
      return { video: false, status: 0, unknown: true };
    }
  }

  async function loadSource(vid, quality, resume, resetRetry) {
    const token = ++loadToken;
    if (resetRetry) netRetry = 0;
    const url = streamUrl(vid, quality, detail.seriesId);
    const qLabel = quality.toUpperCase();

    showHint(`正在准备 ${qLabel} 片源…`);
    const probe = await probeSource(url + '&_t=' + Date.now());
    if (token !== loadToken) return;

    if (!probe.video && !probe.unknown) {
      // 服务端还没解密好 / 上游被限流 / 502 —— 这是服务端问题，绝不降清晰度
      if (netRetry < 4) {
        netRetry += 1;
        showHint(`服务端还在准备 ${qLabel}（第 ${netRetry} 次重试）`);
        setTimeout(() => {
          if (token === loadToken) loadSource(vid, quality, resume, false);
        }, 1000 * netRetry + 500);
      } else {
        hideHint();
        toast('服务端解密失败，稍后点播放重试');
        $('bigPlay').classList.remove('hide');
      }
      return;
    }

    // iOS 原生全屏里换源：改 src + load() 会让 iOS 把 <video> 踢出系统全屏，
    // 而且踢得不干净时全屏层会留着上一集的最后一帧盖在顶层（用户看到「看完的
    // 视频盖在上面不退出」）。这里先主动退出，状态就干净了，换源完成后再由
    // nativeFsResume 重进全屏——主动退出 + 重进，比让 iOS 硬踢可靠。
    if (video.webkitDisplayingFullscreen) {
      withNativeFsSwitch(() => {
        try { video.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
      });
    }
    // 换了 src 就是全新加载，上一集留下的「续播已接管」标记必须清掉，
    // 否则本集该归零/该续播时会被旧标记错误跳过。
    video.__pendingSeek = null;
    // 正常加载不带 _t，浏览器可复用；只有重试时才加时间戳绕开失败响应
    video.src = netRetry > 0 ? url + '&_t=' + Date.now() : url;
    video.load();
    endHold();                         // 换源时清掉长按快进，避免残留 3×
    video.playbackRate = play.speed;   // 切集/切清晰度后保持倍速

    const onMeta = () => {
      if (video.playbackRate !== play.speed) video.playbackRate = play.speed;
      if (resume > 3 && resume < (video.duration || 0) - 5) {
        video.currentTime = resume;
        toast(`已续播 ${fmtTime(resume)}`);
      }
      dmAlign();                 // 弹幕时间轴对齐到本集（续播点），不清屏
      playWithFallback(video, video.muted);
    };
    dynOn(video, 'loadedmetadata', () => { hideHint(); }, { once: true });
    dynOn(video, 'loadedmetadata', onMeta, { once: true });
    dynOn(video, 'playing', () => {
      hideHint();
      // 兜底：设备没有 HEVC 解码器时，浏览器不会报错，只会「有声音没画面」
      // （videoWidth 恒为 0）。这种情况才提示换 360P，避免误伤能播的机器。
      if (quality === '360p') return;
      setTimeout(() => {
        if (token !== loadToken) return;
        if (video.videoWidth === 0 && !video.paused) {
          const lower = lowerQuality(quality);
          toast('这台设备解不了 ' + quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
          play.quality = lower;
          store.set('mr.quality', lower);
          $('qualityBtn').textContent = lower.replace('p', 'P');
          loadSource(vid, lower, video.currentTime || 0, true);
        }
      }, 4000);
    }, { once: true });

    dynOn(video, 'error', () => {
      if (token !== loadToken) return;
      hideHint();
      const code = video.error ? video.error.code : 0;
      // 走到这里说明服务端确实给了视频，但设备解不了（HEVC 常见）
      if (code === 3 || code === 4) {
        if (quality !== '360p') {
          const lower = lowerQuality(quality);
          toast('这台设备解不了 ' + quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
          play.quality = lower;
          store.set('mr.quality', lower);
          $('qualityBtn').textContent = lower.replace('p', 'P');
          loadSource(vid, lower, video.currentTime || 0, true);
        } else {
          toast('本集暂不可播，换一集试试');
        }
      } else {
        toast('播放中断，点播放键重试');
        $('bigPlay').classList.remove('hide');
      }
    }, { once: true });
  }

  function closePlayer() {
    // 全屏状态点左上角返回时，必须先退出系统全屏，否则播放器虽然 hidden，
    // 浏览器还停在全屏态 → 页面黑屏卡住、要再滑一下才恢复。
    if (document.fullscreenElement) {
      try {
        const p = document.exitFullscreen();
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* 忽略：下面仍继续关播放器 */ }
    }
    // iOS 原生全屏也要退：它绑在 <video> 元素上，不是 document.fullscreenElement，
    // 不显式退出的话关闭播放器后系统全屏层还挂着，回到详情页就是一屏黑。
    nativeFsWant = false;      // 关播放器后别再自动重进
    if (video && video.webkitDisplayingFullscreen) {
      try { video.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
    }
    if (videoBack && videoBack.webkitDisplayingFullscreen) {
      try { videoBack.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
    }
    // iOS 伪全屏：关播放器时一并摘掉，否则 body 的 overflow:fixed 会残留，
    // 回到详情页后整页滚不动。
    if (player.classList.contains('ios-fs')) {
      player.classList.remove('ios-fs');
      document.body.classList.remove('ios-fs-lock');
    }
    saveProgress();
    hideNextSeason();
    endHold();                 // 关播放器时清掉长按快进状态
    dmClear();                 // 弹幕一并清屏（下集进播放器会重新拉）
    dm.awaitMeta = false;      // 关播放器复位换集冻结点，避免下集弹幕卡住
    // 关播放器就结束定时与锁定：下次进来是干净状态
    if (play.sleepTimer) { clearInterval(play.sleepTimer); play.sleepTimer = 0; }
    play.sleepAt = 0;
    updateSleepBadge();
    setLocked(false);
    if (detail.seriesId) history.replaceState(null, '', '#/d/' + detail.seriesId);
    resetNextPreload();        // 关播放器时把后台预载一起撤掉，别留着占缓存/占解码器
    video.pause();
    // 清掉 applyView 写死的内联尺寸/旋转：旋转过的剧退出后如果残留，
    // 下次打开或返回上一页还会带着 rotate(90deg) 和固定宽高，画面卡住。
    video.style.width = '';
    video.style.height = '';
    video.style.transform = '';
    video.removeAttribute('src');
    video.load();
    dynClear(video);
    videoBack.muted = true;    // 先掐声音再停：iOS 上 pause() 可能晚一帧才生效
    videoBack.pause();
    videoBack.removeAttribute('src');
    videoBack.load();
    dynClear(videoBack);
    player.hidden = true;
    // 关播放器后若还停在详情页，body 要继续锁住（详情页自己滚）。
    // 注意：安卓/平板系统全屏退出时 fullscreenchange 晚于这里触发，
    // 那之后会再改一次 overflow/尺寸，所以延迟一帧再兜底复位一次，
    // 避免「返回后页面卡住、要再滑一下才恢复」。
    const syncOverflow = () => {
      document.body.style.overflow = detailPage.hidden ? '' : 'hidden';
    };
    syncOverflow();
    requestAnimationFrame(syncOverflow);
    setTimeout(syncOverflow, 300);
    // 进度已在开头 saveProgress 落盘，这里把依赖它的界面全部重刷一遍：
    // 选集列表（看过的集数标记）、详情页「继续观看第 N 集」按钮、
    // 以及「我的」页继续观看列表的集数/进度条。漏掉任何一个都会显示旧的集数。
    renderEpisodes();
    syncPlayBtn();
    if (home.view === 'mine') renderMine();
  }

  /** 观看历史上限：只保留最近 HIST_MAX 条。
   *
   *  localStorage 只有约 5MB，而每条记录都带剧名和封面 URL（封面链接常有
   * 上百字符）。历史以前是**无界增长**的——看得越多，写入越接近配额上限，
   * 一旦撑爆，store.set 里的 try/catch 会把 QuotaExceededError 静默吞掉，
   * 表现为「进度莫名丢失」「收藏没了」，而且不报错、无从排查。
   * 按 ts 保留最近的若干条，把占用压到可控范围。收藏（favs）不在此列，
   * 那是用户明确要留下的。 */
  const HIST_MAX = 200;
  function pruneHistory(hist) {
    const keys = Object.keys(hist);
    if (keys.length <= HIST_MAX) return;
    // 按时间戳升序，删掉最旧的，直到回到上限
    keys.sort((a, b) => (Number(hist[a] && hist[a].ts) || 0) - (Number(hist[b] && hist[b].ts) || 0));
    const drop = keys.length - HIST_MAX;
    for (let i = 0; i < drop; i++) delete hist[keys[i]];
  }

  function saveProgress(force) {
    const ep = currentEp();
    if (!ep || !detail.seriesId) return;
    const t = video.currentTime || 0;
    if (!t || (!force && video.ended)) return;
    const hist = records.history();
    hist[detail.seriesId] = {
      id: detail.seriesId,
      title: detail.meta ? detail.meta.title : '',
      cover: detail.meta ? detail.meta.cover : '',
      eps: detail.episodes.length,
      index: ep.index,
      vid: ep.vid,
      t,
      ts: Date.now()
    };
    pruneHistory(hist);
    records.setHistory(hist);
    // 写不进去说明本地空间满了：这一次进度已经丢了，明确告知，
    // 否则用户只会觉得「进度怎么又没了」。每会话只提示一次，别每集都弹。
    if (storeQuotaHit && !quotaWarned) {
      quotaWarned = true;
      toast('本地存储已满，观看进度可能无法保存。请到「我的」清空记录或清理缓存', 4200);
    }
    syncPushOne(hist[detail.seriesId], force);   // 同步到其它设备（节流，失败不影响播放）
  }

  /* ---------------- 下一季提示 ---------------- */
  const CN_DIGIT = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  function cnToNum(s) {
    if (!s) return NaN;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (s.length === 1) return CN_DIGIT[s];
    if (s[0] === '十') return 10 + (CN_DIGIT[s[1]] || 0);
    if (s[1] === '十') return (CN_DIGIT[s[0]] || 0) * 10 + (CN_DIGIT[s[2]] || 0);
    return NaN;
  }
  /* 从剧名里解析季/部/Season 序号，返回 { base 去掉季号的剧名, num, kind } */
  function parseSeason(title) {
    const t = String(title || '');
    let m = t.match(/第\s*([一二三四五六七八九十两零\d]+)\s*季/);
    if (m) { const n = cnToNum(m[1]); if (!isNaN(n)) return { base: t.slice(0, m.index).replace(/[的之\s·]+$/, ''), num: n, kind: '季' }; }
    m = t.match(/第\s*([一二三四五六七八九十两零\d]+)\s*部/);
    if (m) { const n = cnToNum(m[1]); if (!isNaN(n)) return { base: t.slice(0, m.index).replace(/[的之\s·]+$/, ''), num: n, kind: '部' }; }
    m = t.match(/season\s*(\d+)/i);
    if (m) return { base: t.slice(0, m.index).replace(/[的之\s·-]+$/, ''), num: parseInt(m[1], 10), kind: 'season' };
    // 上游有一批剧用「…考试一季 / …考试二季」这种省略「第」的写法（没有「第」字）。
    // 旧实现解析不出，currentSeason 就把整串标题当基名、num=1，导致
    // 基名带尾巴（…考试一季）匹配不上候选（…考试第二季），永远提示「暂未找到下一季」。
    // 这里只认「出现在标题末尾」的 X季/X部，避免误伤「四季如春」这类正常词。
    m = t.match(/([一二三四五六七八九十两零\d]+)\s*季\s*$/);
    if (m) { const n = cnToNum(m[1]); if (!isNaN(n)) return { base: t.slice(0, m.index).replace(/[的之\s·]+$/, ''), num: n, kind: '季' }; }
    m = t.match(/([一二三四五六七八九十两零\d]+)\s*部\s*$/);
    if (m) { const n = cnToNum(m[1]); if (!isNaN(n)) return { base: t.slice(0, m.index).replace(/[的之\s·]+$/, ''), num: n, kind: '部' }; }
    return null;
  }

  let seasonLookupToken = 0;
  let seasonTimer = 0;
  const seasonCache = new Map();      // seriesId -> { at, next }
  const seasonInflight = new Map();   // seriesId -> Promise
  const SEASON_TTL = 10 * 60 * 1000;
  function clearSeasonTimer() {
    if (seasonTimer) { clearInterval(seasonTimer); seasonTimer = 0; }
  }
  function hideNextSeason() {
    seasonLookupToken += 1;
    clearSeasonTimer();
    const box = $('nextSeasonBox');
    box.hidden = true;
    box.innerHTML = '';
  }

  /**
   * 当前剧的「季号 + 基名」。
   *
   * 关键：**没有「第X季」标记的剧按第 1 季处理**——续集叫《XXX第二季》。
   * 旧实现 parseSeason 返回 null 就直接放弃搜索，导致《和离后我带女儿横扫魔域》
   * 这类剧永远找不到下一季（它确实有第二季）。
   */
  function currentSeason(meta) {
    const title = String((meta && meta.title) || '').trim();
    const parsed = parseSeason(title);
    if (parsed !== null) return parsed;
    const idx = Number((meta && meta.season_index) || 0);
    if (idx > 0) {
      // 有一批剧标题是「…宠上天3」这种纯数字结尾，parseSeason 认不出季号，
      // 只能靠 season_index。此时 base 必须把尾部数字去掉，否则
      // 「…宠上天3」和全季里的「…宠上天4」基名对不上，预约永远找不到下一季。
      const stripped = title.replace(new RegExp('\\s*' + idx + '\\s*$'), '').trim();
      return { base: stripped || title, num: idx, kind: '季' };
    }
    return title === '' ? null : { base: title, num: 1, kind: '季' };
  }

  /** 基名比较：去掉季号后要一致（忽略「的/之/：/-」等连接符差异）。 */
  function sameBase(a, b) {
    const norm = (s) => String(s || '').replace(/[的之\s·:：\-—]+/g, '');
    return norm(a) === norm(b);
  }

  /** 取候选季详情：同源校验（album_id）+ 第 1 集 vid（用于预取）。 */
  async function seasonDetail(sid, albumId) {
    try {
      const r = await api('/episodes', { series_id: sid });
      // 任一侧拿不到 album_id（上游风控回落官网时这个字段整个不存在）就放行，
      // 宁可多给一个入口，也不要因为缺字段把真·下一季挡掉。
      const a = String(albumId === undefined || albumId === null ? '' : albumId);
      const b = String((r.meta && r.meta.album_id) || '');
      const ok = a === '' || b === '' || a === b;
      const first = (r.episodes || [])[0] || null;
      return { ok, firstVid: first ? first.vid : '' };
    } catch (e) {
      return { ok: true, firstVid: '' };
    }
  }

  /**
   * 查下一季（带缓存 + 并发去重）。
   *
   * 选的是「同剧、季号大于当前的最小那一季」，不要求正好 +1——上游经常缺季
   * 或跳号（第五季之后直接第七季），硬等 nextNum 会漏。
   *
   * @param {boolean} [force] 忽略缓存
   * @returns {Promise<{next: object|null, current: object|null}>}
   */
  /** 去掉季号 + 标点空白后的「标题主干」，用于判定是否同一系列。 */
  /**
   * 去掉标题末尾的季标记（“…第二季”、“…3”），留主干。
   * 对齐 beilunyang/openhongguo 的 seasonBaseTitle：只剥季号 + 去标点空白，
   * 不做任何「去尾的/之」的硬编码——结尾差异交给 sameSeasonBase 的前缀匹配处理。
   */
  function seasonStem(title) {
    return String(title || '').trim()
      .replace(/第?\s*[0-9零〇一二两三四五六七八九十百]+\s*季\s*$/, '')
      .replace(/[\p{P}\p{Z}\s]/gu, '');
  }

  /**
   * 全季横滑轨道：鼠标拖拽 + 左右箭头 + 边缘渐隐。
   * 触屏继续走浏览器原生横向滚动，不抢纵向页面手势。
   */
  function enableSeasonRow(wrap) {
    if (seasonRowCleanup) { seasonRowCleanup(); seasonRowCleanup = null; }
    const row = wrap && wrap.querySelector('.season-hrow');
    if (!row) return;
    const left = wrap.querySelector('.season-arrow.left');
    const right = wrap.querySelector('.season-arrow.right');
    const ac = new AbortController();
    let dragging = false, moved = false, startX = 0, startLeft = 0, suppressUntil = 0;

    const measure = () => {
      const max = Math.max(0, row.scrollWidth - row.clientWidth);
      wrap.classList.toggle('can-l', row.scrollLeft > 2);
      wrap.classList.toggle('can-r', row.scrollLeft < max - 2);
    };
    const onDown = (e) => {
      if (e.button !== 0) return;
      dragging = true; moved = false;
      startX = e.clientX; startLeft = row.scrollLeft;
    };
    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      if (!moved) {
        if (Math.abs(dx) < 5) return;
        moved = true;
        row.classList.add('dragging');
        row.style.scrollSnapType = 'none';
      }
      row.scrollLeft = startLeft - dx;
      e.preventDefault();
    };
    const onUp = () => {
      if (!dragging) return;
      if (moved) suppressUntil = performance.now() + 200;
      dragging = false; moved = false;
      row.classList.remove('dragging');
      row.style.scrollSnapType = '';
      measure();
    };
    row.addEventListener('scroll', measure, { passive: true, signal: ac.signal });
    row.addEventListener('mousedown', onDown, { signal: ac.signal });
    row.addEventListener('click', (e) => {
      if (performance.now() >= suppressUntil) return;
      e.preventDefault(); e.stopPropagation();
    }, true, { signal: ac.signal });
    window.addEventListener('mousemove', onMove, { signal: ac.signal });
    window.addEventListener('mouseup', onUp, { signal: ac.signal });
    window.addEventListener('blur', onUp, { signal: ac.signal });
    const nudge = (dir) => row.scrollBy({
      left: dir * Math.max(140, row.clientWidth * 0.8), behavior: 'smooth'
    });
    if (left) left.addEventListener('click', () => nudge(-1), { signal: ac.signal });
    if (right) right.addEventListener('click', () => nudge(1), { signal: ac.signal });
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(row);
      Array.from(row.children).forEach((c) => ro.observe(c));
    }
    measure();
    seasonRowCleanup = () => { ac.abort(); if (ro) ro.disconnect(); };
  }

  /**
   * 从官方全季里挑「下一季」——全季展示、自动播放、预约共用这一套。
   *
   * 数据源只有一个：/series-seasons（SDK seasons()，官方按 album_id 权威分组）。
   * 全季区块拿到 items 就全量渲染、不做过滤，所以从不漏；以前自动播放另写了
   * pickNextFromOfficial（跳待上线 + 标题风格校验 + 唯一候选）再回退 /search 猜标题，
   * 同一个接口却得出不同结果——这就是「全季有、连播漏」的根源，现已删除。
   *
   * 四个调用点（连播 / 预约 / 上线检查 / 预约行跳转）都走这里，只用一个开关区分语义：
   * 自动播播放不了未上线的季 → allowUpcoming=false；预约恰恰要指向未上线的季 → true。
   * 官方 season_index 已权威，不再做基名 / 风格 / 唯一性校验。
   *
   * @param {Array} items 官方全季 items
   * @param {number} want 目标季号（当前季 + 1）
   * @param {string} sid  当前季 series_id（排除自身）
   * @param {boolean} allowUpcoming 是否允许待上线季
   */
  function pickNextSeason(items, want, sid, allowUpcoming) {
    for (const it of items || []) {
      if (!it) continue;
      if (String(it.series_id) === String(sid)) continue;
      if (!allowUpcoming && it.upcoming) continue;
      const idx = Number(it.season_index) > 0 ? Number(it.season_index) : 0;
      const fromTitle = parseSeason(it.title);
      const index = idx > 0 ? idx : (fromTitle ? fromTitle.num : 0);
      if (index !== want) continue;
      // 注意：这里绝不能叫 sid——函数参数已经有一个 sid（当前季 id），
      // 同名 const 会触发 "Cannot access 'sid' before initialization"（TDZ），
      // 导致 pickNextSeason 每次调用都抛错，预约/连播/上线检查全部失效。
      const nextSid = String(it.series_id || '');
      return {
        // 同时给 id / series_id 两种名字：下游有的地方读 id（预约落库），
        // 有的地方读 series_id（上线检查）。只给 id 会让上线横幅拿到
        // String(undefined) → 点进去变成 #/d/undefined → 接口异常。
        id: nextSid,
        series_id: nextSid,
        title: it.title, cover: it.cover || '',
        num: index, upcoming: !!it.upcoming, episodes: Number(it.episode_cnt || 0),
      };
    }
    return null;
  }

  /**
   * 详情页「全季」区块：用官方 related 数据列出同一系列的所有季，点击切换。
   * 上游数据里同一季号可能有多个不同剧（如「…考试第三季」和「…考试三季」），
   * 所以不自动挑，全部列出来让用户自己选，避免预约/连播给错剧。
   */
  async function renderSeasons() {
    const head = $('seasonsHead');
    const list = $('seasonList');
    if (!head || !list) return;
    head.hidden = true; list.hidden = true; list.innerHTML = '';
    const sid = detail.seriesId;
    if (!sid) return;
    const meta = detail.meta || {};
    const cur = currentSeason(meta);
    if (cur === null) return;
    if (seasonStem(cur.base || '') === '') return;

    let items = [];
    try {
      const r = await api('/series-seasons', { series_id: sid });
      if (r && r.ok === true && Array.isArray(r.items)) items = r.items;
    } catch (e) { return; }
    if (detail.seriesId !== sid) return;   // 已经切到别的剧

    // 照 beilunyang/openhongguo 的 Seasons() 主路径：
    // 官方「系列剧」行(from=single_col_same_ip_series)是服务端按 album_id 权威分组的
    // 结果，返回什么季就全收，前端不再按标题/stem/style 过滤。之前做标题过滤是错的：
    // 官方认为同系列的剧，标题可能「他/她」一字之差（如
    // 「公路求生榜一说她要走到公路尽头第三季」的其它季叫「…说他要走到公路尽头」），
    // 用标题前缀匹配会把它们全过滤掉，导致详情页全季不显示。
    // 标题过滤只属于「搜索兜底」路径（拿不到官方数据时），不适用于这里。
    const rows = [];
    const seenIds = new Set();
    rows.push({
      id: String(sid), title: meta.title || '', cover: meta.cover || '',
      season_index: cur.num, season: '', upcoming: false, now: true,
      episodes: (detail.episodes || []).length,
    });
    seenIds.add(String(sid));
    for (const it of items) {
      if (!it || seenIds.has(String(it.series_id))) continue;
      seenIds.add(String(it.series_id));
      const ps = parseSeason(it.title);
      const idx = Number(it.season_index) > 0 ? Number(it.season_index) : (ps ? ps.num : 0);
      rows.push({
        id: String(it.series_id), title: it.title, cover: it.cover || '',
        season_index: idx, season: it.season || '', upcoming: !!it.upcoming, now: false,
        episodes: it.episode_cnt || 0,
      });
    }
    if (rows.length < 2) return;   // 只有一季就不用显示
    rows.sort((a, b) => {
      const ai = a.season_index > 0 ? a.season_index : Infinity;
      const bi = b.season_index > 0 ? b.season_index : Infinity;
      return ai - bi;
    });

    head.hidden = false;
    const cnt = $('seasonCount');
    if (cnt) cnt.textContent = rows.length + ' 季';
    // 折叠：记住上次状态（默认展开）。点标题行展开/收起。
    let collapsed = false;
    try { collapsed = store.get('mr.seasonsCollapsed', false) === true; } catch (e) { /* 忽略 */ }
    list.hidden = collapsed;
    head.classList.toggle('collapsed', collapsed);
    head.onclick = () => {
      const next = !list.hidden;
      list.hidden = next;
      head.classList.toggle('collapsed', next);
      try { store.set('mr.seasonsCollapsed', next); } catch (e) { /* 忽略 */ }
    };
    if (seasonRowCleanup) { seasonRowCleanup(); seasonRowCleanup = null; }
    list.innerHTML = '';
    const wrap = el('div', 'season-hrow-wrap');
    const row = el('div', 'season-hrow');
    wrap.appendChild(row);
    wrap.appendChild(el('button', 'season-arrow left', '‹'));
    wrap.appendChild(el('button', 'season-arrow right', '›'));
    list.appendChild(wrap);

    rows.forEach((r) => {
      const node = el('div', 'season-item' + (r.now ? ' now' : ''));
      const coverHtml = r.cover
        ? `<img class="si-cover" loading="lazy" src="${esc(r.cover)}" alt="">`
        : '<div class="si-cover-ph">📺</div>';
      const label = /季/.test(String(r.season || '')) ? String(r.season)
        : (r.season_index > 0 ? `第${r.season_index}季` : '季');
      const sub = r.now ? '正在看'
        : (r.upcoming ? '待上线' : label + (r.episodes ? ' · ' + r.episodes + '集' : ''));
      node.title = r.now ? '当前观看的这一季' : r.title;
      node.innerHTML = `
        <div class="season-cover">
          ${coverHtml}
          <span class="badge season">${esc(label)}</span>
        </div>
        <div class="si-t">${esc(r.title)}</div>
        <div class="si-m">${sub}</div>`;
      if (!r.now) {
        node.addEventListener('click', () => {
          hideNextSeason();
          closePlayer();
          // 只进入该季详情、展示选集，不直接播放（用户要自己挑集数）
          openDetail(r.id, { id: r.id, title: r.title, cover: r.cover });
        });
      }
      row.appendChild(node);
    });
    enableSeasonRow(wrap);
  }

  function lookupNextSeason(force) {
    const sid = detail.seriesId;
    const meta = detail.meta || {};
    if (!sid) return Promise.resolve({ next: null, current: null });
    const cur = currentSeason(meta);
    if (cur === null) return Promise.resolve({ next: null, current: null });

    const cached = seasonCache.get(sid);
    if (!force && cached && Date.now() - cached.at < SEASON_TTL) {
      return Promise.resolve({ next: cached.next, current: cur });
    }
    const running = seasonInflight.get(sid);
    if (!force && running) return running;

    const task = (async () => {
      // 与全季、预约同一套：官方 /series-seasons 一次查询，按季号取下一季。
      // 不再有 /search 标题猜测兜底——那条路径会把标题相似的不同剧当成下一季，
      // 也是「全季有、连播却漏」的第二个来源。官方说没有就是没有。
      let next = null;
      try {
        const r = await api('/series-seasons', { series_id: sid, refresh: force ? '1' : '0' });
        if (r && r.ok === true) {
          next = pickNextSeason(r.items, cur.num + 1, sid, false);
        }
      } catch (e) { /* 接口不可用，当作没有下一季 */ }

      // 找到后异步预取下一季第 1 集（不阻塞返回）
      if (next !== null) {
        seasonDetail(next.id, meta.album_id).then((info) => {
          if (info && info.firstVid) prewarm(info.firstVid, play.quality);
        }).catch(() => {});
      }
      seasonCache.set(sid, { at: Date.now(), next });
      return { next, current: cur };
    })();
    seasonInflight.set(sid, task);
    task.then(() => seasonInflight.delete(sid), () => seasonInflight.delete(sid));
    return task;
  }

  /**
   * 提前查：一进入最后两集就开始找下一季并预取。
   *
   * 放完最后一集才查，用户会盯着「正在查找下一季…」等一次跨境请求；
   * 提前到倒数第二集，通常还有几分钟，查+预取早就完成了。
   */
  function prefetchNextSeason() {
    if (!detail.seriesId) return;
    if (play.index < detail.episodes.length - 1) return;
    lookupNextSeason(false).catch(() => {});
  }

  /* 看完最后一集：底部弹提示；命中缓存时直接给按钮，不再等搜索 */
  async function showNextSeasonPrompt() {
    const box = $('nextSeasonBox');
    box.hidden = false;
    box.innerHTML = '<div class="ns-card"><div class="ns-emoji">🎬</div>'
      + '<div class="ns-body"><div class="ns-title">本季已看完</div><div class="ns-sub">已是最后一集</div></div>'
      + '<div class="ns-actions"><button class="btn ghost" id="nsClose">关闭</button></div></div>';
    $('nsClose').addEventListener('click', hideNextSeason);

    const token = ++seasonLookupToken;
    const subEl = box.querySelector('.ns-sub');
    if (subEl) subEl.textContent = '正在查找下一季…';
    const r = await lookupNextSeason(false);
    if (token !== seasonLookupToken) return;
    if (r.next === null) {
      const reserved = isReserved(detail.seriesId);
      const title = String((detail.meta && detail.meta.title) || '');
      box.innerHTML = '<div class="ns-card"><div class="ns-emoji">📅</div>'
        + `<div class="ns-body"><div class="ns-title">${esc(title || '本剧')} · 本季已看完</div>`
        + `<div class="ns-sub">${reserved ? '已预约下一季，上线时首页会提醒你' : '暂未找到下一季，可预约，上线时提醒你'}</div></div>`
        + `<div class="ns-actions"><button class="btn ${reserved ? 'ghost' : 'primary'}" id="nsReserve">${reserved ? '取消预约' : '预约下一季'}</button>`
        + '<button class="btn ghost" id="nsClose">关闭</button></div></div>';
      $('nsReserve').addEventListener('click', async () => {
        if (isReserved(detail.seriesId)) {
          cancelReservation(detail.seriesId);
          toast('已取消预约');
        } else {
          const added = await reserveSeason(detail.seriesId, detail.meta);
          toast(added ? '已预约，下一季上线时首页会提醒你' : '预约失败');
        }
        showNextSeasonPrompt();   // 刷新按钮状态
      });
      $('nsClose').addEventListener('click', hideNextSeason);
      return;
    }
    showFoundSeason(r.next, box, token);
  }

  /** 找到下一季后：按「跨季连播」开关决定直接倒计时，还是给个按钮。 */
  function showFoundSeason(next, box, token) {
    const go = () => {
      hideNextSeason();
      closePlayer();
      openDetail(next.id, next).then(() => playEpisode(1));
    };
    if (!play.crossSeason) {
      box.innerHTML = '<div class="ns-card"><div class="ns-emoji">🎉</div>'
        + '<div class="ns-body"><div class="ns-title">本季看完啦</div>'
        + `<div class="ns-sub">发现《${esc(next.title)}》</div></div>`
        + '<div class="ns-actions"><button class="btn primary" id="nsGo">看下一季</button>'
        + '<button class="btn ghost" id="nsClose">关闭</button></div></div>';
      $('nsGo').addEventListener('click', go);
      $('nsClose').addEventListener('click', hideNextSeason);
      return;
    }
    let left = 5;
    const paint = () => {
      box.innerHTML = '<div class="ns-card"><div class="ns-emoji">⏭</div>'
        + '<div class="ns-body"><div class="ns-title">本季看完啦</div>'
        + `<div class="ns-sub">${left} 秒后自动播放《${esc(next.title)}》</div></div>`
        + '<div class="ns-actions"><button class="btn primary" id="nsGo">马上播</button>'
        + '<button class="btn ghost" id="nsClose">取消</button></div></div>';
      $('nsGo').addEventListener('click', () => { clearSeasonTimer(); go(); });
      $('nsClose').addEventListener('click', hideNextSeason);
    };
    paint();
    clearSeasonTimer();
    seasonTimer = setInterval(() => {
      left -= 1;
      if (left > 0) { paint(); return; }
      clearSeasonTimer();
      if (token !== seasonLookupToken) return;
      go();
    }, 1000);
  }

  function nextEpisode(auto) {
    if (play.index < detail.episodes.length) {
      playEpisode(play.index + 1);
    } else {
      showNextSeasonPrompt();
    }
  }

  /* ---------------- 预约下一季（本机 localStorage + 同步码跨设备） ----------------
     记录：mr.reservations = { [seriesId]: { title, base, num, at, notifiedNum } }
     - title/base/num：当前剧的剧名、去季号基名、当前季号（来自 currentSeason）
     - 开启多设备同步后，预约的新增/取消/销账都会同步到同一码的其它设备。 */
  const RES_KEY = 'mr.reservations';
  // 上线提醒横幅本次会话是否已弹过。声明放在这里（而不是 showSeasonNotify 旁边），
  // 是因为 consumeReservation 也要重置它，而 consumeReservation 定义更靠前，
  // 放在后面会形成 TDZ 引用。
  let notifyBannerShown = false;
  function reservations() { return store.get(RES_KEY, {}); }
  let suppressResvSync = false;   // 拉取远端时不回推，避免回环
  function saveReservations(r) {
    store.set(RES_KEY, r);
    if (!suppressResvSync) syncPushKind('resv');   // 预约的任何变更都同步到其它设备
  }
  async function reserveSeason(seriesId, meta) {
    if (!seriesId) return false;
    const cur = currentSeason(meta);
    if (cur === null) return false;
    const all = reservations();
    const old = all[seriesId];
    if (old && old.num === cur.num && old.nextTitle) return false;   // 已预约过这一季

    // 预约时就把「下一季」定下来：全季接口里待上线的那一季也算，
    // 这样列表能显示真实的下一季名字（万妖图录传第十六季），而不是当季。
    let next = null;
    try {
      const r = await api('/series-seasons', { series_id: seriesId });
      if (r && r.ok === true) next = pickNextSeason(r.items, cur.num + 1, seriesId, true);
    } catch (e) { /* 查不到就只记当前季，检查时再按 num+1 兜底 */ }

    all[seriesId] = {
      title: String((meta && meta.title) || ''),
      cover: String((meta && meta.cover) || ''),
      eps: Number((meta && meta.episode_cnt) || 0) || 0,
      base: cur.base,
      num: cur.num,
      kind: cur.kind || '季',
      at: Date.now(),
      nextId: next ? next.id : '',
      nextNum: next ? next.num : cur.num + 1,
      nextTitle: next ? next.title : '',
      nextCover: next ? next.cover : '',
      online: false,
      notifiedNum: old ? old.notifiedNum : 0
    };
    saveReservations(all);
    return true;
  }
  function cancelReservation(seriesId) {
    const all = reservations();
    if (!all[seriesId]) return false;
    delete all[seriesId];
    saveReservations(all);
    syncPushDelete('resv', seriesId);   // 取消预约也要让其它设备删掉
    return true;
  }
  function isReserved(seriesId) {
    const r = reservations()[seriesId];
    return !!(r && r.num);
  }

  /**
   * 真的开播某一季时调用：如果这正是某条预约等来的新季，就把预约销掉。
   * 用户要求「播放后我的预约自动消失」，而光弹提醒不算完成。
   *
   * 匹配分三级，从严到松（2026-12-15 修 bug：只认 nextId 太严，导致
   * 「我的预约」里的记录在用户看过之后仍然挂着，上线弹窗也反复弹）：
   *   1) 预约记下的 nextId 正好是正在播的这部剧 —— 最准，原逻辑；
   *   2) 正在播的就是当初预约时的那部剧（sid === 预约键）—— 用户直接看了当季；
   *   3) nextId 为空或脏数据（历史上曾错存成当前季 id），
   *      且正在播的这部剧和预约记录的剧名/基名对得上 —— 兜底。
   * 命中任一级就销账，并把新季名用作提示文案。
   */
  function consumeReservation(seriesId) {
    if (!seriesId) return false;
    const sid = String(seriesId);
    const all = reservations();
    let hitKey = null;
    Object.keys(all).forEach((k) => {
      const r = all[k];
      if (!r) return;
      // 1) 预约时记下的下一季 id 就是它
      if (r.nextId && String(r.nextId) !== 'undefined' && String(r.nextId) === sid) {
        hitKey = k;
        return;
      }
      // 2) 正在播的就是当初预约的那部剧本身
      if (String(k) === sid) { hitKey = k; return; }
      // 3) nextId 缺失/脏，按剧名兜底：正在播的标题与预约记的标题或下一季名一致
      if (hitKey === null && detail && detail.meta) {
        const cur = String(detail.meta.title || '').trim();
        if (cur !== '') {
          const want = [r.nextTitle, r.title].map((s) => String(s || '').trim()).filter(Boolean);
          if (want.indexOf(cur) >= 0) hitKey = k;
        }
      }
    });
    if (!hitKey) return false;
    // 提示用新季名（预约记录里的 title 是当初预约时的旧季）
    const rec = all[hitKey];
    const title = rec.nextTitle || rec.title || '';
    delete all[hitKey];
    saveReservations(all);
    syncPushDelete('resv', hitKey);   // 销账同步到其它设备
    toast(`《${title}》已开播，预约完成`);
    syncReserveBtn();
    // 顶部上线提醒若还挂着这条，一并收掉，否则用户点了播放还看到「已上线」横幅
    const banner = $('seasonNotify');
    if (banner && !banner.hidden) banner.hidden = true;
    // 允许后续还有别的预约能弹横幅（同一次会话里不该只弹一次就锁死）
    notifyBannerShown = false;
    if (home.view === 'mine') renderMine();
    return true;
  }

  /** 检查所有预约：任一剧已上线季号 > 预约时的 num，就返回命中项。 */
  async function checkReservedSeasons() {
    const all = reservations();
    const keys = Object.keys(all);
    if (keys.length === 0) return [];
    const hits = [];
    // 循环里只改内存，结束后统一落盘 + 同步一次。
    //
    // 以前每个分支都直接调 saveReservations(all)，而它会触发一次云端全量同步
    // （syncPushKind('resv')）。预约有 13 条全过期时就是 13 次写入 + 13 次
    // 网络请求，既慢又容易被上游限流。改成脏标记，循环末尾一次性保存。
    let dirty = false;
    // 逐个查（预约数量通常很少），并发会导致上游限流
    for (const sid of keys) {
      const r = all[sid];
      if (!r || !r.base) continue;
      const curNum = r.num || 1;
      let found = null;

      // 先看播放历史：这部剧用户已经看过（当季或等来的新季），预约就该销掉，
      // 不该再留在「我的预约」里、也不该再弹上线提醒。
      // 这是 2026-12-15 修的 bug：以前只在 playEpisode 里按 nextId 精确匹配销账，
      // 用户从别的入口（榜单/搜索/收藏）看过的剧，预约记录会一直挂着。
      const hist = records.history();
      const seenNew = r.nextId && hist[String(r.nextId)];
      const seenCur = hist[String(sid)];
      if (seenNew || seenCur) {
        delete all[sid];
        dirty = true;
        syncPushDelete('resv', sid);
        continue;
      }

      // 与全季、连播同一个数据源：官方 /series-seasons，不再用 /search 猜标题
      try {
        const resp = await api('/series-seasons', { series_id: sid });
        if (resp && resp.ok === true) {
          const items = resp.items || [];
          // 预约时已经记下下一季 id → 直接看它是否上线（不再靠 num+1 去猜）。
          //
          // 关键：items 里**也包含当前季**。旧版本曾把 nextId 错存成当前季 id
          // （第一季），这里若不加排除就会匹配到第一季、写回 nextId=第一季，
          // 用户从「我的预约」点第二季就跳回第一季。必须跳过 sid 本身。
          let target = null;
          if (r.nextId && String(r.nextId) !== 'undefined') {
            target = items.find((i) => i && String(i.series_id) === String(r.nextId)
              && String(i.series_id) !== String(sid)) || null;
          }
          if (!target) target = pickNextSeason(items, curNum + 1, sid, true);
          // pickNextSeason 返回的对象只有 id，直接读 series_id 会得到
          // String(undefined)，上线横幅再拿它 openDetail 就是 #/d/undefined。
          // 这里两种字段名都认，并挡掉脏数据。
          const nextSid = String((target && (target.series_id || target.id)) || '').trim();
          if (target && nextSid !== '' && nextSid !== 'undefined') {
            const tNum = Number(target.num || target.season_index) || (curNum + 1);
            // 名字补进记录：老记录没有 nextTitle，列表会退回显示当季
            all[sid].nextId = nextSid;
            all[sid].nextNum = tNum;
            all[sid].nextTitle = target.title;
            if (target.cover) all[sid].nextCover = target.cover;
            if (!target.upcoming) {
              all[sid].online = true;
              // reservedKey：预约记录在 all 里的键，showSeasonNotify 要拿它回查
              // 「这条预约是否还在」，否则预约被销账后仍会弹旧横幅。
              found = { seriesId: nextSid, title: target.title, num: tNum,
                cover: target.cover, reserved: r, reservedKey: sid };
            } else {
              all[sid].online = false;   // 还没上线，只更新名字
            }
            dirty = true;   // 名字/季号有更新，循环末尾统一落盘
          }
        }
      } catch (e) { /* 接口不可用：本次不更新，下次打开再查 */ }
      // nextId/nextTitle 在上面的官方分支里已经落库（含「待上线」），这里只收集命中项。
      // 不用 notifiedNum 判断「弹过没有」——弹窗只是提醒，没播放下次打开继续弹。
      if (found) hits.push(found);
    }
    // 整轮检查只落盘 + 同步一次（见循环开头的 dirty 说明）
    if (dirty) saveReservations(all);
    return hits;
  }

  /** 打开页面时的下一季提醒：命中则弹横幅，可点进去看。 */
  function showSeasonNotify(hits) {
    if (notifyBannerShown || hits.length === 0) return;
    const banner = $('seasonNotify');
    if (!banner) return;
    // 弹之前再确认一次：这条预约还在不在。checkReservedSeasons 是异步的，
    // 等待期间用户可能已经从别的入口把这部剧播了、预约被 consumeReservation 销掉。
    // 不重新确认就会给一个「已经处理完」的预约弹横幅（2026-12-15 修的重复弹窗 bug）。
    const all = reservations();
    const live = hits.filter((h) => {
      const rec = all[h.reservedKey];
      if (!rec) return false;                 // 记录已被销账 → 不该再提醒
      // 正在播的这部剧已经被看过（播放历史里有它）→ 视为已完成，不再弹
      const hist = records.history();
      if (h.seriesId && hist[h.seriesId]) return false;
      return true;
    });
    if (live.length === 0) { notifyBannerShown = true; return; }
    notifyBannerShown = true;
    const h = live[0];
    // 只弹，不标记：用户没真正播放就关掉页面，下次打开还要再提醒。
    // 预约的销账放到 playEpisode 里（真的开播了才算完成）。
    const txt = banner.querySelector('.sn-text');
    if (txt) txt.textContent = `你预约的《${h.title}》已上线`;
    banner.hidden = false;
    banner._go = () => {
      banner.hidden = true;
      openDetail(h.seriesId, normalize({ series_id: h.seriesId, title: h.title, cover: h.cover }));
    };
  }

  /** 页面启动后跑一次预约检查（节流：30 分钟内只查一次）。 */
  let reserveCheckStarted = false;
  function maybeCheckReservations() {
    if (reserveCheckStarted) return;
    if (Object.keys(reservations()).length === 0) return;
    reserveCheckStarted = true;
    // 不再做 30 分钟节流：预约通常只有一两部，每次打开查一次，
    // 才能保证「没播放 → 下次打开继续提醒」。
    setTimeout(() => {
      checkReservedSeasons().then((hits) => {
        // 检查会更新每条预约的 online/nextTitle/nextNum（与全季接口一致）。
        // 若此刻正停在「我的」页，重渲染一次让列表显示「已上线 · 点开直接看」，
        // 而不是停留在打开页面时的旧状态。
        if (home.view === 'mine') renderMine();
        showSeasonNotify(hits);
      }).catch(() => { /* 接口抖动不影响页面 */ });
    }, 1500);
  }

  /* ---------------- 清晰度 ---------------- */
  function updateQualityMenu() {
    const menu = $('qualityMenu');
    menu.innerHTML = '';
    QUALITIES.forEach((q) => {
      const needHevc = q !== '360p';
      const disabled = false;
      const b = el('button', q === play.quality ? 'on' : '');
      b.style.opacity = disabled ? '.42' : '1';
      const tag = disabled ? '不支持' : (q === '360p' ? 'H.264' : (q === '1080p' ? '最高' : 'HEVC'));
      b.innerHTML = `<span>${Q_LABEL[q]}</span><span class="tag">${tag}</span>`;
      b.addEventListener('click', () => {
        if (disabled) { toast('当前浏览器不支持 HEVC 解码，请用 360P'); return; }
        switchQuality(q);
      });
      menu.appendChild(b);
    });
    menu.hidden = true;
  }

  function switchQuality(q) {
    if (q === play.quality) { $('qualityMenu').hidden = true; return; }
    const t = video.currentTime;
    const paused = video.paused;
    play.quality = q;
    store.set('mr.quality', q);
    $('qualityBtn').textContent = q.replace('p', 'P');
    const ep = currentEp();
    if (ep) {
      showHint(`正在切换 ${q.toUpperCase()}，首次切换需服务端解密`);
      loadSource(ep.vid, q, t, true);
      if (!paused) dynOn(video, 'playing', () => video.play().catch(() => {}), { once: true });
    }
    $('qualityMenu').hidden = true;
    toast('已切换到 ' + Q_LABEL[q]);
  }

  /* ---------------- 工具面板：定时停止 / 画面模式 / 旋转 / 倍速 ---------------- */
  const RATES = [0.75, 1, 1.25, 1.5, 2, 3];
  const speedLabel = (n) => (n === 1 ? '1.0×' : String(n) + '×');

  function setSpeed(n) {
    const v = Number(n);
    if (RATES.indexOf(v) < 0) return;
    play.speed = v;
    // 长按三倍速期间不要覆盖当前播放速率，松手时 endHold 会回到新的 play.speed
    if (!play.holdActive) video.playbackRate = v;
    store.set('mr.speed', v);
    renderToolsMenu();
    toast('倍速 ' + speedLabel(v));
  }

  const ASPECTS = [
    { id: 'contain', label: '适应' },
    { id: 'cover', label: '填充' },
    { id: 'fill', label: '拉伸' },
    { id: 'none', label: '原始' }
  ];
  const ROTATES = [0, 90, 180, 270];
  const SLEEPS = [
    { min: 0, label: '关' }, { min: 15, label: '15分' }, { min: 30, label: '30分' },
    { min: 45, label: '45分' }, { min: 60, label: '60分' }, { min: 90, label: '90分' }
  ];

  /** 读回上次的画面设置。 */
  function loadView() {
    const v = store.get('mr.view', null);
    if (v && typeof v === 'object') {
      if (ASPECTS.some((a) => a.id === v.aspect)) play.view.aspect = v.aspect;
      const r = Number(v.rotate);
      if (ROTATES.indexOf(r) >= 0) play.view.rotate = r;
    }
  }

  /** 应用画面模式与旋转。旋转 90/270 时宽高互换，靠绝对定位 + margin:auto 保持居中。 */
  function applyView() {
    const rot = play.view.rotate || 0;
    video.style.objectFit = play.view.aspect || 'contain';
    if (!rot) {
      video.style.width = '';
      video.style.height = '';
      video.style.transform = '';
      return;
    }
    // 用 offsetWidth/offsetHeight（布局尺寸），不用 getBoundingClientRect：
    // 后者返回的是「变换后」的包围盒，一旦 .player 上有 transform（伪全屏、
    // 或将来再加的任何变换），宽高会被对调，拿它算 90/270 的 swap 就反了，
    // 画面被拉扁或裁掉。offsetWidth/offsetHeight 不受 transform 影响。
    const bw = player.offsetWidth;
    const bh = player.offsetHeight;
    // 播放器还没显示（尺寸为 0）时不量，等 playEpisode 里再算一次
    if (!bw || !bh) return;
    const swap = rot === 90 || rot === 270;
    video.style.width = swap ? bh + 'px' : '';
    video.style.height = swap ? bw + 'px' : '';
    video.style.transform = 'rotate(' + rot + 'deg)';
  }

  function setView(patch) {
    Object.assign(play.view, patch);
    store.set('mr.view', play.view);
    applyView();
    renderToolsMenu();
  }

  /* 定时停止：到点暂停并保存进度（不关播放器，方便回来接着看） */
  function sleepLeftMs() { return play.sleepAt ? Math.max(0, play.sleepAt - Date.now()) : 0; }

  function updateSleepBadge() {
    const badge = $('sleepBadge');
    const left = sleepLeftMs();
    if (!left) { badge.hidden = true; return; }
    const sec = Math.ceil(left / 1000);
    badge.hidden = false;
    badge.textContent = '定时 ' + String(Math.floor(sec / 60)).padStart(2, '0')
      + ':' + String(sec % 60).padStart(2, '0');
  }

  function setSleep(min) {
    if (play.sleepTimer) { clearInterval(play.sleepTimer); play.sleepTimer = 0; }
    play.sleepAt = min > 0 ? Date.now() + min * 60000 : 0;
    if (play.sleepAt) {
      play.sleepTimer = setInterval(() => {
        updateSleepBadge();
        if (sleepLeftMs() > 0) return;
        clearInterval(play.sleepTimer);
        play.sleepTimer = 0;
        play.sleepAt = 0;
        updateSleepBadge();
        video.pause();
        saveProgress();
        renderToolsMenu();
        toast('定时停止：已暂停播放');
      }, 1000);
    }
    updateSleepBadge();
    renderToolsMenu();
    if (min > 0) toast(min + ' 分钟后自动暂停');
  }

  /** 工具面板：定时 / 画面 / 旋转 三组分段按钮。 */
  function renderToolsMenu() {
    const menu = $('toolsMenu');
    menu.innerHTML = '';
    const group = (title, items, current, onPick) => {
      menu.appendChild(el('div', 'group-title', title));
      const row = el('div', 'row');
      items.forEach((it) => {
        const b = el('button', String(it.value) === String(current) ? 'on' : '', it.label);
        b.addEventListener('click', (ev) => { ev.stopPropagation(); onPick(it.value); });
        row.appendChild(b);
      });
      menu.appendChild(row);
    };
    // 计时中不精确等于某个选项，用剩余分钟数就近高亮
    const sleepCur = play.sleepAt ? Math.ceil(sleepLeftMs() / 60000) : 0;
    group('定时停止', SLEEPS.map((s) => ({ value: s.min, label: s.label })),
      sleepCur, (v) => setSleep(Number(v)));
    group('画面', ASPECTS.map((a) => ({ value: a.id, label: a.label })),
      play.view.aspect, (v) => setView({ aspect: v }));
    group('旋转', ROTATES.map((r) => ({ value: r, label: r + '°' })),
      play.view.rotate, (v) => setView({ rotate: Number(v) }));
    group('跨季连播', [{ value: 'off', label: '关' }, { value: 'on', label: '开' }],
      play.crossSeason ? 'on' : 'off', (v) => setCrossSeason(v === 'on'));
    group('倍速', RATES.map((r) => ({ value: r, label: speedLabel(r) })),
      play.speed, (v) => setSpeed(v));
    group('弹幕字号', [{ value: 's', label: '小' }, { value: 'm', label: '中' }, { value: 'l', label: '大' }],
      dm.size, (v) => setDmSize(v));
    group('弹幕行数', DM_ROWS_OPTIONS.map((n) => ({ value: n, label: n + ' 行' })),
      dm.rows, (v) => setDmRows(v));
    group('弹幕速度', [{ value: 'fast', label: '快' }, { value: 'medium', label: '中' }, { value: 'slow', label: '慢' }],
      dm.speed, (v) => setDmSpeed(v));
    // 透明度：滑轨（拖动实时生效，松手才 toast + 重建，避免打断拖动）
    menu.appendChild(el('div', 'group-title', '弹幕透明度'));
    const opRow = el('div', 'row tools-opacity');
    const opRng = el('input');
    opRng.type = 'range'; opRng.min = '10'; opRng.max = '100'; opRng.step = '5';
    opRng.value = String(Math.round(dm.opacity * 100));
    const opVal = el('span', 'val', Math.round(dm.opacity * 100) + '%');
    opRng.addEventListener('input', () => {
      opVal.textContent = opRng.value + '%';
      setDmOpacityLive(Number(opRng.value) / 100);
    });
    opRng.addEventListener('change', () => setDmOpacity(Number(opRng.value) / 100));
    opRow.appendChild(opRng); opRow.appendChild(opVal);
    menu.appendChild(opRow);
    // iOS 上两种全屏各有取舍，给用户自己选；非 iOS 设备不显示这一组。
    if (isIOSDevice()) {
      group('iOS 全屏方式', [
        { value: 'auto', label: '自动' },
        { value: 'web', label: '网页' },
        { value: 'native', label: '原生' },
      ], store.get('mr.fsMode', 'auto'), (v) => setFsMode(v));
      const tips = {
        auto: isStandalone()
          ? '当前在主屏幕模式：自动用网页全屏，是真全屏且弹幕正常。'
          : '当前在浏览器内：自动用原生全屏，真全屏但没有弹幕。'
            + '想要「真全屏 + 弹幕」，请 Safari 分享 → 添加到主屏幕后再打开。',
        web: '网页全屏：DOM 完整，弹幕和下一集提示都在。'
          + (isStandalone() ? '主屏幕模式下这就是真全屏。'
            : '浏览器内会留着地址栏和工具栏。'),
        native: '原生全屏：iOS 系统接管，真全屏、自动转横屏，但没有弹幕。',
      };
      menu.appendChild(el('div', 'hint', tips[store.get('mr.fsMode', 'auto')] || tips.auto));
    }
    menu.appendChild(el('div', 'hint', '底栏图标：弹幕 / 上一集 / 下一集 / 选集 / 全屏 / 工具。'
      + '锁定后控件隐藏、点画面不再暂停；右侧中部可解锁。'));
  }

  /** 切换 iOS 全屏方式。若当前正处在网页伪全屏里，先退出再让新设置生效，
   *  否则用户会以为「切了没反应」。 */
  function setFsMode(v) {
    store.set('mr.fsMode', v);
    if (player.classList.contains('ios-fs') && v !== 'web') exitIosFs();
    renderToolsMenu();
    toast(v === 'auto' ? '已交给系统自动选择' : (v === 'web' ? '网页全屏' : '原生全屏'), 1400);
  }

  /** 跨季连播：本季最后一集放完，自动接下一季第 1 集。 */
  function setCrossSeason(on) {
    play.crossSeason = !!on;
    store.set('mr.crossSeason', play.crossSeason);
    renderToolsMenu();
    toast(play.crossSeason ? '本季看完会自动接下一季' : '已关闭跨季连播');
  }

  /** 锁定状态下临时露出解锁条：平时不挡画面，点一下才出现，2.6s 后自动淡出。 */
  function flashUnlock() {
    if (!play.locked) return;
    player.classList.add('lock-hint');
    clearTimeout(play.hintTimer);
    play.hintTimer = setTimeout(() => {
      if (play.locked) player.classList.remove('lock-hint');
    }, 2600);
  }

  /** 锁定 / 解锁控件（防误触）。 */
  function setLocked(on) {
    play.locked = !!on;
    player.classList.toggle('locked', play.locked);
    $('lockBar').hidden = !play.locked;
    clearTimeout(play.hintTimer);
    if (play.locked) {
      player.classList.remove('idle');
      $('toolsMenu').hidden = true;
      $('qualityMenu').hidden = true;
      $('epSheet').hidden = true;
      flashUnlock();          // 刚锁上先提示一下「怎么解锁」，随后自动消失
    } else {
      player.classList.remove('lock-hint');
    }
  }

  /* ---------------- 长按三倍速 ---------------- */
  // 触屏（以及鼠标）按住画面 420ms 起 3× 快进，松手回到原倍速；
  // 锁定状态下同样可用——这是锁定后唯一的操作，不影响防误触。
  const HOLD_MS = 420;
  const HOLD_RATE = 3;

  /** 落在控件/菜单上的按压不算长按（否则拖进度条、点按钮会误触发）。 */
  function isControlTarget(t) {
    return !!(t && t.closest
      && t.closest('button, .seek, .quality-menu, .tools-menu, .ep-sheet, .lock-bar, .player-top, .player-bottom'));
  }

  function startHold(e) {
    if (e && e.button !== undefined && e.button > 0) return;   // 只认主键/单指
    if (isControlTarget(e && e.target)) return;
    if (video.paused) return;
    clearTimeout(play.holdTimer);
    play.holdTimer = setTimeout(() => {
      if (video.paused) return;
      play.holdActive = true;
      play.holdFired = true;
      video.playbackRate = HOLD_RATE;
      $('speedHoldBadge').hidden = false;
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (ignore) { /* 忽略 */ } }
    }, HOLD_MS);
  }

  function endHold() {
    clearTimeout(play.holdTimer);
    if (!play.holdActive) return;
    play.holdActive = false;
    video.playbackRate = play.speed;
    $('speedHoldBadge').hidden = true;
  }

  player.addEventListener('pointerdown', (e) => {
    play.holdFired = false;      // 新手势：重置长按标记
    if (play.locked) flashUnlock();
    startHold(e);
  });
  window.addEventListener('pointerup', endHold);
  window.addEventListener('pointercancel', endHold);
  player.addEventListener('pointerleave', endHold);
  window.addEventListener('blur', endHold);

  /* ---------------- 弹幕 ---------------- */
  // 官方时间轴弹幕：进入某集时向 /danmaku 拉一次（服务端做签名+分页+缓存），
  // 前端只按 currentTime 投放。拿不到时提示「接口不可用」，绝不说成「本集没弹幕」。
  const DM_SIZES = { s: 14, m: 17, l: 21 };
  const DM_TOP = 48;          // 第一条轨道下移，避开顶栏标题与清晰度

  // 官方弹幕把表情写成 [赞] [比心] 这类占位符，客户端自己换图。我们拿不到那套
  // 图片资源，改用 Twemoji 的扁平彩色表情（已下载到 assets/emoji/，本地加载、
  // 不依赖外网，各平台字形一致）。表里没有的 token 保持原样（显示成 [xxx]）。
  const DM_EMOJI = {
    // 点赞/应援
    赞: '👍', 点赞: '👍', 强: '👍', 棒: '👍', 牛: '👍', 给力: '👍',
    鼓掌: '👏', 撒花: '👏', 送花: '💐', 花: '💐', 玫瑰: '🌹',
    比心: '❤️', 爱心: '❤️', 心: '❤️', 送心: '❤️', 两颗心: '💕',
    // 笑/开心
    爽: '😆', 大笑: '😄', 笑: '😄', 笑哭: '😂', 呲牙: '😁', 偷笑: '🤭',
    奸笑: '😏', 调皮: '😜', 坏笑: '😏', 开心: '😄', 兴奋: '🤩',
    // 爱慕/害羞
    爱慕: '😍', 色: '😍', 花痴: '😍', 亲亲: '😘', 亲: '😘',
    害羞: '😊', 微笑: '🙂', 可爱: '🥰', 抱抱: '🤗', 求抱抱: '🥺',
    // 哭/难过
    哭: '😭', 大哭: '😭', 泪奔: '😭', 流泪: '😢', 委屈: '🥺', 难过: '😔',
    崩溃: '😩', 抓狂: '😫', 快哭了: '🥺', 没看够: '🥹',
    // 其他情绪
    捂脸: '🤦', 汗: '😅', 尴尬: '😅', 尬笑: '😬', 饱了: '😌', 无语: '😑',
    白眼: '🙄', 鄙视: '😒',
    晕: '😵', 困: '😴', 生病: '🤒', 吓: '😱', 怒: '😠', 生气: '😠',
    震惊: '😲', 惊呆: '😮', 恐惧: '😨', 撇嘴: '😕', 思考: '🤔', 什么: '🤨',
    注意: '⚠️', 飞吻: '😘',
    酷: '😎', 机智: '🤓', 馋: '😋', 舔屏: '😋', 嘘: '🤫',
    // 动作/道具
    打脸: '🖐', 重拳出击: '👊', 顶帖: '🔝', 吃瓜: '🍉', 耶: '✌️', ok: '👌', OK: '👌', 握手: '🤝',
    祈祷: '🙏', 加油: '💪', 干杯: '🍻', 啤酒: '🍺', 咖啡: '☕', 蛋糕: '🎂',
    红包: '🧧', 礼物: '🎁', 音乐: '🎵', 火: '🔥', 星星: '⭐', 皇冠: '👑',
    钻石: '💎', 太阳: '☀️', 月亮: '🌙',
    // 提示/强调
    灵机一动: '💡', 灵光一闪: '✨', 疑问: '❓', 问号: '❓', 666: '🎉', 庆祝: '🎉'
  };
  const DM_TOKEN = /\[([^[\]]{1,8})\]/g;
  // 主用 Fluent Emoji 3D（assets/emoji3d），缺失时退回 Twemoji（assets/emoji）。
  const DM_EMOJI_3D = 'assets/emoji3d/';
  const DM_EMOJI_TW = 'assets/emoji/';

  /** emoji 字符 → Twemoji 文件名（去掉 FE0F，码点用 - 连接）。 */
  function dmEmojiFile(char) {
    const out = [];
    for (const ch of char) {
      const cp = ch.codePointAt(0);
      if (cp === 0xFE0F) continue;
      out.push(cp.toString(16));
    }
    return out.join('-');
  }

  /** 把 [xxx] 占位符换成表情图片，其余原样输出（用 DOM 节点，不拼 innerHTML）。 */
  function renderDmText(box, text) {
    box.textContent = '';
    let last = 0;
    DM_TOKEN.lastIndex = 0;
    let m = DM_TOKEN.exec(text);
    while (m !== null) {
      if (m.index > last) box.appendChild(document.createTextNode(text.slice(last, m.index)));
      const emoji = DM_EMOJI[m[1]];
      if (emoji) {
        const file = dmEmojiFile(emoji) + '.svg';
        const img = document.createElement('img');
        img.className = 'dm-emoji';
        img.alt = emoji;
        img.decoding = 'async';
        img.src = DM_EMOJI_3D + file;
        // 图片缺失时先退回 Twemoji，再退回系统 emoji 字符，不让它变成破图标
        img.onerror = () => {
          if (img.dataset.fallback !== 'tw') {
            img.dataset.fallback = 'tw';
            img.src = DM_EMOJI_TW + file;
            return;
          }
          const span = document.createElement('span');
          span.className = 'dm-emoji-text';
          span.textContent = emoji;
          img.replaceWith(span);
        };
        box.appendChild(img);
      } else {
        box.appendChild(document.createTextNode(m[0]));
      }
      last = m.index + m[0].length;
      m = DM_TOKEN.exec(text);
    }
    if (last < text.length) box.appendChild(document.createTextNode(text.slice(last)));
  }
  // 弹幕滚动速度档位：全屏横穿秒数（越小越快），对齐参考项目 快/中/慢 三档
  const DM_SPEED_MS = { fast: 6, medium: 8, slow: 12 };
  const DM_ROWS_OPTIONS = [1, 3, 5];
  const dm = {
    on: store.get('mr.dm', true) !== false,
    size: store.get('mr.dmSize', 'm'),
    opacity: (() => {
      const v = Number(store.get('mr.dmOpacity', 0.9));
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.9;
    })(),
    // 同时显示行数与滚动速度（设置页可调，播放器实时生效）
    rows: (() => {
      const n = Number(store.get('mr.dmRows', 3));
      return DM_ROWS_OPTIONS.includes(n) ? n : 3;
    })(),
    speed: (() => {
      const s = store.get('mr.dmSpeed', 'medium');
      return DM_SPEED_MS[s] ? s : 'medium';
    })(),
    items: [], idx: 0, last: 0, lanes: [], token: 0,
    raf: 0, notice: '',
    // 内存弹幕缓存：随视频预热窗口预取后两集，换集时命中直接用，不必等接口回来。
    // 只留最近 8 集，防止长时间追剧内存上涨。
    cache: new Map(), awaitMeta: false, awaitMetaAt: 0
  };
  const DM_CACHE_MAX = 8;

  const dmFontPx = () => DM_SIZES[dm.size] || DM_SIZES.m;

  /**
   * 新集元数据就绪：把时间轴对齐到新集的起点，恢复投放。
   * 关键：不清屏。上一集尾部的弹幕让它们在 DOM 里自然飞完，
   * 新弹幕从新时间点接上，换集不会「黑一下」。
   */
  function dmAlign() {
    dm.awaitMeta = false;
    const t = video.currentTime || 0;
    dm.idx = dmSeekIndex(t);
    dm.last = t;
  }

  function dmClear() {
    const layer = $('dmLayer');
    if (layer) layer.innerHTML = '';
    dm.lanes = [];
  }

  /** 二分找第一个 time >= t 的下标（跳转后重新定位）。 */
  function dmSeekIndex(t) {
    let lo = 0;
    let hi = dm.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dm.items[mid].time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * 弹幕离屏移除：绑定动画 finished，暂停播放时动画 pause，finished 不会完成，
   * 弹幕就会真正定格在画面上（setTimeout 是墙钟，暂停时仍会把弹幕移除掉）。
   * 拿不到动画才退回 setTimeout。
   */
  function dmArmRemoval(node, fallbackMs) {
    requestAnimationFrame(() => {
      const anims = node.getAnimations ? node.getAnimations() : [];
      if (anims.length && anims[0].finished) {
        anims[0].finished.then(() => node.remove()).catch(() => {});
        if (video.paused) anims.forEach((a) => { try { a.pause(); } catch (_) {} });
      } else {
        setTimeout(() => node.remove(), fallbackMs);
      }
    });
  }

  /** 视频暂停/恢复时，冻结/继续画面上所有在飞的弹幕动画。 */
  function dmFreeze(freeze) {
    const layer = $('dmLayer');
    if (!layer) return;
    for (const node of layer.children) {
      const anims = node.getAnimations ? node.getAnimations() : [];
      for (const a of anims) {
        try { if (freeze) a.pause(); else a.play(); } catch (_) {}
      }
    }
  }

  function dmEmit(item) {
    const layer = $('dmLayer');
    if (!layer || !layer.clientWidth) return;
    const now = performance.now();
    const el2 = document.createElement('span');
    renderDmText(el2, item.text);
    el2.style.color = item.color || '#FFFFFF';
    el2.style.fontSize = dmFontPx() + 'px';
    el2.style.opacity = String(dm.opacity);

    if (item.mode === 'top' || item.mode === 'bottom') {
      el2.className = 'dm-item dm-fixed';
      el2.style.top = item.mode === 'top' ? '10%' : '';
      if (item.mode === 'bottom') el2.style.bottom = '18%';
      layer.appendChild(el2);
      dmArmRemoval(el2, 4400);
      return;
    }

    el2.className = 'dm-item';
    const h = dmFontPx() + 10;
    // 用户设定行数优先；同时不超过上半屏可容纳的轨道数（别挡字幕和底部控件）
    const cap = Math.max(1, Math.min(6, Math.floor((layer.clientHeight * 0.45) / h)));
    const lanes = Math.min(dm.rows, cap);
    if (dm.lanes.length !== lanes) dm.lanes = new Array(lanes).fill(0);

    let lane = -1;
    for (let i = 0; i < lanes; i++) {
      if (dm.lanes[i] <= now) { lane = i; break; }
    }
    if (lane < 0) return;          // 轨道占满就丢弃，宁可少一条也不重叠

    el2.style.top = (DM_TOP + lane * h) + 'px';
    layer.appendChild(el2);
    const w = el2.offsetWidth || item.text.length * dmFontPx();
    const crossSec = DM_SPEED_MS[dm.speed] || DM_SPEED_MS.medium;
    const speed = Math.max(80, layer.clientWidth / crossSec);   // px/s，按设定档位横穿一屏
    const dur = (layer.clientWidth + w + 24) / speed;
    dm.lanes[lane] = now + ((w + 24) / speed) * 1000;

    el2.style.transform = 'translateX(' + layer.clientWidth + 'px)';
    requestAnimationFrame(() => {
      el2.style.transition = 'transform ' + dur.toFixed(2) + 's linear';
      el2.style.transform = 'translateX(' + (-w - 24) + 'px)';
    });
    dmArmRemoval(el2, dur * 1000 + 200);
  }

  function dmTick() {
    dm.raf = requestAnimationFrame(dmTick);
    if (!dm.on || player.hidden || !dm.items.length) return;
    const t = video.currentTime;
    if (dm.awaitMeta) {
      // 换集后 video 还没切源：currentTime 仍是上一集的旧值。
      // 此帧先不投放，也不清屏——等 loadedmetadata 里 dmAlign() 把时间轴对齐到新集。
      // 上一集最后的弹幕继续飘完，视觉上连贯。
      if (Date.now() - dm.awaitMetaAt < 15000) return;
      dm.awaitMeta = false;          // 兜底：元数据始终不来也不能卡死弹幕
      dm.idx = dmSeekIndex(t);
    } else if (t < dm.last - 1 || t > dm.last + 2.5) {
      // 同一集内用户主动拖进度条/回退（或标签页挂起后回来）才清屏
      dmClear();
      dm.idx = dmSeekIndex(t);
    }
    if (!video.paused) {
      while (dm.idx < dm.items.length && dm.items[dm.idx].time <= t) {
        dmEmit(dm.items[dm.idx]);
        dm.idx += 1;
      }
    }
    dm.last = t;
  }

  /** 弹幕内存缓存：把结果按 vid 存起来，换集命中即秒切。 */
  function dmCachePut(vid, items, notice) {
    dm.cache.delete(vid);
    dm.cache.set(vid, { items, notice: notice || '' });
    while (dm.cache.size > DM_CACHE_MAX) dm.cache.delete(dm.cache.keys().next().value);
  }

  /** 预取后续几集弹幕：只写内存缓存，不碰当前正在显示的 dm.items，保证当前集连贯。 */
  async function prefetchDanmaku(vids) {
    if (!dm.on || !detail.seriesId) return;
    for (const vid of vids || []) {
      if (!vid || dm.cache.has(vid)) continue;
      try {
        const r = await api('/danmaku', { series_id: detail.seriesId, vid, limit: 1200 });
        if (!r || r.success !== true || !Array.isArray(r.items)) continue;
        dmCachePut(vid, r.items, r.notice);
      } catch (e) {
        // 预取失败不影响播放：真点开那一集时 loadDanmaku 会重新拉
      }
    }
  }

  /**
   * 进入某集时切换弹幕。
   * 连贯性：换集不清屏——已在屏幕上的弹幕让它们自然飞完（约 8 秒），
   * 新集的弹幕从当前时间点继续投。只有用户主动拖进度条才 dmClear。
   * 缓存命中时用内存里的 items，不等接口；未命中才异步拉，拉到后再对齐时间轴。
   */
  async function loadDanmaku(vid) {
    dm.token += 1;
    const token = dm.token;
    dm.notice = '';
    // 换集：先冻住投放，等新集 loadedmetadata 时把时间轴对齐（见 dmAlign）；
    // 期间上一集的弹幕继续自然飞完，不清屏。
    dm.awaitMeta = true;
    dm.awaitMetaAt = Date.now();
    if (!dm.on || !vid || !detail.seriesId) return;

    const hit = dm.cache.get(vid);
    if (hit) {
      dm.items = hit.items;
      dm.notice = hit.notice;
      return;                    // 命中缓存：零等待、零清屏
    }

    // 未命中：先保留上一集还在飞的弹幕，接口回来后再换数据源
    try {
      const r = await api('/danmaku', { series_id: detail.seriesId, vid, limit: 1200 });
      if (token !== dm.token) return;
      if (!r || r.success !== true) {
        dm.notice = (r && (r.error || r.notice)) || '弹幕接口不可用';
        toast(dm.notice, 2800);
        return;
      }
      const items = Array.isArray(r.items) ? r.items : [];
      dmCachePut(vid, items, r.notice);
      dm.items = items;
      if (r.notice) dm.notice = r.notice;
      if (!dm.items.length && !dm.awaitMeta) toast(r.notice || '本集暂无弹幕');
    } catch (e) {
      if (token === dm.token) dm.notice = '弹幕加载失败';
    }
  }

  function updateDmBtn() {
    const b = $('dmBtn');
    if (!b) return;
    b.classList.toggle('is-off', !dm.on);
    b.title = dm.on ? '弹幕：开（点击关闭）' : '弹幕：关（点击开启）';
  }

  function setDanmaku(on) {
    dm.on = !!on;
    store.set('mr.dm', dm.on);
    updateDmBtn();
    if (!dm.on) { dmClear(); dm.items = []; }
    else if (!player.hidden && currentEp()) loadDanmaku(currentEp().vid);
    renderToolsMenu();
    toast(dm.on ? '弹幕已开启' : '弹幕已关闭');
  }

  function setDmSize(size) {
    dm.size = DM_SIZES[size] ? size : 'm';
    store.set('mr.dmSize', dm.size);
    renderToolsMenu();
    toast('弹幕字号：' + ({ s: '小', m: '中', l: '大' }[dm.size]));
  }

  /** 拖动透明度滑轨时实时生效：不重建菜单（否则会打断拖动），只改状态+已上屏弹幕。 */
  function setDmOpacityLive(value) {
    const v = Number(value);
    dm.opacity = Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.9;
    store.set('mr.dmOpacity', dm.opacity);
    const layer = $('dmLayer');
    if (layer) for (const n of layer.children) n.style.opacity = String(dm.opacity);
  }

  function setDmOpacity(value) {
    setDmOpacityLive(value);
    renderToolsMenu();
    toast('弹幕透明度：' + Math.round(dm.opacity * 100) + '%');
  }

  function setDmRows(value) {
    const n = Number(value);
    dm.rows = DM_ROWS_OPTIONS.includes(n) ? n : 3;
    dm.lanes = [];                       // 行数变了，重建轨道避免旧状态串位
    store.set('mr.dmRows', dm.rows);
    renderToolsMenu();
    toast('弹幕行数：' + dm.rows + ' 行');
  }

  function setDmSpeed(value) {
    dm.speed = DM_SPEED_MS[value] ? value : 'medium';
    store.set('mr.dmSpeed', dm.speed);
    renderToolsMenu();
    toast('弹幕速度：' + ({ fast: '快', medium: '中', slow: '慢' }[dm.speed]));
  }

  requestAnimationFrame(dmTick);

  /* ---------------- 播放器交互 ---------------- */
  function showControls() {
    if (play.locked) return;   // 锁定时不呼出控制栏，也不启动 idle 计时
    player.classList.remove('idle');
    clearTimeout(play.idleTimer);
    play.idleTimer = setTimeout(() => {
      if (!video.paused) {
        player.classList.add('idle');
        closePanels();       // 控制栏都藏了，面板也别单独留着
      }
    }, 2600);
  }

  // 常驻事件同时挂在两个 <video> 上；e.target 不是当前激活元素的事件一律丢弃。
  // 这样换集时交换 video/videoBack 引用即可，不必重新解绑、重绑 8 类事件。
  const isActive = (e) => e.target === video;
  function onVideoTimeUpdate(e) {
    if (!isActive(e) || play.seekDragging) return;
    const d = video.duration || 0;
    const pct = d ? (video.currentTime / d) * 100 : 0;
    $('seekPlayed').style.width = pct + '%';
    $('seekKnob').style.left = pct + '%';
    $('timeLabel').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
  }
  function onVideoProgress(e) {
    if (!isActive(e)) return;
    const d = video.duration || 0;
    if (!d || !video.buffered.length) return;
    $('seekBuffer').style.width = ((video.buffered.end(video.buffered.length - 1) / d) * 100) + '%';
  }
  function onVideoPlay(e) {
    if (!isActive(e)) return;
    $('bigPlay').classList.add('hide'); showControls();
    dmFreeze(false);   // 恢复播放：画面上冻住的弹幕继续飞
    preloadNextEpisode();   // 当前集开播后才预载下一集，不抢取址队列
  }
  function onVideoPause(e) {
    if (!isActive(e)) return;
    $('bigPlay').classList.remove('hide'); player.classList.remove('idle'); saveProgress();
    dmFreeze(true);    // 暂停播放：弹幕动画一起冻结，不再滚
  }
  function onVideoEnded(e) {
    if (!isActive(e)) return;
    saveProgress(true);    // ended 时 currentTime 已到末尾，forced 存最后一帧位置
    nextEpisode(true);
  }
  function onVideoClick(e) {
    if (!isActive(e)) return;
    // 刚才只是「点外面收面板」，不要顺带暂停
    if (play.panelSwallow) { play.panelSwallow = false; return; }
    // 长按三倍速结束后浏览器还会补一个 click，这里吞掉，否则会顺带暂停
    if (play.holdFired) { play.holdFired = false; return; }
    if (play.locked) { flashUnlock(); return; }   // 锁定：点画面不暂停，只露出解锁条
    if (video.paused) video.play().catch(() => {});
    else { video.pause(); }
    showControls();
  }
  /* 备用元素静音守卫：它只该在后台「静音解码」，任何时候开始有声播放都说明
     状态串了（iOS / 微信内置上 pause() 有延迟、延后的 play() 会迟到生效）。
     一旦发现非当前元素在出声，立刻掐掉，宁可少一次预载也不要两个声音。 */
  function onBackPlayGuard(e) {
    const t = e.target;
    if (t === video) return;   // 当前集，正常播
    if (t.muted) return;       // 静音踢帧，允许
    t.muted = true;
    t.pause();
  }
  for (const el of [video, videoBack]) {
    el.addEventListener('timeupdate', onVideoTimeUpdate);
    el.addEventListener('progress', onVideoProgress);
    el.addEventListener('play', onVideoPlay);
    el.addEventListener('play', onBackPlayGuard);
    el.addEventListener('pause', onVideoPause);
    el.addEventListener('ended', onVideoEnded);
    el.addEventListener('click', onVideoClick);
  }

  $('bigPlay').addEventListener('click', () => video.play().catch(() => {}));
  player.addEventListener('mousemove', showControls);
  player.addEventListener('touchstart', showControls, { passive: true });

  const seek = $('seek');
  function seekTo(clientX) {
    const rect = seek.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const d = video.duration || 0;
    if (d) {
      video.currentTime = ratio * d;
      $('seekPlayed').style.width = ratio * 100 + '%';
      $('seekKnob').style.left = ratio * 100 + '%';
    }
  }
  seek.addEventListener('pointerdown', (e) => { play.seekDragging = true; seek.setPointerCapture(e.pointerId); seekTo(e.clientX); });
  seek.addEventListener('pointermove', (e) => { if (play.seekDragging) seekTo(e.clientX); });
  seek.addEventListener('pointerup', (e) => { play.seekDragging = false; seekTo(e.clientX); saveProgress(); });

  /* 播放器内选集面板：与详情页一致，每 50 集分卷，默认定位到正在播的集 */
  let epSheetPage = 0;
  function renderEpSheet() {
    const grid = $('epSheetGrid');
    if (!grid) return;
    grid.innerHTML = '';
    const eps = detail.episodes || [];
    if (!eps.length) return;
    const pages = $('epSheetPages');
    const pageCount = Math.ceil(eps.length / EP_PAGE_SIZE);
    if (pageCount > 1) {
      // 首次打开定位到当前播放集所在分卷；之后沿用用户选的分卷
      if (grid.dataset.init !== '1') {
        epSheetPage = Math.min(pageCount - 1, Math.floor((play.index - 1) / EP_PAGE_SIZE));
        grid.dataset.init = '1';
      }
      if (epSheetPage >= pageCount) epSheetPage = 0;
      pages.hidden = false;
      pages.innerHTML = '';
      for (let p = 0; p < pageCount; p++) {
        const from = p * EP_PAGE_SIZE + 1;
        const to = Math.min((p + 1) * EP_PAGE_SIZE, eps.length);
        const tab = el('button', 'ep-page' + (p === epSheetPage ? ' on' : ''), `第${from}-${to}集`);
        tab.addEventListener('click', () => { epSheetPage = p; renderEpSheet(); });
        pages.appendChild(tab);
      }
    } else {
      pages.hidden = true;
    }
    const from = epSheetPage * EP_PAGE_SIZE;
    eps.slice(from, from + EP_PAGE_SIZE).forEach((ep) => {
      const b = el('button', 'ep' + (ep.index === play.index ? ' playing' : ''), String(ep.index));
      b.addEventListener('click', () => {
        $('epSheet').hidden = true;
        playEpisode(ep.index);
      });
      grid.appendChild(b);
    });
    $('epSheetTitle').textContent = `选集（共 ${eps.length} 集）`;
    if (pageCount > 1) $('epSheetTitle').textContent += ` · 第${epSheetPage + 1}/${pageCount}页`;
    const cur = grid.querySelector('.ep.playing');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'center' });
  }

  /* 播放器浮层（工具 / 清晰度 / 选集）统一收放：
     点面板外面、点画面、控制栏自动隐藏、或放着不动 8 秒，都会自己收起，
     不需要再点一次按钮。 */
  const PANELS = ['toolsMenu', 'qualityMenu', 'epSheet'];
  const PANEL_TOGGLES = '#toolsBtn, #qualityBtn, #epBtn';
  let panelTimer = 0;

  function anyPanelOpen() {
    return PANELS.some((id) => !$(id).hidden);
  }

  function closePanels(except) {
    let closed = false;
    for (const id of PANELS) {
      if (id === except) continue;
      const box = $(id);
      if (!box.hidden) { box.hidden = true; closed = true; }
    }
    if (closed) clearTimeout(panelTimer);
    return closed;
  }

  /** 面板开着时续命：任何操作都从这一刻重新计 8 秒。 */
  function keepPanelAlive() {
    clearTimeout(panelTimer);
    panelTimer = setTimeout(() => { closePanels(); }, 8000);
  }

  $('epBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const sheet = $('epSheet');
    if (sheet.hidden) { renderEpSheet(); sheet.hidden = false; keepPanelAlive(); }
    else sheet.hidden = true;
  });
  $('epSheetClose').addEventListener('click', () => { $('epSheet').hidden = true; });
  $('prevEp').addEventListener('click', () => { if (play.index > 1) playEpisode(play.index - 1); else toast('已经是第一集'); });
  $('nextEp').addEventListener('click', () => nextEpisode(false));
  $('qualityBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('qualityMenu');
    m.hidden = !m.hidden;
    if (!m.hidden) { closePanels('qualityMenu'); keepPanelAlive(); }
  });
  $('toolsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('toolsMenu');
    renderToolsMenu();
    m.hidden = !m.hidden;
    if (!m.hidden) { closePanels('toolsMenu'); keepPanelAlive(); }
  });
  $('lockBtn').addEventListener('click', (e) => { e.stopPropagation(); setLocked(true); });
  $('unlockBtn').addEventListener('click', (e) => { e.stopPropagation(); setLocked(false); });

  // 点面板外面就收起；点在画面上时顺手吞掉随后的 click，
  // 否则「关面板」会连带把视频暂停（用户只想把面板收起来）。
  document.addEventListener('pointerdown', (e) => {
    if (!anyPanelOpen()) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest(PANEL_TOGGLES) || t.closest('#toolsMenu, #qualityMenu, #epSheet')) {
      keepPanelAlive();      // 在面板里操作不算「离开」，重新计时
      return;
    }
    if (t.closest('#video')) play.panelSwallow = true;
    closePanels();
  }, true);
  // 旋转后宽高依赖容器尺寸：窗口尺寸/全屏变化都要重算
  window.addEventListener('resize', () => { if (!player.hidden) applyView(); });
  function updateFsBtn() {
    const v = $('video');
    // 标准全屏 / iOS 原生 video 全屏 / iOS 伪全屏
    const on = !!(document.fullscreenElement || (v && v.webkitDisplayingFullscreen)
      || player.classList.contains('ios-fs'));
    $('fsBtn').classList.toggle('is-fs', on);
    $('fsBtn').title = on ? '退出全屏' : '全屏';
  }
  const onFsChange = () => {
    updateFsBtn();
    if (!player.hidden) applyView();
    else if (!document.fullscreenElement && !player.classList.contains('ios-fs')) {
      // 全屏已退出但播放器已关：内联旋转样式可能残留，一并清掉，
      // 否则退回上一页再进来画面还卡在横屏
      video.style.width = '';
      video.style.height = '';
      video.style.transform = '';
    }
  };
  document.addEventListener('fullscreenchange', onFsChange);

  /** 绑定 iOS 原生全屏进出事件。
   *
   *  必须能对新元素重复调用：seamless 换集会把 video / videoBack 两个 <video>
   *  的元素身份互换，原来只对初始那个元素绑一次，互换后新元素上没有监听，
   *  全屏进出（包括 iOS 自己把元素踢出全屏）就收不到通知，
   *  fsBtn 状态和 nativeFsWant 都会失真。这里用属性打标记，重复调用不会叠加监听。 */
  function bindNativeFsEvents(el) {
    if (!el || el.__fsBound) return;
    el.__fsBound = true;
    el.addEventListener('webkitbeginfullscreen', onFsChange);
    el.addEventListener('webkitendfullscreen', onFsChange);
    // 用户主动退出全屏（点系统左上角的「完成」）时要清掉 nativeFsWant，
    // 否则下次换集还会自作主张重进全屏。但换集期间我们自己调
    // webkitExitFullscreen 也会触发这个事件，那种情况不能清——
    // 用 nativeFsSwitching 窗口区分。
    el.addEventListener('webkitendfullscreen', () => {
      if (nativeFsSwitching) return;
      nativeFsWant = false;
    });
  }

  function withNativeFsSwitch(fn) {
    nativeFsSwitching = true;
    try { fn(); } finally {
      setTimeout(() => { nativeFsSwitching = false; }, 1200);
    }
  }
  bindNativeFsEvents($('video'));
  bindNativeFsEvents($('videoBack'));
  // iPhone / iPad Safari：标准 Fullscreen API 不可用。
  //
  // 2026-12-15 重要变更：原来这里走 video 的 webkitEnterFullscreen()（原生视频全屏），
  // 它会把 <video> 单独拎进 iOS 系统播放器，整个 DOM 被排除在外——弹幕层 #dmLayer、
  // 下一集提示 #nextSeasonBox、自定义控制栏全部消失，用户看到的就是
  // 「全屏后没有弹幕、也无法自动连播」。
  //
  // 现在改成 CSS 伪全屏：.player 本来就是 position:fixed;inset:0，再加 ios-fs 类
  // 提层级、用 100dvh 处理 iOS 地址栏，DOM 完整保留，弹幕和连播都正常。
  // 代价是浏览器地址栏无法完全隐藏（iOS 不允许），但这远好过丢掉两个核心功能。
  const isIOSDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /** 是否运行在 iOS「添加到主屏幕」的 standalone 模式里。
   *  这个模式下浏览器没有地址栏，伪全屏就是真全屏。 */
  const isStandalone = () => (window.navigator.standalone === true)
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

  /** 进入 iOS 伪全屏（可选方案，见 fsMode 说明）。 */
  function enterIosFs() {
    player.classList.add('ios-fs');
    document.body.classList.add('ios-fs-lock');
    // standalone 模式下没有地址栏可收，也不需要滚动触发；
    // 浏览器内则滚一下尽量把地址栏顶上去。
    // scrollTo 在个别 iOS 版本会抛异常，别让它中断后面的尺寸重算。
    if (!isStandalone()) {
      try { window.scrollTo(0, 1); } catch (e) { /* 忽略 */ }
    }
    updateFsBtn();
    // 伪全屏改了容器尺寸，旋转画面必须按新尺寸重算。
    applyView();
    // 兜底：iOS 上 fixed 定位的元素偶尔要在下一帧再确认一次尺寸。
    requestAnimationFrame(() => { if (player.classList.contains('ios-fs')) applyView(); });
    // Safari 浏览器内首次全屏时提示一次「添加到主屏幕可以真全屏」。
    if (!isStandalone() && store.get('mr.fsTip', '') !== '1') {
      store.set('mr.fsTip', '1');
      setTimeout(() => toast('想全屏无地址栏？Safari 分享 → 添加到主屏幕', 4200), 900);
    }
  }

  /** 退出 iOS 伪全屏。 */
  function exitIosFs() {
    player.classList.remove('ios-fs');
    document.body.classList.remove('ios-fs-lock');
    updateFsBtn();
    applyView();
  }

  /** 调 iOS 原生视频全屏。
   *  这是 iOS 唯一「真全屏」的途径：由系统接管，自动转横屏、自动隐藏状态栏、
   *  没有地址栏和黑边。代价是 <video> 被单独拎进系统播放器，整个 DOM 被排除，
   *  弹幕层和「下一集」提示都不在里面。
   *  自动连播本身仍然生效（ended 事件照常触发 nextEpisode），但换集要改写
   *  video.src + load()，这会让 iOS 自动退出全屏——见 nativeFsResume。 */
  function enterNativeFs(v) {
    if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); return true; } catch (e) { /* 落到返回值 false */ }
    }
    return false;
  }

  /** 原生全屏下换集后要不要自动重进全屏。
   *
   *  原生全屏里自动连播有两个阶段：
   *   1) ended 事件 → nextEpisode(true) 照常触发，这一环没问题；
   *   2) 但新集要 el.src = ... + el.load()，iOS 会把 <video> 踢出系统全屏。
   *  所以「能不能连播」取决于换源后能不能重新进全屏。trySeamless 命中的集
   *  不碰 src，能一路留在全屏里；没命中的就会掉出来。
   *
   *  iOS 只允许在用户手势里调 webkitEnterFullscreen，脚本自动调用会被拒绝，
   *  这是平台限制、绕不过去。所以这里不强求，只在「刚才是原生全屏」时记一个
   *  标记，换集完成后尝试重进一次；成功就继续全屏连播，失败就正常退出——
   *  用户至少看到画面在播，不会卡住。
   */

  /** 换集后调用：如果之前在原生全屏，尝试回到全屏。
   *
   *  iOS 只允许在用户手势里调 webkitEnterFullscreen，脚本自动调用可能被拒。
   *  但实践中「元素此前已因用户手势进过全屏」时成功率明显更高，所以这里
   *  做一次重试阶梯（立即 → 拿到元数据 → 开播后），而不是试一次就放弃。
   *  全部失败才明确告知用户点一下全屏按钮，绝不静默失败。 */
  function nativeFsResume() {
    if (!nativeFsWant) return;
    const v = $('video');
    if (!v) return;
    if (v.webkitDisplayingFullscreen) return;
    if (!detail || !detail.episodes.length) return;

    const tryOnce = () => {
      if (!nativeFsWant) return true;          // 用户已经放弃，停止重试
      if (!v || v !== video) return true;      // 又换集了，交给新一轮
      if (v.webkitDisplayingFullscreen) return true;
      if (enterNativeFs(v)) return true;
      return false;
    };
    // 阶梯：立刻试一次；元数据到了再试；真正开播后再试最后一次。
    setTimeout(tryOnce, 30);
    const onMeta = () => { if (!tryOnce()) setTimeout(tryOnce, 120); };
    if (v.readyState >= 1) onMeta();
    else dynOn(v, 'loadedmetadata', onMeta, { once: true });
    const onPlaying = () => {
      if (tryOnce()) return;
      // 三处都失败：平台确实不让脚本重进全屏，明确告诉用户怎么办。
      if (!nativeFsWant) return;
      nativeFsWant = false;
      toast('已退出全屏，点右下角全屏按钮可继续', 3000);
    };
    dynOn(v, 'playing', onPlaying, { once: true });
  }

  /** iOS 全屏方式，默认 'auto'，按运行环境自动挑最合适的：
   *
   *  - 主屏幕 standalone：没有地址栏、没有工具栏，网页全屏就已经是「真全屏」，
   *    同时 DOM 完整 → 弹幕和自动连播提示都在。这是最优解，优先用它。
   *  - Safari 浏览器内：网页全屏会留着地址栏和底部工具栏（iOS 不允许脚本隐藏），
   *    看起来就像「上下都有问题」。这里用原生全屏才是真的铺满整屏，
   *    代价是 <video> 被系统接管、弹幕看不见（自动连播本身仍在跑）。
   *
   *  也可以手动固定：'native' 一律原生，'web' 一律网页。 */
  const fsMode = () => {
    const fixed = store.get('mr.fsMode', 'auto');
    if (fixed === 'native' || fixed === 'web') return fixed;
    return isStandalone() ? 'web' : 'native';
  };

  $('fsBtn').addEventListener('click', (ev) => {
    // 阻止冒泡：播放器容器上有「点画面暂停」的处理，全屏按钮不该触发它
    ev.stopPropagation();
    const v = $('video');
    if (isIOSDevice()) {
      if (fsMode() === 'web') {
        // 网页伪全屏：DOM 完整，弹幕/连播提示都在，但不是系统级真全屏
        if (player.classList.contains('ios-fs')) {
          exitIosFs();
          toast('已退出全屏', 1200);
        } else {
          enterIosFs();
          if (isStandalone()) toast('已全屏', 1200);
        }
        return;
      }
      // 原生全屏（默认）：真全屏、自动转横屏
      if (v && v.webkitDisplayingFullscreen) {
        nativeFsWant = false;    // 用户主动退出，换集后别再自动重进
        try { v.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
        return;
      }
      if (enterNativeFs(v)) { nativeFsWant = true; return; }
      {
        // 极少数情况下 webkitEnterFullscreen 不可用（如还没拿到元数据），
        // 退回网页全屏，至少不是点了没反应。
        toast('视频还没准备好，先用网页全屏', 1800);
        enterIosFs();
      }
      return;
    }
    // 标准 Fullscreen API（Chrome / Edge / Android / iPadOS 桌面模式）
    if (document.fullscreenElement) {
      const p = document.exitFullscreen();
      if (p && p.catch) p.catch(() => {});
      toast('已退出全屏');
    } else if (player.requestFullscreen) {
      const p = player.requestFullscreen();
      if (p && p.then) {
        p.then(() => toast('已进入全屏'))
         .catch(() => {
           if (v && typeof v.webkitEnterFullscreen === 'function') {
             try { v.webkitEnterFullscreen(); return; } catch (e) { /* 落到提示 */ }
           }
           toast('浏览器拒绝全屏，请再点一次');
         });
      }
    } else if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); } catch (e) { toast('视频还没准备好，稍后再试全屏'); }
    } else {
      toast('当前浏览器不支持全屏');
    }
  });
  $('dmBtn').addEventListener('click', (e) => { e.stopPropagation(); setDanmaku(!dm.on); });
  $('playerBack').addEventListener('click', closePlayer);

  document.addEventListener('keydown', (e) => {
    if (player.hidden) return;
    // 锁定状态只认 Esc（解锁），避免躺着看时压到键盘误操作
    if (play.locked) {
      if (e.key === 'Escape') setLocked(false);
      return;
    }
    if (e.key === 'Escape') closePlayer();
    if (e.code === 'Space') { e.preventDefault(); video.paused ? video.play() : video.pause(); }
    if (e.key === 'ArrowRight') video.currentTime += 5;
    if (e.key === 'ArrowLeft') video.currentTime -= 5;
  });

  /* ---------------- 事件绑定 ---------------- */
  /* 底部导航（手机端，≤960px 显示）的选中态：
     只有 首页(index) / 榜单(hot) / 我的(mine) 有对应项；
     分类页（real/comic/ai/series）没有底部项，都不亮（同参考项目）。 */
  function setTabbarActive(view) {
    const bar = $('tabbar');
    if (!bar) return;
    [...bar.children].forEach((b) => {
      const nav = b.dataset.nav;
      const on = (nav === 'index' && view === 'index')
        || (nav === 'hot' && view === 'hot')
        || (nav === 'mine' && view === 'mine');
      b.classList.toggle('active', on);
    });
  }
  function switchTab(arg) {
    const btn = [...$('tabs').children].find((b) => (b.dataset.arg || '') === arg
      || (arg === 'mine' && b.dataset.view === 'mine'));
    if (btn) [...$('tabs').children].forEach((b) => b.classList.toggle('active', b === btn));
    setTabbarActive(arg);
    if (arg === 'mine') { home.view = 'mine'; resetHome('mine'); return; }
    resetHome(arg);
  }
  $('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    [...$('tabs').children].forEach((b) => b.classList.toggle('active', b === btn));
    setTabbarActive(btn.dataset.view === 'mine' ? 'mine' : btn.dataset.arg);
    if (btn.dataset.view === 'mine') { home.view = 'mine'; resetHome('mine'); return; }
    resetHome(btn.dataset.arg);
  });
  if ($('tabbar')) {
    $('tabbar').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-item');
      if (!btn) return;
      const nav = btn.dataset.nav;
      if (nav === 'search') { openSearch(); return; }
      if (nav === 'index') { switchTab('index'); return; }
      if (nav === 'hot') { switchTab('hot'); return; }
      if (nav === 'mine') { switchTab('mine'); return; }
    });
  }

  $('searchBtn').addEventListener('click', openSearch);
  $('searchBack').addEventListener('click', () => {
    searchPage.hidden = true;
    if (home.view === 'index') document.body.classList.add('hero-bg-view');
  });
  $('searchGo').addEventListener('click', doSearch);
  $('searchInput').addEventListener('input', onSearchInput);
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
    else if (e.key === 'Escape') hideSuggest();
  });
  $('searchInput').addEventListener('blur', () => setTimeout(hideSuggest, 160));
  $('detailBack').addEventListener('click', () => {
    // 从详情页返回时播放器可能还开着，先关掉（会退出系统全屏）
    if (!player.hidden) closePlayer();
    detailPage.hidden = true;
    document.body.style.overflow = '';   // 回到首页，恢复页面滚动
    if (home.view === 'index') document.body.classList.add('hero-bg-view');
    history.replaceState(null, '', location.pathname + location.search);
  });
  $('personBack').addEventListener('click', () => {
    personPage.hidden = true;
    detailPage.hidden = false;
    document.body.style.overflow = 'hidden';
  });
  $('playFirst').addEventListener('click', () => {
    const hist = records.history()[detail.seriesId];
    playEpisode(hist ? hist.index : 1);
  });
  $('introToggle').addEventListener('click', () => {
    const intro = $('detailIntro');
    const open = intro.classList.toggle('open');
    $('introToggle').textContent = open ? '简介 ▴' : '简介 ▾';
  });
  $('favBtn').addEventListener('click', () => {
    const fav = records.favs();
    if (fav[detail.seriesId]) { delete fav[detail.seriesId]; }
    else {
      // 详情还没加载完时 detail.meta 是 null，此刻点收藏会把空标题/空封面写进记录，
      // 「我的收藏」就出现整张空卡片（标题空、封面裂图、"共?集"）。
      // 没拿到标题就先拦住，别写脏数据（2026-12-15 修）。
      const title = detail.meta ? String(detail.meta.title || '').trim() : '';
      if (!title) {
        toast('剧集信息还在加载，稍等一下再收藏');
        return;
      }
      fav[detail.seriesId] = {
        id: detail.seriesId,
        title,
        cover: detail.meta.cover || '',
        eps: detail.episodes.length,
        ts: Date.now()
      };
    }
    records.setFavs(fav);
    syncFavBtn();
    // 「我的」页正在显示时立刻重渲染，否则收藏/取消收藏后列表要刷新页面才变
    if (home.view === 'mine') renderMine();
    if (fav[detail.seriesId]) syncPushKind('favs');            // 收藏：整条上报
    else syncPushDelete('favs', detail.seriesId);              // 取消收藏：墓碑同步删除
  });
  $('reserveBtn').addEventListener('click', async () => {
    // 已检测到下一季：直接跳过去播第 1 集（和看完最后一集的「看下一季」同一行为）
    if (detailNext) {
      const next = detailNext;
      hideNextSeason();
      closePlayer();
      openDetail(next.id, next).then(() => playEpisode(1));
      return;
    }
    // 没有下一季：预约开关
    if (isReserved(detail.seriesId)) {
      cancelReservation(detail.seriesId);
      toast('已取消预约');
    } else {
      const added = await reserveSeason(detail.seriesId, detail.meta);
      toast(added ? '已预约，下一季上线时首页会提醒你' : '预约失败');
    }
    syncReserveBtn();
  });
  $('detailIntro').addEventListener('click', () => $('detailIntro').classList.toggle('open'));

  // 无限滚动
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => { if (en.isIntersecting && home.view !== 'mine' && !home.done) loadHome(); });
  }, { rootMargin: '600px' });
  io.observe(sentinel);

  window.addEventListener('scroll', () => {
    if (home.view === 'mine' || home.done || home.loading) return;
    // 详情页 / 播放器 / 搜索页都是 position:fixed 的全屏层，背后的首页仍然
    // 可以滚动；enterIosFs 里的 window.scrollTo(0,1) 这类程序化滚动同样会
    // 触发这里。不加这几道守卫，用户明明已经不在首页，后台还在一页页地
    // 请求 /rank 或 /catalog（每页 30 条，最多到 600 条、约 20 次请求），
    // 既耗流量又容易被上游限流。
    if (document.hidden) return;
    if (!detailPage.hidden || !searchPage.hidden || !player.hidden) return;
    if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 800) loadHome();
  }, { passive: true });

  window.addEventListener('beforeunload', saveProgress);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });

  /* ---------------- 启动 ---------------- */
  /* ---------------- 主题：跟随系统 / 浅色 / 深色 ---------------- */
  const THEMES = ['auto', 'light', 'dark'];
  const THEME_LABEL = { auto: '跟随系统', light: '浅色', dark: '深色' };
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  let themeMode = store.get('mr.theme', 'auto');
  if (!THEMES.includes(themeMode)) themeMode = 'auto';

  function resolvedTheme() {
    if (themeMode !== 'auto') return themeMode;
    if (!media) return 'dark';
    return media.matches ? 'light' : 'dark';
  }

  function applyTheme() {
    const actual = resolvedTheme();
    document.documentElement.setAttribute('data-theme', actual);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', actual === 'light' ? '#f5f6f8' : '#0b0b0f');

    const btn = $('themeBtn');
    if (btn) {
      btn.title = THEME_LABEL[themeMode] + (themeMode === 'auto' ? `（当前${actual === 'light' ? '浅色' : '深色'}）` : '');
      btn.setAttribute('aria-label', '主题：' + btn.title);
      btn.querySelector('.ic-auto').hidden = themeMode !== 'auto';
      btn.querySelector('.ic-light').hidden = themeMode !== 'light';
      btn.querySelector('.ic-dark').hidden = themeMode !== 'dark';
    }
  }

  function setTheme(mode) {
    themeMode = mode;
    store.set('mr.theme', mode);
    applyTheme();
    toast('主题：' + THEME_LABEL[mode]);
  }

  if (media) {
    const onChange = () => { if (themeMode === 'auto') applyTheme(); };
    if (media.addEventListener) media.addEventListener('change', onChange);
    else if (media.addListener) media.addListener(onChange);
  }

  function bootTheme() {
    applyTheme();
    const btn = $('themeBtn');
    if (btn) {
      btn.addEventListener('click', () => {
        const next = THEMES[(THEMES.indexOf(themeMode) + 1) % THEMES.length];
        setTheme(next);
      });
    }
  }

  /**
   * 后端更新后服务自动重启：等它「先断后起」再刷新页面。
   * 探测 /health：
   *   1) 先等旧进程退出（连续若干次探测失败）——最多 25s；
   *   2) 再等新进程就绪（探测成功）——最多 90s；
   * 两段都满足就 reload；任一段超时则提示手动刷新，绝不让页面永久转圈。
   */
  function waitForRestart() {
    const cfg = window.MR_CONFIG || {};
    const API = (cfg.API_BASE || '').replace(/\/+$/, '');
    const health = API + '/health';
    const deadline1 = Date.now() + 25000;   // 等旧进程退出
    const deadline2 = Date.now() + 25000 + 90000; // 等新进程起来（绝对时间）
    let downSeen = 0;   // 连续失败次数
    (async function step() {
      let ok = false;
      try {
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctl ? setTimeout(() => ctl.abort(), 2000) : 0;
        const r = await fetch(health, { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
        if (timer) clearTimeout(timer);
        ok = r.ok;
      } catch (e) { ok = false; }
      const now = Date.now();
      if (downSeen < 3) {
        // 阶段一：等旧进程退出（连续 3 次探测失败视为已断）
        if (!ok) downSeen += 1; else downSeen = 0;
        if (downSeen >= 3) {
          toast('服务已停止，正在等待重启…', 2500);
          downSeen = 3; // 进入阶段二标记
          return setTimeout(step, 500);
        }
        if (now < deadline1) return setTimeout(step, 400);
        // 超时仍未断：可能助手没杀掉旧进程，保险起见直接刷新一次
        toast('更新完成，正在刷新…', 1800);
        return setTimeout(() => location.reload(), 600);
      }
      // 阶段二：等新进程就绪
      if (ok) {
        toast('服务已重启，正在刷新…', 1500);
        return setTimeout(() => location.reload(), 500);
      }
      if (now < deadline2) return setTimeout(step, 600);
      toast('自动重启超时，请手动刷新页面', 5000);
    })();
  }

  /** 自动检测版本变化：每 30 秒比对 /version 内容哈希，发现新版提示刷新。
   *  坑：顶栏版本号是语义版本（v2.1.1），/version 返回的是内容哈希，
   *  拿顶栏文本当初始值比，两者永远不等 → 每次打开页面都弹、刷新后又弹。
   *  改为把「已确认的哈希」落到 localStorage，同一版本只提示一次。 */
  const SEEN_HASH_KEY = 'mr.seenHash';
  function markVersionSeen(hash) {
    store.set(SEEN_HASH_KEY, String(hash || ''));
  }
  function startVersionWatch() {
    let seen = String(store.get(SEEN_HASH_KEY, '') || '');
    setInterval(async () => {
      try {
        const r = await fetch(`${API}/version?t=` + Date.now(), { cache: 'no-store' });
        if (!r.ok) return;
        const j = await r.json();
        const hash = String(j.version || '');
        if (!hash) return;
        if (!seen) { seen = hash; markVersionSeen(hash); return; }  // 首次只记录，不打扰
        if (hash === seen) return;                                 // 已是当前版本
        seen = hash;
        markVersionSeen(hash);                                     // 先记下，避免同一版反复弹
        // 发现新版本：弹版本弹窗（显示最新版本号），让用户自己决定何时更新
        const dlg = $('verDialog');
        if (dlg && dlg.hidden) {
          openVersionDialog();
          const latest = $('verDlgLatest');
          const note = $('verDlgNote');
          if (latest) latest.textContent = (j.display || hash.slice(0, 8)) + '（可更新）';
          if (note) note.textContent = '发现新版本，点「检查更新」从 GitHub 拉取最新文件。';
        }
      } catch (e) { /* 检测失败不影响使用 */ }
    }, 30000);
  }

  /** 新版本提示横幅：由 index.html 的更新引导脚本派发 mr:update 触发。 */
  function bindUpdateBanner() {
    const banner = $('updateBanner');
    if (!banner) return;
    const show = (version) => {
      banner.hidden = false;
      const txt = banner.querySelector('.ub-text');
      if (txt) txt.textContent = '发现新版本' + (version ? '（' + version + '）' : '') + '，刷新即可使用';
    };
    $('ubRefresh').addEventListener('click', () => location.reload());
    $('ubClose').addEventListener('click', () => { banner.hidden = true; });
    // 顶栏「刷新」按钮：单纯重载页面（拉最新内容），不做 GitHub 更新。
    const rb = $('refreshBtn');
    if (rb) rb.addEventListener('click', () => {
      rb.disabled = true;
      location.reload();
    });
    const sb = $('seasonNotify');
    if (sb) {
      $('snGo').addEventListener('click', () => { if (sb._go) sb._go(); });
      $('snClose').addEventListener('click', () => { sb.hidden = true; });
    }
    document.addEventListener('mr:update', (e) => {
      show(e && e.detail ? e.detail.version : '');
    });
  }

  /** 播放链路检测弹窗：与「版本与更新」同一套交互，点开单独显示结果。 */
  function openDiagDialog() {
    const dlg = $('diagDialog');
    if (!dlg) return;
    dlg.hidden = false;
    const note = $('diagDlgNote'), box = $('diagDlgResult'), doBtn = $('diagDlgDo');
    if (note) note.textContent = '会随机挑一部你没看过的剧，从取详情到能播放逐步检测；检测完自动清掉缓存。';
    if (box) { box.hidden = true; box.innerHTML = ''; }
    if (doBtn) { doBtn.disabled = false; doBtn.textContent = '开始检测'; doBtn.dataset.done = '0'; }
  }
  function closeDiagDialog() {
    const dlg = $('diagDialog');
    if (dlg) dlg.hidden = true;
  }
  function bindDiagDialog() {
    const dlg = $('diagDialog');
    if (!dlg) return;
    const close = $('diagDlgClose'), cancel = $('diagDlgCancel'), doBtn = $('diagDlgDo');
    if (close) close.addEventListener('click', closeDiagDialog);
    if (cancel) cancel.addEventListener('click', closeDiagDialog);
    dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDiagDialog(); });
    if (!doBtn) return;
    doBtn.addEventListener('click', async () => {
      // 检测完按钮变「完成」，此时点击只关闭，不再重跑
      if (doBtn.dataset.done === '1') { closeDiagDialog(); return; }
      if (doBtn.disabled) return;
      doBtn.disabled = true;
      doBtn.textContent = '检测中…';
      const note = $('diagDlgNote'), box = $('diagDlgResult');
      if (note) note.textContent = '正在随机挑选一部没看过的剧并逐步检测…';
      if (box) { box.hidden = false; box.innerHTML = '<div class="ms-diag-line">检测中，请稍候…</div>'; }

      // 随机一部没看过的剧：最近看过的 id 作为 exclude 传给后端跳过
      const h = records.history();
      const exclude = Object.keys(h).slice(0, 30).join(',');
      const params = exclude ? { exclude } : {};
      let r = null;
      try {
        r = await api('/diagnose', params);
      } catch (e) {
        if (box) box.innerHTML = `<div class="ms-diag-line bad">检测请求失败：${esc(e.message || e)}</div>`;
        if (note) note.textContent = '检测请求失败，可稍后重试。';
        doBtn.textContent = '重试';
        doBtn.disabled = false;
        return;
      }
      const steps = (r && r.steps) || [];
      if (!steps.length) {
        const why = (r && r.error) || '没有可检测的剧，先随便打开一部短剧再试';
        if (box) box.innerHTML = `<div class="ms-diag-line bad">${esc(why)}</div>`;
        if (note) note.textContent = '暂无可用样本。';
        doBtn.textContent = '重试';
        doBtn.disabled = false;
        return;
      }
      const html = steps.map((s) => {
        const cls = s.ok ? 'ok' : 'bad';
        const mark = s.ok ? '✓' : '✗';
        const ms = s.ms ? ` <span class="ms-diag-ms">${s.ms}ms</span>` : '';
        const detail = s.detail ? ` <span class="ms-diag-detail">${esc(s.detail)}</span>` : '';
        const hint = s.hint ? `<div class="ms-diag-hint">→ ${esc(s.hint)}</div>` : '';
        return `<div class="ms-diag-line ${cls}"><b>${mark} ${esc(s.step)}</b>${ms}${detail}${hint}</div>`;
      }).join('');
      const head = r.ok
        ? `<div class="ms-diag-head ok">链路正常 · 全程 ${r.total_ms}ms</div>`
        : `<div class="ms-diag-head bad">在「${esc(r.failed_at || '未知')}」这一步失败</div>`;
      if (box) box.innerHTML = head + html;
      if (note) note.textContent = r.ok
        ? '线路正常，可以放心播放。检测产生的缓存已自动清理。'
        : '已定位到出错环节，按上面的提示处理即可。';
      const val = $('diagVal');
      if (val) val.textContent = r.ok ? '链路正常' : '发现问题';
      doBtn.textContent = '完成';
      doBtn.disabled = false;
      doBtn.dataset.done = '1';
    });
  }

  /** 更换播放设备弹窗：和「版本与更新」同一套交互，点开单独显示，
   *  显示当前设备编号、更换后的编号，用户主动点「开始更换」才执行。 */
  async function openDevDialog() {
    const dlg = $('devDialog');
    if (!dlg) return;
    dlg.hidden = false;
    const cur = $('devDlgCurrent'), next = $('devDlgNext'), note = $('devDlgNote');
    const doBtn = $('devDlgDo');
    if (cur) cur.textContent = '读取中…';
    if (next) next.textContent = '—';
    if (note) note.textContent = '遇到播放异常时可更换匿名设备身份，等同于换一台新设备重新请求。';
    if (doBtn) {
      doBtn.disabled = false;
      doBtn.textContent = '开始更换';
      doBtn.dataset.done = '0';   // 重置：重新打开时按钮回到「开始更换」
    }
    try {
      const r = await api('/sdk/device-info', {});
      if (cur) cur.textContent = (r && r.device_id) || '未知';
    } catch (e) {
      if (cur) cur.textContent = '读取失败';
    }
  }
  function closeDevDialog() {
    const dlg = $('devDialog');
    if (dlg) dlg.hidden = true;
  }
  function bindDevDialog() {
    const dlg = $('devDialog');
    if (!dlg) return;
    const close = $('devDlgClose'), cancel = $('devDlgCancel'), doBtn = $('devDlgDo');
    if (close) close.addEventListener('click', closeDevDialog);
    if (cancel) cancel.addEventListener('click', closeDevDialog);
    dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDevDialog(); });
    if (!doBtn) return;
    doBtn.addEventListener('click', async () => {
      // 已经换完了：这个按钮此刻是「完成」，点它只负责关掉弹窗，
      // 绝不能再触发一次更换（否则用户点「完成」又换了个新身份）。
      if (doBtn.dataset.done === '1') {
        closeDevDialog();
        return;
      }
      if (doBtn.disabled) return;
      doBtn.disabled = true;
      doBtn.textContent = '更换中…';
      const next = $('devDlgNext'), note = $('devDlgNote');
      if (note) note.textContent = '正在重新注册匿名设备…';
      try {
        const r = await api('/sdk/reset-device', {});
        let did = r && r.device_id ? String(r.device_id) : '';
        // 连续快速更换时，重置接口偶尔还没拿到新编号，这里补读一次当前档案
        if (!did) {
          try {
            const info = await api('/sdk/device-info', {});
            did = info && info.device_id ? String(info.device_id) : '';
          } catch (e2) { /* 补读失败就显示「已更换」 */ }
        }
        if (next) next.textContent = did || '已更换';
        if (note) note.textContent = did
          ? '已成功更换，可重新播放试试。'
          : '已更换，可重新播放试试。';
        doBtn.textContent = '完成';
        doBtn.disabled = false;
        doBtn.dataset.done = '1';   // 标记完成：下次点击是关闭，不是再换
      } catch (e) {
        if (note) note.textContent = '更换失败：' + (e.message || '未知错误');
        doBtn.textContent = '重试';
        doBtn.disabled = false;
      }
    });
  }

  /** 版本弹窗：设置区「版本」行点开，显示当前版本并可检查/安装更新。 */
  function openVersionDialog() {
    const dlg = $('verDialog');
    if (!dlg) return;
    dlg.hidden = false;
    const cur = $('verDlgCurrent'), latest = $('verDlgLatest'), note = $('verDlgNote');
    const check = $('verDlgCheck');
    if (cur) cur.textContent = $('versionTag') ? $('versionTag').textContent : '—';
    if (latest) latest.textContent = '点击检查';
    if (note) note.textContent = '检查更新会从 GitHub 拉取最新文件，成功后自动刷新页面。';
    if (check) check.disabled = false;
  }
  function closeVersionDialog() {
    const dlg = $('verDialog');
    if (dlg) dlg.hidden = true;
  }
  function bindVersionDialog() {
    const dlg = $('verDialog');
    if (!dlg) return;
    const close = $('verDlgClose'), cancel = $('verDlgCancel'), check = $('verDlgCheck');
    if (close) close.addEventListener('click', closeVersionDialog);
    if (cancel) cancel.addEventListener('click', closeVersionDialog);
    dlg.addEventListener('click', (e) => { if (e.target === dlg) closeVersionDialog(); });
    if (check) check.addEventListener('click', () => {
      if (typeof window.MR_DO_UPDATE !== 'function') { toast('更新功能不可用'); return; }
      const latest = $('verDlgLatest'), note = $('verDlgNote');
      check.disabled = true;
      if (latest) latest.textContent = '检查中…';
      if (note) note.textContent = '正在从 GitHub 拉取最新文件…';
      window.MR_DO_UPDATE((ok, info) => {
        check.disabled = false;
        if (ok) {
          const n = (info && info.files) ? info.files.length : 0;
          const ver = info && info.display ? String(info.display) : (info && info.version ? String(info.version).slice(0, 8) : '');
          if (latest) latest.textContent = ver || '已是最新';
          if (note) note.textContent = n ? `已更新 ${n} 个文件` : '已是最新版本';
          const vt = $('versionTag');
          if (vt && ver) vt.textContent = ver;
          if (info && info.version) markVersionSeen(info.version);
          if (info && info.restarting) {
            toast('已更新 ' + n + ' 个文件，服务正在自动重启，请稍候…（版本 ' + ver + '）', 5000);
            waitForRestart();
          } else {
            toast('已更新 ' + n + ' 个文件，正在刷新…（版本 ' + ver + '）', 1800);
            setTimeout(() => location.reload(), 900);
          }
        } else {
          if (latest) latest.textContent = '检查失败';
          if (note) note.textContent = '更新失败：' + (info === 'network' ? '网络错误' : String(info).slice(0, 40));
          toast('更新失败：' + (info === 'network' ? '网络错误' : String(info).slice(0, 40)), 3200);
        }
      });
    });
  }

  async function boot() {
    if (CFG.BRAND) { document.title = CFG.BRAND; $('brandText').textContent = CFG.BRAND; }
    bindUpdateBanner();
    bindVersionDialog();
    bindDevDialog();
    bindDiagDialog();
    startVersionWatch();
    bootTheme();
    // 不等 /client-config：先用 config.js 里的密钥把首屏画出来，
    // 密钥轮换时 api() 收到 401 会自动 refreshClientConfig 再重试。
    // 以前这里 await，等于在首屏渲染前多串一个网络往返。
    refreshClientConfig(true).catch(() => {});
    // 启动时拉一次云端进度（开启了同步才拉），合并后「继续观看」直接读最新进度
    if (syncCode()) {
      syncPull().then((n) => {
        if (n && home.view === 'mine') renderMine();
      }).catch(() => {});
    }
    const savedQ = store.get('mr.quality', '');
    if (savedQ && QUALITIES.includes(savedQ)) play.quality = savedQ;
    const savedSpeed = Number(store.get('mr.speed', 1));
    if (RATES.includes(savedSpeed)) play.speed = savedSpeed;
    $('qualityBtn').textContent = play.quality.replace('p', 'P');
    updateDmBtn();
    updateFsBtn();
    // 画面设置、音量都记住上次的值；定时停止每次重新设，不跨会话继承
    loadView();
    applyView();
    updateSleepBadge();
    play.crossSeason = store.get('mr.crossSeason', false) === true;
    renderToolsMenu();
    const savedVol = Number(store.get('mr.vol', NaN));
    if (savedVol >= 0 && savedVol <= 1) {
      video.volume = savedVol;
      videoBack.volume = savedVol;
    }
    for (const el of [video, videoBack]) {
      el.addEventListener('volumechange', (e) => {
        if (e.target !== video || video.muted) return;
        store.set('mr.vol', video.volume);
      });
    }
    resetHome('index');
    routeFromHash();
    maybeCheckReservations();   // 预约的剧若已上线下一季，顶部提醒
  }

  function routeFromHash() {
    // 浏览器返回键回到首页/其它页时，播放器可能还开着，先关掉
    if (!location.hash.startsWith('#/w/') && !location.hash.startsWith('#/d/')) {
      if (!player.hidden) closePlayer();
    }
    const h = location.hash || '';
    let m = /^#\/w\/(\d+)\/(\d+)/.exec(h);
    if (m) {
      openDetail(m[1], null, true).then(() => playEpisode(Number(m[2])));
      return;
    }
    m = /^#\/d\/(\d+)/.exec(h);
    if (m) openDetail(m[1], null, true);
  }
  window.addEventListener('hashchange', routeFromHash);

  boot();
})();
