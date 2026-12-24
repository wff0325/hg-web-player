'use strict';
/**
 * openhongguo SDK -> 现有前端数据契约适配层。
 *
 * 前端 app.js 早已约定一套字段（series_id/episode_cnt/cover/abstract/has_more…），
 * SDK 返回的是 snake_case 的另一套。这里做纯数据转换 + 翻页/批量聚合，让前端
 * 零改动即可切换到 SDK 数据源，同时为新增能力（演员/榜单/分类等）提供接口。
 *
 * 所有函数返回普通对象（不是 Json.obj 包装），由 server.js 决定如何落地。
 */
const Ohg = require('./ohg');
const Log = require('../util/log');
const fs = require('fs');
const path = require('path');
// 官网 SSR：App 的 video_detail 里没有评分，评分只在官网 seriesSocialInfo。
const Ssr = require('./ssr');

/* ---------------- 评分补齐（官网 SSR） ----------------
 * SDK 的 tags/详情行里只有一部分剧带「X.X分」；像「谁让这个文盲修仙的第八季」
 * 这种没有评分的，只能从官网 SSR 详情页的 seriesSocialInfo.rating 取（Ssr.score）。
 * 一次请求要 1~2s，不能让它拖住列表：命中落盘缓存就直接填，没命中丢后台队列去拉，
 * 拉回来写缓存，下一次请求就带上了。 */
const RATING_FILE = path.join(__dirname, '..', '..', 'config', 'ohg-ratings.json');
const RATING_TTL = 24 * 3600e3;
let ratingMap = null;
let ratingSaveTimer = null;
const ratingQueue = [];
const ratingInflight = new Set();
let ratingActive = 0;
let ratingPumpTimer = null;
let ratingNextAt = 0;
// 并发 2、每次间隔 250ms：官网 SSR 详情页单次要 1~2s、几百 KB，
// 一屏列表就能排进几十个待补评分；并发太高会把出站链路占满、拖慢 SDK 请求。
const RATING_CONCURRENCY = 2;
const RATING_GAP_MS = 250;

function ratingLoad() {
  if (ratingMap) return ratingMap;
  ratingMap = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(RATING_FILE, 'utf8'));
    const now = Date.now();
    Object.keys(raw || {}).forEach((k) => {
      const v = raw[k];
      if (v && typeof v.s === 'string' && now - (v.t || 0) < RATING_TTL) {
        ratingMap.set(k, { score: v.s, at: v.t || now });
      }
    });
  } catch (e) { /* 没有缓存文件 / 解析失败：当作空表 */ }
  return ratingMap;
}

function ratingSave() {
  if (ratingSaveTimer) return;
  ratingSaveTimer = setTimeout(() => {
    ratingSaveTimer = null;
    try {
      const out = {};
      ratingMap.forEach((v, k) => { out[k] = { s: v.score, t: v.at }; });
      fs.mkdirSync(path.dirname(RATING_FILE), { recursive: true });
      fs.writeFileSync(RATING_FILE, JSON.stringify(out));
    } catch (e) { /* 落盘失败不影响功能 */ }
  }, 1000);
  if (ratingSaveTimer.unref) ratingSaveTimer.unref();
}

function ratingPump() {
  while (ratingActive < RATING_CONCURRENCY && ratingQueue.length) {
    const now = Date.now();
    if (now < ratingNextAt) {
      if (ratingPumpTimer === null) {
        ratingPumpTimer = setTimeout(() => { ratingPumpTimer = null; ratingPump(); }, ratingNextAt - now);
        if (ratingPumpTimer.unref) ratingPumpTimer.unref();
      }
      return;
    }
    const sid = ratingQueue.shift();
    if (ratingInflight.has(sid)) continue;
    ratingNextAt = now + RATING_GAP_MS;
    ratingInflight.add(sid);
    ratingActive++;
    Ssr.score(sid).then((s) => {
      const score = s && s.score ? String(s.score) : '';
      const map = ratingLoad();
      map.set(sid, { score, at: Date.now() });
      while (map.size > 5000) map.delete(map.keys().next().value);
      ratingSave();
    }).catch(() => {}).finally(() => {
      ratingActive--;
      ratingInflight.delete(sid);
      ratingPump();
    });
  }
}

/** 给列表行补评分：缓存命中直接填；没命中丢后台去官网拉（不阻塞本次响应）。 */
function fillRatings(rows) {
  if (!Array.isArray(rows)) return rows;
  const map = ratingLoad();
  rows.forEach((r) => {
    if (!r || r.rating || !r.series_id) return;
    const sid = String(r.series_id);
    const hit = map.get(sid);
    if (hit) { if (hit.score) r.rating = hit.score; return; }
    if (!ratingInflight.has(sid)) ratingQueue.push(sid);
  });
  ratingPump();
  return rows;
}

/* ---------------- 通用转换 ---------------- */

/** 热度值格式化：71266914 -> "7126万"，用于卡片角标。 */
function formatHeat(n) {
  const v = Number(n || 0);
  if (v <= 0) return '';
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (v >= 10000) return Math.round(v / 10000) + '万';
  return String(v);
}

/**
 * SDK 封面 URL 规范化：SDK 给的是带签名的 .heic（浏览器不支持），
 * 提取图片 hash 换成公开的 byteimg jpg 模板。失败时原样返回。
 *   https://p3-reading-sign.fqnovelpic.com/novel-pic/<hash>~tplv-...heic?签名
 *   -> https://p6-novel.byteimg.com/novel-pic/<hash>~tplv-shrink:640:0.image
 */
function cover(url) {
  const s = String(url || '');
  if (!s) return '';
  if (!/\.heic(\?|$)/i.test(s)) return s; // 非 heic 直接透传
  const m = /(?:novel-pic|novel-pic-r)\/([0-9a-fA-F]+)~/.exec(s);
  if (!m) return s;
  const path = s.includes('/novel-pic-r/') ? 'novel-pic-r' : 'novel-pic';
  return 'https://p6-novel.byteimg.com/' + path + '/' + m[1] + '~tplv-shrink:640:0.image';
}

