/**
 * Fetch channels.
 *
 *   opencli  — preferred: runs the private `opencli ao3 page` adapter through
 *              the user's real browser via the OpenCLI browser bridge.
 *   http     — fallback: direct fetch with an honest User-Agent. Rate limiting
 *              is enforced by the service layer before either channel runs.
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { AppError } from './errors.js';

const CHALLENGE_PATTERNS = [
  /Just a moment\.\.\./i,
  /Enable JavaScript and cookies to continue/i,
  /cf-browser-verification/i,
  /Attention Required!\s*\|\s*Cloudflare/i,
];

const ROBOT_PATTERNS = [
  /systems think you may be a robot/i,
  /Too Many Requests/i,
  /rate limit exceeded/i,
  /Retry later/i,
];

export function detectHtmlBlock(html) {
  const text = String(html || '');
  // A normal work page may discuss these phrases in its prose; only treat
  // them as a block page when the page is not an AO3 work container.
  const looksLikeWork = /id\s*=\s*["']workskin["']/i.test(text);
  for (const pattern of CHALLENGE_PATTERNS) {
    if (pattern.test(text) && !looksLikeWork) return 'PLATFORM_BLOCKED';
  }
  if (!looksLikeWork) {
    for (const pattern of ROBOT_PATTERNS) {
      if (pattern.test(text)) return 'RATE_LIMITED';
    }
  }
  return null;
}

export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const seconds = Number.parseInt(raw, 10);
    return Number.isFinite(seconds) ? Math.min(seconds * 1000, 24 * 60 * 60 * 1000) : null;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - now), 24 * 60 * 60 * 1000);
  return null;
}

export function createHttpFetcher(config, { fetchImpl = globalThis.fetch } = {}) {
  async function fetchWork(url) {
    const timeoutMs = config.httpTimeoutMs ?? 30000;
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': config.userAgent,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.7,zh-CN;q=0.5',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(
        'FETCH_FAILED',
        isTimeout
          ? `Direct AO3 fetch timed out after ${timeoutMs} ms`
          : `Direct AO3 fetch failed: ${error?.message || error}`,
        { cause: error },
      );
    }

    let html = '';
    try {
      html = await response.text();
    } catch (error) {
      throw new AppError('FETCH_FAILED', `Reading AO3 response body failed: ${error?.message || error}`, {
        cause: error,
      });
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'));
      throw new AppError('RATE_LIMITED', 'AO3 returned HTTP 429 (Too Many Requests).', {
        retryAfterMs,
      });
    }
    if (response.status === 403) {
      throw new AppError('PLATFORM_BLOCKED', 'AO3 returned HTTP 403 (Forbidden / blocked).');
    }
    if (response.status === 404) {
      throw new AppError('NOT_FOUND', 'AO3 returned HTTP 404 for this work.');
    }
    if (!response.ok) {
      throw new AppError('UPSTREAM_ERROR', `AO3 returned HTTP ${response.status}.`);
    }

    const block = detectHtmlBlock(html);
    if (block === 'PLATFORM_BLOCKED') {
      throw new AppError(
        'PLATFORM_BLOCKED',
        'AO3/Cloudflare returned a browser challenge page instead of the work.',
      );
    }
    if (block === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', 'AO3 returned a robot/rate-limit page.');
    }

    return { html, finalUrl: response.url || url, via: 'http' };
  }

  return { name: 'http', available: () => true, fetch: fetchWork };
}

export function parseOpencliRows(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('opencli produced empty output');
  const tryParse = (text) => JSON.parse(text);
  try {
    const parsed = tryParse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') return [parsed];
  } catch {
    // OpenCLI may print notices before the JSON payload; find the payload.
  }
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start !== -1 && end > start) {
    const parsed = tryParse(raw.slice(start, end + 1));
    if (Array.isArray(parsed)) return parsed;
  }
  throw new Error('opencli output did not contain a JSON array');
}

function classifyOpencliError(error, stdout, stderr) {
  const code = error?.code;
  const message = `${error?.message || ''}\n${stderr || ''}\n${stdout || ''}`;
  const lower = message.toLowerCase();
  if (code === 'ENOENT') {
    return new AppError('OPENCLI_UNAVAILABLE', 'opencli binary was not found on PATH.', { cause: error });
  }
  if (
    /not connected|browser bridge|extension|daemon|econnrefused|no browser|browser session|failed to connect|connect timeout|timed out waiting|not running/.test(
      lower,
    )
  ) {
    return new AppError(
      'OPENCLI_UNAVAILABLE',
      'OpenCLI browser bridge is not connected (Chrome/extension unavailable).',
      { cause: error },
    );
  }
  if (/too many requests|rate limit|429|robot|retry later/.test(lower)) {
    return new AppError('RATE_LIMITED', 'opencli reported AO3 rate limiting (429/robot page).', {
      cause: error,
    });
  }
  if (/forbidden|403|cloudflare|challenge|access denied|just a moment|attention required|enable javascript and cookies/.test(lower)) {
    return new AppError('PLATFORM_BLOCKED', 'opencli reported AO3 access block (403/challenge).', {
      cause: error,
    });
  }
  const isTimeout = error?.killed || /timed out|timeout/.test(lower);
  const detail = String(stderr || error?.message || 'unknown error')
    .trim()
    .split('\n')
    .slice(-3)
    .join(' ');
  return new AppError(
    'OPENCLI_FAILED',
    isTimeout ? `opencli ao3 page timed out: ${detail}` : `opencli ao3 page failed: ${detail}`,
    { cause: error },
  );
}

function runExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function createOpencliFetcher(config, { execImpl = runExecFile, existsSyncImpl = fs.existsSync } = {}) {
  const adapterPath = config.opencliAdapterPath;
  const available = () => Boolean(adapterPath && existsSyncImpl(adapterPath));

  async function fetchWork(url) {
    if (!available()) {
      throw new AppError(
        'OPENCLI_UNAVAILABLE',
        `OpenCLI adapter is not installed at ${adapterPath}. Run "ao3r setup" to install it.`,
      );
    }
    const timeoutMs = config.opencliTimeoutMs ?? 120000;
    const env = {
      ...process.env,
      OPENCLI_BROWSER_CONNECT_TIMEOUT: String(config.opencliConnectTimeoutSec ?? 8),
      OPENCLI_BROWSER_COMMAND_TIMEOUT: String(Math.max(5, Math.ceil(timeoutMs / 1000))),
    };
    let stdout = '';
    let stderr = '';
    try {
      const result = await execImpl(
        config.opencliBin || 'opencli',
        ['ao3', 'page', url, '-f', 'json'],
        { timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, env },
      );
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (error) {
      throw classifyOpencliError(error, error?.stdout, error?.stderr);
    }

    let rows;
    try {
      rows = parseOpencliRows(stdout);
    } catch (error) {
      throw new AppError(
        'OPENCLI_FAILED',
        `Could not parse opencli output: ${error.message}. stderr: ${String(stderr || '').trim().slice(0, 200)}`,
        { cause: error },
      );
    }
    const row = rows[0];
    if (!row || typeof row.html !== 'string' || !row.html.trim()) {
      throw new AppError('OPENCLI_FAILED', 'opencli ao3 page returned no HTML payload.');
    }
    const block = detectHtmlBlock(row.html);
    if (block === 'PLATFORM_BLOCKED') {
      throw new AppError('PLATFORM_BLOCKED', 'AO3/Cloudflare returned a challenge page via opencli.');
    }
    if (block === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', 'AO3 returned a robot/rate-limit page via opencli.');
    }
    return {
      html: row.html,
      finalUrl: typeof row.url === 'string' && row.url ? row.url : url,
      pageTitle: typeof row.title === 'string' ? row.title : '',
      via: 'opencli',
    };
  }

  return { name: 'opencli', available, adapterPath, fetch: fetchWork };
}
