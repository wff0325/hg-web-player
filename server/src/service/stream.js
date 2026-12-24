'use strict';
/**
 * 下载 + 纯离线解密流水线。
 * 移植自 java service/Stream.java（其本身移植自 server/src/stream.js）。
 *
 * 流程：videoTrack 取 spade_a 与直链（AppSource 取址，见 videoTrack 注释）
 *      -> 下载密文 mp4
 *      -> spade 解包 content key（纯字节变换）
 *      -> AES-128-CTR 全轨解密（视频+音频各用自身逐样本 IV）
 *      -> 纯 JS 减壳剥离 CENC 信令成普通 mp4（布局不符时回落 ffmpeg remux）
 *      -> 缓存复用
 *
 * 同步 / 异步：凡发网络或文件异步 IO 的入口（videoTrack / download /
 * offlineDecrypt / ensureDecrypted / prewarm）都是 async（返回 Promise）；
 * 路径计算、缓存清理、ffmpeg 探测等纯计算保持同步。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { isMainThread } = require('worker_threads');

const Mp4 = require('../core/mp4');
const Spade = require('../core/spade');
const Config = require('../util/config');
const Log = require('../util/log');
const Http = require('../util/http');
const Safeguards = require('../core/safeguards');
const AppSource = require('../service/app-source');
const Ohg = require('../service/ohg');

/** 默认保留的缓存文件数上限（防大量小文件把目录撑爆）。 */
const CACHE_MAX_FILES = 20;

/**
 * 默认缓存总体积上限：200MB。
 *
 * 只按文件数限制是不够的——1080p 单集 15~20MB，20 个文件就是 300~400MB，
 * 用户实测能涨到六七百兆（多档位、多剧叠加）。这里加一条按字节的上限，
 * 与文件数上限**同时生效**，谁先触发就按谁淘汰。
 *
 * 可被环境变量 HONGGUO_CACHE_MAX_MB 或配置 runtime.cache.max_mb 覆盖；
 * 设为 0 或负数即关闭体积限制（只留文件数限制）。
 */
const CACHE_MAX_BYTES = 200 * 1024 * 1024;

/**
 * 刷新缓存文件的「观看时间」（mtime），供 LRU 淘汰使用。
 *
 * 2026-11-24 缓存策略改为「全局 20 个 + 按观看时间 LRU」：
 * 多设备共用同一后端时，早先的「本集+后两集窗口」删除会让 A 设备把 B 设备
 * 正在看的剧删掉。现在删除只看 LRU：命中（即真的拿去播放）就 touch 一下，
 * 最久没看的先被 pruneCache 淘汰。窗口接口 /cache/keep 不再删窗口外文件。
 *
 * 只 touch 成品（play > out > raw），跳过临时文件；失败静默，不影响播放。
 */
function touchWatched(vid, quality) {
  try {
    const f = cachedPath(vid, quality);
    if (f !== null) {
      const now = new Date();
      fs.utimesSync(f, now, now);
    }
  } catch (e) {
    // 观看时间刷新失败无所谓，LRU 最坏退回按下载时间
  }
}

/** 缓存根目录：
 *  1) 环境变量 HONGGUO_STREAM_CACHE 直接指定缓存目录（自检/临时覆盖用）；
 *  2) 否则取 runtime.data_dir（视频缓存根，可为空），再拼 stream-cache；
 *  3) 都为空则退回 'server'（即 server/stream-cache）。
 *  统一转绝对路径：/download 会把落盘路径回给调用方，相对路径不便定位文件。 */
function cacheDir() {
  const d = Log.env('HONGGUO_STREAM_CACHE', null);
  if (d !== null) return path.resolve(d);
  const dd = Config.str('runtime.data_dir', null);
  // 默认落在 server/stream-cache（data 目录已撤销，缓存直接挂到 server 下）。
  // runtime.data_dir 语义收窄为「视频缓存根目录」，设了就以它为根。
  const base = (dd !== null) ? dd : 'server';
  return path.resolve(base, 'stream-cache');
}

/** 同键并发去重：同一集并发请求只解密一次。键为 out 路径，值为 Promise<string>。 */
const INFLIGHT = new Map();

// ==================== vid -> series_id 索引 ====================
//
// 缓存文件名只有 vid（`<vid>_<q>.play.mp4`），不含 series_id。
// 「删除观看历史」要顺手删掉该剧缓存时，只能靠 Client.getEpisodes(sid) 拿分集列表，
// 但该接口受上游风控影响经常返回空 data（实测 2026-12-03 仍失败）。
// 拿不到列表 → 补全不出 vid → 缓存一个都删不掉，用户会看到「删了历史缓存还在」。
//
// 这里在播放时顺手记下 vid 属于哪部剧，删除时按 series_id 反查，
// 不再依赖 getEpisodes。索引落盘在缓存目录下，随缓存一起走，不进公开仓库。

const SERIES_INDEX_FILE = '.series-index.json';
/** 索引条数上限：超出按插入顺序淘汰最旧的，避免文件无限膨胀。 */
const SERIES_INDEX_MAX = 8000;

let seriesIndex = null;
let seriesIndexTimer = null;

function seriesIndexPath() {
  return path.join(cacheDir(), SERIES_INDEX_FILE);
}

/** 读取索引（首次调用从磁盘载入，之后走内存）。损坏/缺失都从空开始。 */
function loadSeriesIndex() {
  if (seriesIndex !== null) return seriesIndex;
  seriesIndex = Object.create(null);
  try {
    const obj = JSON.parse(fs.readFileSync(seriesIndexPath(), 'utf8'));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const k of Object.keys(obj)) {
        const v = String(obj[k] === undefined || obj[k] === null ? '' : obj[k]).trim();
        // 只接受纯数字 id，防止脏数据污染
        if (/^\d{1,32}$/.test(k) && /^\d{1,32}$/.test(v)) seriesIndex[k] = v;
      }
    }
  } catch (e) {
    // 文件不存在或 JSON 损坏：从空索引开始，不影响播放
  }
  return seriesIndex;
}

/** 写盘（防抖 2s，避免每集播放都同步写文件）。失败静默，索引只是加速用途。 */
function scheduleSaveSeriesIndex() {
  if (seriesIndexTimer !== null) return;
  seriesIndexTimer = setTimeout(() => {
    seriesIndexTimer = null;
    try {
      const dir = cacheDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(seriesIndexPath(), JSON.stringify(seriesIndex), 'utf8');
    } catch (e) {
      Log.warn('写缓存索引失败：' + errMsg(e));
    }
  }, 2000);
  // 索引写盘不该阻止进程退出
  if (typeof seriesIndexTimer.unref === 'function') seriesIndexTimer.unref();
}

/** 记录一条 vid → series_id 映射（播放时调用）。 */
function recordVidSeries(vid, seriesId) {
  const v = String(vid === undefined || vid === null ? '' : vid).trim();
  const s = String(seriesId === undefined || seriesId === null ? '' : seriesId).trim();
  if (!/^\d{1,32}$/.test(v) || !/^\d{1,32}$/.test(s)) return;
  const idx = loadSeriesIndex();
  if (idx[v] === s) return;   // 没变化，不触发写盘
  idx[v] = s;
  // 超出上限：按插入顺序删最旧的（JS 对象键顺序即插入顺序）
  const keys = Object.keys(idx);
  if (keys.length > SERIES_INDEX_MAX) {
    for (let i = 0; i < keys.length - SERIES_INDEX_MAX; i++) delete idx[keys[i]];
  }
  scheduleSaveSeriesIndex();
}

