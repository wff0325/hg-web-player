'use strict';
/**
 * 解密工作线程池：把整集解密 / 减壳这类同步重活挪出主线程事件循环。
 *
 * - 线程数默认 2（runtime.decrypt_workers 可调，上限为 CPU 核数）；
 *   线程常驻复用，避免每集都付一次 Worker 启动 + 模块加载的开销。
 * - 任务排队：线程都忙时排队等待，不丢任务。
 * - 线程异常退出：正在跑的任务立即 reject（调用方决定是否回退主线程），
 *   线程从池里移除，下次有任务再按需补一个。
 * - 用 require 而不是顶层 import，worker 里的 stream.js 不会反向加载本模块
 *   （stream.js 只在主线程的包装函数里惰性 require）。
 */
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');
const Config = require('../util/config');
const Log = require('../util/log');

const WORKER_FILE = path.join(__dirname, 'decrypt-worker.js');

function poolSize() {
  const n = Config.num('runtime.decrypt_workers', 2);
  const cores = (os.cpus() || []).length || 1;
  const want = Number.isFinite(n) && n > 0 ? Math.floor(n) : 2;
  return Math.max(1, Math.min(want, cores));
}

let workers = [];          // [{ w, busy, job }]
const queue = [];          // [{ id, msg, resolve, reject }]
let seq = 0;

function removeSlot(slot) {
  workers = workers.filter((x) => x !== slot);
}

function spawnWorker() {
  const w = new Worker(WORKER_FILE);
  const slot = { w, busy: false, job: null };
  w.on('message', (msg) => {
    const job = slot.job;
    if (!job || !msg || msg.id !== job.id) return;
    slot.job = null;
    slot.busy = false;
    if (msg.ok) job.resolve(msg.result);
    else {
      const err = new Error(msg.error || 'decrypt worker error');
      err.fromWorker = true;   // 业务错误（如密钥不匹配），调用方不要回退重跑
      job.reject(err);
    }
    drain();
  });
  const died = (err) => {
    const job = slot.job;
    slot.job = null;
    slot.busy = false;
    removeSlot(slot);
    if (job) job.reject(err instanceof Error ? err : new Error(String(err || 'decrypt worker exited')));
    drain();
  };
  w.on('error', (e) => {
    Log.warn('解密线程异常：' + (e && e.message ? e.message : e));
    died(e);
  });
  w.on('exit', (code) => {
    if (code !== 0) died(new Error('decrypt worker exit ' + code));
    else removeSlot(slot);
  });
  return slot;
}

function drain() {
  while (queue.length > 0) {
    let slot = workers.find((s) => !s.busy);
    if (!slot) {
      if (workers.length >= poolSize()) return;   // 池满了，等线程空出来
      try {
        slot = spawnWorker();
        workers.push(slot);
      } catch (e) {
        const job = queue.shift();
        job.reject(e);
        continue;
      }
    }
    const job = queue.shift();
    slot.busy = true;
    slot.job = job;
    try {
      slot.w.postMessage(job.msg);
    } catch (e) {
      slot.busy = false;
      slot.job = null;
      job.reject(e);
    }
  }
}

/** 提交一个任务。kind: 'decrypt' | 'playable'。 */
function run(kind, payload) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    queue.push({ id, msg: Object.assign({ id, kind }, payload || {}), resolve, reject });
    drain();
  });
}

/** 池状态（/health 监控用）。 */
function stats() {
  return {
    workers: workers.length,
    busy: workers.filter((s) => s.busy).length,
    queued: queue.length,
    size: poolSize(),
  };
}

module.exports = { run, stats };
