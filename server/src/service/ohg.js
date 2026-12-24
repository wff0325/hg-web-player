'use strict';
/**
 * openhongguo SDK 桥接层。
 *
 * 后端是 CommonJS，而 SDK 是 ESM-only 且加载一个 Go 编译的 wasm。Node 的 CJS
 * 可以用动态 import() 加载 ESM，因此这里把 SDK 包 vendor 在 <root>/vendor/openhongguo，
 * 进程内只加载一次 wasm、只创建一个 client（设备档案共用同一份）。
 *
 * 设计要点：
 *   1) 设备档案落在 server/config/ohg-anonymous.json，受 web-sync 的 DENY 保护，
 *      不会被内置更新覆盖；两台不同机器各自注册自己的匿名设备。
 *   2) 所有方法统一包装：SDK 抛 OpenhongguoError（带 code/retryable），这里转成
 *      { ok, data, error } 形式，HTTP 层据此决定状态码。
 *   3) 失败自动重试交给 SDK（retryAttempts + deviceResets）。
 */
const path = require('path');
const fs = require('fs');
const Config = require('../util/config');
const Log = require('../util/log');
// PR beilunyang/openhongguo#25 修复：SDK 的 video_model/v1 请求在 wasm 里
// 无条件删掉了 x-medusa，服务端自 11-23 起对缺该头的播放请求回 200/0B。
// 用已验证的签名实现在 transport 层重签这一条请求（不改 wasm）。
const VideoModelV1 = require('../core/video-model-v1');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const ENTRY = path.join(ROOT, 'vendor', 'openhongguo', 'index.js').replace(/\\/g, '/');
const PROFILE = path.join(ROOT, 'server', 'config', 'ohg-anonymous.json');
// 磁盘缓存：进程重启后仍命中，消除首页 ~8s 的冷启动（榜单/分类/批量详情）。
// 落在 server/config/ 下，受 web-sync 的 DENY 保护，不会被内置更新覆盖。
const DISK_CACHE = path.join(ROOT, 'server', 'config', 'ohg-cache.json');

let clientPromise = null;
let sdkModule = null;
const patchStats = { patched: 0, failed: 0 };

/**
 * 构造带 PR#25 修复的 transport。
 *
 * SDK 的 wasm 里 SignPlaybackPOST 无条件 delete("x-medusa")（v0.4.1 的旧行为），
 * 而服务端 11-23 起要求 video_model/v1 必须带 x-medusa（真机布局、字段21=369），
 * 否则一律 200/0B。这里在请求发出前把这条请求用已验证的签名重签：
 *  - 端点固定为 video_model/v1；
 *  - 身份沿用 SDK 自己请求里的 device_id/iid/cdid/Cookie（与档案一致）；
 *  - 已独立探针实测：重签后 SDK resolvePlayback 拿到 5 档 bytevc1 + 内容密钥。
 * 其它请求（目录/搜索/注册/player/v1）原样透传，不受影响。
 *
 * 2026-11-25 起 vendor 的 wasm 已用 J3n5en/openhongguo@fix/playback-medusa
 * 重新打包（SDK 原生在 video_model/v1 上签 x-medusa，真机布局字段21=369），
 * 不再需要本补丁，故默认关闭。仅当新 SDK 取址失败时，设 HG_SDK_V1_PATCH_ON=1
 * 可临时开启旧重签兜底；HG_SDK_V1_PATCH_OFF 仍可强制关闭二者做对照。
 */