/** 反查某部剧在索引里出现过的全部 vid（用于按剧删缓存兜底）。 */
function vidsOfSeries(seriesId) {
  const s = String(seriesId === undefined || seriesId === null ? '' : seriesId).trim();
  if (!/^\d{1,32}$/.test(s)) return [];
  const idx = loadSeriesIndex();
  const out = [];
  for (const k of Object.keys(idx)) {
    if (idx[k] === s) out.push(k);
  }
  return out;
}

/** 取该集指定清晰度的轨道信息。
 *  priority='low' 仅用于后台预热：取址队列里排在用户点播之后。 */
async function videoTrack(vid, quality, priority) {
  // 播放直链统一走 App 取址：player/v1 + v5 签名（详见 app-source）。
  // 2026-11-16 上游把 v3 的 multi_video_model/v1 对播放取址切成了 200 空体，
  // 现在只有 v5（Android v04.10.03 签名）能拿到 video_model。
  // 拿不到时返回 null，由 ensureDecrypted 报「无直链 / video_model」。
  return AppSource.fetch(String(vid), quality, priority);
}

/** 清晰度偏好转短边像素：'1080p'->1080，数值->数值，'auto'/空->0（取最高）。 */
function qualityToShort(quality) {
  if (quality === null || quality === undefined || quality === '' || quality === 'auto') return 0;
  const m = /(\d{3,4})/i.exec(String(quality));
  return m ? parseInt(m[1], 10) : 0;
}

/** 从 SDK streams[] 里挑一档：优先 <= 目标短边的最高档，没有则取最高档。
 *
 *  <p>这里**不按编码挑**：用户点 1080p 就该拿 1080p。同一部剧的不同集
 *  由上游给不同编码（有的集 H.264、有的集 HEVC），但档位本身是一致的，
 *  不存在「1080p 那档没有 H.264，所以给你 720p」这种降质适配——
 *  那是把编码兼容问题甩给了画质，用户会直接察觉画质掉了。
 *  编码兼容由播放端兜底（见前端 loadSource / trySeamless 的 videoWidth 检测）。
 */
function pickSdkStream(streams, quality) {
  const rows = (Array.isArray(streams) ? streams : [])
    .filter((s) => s && typeof s.url === 'string' && s.url !== '')
    .map((s) => ({
      url: s.url,
      // short 取「短边」：短剧都是竖屏（如 1080x1920），若取 height，
      // 1080p 档会变成 1920 而永远被 <=1080 过滤掉，用户点 1080p 只拿到 540p。
      short: (() => {
        const w = Number(s.width || 0);
        const h = Number(s.height || 0);
        if (w > 0 && h > 0) return Math.min(w, h);
        return h || w || parseInt(String(s.definition || ''), 10) || 0;
      })(),
      definition: String(s.definition || ''),
      size: Number(s.size || 0),
    }))
    .sort((a, b) => a.short - b.short);
  if (rows.length === 0) return null;
  const want = qualityToShort(quality);
  if (want > 0) {
    const fits = rows.filter((r) => r.short <= want);
    if (fits.length > 0) return fits[fits.length - 1];
  }
  return rows[rows.length - 1]; // 目标档没有就给最高，绝不降到 360p 兜底
}

/**
 * 走 openhongguo SDK 取一集的轨道信息（新链路）。
 * 与旧 AppSource.fetch 返回结构对齐：{url, spadeA, encrypt, definition, size, contentKey}。
 * SDK 的 resolvePlayback 给 {playback:{streams,protected},contentKey:{key}}，
 * 其中 key 是 32 位 hex，交给 offlineDecrypt 的 directKey 分支。
 */
async function sdkTrack(episodeId, quality) {
  const r = await Ohg.resolvePlayback(String(episodeId));
  const pb = (r && r.playback) || {};
  const row = pickSdkStream(pb.streams, quality);
  if (row === null) return null;
  const protectedFlag = pb.protected === true;
  const key = r.contentKey && typeof r.contentKey.key === 'string' ? r.contentKey.key : '';
  if (protectedFlag && key === '') {
    const why = (r.contentKeyError && r.contentKeyError.message) || 'SDK 未给出内容密钥';
    throw new Error('加密分集取密钥失败：' + why);
  }
  return {
    url: row.url,
    spadeA: '',                 // SDK 路径不用 spadeA
    contentKey: key,            // 32 位 hex，offlineDecrypt 直接用
    encrypt: protectedFlag,
    definition: row.definition,
    size: row.size,
  };
}


/** 取缓存目录所在分区的剩余字节；dir 省略时用缓存目录；拿不到返回 null。 */
function diskFreeBytes(dir) {
  const target = (dir === undefined || dir === null || dir === '') ? cacheDir() : dir;
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(target);
    const avail = Number(st.bavail);
    const bsize = Number(st.bsize);
    if (!Number.isFinite(avail) || !Number.isFinite(bsize)) return null;
    return avail * bsize;
  } catch (e) {
    return null;
  }
}

/**
 * 写缓存前确认剩余空间。
 * 低于 runtime.min_free_mb（默认 300MB）时先激进清理（只留最近 keep 个），
 * 仍然不够就抛错，避免把磁盘写爆后连日志都写不进去（ENOSPC）。
 */
function ensureSpace(keep) {
  const dir = cacheDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 交给后续步骤报错 */ }
  const needMb = Config.num('runtime.min_free_mb', 300);
  const need = Math.max(0, needMb) * 1048576;
  if (need <= 0) return;
  let free = diskFreeBytes(dir);
  if (free === null) return;
  if (free >= need) return;
  Log.warn('磁盘剩余 ' + Math.round(free / 1048576) + 'MB，低于阈值 '
    + needMb + 'MB，开始清理旧缓存');
  pruneCache(keep === undefined ? 5 : keep);
  free = diskFreeBytes(dir);
  if (free !== null && free < need) {
    throw new Error('磁盘空间不足：剩余 ' + Math.round(free / 1048576)
      + 'MB，至少需要 ' + needMb + 'MB（可调小 runtime.min_free_mb 或清理磁盘）');
  }
}

// ==================== 下载 ====================

/** 从 URL 取主机名（只用于日志，失败返回空串）。 */
function hostOf(url) {
  try { return new URL(String(url)).host; } catch (e) { return ''; }
}

/** 分块下载的并发连接数（1 表示退回单连接）。 */
function streamConnections() {
  const raw = Log.env('HONGGUO_STREAM_CONNECTIONS',
    Config.num('runtime.download.connections', 4));
  const n = (typeof raw === 'number') ? raw : parseInt(String(raw).trim(), 10);
  if (Number.isNaN(n)) return 4;
  return Math.max(1, Math.min(8, n));
}

