/**
 * Fetch channels.
 *
 *   opencli  — preferred: drives the user's real browser through the OpenCLI
 *              browser bridge (`opencli browser <session> open/eval/close`) and
 *              returns the raw HTML of a single AO3 work page.
 *   http     — fallback: direct HTTP/2 request with an honest User-Agent.
 *
 * Rate limiting is enforced by the service layer before either channel runs.
 */
import fs from 'node:fs';
import http2 from 'node:http2';
import { randomUUID } from 'node:crypto';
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
  /bot servers are currently overloaded/i,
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

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = String(name).toLowerCase();
  const value = headers[lower] ?? headers[name];
  if (value == null) return null;
  return Array.isArray(value) ? value.join(', ') : String(value);
}

function http2RequestOnce(targetUrl, headers, timeoutMs, maxBytes, connectImpl) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    let client;
    let req;
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      try {
        req?.close();
      } catch {
        // ignore
      }
      try {
        client?.close();
      } catch {
        // ignore
      }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    try {
      client = connectImpl(url.origin);
    } catch (error) {
      reject(error);
      return;
    }
    client.on('error', (error) => finish(reject, error));
    timer = setTimeout(() => {
      const error = new Error(`AO3 request timed out after ${timeoutMs} ms`);
      error.code = 'ETIMEDOUT';
      finish(reject, error);
    }, timeoutMs);

    const requestHeaders = {
      ':method': 'GET',
      ':path': `${url.pathname}${url.search}`,
      ...headers,
    };
    try {
      req = client.request(requestHeaders);
    } catch (error) {
      finish(reject, error);
      return;
    }

    let status = 0;
    let responseHeaders = {};
    const chunks = [];
    let total = 0;
    req.on('response', (received) => {
      status = Number(received[':status']) || 0;
      responseHeaders = received;
    });
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const error = new Error('AO3 response exceeded the size limit');
        error.code = 'ETOOLARGE';
        finish(reject, error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      finish(resolve, {
        status,
        headers: responseHeaders,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    req.on('error', (error) => finish(reject, error));
    req.end();
  });
}

/**
 * Minimal HTTP/2 GET client used by the direct AO3 channel.
 * Node's fetch/undici uses HTTP/1.1; AO3/Cloudflare may tarpit HTTP/1.1
 * clients from flagged IPs instead of returning the 429 page, so we speak
 * HTTP/2 like curl does. Follows up to maxRedirects redirects.
 */
export async function http2Request(
  urlString,
  {
    headers = {},
    timeoutMs = 30000,
    maxRedirects = 5,
    maxBytes = 32 * 1024 * 1024,
    connectImpl = http2.connect,
  } = {},
) {
  let current = new URL(urlString);
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (current.protocol !== 'https:') {
      throw new Error('HTTP/2 channel only supports https URLs');
    }
    const result = await http2RequestOnce(current.href, headers, timeoutMs, maxBytes, connectImpl);
    const location = headerValue(result.headers, 'location');
    if ([301, 302, 303, 307, 308].includes(result.status) && location) {
      if (redirects === maxRedirects) break;
      current = new URL(location, current);
      continue;
    }
    return { ...result, finalUrl: current.href };
  }
  throw new Error('Too many redirects from AO3');
}