/** SDK 的 tags 里混着「9.5分」这样的评分项，把它单独拎出来。
 *  榜单/列表接口本身没有 score 字段，但几乎每部剧的 tags 第一条就是评分；
 *  拎出来后卡片可以直接显示「⭐ 9.5」，不必为每张卡再打一次官网详情。
 *  返回 { score, tags }，tags 里去掉评分项，避免详情页分类 chip 里出现「9.5分」。 */
function splitScoreTag(tags) {
  const arr = Array.isArray(tags) ? tags.slice() : [];
  const i = arr.findIndex((t) => /^\d{1,2}(\.\d)?分$/.test(String(t || '').trim()));
  if (i < 0) return { score: '', tags: arr };
  const score = String(arr[i]).trim().replace(/分$/, '');
  arr.splice(i, 1);
  return { score, tags: arr };
}

/**
 * 解析 getSeriesBatch 的 series.rows：
 *   kind=4  评分（「9.4分」）→ rating
 *   kind=43 季号（「第1季」）→ tags 第一位
 *   kind=3  分类标签（爱情 / 都市爱情…）→ tags 其余
 *   kind=33/48 演员/角色 → 丢弃（详情页另有 celebrities 字段）
 * 没有 kind=3/43 的旧数据退回「去掉评分/演员行后的全部文本」。
 */
function splitBatchRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let rating = '';
  const arr = [];
  for (const r of list) {
    if (!r || !r.text) continue;
    const t = String(r.text).trim();
    if (!t) continue;
    if (r.kind === 4) { if (!rating) rating = t.replace(/分\s*$/, ''); continue; }
    if (r.kind === 43 || r.kind === 3) arr.push(t);
  }
  if (!arr.length) {
    for (const r of list) {
      if (!r || !r.text) continue;
      if (r.kind === 4 || r.kind === 33 || r.kind === 48) continue;
      const t = String(r.text).trim();
      if (t) arr.push(t);
    }
  }
  const sp = splitScoreTag(arr);
  return { rating: rating || sp.score, tags: sp.tags.slice(0, 8) };
}

/** SDK SeriesSummary -> 前端卡片 series 对象。 */
function toSeries(s) {
  if (!s) return null;
  const { score: rating, tags } = splitScoreTag(
    Array.isArray(s.tags) ? s.tags : (s.category ? [s.category] : []));
  return {
    series_id: String(s.id || s.series_id || ''),
    title: String(s.title || ''),
    episode_cnt: Number(s.episode_count || s.episode_cnt || 0),
    // score 是榜单自带的成品文案（「8378万热度」「994万推荐」），
    // rating 才是官网的真实评分（「9.5」），两者含义不同，不能共用一个字段。
    score: '',
    rating,
    play_cnt: Number(s.play_count || 0),
    hot: '',
    copyright: '',
    cover: cover(s.cover_url),
    tags,
    abstract: String(s.description || ''),
    vid: '',
    duration: 0,
    horiz_cover: '',
    author: String(s.author || ''),
    category: String(s.category || ''),
  };
}

/** 把 SDK 榜单条目（可能扁平或嵌套 series）映射成前端 series 对象。 */
function toRankItem(it, i) {
  const src = (it && (it.series || it.item)) || it || {};
  const row = toSeries(src) || {};
  // position 是榜单全局序号；rank 在部分子榜里会并列重复，不能拿来当名次
  row.rank = Number(it && (it.position || it.rank) || (i + 1));
  if (it && it.score !== undefined) row.score = String(it.score);
  if (src.play_count !== undefined) row.play_cnt = Number(src.play_count || 0);
  if (it && it.copyright) row.copyright = String(it.copyright);
  // 官方角标（新剧/预告）、榜单升降、平台推荐行：SDK 有值就原样透传，
  // 前端按需展示；没有就保持 undefined，不占字段。
  if (it && it.tag) row.tag = String(it.tag);
  if (it && it.change && typeof it.change === 'object') {
    row.change = { kind: Number(it.change.kind || 0), places: Number(it.change.places || 0) };
  }
  if (it && it.promoted) row.promoted = true;
  return row;
}

/** SDK Episode -> 前端 episode 对象（vid 就是 episode.id）。 */
function toEpisode(e) {
  if (!e) return null;
  return {
    index: Number(e.number || 0),
    vid: String(e.id || ''),
    title: String(e.title || ('第' + (e.number || 0) + '集')),
    duration: Number(e.duration_seconds || 0),
    cover: cover(e.cover_url),
    comment_count: Number(e.comment_count || 0),
    digged_count: Number(e.digg_count || 0),
    playable: e.playable !== false,
  };
}

/** 分集分页：SDK 一次一页，这里翻到拿满 limit 或到底。 */
async function allEpisodes(seriesId, limit) {
  const cap = limit > 0 ? limit : 100000;
  const out = [];
  let cursor = '';
  let pages = 0;
  while (pages < 200 && out.length < cap) {
    const opts = cursor ? { cursor } : {};
    const page = await Ohg.listEpisodes(String(seriesId), opts);
    for (const e of (page.items || [])) out.push(toEpisode(e));
    pages++;
    if (!page.has_more || !page.cursor || (page.items || []).length === 0) break;
    cursor = page.cursor;
  }
  return out;
}

/** 搜索分页：用 searchAll 去重翻页，凑够 limit。 */
async function searchItems(query, limit, filters, fast) {
  const cap = limit > 0 ? limit : 20;
  const out = [];
  const opts = {};
  if (Array.isArray(filters) && filters.length > 0) opts.filters = filters;
  const raw = [];
  // 上游搜索翻页极慢（实测 10条3.6s / 20条7.3s / 30条11.2s，第4页单页就要20s，
  // 40条要31.5s），用户会以为搜索卡死。限制 2 页（约20条）把首屏压到 7s 内；
  // fast=1（联想补封面）只取 1 页，尽快出带封面的卡片。
  for await (const s of Ohg.searchAll(String(query), opts, { maxPages: fast ? 1 : 2 })) {
    raw.push(s);
    if (raw.length >= cap) break;
  }
  // openhongguo PR #26 之后，搜索的剧集卡片自带 cover_url（series_cover），
  // 只有个别条目缺封面时才值得再走一次 getSeriesBatch 批量补齐（那步要 6~9 秒）。
  const needFill = raw.some((s) => !String((s && (s.cover_url || s.cover)) || ''));
  const items = needFill ? await enrichByBatch(raw) : fillRatings(raw.map((s) => toSeries(s)));
  // 搜索结果会混入话题/UGC 条目（无 series_id、补不到封面），它们不可播放，
  // 直接过滤，否则前端会出现一整片空白封面的卡片。
  return items.filter((x) => x && x.series_id && x.cover);
}

