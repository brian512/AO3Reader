/**
 * Scrapling fetch bridge.
 *
 * Node spawns scripts/scrapling_fetch.py, which calls Scrapling's:
 *   - stealthy: StealthyFetcher.fetch (stealth Chromium/Chrome, anti-bot)
 *   - http:     Fetcher.get with browser TLS/header impersonation (curl_cffi)
 *
 * Scrapling's own retries are disabled in the Python bridge (retries=1) so
 * AO3Reader's RateLimiter is the only thing deciding when another request is
 * allowed. Rate limiting is enforced by the service layer before either
 * channel runs.
 */
import fs from 'node:fs';
import path from 'node:path';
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

function buildBridgeEnv(config) {
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    AO3R_SCRAPLING_TIMEOUT_MS: String(config.scraplingTimeoutMs ?? 60000),
    AO3R_SCRAPLING_HEADLESS: config.scraplingHeadless === false ? '0' : '1',
    AO3R_SCRAPLING_REAL_CHROME: config.scraplingRealChrome === false ? '0' : '1',
    AO3R_SCRAPLING_DISABLE_RESOURCES: config.scraplingDisableResources === false ? '0' : '1',
    AO3R_SCRAPLING_SOLVE_CLOUDFLARE: config.scraplingSolveCloudflare ? '1' : '0',
    AO3R_SCRAPLING_IMPERSONATE: config.scraplingImpersonate || 'chrome',
  };
  if (config.scraplingProxy) env.AO3R_SCRAPLING_PROXY = config.scraplingProxy;
  else delete env.AO3R_SCRAPLING_PROXY;
  if (config.scraplingUserAgent) env.AO3R_SCRAPLING_USERAGENT = config.scraplingUserAgent;
  else delete env.AO3R_SCRAPLING_USERAGENT;
  return env;
}

export function parseBridgeOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('Scrapling bridge produced empty output');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Tolerate leading warning lines from Python/Scrapling; locate the payload.
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (parsed && typeof parsed === 'object') return parsed;
  }
  throw new Error('Scrapling bridge output did not contain a JSON object');
}

function mapBridgeFailure(info, cause) {
  const kind = String(info?.kind || 'fetch_error');
  const message = String(info?.message || 'unknown Scrapling error');
  if (kind === 'unavailable') {
    return new AppError(
      'SCRAPLING_UNAVAILABLE',
      `Scrapling runtime is unavailable: ${message}. Run "npm run setup".`,
      { cause },
    );
  }
  if (kind === 'argument') {
    return new AppError('INVALID_ARGUMENT', message, { cause });
  }
  const lower = message.toLowerCase();
  if (/too many requests|rate limit|429|robot|retry later|bot servers are currently overloaded/.test(lower)) {
    return new AppError('RATE_LIMITED', `Scrapling reported AO3 rate limiting: ${message}`, { cause });
  }
  if (/forbidden|403|just a moment|challenge|attention required|enable javascript and cookies/.test(lower)) {
    return new AppError('PLATFORM_BLOCKED', `Scrapling reported AO3 access block: ${message}`, { cause });
  }
  return new AppError('SCRAPLING_FAILED', `Scrapling fetch failed (${kind}): ${message}`, { cause });
}

