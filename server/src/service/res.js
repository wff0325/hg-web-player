'use strict';
/**
 * HTTP 响应辅助：统一 JSON 响应、静态文件、Range 串流。
 * 对应 server/src/server.js 里的 send / serveStatic / /stream 逻辑。
 *
 * Java 的 com.sun.net.httpserver.HttpExchange 在 Node 里拆成 (req, res)：
 *   req = http.IncomingMessage，res = http.ServerResponse。
 * 因此所有辅助函数签名统一为 (req, res, ...)。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const Json = require('../util/json');
const Http = require('../util/http');

/** 一次性写完响应（JSON / 文本 / 字节）。 */
function send(req, res, status, body, headers) {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(body === null || body === undefined ? '' : String(body), 'utf8');
  const out = {};
  if (headers) {
    for (const k of Object.keys(headers)) {
      if (headers[k] !== null && headers[k] !== undefined) out[k] = String(headers[k]);
    }
  }
  const hasLen = Object.keys(out).some((k) => k.toLowerCase() === 'content-length');
  if (!hasLen) out['Content-Length'] = String(buf.length);
  res.writeHead(status, out);
  res.end(buf);
}

/** JSON 响应。 */
function json(req, res, status, obj) {
  send(req, res, status, Buffer.from(Json.stringify(obj), 'utf8'),
    headers('application/json; charset=utf-8', null));
}

/** 统一响应头（默认 JSON + 全量 CORS）。 */
function headers(contentType, cacheControl) {
  const h = {};
  h['Content-Type'] = contentType;
  h['Access-Control-Allow-Origin'] = '*';
  if (cacheControl !== null && cacheControl !== undefined) h['Cache-Control'] = cacheControl;
  return h;
}

/** 错误响应：{ detail } 或 { detail, extraKey: extraVal }。 */
function fail(req, res, status, detail, extraKey, extraVal) {
  const m = Json.obj();
  m.detail = detail;
  if (extraKey !== null && extraKey !== undefined) m[extraKey] = extraVal;
  json(req, res, status, m);
}

// ==================== 静态文件 ====================

const MIME = {};
MIME['.html'] = 'text/html; charset=utf-8';
MIME['.js'] = 'application/javascript; charset=utf-8';
MIME['.css'] = 'text/css; charset=utf-8';
MIME['.json'] = 'application/json; charset=utf-8';
MIME['.svg'] = 'image/svg+xml';
MIME['.png'] = 'image/png';
MIME['.ico'] = 'image/x-icon';
MIME['.mp4'] = 'video/mp4';
MIME['.txt'] = 'text/plain; charset=utf-8';
// APK：Android TV 端在线更新从这里下载。必须能被 isStaticPath 命中，
// 否则 4.3 设备拿不到安装包（GitHub 的 ECDSA 证书在 4.3 上握手必失败）。
MIME['.apk'] = 'application/vnd.android.package-archive';

/** 内联 favicon（SVG）。省掉一个二进制资源。 */
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
  + '<rect width="64" height="64" rx="14" fill="#e11d48"/>'
  + '<text x="32" y="44" font-size="34" font-family="sans-serif" font-weight="bold"'
  + ' text-anchor="middle" fill="#fff">红</text></svg>';

/** 判断是否前端静态资源路径。 */
function isStaticPath(pathname) {
  if (pathname === '/' || pathname === '/ui' || pathname === '/ui/') return true;
  // 客户端在线更新的版本清单：必须免鉴权。4.3 设备在「拿到 api_key 之前」
  // 就要能检查更新（首次安装/密钥轮换后都是这个场景），所以单独放行这一个
  // 路径，而不是把 .json 全放开（避免 web 目录下别的 json 被裸奔）。
  // 注意路径是 /tv/ 而不是根 /release.json：站点前面有 nginx/Plesk，
  // 根目录若存在同名文件会被 nginx 静态直出，永远到不了这里。
  if (pathname === '/tv/release.json') return true;
  // 根目录的 txt 校验文件（微信「站长认证」等平台要求把随机命名的 txt 放到
  // 网站根目录，靠它访问 https://域名/<随机>.txt 比对内容）。
  // 只放行根目录一层、且只放行 .txt：不放子目录，避免 web 下其它 txt 裸奔。
  // 不放行的话 .txt 会掉进 API 鉴权分支返回 401，平台校验必然失败。
  if (/^\/[^/]+\.txt$/i.test(pathname)) return true;
  return /\.(html|js|mjs|css|svg|png|jpg|jpeg|gif|ico|webp|woff2?|ttf|map|apk)$/i.test(pathname);
}

