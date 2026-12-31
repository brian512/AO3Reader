import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createCache } from '../src/cache.js';
import { RateLimiter } from '../src/rate-limit.js';
import { createService } from '../src/service.js';
import { AppError } from '../src/errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = await fs.readFile(path.join(here, 'fixtures', 'work.html'), 'utf8');

async function makeHarness({ stealthyFetch, httpFetch } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-svc-'));
  const clock = { now: 5_000_000, sleeps: [] };
  const limiter = new RateLimiter({
    statePath: path.join(dir, 'state.json'),
    lockPath: path.join(dir, 'fetch.lock'),
    minIntervalMs: 6000,
    cooldownMs: 60000,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.now += ms;
    },
  });
  const config = { ...loadConfig({ AO3R_DATA_DIR: dir }), fetchMode: 'auto' };
  const cache = createCache(dir);
  const calls = [];
  const http = {
    available: () => true,
    fetch: async (url) => {
      calls.push({ via: 'http', url });
      if (httpFetch) return httpFetch(url);
      return { html: fixture, finalUrl: url, via: 'http' };
    },
  };
  const stealthy = {
    available: () => true,
    fetch: async (url) => {
      calls.push({ via: 'stealthy', url });
      if (stealthyFetch) return stealthyFetch(url);
      return { html: fixture, finalUrl: url, via: 'stealthy' };
    },
  };
  const service = createService({
    config,
    cache,
    limiter,
    fetchers: { http, stealthy },
    clock: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  return {
    dir,
    clock,
    calls,
    cache,
    limiter,
    service,
    close: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

test('cache hit avoids fetcher and limiter; refresh waits one interval', async () => {
  const h = await makeHarness();
  try {
    const first = await h.service.ensureWork('123456');
    assert.equal(first.fromCache, false);
    assert.equal(first.fetchedVia, 'stealthy');
    assert.equal(first.fallback, false);
    assert.equal(first.work.title, 'Paper Lanterns');
    assert.equal(first.work.workId, '123456');
    assert.equal(first.work.fetchedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(first.work.fetchedVia, 'stealthy');
    assert.match(first.work.content, /## Chapter 1: The Dock/);
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy']);
    assert.deepEqual(h.clock.sleeps, []);

    const second = await h.service.ensureWork('https://archiveofourown.org/works/123456/chapters/111');
    assert.equal(second.fromCache, true);
    assert.equal(second.fetchedVia, 'cache');
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.clock.sleeps, []);

    const refreshed = await h.service.ensureWork('123456', { refresh: true });
    assert.equal(refreshed.fromCache, false);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.clock.sleeps, [6000]);

    const cached = await h.service.getWork('123456');
    assert.equal(cached.title, 'Paper Lanterns');
    assert.match(cached.content, /Thanks for reading/);
    const list = await h.service.listWorks();
    assert.equal(list.length, 1);
    assert.equal(list[0].content, undefined);
    const status = await h.service.status();
    assert.equal(status.worksCount, 1);
    assert.equal(status.limiter.lastVia, 'stealthy');
    assert.equal(status.channels.stealthy.available, true);
    assert.equal(typeof status.channels.stealthy.python, 'string');
    assert.equal(status.channels.http.available, true);
  } finally {
    await h.close();
  }
});

test('auto mode falls back from failed stealthy to http after waiting a full slot', async () => {
  const h = await makeHarness({
    stealthyFetch: async () => {
      throw new AppError('SCRAPLING_FAILED', 'browser crashed');
    },
  });
  try {
    const result = await h.service.ensureWork('123456');
    assert.equal(result.fetchedVia, 'http');
    assert.equal(result.fallback, true);
    assert.equal(result.work.fetchedVia, 'http');
    assert.equal(result.work.fallback, true);
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy', 'http']);
    assert.deepEqual(h.clock.sleeps, [6000]);
    const state = await h.limiter.readState();
    assert.equal(state.lastVia, 'http');
    assert.equal(state.lastOutcome, 'ok');
  } finally {
    await h.close();
  }
});

test('via http only uses the http channel and consumes no stealthy slot', async () => {
  const h = await makeHarness();
  try {
    const result = await h.service.ensureWork('123456', { via: 'http' });
    assert.equal(result.fetchedVia, 'http');
    assert.equal(result.fallback, false);
    assert.deepEqual(h.calls.map((c) => c.via), ['http']);
    assert.deepEqual(h.clock.sleeps, []);
  } finally {
    await h.close();
  }
});

test('SCRAPLING_UNAVAILABLE is not fallbackable because both channels need Scrapling', async () => {
  const h = await makeHarness({
    stealthyFetch: async () => {
      throw new AppError('SCRAPLING_UNAVAILABLE', 'No module named scrapling');
    },
  });
  try {
    await assert.rejects(
      h.service.ensureWork('123456'),
      (error) => error.code === 'SCRAPLING_UNAVAILABLE' && error.exitCode === 7,
    );
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy']);
    assert.equal((await h.service.listWorks()).length, 0);
  } finally {
    await h.close();
  }
});

test('stealthy rate limit does not fall back and enters cooldown', async () => {
  const h = await makeHarness({
    stealthyFetch: async () => {
      throw new AppError('RATE_LIMITED', '429', { retryAfterMs: 5000 });
    },
  });
  try {
    await assert.rejects(
      h.service.ensureWork('123456'),
      (error) => error.code === 'RATE_LIMITED' && error.exitCode === 3,
    );
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy']);
    const state = await h.limiter.readState();
    assert.equal(state.cooldownCode, 'RATE_LIMITED');
    assert.equal(state.cooldownUntilMs, 5_060_000);

    await assert.rejects(
      h.service.ensureWork('777777'),
      (error) =>
        error.code === 'RATE_LIMITED' &&
        error.retryAtMs === 5_060_000 &&
        /cooling down/.test(error.message),
    );
    assert.equal(h.calls.length, 1);

    h.clock.now = 5_060_001;
    const result = await h.service.ensureWork('777777', { via: 'http' });
    assert.equal(result.fetchedVia, 'http');
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy', 'http']);
  } finally {
    await h.close();
  }
});

test('parse-level login/restricted errors are not retried on another channel', async () => {
  const restrictedHtml =
    '<html><body><div id="main"><p>This work is only available to registered users of the Archive.</p></div></body></html>';
  const h = await makeHarness({
    stealthyFetch: async () => ({ html: restrictedHtml, via: 'stealthy' }),
  });
  try {
    await assert.rejects(
      h.service.ensureWork('123456'),
      (error) => error.code === 'LOGIN_REQUIRED' && error.exitCode === 6,
    );
    assert.deepEqual(h.calls.map((c) => c.via), ['stealthy']);
    assert.equal((await h.service.listWorks()).length, 0);
  } finally {
    await h.close();
  }
});

test('series sync fetches paginated series pages then works in order through rate slots', async () => {
  const seriesPage = await fs.readFile(path.join(here, 'fixtures', 'series.html'), 'utf8');
  const page2 =
    '<div id="main"><h2 class="heading">Test Series</h2><dl class="series meta group"><dt>Creator:</dt><dd><a rel="author">test_creator</a></dd></dl><ul class="series work index group"><li id="work_333" class="work blurb"><div class="header module"><h4 class="heading"><a href="/works/333">Third Story</a> by <a rel="author">four</a></h4></div></li></ul></div>';
  const h = await makeHarness({
    stealthyFetch: async (url) => {
      if (url.includes('/series/9001')) {
        return {
          html: url.includes('page=2') ? page2 : seriesPage,
          finalUrl: url,
          via: 'stealthy',
        };
      }
      return { html: fixture, finalUrl: url, via: 'stealthy' };
    },
  });
  try {
    const result = await h.service.ensureSeries('https://archiveofourown.org/series/9001');
    assert.equal(result.fromCache, false);
    assert.equal(result.fetchedVia, 'stealthy');
    assert.equal(result.series.title, 'Test Series');
    assert.deepEqual(result.series.workIds, ['111', '222', '333']);
    assert.equal(result.series.pageCount, 2);
    assert.equal(result.works.length, 3);
    assert.deepEqual(
      result.works.map((work) => work.workId),
      ['111', '222', '333'],
    );
    assert.equal(h.calls.length, 5);
    assert.match(h.calls[0].url, /\/series\/9001\?view_adult=true$/);
    assert.match(h.calls[1].url, /\/series\/9001\?page=2$/);
    assert.match(h.calls[2].url, /\/works\/111\?view_full_work=true/);
    assert.match(h.calls[4].url, /\/works\/333\?view_full_work=true/);
    assert.deepEqual(h.clock.sleeps, [6000, 6000, 6000, 6000]);

    const cached = await h.service.ensureSeries('https://archiveofourown.org/series/9001');
    assert.equal(cached.fromCache, true);
    assert.equal(cached.fetchedVia, 'cache');
    assert.equal(cached.works.length, 3);
    assert.equal(h.calls.length, 5);
    assert.equal((await h.service.listSeries()).length, 1);
    assert.equal((await h.service.getSeries('9001')).series.title, 'Test Series');
    const target = await h.service.ensureTarget('https://archiveofourown.org/series/9001');
    assert.equal(target.type, 'series');
    assert.equal(target.fromCache, true);

    const viaTarget = await h.service.ensureTarget('555555');
    assert.equal(viaTarget.type, 'work');
    assert.equal(viaTarget.work.workId, '555555');
  } finally {
    await h.close();
  }
});

test('full-work and chapter URLs fetch the full work once and share one cache entry', async () => {
  const h = await makeHarness();
  try {
    const first = await h.service.ensureWork(
      'https://archiveofourown.org/works/23092108?view_full_work=true',
    );
    assert.equal(first.fromCache, false);
    assert.equal(first.work.workId, '23092108');
    assert.equal(first.work.chapterCount, 2);
    assert.match(first.work.content, /## Chapter 1: The Dock/);
    assert.match(first.work.content, /## Chapter 2\n/);
    assert.equal(
      h.calls[0].url,
      'https://archiveofourown.org/works/23092108?view_full_work=true&view_adult=true',
    );

    const second = await h.service.ensureWork(
      'https://archiveofourown.org/works/23092108/chapters/55244812',
    );
    assert.equal(second.fromCache, true);
    assert.equal(second.work.chapterCount, 2);
    assert.equal(second.work.content, first.work.content);
    assert.equal(h.calls.length, 1);
    assert.equal((await h.service.listWorks()).length, 1);
  } finally {
    await h.close();
  }
});