/**
 * 用 getSeriesBatch 给只有 id 的条目补封面/标签/简介/热度。
 * SDK 返回顺序不保证与入参一致，必须按 id 归位，否则封面和热度会串到别的剧上。
 * 返回数组严格与入参等长同序；缺失项用 toSeries(raw) 兜底，绝不返回空数组导致列表塌陷。
 */
async function enrichByBatch(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const ids = list.map((s) => String(s && (s.id || s.series_id) || '')).filter((x) => x !== '');
  if (ids.length === 0) return list.map((s) => toSeries(s));
  try {
    const rows = await Ohg.getSeriesBatch(ids);
    const byId = new Map();
    (rows || []).forEach((d) => {
      const s = (d && d.series) || {};
      const id = String(s.id || s.series_id || '');
      if (!id) return;
      const row = toSeries(s);
      const detailRows = Array.isArray(s.rows) ? s.rows : [];
      // getSeriesBatch 的 rows 混着多种 kind：4=评分「9.4分」、43=季号「第1季」、3=分类、
      // 33/48=演员/角色。之前把全部 text 塞进 tags，导致卡片副标题出现「9.4分 · 9.4分 / 第1季」
      // 这种评分重复、分类被挤掉的文案。这里和详情页 detail() 对齐：评分拆成 rating，
      // tags 只保留 季号 + 分类（季号在前，与榜单条目一致）。
      const batch = splitBatchRows(detailRows);
      row.tags = batch.tags;
      if (!row.rating && batch.rating) row.rating = batch.rating;
      // 热度/播放量：SDK getSeriesBatch 带 heat 与 play_count，前端据此显示与排序
      row.heat = Number(s.heat || (d && d.heat) || 0);
      row.play_cnt = Number(s.play_count || (d && d.play_count) || 0);
      row.hot = formatHeat(row.heat);
      byId.set(id, row);
    });
    return fillRatings(list.map((s) => {
      const id = String(s && (s.id || s.series_id) || '');
      return byId.get(id) || toSeries(s);
    }));
  } catch (e) {
    return list.map((s) => toSeries(s));
  }
}

/** SDK 原始 series 列表 -> 带热度的前端 row 列表（统一入口，所有列表都走这里）。 */
async function enrichRows(raw) {
  const list = (Array.isArray(raw) ? raw : []).filter(Boolean);
  if (!list.length) return [];
  return enrichByBatch(list.map((s) => ({ id: s.id || s.series_id || '' })));
}

/**
 * 给已经成形的前端 row 补热度，但保留 row 上的榜单特有字段（rank/score/role/copyright）。
 * 官方榜单必须保持自己的名次和评分，只叠加红果热度值。
 */
async function fillHeat(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
  if (!list.length) return [];
  const enriched = await enrichByBatch(list.map((r) => ({ id: r.id || r.series_id || '' })));
  return fillRatings(list.map((r, i) => {
    const e = enriched[i];
    if (!e || !e.heat) return r;
    // 榜单原始条目本身**没有 tags**（只有 rank/title/cover/score/position），
    // tags 是这一步从 enrichByBatch 补进来的，「9.5分」这样的评分就藏在里面。
    // 所以拆评分必须放在合并之后——放在 toSeries 里时 tags 还是 undefined。
    const { score: rating, tags } = splitScoreTag(
      (Array.isArray(r.tags) && r.tags.length) ? r.tags : e.tags);
    return Object.assign({}, r, {
      cover: r.cover || e.cover,
      tags,
      rating: r.rating || rating || e.rating,
      abstract: r.abstract || e.abstract,
      heat: e.heat,
      play_cnt: e.play_cnt || Number(r.play_cnt || 0),
      hot: e.hot,
    });
  }));
}

/** 非官方榜单的列表按热度降序；热度相同保持上游原顺序（稳定排序）。 */
function sortByHeat(items) {
  return items.map((x, i) => ({ x, i }))
    .sort((a, b) => (Number(b.x.heat || 0) - Number(a.x.heat || 0)) || (a.i - b.i))
    .map((o) => o.x);
}

/**
 * 用户选了官方排序（最新上架/最高热度/最高收藏/时间范围）时，
 * SDK 已经按该规则排好，绝不能再按 heat 重排，否则三个选项看起来完全一样。
 * 只有默认「全部推荐」才按红果热度降序。
 */
