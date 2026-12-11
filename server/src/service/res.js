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

/** 静态文件服务（含 SPA 回退与目录穿越防护）。 */
async function serveStatic(req, res, pathname, webDir, version, displayVer) {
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
  const injectVersion = (buf) => {
    if (version === null || version === undefined || version === '') return buf;
    const s = buf.toString('utf8')
      .replace(/([?&]v=)2026[a-z0-9]+/gi, '$1' + version)
      .replace(/\{\{APP_VERSION\}\}/g, displayVer || String(version).slice(0, 8));
    return Buffer.from(s, 'utf8');
  };
  try {
    let data = await fsp.readFile(file);
    const ext = extOf(path.basename(file));
    if (ext === '.html') data = injectVersion(data);
    send(req, res, 200, data, headers(MIME[ext] || 'application/octet-stream', null));
  } catch (e) {
    // SPA 回退：无扩展名的路径一律回落到 index.html
    if (extOf(path.basename(file)) === '') {
      try {
        let data = await fsp.readFile(path.join(root, 'index.html'));
        data = injectVersion(data);
        send(req, res, 200, data, headers(MIME['.html'], null));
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

/** 规范化 POSIX 路径（等价 path.posix.normalize 的常见用法）。 */
function normalizePosix(p) {
  const out = [];
  for (const seg of String(p).split('/')) {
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
  rs.on('error', () => {
    try { res.destroy(); } catch (e) { /* ignore */ }
  });
  rs.pipe(res);
}

module.exports = {
  send, json, headers, fail,
  isStaticPath, serveStatic, streamFile,
  // 以下为内部工具，导出便于自检/复用
  MIME, FAVICON_SVG, extOf, normalizePosix,
};
