'use strict';
/**
 * 跨设备数据同步（按「同步码」分组，kind 区分数据类型）。
 *
 * 三类数据：
 *  - history：观看进度 {seriesId: {id,title,cover,eps,index,vid,t,ts}}
 *  - favs：收藏     {seriesId: {id,title,cover,eps,ts}}
 *  - resv：预约     {seriesId: {..., at, nextId, nextTitle, online}}
 *
 * 用户在「我的 → 多设备同步」设一个同步码，手机/平板/电脑填同一个码，
 * 三类数据就能互相同步；没有账号体系，同步码本身就是分组标识。
 *
 * 落盘 server/config/progress-sync.json，进程内单例（和 keystore 一样全量重写）。
 * 存储结构：{codes: {[code]: {history:{}, favs:{}, resv:{}}}}
 * 兼容旧版：旧文件里 codes[code] 直接是 records map（无 history/favs/resv 键），
 *           加载时自动包成 {history: 旧数据, favs:{}, resv:{}}。
 *
 * 合并按 ts（毫秒，预约用 at 兜底）取新：哪台设备最近操作，就以哪台为准。
 * 容量上限：每个桶最多 MAX_ITEMS 条、全局最多 MAX_CODES 个码，超限按最后活动淘汰。
 */

const fs = require('fs');
const path = require('path');
const Json = require('../util/json');
const Log = require('../util/log');

const STORE_FILE = path.join('server', 'config', 'progress-sync.json');
const MAX_ITEMS = 500;      // 每个桶最多保存的条数
const MAX_CODES = 200;      // 全局最多同步码数
const KINDS = ['history', 'favs', 'resv'];
const CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;  // 同步码字符集，防止路径/注入问题

