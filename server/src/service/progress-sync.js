'use strict';
/**
 * 跨设备观看进度同步（按「同步码」分组）。
 *
 * 设计：
 *  - 用户在「我的 → 多设备同步」里设一个同步码，手机/平板/电脑填同一个码，
 *    进度就能互相同步；没有账号体系，同步码本身就是分组标识。
 *  - 落盘 server/config/progress-sync.json，进程内单例（和 keystore 一样全量重写），
 *    结构：{ codes: { [code]: { [seriesId]: progressRecord } } }
 *  - 合并按 ts（毫秒）取新：哪台设备最近看过，就以哪台为准。
 *  - 容量上限：每个码最多 MAX_ITEMS 条、全局最多 MAX_CODES 个码，
 *    超限时按最后更新时间淘汰最旧的，避免文件无限增长。
 */

const fs = require('fs');
const path = require('path');
const Json = require('../util/json');
const Log = require('../util/log');

const STORE_FILE = path.join('server', 'config', 'progress-sync.json');
const MAX_ITEMS = 500;      // 每个同步码最多保存的剧数
const MAX_CODES = 200;      // 全局最多同步码数
const CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;  // 同步码字符集，防止路径/注入问题

class ProgressSync {
  constructor(file = STORE_FILE) {
    this.file = file;
    this.codes = new Map();   // code -> Map(seriesId -> record)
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
        const bucket = new Map();
        const rows = Json.optObj(codes[code]);
        if (rows !== null) {
          for (const sid of Object.keys(rows)) {
            const r = Json.optObj(rows[sid]);
            if (r !== null) bucket.set(sid, r);
          }
        }
        this.codes.set(code, bucket);
        this.touched.set(code, Number(Json.optStr(rows && rows.updatedAt, '0')) || Date.now());
      }
    } catch (e) {
      Log.warn('读取进度同步文件失败，使用空集合: ' + e.message);
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const codes = {};
      for (const [code, bucket] of this.codes) {
        const rows = {};
        for (const [sid, r] of bucket) rows[sid] = r;
        rows.updatedAt = String(this.touched.get(code) || Date.now());
        codes[code] = rows;
      }
      fs.writeFileSync(this.file, Json.stringifyPretty({ codes }), 'utf8');
    } catch (e) {
      Log.warn('写入进度同步文件失败（仅内存生效）: ' + e.message);
    }
  }

  /** 同步码合法性：4~32 位字母数字下划线连字符。 */
  validCode(code) {
    return CODE_RE.test(String(code || ''));
  }
  static validCode(code) {
    return CODE_RE.test(String(code || ''));
  }

  /**
   * 拉取某同步码下的全部进度。
   * @returns {{ok:boolean, error?:string, items?:object}}
   */
  get(code) {
    if (!ProgressSync.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    const bucket = this.codes.get(code);
    if (!bucket) return { ok: true, items: {} };
    const items = {};
    for (const [sid, r] of bucket) items[sid] = r;
    return { ok: true, items };
  }

  /**
   * 合并上报：records 是 { [seriesId]: progressRecord }，逐条按 ts 取新。
   * @returns {{ok:boolean, error?:string, items?:object, changed?:number}}
   */
  merge(code, records) {
    if (!ProgressSync.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    if (records === null || typeof records !== 'object' || Array.isArray(records)) {
      return { ok: false, error: '进度数据格式不正确' };
    }
    let bucket = this.codes.get(code);
    if (!bucket) {
      bucket = new Map();
      this.codes.set(code, bucket);
    }
    let changed = 0;
    for (const sid of Object.keys(records)) {
      if (!/^\d{1,30}$/.test(sid)) continue;          // series_id 必须是数字串
      const r = Json.optObj(records[sid]);
      if (r === null) continue;
      const clean = this.clean(r);
      if (clean === null) continue;
      const old = bucket.get(sid);
      if (!old || Number(clean.ts) > Number(old.ts || 0)) {
        bucket.set(sid, clean);
        changed++;
      }
    }
    // 单码容量：按 ts 保留最近 MAX_ITEMS 条
    if (bucket.size > MAX_ITEMS) {
      const sorted = Array.from(bucket.entries()).sort((a, b) => Number(b[1].ts || 0) - Number(a[1].ts || 0));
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

  /** 清空某码下的进度（「我的」页删除同步进度用）。 */
  clear(code) {
    if (!ProgressSync.validCode(code)) return { ok: false, error: '同步码格式不正确' };
    this.codes.delete(code);
    this.touched.delete(code);
    this.save();
    return { ok: true };
  }

  /** 全局码数超限：淘汰最久未活动的最多 20 个。 */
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

  /** 净化单条记录：只保留白名单字段，限制长度。 */
  clean(r) {
    const sid = String(Json.optStr(r.series_id, '') || Json.optStr(r.id, '')).trim();
    if (!/^\d{1,30}$/.test(sid)) return null;
    const ts = Number(Json.optStr(r.ts, String(Date.now())));
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return {
      id: sid,
      title: String(Json.optStr(r.title, '')).slice(0, 120),
      cover: String(Json.optStr(r.cover, '')).slice(0, 500),
      eps: Math.max(0, Math.min(100000, Number(Json.optStr(r.eps, '0')) || 0)),
      index: Math.max(0, Math.min(100000, Number(Json.optStr(r.index, '0')) || 0)),
      vid: String(Json.optStr(r.vid, '')).slice(0, 60),
      t: Math.max(0, Math.min(86400, Number(Json.optStr(r.t, '0')) || 0)),
      ts,
    };
  }
}

module.exports = new ProgressSync();
module.exports.ProgressSync = ProgressSync;
module.exports.CODE_RE = CODE_RE;
