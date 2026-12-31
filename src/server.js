/**
 * Local WebUI + JSON API server.
 * Binds to 127.0.0.1 by default. Mutating API calls require JSON and a
 * same-origin request so other websites cannot trigger AO3 fetches.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, toAppError } from './errors.js';
import { isValidWorkId, isValidSeriesId } from './url.js';
import { exportWork, exportSeries } from './exporter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(here, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, error) {
  const appError = toAppError(error);
  const headers = {};
  const json = appError.toResponseJSON();
  if (json.error.retryAfterSeconds != null) {
    headers['Retry-After'] = String(json.error.retryAfterSeconds);
  }
  sendJson(res, appError.httpStatus, json, headers);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(text);
}

async function readJsonBody(req, limitBytes = 16 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new AppError('INVALID_ARGUMENT', 'Request body is too large', { httpStatus: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError('INVALID_ARGUMENT', 'Request body must be valid JSON');
  }
}

function assertJsonPost(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new AppError('INVALID_ARGUMENT', 'Content-Type must be application/json', {
      httpStatus: 415,
    });
  }
  const origin = req.headers.origin;
  if (origin) {
    const expected = `http://${req.headers.host}`;
    if (origin !== expected) {
      throw new AppError('INVALID_ARGUMENT', 'Cross-origin request rejected', { httpStatus: 403 });
    }
  }
}

function sendExport(res, exported, asciiName) {
  res.writeHead(200, {
    'Content-Type': exported.mime,
    'Content-Length': Buffer.byteLength(exported.content, 'utf8'),
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(exported.content);
}

async function serveStatic(req, res, pathname, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed\n');
    return;
  }
  let relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  if (!relative || relative.includes('\0') || relative.split(/[\\/]/).includes('..')) {
    sendText(res, 404, 'Not Found\n');
    return;
  }
  const resolved = path.resolve(publicDir, relative);
  if (resolved !== publicDir && !resolved.startsWith(`${publicDir}${path.sep}`)) {
    sendText(res, 404, 'Not Found\n');
    return;
  }
  let data;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    data = await fs.readFile(resolved);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') {
      sendText(res, 404, 'Not Found\n');
      return;
    }
    throw error;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(data);
}

export function createServer({ service, publicDir = DEFAULT_PUBLIC_DIR } = {}) {
  if (!service) throw new Error('createServer requires a service');

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (pathname === '/api/status' && req.method === 'GET') {
        const status = await service.status();
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (pathname === '/api/works' && req.method === 'GET') {
        const works = await service.listWorks();
        const series = await service.listSeries();
        sendJson(res, 200, {
          ok: true,
          count: works.length,
          seriesCount: series.length,
          works,
          series,
        });
        return;
      }

      if (pathname === '/api/works' && req.method === 'POST') {
        assertJsonPost(req);
        const body = await readJsonBody(req);
        if (typeof body.url !== 'string' || !body.url.trim()) {
          throw new AppError('INVALID_ARGUMENT', 'url is required');
        }
        const refresh = body.refresh === true;
        const via = typeof body.via === 'string' && body.via ? body.via : null;
        const result = await service.ensureTarget(body.url, { refresh, via });
        if (result.type === 'series') {
          sendJson(res, 200, {
            ok: true,
            type: 'series',
            fromCache: result.fromCache,
            fetchedVia: result.fetchedVia,
            fallback: Boolean(result.fallback),
            series: result.series,
            works: result.works,
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          type: 'work',
          fromCache: result.fromCache,
          fetchedVia: result.fetchedVia,
          fallback: Boolean(result.fallback),
          work: result.work,
        });
        return;
      }

      const exportMatch = pathname.match(/^\/api\/works\/([^/]+)\/export$/);
      if (exportMatch && req.method === 'GET') {
        const workId = decodeURIComponent(exportMatch[1]);
        if (!isValidWorkId(workId)) {
          throw new AppError('INVALID_URL', `Invalid work id: "${workId}"`);
        }
        const work = await service.getWork(workId);
        if (!work) {
          throw new AppError('NOT_FOUND', `Work ${workId} is not in the local library.`, {
            httpStatus: 404,
          });
        }
        const format = (url.searchParams.get('format') || 'txt').toLowerCase();
        const exported = exportWork(work, format);
        sendExport(res, exported, `ao3-${workId}.${exported.extension}`);
        return;
      }

      const seriesExportMatch = pathname.match(/^\/api\/series\/([^/]+)\/export$/);
      if (seriesExportMatch && req.method === 'GET') {
        const seriesId = decodeURIComponent(seriesExportMatch[1]);
        if (!isValidSeriesId(seriesId)) {
          throw new AppError('INVALID_URL', `Invalid series id: "${seriesId}"`);
        }
        const data = await service.getSeries(seriesId);
        if (!data) {
          throw new AppError('NOT_FOUND', `Series ${seriesId} is not in the local library.`, {
            httpStatus: 404,
          });
        }
        const format = (url.searchParams.get('format') || 'txt').toLowerCase();
        const exported = exportSeries(data.series, data.works, format);
        sendExport(res, exported, `ao3-series-${seriesId}.${exported.extension}`);
        return;
      }

      const seriesMatch = pathname.match(/^\/api\/series\/([^/]+)$/);
      if (seriesMatch && req.method === 'GET') {
        const seriesId = decodeURIComponent(seriesMatch[1]);
        if (!isValidSeriesId(seriesId)) {
          throw new AppError('INVALID_URL', `Invalid series id: "${seriesId}"`);
        }
        const data = await service.getSeries(seriesId);
        if (!data) {
          throw new AppError('NOT_FOUND', `Series ${seriesId} is not in the local library.`, {
            httpStatus: 404,
          });
        }
        sendJson(res, 200, { ok: true, series: data.series, works: data.works });
        return;
      }

      const workMatch = pathname.match(/^\/api\/works\/([^/]+)$/);
      if (workMatch && req.method === 'GET') {
        const workId = decodeURIComponent(workMatch[1]);
        if (!isValidWorkId(workId)) {
          throw new AppError('INVALID_URL', `Invalid work id: "${workId}"`);
        }
        const work = await service.getWork(workId);
        if (!work) {
          throw new AppError('NOT_FOUND', `Work ${workId} is not in the local library.`, {
            httpStatus: 404,
          });
        }
        sendJson(res, 200, { ok: true, work });
        return;
      }

      if (pathname.startsWith('/api/')) {
        throw new AppError('NOT_FOUND', `Unknown API endpoint: ${req.method} ${pathname}`, {
          httpStatus: 404,
        });
      }

      await serveStatic(req, res, pathname, publicDir);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const appError = toAppError(error);
      if (appError.code === 'INTERNAL') {
        console.error(`[ao3r] server error: ${appError.message}`);
      }
      sendError(res, appError);
    }
  });
}

export async function startServer({ service, config, publicDir = DEFAULT_PUBLIC_DIR, port, host } = {}) {
  const listenPort = port ?? config?.port ?? 4173;
  const listenHost = host ?? config?.host ?? '127.0.0.1';
  const server = createServer({ service, publicDir });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, listenHost);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : listenPort;
  const displayHost = listenHost === '::' || listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost;
  return { server, port: actualPort, host: listenHost, url: `http://${displayHost}:${actualPort}` };
}
