import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHttpFetcher,
  createOpencliFetcher,
  detectHtmlBlock,
  http2Request,
  parseBrowserEvalResult,
  parseRetryAfter,
} from '../src/fetchers.js';

const httpConfig = { userAgent: 'AO3Reader/test (+contact: test@example.org)', httpTimeoutMs: 3000 };
const opencliConfig = {
  opencliBin: 'opencli',
  opencliAdapterPath: '/tmp/fake-ao3-page.js',
  opencliTimeoutMs: 5000,
  opencliConnectTimeoutSec: 3,
};

const okResponse = (url) => ({
  status: 200,
  headers: { 'content-type': 'text/html' },
  body: '<html><div id="workskin">ok</div></html>',
  finalUrl: url,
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

test('http fetcher returns html and maps 429/403/404/5xx and network errors', async () => {
  let captured = null;
  const ok = createHttpFetcher(httpConfig, {
    requestImpl: async (url, options) => {
      captured = { url, options };
      return okResponse(url);
    },
  });
  const result = await ok.fetch('https://archiveofourown.org/works/1?view_full_work=true');
  assert.match(result.html, /workskin/);
  assert.equal(captured.options.headers['user-agent'], httpConfig.userAgent);
  assert.equal(captured.options.timeoutMs, 3000);
  assert.equal(result.via, 'http');

  const makeFetcher = (status, body = '', headers = {}) =>
    createHttpFetcher(httpConfig, {
      requestImpl: async (url) => ({ status, body, headers, finalUrl: url }),
    });

  await assert.rejects(
    makeFetcher(429, 'slow down', { 'retry-after': '180' }).fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'RATE_LIMITED' && error.retryAfterMs === 180000 && error.exitCode === 3,
  );
  await assert.rejects(
    makeFetcher(429, 'slow down', new Map([['retry-after', '60']])).fetch(
      'https://archiveofourown.org/works/1',
    ),
    (error) => error.code === 'RATE_LIMITED',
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
  await assert.rejects(
    makeFetcher(500, 'boom').fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'UPSTREAM_ERROR',
  );

  const failing = createHttpFetcher(httpConfig, {
    requestImpl: async () => {
      throw new TypeError('socket hang up');
    },
  });
  await assert.rejects(
    failing.fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'FETCH_FAILED' && error.exitCode === 1,
  );
  const timingOut = createHttpFetcher(httpConfig, {
    requestImpl: async () => {
      const error = new Error('AO3 request timed out after 3000 ms');
      error.code = 'ETIMEDOUT';
      throw error;
    },
  });
  await assert.rejects(
    timingOut.fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'FETCH_FAILED' && /timed out/.test(error.message),
  );
});

test('http2Request rejects non-https URLs before connecting', async () => {
  await assert.rejects(
    http2Request('http://archiveofourown.org/works/1', {
      connectImpl: () => {
        throw new Error('should not connect');
      },
    }),
    /only supports https/,
  );
});

test('opencli fetcher drives browser open/eval/close and parses HTML payload', async () => {
  const calls = [];
  const fetcher = createOpencliFetcher(opencliConfig, {
    existsSyncImpl: () => true,
    execImpl: async (file, args, options) => {
      calls.push({ file, args, options });
      if (args[2] === 'open') {
        return { stdout: JSON.stringify({ url: args[3], page: 'page-1' }), stderr: '' };
      }
      if (args[2] === 'eval') {
        return {
          stdout: `notice line\n${JSON.stringify({
            url: 'https://archiveofourown.org/works/1?view_full_work=true&view_adult=true',
            title: 'T',
            html: '<div id="workskin">ok</div>',
          })}`,
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(fetcher.available(), true);
  const target = 'https://archiveofourown.org/works/1?view_full_work=true&view_adult=true';
  const result = await fetcher.fetch(target);
  assert.equal(result.via, 'opencli');
  assert.match(result.html, /workskin/);
  assert.equal(result.pageTitle, 'T');
  assert.equal(calls.length, 3);
  const session = calls[0].args[1];
  assert.match(session, /^ao3r-/);
  assert.equal(calls[0].file, 'opencli');
  assert.deepEqual(calls[0].args, ['browser', session, 'open', target, '--window', 'background']);
  assert.equal(calls[1].args[0], 'browser');
  assert.equal(calls[1].args[1], session);
  assert.equal(calls[1].args[2], 'eval');
  assert.match(calls[1].args[3], /documentElement/);
  assert.deepEqual(calls[2].args, ['browser', session, 'close']);
  assert.equal(calls[0].options.env.OPENCLI_BROWSER_CONNECT_TIMEOUT, '3');
  assert.match(calls[0].options.env.OPENCLI_BROWSER_COMMAND_TIMEOUT, /^\d+$/);

  const missing = createOpencliFetcher(opencliConfig, { existsSyncImpl: () => false });
  assert.equal(missing.available(), false);
  await assert.rejects(
    missing.fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'OPENCLI_UNAVAILABLE',
  );

  const rejectOpenWith = (error) => {
    let closeCalls = 0;
    const f = createOpencliFetcher(opencliConfig, {
      existsSyncImpl: () => true,
      execImpl: async (file, args) => {
        if (args[2] === 'close') closeCalls += 1;
        throw error;
      },
    });
    return f.fetch('https://archiveofourown.org/works/1').catch((err) => {
      err.closeCalls = closeCalls;
      throw err;
    });
  };

  await assert.rejects(
    rejectOpenWith(Object.assign(new Error('spawn opencli ENOENT'), { code: 'ENOENT' })),
    (error) => error.code === 'OPENCLI_UNAVAILABLE' && error.exitCode === 7 && error.closeCalls === 0,
  );
  await assert.rejects(
    rejectOpenWith(
      Object.assign(new Error('command failed'), {
        stderr: 'Browser Bridge extension is not connected',
      }),
    ),
    (error) => error.code === 'OPENCLI_UNAVAILABLE',
  );
  await assert.rejects(
    rejectOpenWith(Object.assign(new Error('command failed'), { stderr: 'HTTP 429 Too Many Requests' })),
    (error) => error.code === 'RATE_LIMITED',
  );
  await assert.rejects(
    rejectOpenWith(Object.assign(new Error('command failed'), { stderr: '403 Forbidden' })),
    (error) => error.code === 'PLATFORM_BLOCKED',
  );
  await assert.rejects(
    rejectOpenWith(Object.assign(new Error('command failed'), { stderr: 'unexpected selector failure' })),
    (error) => error.code === 'OPENCLI_FAILED',
  );

  // If eval fails after open succeeded, the browser session is still closed.
  let closed = false;
  const evalFailure = createOpencliFetcher(opencliConfig, {
    existsSyncImpl: () => true,
    execImpl: async (file, args) => {
      if (args[2] === 'open') return { stdout: '{"url":"x","page":"p"}', stderr: '' };
      if (args[2] === 'eval') throw Object.assign(new Error('eval failed'), { stderr: 'boom' });
      if (args[2] === 'close') closed = true;
      return { stdout: '', stderr: '' };
    },
  });
  await assert.rejects(
    evalFailure.fetch('https://archiveofourown.org/works/1'),
    (error) => error.code === 'OPENCLI_FAILED',
  );
  assert.equal(closed, true);

  assert.deepEqual(parseBrowserEvalResult('{"a":1}'), { a: 1 });
  assert.deepEqual(parseBrowserEvalResult('log line\n{"html":"x"}'), { html: 'x' });
  assert.throws(() => parseBrowserEvalResult('not json'));
});