function hasOfficialSort(sel) {
  if (!sel || typeof sel !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(sel, 'sort')
    || Object.prototype.hasOwnProperty.call(sel, 'online_time');
}
async function orderItems(raw, sel) {
  const enriched = await enrichRows(raw);
  return hasOfficialSort(sel) ? enriched : sortByHeat(enriched);
}

/**
 * 给分类列表补展示名次，前端据此显示 TOP1/TOP2 角标。
 * 默认（无官方排序）已经按热度降序，名次即热度排名；选了官方排序则按展示顺序编号。
 * rankOffset 用于翻页续号，让第 2 页从 31 开始而不是又从 1 开始。
 */
function withRank(items, rankOffset) {
  const start = Number(rankOffset) > 0 ? Number(rankOffset) : 0;
  return items.map((x, i) => Object.assign({}, x, { rank: start + i + 1 }));
}

/* ---------------- 搜索 / 发现 ---------------- */

async function search(query, limit, filters, fast) {
  const items = await searchItems(query, limit, filters, fast);
  return {
    query: String(query),
    count: items.length,
    results: items,
    has_more: items.length >= (limit > 0 ? limit : 30),
    next_offset: items.length,
  };
}

async function suggest(prefix) {
  const rows = await Ohg.suggest(String(prefix || ''));
  return (rows || []).map((r) => (typeof r === 'string' ? r : String(r.text || r.keyword || '')))
    .filter((s) => s !== '');
}

async function hotSearch() {
  const h = await Ohg.hotSearch();
  const flat = (arr) => (Array.isArray(arr) ? arr : []).map((x) =>
    (typeof x === 'string' ? x : (x.word || x.text || x.title || ''))).filter((s) => s !== '');
  // rows 保留官方角标（新剧/预告）与名次；items 继续给字符串，兼容旧调用方。
  const rows = (arr) => (Array.isArray(arr) ? arr : []).map((x) => {
    if (typeof x === 'string') return { title: x };
    return {
      title: String(x.title || x.word || x.text || ''),
      series_id: String(x.series_id || ''),
      tag: x.tag ? String(x.tag) : '',
      position: Number(x.position || 0),
      heat: String(x.heat || ''),
      score: String(x.search_score || ''),
    };
  }).filter((x) => x.title);
  return {
    guesses: flat(h && h.guesses),
    boards: (h && Array.isArray(h.boards) ? h.boards : []).map((b) => {
      const list = rows(b.items || b.words || b.list);
      return {
        name: String(b.name || b.title || ''),
        items: list.map((x) => x.title),
        rows: list,
      };
    }),
  };
}

async function searchCues() {
  const rows = await Ohg.searchCues();
  return (rows || []).map((s) => String(s)).filter((s) => s !== '');
}

/**
 * 书城推荐。
 *
 * 性能要点（2026-12-15 实测，Windows 本机）：
 *  - 上游 discover 单次就要 4.0~4.4s，是本项目最慢的一个接口；
 *  - 首页只要 10 张卡片，但 limit=12 会触发第 2 页翻页（单次 4s → 累计 6.3s）；
 *  - 再叠加 getSeriesBatch 补详情（1.5s），整条轨道 8.4s，拖住整页「安静」时间。
 *
 * 首屏策略（cap<=12，即首页书城推荐轨道）：
 *  - 只翻 1 页：第 2 页要多花 2s+，收益只是多 3 张卡片；
 *  - **跳过 getSeriesBatch 补详情**：实测上游 discover 原始数据已带
 *    id/title/cover_url/description/episode_count，卡片四要素齐全，能直接渲染。
 *    补详情只多给 tags 和 heat，而首页这条轨道用的是 hideRank（不显示热度角标），
 *    为两个不显示的字段等 1.5s 不划算。
 * 分类页等大 limit 请求（cap>12）仍走完整补详情，字段一个不少。
 */
async function discover(limit) {
  const cap = limit > 0 ? limit : 30;
  const raw = [];
  const firstScreen = cap <= 12;
  for await (const s of Ohg.discoverAll({}, { maxPages: firstScreen ? 1 : 10 })) {
    raw.push(s);
    if (raw.length >= cap) break;
  }
  let items;
  if (firstScreen) {
    // 首屏：直接用原始数据成形，不等补详情
    items = fillRatings(sortByHeat(raw.map((s) => toSeries(s)).filter(Boolean)));
  } else {
    try {
      items = sortByHeat(await enrichByBatch(raw));
    } catch (e) {
      // 补详情失败：退回原始数据，卡片照常显示，只是没有热度角标
      Log.warn('书城推荐补详情失败（已降级为原始数据）：' + (e && e.message ? e.message : e));
      items = fillRatings(raw.map((s) => toSeries(s)).filter(Boolean));
    }
  }
  return { count: items.length, items, has_more: items.length >= cap, next_offset: items.length };
}

async function newReleases(query) {
  const page = await Ohg.newReleases(query || {});
  const rawItems = Array.isArray(page.items) ? page.items : [];
  const enriched = await enrichRows(rawItems.map((n) => n.series || n));
  const items = rawItems.map((n, i) => {
    // 官方返回可能是扁平结构（series_id/title/heat 直接在顶层），也可能包一层
    // series；两种都取一遍，避免换版本后字段又丢。
    const s = n.series || n;
    return {
      date: String(n.date || page.date || ''),
      series: enriched[i] || toSeries(s),
      reason: String(n.reason || n.label || ''),
      // ↓ 以下四个是「预约」场景的关键展示字段，官方原样文案，不要改写：
      //   heat  已上线是「300万热度」，未上线是「84.3万人预约」
      //   note  未上线才有，形如「预计12月16日上线」
      //   publish_at 精确上线时间（ISO8601，未上线才有意义）
      //   online 是否已上线
      heat: String(s.heat || ''),
      note: String(s.note || ''),
      publish_at: String(s.publish_at || ''),
      online: s.online === true,
      series_id: String(s.series_id || ''),
      title: String(s.title || ''),
    };
  });
  return { date: page.date || '', dates: page.dates || [], count: items.length, items,
    has_more: page.has_more === true, next_offset: 0 };
}

/**
 * 待播清单：把上新日历里「今天起所有未上线作品」压成一条扁平列表。
 *
 * 为什么要单独做：`getSeries` 拿不到上线时间和预约人数（实测 status/created_at/
 * follow_count 都不是这两个数），只有 newReleases 有；而它一次只能查一天，
 * 覆盖范围是今天前后各一周。预约列表要按 series_id 匹配，就得把整个日历扫一遍。
 *
 * 成本控制：日历最多 15 天，逐天查是 15 次上游请求，所以结果全局缓存 10 分钟
 * （与用户无关，所有人共享），并把并发压到 4 个一批，避免打爆上游。
 */
const UPCOMING_TTL = 10 * 60e3;
let upcomingCache = { at: 0, value: null };
let upcomingInflight = null;

async function upcoming() {
  const now = Date.now();
  if (upcomingCache.value && now - upcomingCache.at < UPCOMING_TTL) return upcomingCache.value;
  if (upcomingInflight) return upcomingInflight;

  upcomingInflight = (async () => {
    // 直接调 SDK 原始接口，不走 newReleases()——那个会额外跑 enrichRows
    // 批量补详情（每天 20+ 条要再打一次上游），而这里只需要
    // series_id/title/heat/note/publish_at 五个字段，跳过增强能快一倍。
    const first = await Ohg.newReleases({});
    const today = String(first.date || '');
    // dates 数组只给「前后各 7 天」，但接口本身支持任意日期：实测 12/25 还有
    // 24 条待播、12/26 起一律返回 0（官方日历就排到月底）。所以别被 dates 卡住，
    // 自己从今天往后推 15 天，尽量多覆盖用户预约的剧。
    // 用 UTC 算日期，避免本地时区把 00:00 推成前一天。
    const days = [];
    if (today && today.length === 8) {
      const base = Date.UTC(Number(today.slice(0, 4)), Number(today.slice(4, 6)) - 1, Number(today.slice(6, 8)));
      for (let i = 0; i <= 14; i++) {
        const d = new Date(base + i * 864e5);
        days.push(String(d.getUTCFullYear())
          + String(d.getUTCMonth() + 1).padStart(2, '0')
          + String(d.getUTCDate()).padStart(2, '0'));
      }
    } else {
      for (const d of (Array.isArray(first.dates) ? first.dates : [])) days.push(String(d));
    }
    if (!days.length && today) days.push(today);

    const pages = [first];
    const rest = days.filter((d) => d !== today);
    const BATCH = 4;
    for (let i = 0; i < rest.length; i += BATCH) {
      const chunk = rest.slice(i, i + BATCH);
      const got = await Promise.all(chunk.map((d) => Ohg.newReleases({ date: d }).catch(() => null)));
      for (const p of got) if (p) pages.push(p);
    }

    const seen = new Set();
    const items = [];
    for (const p of pages) {
      for (const it of (p.items || [])) {
        if (it.online === true) continue;           // 只要未上线的
        const s = it.series || it;                  // 兼容扁平和包装两种结构
        const sid = String(s.series_id || '');
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);
        items.push({
          series_id: sid,
          title: String(s.title || ''),
          cover: String(s.cover_url || ''),
          heat: String(s.heat || ''),
          note: String(s.note || ''),
          publish_at: String(s.publish_at || ''),
          date: String(it.date || p.date || ''),
        });
      }
    }
    items.sort((a, b) => String(a.publish_at).localeCompare(String(b.publish_at)));
    const value = { ok: true, date: today, scanned: pages.length, count: items.length, items };
    upcomingCache = { at: Date.now(), value };
    return value;
  })();

  try {
    return await upcomingInflight;
  } finally {
    upcomingInflight = null;
  }
}