/** 带临时文件的下载（失败自动清理），返回写入的字节数。 */
async function download(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  ensureSpace();
  const tmp = dest + '.part';
  const opts = {
    timeoutMs: 120000,
    headers: { 'user-agent': 'Mozilla/5.0' },
    connections: streamConnections(),
  };
  try {
    // 多连接分块落盘：跨境链路上单连接常被 RTT/丢包卡在 0.5MB/s，
    // 分块并发通常能翻几倍；服务端不支持 Range 时内部自动退回单连接。
    const out = await Http.sendToFileParallel(url, tmp, opts);
    fs.renameSync(tmp, dest);
    return { bytes: out.bytes, connections: out.connections };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (ignore) { /* 忽略 */ }
    // 真写满了：清空缓存再试一次，仍失败就把可读的错误抛出去
    if (/ENOSPC|no space left/i.test(String(e && e.message))) {
      Log.warn('写盘空间不足，清空缓存后重试：' + dest);
      // 这里必须传 1 而不是 0。pruneCache 的判定是 `overFiles = limit > 0 && ...`，
      // 传 0 会让按数量淘汰这一路整个失效，只剩体积上限在起作用——
      // 而磁盘满往往正是被孤儿临时文件占掉的、总量又没超过体积上限，
      // 结果就是「清空缓存」一个文件都没删，紧接着第二次下载照样 ENOSPC。
      // 传 1 = 只保留最近那一个（正在播的），其余全删。
      try { pruneCache(1); } catch (ignore) { /* 忽略 */ }
      const out2 = await Http.sendToFileParallel(url, tmp, opts);
      fs.renameSync(tmp, dest);
      return { bytes: out2.bytes, connections: out2.connections };
    }
    throw e;
  }
}

// ==================== 离线解密 ====================

/** 解密结果。 */
class DecryptOut {
  constructor(path = null, key = null, tracks = 0, size = 0) {
    this.path = path;
    this.key = key;
    this.tracks = tracks;
    this.size = size;
  }
}

/** 从 fd 的 position 处读满 buf.length 字节。 */
function readFullyAt(fd, buf, position) {
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, position + got);
    if (n <= 0) throw new Error('读取越界：源数据提前结束');
    got += n;
  }
}

/** 流式复制文件（固定 64KB 缓冲，不随文件大小增长内存）。 */
function streamCopy(src, dst) {
  const inFd = fs.openSync(src, 'r');
  let outFd = null;
  try {
    outFd = fs.openSync(dst, 'w');
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let written = 0;
      while (written < n) {
        written += fs.writeSync(outFd, buf, written, n - written);
      }
    }
  } finally {
    fs.closeSync(inFd);
    if (outFd !== null) fs.closeSync(outFd);
  }
}

/**
 * 纯离线解密：spadeA(base64) + 密文 mp4 -> 明文 mp4。
 *
 * 内存策略（关键）：**全程不把整个 MP4 读进堆**。
 * 1) 16 字节盒头顺读定位 moov，仅把 moov 段（几 MB）载入内存解析索引；
 * 2) 流式 copy 密文 -> outPath（调用方已把密文落在 outPath 时跳过）；
 * 3) 用 outPath 的随机读写句柄逐样本解密。
 * 因此峰值堆内存只与「moov 段大小 + 单个样本大小」有关，
 * 与视频总时长/文件大小无关（历史实现是 50~200MB/集，32 并发时会撑爆堆）。
 *
 * @returns {Promise<DecryptOut>}
 */
async function offlineDecrypt(spadeAB64, ctPath, outPath, directKey) {
  // 主线程：整集解密（逐样本 AES-CTR + 同步随机读写）是 CPU 密集 + 同步 IO，
  // 直接跑会把事件循环堵住几百毫秒到几秒（期间首页/图片/其它请求全排队），
  // 所以交给 worker_threads 池执行；工作线程里（isMainThread=false）直接跑本实现。
  // HG_DECRYPT_WORKER=0 可强制主线程执行（对照排查用）。
  if (!isMainThread || process.env.HG_DECRYPT_WORKER === '0') {
    return offlineDecryptInline(spadeAB64, ctPath, outPath, directKey);
  }
  try {
    const Pool = require('./decrypt-pool');
    const r = await Pool.run('decrypt', { spadeA: spadeAB64, ctPath, outPath, directKey });
    return new DecryptOut(r.path, r.key, r.tracks, r.size);
  } catch (e) {
    // 业务错误（密钥不匹配等）原样抛出；只有线程本身不可用才回退主线程重跑
    if (e && e.fromWorker) throw e;
    Log.warn('解密线程不可用，回退主线程执行：' + (e && e.message ? e.message : e));
    return offlineDecryptInline(spadeAB64, ctPath, outPath, directKey);
  }
}

/** offlineDecrypt 的同步实现本体（在工作线程里执行）。 */
async function offlineDecryptInline(spadeAB64, ctPath, outPath, directKey) {
  // 两条取 key 路径：
  //  - 旧 App 协议：spadeA(base64) -> Spade 离线解包
  //  - openhongguo SDK：resolvePlayback 直接给出 32 位 hex 的 contentKey.key
  let key;
  if (directKey !== null && directKey !== undefined && directKey !== '') {
    key = String(directKey).trim().toLowerCase();
    if (/^[0-9a-fA-F]{64}$/.test(key)) key = key.slice(0, 32); // 兼容 64 位带盐形式
    if (!Spade.isValidKey(key)) {
      throw new Error('contentKey 非法（SDK 返回的密钥不是 32 位 hex）');
    }
  } else {
    const sp = Spade.spadeToKey(spadeAB64, 0);
    key = sp.key;
    if (!Spade.isValidKey(key)) {
      throw new Error('spade 解包失败（可能为 ver2/AES-GCM 或格式异常）');
    }
  }

  const outSize = fs.statSync(ctPath).size;

  // ---- 1. 定位并仅加载 moov 段 ----
  let analysis;
  const raf = fs.openSync(ctPath, 'r');
  try {
    const fileLen = fs.fstatSync(raf).size;
    const moov = Mp4.findMoov(new Mp4.FileHeadReader(raf), fileLen);
    if (moov === null) throw new Error('密文文件无moov 盒（不是有效的 MP4）');
    if (moov.size > 0x7FFFFFFF - 8) {
      throw new Error('moov 段异常过大，无法载入内存');
    }
    const moovBuf = Buffer.alloc(moov.size);
    readFullyAt(raf, moovBuf, moov.start);
    analysis = Mp4.analyzeEncryptedTracks(new Mp4.ByteView(moovBuf, moov.start));
  } finally {
    fs.closeSync(raf);
  }
  if (analysis.tracks.length === 0) throw new Error('密文文件无加密轨');

  // 视频轨用于 IV 自证；随后所有加密轨（视频+音频）统一用同一 content key 解密
  let video = null;
  for (const t of analysis.tracks) {
    if (t.handler === 'vide') { video = t; break; }
  }
  if (video === null) video = analysis.tracks[0];

  // ---- 2. 流式复制密文到 outPath（同路径时跳过：调用方已直接落在 outPath）----
  if (ctPath !== outPath) streamCopy(ctPath, outPath);

  // ---- 3. 逐样本原地解密 ----
  let decrypted = 0;
  // 样本缓冲取 256KB：足够覆盖绝大多数样本，又不会让并发时堆占用膨胀
  const out = fs.openSync(outPath, 'r+');
  try {
    const store = new Mp4.RafStore(out, 256 * 1024);

    // ⚠️ 必须先verify 再 decrypt：若顺序颠倒，样本 0 已是明文，
    // avccSelfOk 仍会通过，导致错误的 content key 被误判为合法。
    const cands = Mp4.trackBaseIvCandidates(video);
    const vIv = Mp4.verifyVideoIv(store, video, key, cands);
    if (vIv === null) {
      throw new Error('content key 与密文不匹配（spade 与该密文不对应，或为 ver2 视频）');
    }

    for (const t of analysis.tracks) {
      // 每条轨用各自的逐样本 IV；缺失时才回退到该轨的 base_iv
      let iv;
      if (t === video) {
        iv = vIv;
      } else {
        const tc = Mp4.trackBaseIvCandidates(t);
        iv = tc.length === 0 ? vIv : tc[0];
      }
      decrypted += Mp4.decryptTrack(store, t, key, iv).decrypted;
    }
  } finally {
    fs.closeSync(out);
  }

  // 尝试生成可播放成品：纯 JS 减壳，失败回落 ffmpeg remux；
  // 两条路都失败则保留已解密的原始容器（raw），调用方按 raw 返回。
  const playable = await toPlayable(outPath);

  return new DecryptOut(playable, key, decrypted, outSize);
}