/** 可压缩的文本类型。图片/字体/视频本来已压缩，再压没收益还费 CPU。 */
const COMPRESSIBLE = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map',
]);

/** gzip 结果缓存：key 是「文件路径 + 修改时间 + 大小」，文件一变自动失效。
 *  静态资源是不变的大块文本，每次请求重压 208KB 的 app.js 纯属浪费 CPU。
 *  压缩走异步 zlib.gzip（libuv 线程池），不再用 gzipSync 堵住事件循环——
 *  index.html 带着注入的 __BOOT_HOME__，内容每几秒就变一次，每次都是新 key，
 *  同步压缩会在这个热点路径上反复卡住其它请求。 */
const gzCache = new Map();   // key -> Buffer
const gzInflight = new Map(); // key -> Promise<Buffer|null>（同 key 并发只压一次）
const GZ_CACHE_MAX = 64;
const ETAG_CACHE = new Map(); // key -> etag（同一份 stat 算一次就够）

function gzipCached(sig, data) {
  const hit = gzCache.get(sig);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = gzInflight.get(sig);
  if (pending !== undefined) return pending;
  const task = new Promise((resolve) => {
    zlib.gzip(data, { level: 6 }, (err, buf) => {
      if (err || !buf) { resolve(null); return; }
      if (gzCache.size > GZ_CACHE_MAX) gzCache.clear();
      gzCache.set(sig, buf);
      resolve(buf);
    });
  }).finally(() => { gzInflight.delete(sig); });
  gzInflight.set(sig, task);
  return task;
}

function fileSig(file, st) {
  return file + '|' + st.mtimeMs + '|' + st.size;
}

/** 读文件并附加 ETag / gzip / 缓存策略后发送。静态资源统一走这里。
 *  salt 是「内容之外还会影响响应体」的东西（index.html 注入的版本号）：
 *  必须并进 ETag 缓存 key，否则 app.js 改了、index.html 文件本身没动时，
 *  缓存里还是旧 ETag，浏览器带 If-None-Match 拿到 304，继续用旧页面旧版本号。 */
async function sendStaticFile(req, res, file, ext, data, rawUrl, salt) {
  const st = await fsp.stat(file);
  const sig = fileSig(file, st) + (salt ? '|' + salt : '');

  const baseTag = (() => {
    let t = ETAG_CACHE.get(sig);
    if (t === undefined) {
      t = crypto.createHash('sha1').update(data).digest('base64').slice(0, 16);
      if (ETAG_CACHE.size > 256) ETAG_CACHE.clear();
      ETAG_CACHE.set(sig, t);
    }
    return t;
  })();

  // app.js / app.css 的 URL 带内容哈希（?v=<hash>），内容一改 URL 就变，
  // 可以放心长缓存；其余文件（含 index.html）必须每次回源校验。
  const hashed = /[?&]v=[a-z0-9]{8,}/i.test(rawUrl || '');
  const cacheControl = hashed ? 'public, max-age=31536000, immutable' : 'no-cache';

  const h = headers(MIME[ext] || 'application/octet-stream', cacheControl);
  // Vary 必须无条件带上（包括 304 分支）：同一个 URL 有「gzip」和「原样」
  // 两种表示，缓存和 CDN 必须按 Accept-Encoding 分开存。
  h.Vary = 'Accept-Encoding';

  // 决定编码要在算 ETag 之前，否则 ETag 只代表明文、却同时用于 gzip 响应：
  // 客户端先用 gzip 缓存了 app.js，再用不带 gzip 的客户端（或反向代理）带
  // If-None-Match 请求，会命中同一个 ETag 拿到 304，然后按明文解析 gzip 字节，
  // 前端直接白屏/语法错误。这里给压缩表示单独的 ETag 后缀。
  let body = data;
  let compressed = false;
  if (COMPRESSIBLE.has(ext)) {
    const ae = String((req.headers && req.headers['accept-encoding']) || '');
    if (/\bgzip\b/.test(ae)) {
      const gz = await gzipCached(sig, data);
      if (gz) {
        body = gz;
        compressed = true;
        h['Content-Encoding'] = 'gzip';
      }
    }
  }
  const etag = '"' + baseTag + (compressed ? '-gz' : '') + '"';
  h.ETag = etag;

  // 条件请求命中：直接 304，零字节传输。这是重复访问最快的一条路径。
  const inm = req.headers ? req.headers['if-none-match'] : null;
  if (inm !== null && inm !== undefined) {
    const tags = String(inm).split(',');
    for (const t of tags) {
      if (t.trim() === etag) {
        res.writeHead(304, h);
        res.end();
        return;
      }
    }
  }

  send(req, res, 200, body, h);
}