/* ---------------- 详情 / 分集 / 弹幕 / 全季 ---------------- */

/**
 * 取分集列表，但对「上游明确返回空体」做降级。
 *
 * 2026-12-04：预约的下一季刚上线时，详情页（getSeries）能拿到，
 * 但分集接口（listEpisodes）还返回 HTTP 200 空体，SDK 抛
 * "anonymous response was empty"。旧实现 Promise.all 里这一路失败，
 * 整个 /detail 变 502，用户从「我的预约」点进去只看到「接口异常」。
 *
 * 这类剧本质上是「有详情、暂无分集」，应当正常打开详情页并提示暂无分集，
 * 而不是报接口异常。只对这个特定错误降级；网络/签名等其它故障照旧抛出。
 */
async function safeEpisodes(seriesId) {
  try {
    return await allEpisodes(seriesId, 0);
  } catch (e) {
    const msg = String(e === undefined || e === null ? '' : (e.message || e));
    if (/anonymous response was empty/i.test(msg)) {
      // 新季「有详情、暂无分集」是正常业务状态，不是故障。
      // 用 INFO 且只在 debug 打开时打，避免每点一次就刷两行 WARN。
      if (Log.env('HG_STREAM_DEBUG', null) !== null) {
        Log.info('分集暂未放出（' + seriesId + '），详情页按空分集展示');
      }
      return [];
    }
    throw e;
  }
}

async function detail(seriesId) {
  // 三路并行：App 详情 + 分集 + 官网评分。
  // 官网那路有 30 分钟缓存、失败就返回 null，绝不拖累主流程；
  // 之所以不「等发现没评分再去抓」，是因为那样会串行多 1~2 秒。
  const [s, eps, ssrSocial] = await Promise.all([
    Ohg.getSeries(String(seriesId)),
    safeEpisodes(seriesId),
    Ssr.score(seriesId).catch(() => null),
  ]);
  const rows = Array.isArray(s.rows) ? s.rows : [];
  // 只认 kind=3（分类标签）。旧条件是 `r.kind === 3 || r.text`，等于「凡是有
  // 文字的行都算分类」，把评分行（kind=4「9.6分」）、季号行（kind=43「第3季」）、
  // 演员行（kind=33「演员·…」）全塞进了分类标签里，详情页那排彩色 chip 因此很乱。
  const category = rows.filter((r) => r && r.kind === 3)
    .map((r) => String(r.text || '')).filter((t) => t !== '');
  // 评分：官方把「9.6分」放在 secondary_infos 的 kind=4 行（InfoScore）。
  // 前端模板是「⭐ {score}评分」，这里去掉末尾的「分」字，否则会显示成「9.6分评分」。
  // 注意 kind=4 只覆盖一部分剧（90 部真人剧里只有 7 部有），漫剧则一条都没有；
  // 这些剧的评分只能从官网 SSR 的 seriesSocialInfo 补（见 ssr.score）。
  const scoreRow = rows.find((r) => r && r.kind === 4);
  let score = scoreRow
    ? String(scoreRow.text || '').replace(/分\s*$/, '').trim()
    : '';
  let scoreCnt = 0;
  if (ssrSocial) {
    if (!score && ssrSocial.score) score = ssrSocial.score;
    scoreCnt = Number(ssrSocial.count) || 0;
  }
  // 演员：SDK 把 actor_ids 藏在 kind=33 行的 schema client_extra 里，
  // 解开后前端就能点演员名进主页看他的全部作品。
  const celebrities = [];
  rows.filter((r) => r && r.kind === 33).forEach((r) => {
    let ids = [];
    try {
      const u = new URL(String(r.schema || ''));
      const extra = JSON.parse(u.searchParams.get('client_extra') || '{}');
      if (Array.isArray(extra.actor_ids)) ids = extra.actor_ids;
    } catch (e) { /* schema 解析失败就跳过这行 */ }
    const names = String(r.text || '').replace(/^演员·/, '')
      .split(/[\s、,，]+/).filter((t) => t !== '');
    ids.forEach((id, i) => celebrities.push({ user_id: String(id), name: names[i] || '' }));
  });
  return {
    meta: {
      series_id: String(s.id || seriesId),
      title: String(s.title || ''),
      abstract: String(s.description || ''),
      cover: cover(s.cover_url),
      episode_cnt: Number(s.episode_count || eps.length || 0),
      status: String(s.right_text || (s.status === 1 ? '完结' : '连载中')),
      play_cnt: Number(s.play_count || 0),
      heat: Number(s.heat || 0),
      hot: formatHeat(s.heat),
      score,
      score_cnt: scoreCnt,
      followed_cnt: Number(s.follow_count || 0),
      create_time: s.created_at ? Math.floor(new Date(s.created_at).getTime() / 1000) : 0,
      category,
      tags: category.slice(),
      celebrities,
      album_id: String(s.related_album_id || ''),
      season_index: Number(s.season_index || 0),
      is_multi_season: s.is_multi_season === true,
      content_type: Number(s.content_type || 0),
      platform: Number(s.platform || 0),
      novel: s.novel || null,
    },
    episodes: eps,
  };
}