/** 编码器描述。 */
class Encoder {
  constructor(name, args) {
    this.name = name;
    this.args = args;
  }
}

let cachedEncoder = null;
let encoderProbed = false;

/** 正则元字符转义（对齐 Java Pattern.quote 的语义）。 */
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 探测本机可用的 H.264 编码器（结果缓存）。
 * 优先级：环境变量指定 > libx264 > libopenh264 > h264_qsv / h264_v4l2m2m。
 */
function h264Encoder() {
  if (encoderProbed) return cachedEncoder;
  encoderProbed = true;

  const preset = Log.env('HG_H264_ENCODER', '').trim();
  let list = '';
  try {
    const r = spawnSync(ffmpegBin(), ['-hide_banner', '-encoders'], {
      encoding: 'utf8', maxBuffer: 8 << 20,
    });
    if (r.error) return null;
    list = r.stdout || '';
  } catch (e) {
    return null;
  }
  const fl = list;
  const has = (n) => new RegExp('\\s' + escapeRe(n) + '\\s').test(fl);

  const table = [];
  if (preset !== '' && has(preset)) {
    table.push(new Encoder(preset, []));
  } else {
    table.push(new Encoder('libx264', ['-preset', 'veryfast', '-crf', '23']));
    table.push(new Encoder('libopenh264', ['-b:v', '2500k']));
    table.push(new Encoder('h264_qsv', ['-preset', 'veryfast']));
    table.push(new Encoder('h264_v4l2m2m', []));
  }
  for (const e of table) {
    if (has(e.name)) {
      // pix_fmt 与 crf 只对 x264/openh264 有意义
      e.args.push('-pix_fmt', 'yuv420p');
      cachedEncoder = e;
      return cachedEncoder;
    }
  }
  return null;
}

/** 是否开启转码：仅 HG_TRANSCODE=1（对齐原实现的开关，默认关闭）。 */
function transcodeWanted() {
  return Log.env('HG_TRANSCODE', '') === '1';
}

/** 删除文件，失败仅忽略（调用方都已有兜底路径）。 */
function deleteQuietly(f) {
  try {
    fs.unlinkSync(f);
  } catch (ignore) {
    // 忽略
  }
}

/**
 * 生成可播放成品（同步执行）。
 *
 * <p>默认路径：纯 JS 减壳（{@link Mp4#stripEncryption}）——样本数据此时
 * 已是明文，只需从 moov 删掉加密信令盒（sinf/senc/saio/saiz/pssh）并把
 * chunk 偏移平移过来，mdat 原样拷贝，**不依赖 ffmpeg**。
 * 减壳不适用（布局异常等）或显式开启转码时，回落 ffmpeg remux；
 * 两条路都失败返回 null，由调用方保留已解密的 raw 文件。
 *
 * <p>HONGGUO_PURE_STRIP=0 可强制走 ffmpeg（A/B 对比或应急回退）。
 *
 * 本函数是内部实现：等 ffmpeg 时不阻塞事件循环，故为 async（Java 版阻塞等待）。
 */
async function toPlayable(rawPath) {
  // 纯 JS 减壳是同步拷贝整个 mdat（几十~几百 MB），同样挪到工作线程执行
  if (!isMainThread || process.env.HG_DECRYPT_WORKER === '0') return toPlayableInline(rawPath);
  try {
    const Pool = require('./decrypt-pool');
    const r = await Pool.run('playable', { rawPath });
    return r === null || r === undefined ? null : String(r);
  } catch (e) {
    if (e && e.fromWorker) return null;   // 与 toPlayableInline 内部异常返回 null 的约定一致
    Log.warn('减壳线程不可用，回退主线程执行：' + (e && e.message ? e.message : e));
    return toPlayableInline(rawPath);
  }
}

/** toPlayable 的实现本体（在工作线程里执行）。 */
async function toPlayableInline(rawPath) {
  const name = path.basename(rawPath);
  const dir = path.dirname(rawPath);
  // 对齐 Node 的 path.parse().name：先剥掉最后一段扩展名，再剥 .raw 段。
  // 顺序不能反——raw 文件名是 <vid>_<q>.raw.mp4，
  // 若只去 .raw 会得到 <vid>_<q>.raw.mp4.play.mp4 这种双后缀名。
  let stem = name;
  const dot = stem.lastIndexOf('.');
  if (dot > 0) stem = stem.substring(0, dot);
  if (stem.endsWith('.raw')) stem = stem.substring(0, stem.length - 4);
  if (stem === '') stem = name;
  const out = path.join(dir, stem + '.play.mp4');

  // 转码默认关闭（HG_TRANSCODE=1 才开）
  const want = transcodeWanted();

  // ---- 默认路径：纯 JS 减壳 ----
  if (!want && Log.env('HONGGUO_PURE_STRIP', '') !== '0') {
    try {
      if (Mp4.stripEncryption(rawPath, out)) {
        deleteQuietly(rawPath);
        return out;
      }
      Log.warn('纯 JS 减壳不适用，回落 ffmpeg remux：' + path.basename(rawPath));
    } catch (e) {
      Log.warn('纯 JS 减壳异常，回落 ffmpeg remux：' + e);
    }
  }

  const enc = want ? h264Encoder() : null;
  if (want && enc === null) {
    Log.info('HG_TRANSCODE=1 但未找到可用的 H.264 编码器，本集退回 -c copy；'
      + '若浏览器不支持 HEVC 会黑屏');
  }

  const cmd = [
    '-y', '-loglevel', 'error', '-i', rawPath,
    '-c:v', enc !== null ? enc.name : 'copy',
  ];
  if (enc !== null) cmd.push(...enc.args);
  cmd.push('-c:a', enc !== null ? 'aac' : 'copy');
  if (enc !== null) cmd.push('-b:a', '128k');
  cmd.push('-movflags', '+faststart', out);

  try {
    // stderr 已合并进 stdout：限长收集（4KB），仅失败时用于诊断——
    // 旧实现整段丢弃，remux 失败时控制台只剩「remux 失败」无线索。
    const p = spawn(ffmpegBin(), cmd, { stdio: ['ignore', 'pipe', 'pipe'] });
    const errChunks = [];
    let errLen = 0;
    const collect = (chunk) => {
      if (errLen >= 4096) return;
      const take = chunk.length > (4096 - errLen)
        ? chunk.subarray(0, 4096 - errLen) : chunk;
      errChunks.push(Buffer.from(take));
      errLen += take.length;
    };
    p.stderr.on('data', collect);
    // stdout 读掉即可，防止管道写满挂死 ffmpeg
    p.stdout.on('data', () => { /* discard */ });

    const outcome = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // 无超时的等待会让卡死的 ffmpeg 永久挂住请求线程
        try { p.kill('SIGKILL'); } catch (ignore) { /* 忽略 */ }
        resolve({ timeout: true });
      }, 60000);
      p.on('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ error: true });
      });
      p.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code });
      });
    });

    if (outcome.timeout) {
      Log.warn('ffmpeg remux 超时（60s）已强杀：' + path.basename(rawPath));
      return null;
    }
    if (outcome.error) {
      Log.warn('ffmpeg remux 异常（' + path.basename(rawPath) + '）');
      return null;
    }

    const ok = outcome.code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0;
    if (!ok) {
      const detail = Buffer.concat(errChunks).toString('utf8').trim();
      Log.warn('ffmpeg remux 失败（' + path.basename(rawPath) + '）'
        + (detail === '' ? '' : '：' + detail));
      return null;
    }
    deleteQuietly(rawPath);
    return out;
  } catch (e) {
    Log.warn('ffmpeg remux 异常（' + path.basename(rawPath) + '）：' + e);
    return null;
  }
}