/** 静态文件服务（含 SPA 回退与目录穿越防护）。 */
async function serveStatic(req, res, pathname, webDir, version, displayVer, rawUrl, extraHead) {
  if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
    send(req, res, 200, Buffer.from(FAVICON_SVG, 'utf8'),
      headers('image/svg+xml; charset=utf-8', 'max-age=604800'));
    return;
  }
  let rel = pathname;
  if (rel === '/ui' || rel === '/ui/') rel = '/index.html';
  if (rel === '/') rel = '/index.html';

  const rootBase = webDir === null || webDir === undefined
    ? path.join(process.cwd(), 'web')
    : webDir;
  const root = path.resolve(rootBase).normalize();
  const file = path.resolve(root, '.' + normalizePosix(rel)).normalize();
  if (file !== root && !file.startsWith(root + path.sep)) {
    fail(req, res, 403, 'forbidden');
    return;
  }
  // 首页注入真实版本号：把 ?v=2026xxxx 替换成前端资源的内容哈希。
  // 这样 app.js/app.css 一改，URL 就变，浏览器/CDN 缓存自动失效，
  // 不需要用户手动清缓存。传了 version 才替换，兼容其它调用方。
  // extraHead：服务端注入的首屏数据/首图 preload（见 server.js bootHeadHtml），
  // 插到 </head> 前。
  const injectHtml = (buf) => {
    let s = buf.toString('utf8');
    if (version !== null && version !== undefined && version !== '') {
      s = s.replace(/([?&]v=)2026[a-z0-9]+/gi, '$1' + version)
        .replace(/\{\{APP_VERSION\}\}/g, displayVer || String(version).slice(0, 8));
    }
    if (extraHead) s = s.replace('</head>', extraHead + '\n</head>');
    return Buffer.from(s, 'utf8');
  };
  // ETag 必须跟着注入内容变：注入的 __BOOT_HOME__ 每次数据不同，
  // 若 ETag 只按文件版本号算，浏览器会拿旧 ETag 命中 304、一直用旧数据。
  const htmlSalt = (version || '') + (extraHead
    ? '|' + crypto.createHash('sha1').update(extraHead).digest('base64').slice(0, 12) : '');
  try {
    let data = await fsp.readFile(file);
    const ext = extOf(path.basename(file));
    if (ext === '.html') data = injectHtml(data);
    await sendStaticFile(req, res, file, ext, data, rawUrl || rel,
      ext === '.html' ? htmlSalt : '');
  } catch (e) {
    // SPA 回退：无扩展名的路径一律回落到 index.html
    if (extOf(path.basename(file)) === '') {
      try {
        const idx = path.join(root, 'index.html');
        let data = await fsp.readFile(idx);
        data = injectHtml(data);
        await sendStaticFile(req, res, idx, '.html', data, rawUrl || rel, htmlSalt);
        return;
      } catch (e2) {
        // 落到 404
      }
    }
    fail(req, res, 404, 'not found');
  }
}

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.substring(i);
}