function patchedTransport(base) {
  if (Log.env('HG_SDK_V1_PATCH_OFF', null) !== null) return base;
  if (Log.env('HG_SDK_V1_PATCH_ON', null) === null) return base; // 新 SDK 已自带修复，默认不重签
  return async (req) => {
    const isV1 = /\/novel\/player\/video_model\/v1\//.test(String(req.url || ''));
    if (!isV1) return base(req);
    try {
      const q = new URL(String(req.url)).searchParams;
      let vid = q.get('video_id');
      if (!vid) {
        try {
          const bodyObj = JSON.parse(Buffer.from(req.body || []).toString('utf8'));
          vid = bodyObj.video_id;
        } catch (e) { /* 下面用兜底 vid */ }
      }
      if (!vid) return base(req);   // 拿不到 vid 就不改，交给 SDK 原样处理
      const identity = {
        device_id: q.get('device_id') || '',
        iid: q.get('iid') || '',
        cdid: q.get('cdid') || '',
        cookie: req.headers && (req.headers.Cookie || req.headers.cookie) || '',
      };
      if (!identity.device_id || !identity.iid) return base(req);
      const rebuilt = VideoModelV1.buildRequest(String(vid), identity, Date.now());
      patchStats.patched++;
      const out = await base({
        url: rebuilt.url, method: 'POST', headers: rebuilt.headers, body: rebuilt.body,
      });
      if (Log.env('HG_SDK_DEBUG', null) !== null) {
        Log.info('SDK video_model/v1 已按 PR#25 重签 vid=' + vid
          + ' did=' + identity.device_id + ' bytes=' + (out.body ? out.body.length : 0));
      }
      return out;
    } catch (e) {
      // 重签失败不要打断 SDK：回退到原请求，由 SDK 自己的重试机制处理
      patchStats.failed++;
      Log.warn('SDK video_model/v1 重签失败，回退原请求：' + (e && e.message ? e.message : e));
      return base(req);
    }
  };
}

/** SDK 取址修复统计（供 /health 或诊断）。 */
function patchInfo() { return Object.assign({}, patchStats); }

/** 运行时代数：recycleRuntime 时 +1，import 的 URL 带上它绕过 ESM 模块缓存，
 *  让旧 wasm 实例整体变成垃圾被回收。 */
let sdkGen = 0;
let lastRecycleAt = 0;

/** 主动触发一次 V8 全量 GC（回收 wasm 内存用）。
 *  Node 默认没开 --expose-gc，但可以用 v8.setFlagsFromString + vm 拿到 gc()。
 *  拿不到就静默放弃，交给 V8 自己回收。 */
let forceGcFn = null;
function forceGc() {
  try {
    if (forceGcFn === null) {
      const v8 = require('v8');
      const vm = require('vm');
      v8.setFlagsFromString('--expose_gc');
      forceGcFn = vm.runInNewContext('gc') || false;
    }
    if (typeof forceGcFn === 'function') forceGcFn();
  } catch (e) { /* 忽略 */ }
}

/**
 * 回收 SDK 运行时（wasm 内存只增不减的唯一解法）。
 *
 * 为什么需要：SDK 是 Go 编译的 wasm，线性内存只能增长、Go GC 之后也不会
 * 还给系统。服务跑久了、解析过大量大 JSON（批量详情/榜单）后，进程 RSS 会
 * 涨到两三百 MB 且永不回落（实测线上 RSS 330MB 时 V8 堆才 18MB，大头全是
 * wasm 内存）。这里丢弃当前 client 与 wasm 实例，下次调用重新 import 一个新
 * 实例（URL 加 ?g=代数），旧实例无引用后被 GC 释放。
 * 设备档案走文件（ohg-anonymous.json），新实例读到同一身份，不需要重新注册。
 * 正在飞的调用各自持有旧 client 引用，会自然跑完，不受影响。
 * @returns {boolean} 是否真的执行了回收（没有 client 时返回 false）
 */
function recycleRuntime(reason) {
  if (!clientPromise) return false;
  const old = sdkModule;
  clientPromise = null;
  sdkModule = null;
  sdkGen += 1;
  lastRecycleAt = Date.now();
  Log.info('SDK 运行时回收' + (reason ? '（' + reason + '）' : '') + '：下次请求重新加载 wasm');
  // 关键：让旧模块自己丢掉 runtime 引用（ESM 模块缓存一直持有模块命名空间，
  // 只换 import 的 URL 旧 wasm 实例还是被模块里的 runtime 变量引着，回收不了）
  try { if (old && typeof old.resetRuntime === 'function') old.resetRuntime(); } catch (e) { /* 忽略 */ }
  // 等正在飞的旧调用跑完，再主动 GC 两次把旧 wasm 实例连同线性内存还给系统
  const t1 = setTimeout(() => {
    forceGc();
    const t2 = setTimeout(forceGc, 1000);
    if (t2.unref) t2.unref();
  }, 3000);
  if (t1.unref) t1.unref();
  return true;
}