// ==================== 缓存 ====================

/** 缓存路径三变体（均为字符串路径）。 */
class Paths3 {
  constructor(out, play, raw) {
    this.out = out;    // 未加密直下的成品
    this.play = play;  // 加密解密 + remux 后的成品
    this.raw = raw;    // remux 前的解密产物
  }
}

/**
 * 计算某集指定清晰度的缓存路径。
 *
 * 注意 play 路径：offlineDecrypt 末尾会 remux 出「基名.play.mp4」（并删掉 raw），
 * 而基名不含.raw 段，所以加密内容最终落盘的是 <vid>_<q>.play.mp4。
 * 三个变体都必须参与命中判定，否则加密集永远命中不了缓存。
 */
function cachePaths(vid, quality) {
  const q = (quality === null || quality === undefined) ? '' : String(quality);
  let safeQ = q.replace(/[^\w]/g, '');
  if (safeQ === '') safeQ = 'best';
  // vid 必须校验：它直接参与 path.join 拼缓存路径，而 /stream?vid=... 的入参
  // 来自请求、此前没有任何格式检查。quality 做了净化，vid 没做——
  // vid="../../server/config/apikeys" 会让 base 落到 cacheDir 之外。
  // 目前上游取址会用非法 vid 失败而拦下，但这是唯一防线，
  // 任何将来新增的直传入口都会变成任意路径读写。vid 实际只会是纯数字。
  const safeVid = String(vid === null || vid === undefined ? '' : vid);
  // 只允许字母数字下划线连字符（实际数据是纯数字串）。关键是排除路径分隔符
  // 和 '.'：'..' 与 '/'、'\' 都能把 path.join 带出 cacheDir。
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(safeVid)) throw new Error('非法 vid：' + safeVid.slice(0, 40));
  const base = path.join(cacheDir(), safeVid + '_' + safeQ);
  return new Paths3(base + '.mp4', base + '.play.mp4', base + '.raw.mp4');
}

/** 命中缓存则返回可播放文件路径，否则 null。 */
/** 成品是否含字节跳动私有 FourCC（bvc1/bvc2/bv1C/bv2C）——浏览器不认，会黑屏有声音。
 *  只扫头部（moov 通常在文件前部），命中就当坏缓存重新减壳。 */
function hasPrivateCodec(path) {
  // fd 必须在 finally 里关：原来 openSync 成功后，只要 statSync / readSync
  // 抛错（文件被并发删除、权限变化、Windows 文件锁）就永远不会 closeSync，
  // 而每个 /stream 请求都会走这条路径——播放期间点「删除缓存」、或反复拖动
  // 进度条，fd 就会一直累积到句柄耗尽。
  let fd = null;
  try {
    fd = fs.openSync(path, 'r');
    const size = Math.min(fs.statSync(path).size, 128 * 1024);
    const head = Buffer.alloc(size);
    fs.readSync(fd, head, 0, size, 0);
    for (const t of ['bvc1', 'bvc2', 'bv1C', 'bv2C']) {
      if (head.includes(Buffer.from(t))) return true;
    }
  } catch (e) { /* 读不到就当正常，交给后续流程 */ } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (ig) { /* 忽略 */ } }
  }
  return false;
}

function cachedPath(vid, quality) {
  const p = cachePaths(vid, quality);
  for (const c of [p.play, p.out, p.raw]) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).size > 0) {
        // 旧版减壳产出的私有类型成品会黑屏（有声音无画面），升级后必须作废重做
        if (c.endsWith('.play.mp4') && hasPrivateCodec(c)) {
          Log.warn('成品含私有编码类型，作废重建：' + path.basename(c));
          try { fs.unlinkSync(c); } catch (e) { /* 忽略 */ }
          continue;
        }
        return c;
      }
    } catch (e) {
      // 忽略
    }
  }
  return null;
}

/**
 * 预热失败后的最大重试次数（不含首次尝试）。
 * 取址层（AppSource）已经自带瞬时故障重试，这里只留 1 次兜底：
 * 旧实现 2 次重试 + 4s/10s 退避会长时间占住预热执行位和取址队列，
 * 用户恰好在此期间点下一集时反而被拖慢。
 */
const PREWARM_MAX_RETRIES = 1;

/** 两次预热重试之间的基础间隔（毫秒）。 */
const PREWARM_RETRY_DELAY_MS = 2000;

/** 退避 + 抖动，避免与其它请求同拍。 */
function prewarmBackoff(attempt) {
  const base = PREWARM_RETRY_DELAY_MS * Math.pow(2, attempt - 1);
  return Math.round(base + Math.random() * 800);
}

/** 预热执行体：失败时按 PREWARM_MAX_RETRIES 重试，全数失败才抛出。
 *  全程低优先级，不抢用户点播的取址位。 */
async function prewarmOnce(vid, quality) {
  let last = null;
  for (let attempt = 0; attempt <= PREWARM_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await Safeguards.sleep(prewarmBackoff(attempt));
    }
    try {
      // 预热和点播走同一条链路（SDK）：主链路是 SDK，预热用 App 会因
      // video_tab 空响应频繁失败，既浪费配额又帮不上点播的忙。
      return await ensureDecrypted(vid, quality, 'low', 'sdk');
    } catch (e) {
      // 还有一次兜底重试，首次失败只是过程，静默；
      // 真正失败由调用方记 WARN，避免点开新剧就刷一行「未完成」。
      last = e;
    }
  }
  throw last;
}

/** 取异常文案（对齐 Java e.getMessage()）。 */
function errMsg(e) {
  if (e === null || e === undefined) return 'null';
  return (e.message !== undefined && e.message !== null) ? String(e.message) : String(e);
}

/**
 * 预热执行位：有界，避免高频调用 /prewarm 时无限堆积。
 *
 * 背景：原实现每次调用 new Thread()，而每次预热都会跑完整的
 * 下载 + 解密（各自持一份样本缓冲）。高频调用会让线程数与内存同步膨胀。
 * Node 用「有界执行位 + 队列」实现同样的限流，队列写满时退化为
 * 调用方直接执行（对齐 Java 的 CallerRunsPolicy）。
 */
