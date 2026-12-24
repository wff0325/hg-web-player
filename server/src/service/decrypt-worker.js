'use strict';
/**
 * 解密工作线程（worker_threads）。
 *
 * 为什么要有它：整集解密（逐样本 AES-CTR + 同步随机读写）和纯 JS 减壳
 * （同步拷贝整个 mdat）都是 CPU + 同步 IO 的活，放在主线程会阻塞事件循环
 * ——首播解密一集期间，首页/图片/其它请求全部排队。挪到工作线程后主线程
 * 只负责 await 结果。
 *
 * 由 decrypt-pool.js 启动；消息协议：
 *   { id, kind: 'decrypt', spadeA, ctPath, outPath, directKey }
 *   { id, kind: 'playable', rawPath }
 * 回包：{ id, ok: true, result } 或 { id, ok: false, error }
 */
const { parentPort } = require('worker_threads');
const Stream = require('./stream');

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg.id !== 'number') return;
  try {
    let result;
    if (msg.kind === 'playable') {
      result = await Stream.toPlayableInline(msg.rawPath);
    } else {
      const r = await Stream.offlineDecryptInline(msg.spadeA, msg.ctPath, msg.outPath, msg.directKey);
      result = { path: r.path, key: r.key, tracks: r.tracks, size: r.size };
    }
    parentPort.postMessage({ id: msg.id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) });
  }
});