/** 懒加载 SDK：首次调用时加载 wasm 并创建 client，之后复用。 */
async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const sdk = await import('file://' + ENTRY + '?g=' + sdkGen);
      sdkModule = sdk;
      fs.mkdirSync(path.dirname(PROFILE), { recursive: true });
      const client = await sdk.createClient({
        profile: sdk.fileProfileStore(PROFILE),
        transport: patchedTransport(sdk.nodeTransport({ timeoutMs: 30000 })),
        retryAttempts: 3,
        deviceResets: 2,
        timeoutMs: 30000,
      });
      return client;
    })().catch((e) => {
      clientPromise = null; // 允许下次重试
      throw e;
    });
  }
  return clientPromise;
}

/**
 * 上游返回的「匿名响应为空」错误。
 *
 * 2026-12-04 实测：服务进程长时间运行（十几个小时）后，SDK client 内部的
 * 匿名设备上下文会失效，所有 getSeries/listEpisodes 等匿名请求都返回 HTTP 200
 * 空体，SDK 抛 ErrAnonymousLimited（"openhongguo: anonymous response was empty"）。
 * 同一时刻用**同一份设备档案**新起一个进程却完全正常——说明问题在进程内的
 * client 状态，不在设备档案、也不在网络。
 *
 * 典型用户症状：预约的下一季上线后点进去报「接口异常」（502）。
 * 老季因为命中磁盘缓存所以没事，新季必须现取就踩中。
 */
function isAnonymousEmpty(e) {
  const msg = String(e === undefined || e === null ? '' : (e.message || e));
  return /anonymous response was empty/i.test(msg)
    || String((e && e.code) || '') === 'ANONYMOUS_EMPTY';
}

/** SDK 调用统一入口：命中「匿名响应为空」时重建 client 再试一次。
 *  重建 client 会重新读设备档案、重新初始化 SDK 内部状态，等于把进程内
 *  失效的匿名上下文复位；同时清掉内存缓存里的坏结果，避免下次又命中。 */
async function callSdk(m, args) {
  try {
    const c = await getClient();
    return await c[m](...args);
  } catch (e) {
    if (!isAnonymousEmpty(e)) throw e;
    // 这是自动恢复动作，且「新季暂无分集」时每次都会走到，属于正常分支；
    // 用 INFO + debug 开关，别在控制台刷 WARN 吓人。
    if (Log.env('HG_STREAM_DEBUG', null) !== null) {
      Log.info('SDK 匿名响应为空（' + m + '），重建客户端后重试一次');
    }
    clientPromise = null;
    // 内存缓存里的坏结果（如果有）一并失效（连同体积计数一起清零，
    // 否则 cacheBytes 只增不减，之后每次写入都会被误判超限把缓存清到只剩 1 条）
    cache.clear();
    cacheBytes = 0;
    const c2 = await getClient();
    return c2[m](...args);
  }
}

/** 生成一个可 await 的代理：ohg.search(...) -> Promise<原始数据>。 */
const METHODS = [
  'discover', 'search', 'suggest', 'hotSearch', 'searchCues', 'newReleases',
  'getSeries', 'getSeriesBatch', 'listEpisodes', 'listDanmaku', 'seasons',
  'seriesRecommend', 'getAlbum', 'shortRank', 'shortFilterPanel', 'shortFilter',
  'ranking', 'rankRows', 'rankGroups', 'person', 'personWorks', 'categories',
  'categoryLanding', 'resolvePlayback', 'resetDevice',
];
// AsyncGenerator 方法（翻页遍历）需单独包装成 async generator，不能当普通 Promise 方法。
const GENERATORS = ['discoverAll', 'searchAll'];