// 实测上游对「短时间内连续取 Key」很敏感：并发 4 会让多条预热连续取址，
// 反而抬高「App 接口未返回 data」的概率。前端现在一次预热后 5 集，仍保持并发 2：
// 5 集分 3 批、约 10 秒内下完，正常看一集的时间远超这个；调高只会招风控。
// 需要更快可用 HG_PREWARM_MAX_CONCURRENCY 覆盖（不建议超过 3）。
const PREWARM_MAX_CONCURRENCY = Log.envInt('HG_PREWARM_MAX_CONCURRENCY', 2);
const PREWARM_QUEUE_MAX = 64;
let prewarmActive = 0;
const prewarmQueue = [];

function runPrewarm(vid, quality) {
  prewarmActive++;
  prewarmOnce(vid, quality)
    .catch((e) => {
      // 预热只是提前备好下一集，失败不影响播放（点播时会重新取址），
      // 记一条 INFO 说明情况即可，不要报成故障。
      Log.info('预热未完成 ' + vid + '，点播时会自动重新获取：' + errMsg(e));
    })
    .finally(() => {
      prewarmActive--;
      const next = prewarmQueue.shift();
      if (next !== undefined) next();
    });
}

/** 预热：后台触发解密，不阻塞响应。 */
async function prewarm(vid, quality) {
  const hit = cachedPath(vid, quality);
  if (hit !== null) return 'cached';
  // 故意不等待：让解密在后台跑
  if (prewarmActive >= PREWARM_MAX_CONCURRENCY && prewarmQueue.length >= PREWARM_QUEUE_MAX) {
    // 执行位与队列都满：退化为当前调用同步执行，保证预热仍然生效
    try {
      await prewarmOnce(vid, quality);
    } catch (e) {
      // 预热只是提前备好下一集，失败不影响播放（点播时会重新取址），
      // 记一条 INFO 说明情况即可，不要报成故障。
      Log.info('预热未完成 ' + vid + '，点播时会自动重新获取：' + errMsg(e));
      return 'failed';
    }
    return 'warming';
  }
  const schedule = () => runPrewarm(vid, quality);
  if (prewarmActive < PREWARM_MAX_CONCURRENCY) schedule();
  else prewarmQueue.push(schedule);
  return 'warming';
}

/** 冷启动耗时超过这个值才打日志，避免正常命中缓存的播放刷屏。 */
const SLOW_LOG_MS = 1500;

/**
 * 打一行「缓存未命中 → 下载解密」的耗时拆解（取址 / 下载 / 解密）。
 *
 * 注意这行只代表缓存没命中走了完整流程，不代表"用户第一次播这一集"：
 * 换剧、窗口顶替、切清晰度都会让它再次出现。命中缓存时默认静默
 * （HG_STREAM_DEBUG=1 才打"缓存命中"行），所以日志里看不到命中不等于没命中。
 *
 * 只在超过 SLOW_LOG_MS 或 HG_STREAM_DEBUG=1 时输出——排查「首集很慢」时
 * 直接看这一行就知道是上游取址慢、CDN 慢，还是解密慢。
 */
function logTiming(vid, quality, parts, totalMs, sizeBytes) {
  if (Log.env('HG_STREAM_DEBUG', null) === null && totalMs < SLOW_LOG_MS) return;
  const mb = sizeBytes > 0 ? (sizeBytes / 1048576).toFixed(1) + 'MB' : '?';
  const speed = (parts.download > 0 && sizeBytes > 0)
    ? (sizeBytes / 1048576 / (parts.download / 1000)).toFixed(1) + 'MB/s'
    : '-';
  const conn = parts.connections ? '×' + parts.connections : '';
  const host = parts.host ? ' ' + parts.host : '';
  Log.info('缓存未命中，下载解密 vid=' + vid + ' q=' + quality + ' 合计' + totalMs + 'ms'
    + '（取址' + parts.fetch + 'ms 下载' + parts.download + 'ms@' + speed + conn
    + ' 解密' + parts.decrypt + 'ms）' + mb + host);
}

/** 确保某集已解密并落盘缓存，返回可播放 mp4 路径。
 *  priority 只影响「取直链」这一步在全局队列里的排队优先级。 */
/**
 * 确保某集已解密可播。
 * @param vid 旧链路是视频 vid；source='sdk' 时是 episodeId（缓存键通用）
 * @param quality 清晰度（'1080p' 或短边数值）
 * @param priority 'low' 表示后台预热
 * @param source 'app'（默认，旧 App 协议）或 'sdk'（openhongguo SDK）
 */
async function ensureDecrypted(vid, quality, priority, source) {
  const useSdk = source === 'sdk';
  fs.mkdirSync(cacheDir(), { recursive: true });
  ensureSpace();
  const p = cachePaths(vid, quality);

  const hit = cachedPath(vid, quality);
  if (hit !== null) {
    // 命中缓存是静默的（旧实现连 debug 都没有），排查「是不是一直在解密」
    // 时日志里只有解密、看不到命中，容易误判缓存没生效。开 HG_STREAM_DEBUG
    // 后打一行，平时不刷屏。
    if (Log.env('HG_STREAM_DEBUG', null) !== null) {
      Log.info('缓存命中 vid=' + vid + ' q=' + quality + ' ' + path.basename(hit));
    }
    // 命中即「正在观看」，刷新 mtime 作为 LRU 观看时间：
    // 多设备共用后端时，最近看过的排前面，最久没看的才会被 pruneCache 淘汰。
    touchWatched(vid, quality);
    // 只有残留的 raw（缺 play 成品）才需要补一次减壳/remux
    if (hit !== p.raw) return hit;
    const r = await toPlayable(p.raw);
    if (r !== null) return r;
  }

  // INFLIGHT 必须按 source 区分：预热走 App 链路、点播走 SDK 链路，
  // 两条链路对同一 vid+quality 各跑各的。旧实现只按 p.out 做 key，
  // 点播会复用预热那次失败的 Promise（错误文案 : video_tab 未返回 data，
  // 明明是 SDK 链路却报 App 的错），导致本该成功的取址跟着一起失败。
  const outKey = useSdk ? p.out + '.sdk' : p.out;
  const exist = INFLIGHT.get(outKey);
  if (exist !== undefined) return exist; // 同集同链路并发只解一次

  const task = (async () => {
    const again = cachedPath(vid, quality);
    if (again !== null && again !== p.raw) return again;

    // 分段计时：冷启动（首播）到底是卡在取址、下载还是解密，
    // 只在总耗时超过 SLOW_LOG_MS 或开了 HG_STREAM_DEBUG 时打一行，不刷屏。
    const t0 = Date.now();
    const t = useSdk ? await sdkTrack(vid, quality) : await videoTrack(vid, quality, priority);
    const tFetch = Date.now() - t0;
    if (t === null || t === undefined || t.url === null
        || t.url === undefined || t.url === '') {
      throw new Error('无直链 / video_model');
    }
    if (!t.encrypt) {
      const t1 = Date.now();
      const dl = await download(t.url, p.out);
      const tDl = Date.now() - t1;
      logTiming(vid, quality,
        { fetch: tFetch, download: tDl, decrypt: 0, connections: dl.connections, host: hostOf(t.url) },
        Date.now() - t0, t.size);
      pruneCache();
      return p.out;
    }
    // 密文直接落在 raw 路径：offlineDecrypt 原地解密后原地减壳，
    // 省去旧实现里 .enc -> raw 的那次整文件拷贝（13MB/集的纯浪费）。
    const t1 = Date.now();
    const dl = await download(t.url, p.raw);
    const tDl = Date.now() - t1;
    const t2 = Date.now();
    const r = await offlineDecrypt(t.spadeA, p.raw, p.raw, t.contentKey);
    const tDec = Date.now() - t2;
    logTiming(vid, quality,
      { fetch: tFetch, download: tDl, decrypt: tDec, connections: dl.connections, host: hostOf(t.url) },
      Date.now() - t0, t.size);
    // 减壳/remux 成功时返回 .play.mp4，失败时回退 raw
    const res = (r.path !== null && r.path !== undefined) ? r.path : p.raw;
    // 落盘完成后再清理：此时 play/raw 已是成品，不会误删半成品
    pruneCache();
    return res;
  })();
  INFLIGHT.set(outKey, task);
  try {
    return await task;
  } finally {
    INFLIGHT.delete(outKey);
  }
}