class ProgressSync {
  constructor(file = STORE_FILE) {
    this.file = file;
    this.codes = new Map();   // code -> {history:Map, favs:Map, resv:Map}
    this.touched = new Map(); // code -> 最后活动时间（毫秒），用于淘汰
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = Json.parseObject(fs.readFileSync(this.file, 'utf8'));
      const codes = Json.optObj(raw.codes);
      if (codes === null) return;
      for (const code of Object.keys(codes)) {
        if (!CODE_RE.test(code)) continue;
        const val = Json.optObj(codes[code]);
        if (val === null) continue;
        const buckets = {};
        // 旧格式：codes[code] 直接是 seriesId -> record，没有 kind 键
        const legacy = !KINDS.some((k) => Object.prototype.hasOwnProperty.call(val, k));
        for (const kind of KINDS) {
          const bucket = new Map();
          const src = legacy ? (kind === 'history' ? val : {}) : Json.optObj(val[kind]);
          if (src !== null) {
            for (const sid of Object.keys(src)) {
              if (!/^\d{1,30}$/.test(sid)) continue;   // 跳过 updatedAt 等非 series_id 键
              const r = Json.optObj(src[sid]);
              if (r !== null) bucket.set(sid, r);
            }
          }
          buckets[kind] = bucket;
        }
        this.codes.set(code, buckets);
        let last = 0;
        for (const kind of KINDS) {
          for (const r of buckets[kind].values()) {
            const t = Number(r.ts || r.at || 0);
            if (t > last) last = t;
          }
        }
        this.touched.set(code, last || Date.now());
      }
    } catch (e) {
      Log.warn('读取同步文件失败，使用空集合: ' + e.message);
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const codes = {};
      for (const [code, buckets] of this.codes) {
        const outer = {};
        for (const kind of KINDS) {
          const rows = {};
          for (const [sid, r] of buckets[kind]) rows[sid] = r;
          outer[kind] = rows;
        }
        outer.updatedAt = String(this.touched.get(code) || Date.now());
        codes[code] = outer;
      }
      fs.writeFileSync(this.file, Json.stringifyPretty({ codes }), 'utf8');
    } catch (e) {
      Log.warn('写入同步文件失败（仅内存生效）: ' + e.message);
    }
  }

  validCode(code) {
    return CODE_RE.test(String(code || ''));
  }
  static validCode(code) {
    return CODE_RE.test(String(code || ''));
  }
  static validKind(kind) {
    return KINDS.indexOf(String(kind || '')) >= 0;
  }

  bucketFor(code, kind) {
    const k = ProgressSync.validKind(kind) ? kind : 'history';
    let buckets = this.codes.get(code);
    if (!buckets) {
      buckets = { history: new Map(), favs: new Map(), resv: new Map() };
      this.codes.set(code, buckets);
    }
    if (!buckets[k]) buckets[k] = new Map();
    return buckets[k];
  }

  /** 拉取某码某类的全部数据。
   *
   *  必须走只读路径：原来这里用 bucketFor，而它会无条件把新码写进 this.codes。
   *  于是 GET 一个从不存在的码也会永久占一个槽位，而 pruneCodes 只在 merge 里
   *  调用，GET 完全不淘汰——MAX_CODES=200 形同虚设。码只要匹配
   *  /^[A-Za-z0-9_-]{4,32}$/，刷不同随机码就能把 codes 撑到几万个；
   *  save() 又会把整个 codes 对象 JSON.stringify 后同步写盘，
   *  每次上报都要序列化几 MB 并阻塞事件循环。 */
  get(code, kind) {
    if (!this.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    const buckets = this.codes.get(code);
    // 没这个码：直接返回空，不写入（见上方说明）。返回结构与正常路径保持一致。
    if (!buckets) return { ok: true, items: {} };
    const bucket = buckets[ProgressSync.validKind(kind) ? kind : 'history'];
    if (!bucket) return { ok: true, items: {} };
    const items = {};
    for (const [sid, r] of bucket) items[sid] = r;
    return { ok: true, items };
  }

  /**
   * 合并上报：records 是 { [seriesId]: record }，逐条按 ts/at 取新。
   */
  merge(code, kind, records) {
    if (!this.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    if (records === null || typeof records !== 'object' || Array.isArray(records)) {
      return { ok: false, error: '数据格式不正确' };
    }
    const bucket = this.bucketFor(code, kind);
    let changed = 0;
    for (const sid of Object.keys(records)) {
      if (!/^\d{1,30}$/.test(sid)) continue;          // series_id 必须是数字串
      const r = Json.optObj(records[sid]);
      if (r === null) continue;
      // 预约记录的 value 里没有 id/series_id（seriesId 是外层 key），
      // 这里把 key 注入进去，否则 clean() 取不到 sid 会把整条丢掉。
      const clean = this.clean(r, sid);
      if (clean === null) continue;
      const old = bucket.get(sid);
      const oldTs = old ? Number(old.ts || old.at || 0) : 0;
      if (!old || Number(clean.ts) > oldTs) {
        bucket.set(sid, clean);
        changed++;
      }
    }
    if (bucket.size > MAX_ITEMS) {
      const sorted = Array.from(bucket.entries())
        .sort((a, b) => Number(b[1].ts || b[1].at || 0) - Number(a[1].ts || a[1].at || 0));
      const keep = new Map(sorted.slice(0, MAX_ITEMS));
      bucket.clear();
      for (const [k, v] of keep) bucket.set(k, v);
    }
    this.touched.set(code, Date.now());
    this.pruneCodes();
    this.save();
    const items = {};
    for (const [sid, r] of bucket) items[sid] = r;
    return { ok: true, items, changed };
  }

  /** 清空某码（全部 kind）；传 kind 则只清该类。 */
  clear(code, kind) {
    if (!this.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    if (ProgressSync.validKind(kind)) {
      const buckets = this.codes.get(code);
      if (buckets) buckets[kind] = new Map();
    } else {
      this.codes.delete(code);
      this.touched.delete(code);
    }
    this.save();
    return { ok: true };
  }

  pruneCodes() {
    if (this.codes.size <= MAX_CODES) return;
    const sorted = Array.from(this.codes.keys())
      .sort((a, b) => (this.touched.get(a) || 0) - (this.touched.get(b) || 0));
    const drop = sorted.slice(0, this.codes.size - MAX_CODES + 20);
    for (const code of drop) {
      this.codes.delete(code);
      this.touched.delete(code);
    }
  }

  /** 净化单条记录：白名单字段 + 长度限制。预约记录额外保留 next* 字段。 */
  clean(r, fallbackSid) {
    const sid = String(Json.optStr(r.series_id, '') || Json.optStr(r.id, '')
      || Json.optStr(fallbackSid, '')).trim();
    if (!/^\d{1,30}$/.test(sid)) return null;
    const tRaw = Json.optStr(r.ts, Json.optStr(r.at, String(Date.now())));
    const ts = Number(tRaw);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const rec = {
      id: sid,
      title: String(Json.optStr(r.title, '')).slice(0, 120),
      cover: String(Json.optStr(r.cover, '')).slice(0, 500),
      eps: Math.max(0, Math.min(100000, Number(Json.optStr(r.eps, '0')) || 0)),
      index: Math.max(0, Math.min(100000, Number(Json.optStr(r.index, '0')) || 0)),
      vid: String(Json.optStr(r.vid, '')).slice(0, 60),
      t: Math.max(0, Math.min(86400, Number(Json.optStr(r.t, '0')) || 0)),
      ts,
    };
    // 删除标记（墓碑）：取消收藏/预约/历史时上报，让其它设备同步删除
    if (r.deleted === true) rec.deleted = true;
    // 预约独有字段
    if (r.nextId !== undefined) rec.nextId = String(Json.optStr(r.nextId, '')).slice(0, 30);
    if (r.nextNum !== undefined) rec.nextNum = Math.max(0, Math.min(1000, Number(Json.optStr(r.nextNum, '0')) || 0));
    if (r.nextTitle !== undefined) rec.nextTitle = String(Json.optStr(r.nextTitle, '')).slice(0, 120);
    if (r.nextCover !== undefined) rec.nextCover = String(Json.optStr(r.nextCover, '')).slice(0, 500);
    if (r.base !== undefined) rec.base = String(Json.optStr(r.base, '')).slice(0, 120);
    if (r.num !== undefined) rec.num = Math.max(0, Math.min(1000, Number(Json.optStr(r.num, '0')) || 0));
    if (r.kind !== undefined) rec.kind = String(Json.optStr(r.kind, '季')).slice(0, 10);
    if (r.at !== undefined) rec.at = Math.max(0, Number(Json.optStr(r.at, '0')) || 0);
    if (r.online !== undefined) rec.online = !!r.online;
    return rec;
  }
}

module.exports = new ProgressSync();
module.exports.ProgressSync = ProgressSync;
module.exports.CODE_RE = CODE_RE;
module.exports.KINDS = KINDS;
