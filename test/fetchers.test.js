import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkScrapling,
  createScraplingFetcher,
  detectHtmlBlock,
  parseBridgeOutput,
  parseRetryAfter,
} from '../src/fetchers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeScriptSource = await fs.readFile(
  path.join(here, '..', 'scripts', 'scrapling_fetch.py'),
  'utf8',
);

const bridgeConfig = {
  scraplingPython: '/fake/python',
  scraplingScript: '/fake/scrapling_fetch.py',
  scraplingTimeoutMs: 5000,
  scraplingHeadless: true,
  scraplingRealChrome: true,
  scraplingDisableResources: true,
  scraplingSolveCloudflare: false,
  scraplingImpersonate: 'chrome',
  scraplingProxy: '',
  scraplingUserAgent: '',
};

const okPayload = (overrides = {}) =>
  JSON.stringify({
    ok: true,
    status: 200,
    url: 'https://archiveofourown.org/works/1?view_full_work=true&view_adult=true',
    html: '<html><div id="workskin">ok</div></html>',
    headers: { 'content-type': 'text/html' },
    ...overrides,
  });

test('detectHtmlBlock distinguishes real work pages from block pages', () => {
  assert.equal(
    detectHtmlBlock('<html><body><div id="workskin"><p>Just a moment... in a story</p></div></body></html>'),
    null,
  );
  assert.equal(detectHtmlBlock('<html><head><title>Just a moment...</title></head></html>'), 'PLATFORM_BLOCKED');
  assert.equal(detectHtmlBlock('<html><body>Retry later</body></html>'), 'RATE_LIMITED');
  assert.equal(
    detectHtmlBlock(
      '<html><body>The bot servers are currently overloaded, please try again later. Our systems think you may be a robot.</body></html>',
    ),
    'RATE_LIMITED',
  );
  assert.equal(parseRetryAfter('120'), 120000);
  assert.equal(parseRetryAfter(''), null);
  const future = new Date(Date.now() + 5000).toUTCString();
  const parsed = parseRetryAfter(future);
  assert.ok(parsed >= 3000 && parsed <= 6000);
});

test('Scrapling bridge script hard-disables retries and restricts AO3 hosts', () => {
  const retriesMatches = bridgeScriptSource.match(/"retries":\s*1/g) || [];
  assert.equal(retriesMatches.length, 2, 'both StealthyFetcher and Fetcher must pass retries=1');
  assert.match(bridgeScriptSource, /archiveofourown\.org/);
  assert.match(bridgeScriptSource, /StealthyFetcher/);
  assert.match(bridgeScriptSource, /Fetcher\.get/);
  assert.match(bridgeScriptSource, /--check/);
});

test('Scrapling fetcher supports stealthy and http modes and passes bridge env', async () => {
  const calls = [];
  const makeFetcher = (mode, payload = okPayload()) =>
    createScraplingFetcher(bridgeConfig, {
      mode,
      existsSyncImpl: () => true,
      execImpl: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: `Scrapling log line\n${payload}`, stderr: 'INFO: fetched' };
      },
    });

  const stealthy = makeFetcher('stealthy');
  assert.equal(stealthy.available(), true);
  const target = 'https://archiveofourown.org/works/1?view_full_work=true&view_adult=true';
  const stealthyResult = await stealthy.fetch(target);
  assert.equal(stealthyResult.via, 'stealthy');
  assert.match(stealthyResult.html, /workskin/);
  assert.equal(calls[0].file, '/fake/python');
  assert.deepEqual(calls[0].args, ['/fake/scrapling_fetch.py', 'stealthy', target]);
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_TIMEOUT_MS, '5000');
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_HEADLESS, '1');
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_REAL_CHROME, '1');
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_DISABLE_RESOURCES, '1');
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_SOLVE_CLOUDFLARE, '0');
  assert.equal(calls[0].options.env.AO3R_SCRAPLING_IMPERSONATE, 'chrome');
  assert.equal(calls[0].options.env.PYTHONIOENCODING, 'utf-8');

  const httpFetcher = createScraplingFetcher(
    { ...bridgeConfig, scraplingProxy: 'http://proxy:8080', scraplingUserAgent: 'TestUA/1.0' },
    {
      mode: 'http',
      existsSyncImpl: () => true,
      execImpl: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: okPayload(), stderr: '' };
      },
    },
  );
  const httpResult = await httpFetcher.fetch(target);
  assert.equal(httpResult.via, 'http');
  assert.deepEqual(calls[1].args, ['/fake/scrapling_fetch.py', 'http', target]);
  assert.equal(calls[1].options.env.AO3R_SCRAPLING_PROXY, 'http://proxy:8080');
  assert.equal(calls[1].options.env.AO3R_SCRAPLING_USERAGENT, 'TestUA/1.0');

  const missing = createScraplingFetcher(bridgeConfig, {
    mode: 'stealthy',
    existsSyncImpl: () => false,
  });
  assert.equal(missing.available(), false);
  await assert.rejects(
    missing.fetch(target),
    (error) => error.code === 'SCRAPLING_UNAVAILABLE' && error.exitCode === 7,
  );
});