// ==================== 缓存上限清理 ====================

/**
 * 清理缓存目录，只保留最新的 limit 个成品文件。
 *
 * 按**最后修改时间**倒序保留，最旧的先删。每个 {@code <vid>_<q>} 最多留下
 * 一个成品（play > out > raw），因此实际删除数会略多于「超出的个数」。
 *
 * 两种文件不参与清理、也不会被删：
 * - {@code *.part}：下载临时文件，仍在被写；
 * - {@code *.enc}：密文临时文件，解密中且 finally 还要用。
 *
 * 上限取自 {@code runtime.cache.max_files}（配置文件，默认 CACHE_MAX_FILES），
 * 可被环境变量 {@code HONGGUO_CACHE_MAX_FILES} 覆盖；设为 0 或负数即关闭清理。
 *
 * @returns {number} 被删除的文件数
 */
/**
 * 清理缓存目录：按「体积上限 + 文件数上限」双重约束淘汰最久未看的成品。
 *
 * 两个上限**同时生效**，任一被突破就继续删：
 * - 体积上限：`runtime.cache.max_mb` / 环境变量 `HONGGUO_CACHE_MAX_MB`，默认 200MB；
 * - 文件数上限：`runtime.cache.max_files` / 环境变量 `HONGGUO_CACHE_MAX_FILES`，默认 20。
 *
 * 淘汰顺序：按**最后修改时间**（= 最近观看/落盘时间）倒序保留，最旧的先删。
 * 每个 `<vid>_<q>` 最多留一个成品（play > out > raw），所以实际删除数会略多于「超出的个数」。
 *
 * 至少保留最近 1 个文件：即使单集本身就超过 200MB 也不删它，
 * 否则会把用户正在看的那一集删掉（LRU 最新 = 正在播）。
 *
 * 两种文件不参与清理、也不会被删：
 * - {@code *.part}：下载临时文件，仍在被写；
 * - {@code *.enc}：密文临时文件，解密中且 finally 还要用。
 *
 * @param {number} [limit] 文件数上限；省略则读配置
 * @param {number} [maxBytes] 体积上限（字节）；省略则读配置
 * @returns {number} 被删除的文件数
 */
function pruneCache(limit, maxBytes) {
  const lim = cacheLimits();
  if (limit === undefined || limit === null) limit = lim.files;
  if (maxBytes === undefined || maxBytes === null) maxBytes = lim.bytes;
  // 两个上限都关闭时不做任何清理
  if (limit <= 0 && maxBytes <= 0) return 0;

  const dir = cacheDir();
  // 目录不存在说明还没落过盘，无需清理
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch (e) { isDir = false; }
  if (!isDir) return 0;

  try {
    const keepable = [];
    for (const n of fs.readdirSync(dir)) {
      // 只统计成品文件（.play.mp4 / .mp4）；.raw.mp4 也以 .mp4 结尾，故一并纳入。
      if (!n.endsWith('.play.mp4') && !n.endsWith('.mp4')) continue;
      // 跳过下载/密文临时文件，避免删掉正在写或解密仍要用的
      if (n.endsWith('.part') || n.endsWith('.enc')) continue;
      const full = path.join(dir, n);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (!st.isFile()) continue;
      keepable.push({ p: full, name: n, mtime: st.mtimeMs, size: st.size });
    }

    // 最后修改时间倒序：靠前的（最近看的）保留，靠后的（更旧）删除
    keepable.sort((a, b) => b.mtime - a.mtime);

    let kept = 0;
    let keptBytes = 0;
    let deleted = 0;
    let freedBytes = 0;
    let failed = 0;

    for (const f of keepable) {
      // 至少保留最近 1 个（正在播的那集），避免单集超限时把它删掉
      const overFiles = limit > 0 && kept >= limit;
      const overBytes = maxBytes > 0 && (keptBytes + f.size) > maxBytes;
      if (kept > 0 && (overFiles || overBytes)) {
        try {
          fs.unlinkSync(f.p);
          deleted++;
          freedBytes += f.size;
        } catch (e) {
          // 逐个打日志会在几十个文件时刷屏，这里只累计，末尾汇总一行
          failed++;
        }
        continue;
      }
      kept++;
      keptBytes += f.size;
    }

    if (failed > 0) {
      Log.warn('缓存清理：' + failed + ' 个文件删不掉（被占用或被安全策略拦截），下次会再试');
    }
    // 只有真的删了文件才打一行，方便用户确认「到底清没清」
    if (deleted > 0) {
      Log.info('缓存清理：删除 ' + deleted + ' 个文件，释放 '
        + (freedBytes / 1048576).toFixed(1) + 'MB，现占用 '
        + (keptBytes / 1048576).toFixed(1) + 'MB / 上限 '
        + (maxBytes > 0 ? (maxBytes / 1048576).toFixed(0) + 'MB' : '不限'));
    }
    return deleted;
  } catch (e) {
    // 清理是尽力而为，失败不应影响播放
    Log.warn('缓存清理失败：' + errMsg(e));
    return 0;
  }
}

/**
 * 缓存统计（供 /cache/info）。
 * 口径与 pruneCache 保持一致：只算 .mp4 成品，跳过下载中的 .part；
 * 目录不存在时返回 0，不主动创建目录（只读接口不该有副作用）。
 *
 * @returns {{files:number, bytes:number, freeBytes:number|null}}
 */
/** 当前生效的缓存上限（字节 / 文件数）。供 pruneCache 与 /cache/info 共用。
 *  环境变量优先于配置，配置优先于内置常量；<=0 表示该项不限制。 */
function cacheLimits() {
  let files = Log.env('HONGGUO_CACHE_MAX_FILES',
    Config.num('runtime.cache.max_files', CACHE_MAX_FILES));
  files = (typeof files === 'number') ? files : parseInt(String(files).trim(), 10);
  if (Number.isNaN(files)) files = Config.num('runtime.cache.max_files', CACHE_MAX_FILES);

  const mbRaw = Log.env('HONGGUO_CACHE_MAX_MB',
    Config.num('runtime.cache.max_mb', Math.round(CACHE_MAX_BYTES / 1048576)));
  let mb = (typeof mbRaw === 'number') ? mbRaw : parseInt(String(mbRaw).trim(), 10);
  if (Number.isNaN(mb)) mb = Math.round(CACHE_MAX_BYTES / 1048576);

  return { files, bytes: mb * 1048576, mb };
}

