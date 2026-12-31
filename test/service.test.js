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

async function makeHarness({ opencliAvailable = true, opencliFetch, httpFetch } = {}) {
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
  const opencli = {
    available: () => opencliAvailable,
    fetch: async (url) => {
      calls.push({ via: 'opencli', url });
      if (opencliFetch) return opencliFetch(url);
      return { html: fixture, finalUrl: url, via: 'opencli' };
    },
  };
  const service = createService({
    config,
    cache,
    limiter,
    fetchers: { http, opencli },
    clock: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  return {
    dir,
    clock,
    calls,
    cache,
    limiter,
    service,
    setOpencliAvailable(value) {
      opencliAvailable = value;
    },
    close: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

test('cache hit avoids fetcher and limiter; refresh waits one interval', async () => {
  const h = await makeHarness();
  try {
    const first = await h.service.ensureWork('123456');
    assert.equal(first.fromCache, false);
    assert.equal(first.fetchedVia, 'opencli');
    assert.equal(first.fallback, false);
    assert.equal(first.work.title, 'Paper Lanterns');
    assert.equal(first.work.workId, '123456');
    assert.equal(first.work.fetchedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(first.work.fetchedVia, 'opencli');
    assert.match(first.work.content, /## Chapter 1: The Dock/);
    assert.deepEqual(h.calls.map((c) => c.via), ['opencli']);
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
    assert.equal(status.limiter.lastVia, 'opencli');
    assert.equal(status.channels.opencli.available, true);
    assert.equal(status.channels.http.available, true);
  } finally {
    await h.close();
  }
});

test('auto mode falls back from unavailable opencli to http after waiting a full slot', async () => {
  const h = await makeHarness({
    opencliFetch: async () => {
      throw new AppError('OPENCLI_UNAVAILABLE', 'bridge down');
    },
  });
  try {
    const result = await h.service.ensureWork('123456');
    assert.equal(result.fetchedVia, 'http');
    assert.equal(result.fallback, true);
    assert.equal(result.work.fetchedVia, 'http');
    assert.equal(result.work.fallback, true);
    assert.deepEqual(h.calls.map((c) => c.via), ['opencli', 'http']);
    assert.deepEqual(h.clock.sleeps, [6000]);
    const state = await h.limiter.readState();
    assert.equal(state.lastVia, 'http');
    assert.equal(state.lastOutcome, 'ok');
  } finally {
    await h.close();
  }
});

test('auto mode skips uninstalled opencli without consuming a slot', async () => {
  const h = await makeHarness({ opencliAvailable: false });
  try {
    const result = await h.service.ensureWork('123456');
    assert.equal(result.fetchedVia, 'http');
    assert.equal(result.fallback, false);
    assert.deepEqual(h.calls.map((c) => c.via), ['http']);
    assert.deepEqual(h.clock.sleeps, []);
  } finally {
    await h.close();
  }
});

test('opencli rate limit does not fall back and enters cooldown', async () => {
  const h = await makeHarness({
    opencliFetch: async () => {
      throw new AppError('RATE_LIMITED', '429', { retryAfterMs: 5000 });
    },
  });
  try {
    await assert.rejects(
      h.service.ensureWork('123456'),
      (error) => error.code === 'RATE_LIMITED' && error.exitCode === 3,
    );
    assert.deepEqual(h.calls.map((c) => c.via), ['opencli']);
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
    h.setOpencliAvailable(false);
    const result = await h.service.ensureWork('777777');
    assert.equal(result.fetchedVia, 'http');
    assert.deepEqual(h.calls.map((c) => c.via), ['opencli', 'http']);
  } finally {
    await h.close();
  }
});

test('parse-level login/restricted errors are not retried on another channel', async () => {
  const restrictedHtml =
    '<html><body><div id="main"><p>This work is only available to registered users of the Archive.</p></div></body></html>';
  const h = await makeHarness({
    opencliFetch: async () => ({ html: restrictedHtml, via: 'opencli' }),
  });
  try {
    await assert.rejects(
      h.service.ensureWork('123456'),
      (error) => error.code === 'LOGIN_REQUIRED' && error.exitCode === 6,
    );
    assert.deepEqual(h.calls.map((c) => c.via), ['opencli']);
    assert.equal((await h.service.listWorks()).length, 0);
  } finally {
    await h.close();
  }
});