async function episodes(seriesId, limit) {
  const d = await detail(seriesId);
  return { meta: d.meta, episodes: limit > 0 ? d.episodes.slice(0, limit) : d.episodes };
}

async function batch(seriesIds) {
  const ids = (Array.isArray(seriesIds) ? seriesIds : []).map(String).filter((s) => s !== '');
  const rows = await Ohg.getSeriesBatch(ids);
  return { count: rows.length, items: rows.map((d) => ({
    meta: {
      series_id: String(d.series.id || ''), title: String(d.series.title || ''),
      cover: cover(d.series.cover_url), episode_cnt: Number(d.series.episode_count || 0),
      heat: Number(d.series.heat || 0), hot: formatHeat(d.series.heat),
    },
    episodes: (d.episodes || []).map(toEpisode),
  })) };
}

async function danmaku(seriesId, episodeId, limit) {
  const rows = [];
  let cursor = '';
  let pages = 0;
  const cap = limit > 0 ? limit : 1200;
  let total = 0;
  while (pages < 200 && rows.length < cap) {
    const opts = { pageSize: Math.min(cap, 500) };
    if (cursor) opts.cursor = cursor;
    const page = await Ohg.listDanmaku(String(seriesId), String(episodeId), opts);
    if (page.total) total = Number(page.total);
    for (const d of (page.items || [])) {
      rows.push({ id: String(d.id || ''), text: String(d.text || ''),
        time: Number(d.offset_ms || 0) / 1000, offset_ms: Number(d.offset_ms || 0),
        color: '#FFFFFF', mode: 'scroll' });
    }
    pages++;
    if (!page.has_more || !page.cursor || (page.items || []).length === 0) break;
    cursor = page.cursor;
  }
  const truncated = rows.length >= cap;
  return {
    success: true, source: 'openhongguo', series_id: String(seriesId), episode_id: String(episodeId),
    items: rows, count: rows.length, total, truncated,
    notice: truncated ? ('弹幕较多，本次仅载入前 ' + rows.length + ' 条') : '',
  };
}

/** 全季：SDK seasons() 是权威数据，全收，按 index 排序。 */
async function seasons(seriesId) {
  const album = await Ohg.seasons(String(seriesId));
  const items = (album.seasons || []).map((s) => ({
    series_id: String(s.series_id || ''),
    title: String(s.title || ''),
    cover: cover(s.cover_url),
    episode_cnt: Number(s.episode_count || 0),
    season_index: Number(s.index || 0),
    season: '第' + (s.index || 0) + '季',
    status: s.status,
    upcoming: !(s.status === 1 || (s.episode_count || 0) > 0),
    content_type: 1004,
  })).sort((a, b) => a.season_index - b.season_index);
  return { ok: true, series_id: String(seriesId), album_id: String(album.id || ''),
    season_count: Number(album.season_count || items.length), items };
}

async function album(albumId) {
  const a = await Ohg.getAlbum(String(albumId));
  return { id: String(a.id || ''), title: String(a.title || ''),
    season_count: Number(a.season_count || 0),
    seasons: (a.seasons || []).map((s) => ({
      series_id: String(s.series_id || ''), title: String(s.title || ''),
      cover: cover(s.cover_url), episode_cnt: Number(s.episode_count || 0),
      season_index: Number(s.index || 0),
    })) };
}

async function recommend(seriesId) {
  const r = await Ohg.seriesRecommend(String(seriesId));
  const items = sortByHeat(await enrichRows(r.items || []));
  return { title: String(r.cell_title || ''), items };
}

/* ---------------- 榜单 / 筛选 / 分类 ---------------- */

// 前端短名 -> 官方榜单 ID。hot 必须映射到真正的「热播榜」，
// 旧的空参数拿到的是「推荐榜」，两者内容不同，这是"榜单剧看着乱"的根因。
const BOARD_ALIAS = {
  recommend: 'ranklist_hot_sc', hot: 'ranklist_hot_play_sc', new: 'ranklist_new_rank_sc',
  prestige: 'ranklist_prestige', subscribe: 'ranklist_subscribe',
  search: 'ranklist_hot_search_sc', chase: 'ranklist_chase_update',
  must: 'ranklist_must_watch', followed: 'ranklist_followed',
};

/** 榜单分组元数据：5 个分类 × 若干官方子榜，供前端做二级切换。带 10 分钟缓存。 */
let rankMetaCache = null;
let rankMetaAt = 0;
async function rankMeta() {
  if (rankMetaCache && Date.now() - rankMetaAt < 10 * 60e3) return rankMetaCache;
  const r = await Ohg.shortRank({});
  rankMetaCache = {
    contents: (r.contents || []).map((c) => ({
      id: String(c.id || ''), name: String(c.name || ''),
      boards: (c.boards || []).map((b) => ({
        id: String(b.id || ''), name: String(b.name || ''), selected: b.selected === true,
      })),
    })),
    default_content: String(r.content || 'all'), default_board: String(r.board || ''),
  };
  rankMetaAt = Date.now();
  return rankMetaCache;
}