function cacheInfo() {
  const result = { files: 0, bytes: 0, freeBytes: null };
  const lim = cacheLimits();
  // 上限一并回给前端，用户能直观看到「当前占用 / 上限」，确认自动清理有没有生效
  result.limitMb = lim.mb > 0 ? lim.mb : 0;
  result.maxFiles = lim.files > 0 ? lim.files : 0;
  const dir = cacheDir();
  try { result.freeBytes = diskFreeBytes(dir); } catch (e) { /* 忽略 */ }

  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch (e) { isDir = false; }
  if (!isDir) return result;

  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.mp4') || n.endsWith('.part')) continue;
      const full = path.join(dir, n);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (!st.isFile()) continue;
      result.files++;
      result.bytes += st.size;
    }
  } catch (e) {
    Log.warn('缓存统计失败：' + errMsg(e));
  }
  return result;
}

// ==================== 环境探测 ====================

let cachedFfmpeg = null;
let cachedBundled = null;

/**
 * 决定用哪个 ffmpeg 可执行文件。
 *
 * 优先级：HG_FFMPEG / config.runtime.ffmpeg → npm 包 ffmpeg-static → PATH 里的 ffmpeg。
 *
 * 为什么要这个：托管型 Node 主机通常不给装系统包，也改不了 PATH，
 * 只能把静态版 ffmpeg 传到项目目录里。旧实现写死 spawn('ffmpeg')，
 * 这种机器上永远探测不到。
 */
function resolveFfmpeg(envValue, bundled) {
  const env = String(envValue === undefined || envValue === null ? '' : envValue).trim();
  if (env !== '') return env;
  const bin = String(bundled === undefined || bundled === null ? '' : bundled).trim();
  if (bin !== '') return bin;
  return 'ffmpeg';
}

/** 可选依赖 ffmpeg-static 提供的二进制路径（装了才用，没装返回空串）。 */
function bundledFfmpeg() {
  if (cachedBundled !== null) return cachedBundled;
  try {
    const p = require('ffmpeg-static');
    cachedBundled = typeof p === 'string' ? p : '';
  } catch (e) {
    cachedBundled = '';
  }
  return cachedBundled;
}

/** 当前使用的 ffmpeg 路径（环境变量 / 配置 / 内置包 / PATH）。 */
function ffmpegBin() {
  const fromEnv = Log.env('HONGGUO_FFMPEG', Log.env('HG_FFMPEG', ''));
  return resolveFfmpeg(fromEnv || Config.str('runtime.ffmpeg', ''), bundledFfmpeg());
}

/** ffmpeg 是否可用（同步检查一次并缓存）。 */
function ffmpegAvailable() {
  if (cachedFfmpeg !== null) return cachedFfmpeg;
  try {
    const r = spawnSync(ffmpegBin(), ['-version'], { stdio: 'ignore' });
    cachedFfmpeg = !r.error && r.status === 0;
  } catch (e) {
    cachedFfmpeg = false;
  }
  return cachedFfmpeg;
}

/** 转码是否启用（HG_TRANSCODE=1 且找到编码器）。 */
function transcodeEnabled() {
  return transcodeWanted() && h264EncoderName() !== null;
}

/** 当前实际使用的 H.264 编码器名（未启用/不可用时返回 null）。 */
function h264EncoderName() {
  if (!transcodeWanted()) return null;
  if (!ffmpegAvailable()) return null;
  const e = h264Encoder();
  return e !== null ? e.name : null;
}


/**
 * 删除指定 vid（或全部）的解密缓存。
 *
 * @param {string[]} vids 要删除的分集 vid 列表；为空且 all=false 时不做任何事
 * @param {boolean} all true 表示清空整个缓存目录里的成品文件
 * @returns {{deleted:number, freed:number}} 删除文件数与释放字节数
 */
function deleteCached(vids, all) {
  const want = new Set((vids || []).map((v) => String(v).trim()).filter((v) => v !== ''));
  const result = { deleted: 0, freed: 0, failed: [] };
  if (!all && want.size === 0) return result;

  const dir = cacheDir();
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch (e) { isDir = false; }
  if (!isDir) return result;

  for (const n of fs.readdirSync(dir)) {
    if (!n.endsWith('.mp4')) continue;
    const us = n.indexOf('_');
    const vid = us > 0 ? n.substring(0, us) : '';
    if (!all && !want.has(vid)) continue;
    const full = path.join(dir, n);
    let size = 0;
    try { size = fs.statSync(full).size; } catch (e) { continue; }
    try {
      fs.unlinkSync(full);
      result.deleted++;
      result.freed += size;
    } catch (e) {
      // 失败要能被上层看见：文件被占用 / 安全策略拦截时不能假装删掉了
      result.failed.push(n);
      Log.warn('删除缓存失败 ' + n + '：' + errMsg(e));
    }
  }
  return result;
}

/**
 * 标记「本集 + 后两集」为最近活跃（LRU 置顶），不删除任何文件。
 *
 * 2026-11-24 缓存策略改为「全局 20 个 + 按观看时间 LRU」后，这里不再删窗口外
 * 文件——多设备共用同一后端时，旧行为会让 A 设备的窗口把 B 设备正在看的剧删掉
 * （典型 bug：手机看着看着，电视端那集缓存没了）。删除统一交给 pruneCache：
 * 超过 20 个时按 mtime（= 最近观看/落盘时间）淘汰最旧的。
 *
 * 前端换集给的 vids（本集+后两集）在这里只用来 touch mtime——表示这几集是
 * "最近要看的"，让它们排在 LRU 前面，不那么早被淘汰。窗口外的文件保持原样，
 * 只有在总量超过 20 且它们最久没被看时才会被 pruneCache 收走。
 *
 * 返回结构保留兼容（deleted/freed 恒 0、kept 计入命中数），前端不读也能工作。
 *
 * @param {string[]} vids 前端给出的活跃分集 id
 * @returns {{deleted:number, freed:number, failed:string[], kept:number}}
 */
function keepWindow(vids) {
  const want = new Set((vids || []).map((v) => String(v).trim()).filter((v) => v !== ''));
  const result = { deleted: 0, freed: 0, failed: [], kept: 0 };
  if (want.size === 0) return result;

  const dir = cacheDir();
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch (e) { isDir = false; }
  if (!isDir) return result;

  const now = new Date();
  for (const n of fs.readdirSync(dir)) {
    if (!n.endsWith('.mp4')) continue;
    if (n.endsWith('.part') || n.endsWith('.enc')) continue;
    const us = n.indexOf('_');
    const vid = us > 0 ? n.substring(0, us) : '';
    if (!want.has(vid)) continue;
    let st;
    try { st = fs.statSync(path.join(dir, n)); } catch (e) { continue; }
    if (!st.isFile()) continue;
    try {
      fs.utimesSync(path.join(dir, n), now, now);
      result.kept++;
    } catch (e) {
      result.failed.push(n);
    }
  }
  return result;
}

module.exports = {
  videoTrack,
  sdkTrack,
  pickSdkStream,
  download,
  offlineDecrypt,
  // 工作线程（decrypt-worker.js）直接调用的实现本体
  offlineDecryptInline,
  toPlayableInline,
  cachePaths,
  cachedPath,
  ensureDecrypted,
  prewarm,
  pruneCache,
  keepWindow,
  cacheInfo,
  deleteCached,
  recordVidSeries,
  vidsOfSeries,
  diskFreeBytes,
  ffmpegAvailable,
  ffmpegBin,
  resolveFfmpeg,
  transcodeEnabled,
  h264EncoderName,
  DecryptOut,
  Paths3,
  CACHE_MAX_FILES,
};