/* ---------------- 内存缓存 ----------------
 * SDK 每次调用都要打上游（签名 + JSON 解析，单趟 0.7~1.5s）。榜单/分类/详情
 * 这类数据分钟级不变，缓存起来可让「再次加载」秒回。
 * - 不缓存 resolvePlayback：contentKey 与设备强绑定且服务端限流，每次必须现取。
 * - 同 key 并发去重：首页同时拉三个频道时，重复的 getSeriesBatch 只打一次。
 */
const CACHE_TTL = {
  hotSearch: 10 * 60e3, searchCues: 10 * 60e3, rankGroups: 10 * 60e3,
  shortFilterPanel: 10 * 60e3, categories: 10 * 60e3, categoryLanding: 5 * 60e3,
  shortRank: 3 * 60e3, rankRows: 3 * 60e3, ranking: 3 * 60e3,
  shortFilter: 3 * 60e3, discover: 3 * 60e3, search: 2 * 60e3, suggest: 2 * 60e3,
  newReleases: 5 * 60e3,
  getSeries: 5 * 60e3, getSeriesBatch: 5 * 60e3, listEpisodes: 5 * 60e3,
  seasons: 5 * 60e3, getAlbum: 5 * 60e3, seriesRecommend: 5 * 60e3,
  person: 5 * 60e3, personWorks: 5 * 60e3, listDanmaku: 5 * 60e3,
};
const NO_CACHE = new Set(['resolvePlayback', 'resetDevice']);
const cache = new Map();        // key -> { at, value, size }
const inflight = new Map();     // key -> Promise
let cacheHits = 0;
let cacheMisses = 0;

/**
 * 缓存体积上限（内存与磁盘共用）。
 *
 * 只限条数是不够的：getSeriesBatch 一条就可能包含几十部剧的完整详情（几 MB），
 * 500 条累积下来磁盘 ohg-cache.json 会涨到近百兆（实测 86MB）。
 * 这里按估算字节数淘汰，最旧的先走；可用 runtime.sdk_cache_max_mb 调整。
 */
const CACHE_MAX_ENTRIES = 500;
function cacheMaxBytes() {
  // 默认 12MB（原来 24MB）：内存里除了缓存值本身还存了一份落盘用的 JSON 字符串，
  // 实际占用约 2 倍；512MB 的小容器上要留出余量给 wasm 运行时。
  const mb = Number(Config.num('runtime.sdk_cache_max_mb', 12));
  return (Number.isFinite(mb) && mb > 0 ? mb : 12) * 1048576;
}
/** 估算一条缓存值占用的字节数（JSON 序列化长度，够用且稳定）。 */
function approxSize(v) {
  try {
    return JSON.stringify(v).length;
  } catch (e) {
    return 1024;   // 无法序列化时按 1KB 粗估，避免统计失真
  }
}
let cacheBytes = 0;

/* ---------------- 磁盘缓存（冷启动提速） ----------------
 * 榜单/分类/批量详情这些首页数据分钟级不变，且每次进程重启都要重新拉，
 * 是「首页冷启动 8 秒」的主因。把内存缓存按 TTL 落盘，重启后直接命中。
 * - 只落 CACHE_TTL 里声明的方法；resolvePlayback 等 NO_CACHE 永不落盘。
 * - 落盘节流 1 秒，原子写（临时文件 + rename），避免半截 JSON。
 * - 恢复时按磁盘保存时间重新计算 TTL：过期的直接丢弃。
 * - 磁盘 TTL 与内存 TTL 独立，用 runtime.sdk_disk_cache_ttl_hours 可调（默认 6h）。
 */
const DISK_FLUSH_MS = 2000;   // 落盘节流 2 秒：缓存文件 10MB+，每次 flush 都要整包 stringify
let diskDirty = false;
let diskTimer = null;
let diskLoaded = false;
let diskEntries = 0;
let diskSaveCount = 0;