/** 规范化路径（等价 path.posix.normalize 的常见用法）。
 *
 *  反斜杠必须也当分隔符处理：原来只按 '/' 切分，'..\\..' 会被当成一个
 *  普通目录名原样保留；而 path.resolve 在 Windows 上把 '\' 当分隔符，
 *  于是 `/..\\..\\server\\config/apikeys.json` 这样的请求会逃出 web 目录。
 *  静态文件分支在鉴权之前，所以这是免鉴权读任意文件（含密钥文件）。
 *  这里统一两种分隔符，让 '..' 一定能被正确消解。 */
function normalizePosix(p) {
  const out = [];
  for (const seg of String(p).split(/[\/\\]/)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
    } else {
      out.push(seg);
    }
  }
  return '/' + out.join('/');
}

// ==================== 视频串流（支持 Range） ====================

/**
 * 已解密视频串流：支持 Range 拖动，<video> 用 ?api_key= 传密钥。
 *
 * @param file 已解密后的文件路径
 * @param vid 集号（用于内联文件名）
 * @param filename 建议文件名（中文需 RFC 5987 编码）
 */
async function streamFile(req, res, file, vid, filename) {
  let size;
  try {
    size = (await fsp.stat(file)).size;
  } catch (e) {
    fail(req, res, 404, 'not found');
    return;
  }
  const cd = 'inline; filename="' + vid + '.mp4"; filename*=UTF-8\'\''
    + Http.urlencode(filename);

  const range = req.headers ? req.headers['range'] : null;
  if (range !== null && range !== undefined && String(range).startsWith('bytes=')) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = 0;
    let end = size - 1;
    if (m) {
      const gs = m[1];
      const ge = m[2];
      if (gs !== null && gs !== undefined && gs !== '') {
        try { start = Number.parseInt(gs, 10); } catch (e) { start = 0; }
        if (Number.isNaN(start)) start = 0;
      }
      if (ge !== null && ge !== undefined && ge !== '') {
        try { end = Number.parseInt(ge, 10); } catch (e) { end = size - 1; }
        if (Number.isNaN(end)) end = size - 1;
      }
    }
    if (start < 0) start = 0;
    if (end >= size) end = size - 1;
    if (end < start) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
    const len = end - start + 1;
    const h = {};
    h['Content-Type'] = 'video/mp4';
    h['Content-Length'] = String(len);
    h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    h['Accept-Ranges'] = 'bytes';
    h['Content-Disposition'] = cd;
    h['Access-Control-Allow-Origin'] = '*';
    h['Access-Control-Expose-Headers'] = 'content-range, accept-ranges, content-length';
    res.writeHead(206, h);
    pipeRange(res, file, start, end);
    return;
  }

  const h = {};
  h['Content-Type'] = 'video/mp4';
  h['Content-Length'] = String(size);
  h['Accept-Ranges'] = 'bytes';
  h['Content-Disposition'] = cd;
  h['Access-Control-Allow-Origin'] = '*';
  h['Access-Control-Expose-Headers'] = 'content-range, accept-ranges, content-length';
  res.writeHead(200, h);
  if (size <= 0) {
    res.end();
    return;
  }
  pipeRange(res, file, 0, size - 1);
}

/** 把文件 [start, end] 字节区间写入响应流。 */
function pipeRange(res, file, start, end) {
  const rs = fs.createReadStream(file, { start, end });
  const kill = () => { try { rs.destroy(); } catch (e) { /* ignore */ } };
  rs.on('error', () => {
    kill();
    try { res.destroy(); } catch (e) { /* ignore */ }
  });
  // 客户端提前断开（拖动进度条、切集、关页面）时必须销毁读流释放文件句柄：
  // pipe 遇到目标关闭只会 unpipe，读流停在 paused 状态仍占着 fd 直到 GC。
  res.on('close', kill);
  rs.pipe(res);
}

/** 内存吃紧时释放可重建的缓存（图片/压缩/ETag 缓存会自己重新生成）。 */
function trimCaches() {
  const n = gzCache.size;
  gzCache.clear();
  ETAG_CACHE.clear();
  return n;
}

module.exports = {
  send, json, headers, fail,
  isStaticPath, serveStatic, streamFile, trimCaches,
  // 以下为内部工具，导出便于自检/复用
  MIME, FAVICON_SVG, extOf, normalizePosix,
};
