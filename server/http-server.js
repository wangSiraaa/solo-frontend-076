// 单机 HTTP 服务：零第三方依赖（Node 内置 http/fs/path/crypto）。
//  - 静态托管 public/（原生 ESM + Canvas + Worker，无打包产物）
//  - /api/* 台站、目录版本、复核单、演练管理
//  - /api/stations/:id/waveform 下发固定种子合成的二进制多通道序列

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWaveformBinary } from '../public/analysis/wave-codec.js';
import { ERROR_CODES } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
]);

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('BAD_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  // 干净 URL 映射
  let rel = urlPath;
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/review') rel = '/review.html';
  if (rel === '/legacy') rel = '/legacy.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '路径越界' });
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 不做 SPA 兜底：未命中就是 404，避免把接口路径误当页面
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `资源不存在：${urlPath}` });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME.get(ext) ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': ext === '.html' ? 'no-cache' : 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

export function createServer(store, options = {}) {
  const waveformCache = new Map(); // stationId -> Buffer（启动合成结果编码一次）

  function getWaveformBuffer(stationId) {
    if (waveformCache.has(stationId)) return waveformCache.get(stationId);
    const synth = store.network.byId.get(stationId);
    if (!synth) return null;
    const buffer = encodeWaveformBinary(synth.meta, synth.data);
    const buf = Buffer.from(buffer);
    waveformCache.set(stationId, buf);
    return buf;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method;
    const remote = req.socket.remoteAddress ?? '';

    try {
      // ---------- API ----------
      if (pathname.startsWith('/api/')) {
        // 健康检查
        if (pathname === '/api/health' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true, service: 'seismic-network-desk', seed: store.seed,
            bootedAt: store.bootedAt, currentCatalog: store.currentVersionId,
            stationCount: store.listStations().length, reviewCount: store.reviews.length,
            uptimeSec: Number(process.uptime().toFixed(1)),
          });
        }

        // 台站名录（含标定/配额运行态）
        if (pathname === '/api/stations' && method === 'GET') {
          return sendJson(res, 200, { ok: true, seed: store.seed, stations: store.listStations() });
        }

        // 波形二进制
        const wfMatch = /^\/api\/stations\/([^/]+)\/waveform$/.exec(pathname);
        if (wfMatch && method === 'GET') {
          const id = wfMatch[1];
          const buf = getWaveformBuffer(id);
          if (!buf) return sendJson(res, 404, { ok: false, code: ERROR_CODES.STATION_NOT_FOUND, message: id });
          const station = store.getStation(id);
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': buf.length,
            'cache-control': 'no-store',
            'x-seed': String(store.seed),
            'x-station-id': id,
            'x-station-name': encodeURIComponent(station?.name ?? id),
          });
          return res.end(buf);
        }

        // 目录版本
        if (pathname === '/api/catalog' && method === 'GET') {
          const v = store.getCatalog(url.searchParams.get('version'));
          if (!v) return sendJson(res, 404, { ok: false, code: ERROR_CODES.CATALOG_NOT_FOUND });
          return sendJson(res, 200, { ok: true, catalog: store.publicCatalogSummary(v) });
        }
        if (pathname === '/api/catalog/versions' && method === 'GET') {
          return sendJson(res, 200, { ok: true, current: store.currentVersionId, versions: store.listCatalogVersions() });
        }

        // 复核单台账
        if (pathname === '/api/reviews' && method === 'GET') {
          return sendJson(res, 200, { ok: true, reviews: store.listReviews(), ledger: store.verifyLedger() });
        }
        if (pathname === '/api/reviews' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = store.createReview(body);
          return sendJson(res, result.status, {
            ok: result.status === 201,
            code: result.code,
            message: result.message,
            ...(result.review ? { review: result.review, quotaRemaining: result.quotaRemaining } : {}),
            ...(result.currentVersion ? { currentVersion: result.currentVersion } : {}),
            ...(result.station ? { station: result.station } : {}),
          });
        }
        // 台账哈希链自检（必须在 /api/reviews/:id 之前匹配）
        if (pathname === '/api/reviews/verify' && method === 'GET') {
          return sendJson(res, 200, { ok: true, ledger: store.verifyLedger() });
        }
        const reviewItemMatch = /^\/api\/reviews\/([^/]+)$/.exec(pathname);
        if (reviewItemMatch) {
          const id = reviewItemMatch[1];
          if (method === 'GET') {
            const r = store.getReview(id);
            return r ? sendJson(res, 200, { ok: true, review: r })
              : sendJson(res, 404, { ok: false, code: ERROR_CODES.NOT_FOUND });
          }
          // 旧单彻底冻结：任何改/删方法一律 405（排空请求体）
          req.resume();
          res.setHeader('allow', 'GET');
          return sendJson(res, 405, {
            ok: false, code: ERROR_CODES.METHOD_NOT_ALLOWED,
            message: `复核单 ${id} 已密封落锁，不支持 ${method}`,
          });
        }

        // ---------- 本机演练管理口（仅回环） ----------
        if (pathname.startsWith('/api/admin/')) {
          if (!LOOPBACK.has(remote)) {
            return sendJson(res, 403, { ok: false, code: 'ADMIN_LOOPBACK_ONLY', message: '演练管理接口仅允许本机回环访问' });
          }
          if (pathname === '/api/admin/state' && method === 'GET') {
            return sendJson(res, 200, { ok: true, state: store.drillState() });
          }
          if (pathname === '/api/admin/reset' && method === 'POST') {
            const state = store.resetDrillState();
            return sendJson(res, 200, { ok: true, state });
          }
          if (pathname === '/api/admin/scenario/lock-quota' && method === 'POST') {
            const state = store.applyScenarioLockAndQuota();
            return sendJson(res, 200, { ok: true, state });
          }
          const flagMatch = /^\/api\/admin\/stations\/([^/]+)\/flags$/.exec(pathname);
          if (flagMatch && method === 'POST') {
            const body = await readJsonBody(req);
            const updated = store.setStationFlags(flagMatch[1], body);
            if (!updated) return sendJson(res, 404, { ok: false, code: ERROR_CODES.STATION_NOT_FOUND });
            return sendJson(res, 200, { ok: true, station: updated });
          }
          if (pathname === '/api/admin/catalog/upgrade' && method === 'POST') {
            const body = await readJsonBody(req).catch(() => ({}));
            const summary = store.upgradeCatalog(body.revisionNote);
            return sendJson(res, 201, { ok: true, catalog: summary, state: store.drillState() });
          }
          return sendJson(res, 404, { ok: false, code: ERROR_CODES.NOT_FOUND, message: `未知管理接口 ${pathname}` });
        }

        // 其他 /api 路径
        if (method !== 'GET' && method !== 'POST') {
          res.setHeader('allow', 'GET, POST');
          return sendJson(res, 405, { ok: false, code: ERROR_CODES.METHOD_NOT_ALLOWED, message: `${method} 不被支持` });
        }
        return sendJson(res, 404, { ok: false, code: ERROR_CODES.NOT_FOUND, message: `无此接口：${method} ${pathname}` });
      }

      // ---------- 静态页面与资源 ----------
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, code: ERROR_CODES.METHOD_NOT_ALLOWED });
      }
      return serveStatic(req, res, pathname);
    } catch (err) {
      if (err?.message === 'BODY_TOO_LARGE') {
        return sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE' });
      }
      if (err?.message === 'BAD_JSON') {
        return sendJson(res, 400, { ok: false, code: 'BAD_JSON', message: '请求体不是合法 JSON' });
      }
      options.logger?.('server-error', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL', message: String(err?.message ?? err) });
      else res.end();
    }
  });

  return server;
}