function diskTtlMs() {
  const h = Number(Config.num('runtime.sdk_disk_cache_ttl_hours', 6));
  return h * 3600e3;   // 0 = 关闭磁盘缓存（落盘与恢复都跳过）
}

function diskLoad() {
  if (diskLoaded) return;
  diskLoaded = true;
  if (diskTtlMs() <= 0) return;   // 显式关闭
  try {
    if (!fs.existsSync(DISK_CACHE)) return;
    const raw = JSON.parse(fs.readFileSync(DISK_CACHE, 'utf8'));
    const rows = Array.isArray(raw && raw.entries) ? raw.entries : [];
    const ttl = diskTtlMs();
    const now = Date.now();
    for (const row of rows) {
      if (!row || typeof row.k !== 'string' || !row.v) continue;
      if (typeof row.t !== 'number' || now - row.t >= ttl) continue; // 磁盘过期
      // 恢复进内存时把 at 记为 now，让内存 TTL 重新计时；磁盘 TTL 已在上行把关。
      // 体积优先用落盘时记下的 s：缓存文件上限 24MB，重新 JSON.stringify 一遍
      // 每条都要遍历对象，启动时整包恢复会白等好几百毫秒（同步阻塞事件循环）。
      const sz = (typeof row.s === 'number' && row.s > 0) ? row.s : approxSize(row.v);
      cache.set(row.k, { at: now, value: row.v, size: sz });
      cacheBytes += sz;
      diskEntries++;
    }
    if (rows.length) Log.info('SDK 磁盘缓存已加载 ' + diskEntries + ' 条（首页冷启动可直接命中）');
  } catch (e) {
    // 缓存损坏不影响启动，当作没有缓存
    Log.warn('SDK 磁盘缓存读取失败（忽略）：' + (e && e.message ? e.message : e));
  }
}

let diskWriting = false;
function diskFlush() {
  diskTimer = null;
  if (diskWriting) { scheduleDiskFlush(); return; }   // 上一次还在写，稍后再刷
  if (!diskDirty || diskTtlMs() <= 0) { diskDirty = false; return; }
  diskDirty = false;
  try {
    const now = Date.now();
    const maxBytes = cacheMaxBytes();
    const entries = [];
    let bytes = 0;
    // 按写入顺序（旧→新）遍历，先收集再按体积从旧往新截断，
    // 保证落盘文件不超过上限（内存已限，这里是双保险，防止重启前堆量）。
    // 每条用 cachePut 时已经序列化好的 json（entry.json），不再整包重新 stringify
    // ——14MB 缓存整包 stringify 要 40ms+，每 2 秒一次会卡住事件循环。
    for (const [k, hit] of cache) {
      const m = k.split(':', 1)[0];
      if (!CACHE_TTL[m] || NO_CACHE.has(m)) continue;
      let ej = hit.json;
      if (typeof ej !== 'string') {
        try { ej = JSON.stringify(hit.value); } catch (e) { continue; }
        hit.json = ej;   // 磁盘恢复进来的条目：序列化一次后缓存复用
      }
      entries.push({ k, t: now, s: hit.size || ej.length, json: ej });
      bytes += hit.size || 0;
    }
    let from = 0;
    while (from < entries.length - 1 && bytes > maxBytes) {
      bytes -= entries[from].s;
      from++;
    }
    const kept = entries.slice(from);
    const tmp = DISK_CACHE + '.tmp';
    const json = '{"saved_at":' + now + ',"entries":['
      + kept.map((e) => '{"k":' + JSON.stringify(e.k) + ',"t":' + e.t + ',"v":' + e.json + ',"s":' + e.s + '}').join(',')
      + ']}';
    // 异步写盘：缓存文件 10MB+，同步写会卡住事件循环；写入期间有新数据就再排一次。
    diskWriting = true;
    fs.mkdir(path.dirname(DISK_CACHE), { recursive: true }, (mkErr) => {
      if (mkErr) { diskWriting = false; Log.warn('SDK 磁盘缓存落盘失败（忽略）：' + mkErr.message); return; }
      fs.writeFile(tmp, json, (wErr) => {
        if (wErr) { diskWriting = false; Log.warn('SDK 磁盘缓存落盘失败（忽略）：' + wErr.message); return; }
        fs.rename(tmp, DISK_CACHE, (rErr) => {
          diskWriting = false;
          if (rErr) { Log.warn('SDK 磁盘缓存落盘失败（忽略）：' + rErr.message); return; }
          diskEntries = kept.length;
          diskSaveCount++;
          if (diskDirty) scheduleDiskFlush();
        });
      });
    });
  } catch (e) {
    diskWriting = false;
    Log.warn('SDK 磁盘缓存落盘失败（忽略）：' + (e && e.message ? e.message : e));
  }
}

