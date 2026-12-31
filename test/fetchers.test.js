import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHttpFetcher,
  createOpencliFetcher,
  detectHtmlBlock,
  parseOpencliRows,
  parseRetryAfter,
} from '../src/fetchers.js';

const httpConfig = { userAgent: 'AO3Reader/test (+contact: test@example.org)', httpTimeoutMs: 3000 };
const opencliConfig = {
  opencliBin: 'opencli',
  opencliAdapterPath: '/tmp/fake-ao3-page.js',
  opencliTimeoutMs: 5000,
  opencliConnectTimeoutSec: 3,
};

test('detectHtmlBlock distinguishes real work pages from block pages', () => {
  assert.equal(
    detectHtmlBlock('<html><body><div id="workskin"><p>Just a moment... in a story</p></div></body></html>'),
    null,
  );
  assert.equal(detectHtmlBlock('<html><head><title>Just a moment...</title></head></html>'), 'PLATFORM_BLOCKED');
  assert.equal(detectHtmlBlock('<html><body>Retry later</body></html>'), 'RATE_LIMITED');
  assert.equal(parseRetryAfter('120'), 120000);
  assert.equal(parseRetryAfter(''), null);
  const future = new Date(Date.now() + 5000).toUTCString();
  const parsed = parseRetryAfter(future);
  assert.ok(parsed >= 3000 && parsed <= 6000);
});

test('http fetcher returns html and maps 429/403/404/5xx and network errors', async () => {
  let lastInit = null;
  const ok = createHttpFetcher(httpConfig, {
    fetchImpl: async (url, init) => {
      lastInit = init;
      return new Response('<html><div id="workskin">ok</div></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  const result = await ok.fetch('https://archiveofourown.org/works/1?view_full_work=true');
  assert.match(result.html, /workskin/);
  assert.equal(lastInit.headers['User-Agent'], httpConfig.userAgent);
  assert.equal(result.via, 'http');

  const makeFetcher = (status, body = '', headers = {}) =>
    createHttpFetcher(httpConfig, {
      fetchImpl: async () => new Response(body, { status, headers }),
    });

  await assert.rejects(
    makeFetcher(429, 'slow down', { 'retry-after': '180' }).fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'RATE_LIMITED' && error.retryAfterMs === 180000,
  );
  await assert.rejects(
    makeFetcher(403, 'no').fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(
    makeFetcher(404, 'gone').fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    makeFetcher(503, 'down').fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'UPSTREAM_ERROR' && error.httpStatus === 502,
  );
  await assert.rejects(
    makeFetcher(200, '<html><title>Just a moment...</title></html>').fetch(
      'https://archiveofourown.org/works/1',
    ),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(
    makeFetcher(200, '<html><body>Our systems think you may be a robot</body></html>').fetch(
      'https://archiveofourown.org/works/1',
    ),
    (error) => error.code === 'RATE_LIMITED',
  );
  const failing = createHttpFetcher(httpConfig, {
    fetchImpl: async () => {
      throw new TypeError('socket hang up');
    },
  });
  await assert.rejects(
    failing.fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'FETCH_FAILED' && error.exitCode === 1,
  );
});

test('opencli fetcher parses JSON rows, passes args/env and classifies failures', async () => {
  let captured = null;
  const fetcher = createOpencliFetcher(opencliConfig, {
    existsSyncImpl: () => true,
    execImpl: async (file, args, options) => {
      captured = { file, args, options };
      return {
        stdout: `notice line\n${JSON.stringify([{ url: 'https://archiveofourown.org/works/1', title: 'T', html: '<div id="workskin">ok</div>' }])}`,
        stderr: '',
      };
    },
  });
  assert.equal(fetcher.available(), true);
  const result = await fetcher.fetch('https://archiveofourown.org/works/1?view_full_work=true&view_adult=true');
  assert.equal(result.via, 'opencli');
  assert.match(result.html, /workskin/);
  assert.equal(captured.file, 'opencli');
  assert.deepEqual(captured.args, [
    'ao3',
    'page',
    'https://archiveofourown.org/works/1?view_full_work=true&view_adult=true',
    '-f',
    'json',
  ]);
  assert.equal(captured.options.env.OPENCLI_BROWSER_CONNECT_TIMEOUT, '3');
  assert.match(captured.options.env.OPENCLI_BROWSER_COMMAND_TIMEOUT, /^\d+$/);

  const missing = createOpencliFetcher(opencliConfig, { existsSyncImpl: () => false });
  assert.equal(missing.available(), false);
  await assert.rejects(missing.fetch('https://archiveofourown.org/works/1'), (error) => error.code === 'OPENCLI_UNAVAILABLE');

  const rejectWith = (error) =>
    createOpencliFetcher(opencliConfig, {
      existsSyncImpl: () => true,
      execImpl: async () => {
        throw error;
      },
    }).fetch('https://archiveofourown.org/works/1');

  await assert.rejects(
    rejectWith(Object.assign(new Error('spawn opencli ENOENT'), { code: 'ENOENT' })),
    (error) => error.code === 'OPENCLI_UNAVAILABLE' && error.exitCode === 7,
  );
  await assert.rejects(
    rejectWith(
      Object.assign(new Error('command failed'), {
        stderr: 'Browser Bridge extension is not connected',
      }),
    ),
    (error) => error.code === 'OPENCLI_UNAVAILABLE',
  );
  await assert.rejects(
    rejectWith(Object.assign(new Error('command failed'), { stderr: 'HTTP 429 Too Many Requests' })),
    (error) => error.code === 'RATE_LIMITED',
  );
  await assert.rejects(
    rejectWith(Object.assign(new Error('command failed'), { stderr: '403 Forbidden' })),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(
    rejectWith(Object.assign(new Error('command failed'), { stderr: 'unexpected selector failure' })),
    (error) => error.code === 'OPENCLI_FAILED',
  );

  assert.deepEqual(parseOpencliRows('[{"html":"x"}]'), [{ html: 'x' }]);
  assert.deepEqual(parseOpencliRows('{"html":"x"}'), [{ html: 'x' }]);
  assert.throws(() => parseOpencliRows('not json'));
});