export function createHttpFetcher(config, { requestImpl = http2Request } = {}) {
  async function fetchWork(url) {
    const timeoutMs = config.httpTimeoutMs ?? 30000;
    let response;
    try {
      response = await requestImpl(url, {
        headers: {
          'user-agent': config.userAgent,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.7,zh-CN;q=0.5',
        },
        timeoutMs,
      });
    } catch (error) {
      const isTimeout =
        error?.code === 'ETIMEDOUT' ||
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' ||
        /timed out/i.test(String(error?.message || ''));
      throw new AppError(
        'FETCH_FAILED',
        isTimeout
          ? `Direct AO3 fetch timed out after ${timeoutMs} ms`
          : `Direct AO3 fetch failed: ${error?.message || error}`,
        { cause: error },
      );
    }

    const status = Number(response?.status) || 0;
    const html = typeof response?.body === 'string' ? response.body : String(response?.body ?? '');
    const finalUrl = response?.finalUrl || url;

    if (status === 429) {
      const retryAfterMs = parseRetryAfter(headerValue(response.headers, 'retry-after'));
      throw new AppError('RATE_LIMITED', 'AO3 returned HTTP 429 (Too Many Requests).', {
        retryAfterMs,
      });
    }
    if (status === 403) {
      throw new AppError('PLATFORM_BLOCKED', 'AO3 returned HTTP 403 (Forbidden / blocked).');
    }
    if (status === 404) {
      throw new AppError('NOT_FOUND', 'AO3 returned HTTP 404 for this work.');
    }
    if (status < 200 || status >= 300) {
      throw new AppError('UPSTREAM_ERROR', `AO3 returned HTTP ${status}.`);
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

    return { html, finalUrl, via: 'http' };
  }

  return { name: 'http', available: () => true, fetch: fetchWork };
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
  if (/too many requests|rate limit|429|robot|retry later|bot servers are currently overloaded/.test(lower)) {
    return new AppError('RATE_LIMITED', 'opencli reported AO3 rate limiting (429/robot page).', {
      cause: error,
    });
  }
  if (
    /forbidden|403|cloudflare|challenge|access denied|just a moment|attention required|enable javascript and cookies/.test(
      lower,
    )
  ) {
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

export function parseBrowserEvalResult(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('opencli browser eval produced empty output');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // OpenCLI may print notices around the JSON payload; find the object.
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (parsed && typeof parsed === 'object') return parsed;
  }
  throw new Error('opencli browser eval output did not contain a JSON object');
}

export function createOpencliFetcher(
  config,
  { execImpl = runExecFile, existsSyncImpl = fs.existsSync } = {},
) {
  const adapterPath = config.opencliAdapterPath;
  const available = () => Boolean(adapterPath && existsSyncImpl(adapterPath));
  const bin = config.opencliBin || 'opencli';
  const overallTimeoutMs = config.opencliTimeoutMs ?? 120000;
  const env = {
    ...process.env,
    OPENCLI_BROWSER_CONNECT_TIMEOUT: String(config.opencliConnectTimeoutSec ?? 8),
    OPENCLI_BROWSER_COMMAND_TIMEOUT: String(Math.max(5, Math.ceil(overallTimeoutMs / 1000))),
  };

  async function runOpencli(args, timeout) {
    return execImpl(bin, args, { timeout, maxBuffer: 128 * 1024 * 1024, env });
  }

  async function fetchWork(url) {
    if (!available()) {
      throw new AppError(
        'OPENCLI_UNAVAILABLE',
        `OpenCLI adapter is not installed at ${adapterPath}. Run "ao3r setup" to install it.`,
      );
    }
    // The adapter surface in OpenCLI 1.8.7 rejects AO3 navigation
    // ("Navigation rejected."), while the browser surface works. Drive the
    // browser session directly: open -> eval outerHTML -> close.
    const session = `ao3r-${randomUUID().slice(0, 8)}`;
    const evalJs =
      "(() => { const root = document.documentElement; return { url: String(window.location.href || ''), title: String(document.title || ''), html: root ? root.outerHTML : '' }; })()";
    let payload;
    let opened = false;
    try {
      await runOpencli(
        ['browser', session, 'open', url, '--window', 'background'],
        Math.min(overallTimeoutMs, 90000),
      );
      opened = true;
      const evalResult = await runOpencli(
        ['browser', session, 'eval', evalJs],
        Math.min(overallTimeoutMs, 45000),
      );
      try {
        payload = parseBrowserEvalResult(evalResult.stdout);
      } catch (error) {
        throw new AppError(
          'OPENCLI_FAILED',
          `Could not parse opencli browser eval output: ${error.message}`,
          { cause: error },
        );
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw classifyOpencliError(error, error?.stdout, error?.stderr);
    } finally {
      if (opened) {
        await runOpencli(['browser', session, 'close'], 10000).catch(() => {});
      }
    }

    if (!payload || typeof payload.html !== 'string' || !payload.html.trim()) {
      throw new AppError('OPENCLI_FAILED', 'opencli browser returned no HTML payload.');
    }
    const block = detectHtmlBlock(payload.html);
    if (block === 'PLATFORM_BLOCKED') {
      throw new AppError('PLATFORM_BLOCKED', 'AO3/Cloudflare returned a challenge page via opencli.');
    }
    if (block === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', 'AO3 returned a robot/rate-limit page via opencli.');
    }
    return {
      html: payload.html,
      finalUrl: typeof payload.url === 'string' && payload.url ? payload.url : url,
      pageTitle: typeof payload.title === 'string' ? payload.title : '',
      via: 'opencli',
    };
  }

  return { name: 'opencli', available, adapterPath, fetch: fetchWork };
}