async function rank(board, limit, offset, content, cursor) {
  // 官方榜单保持上游名次顺序，只叠加红果热度值，不自行重排。
  // board 既可是前端短名（hot/recommend/…），也可是官方 ID（ranklist_hot_play_sc）。
  const b = String(board || 'hot');
  const boardId = BOARD_ALIAS[b] || b;
  const q = { board: boardId };
  if (content && content !== 'all') q.content = String(content);
  if (cursor) q.cursor = String(cursor);
  const r = await Ohg.shortRank(q);
  let items = await fillHeat((r.items || []).map(toRankItem));
  const off = Number(offset || 0);
  // cursor 翻页时上游已定位，不能再按 offset 切；只有旧式 offset 模式才切片。
  if (!cursor && off > 0) items = items.slice(off);
  if (limit > 0) items = items.slice(0, limit);
  // 从 contents 里找当前榜单的显示名，找不到则用短名
  let label = b;
  for (const c of (r.contents || [])) {
    const hit = (c.boards || []).find((x) => String(x.id) === boardId);
    if (hit) { label = String(hit.name || b); break; }
  }
  return { board: boardId, name: label,
    content: String(r.content || content || 'all'), board_id: String(r.board || boardId),
    contents: (r.contents || []).map((c) => ({
      id: String(c.id || ''), name: String(c.name || ''),
      boards: (c.boards || []).map((x) => ({ id: String(x.id || ''), name: String(x.name || '') })),
    })),
    items, has_more: r.has_more === true,
    next_offset: cursor ? off : off + items.length, cursor: String(r.cursor || '') };
}

async function rankGroups() {
  const rows = await Ohg.rankGroups();
  return { groups: (rows || []).map((r) => ({ id: String(r.id || ''),
    name: String(r.name || ''), type: r.type, size: r.size })) };
}

async function rankRows(cellId, offset, limit) {
  const r = await Ohg.rankRows(String(cellId), Number(offset || 0));
  let items = await fillHeat((r.items || []).map(toRankItem));
  if (limit > 0) items = items.slice(0, limit);
  return { items, has_more: r.has_more === true, next_offset: Number(r.next_offset || 0),
    list_name: String(r.list_name || '') };
}

async function ranking(activityId, rankListId, limit) {
  const r = await Ohg.ranking(String(activityId), String(rankListId));
  let items = await fillHeat((r.items || []).map(toRankItem));
  if (limit > 0) items = items.slice(0, limit);
  return { list_name: String(r.list_name || ''), items, has_more: r.has_more === true,
    next_offset: Number(r.next_offset || 0),
    lists: (r.lists || []).map((x) => ({ id: String(x.id || ''), name: String(x.name || '') })) };
}

async function filterPanel(genre) {
  const rows = await Ohg.shortFilterPanel(genre ? String(genre) : undefined);
  return { genre: String(genre || ''), name: '筛选',
    rows: (rows || []).map((r) => ({ key: String(r.key || ''), name: String(r.name || ''),
      options: (r.options || []).map((o) => ({ value: String(o.value || o.key || ''),
        label: String(o.name || o.label || '') })) })) };
}

async function shortFilter(query, limit) {
  const page = await Ohg.shortFilter(query || {});
  const raw = (page.items || []).slice(0, limit > 0 ? limit : 30);
  const items = await orderItems(raw, query && query.selections);
  return { count: items.length, items, has_more: page.has_more === true,
    next_offset: 0, cursor: String(page.cursor || '') };
}

/** 首页分类频道（real/comic/ai）分页：映射到 SDK shortFilter 的三个 genre。 */
const CHANNEL_GENRE = { real: 'short_play', comic: 'comic_series', ai: 'ai_series' };

/** 频道游标缓存：分页时用上一页 cursor 续取，避免每页从头翻（大幅提速）。 */
const catalogCursors = new Map();

async function catalog(channel, pageNum, perPage, selections) {
  const ch = String(channel || 'real');
  const genre = CHANNEL_GENRE[ch] || 'short_play';
  const size = perPage > 0 ? perPage : 30;
  const page = Number(pageNum) > 0 ? Number(pageNum) : 1;
  const sel = (selections && typeof selections === 'object' && !Array.isArray(selections))
    ? selections : {};
  const q = { selections: Object.assign({ genre: [genre] }, sel) };

  // 单页请求（首页首屏只需 10 张）：默认补热度后按热度降序，让首页 tab 显示
  // 本体裁最热的剧；一旦用户选了官方排序则完全尊重 SDK 的顺序。
  if (size <= 18) {
    const r = await Ohg.shortFilter(q);
    const finalItems = withRank(await orderItems(r.items || [], sel), 0);
    const names = { real: '真人剧', comic: '漫剧', ai: 'AI短剧' };
    return { channel: ch, name: names[ch] || ch, page, total_pages: 999,
      has_more: r.has_more === true, items: finalItems.slice(0, size) };
  }

  // 多页请求（分类页滚动）：用缓存的游标续取，一次 SDK 调用拿一页。
  // ⚠️ 关键：shortFilter 返回的 cursor 指向「下一页」，必须存到 page+1 的 key。
  // 旧代码存回当前 page，导致下次重新点进分类（page=1）读到第 2 页的游标，
  // 每点一次就往后跳一页——这正是「每次点击都刷新出不一样的剧」的根因。
  const selKey = JSON.stringify(sel);
  const keyPrefix = ch + ':' + selKey + ':';
  const cursor = catalogCursors.get(keyPrefix + page);
  if (cursor) q.cursor = cursor;
  const r = await Ohg.shortFilter(q);
  const finalItems = withRank(await orderItems(r.items || [], sel), (page - 1) * size).slice(0, size);
  // 只缓存"下一页"入口；page=1 永远没有预置游标，重新进入必从第一页开始。
  // 必须限容：selKey 来自请求里的 selections（任意 JSON），每换一组筛选条件
  // 就新增一个 key，而这个 Map 从不淘汰。加个上限，超了就整体清空——
  // 代价只是下一次翻页要重新取一次游标，不影响正确性。
  if (r.cursor) {
    if (catalogCursors.size >= 500) catalogCursors.clear();
    catalogCursors.set(keyPrefix + (page + 1), r.cursor);
  }
  const names = { real: '真人剧', comic: '漫剧', ai: 'AI短剧' };
  return { channel: ch, name: names[ch] || ch, page, total_pages: 999,
    has_more: r.has_more === true, items: finalItems };
}