function scheduleDiskFlush() {
  diskDirty = true;
  if (diskTimer !== null) return;
  diskTimer = setTimeout(diskFlush, DISK_FLUSH_MS);
  if (diskTimer.unref) diskTimer.unref();
}

function cacheKey(m, args) {
  try { return m + ':' + JSON.stringify(args); } catch (e) { return m + ':' + String(args); }
}

/** 过期后还能兜底多久（stale-while-revalidate）：
 *  TTL 过了但没老到这个上限的旧值照常先返回，同时后台刷新。
 *  上游一次 1.5~4s，TTL 一过就干等，就是「过一会儿再打开首页要转半天」的根因。 */
const STALE_MAX = 30 * 60e3;

/** 取缓存。返回 { value, stale }：value 为 undefined 表示没有可用值。 */
function cacheGet(key, ttl) {
  if (!diskLoaded) diskLoad();
  const hit = cache.get(key);
  if (hit === null || hit === undefined) return { value: undefined, stale: false };
  const age = Date.now() - hit.at;
  if (age < ttl) { cacheHits++; return { value: hit.value, stale: false }; }
  if (age < STALE_MAX) return { value: hit.value, stale: true };   // 过期兜底
  // 彻底过期删除：必须同时扣掉体积，否则 cacheBytes 只增不减，
  // 攒到超过上限后每次写入都会把别的条目全淘汰掉，缓存退化到只剩 1 条
  // （线上实测：entries 恒为 1、命中率 55%、每次刷新首页要等 4~6 秒）。
  cacheBytes -= hit.size || 0;
  if (cacheBytes < 0) cacheBytes = 0;
  cache.delete(key);
  return { value: undefined, stale: false };
}

function cachePut(key, value) {
  const m = key.split(':', 1)[0];
  // 只有声明 TTL 的方法才落盘；resolvePlayback 等敏感数据不碰磁盘
  const diskEligible = !!(CACHE_TTL[m] && !NO_CACHE.has(m));
  let size;
  let json = null;
  if (diskEligible) {
    // 落盘条目在这里序列化一次并存下来（diskFlush 直接拼字符串），
    // 避免每次落盘把整个 14MB 缓存重新 JSON.stringify 一遍卡住事件循环
    try { json = JSON.stringify(value); size = json.length; } catch (e) { size = approxSize(value); json = null; }
  } else {
    size = approxSize(value);
  }
  const old = cache.get(key);
  if (old) cacheBytes -= old.size || 0;
  cache.set(key, { at: Date.now(), value, size, json });
  cacheBytes += size;
  // 双重上限：条数 500 + 体积（默认 24MB）。任一超出就从最旧的开始淘汰，
  // 但至少留 1 条，避免单条超大把缓存清空。
  const maxBytes = cacheMaxBytes();
  while (cache.size > 1 && (cache.size > CACHE_MAX_ENTRIES || cacheBytes > maxBytes)) {
    const k = cache.keys().next().value;
    const v = cache.get(k);
    cacheBytes -= (v && v.size) || 0;
    cache.delete(k);
  }
  if (cacheBytes < 0) cacheBytes = 0;
  if (diskEligible) scheduleDiskFlush();
}