test('Scrapling fetcher maps HTTP statuses and block pages', async () => {
  const make = (payload) =>
    createScraplingFetcher(bridgeConfig, {
      mode: 'http',
      existsSyncImpl: () => true,
      execImpl: async () => ({ stdout: payload, stderr: '' }),
    }).fetch('https://archiveofourown.org/works/1');

  await assert.rejects(
    make(okPayload({ status: 429, html: 'slow down', headers: { 'retry-after': '180' } })),
    (error) => error.code === 'RATE_LIMITED' && error.retryAfterMs === 180000 && error.exitCode === 3,
  );
  await assert.rejects(
    make(okPayload({ status: 429, html: 'slow down', headers: new Map([['retry-after', '60']]) })),
    (error) => error.code === 'RATE_LIMITED',
  );
  await assert.rejects(
    make(okPayload({ status: 403, html: 'no' })),
    (error) => error.code === 'PLATFORM_BLOCKED' && error.exitCode === 4,
  );
  await assert.rejects(
    make(okPayload({ status: 404, html: 'gone' })),
    (error) => error.code === 'NOT_FOUND' && error.exitCode === 5,
  );
  await assert.rejects(
    make(okPayload({ status: 503, html: 'down' })),
    (error) => error.code === 'UPSTREAM_ERROR' && error.httpStatus === 502,
  );
  await assert.rejects(
    make(okPayload({ status: 200, html: '<html><title>Just a moment...</title></html>' })),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(
    make(okPayload({ status: 200, html: '<html><body>Our systems think you may be a robot</body></html>' })),
    (error) => error.code === 'RATE_LIMITED',
  );
  await assert.rejects(
    make(okPayload({ status: 200, html: '   ' })),
    (error) => error.code === 'SCRAPLING_FAILED',
  );
});

test('Scrapling bridge failures are classified (unavailable, timeout, spawn errors, bad output)', async () => {
  const failWith = (payload) =>
    createScraplingFetcher(bridgeConfig, {
      mode: 'stealthy',
      existsSyncImpl: () => true,
      execImpl: async () => ({ stdout: payload, stderr: '' }),
    }).fetch('https://archiveofourown.org/works/1');

  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'unavailable', message: 'ModuleNotFoundError: scrapling' } })),
    (error) => error.code === 'SCRAPLING_UNAVAILABLE' && error.exitCode === 7,
  );
  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'argument', message: 'Only AO3 URLs allowed' } })),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'timeout', message: 'Timeout 5000ms exceeded' } })),
    (error) => error.code === 'SCRAPLING_FAILED' && /timeout/.test(error.message),
  );
  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'browser_unavailable', message: "Executable doesn't exist" } })),
    (error) => error.code === 'SCRAPLING_FAILED',
  );
  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'fetch_error', message: 'HTTP 429 Too Many Requests' } })),
    (error) => error.code === 'RATE_LIMITED',
  );
  await assert.rejects(
    failWith(JSON.stringify({ ok: false, error: { kind: 'fetch_error', message: '403 Forbidden' } })),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(failWith('not json'), (error) => error.code === 'SCRAPLING_FAILED');

  const spawnFail = (error) =>
    createScraplingFetcher(bridgeConfig, {
      mode: 'stealthy',
      existsSyncImpl: () => true,
      execImpl: async () => {
        throw error;
      },
    }).fetch('https://archiveofourown.org/works/1');

  await assert.rejects(
    spawnFail(Object.assign(new Error('spawn /fake/python ENOENT'), { code: 'ENOENT' })),
    (error) => error.code === 'SCRAPLING_UNAVAILABLE',
  );
  await assert.rejects(
    spawnFail(
      Object.assign(new Error('child process failed'), {
        stdout: JSON.stringify({ ok: false, error: { kind: 'timeout', message: 'timed out after 5000ms' } }),
      }),
    ),
    (error) => error.code === 'SCRAPLING_FAILED',
  );
  await assert.rejects(
    spawnFail(Object.assign(new Error('killed by timeout'), { killed: true, stderr: 'stuck' })),
    (error) => error.code === 'SCRAPLING_FAILED' && /timed out/.test(error.message),
  );

  assert.deepEqual(parseBridgeOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(parseBridgeOutput('log line\n{"ok":true}'), { ok: true });
  assert.throws(() => parseBridgeOutput('not json'));
});

test('checkScrapling verifies runtime via bridge --check', async () => {
  let captured = null;
  const result = await checkScrapling(bridgeConfig, {
    existsSyncImpl: () => true,
    execImpl: async (file, args, options) => {
      captured = { file, args, options };
      return {
        stdout: JSON.stringify({ ok: true, scraplingVersion: '0.5.4', python: '3.11.15' }),
        stderr: '',
      };
    },
  });
  assert.equal(result.scraplingVersion, '0.5.4');
  assert.deepEqual(captured.args, ['/fake/scrapling_fetch.py', '--check']);
  assert.equal(captured.file, '/fake/python');

  await assert.rejects(
    checkScrapling(bridgeConfig, {
      existsSyncImpl: () => true,
      execImpl: async () => ({
        stdout: JSON.stringify({ ok: false, error: { kind: 'unavailable', message: 'No module named scrapling' } }),
        stderr: '',
      }),
    }),
    (error) => error.code === 'SCRAPLING_UNAVAILABLE',
  );
  await assert.rejects(
    checkScrapling(bridgeConfig, { existsSyncImpl: () => false }),
    (error) => error.code === 'SCRAPLING_UNAVAILABLE',
  );
});