export function createScraplingFetcher(
  config,
  { mode = 'stealthy', execImpl = runExecFile, existsSyncImpl = fs.existsSync } = {},
) {
  const scriptPath = config.scraplingScript;
  const pythonBin = config.scraplingPython || 'python3';
  const available = () =>
    Boolean(
      scriptPath &&
        existsSyncImpl(scriptPath) &&
        (!path.isAbsolute(pythonBin) || existsSyncImpl(pythonBin)),
    );

  async function fetchWork(url) {
    if (!available()) {
      throw new AppError(
        'SCRAPLING_UNAVAILABLE',
        `Scrapling runtime not found (python: ${pythonBin}, script: ${scriptPath}). Run "npm run setup".`,
      );
    }
    const timeoutMs = config.scraplingTimeoutMs ?? 60000;
    let result;
    try {
      result = await execImpl(pythonBin, [scriptPath, mode, url], {
        timeout: timeoutMs + 15000,
        maxBuffer: 128 * 1024 * 1024,
        env: buildBridgeEnv(config),
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new AppError(
          'SCRAPLING_UNAVAILABLE',
          `Python interpreter not found: ${pythonBin}. Run "npm run setup".`,
          { cause: error },
        );
      }
      let payload = null;
      try {
        payload = parseBridgeOutput(error?.stdout);
      } catch {
        payload = null;
      }
      if (payload && payload.ok === false) {
        throw mapBridgeFailure(payload.error, error);
      }
      const isTimeout = error?.killed || /timed out|timeout/i.test(String(error?.message || ''));
      throw new AppError(
        'SCRAPLING_FAILED',
        isTimeout
          ? `Scrapling ${mode} fetch timed out after ${timeoutMs} ms`
          : `Scrapling ${mode} fetch failed: ${String(error?.stderr || error?.message || error)
              .trim()
              .slice(0, 300)}`,
        { cause: error },
      );
    }

    let payload;
    try {
      payload = parseBridgeOutput(result.stdout);
    } catch (error) {
      throw new AppError(
        'SCRAPLING_FAILED',
        `Could not parse Scrapling bridge output: ${error.message}. stderr: ${String(result.stderr || '')
          .trim()
          .slice(0, 200)}`,
        { cause: error },
      );
    }
    if (!payload.ok) throw mapBridgeFailure(payload.error || {});

    const status = Number(payload.status) || 0;
    const html = typeof payload.html === 'string' ? payload.html : '';
    const finalUrl = typeof payload.url === 'string' && payload.url ? payload.url : url;

    if (status === 429) {
      const retryAfterMs = parseRetryAfter(headerValue(payload.headers, 'retry-after'));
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
    if (!html.trim()) {
      throw new AppError('SCRAPLING_FAILED', `Scrapling ${mode} returned empty HTML.`);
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

    return { html, finalUrl, via: mode };
  }

  return { name: mode, available, pythonBin, scriptPath, fetch: fetchWork };
}

export async function checkScrapling(
  config,
  { execImpl = runExecFile, existsSyncImpl = fs.existsSync } = {},
) {
  const pythonBin = config.scraplingPython || 'python3';
  const scriptPath = config.scraplingScript;
  if (!scriptPath || !existsSyncImpl(scriptPath)) {
    throw new AppError('SCRAPLING_UNAVAILABLE', `Scrapling bridge script not found: ${scriptPath}`);
  }
  if (path.isAbsolute(pythonBin) && !existsSyncImpl(pythonBin)) {
    throw new AppError(
      'SCRAPLING_UNAVAILABLE',
      `Python interpreter not found: ${pythonBin}. Run "npm run setup".`,
    );
  }
  let result;
  try {
    result = await execImpl(pythonBin, [scriptPath, '--check'], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: buildBridgeEnv(config),
    });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new AppError(
        'SCRAPLING_UNAVAILABLE',
        `Python interpreter not found: ${pythonBin}. Run "npm run setup".`,
        { cause: error },
      );
    }
    throw new AppError(
      'SCRAPLING_UNAVAILABLE',
      `Scrapling check failed: ${String(error?.stderr || error?.message || error)
        .trim()
        .slice(0, 300)}`,
      { cause: error },
    );
  }
  let payload;
  try {
    payload = parseBridgeOutput(result.stdout);
  } catch (error) {
    throw new AppError(
      'SCRAPLING_UNAVAILABLE',
      `Scrapling check returned invalid output: ${error.message}`,
      { cause: error },
    );
  }
  if (!payload.ok) throw mapBridgeFailure(payload.error || {});
  return payload;
}