/** 后台静默刷新：不 await、失败吞掉，旧值已经先给前端了。 */
function refreshInBackground(m, args, key) {
  if (inflight.has(key)) return;
  cacheMisses++;
  const task = (async () => {
    const value = await callSdk(m, args);
    cachePut(key, value);
    return value;
  })();
  inflight.set(key, task);
  task.catch(() => {}).finally(() => { inflight.delete(key); });
}

const api = {};
for (const m of METHODS) {
  api[m] = async (...args) => {
    const ttl = CACHE_TTL[m];
    if (!ttl || NO_CACHE.has(m)) {
      return callSdk(m, args);
    }
    const key = cacheKey(m, args);
    const got = cacheGet(key, ttl);
    if (got.value !== undefined) {
      if (got.stale) refreshInBackground(m, args, key);   // 先给旧值，后台换新
      return got.value;
    }
    // 同 key 正在飞行的请求直接复用
    const flying = inflight.get(key);
    if (flying !== undefined) return flying;
    cacheMisses++;
    const task = (async () => {
      const value = await callSdk(m, args);
      cachePut(key, value);
      return value;
    })();
    inflight.set(key, task);
    try { return await task; } finally { inflight.delete(key); }
  };
}

/** 缓存统计（供 /health 与验证用）。 */
function cacheStats() {
  return { entries: cache.size, hits: cacheHits, misses: cacheMisses,
    disk_entries: diskEntries, disk_saves: diskSaveCount,
    hitRate: cacheHits + cacheMisses > 0
      ? Math.round(cacheHits * 100 / (cacheHits + cacheMisses)) + '%' : '0%' };
}

/** wasm 运行时回收状态（/health 监控用）。 */
function runtimeInfo() {
  return {
    gen: sdkGen,
    last_recycle_s: lastRecycleAt ? Math.round((Date.now() - lastRecycleAt) / 1000) : null,
  };
}

/** 清空缓存（内置更新后或手动刷新用）。 */
function cacheClear() {
  cache.clear(); cacheBytes = 0; cacheHits = 0; cacheMisses = 0;
  // 同时清磁盘，避免更新后仍命中旧版数据
  try {
    if (fs.existsSync(DISK_CACHE)) fs.unlinkSync(DISK_CACHE);
    diskEntries = 0;
  } catch (e) { /* 忽略 */ }
}
for (const m of GENERATORS) {
  api[m] = async function* (...args) {
    const c = await getClient();
    for await (const item of c[m](...args)) yield item;
  };
}

/** 把 SDK 错误转成稳定结构，供 HTTP 层统一处理。 */
function normalizeError(e) {
  if (!e) return { code: 'UNKNOWN', message: 'unknown error', retryable: false, retryAfterMs: 0 };
  return {
    code: String(e.code || 'UNKNOWN'),
    message: String(e.message || e),
    retryable: e.retryable === true,
    retryAfterMs: Number(e.retryAfterMs || 0),
  };
}

/** 搜索筛选项常量（真人剧/漫剧/AI剧/影视剧/未看过）。 */
function searchFilters() {
  return sdkModule ? sdkModule.SearchFilter : {
    ShortPlay: 'content_type_short_play',
    Comic: 'content_type_dynamic_comic',
    AIComic: 'content_type_ai_dynamic_comic',
    Film: 'content_type_long_video',
    Unwatched: 'search_range_unread',
  };
}

/** 是否加载成功（供 /health 展示）。 */
function ready() {
  return clientPromise !== null;
}

/** 重启设备（用户主动换号）。 */
async function resetDevice() {
  await api.resetDevice();
  return true;
}

module.exports = Object.assign({}, api, {
  getClient,
  normalizeError,
  searchFilters,
  ready,
  resetDevice,
  cacheStats,
  cacheClear,
  patchInfo,
  recycleRuntime,
  runtimeInfo,
  // 启动时先把磁盘缓存读进内存：否则第一次请求才同步读+parse 整包（最多 24MB），
  // 那一瞬间事件循环被堵住，首屏反而更慢。
  preload: diskLoad,
  profilePath: PROFILE,
  methods: METHODS.concat(GENERATORS),
});