async function categories(categoryId) {
  const page = await Ohg.categories(String(categoryId || ''));
  return { category_id: String(page.category_id || ''), category_name: String(page.category_name || ''),
    description: String(page.description || ''),
    tabs: (page.tabs || []).map((t) => ({ value: t.value, name: String(t.name || '') })),
    default_tab: page.default_tab,
    filters: (page.filters || []).map((r) => ({ key: String(r.key || ''), name: String(r.name || ''),
      options: (r.options || []).map((o) => ({ value: String(o.value || o.key || ''),
        label: String(o.name || o.label || '') })) })) };
}

async function categoryLanding(categoryId, options, limit) {
  const page = await Ohg.categoryLanding(String(categoryId || ''), options || {});
  const raw = (page.items || []).slice(0, limit > 0 ? limit : 30);
  const items = sortByHeat(await enrichRows(raw));
  return { category_id: String(page.category_id || ''), category_name: String(page.category_name || ''),
    tabs: (page.tabs || []).map((t) => ({ value: t.value, name: String(t.name || '') })),
    filters: (page.filters || []).map((r) => ({ key: String(r.key || ''), name: String(r.name || '') })),
    count: items.length, items, has_more: page.has_more === true,
    next_offset: Number(page.next_offset || 0) };
}

async function person(userId) {
  const p = await Ohg.person(String(userId));
  return { user_id: String(p.user_id || ''), name: String(p.name || ''),
    description: String(p.description || ''), avatar: String(p.avatar_url || ''),
    tags: p.tags || [], labels: p.labels || [],
    followers: Number(p.followers || 0), likes: Number(p.likes || 0) };
}

/**
 * 演员榜：同时给出 actor_id（详情 client_extra.actor_ids 里的值）与 user_id
 * （person / personWorks 真正需要的账号 id）。详情里拿到的是 actor_id，
 * 直接传给 personWorks 只会得到占位名和空作品，必须先经此映射。
 */
let celebritiesCache = null;
let celebritiesAt = 0;
const CELEB_TTL = 30 * 60 * 1000;
async function celebrities() {
  if (celebritiesCache && Date.now() - celebritiesAt < CELEB_TTL) return celebritiesCache;
  const r = await Ohg.shortRank({ content: 'ranklist_celebrity', board: '', cursor: '' });
  const items = (r.items || []).filter((it) => it && (it.actor_id || it.user_id)).map((it) => ({
    actor_id: String(it.actor_id || ''), user_id: String(it.user_id || ''),
    name: String(it.actor || ''), avatar: String(it.avatar_url || ''),
    score: String(it.score || ''), position: Number(it.position || 0),
    // 演员榜的名次变动（0新上榜/1上升/2下降/3不变）
    change: it.change && typeof it.change === 'object'
      ? { kind: Number(it.change.kind || 0), places: Number(it.change.places || 0) }
      : null,
  }));
  celebritiesCache = { items, count: items.length };
  celebritiesAt = Date.now();
  return celebritiesCache;
}

async function personWorks(userId, cursor, limit) {
  const page = await Ohg.personWorks(String(userId), cursor || '');
  const raw = Array.isArray(page.items) ? page.items : [];
  const enriched = await enrichRows(raw);
  let items = enriched.map((row, i) => Object.assign({}, row, {
    role: String(raw[i] && raw[i].role || ''),
  }));
  if (limit > 0) items = items.slice(0, limit);
  return { items, has_more: page.has_more === true, next_offset: String(page.cursor || '') };
}

/**
 * 启动后预热首页首屏数据（后台异步，不阻塞服务启动）。
 * 首页首屏强依赖 shortRank + 三个频道的 catalog，冷启动现拉要 ~8s；
 * 这里在进程起来后按前端完全一致的参数拉一遍填进 SDK 缓存并落盘，
 * 用户随后打开首页直接命中。参数必须与 web/assets/app.js 的 renderHomeFeed
 * 保持一致，否则缓存 key 对不上、预热白做。
 * newReleases/discover 是异步追加轨道，不预热，避免启动就打太多上游请求。
 * 每个调用失败都吞掉，绝不影响服务可用。
 */
async function warmHome() {
  const sel = { sort: ['hot_score'] };
  const jobs = [
    () => rank('ranklist_hot_play_sc', 6, 0, '', ''),
    () => catalog('real', 1, 10, sel),
    () => catalog('comic', 1, 10, sel),
    () => catalog('ai', 1, 10, sel),
  ];
  const t0 = Date.now();
  const results = await Promise.allSettled(jobs.map((f) => f()));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  Log.info(`首页预热完成 ${ok}/${jobs.length} 项，耗时 ${Date.now() - t0}ms（首屏可直接命中缓存）`);
  return ok;
}

/**
 * 首屏启动数据（服务端注入 index.html 用）。
 * 参数与 web/assets/app.js 的 renderHomeFeed 完全一致（同一个缓存 key），
 * 缓存热时 2~5ms 返回；冷启动时由调用方超时放弃，客户端照旧走接口。
 */
async function homeBoot() {
  const sel = { sort: ['hot_score'] };
  const [rankR, real, comic, ai] = await Promise.all([
    rank('ranklist_hot_play_sc', 6, 0, '', ''),
    catalog('real', 1, 10, sel),
    catalog('comic', 1, 10, sel),
    catalog('ai', 1, 10, sel),
  ]);
  if (!rankR || !real || !comic || !ai) return null;
  return {
    rank: { items: rankR.items },
    real: { items: real.items },
    comic: { items: comic.items },
    ai: { items: ai.items },
  };
}

module.exports = {
  toSeries, toEpisode,
  search, suggest, hotSearch, searchCues, discover, newReleases, upcoming,
  detail, episodes, batch, danmaku, seasons, album, recommend,
  rank, rankMeta, rankGroups, rankRows, ranking,
  filterPanel, shortFilter, catalog, categories, categoryLanding,
  person, personWorks, celebrities,
  warmHome, homeBoot,
};
